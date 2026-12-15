import type { Tool } from "@earendil-works/pi-ai";
import type { ContextEditableContent, ContextEditEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

type ProjectedEntry = SessionProjection["entries"][number];
export type AgentMessage = ProjectedEntry["messages"][number];

export interface ContextPlanOptions {
  /** Keep every human user message regardless of the model's selection. */
  preserveUserMessages: boolean;
  /** Maximum characters of each entry shown to the planning model. */
  maxPreviewChars: number;
}

export const DEFAULT_OPTIONS: ContextPlanOptions = {
  preserveUserMessages: true,
  maxPreviewChars: 2000,
};

export interface EntryView {
  id: string;
  index: number;
  role: string;
  messages: AgentMessage[];
  tokens: number;
  preview: string;
  toolCallIds: string[];
  toolResultCallId?: string;
  hasToolCalls: boolean;
  protected: boolean;
}

export interface CollectedEntries {
  all: EntryView[];
  candidates: EntryView[];
  protectedEntries: EntryView[];
  previousSummary?: string;
}

export interface PlanItem {
  id: string;
  rewrite?: string;
}

export interface Plan {
  items: PlanItem[];
  summary: string;
}

export interface ResolvedPlan {
  kept: Map<string, PlanItem>;
  summary: string;
  tokens: number;
  earliestKeptId?: string;
}

export interface EditOp {
  targetId: string;
  replacement: ContextEditEntry["replacement"];
}

type LooseBlock = {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
  name?: unknown;
  id?: unknown;
  arguments?: unknown;
};

type LooseMessage = {
  role?: unknown;
  content?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  customType?: unknown;
  summary?: unknown;
  command?: unknown;
  output?: unknown;
  exitCode?: unknown;
};

function asMessage(message: AgentMessage): LooseMessage {
  return message as unknown as LooseMessage;
}

function contentBlocks(message: AgentMessage): LooseBlock[] {
  const content = asMessage(message).content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.filter((block): block is LooseBlock => typeof block === "object" && block !== null);
}

function blockText(block: LooseBlock): string {
  if (block.type === "text" && typeof block.text === "string") return block.text;
  if (block.type === "thinking" && typeof block.thinking === "string") return block.thinking;
  if (block.type === "image") return "[image]";
  return "";
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…(+${text.length - maxChars} chars)`;
}

function renderMessage(message: AgentMessage, maxChars: number): string {
  const loose = asMessage(message);
  const role = typeof loose.role === "string" ? loose.role : "unknown";

  if (role === "assistant") {
    const parts: string[] = [];
    for (const block of contentBlocks(message)) {
      if (block.type === "thinking") continue;
      if (block.type === "text" && typeof block.text === "string") {
        if (block.text.trim()) parts.push(block.text);
      } else if (block.type === "toolCall") {
        const name = typeof block.name === "string" ? block.name : "tool";
        const args = JSON.stringify(block.arguments ?? {});
        parts.push(`[tool_call ${name}(${truncate(args, 300)})]`);
      }
    }
    return truncate(parts.join("\n"), maxChars);
  }

  if (role === "toolResult") {
    const toolName = typeof loose.toolName === "string" ? loose.toolName : "tool";
    const body = contentBlocks(message)
      .map(blockText)
      .filter((text) => text.length > 0)
      .join("\n");
    return `[tool_result ${toolName}] ${truncate(body, maxChars)}`;
  }

  if (role === "custom") {
    const customType = typeof loose.customType === "string" ? loose.customType : "custom";
    const body = contentBlocks(message)
      .map((block) => (block.type === "image" ? "[image]" : blockText(block)))
      .filter((text) => text.length > 0)
      .join("\n");
    return truncate(`[custom ${customType}] ${body}`, maxChars);
  }

  if (role === "bashExecution") {
    const command = typeof loose.command === "string" ? loose.command : "";
    const output = typeof loose.output === "string" ? loose.output : "";
    const exitCode = typeof loose.exitCode === "number" ? loose.exitCode : "?";
    return truncate(`[bash exit=${exitCode}] ${command}\n${output}`, maxChars);
  }

  const body = contentBlocks(message)
    .map((block) => (block.type === "image" ? "[image]" : blockText(block)))
    .filter((text) => text.length > 0)
    .join("\n");
  return truncate(body, maxChars);
}

function toolCallIdsOf(message: AgentMessage): string[] {
  if (asMessage(message).role !== "assistant") return [];
  return contentBlocks(message)
    .filter((block) => block.type === "toolCall" && typeof block.id === "string")
    .map((block) => block.id as string);
}

function entryTokens(messages: AgentMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateTokens(message as Parameters<typeof estimateTokens>[0]);
  }
  return total;
}

const EDITABLE_ROLES = new Set(["user", "assistant", "toolResult", "custom"]);

export function collectEntries(
  projection: SessionProjection,
  options: ContextPlanOptions,
): CollectedEntries {
  const all: EntryView[] = [];
  const candidates: EntryView[] = [];
  const protectedEntries: EntryView[] = [];
  let previousSummary: string | undefined;

  projection.entries.forEach((projected) => {
    if (projected.sourceEntry.type === "compaction") {
      if (!previousSummary && projected.sourceEntry.summary) {
        previousSummary = projected.sourceEntry.summary;
      }
      return;
    }
    if (projected.messages.length === 0) return;

    const onlyMessage = projected.messages[0];
    if (!onlyMessage) return;
    const first = asMessage(onlyMessage);
    const role = typeof first.role === "string" ? first.role : "unknown";
    if (!EDITABLE_ROLES.has(role)) return;
    // Context edits replace content for every message of the entry. Only entries
    // that project to one model message are safe to edit this way.
    if (projected.messages.length !== 1) return;

    const toolCallIds = toolCallIdsOf(onlyMessage);
    const toolResultCallId =
      role === "toolResult" && typeof first.toolCallId === "string" ? first.toolCallId : undefined;
    const isUser = role === "user" && projected.sourceEntry.type === "message";
    const protectedEntry = options.preserveUserMessages && isUser;

    const view: EntryView = {
      id: projected.sourceEntry.id,
      index: all.length,
      role,
      messages: projected.messages,
      tokens: entryTokens(projected.messages),
      preview: renderMessage(onlyMessage, options.maxPreviewChars),
      toolCallIds,
      hasToolCalls: toolCallIds.length > 0,
      protected: protectedEntry,
    };
    if (toolResultCallId !== undefined) view.toolResultCallId = toolResultCallId;

    all.push(view);
    if (protectedEntry) protectedEntries.push(view);
    else candidates.push(view);
  });

  const collected: CollectedEntries = { all, candidates, protectedEntries };
  if (previousSummary !== undefined) collected.previousSummary = previousSummary;
  return collected;
}

export function formatCandidateLine(entry: EntryView): string {
  return `[${entry.id}] ${entry.role} (~${entry.tokens} tok): ${entry.preview}`;
}

export const SUBMIT_PLAN_TOOL_NAME = "submit_compaction_plan";

export const SUBMIT_PLAN_TOOL: Tool = {
  name: SUBMIT_PLAN_TOOL_NAME,
  description:
    "Submit the context-compaction decision: the session entries to keep (optionally rewritten) and a concise handoff summary.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["items", "summary"],
    properties: {
      items: {
        type: "array",
        description:
          "Entries to keep, in any order. Omitted candidates are removed from future model context. Entries already listed here keep their original content unless rewrite is set.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: { type: "string", description: "Exact session entry id from the candidate list, for example c3d4e5f6." },
            rewrite: {
              type: "string",
              description:
                "Optional replacement for the entry's entire content. Do not rewrite assistant entries that contain tool calls.",
            },
          },
        },
      },
      summary: {
        type: "string",
        description: "Concise handoff summary covering goal, constraints, decisions, current state, and next steps.",
      },
    },
  },
};

export interface PromptInput {
  entries: CollectedEntries;
  sessionFile?: string;
  budgetTokens: number;
  template: string;
}

export function buildPlanPrompt(input: PromptInput): string {
  const { entries, sessionFile, budgetTokens, template } = input;
  const sessionLog = sessionFile ?? "(ephemeral session — no session file)";
  const lines = entries.candidates.map(formatCandidateLine).join("\n");
  const protectedNote =
    entries.protectedEntries.length > 0
      ? `All user messages (${entries.protectedEntries.length}) are protected: they are kept automatically, cannot be dropped or rewritten, and are not listed below.`
      : "";
  const previousSummary = entries.previousSummary
    ? `<previous_summary>\n${entries.previousSummary}\n</previous_summary>`
    : "(none)";
  const variables: Record<string, string> = {
    sessionLog,
    protectedCount: String(entries.protectedEntries.length),
    protectedNote,
    budgetTokens: String(budgetTokens),
    previousSummary,
    candidates: lines,
    toolName: SUBMIT_PLAN_TOOL_NAME,
  };
  let prompt = template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => variables[name] ?? match);
  if (!template.includes("{{candidates}}")) {
    prompt += `\n\n<candidates>\n${lines}\n</candidates>`;
  }
  return prompt;
}

export function parsePlanArguments(raw: unknown): Plan {
  if (typeof raw !== "object" || raw === null) throw new Error("plan arguments must be a JSON object");
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.items)) throw new Error("plan.items must be an array");
  if (typeof record.summary !== "string" || !record.summary.trim()) {
    throw new Error("plan.summary must be a non-empty string");
  }
  const items: PlanItem[] = [];
  for (const item of record.items) {
    if (typeof item !== "object" || item === null) throw new Error("plan item must be an object");
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || !entry.id.trim()) throw new Error("plan item id is required");
    if (entry.rewrite !== undefined && typeof entry.rewrite !== "string") {
      throw new Error(`rewrite for ${entry.id} must be a string`);
    }
    const planItem: PlanItem = { id: entry.id.trim() };
    if (typeof entry.rewrite === "string") {
      if (!entry.rewrite.trim()) throw new Error(`rewrite for ${entry.id} is empty`);
      planItem.rewrite = entry.rewrite;
    }
    items.push(planItem);
  }
  return { items, summary: record.summary.trim() };
}

export function extractSubmitPlanArgs(content: readonly unknown[]): unknown {
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const record = block as { type?: unknown; name?: unknown; arguments?: unknown };
    if (record.type === "toolCall" && record.name === SUBMIT_PLAN_TOOL_NAME) {
      return record.arguments;
    }
  }
  return undefined;
}

function pairIndex(all: readonly EntryView[]): {
  calls: Map<string, EntryView>;
  results: Map<string, EntryView>;
} {
  const calls = new Map<string, EntryView>();
  const results = new Map<string, EntryView>();
  for (const entry of all) {
    for (const id of entry.toolCallIds) calls.set(id, entry);
    if (entry.toolResultCallId) results.set(entry.toolResultCallId, entry);
  }
  return { calls, results };
}

export function validatePlan(
  plan: Plan,
  entries: CollectedEntries,
  budgetTokens: number,
): ResolvedPlan {
  const candidateById = new Map(entries.candidates.map((entry) => [entry.id, entry]));
  const kept = new Map<string, PlanItem>();

  for (const item of plan.items) {
    if (kept.has(item.id)) throw new Error(`duplicate id in plan: ${item.id}`);
    const entry = candidateById.get(item.id);
    if (!entry) throw new Error(`unknown or protected id in plan: ${item.id}`);
    if (item.rewrite !== undefined && entry.hasToolCalls) {
      throw new Error(`cannot rewrite assistant entry with tool calls: ${item.id}`);
    }
    kept.set(item.id, item);
  }

  for (const entry of entries.protectedEntries) {
    kept.set(entry.id, { id: entry.id });
  }

  const { calls, results } = pairIndex(entries.all);
  // Repair tool call/result pairs before budgeting so a pair is never split.
  const queue = [...kept.keys()];
  while (queue.length > 0) {
    const id = queue.pop();
    if (id === undefined) continue;
    const entry = entries.all.find((candidate) => candidate.id === id);
    if (!entry) continue;
    for (const callId of entry.toolCallIds) {
      const result = results.get(callId);
      if (!result) throw new Error(`kept tool call ${callId} has no visible tool result`);
      if (!kept.has(result.id)) {
        kept.set(result.id, { id: result.id });
        queue.push(result.id);
      }
    }
    if (entry.toolResultCallId) {
      const call = calls.get(entry.toolResultCallId);
      if (!call) throw new Error(`kept tool result ${entry.toolResultCallId} has no visible tool call`);
      if (!kept.has(call.id)) {
        kept.set(call.id, { id: call.id });
        queue.push(call.id);
      }
    }
  }

  // Budget trimming drops the oldest trimmable tool pair / entry first.
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== undefined && parent.get(root) !== root) {
      root = parent.get(root) as string;
    }
    let current = id;
    while (current !== root) {
      const next = parent.get(current) as string;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const entry of entries.all) {
    parent.set(entry.id, entry.id);
  }
  for (const [callId, call] of calls) {
    const result = results.get(callId);
    if (result) union(call.id, result.id);
  }

  const units = new Map<string, EntryView[]>();
  for (const entry of entries.all) {
    if (!kept.has(entry.id)) continue;
    const root = find(entry.id);
    const unit = units.get(root) ?? [];
    unit.push(entry);
    units.set(root, unit);
  }
  const protectedTokens = entries.protectedEntries.reduce((sum, entry) => sum + entry.tokens, 0);
  const limit = Math.max(0, budgetTokens);
  const effectiveLimit = Math.max(limit, protectedTokens);
  let total = [...kept.keys()].reduce((sum, id) => {
    const entry = entries.all.find((candidate) => candidate.id === id);
    return sum + (entry?.tokens ?? 0);
  }, 0);

  const trimmable = [...units.values()]
    .filter((unit) => !unit.some((entry) => entry.protected))
    .sort((a, b) => Math.min(...a.map((entry) => entry.index)) - Math.min(...b.map((entry) => entry.index)));
  for (const unit of trimmable) {
    if (total <= effectiveLimit) break;
    for (const entry of unit) {
      kept.delete(entry.id);
      total -= entry.tokens;
    }
  }

  const orderedItems: PlanItem[] = [];
  let earliestKeptId: string | undefined;
  for (const entry of entries.all) {
    const item = kept.get(entry.id);
    if (!item) continue;
    orderedItems.push(item);
    if (earliestKeptId === undefined) earliestKeptId = entry.id;
  }

  const resolved: ResolvedPlan = {
    kept: new Map(orderedItems.map((item) => [item.id, item])),
    summary: plan.summary,
    tokens: total,
  };
  if (earliestKeptId !== undefined) resolved.earliestKeptId = earliestKeptId;
  return resolved;
}

function alreadyPrefixed(blocks: readonly LooseBlock[], id: string): boolean {
  const first = blocks[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return false;
  return first.text === `[${id}]` || first.text.startsWith(`[${id}] `);
}

function prefixBlock(id: string): LooseBlock {
  return { type: "text", text: `[${id}]` };
}

function prefixedContent(entry: EntryView): ContextEditableContent | undefined {
  const message = entry.messages[0];
  if (!message) return undefined;
  const loose = asMessage(message);
  const role = entry.role;
  const rawContent = loose.content;
  const blocks: LooseBlock[] =
    typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : contentBlocks(message).map((block) => ({ ...block }));

  const hasThinking = role === "assistant" && blocks.some((block) => block.type === "thinking");
  if (alreadyPrefixed(blocks, entry.id) && !hasThinking) return undefined;

  const withoutOwnPrefix = alreadyPrefixed(blocks, entry.id) ? blocks.slice(1) : blocks;
  const body =
    role === "assistant"
      ? withoutOwnPrefix.filter((block) => block.type !== "thinking")
      : withoutOwnPrefix;
  return [prefixBlock(entry.id), ...body] as unknown as ContextEditableContent;
}

export function buildEdits(entries: CollectedEntries, resolved: ResolvedPlan): EditOp[] {
  const edits: EditOp[] = [];
  for (const entry of entries.all) {
    const kept = resolved.kept.get(entry.id);
    if (!kept) {
      edits.push({ targetId: entry.id, replacement: null });
      continue;
    }
    if (kept.rewrite !== undefined) {
      edits.push({
        targetId: entry.id,
        replacement: {
          content: [{ type: "text", text: `[${entry.id}] ${kept.rewrite}` }],
        },
      });
      continue;
    }
    const content = prefixedContent(entry);
    if (content !== undefined) {
      edits.push({ targetId: entry.id, replacement: { content } });
    }
  }
  return edits;
}

export function formatCompactionSummary(summary: string, sessionFile?: string): string {
  const logLine = sessionFile
    ? `Session log: ${sessionFile}\nEntry ids in this context are permanent session entry ids (for example [c3d4e5f6]); use them to look up dropped details in the log when needed.`
    : "Session log: unavailable (ephemeral session).";
  return `${logLine}\n\n<summary>\n${summary}\n</summary>`;
}
