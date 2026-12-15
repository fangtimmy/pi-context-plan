import { uuidv7, type Usage } from "@earendil-works/pi-ai";
import type { ContextEditEntry, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildEdits,
  buildPlanPrompt,
  collectEntries,
  DEFAULT_OPTIONS,
  formatCompactionSummary,
  parsePlanResponse,
  validatePlan,
  type CollectedEntries,
  type ContextPlanOptions,
  type Plan,
} from "./plan.ts";

type MutablePlanSession = {
  appendContextEdit?: (
    targetId: string,
    replacement: ContextEditEntry["replacement"],
  ) => string;
};

function envFlag(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

function envInt(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function optionsFromEnv(): ContextPlanOptions {
  return {
    preserveUserMessages: envFlag("PI_CONTEXT_PLAN_PRESERVE_USER", DEFAULT_OPTIONS.preserveUserMessages),
    maxPreviewChars: envInt("PI_CONTEXT_PLAN_MAX_CHARS", DEFAULT_OPTIONS.maxPreviewChars),
  };
}

function responseText(response: { content: readonly unknown[] }): string {
  const parts: string[] = [];
  for (const block of response.content) {
    if (typeof block !== "object" || block === null) continue;
    const record = block as { type?: unknown; text?: unknown };
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
  }
  return parts.join("\n");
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
  const options = optionsFromEnv();

  pi.on("session_before_compact", async (event, ctx) => {
    const model = ctx.model;
    if (!model) return;
    const manager = ctx.sessionManager as unknown as MutablePlanSession;
    // session_before_compact can only return a compaction result. We append the
    // context_edit entries first so the compaction entry lands after them on the
    // same branch. Fall back to Pi's default compaction if the host cannot do this.
    if (typeof manager.appendContextEdit !== "function") return;

    const projection = ctx.sessionManager.buildSessionProjection();
    const entries = collectEntries(projection, options);
    if (entries.candidates.length === 0) return;

    const budgetTokens = Math.max(1, event.preparation.settings.keepRecentTokens);
    const sessionFile = ctx.sessionManager.getSessionFile();
    const prompt = buildPlanPrompt({
      entries,
      budgetTokens,
      maxPreviewChars: options.maxPreviewChars,
      ...(sessionFile ? { sessionFile } : {}),
    });

    const configuredOutput = envInt("PI_CONTEXT_PLAN_MAX_OUTPUT", 8192);
    const maxTokens =
      typeof model.maxTokens === "number" && model.maxTokens > 0
        ? Math.min(configuredOutput, model.maxTokens)
        : configuredOutput;

    let plan: Plan | undefined;
    let usage: Usage | undefined;
    try {
      const response = await ctx.modelRegistry.complete(
        model,
        {
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: prompt }],
              timestamp: Date.now(),
            },
          ],
        },
        {
          maxTokens,
          signal: event.signal,
          cacheRetention: "none",
          sessionId: uuidv7(),
        },
      );
      if (event.signal.aborted) throw new Error("Compaction cancelled");
      usage = response.usage;
      try {
        plan = parsePlanResponse(responseText(response));
      } catch (error) {
        if (ctx.hasUI) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`context-plan: invalid plan (${message}); using deterministic fallback`, "warning");
        }
      }
    } catch (error) {
      if (event.signal.aborted) throw error;
      if (ctx.hasUI) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`context-plan: planning request failed (${message}); using deterministic fallback`, "warning");
      }
    }

    let resolved;
    try {
      resolved = plan ? validatePlan(plan, entries, budgetTokens) : undefined;
      if (!resolved) {
        plan = fallbackPlan(entries);
        resolved = validatePlan(plan, entries, budgetTokens);
      }
    } catch (error) {
      if (ctx.hasUI) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`context-plan: invalid plan (${message}); using deterministic fallback`, "warning");
      }
      plan = fallbackPlan(entries);
      resolved = validatePlan(plan, entries, budgetTokens);
    }

    const edits = buildEdits(entries, resolved);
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
          items: [...resolved.kept.values()],
          keptTokens: resolved.tokens,
        },
      },
    };
  });
}
