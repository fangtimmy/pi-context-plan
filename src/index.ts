import { uuidv7, type Message } from "@earendil-works/pi-ai";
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
} from "./plan.ts";
import { registerSettingsCommand } from "./settings.ts";

async function requestPlan(
  ctx: ExtensionContext,
  model: NonNullable<ExtensionContext["model"]>,
  config: ContextPlanConfig,
  prompt: string,
  signal: AbortSignal,
) {
  const messages: Message[] = [{ role: "user", content: prompt, timestamp: Date.now() }];
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const response = await ctx.modelRegistry.streamSimple(model, {
      ...(config.systemPrompt.trim() ? { systemPrompt: config.systemPrompt } : {}),
      messages,
      tools: [SUBMIT_PLAN_TOOL],
    }, {
      signal,
      cacheRetention: "none",
      sessionId: uuidv7(),
      toolChoice: "auto",
      ...(config.thinkingLevel === "off" ? {} : { reasoning: config.thinkingLevel }),
    }).result();
    signal.throwIfAborted();
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      throw new Error(response.errorMessage ?? `Planning request ${response.stopReason}`);
    }
    const call = response.content.find((block) => block.type === "toolCall" && block.name === SUBMIT_PLAN_TOOL.name);
    if (call?.type === "toolCall") return { arguments: call.arguments, usage: response.usage };
    messages.push({ ...response, content: response.content.filter((block) => block.type !== "thinking") });
    messages.push({ role: "user", content: `Call ${SUBMIT_PLAN_TOOL.name} with the entries to keep and the handoff summary.`, timestamp: Date.now() });
  }
  throw new Error(`Model did not call ${SUBMIT_PLAN_TOOL.name}`);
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
      else warn(`Model ${config.model.provider}/${config.model.id} not found; using session model`);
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

    let result;
    try {
      let prompt = buildPlanPrompt(entries, previousSummary(projection), config.promptTemplate, sessionFile);
      if (event.customInstructions?.trim()) prompt += `\n\nAdditional instructions:\n${event.customInstructions}`;
      const response = await requestPlan(ctx, model, config, prompt, event.signal);
      const plan = resolvePlan(response.arguments, entries, config.preserveUserMessages);
      const changes = buildEdits(entries, plan);
      const summary = formatCompactionSummary(plan.summary, sessionFile, config.summaryPreamble);
      const summaryTokens = estimateTokens({ role: "user", content: summary, timestamp: Date.now() });
      result = { plan, changes, summary, summaryTokens, usage: response.usage };
    } catch (error) {
      if (event.signal.aborted) throw error;
      warn(`${error instanceof Error ? error.message : String(error)}; leaving compaction to Pi`);
      return;
    }

    event.signal.throwIfAborted();
    if (manager.getLeafId() !== leafId) {
      warn("Session changed while planning; leaving compaction to Pi");
      return;
    }
    const { plan, changes, summary, summaryTokens, usage } = result;
    if (changes.keptTokens + summaryTokens >= event.preparation.tokensBefore) {
      warn("Plan may not free context; applying it without trimming");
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
        usage,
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
