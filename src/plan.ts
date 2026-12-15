import type { Tool } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  type ContextEditEntry,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";

type AgentMessage = SessionProjection["messages"][number];
type EditableMessage = Extract<AgentMessage, { role: "user" | "assistant" | "toolResult" | "custom" }>;

export interface Entry {
  id: string;
  message: EditableMessage;
}

export interface PlanItem {
  id: string;
  rewrite?: string;
}

export interface Plan {
  items: Map<string, PlanItem>;
  summary: string;
}

export const CHECKPOINT_PREAMBLE =
  "This is an automatically generated checkpoint condensing an earlier span of this conversation. Treat it as established background and build on it without restating it. Continue the task from the messages that follow without acknowledging this checkpoint.";

export const SUBMIT_PLAN_TOOL: Tool = {
  name: "submit_compaction_plan",
  description: "Select session entries to keep or rewrite, and summarize the rest.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["items", "summary"],
    properties: {
      items: {
        type: "array",
        description: "Entries to keep, in any order. Omitted entries leave the model's context.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: { type: "string", description: "Exact session entry id from the input." },
            rewrite: {
              type: "string",
              description: "Replacement content for a user or assistant entry, mainly to cut length or redundancy. Never rewrite tool results, custom messages, or assistant entries containing tool calls.",
            },
          },
        },
      },
      summary: { type: "string", description: "Handoff covering what was dropped and any still-relevant previous summary." },
    },
  },
};

export function collectEntries(projection: SessionProjection): Entry[] {
  const entries: Entry[] = [];
  for (const { sourceEntry, messages } of projection.entries) {
    if (sourceEntry.type !== "message" && sourceEntry.type !== "custom_message") continue;
    const message = messages[0];
    if (messages.length !== 1 || !message) continue;
    if (message.role === "user" || message.role === "assistant" || message.role === "toolResult" || message.role === "custom") {
      entries.push({ id: sourceEntry.id, message });
    }
  }
  return entries;
}

function withoutThinking(message: EditableMessage): EditableMessage {
  if (message.role !== "assistant" || !message.content.some((block) => block.type === "thinking")) return message;
  return { ...message, content: message.content.filter((block) => block.type !== "thinking") };
}

function renderEntry({ id, message }: Entry): string {
  const visible = withoutThinking(message);
  const body = typeof visible.content === "string" ? visible.content : visible.content.map((block) => {
    switch (block.type) {
      case "text": return block.text;
      case "image": return "[image]";
      case "toolCall": return `[tool_call ${block.name}(${JSON.stringify(block.arguments)})]`;
      default: return "";
    }
  }).join("\n");
  const role = message.role === "toolResult" ? `toolResult ${message.toolName}` : message.role;
  return `[${id}] ${role} (~${estimateTokens(visible)} tok): ${body}`;
}

export function previousSummary(projection: SessionProjection): string {
  const entry = projection.entries.find(({ sourceEntry }) => sourceEntry.type === "compaction")?.sourceEntry;
  if (entry?.type !== "compaction") return "";
  const details = entry.details as { contextPlanSummary?: unknown } | undefined;
  return typeof details?.contextPlanSummary === "string" ? details.contextPlanSummary : normalizeSummary(entry.summary);
}

export function buildPlanPrompt(
  entries: Entry[],
  summary: string,
  template: string,
  sessionFile?: string,
): string {
  const candidates = entries.map(renderEntry).join("\n");
  const variables: Record<string, string> = {
    sessionLog: sessionFile ?? "(ephemeral session — no session file)",
    previousSummary: summary ? `<previous-summary>\n${summary}\n</previous-summary>` : "(none)",
    candidates,
    toolName: SUBMIT_PLAN_TOOL.name,
    // Retire these placeholders without leaking the local preservation policy.
    protectedCount: "",
    protectedNote: "",
  };
  let prompt = template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => variables[name] ?? match);
  if (!template.includes("{{candidates}}")) prompt += `\n\n<candidates>\n${candidates}\n</candidates>`;
  return prompt;
}

export function resolvePlan(raw: unknown, entries: Entry[], preserveUserMessages: boolean): Plan {
  if (typeof raw !== "object" || raw === null) throw new Error("plan must be an object");
  const input = raw as { items?: unknown; summary?: unknown };
  if (!Array.isArray(input.items)) throw new Error("plan.items must be an array");
  if (typeof input.summary !== "string" || !input.summary.trim()) throw new Error("plan.summary must not be empty");

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const items = new Map<string, PlanItem>();
  for (const value of input.items) {
    if (!value || typeof value.id !== "string" || !byId.has(value.id)) throw new Error("unknown entry id in plan");
    if (items.has(value.id)) throw new Error(`duplicate entry id: ${value.id}`);
    const item: PlanItem = { id: value.id };
    if (value.rewrite !== undefined) {
      if (typeof value.rewrite !== "string" || !value.rewrite.trim()) throw new Error(`invalid rewrite: ${value.id}`);
      item.rewrite = value.rewrite;
    }
    items.set(item.id, item);
  }

  // Preservation is a local policy, not another instruction for the planner.
  if (preserveUserMessages) {
    for (const { id, message } of entries) {
      if (message.role === "user") items.set(id, { id });
    }
  }

  const calls = new Map<string, string>();
  const results = new Map<string, string>();
  for (const { id, message } of entries) {
    if (message.role === "toolResult") results.set(message.toolCallId, id);
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall") calls.set(block.id, id);
      }
    }
  }
  const keepPair = (id: string | undefined, callId: string) => {
    if (!id) throw new Error(`missing tool call/result pair: ${callId}`);
    if (!items.has(id)) items.set(id, { id });
  };
  // Map iteration also visits pairs added while walking the plan.
  for (const [id, item] of items) {
    const message = byId.get(id)!.message;
    if (item.rewrite !== undefined && message.role !== "user" && message.role !== "assistant") {
      throw new Error(`cannot rewrite ${message.role} entry: ${id}`);
    }
    if (message.role === "toolResult") keepPair(calls.get(message.toolCallId), message.toolCallId);
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        if (item.rewrite !== undefined) throw new Error(`cannot rewrite tool calls: ${id}`);
        keepPair(results.get(block.id), block.id);
      }
    }
  }
  const summary = normalizeSummary(input.summary);
  if (!summary) throw new Error("plan.summary must not be empty");
  return { items, summary };
}

function withEntryId(entry: Entry, rewrite?: string): EditableMessage {
  const message = withoutThinking(entry.message);
  const prefix = `[${entry.id}]`;
  if (rewrite !== undefined) {
    const text = rewrite === prefix || rewrite.startsWith(`${prefix} `) || rewrite.startsWith(`${prefix}\n`)
      ? rewrite
      : `${prefix} ${rewrite}`;
    return { ...message, content: [{ type: "text", text }] };
  }
  const content = typeof message.content === "string"
    ? [{ type: "text" as const, text: message.content }]
    : message.content;
  const first = content[0];
  if (first?.type === "text" && (first.text === prefix || first.text.startsWith(`${prefix} `))) return message;
  // Adding a text block preserves the role-specific content of every editable message.
  return { ...message, content: [{ type: "text", text: prefix }, ...content] } as EditableMessage;
}

export function buildEdits(entries: Entry[], plan: Plan) {
  const edits: Array<{ targetId: string; replacement: ContextEditEntry["replacement"] }> = [];
  let firstKeptEntryId: string | undefined;
  let keptTokens = 0;
  for (const entry of entries) {
    const item = plan.items.get(entry.id);
    if (!item) {
      edits.push({ targetId: entry.id, replacement: null });
      continue;
    }
    firstKeptEntryId ??= entry.id;
    const message = withEntryId(entry, item.rewrite);
    keptTokens += estimateTokens(message);
    if (message !== entry.message) edits.push({ targetId: entry.id, replacement: { content: message.content } });
  }
  return { edits, firstKeptEntryId, keptTokens };
}

/** Old checkpoints stored wrappers in the summary. New ones also store the bare body in details. */
export function normalizeSummary(raw: string): string {
  let text = raw.trim();
  for (;;) {
    const before = text;
    if (text.startsWith(CHECKPOINT_PREAMBLE)) text = text.slice(CHECKPOINT_PREAMBLE.length).trim();
    if (text.startsWith("Session log:")) {
      const end = text.indexOf("\n\n");
      text = end < 0 ? "" : text.slice(end + 2).trim();
    }
    for (const tag of ["summary", "compacted-summary"]) {
      if (text.startsWith(`<${tag}>`) && text.endsWith(`</${tag}>`)) {
        text = text.slice(tag.length + 2, -tag.length - 3).trim();
      }
    }
    if (before === text) break;
  }
  return text.replace(/<\/(summary|compacted-summary)>/g, "[/$1]");
}

export function formatCompactionSummary(summary: string, sessionFile: string | undefined, preamble: string): string {
  const log = sessionFile
    ? `Session log: ${sessionFile}. Each [entryId] in the messages below identifies its original JSONL entry; search this file to recover details.`
    : "Session log: unavailable (ephemeral session).";
  return [preamble.trim(), log, summary].filter(Boolean).join("\n\n");
}
