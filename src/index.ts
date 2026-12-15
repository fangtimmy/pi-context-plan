import { uuidv7, type Usage } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ContextEditEntry,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { loadConfig, type ContextPlanConfig } from "./config.ts";
import {
  buildEdits,
  buildPlanPrompt,
  collectEntries,
  extractSubmitPlanArgs,
  formatCompactionSummary,
  parsePlanArguments,
  SUBMIT_PLAN_TOOL,
  validatePlan,
  type CollectedEntries,
  type Plan,
} from "./plan.ts";
import { registerSettingsCommand } from "./settings.ts";

type MutablePlanSession = {
  appendContextEdit?: (
    targetId: string,
    replacement: ContextEditEntry["replacement"],
  ) => string;
};

type PlannerModel = NonNullable<ExtensionContext["model"]>;

function notify(ctx: ExtensionContext, message: string, kind: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) ctx.ui.notify(message, kind);
}

function resolvePlannerModel(
  ctx: ExtensionContext,
  config: ContextPlanConfig,
): PlannerModel | undefined {
  const fallback = ctx.model;
  if (!config.model) return fallback;
  const found = ctx.modelRegistry.find(config.model.provider, config.model.id);
  if (!found) {
    notify(
      ctx,
      `context-plan: model ${config.model.provider}/${config.model.id} not found; using session model`,
      "warning",
    );
    return fallback;
  }
  return found;
}

function fallbackPlan(entries: CollectedEntries): Plan {
  const summary =
    entries.previousSummary ??
    "Context was compacted deterministically: protected messages and the most recent entries within budget were kept.";
  return {
    items: entries.candidates.map((entry) => ({ id: entry.id })),
    summary,
  };
}

export default function contextPlanExtension(pi: ExtensionAPI): void {
  registerSettingsCommand(pi);

  pi.on("session_before_compact", async (event, ctx) => {
    const config = loadConfig(ctx.cwd, getAgentDir(), (message) => notify(ctx, `context-plan: ${message}`, "warning"));
    if (!config.enabled) return;

    const model = resolvePlannerModel(ctx, config);
    if (!model) return;
    const manager = ctx.sessionManager as unknown as MutablePlanSession;
    // session_before_compact can only return a compaction result. We append the
    // context_edit entries first so the compaction entry lands after them on the
    // same branch. Fall back to Pi's default compaction if the host cannot do this.
    if (typeof manager.appendContextEdit !== "function") return;

    const projection = ctx.sessionManager.buildSessionProjection();
    const entries = collectEntries(projection, {
      preserveUserMessages: config.preserveUserMessages,
    });
    if (entries.candidates.length === 0) return;

    const budgetTokens = Math.max(1, event.preparation.settings.keepRecentTokens);
    const sessionFile = ctx.sessionManager.getSessionFile();
    const prompt = buildPlanPrompt({
      entries,
      budgetTokens,
      template: config.promptTemplate,
      ...(sessionFile ? { sessionFile } : {}),
    });

    const maxTokens =
      typeof model.maxTokens === "number" && model.maxTokens > 0
        ? Math.min(config.maxOutputTokens, model.maxTokens)
        : config.maxOutputTokens;

    let plan: Plan | undefined;
    let usage: Usage | undefined;
    try {
      const stream = ctx.modelRegistry.streamSimple(
        model,
        {
          ...(config.systemPrompt.trim() ? { systemPrompt: config.systemPrompt } : {}),
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: prompt }],
              timestamp: Date.now(),
            },
          ],
          tools: [SUBMIT_PLAN_TOOL],
        },
        {
          maxTokens,
          signal: event.signal,
          cacheRetention: "none",
          sessionId: uuidv7(),
          toolChoice: "auto",
          ...(config.thinkingLevel !== "off" ? { reasoning: config.thinkingLevel } : {}),
        },
      );
      const response = await stream.result();
      if (event.signal.aborted) throw new Error("Compaction cancelled");
      usage = response.usage;
      if (response.stopReason === "error") {
        notify(
          ctx,
          `context-plan: planning request failed (${response.errorMessage ?? "provider error"}); using deterministic fallback`,
          "warning",
        );
      } else {
        const toolArgs = extractSubmitPlanArgs(response.content);
        if (toolArgs === undefined) {
          notify(
            ctx,
            `context-plan: model did not call ${SUBMIT_PLAN_TOOL.name}; using deterministic fallback`,
            "warning",
          );
        } else {
          try {
            plan = parsePlanArguments(toolArgs);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            notify(ctx, `context-plan: invalid plan (${message}); using deterministic fallback`, "warning");
          }
        }
      }
    } catch (error) {
      if (event.signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `context-plan: planning request failed (${message}); using deterministic fallback`, "warning");
    }

    let resolved;
    let planSource: "model" | "fallback" = "model";
    try {
      resolved = plan ? validatePlan(plan, entries, budgetTokens) : undefined;
      if (!resolved) {
        planSource = "fallback";
        plan = fallbackPlan(entries);
        resolved = validatePlan(plan, entries, budgetTokens);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `context-plan: invalid plan (${message}); using deterministic fallback`, "warning");
      planSource = "fallback";
      plan = fallbackPlan(entries);
      resolved = validatePlan(plan, entries, budgetTokens);
    }

    const edits = buildEdits(entries, resolved);
    const nextTokens = resolved.tokens + resolved.summaryTokens;
    if (nextTokens >= event.preparation.tokensBefore) {
      notify(
        ctx,
        `context-plan: plan keeps ~${nextTokens} tokens of ${event.preparation.tokensBefore}; compaction may not free context`,
        "warning",
      );
    }
    let lastEditId: string | undefined;
    for (const edit of edits) {
      lastEditId = manager.appendContextEdit(edit.targetId, edit.replacement);
    }
    const firstKeptEntryId = resolved.earliestKeptId ?? lastEditId;
    if (!firstKeptEntryId) return;

    return {
      compaction: {
        summary: formatCompactionSummary(resolved.summary, sessionFile),
        firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        ...(usage ? { usage } : {}),
        details: {
          version: 1,
          sessionFile: sessionFile ?? null,
          model: `${model.provider}/${model.id}`,
          thinkingLevel: config.thinkingLevel,
          planSource,
          items: [...resolved.kept.values()],
          keptTokens: resolved.tokens,
          summaryTokens: resolved.summaryTokens,
        },
      },
    };
  });
}
