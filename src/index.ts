import { uuidv7, type Usage } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { loadConfig, type ContextPlanConfig } from "./config.ts";
import {
  buildEdits,
  buildPlanPrompt,
  collectEntries,
  formatCompactionSummary,
  previousSummary,
  resolvePlan,
  SUBMIT_PLAN_TOOL,
  type Plan,
} from "./plan.ts";
import { registerSettingsCommand } from "./settings.ts";

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 100) / 10}k` : String(tokens);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One retry: a plan the tool schema accepts but the session rejects gets the exact reason back. */
async function requestPlan(
  ctx: ExtensionContext,
  model: NonNullable<ExtensionContext["model"]>,
  config: ContextPlanConfig,
  prompt: string,
  resolve: (raw: unknown) => Plan,
  signal: AbortSignal,
): Promise<{ plan: Plan; usage?: Usage }> {
  let problem = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    signal.throwIfAborted();
    const text = attempt === 1 ? prompt : `${prompt}\n\nYour previous plan was rejected: ${problem}\nCall ${SUBMIT_PLAN_TOOL.name} again with a corrected plan.`;
    const response = await ctx.modelRegistry.streamSimple(model, {
      ...(config.systemPrompt.trim() ? { systemPrompt: config.systemPrompt } : {}),
      messages: [{ role: "user", content: text, timestamp: Date.now() }],
      tools: [SUBMIT_PLAN_TOOL],
    }, {
      signal,
      cacheRetention: "none",
      sessionId: uuidv7(),
      toolChoice: "auto",
      ...(config.thinkingLevel === "off" ? {} : { reasoning: config.thinkingLevel }),
    }).result();
    signal.throwIfAborted();
    // Provider failures are not something a second request can fix by rephrasing.
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      throw new Error(response.errorMessage ?? `Planning request ${response.stopReason}`);
    }
    const call = response.content.find((block) => block.type === "toolCall" && block.name === SUBMIT_PLAN_TOOL.name);
    if (call?.type !== "toolCall") {
      problem = `did not call ${SUBMIT_PLAN_TOOL.name}`;
    } else {
      try {
        return { plan: resolve(call.arguments), ...(response.usage ? { usage: response.usage } : {}) };
      } catch (error) {
        problem = messageOf(error);
      }
    }
    if (attempt === 1) ctx.ui.notify(`context-plan: ${problem}; asking the planner to correct it`, "warning");
  }
  throw new Error(problem);
}

export default function contextPlanExtension(pi: ExtensionAPI): void {
  registerSettingsCommand(pi);
  pi.on("session_before_compact", async (event, ctx) => {
    const warn = (message: string) => { if (ctx.hasUI) ctx.ui.notify(`context-plan: ${message}`, "warning"); };
    const config = loadConfig(ctx.cwd, getAgentDir(), "project", warn);
    if (!config.enabled) return;
    let model = ctx.model;
    if (config.model) {
      const selected = ctx.modelRegistry.find(config.model.provider, config.model.id);
      if (selected) model = selected;
      else warn(`model ${config.model.provider}/${config.model.id} not found; using the session model`);
    }
    if (!model) return;

    // Pi exposes this manager as read-only, but the compaction hook cannot return edits.
    // Append native edits before returning the compaction; older hosts use Pi's fallback.
    const manager = ctx.sessionManager as SessionManager;
    if (typeof manager.appendContextEdit !== "function") return;
    const leafId = manager.getLeafId();
    const sessionFile = manager.getSessionFile();
    const projection = manager.buildSessionProjection();
    const entries = collectEntries(projection);
    if (!entries.length) return;
    const fallback = (reason: string) => warn(
      `context plan failed: ${reason}. Pi's default summarizer took over for ~${formatTokens(event.preparation.tokensBefore)} tokens`,
    );

    let prompt = buildPlanPrompt(entries, previousSummary(projection), config.promptTemplate, sessionFile);
    if (event.customInstructions?.trim()) prompt += `\n\nAdditional instructions:\n${event.customInstructions}`;

    let planned;
    try {
      planned = await requestPlan(
        ctx,
        model,
        config,
        prompt,
        (raw) => resolvePlan(raw, entries, config.preserveUserMessages),
        event.signal,
      );
    } catch (error) {
      if (event.signal.aborted) throw error;
      fallback(messageOf(error));
      return;
    }

    const { plan, usage } = planned;
    const changes = buildEdits(entries, plan);
    const summary = formatCompactionSummary(plan.summary, sessionFile, config.summaryPreamble);
    const summaryTokens = estimateTokens({ role: "user", content: summary, timestamp: Date.now() });
    event.signal.throwIfAborted();
    if (manager.getLeafId() !== leafId) {
      fallback("the session changed while planning");
      return;
    }
    if (changes.keptTokens + summaryTokens >= event.preparation.tokensBefore) {
      warn(`plan keeps ~${formatTokens(changes.keptTokens + summaryTokens)} of ~${formatTokens(event.preparation.tokensBefore)} tokens; applying it without trimming`);
    }
    let lastEditId: string | undefined;
    for (const edit of changes.edits) lastEditId = manager.appendContextEdit(edit.targetId, edit.replacement);
    const firstKeptEntryId = changes.firstKeptEntryId ?? lastEditId;
    if (!firstKeptEntryId) return;
    return {
      compaction: {
        summary,
        firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        ...(usage ? { usage } : {}),
        details: {
          contextPlanSummary: plan.summary,
          model: `${model.provider}/${model.id}`,
          thinkingLevel: config.thinkingLevel,
          items: [...plan.items.values()],
          keptTokens: changes.keptTokens,
          summaryTokens,
        },
      },
    };
  });
}
