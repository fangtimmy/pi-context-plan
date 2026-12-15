import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PROMPT_TEMPLATE } from "../src/config.ts";
import {
  buildEdits,
  buildPlanPrompt,
  CHECKPOINT_PREAMBLE,
  collectEntries,
  DEFAULT_OPTIONS,
  extractSubmitPlanArgs,
  formatCompactionSummary,
  normalizeSummary,
  parsePlanArguments,
  SUBMIT_PLAN_TOOL_NAME,
  validatePlan,
  type CollectedEntries,
  type EntryView,
} from "../src/plan.ts";
import { copyRealSession, REAL_SESSION, messageText } from "./helpers.ts";

const skipReal = !existsSync(REAL_SESSION);

describe("plan tool arguments", () => {
  test("accepts structured arguments with optional rewrite", () => {
    const plan = parsePlanArguments({
      items: [{ id: "abcd1234" }, { id: "ef567890", rewrite: "condensed" }],
      summary: "keep going",
    });
    expect(plan.items).toEqual([
      { id: "abcd1234" },
      { id: "ef567890", rewrite: "condensed" },
    ]);
    expect(plan.summary).toBe("keep going");
  });

  test("extracts only the dedicated output tool call", () => {
    expect(
      extractSubmitPlanArgs([
        { type: "text", text: 'just prose {"items":[]}' },
        { type: "toolCall", name: "other_tool", arguments: { items: [] } },
        {
          type: "toolCall",
          name: SUBMIT_PLAN_TOOL_NAME,
          arguments: { items: [{ id: "abcd1234" }], summary: "ok" },
        },
      ]),
    ).toEqual({ items: [{ id: "abcd1234" }], summary: "ok" });
    expect(extractSubmitPlanArgs([{ type: "text", text: "{\"items\":[],\"summary\":\"x\"}" }])).toBeUndefined();
  });

  test("rejects malformed and incomplete arguments", () => {
    expect(() => parsePlanArguments(null)).toThrow();
    expect(() => parsePlanArguments({ items: [], summary: "" })).toThrow();
    expect(() => parsePlanArguments({ items: [{ rewrite: "x" }], summary: "s" })).toThrow();
    expect(() => parsePlanArguments({ items: [{ id: "a", rewrite: 1 }], summary: "s" })).toThrow();
  });
});

describe.skipIf(skipReal)("collection from the real session", () => {
  test("keeps user messages protected and out of the candidate list", async () => {
    const { dir, file } = await copyRealSession();
    try {
      const manager = SessionManager.open(file);
      const projection = manager.buildSessionProjection();
      const withProtection = collectEntries(projection, DEFAULT_OPTIONS);
      expect(withProtection.all.length).toBeGreaterThan(50);
      expect(withProtection.protectedEntries.length).toBeGreaterThan(0);
      expect(withProtection.protectedEntries.every((entry) => entry.role === "user")).toBe(true);
      expect(withProtection.candidates.some((entry) => entry.role === "user")).toBe(false);
      expect(withProtection.candidates.every((entry) => entry.id.length > 0)).toBe(true);
      expect(withProtection.candidates.every((entry) => !entry.preview.includes('"type":"thinking"'))).toBe(true);
      // Entries are rendered whole: the largest candidate keeps its full content.
      expect(Math.max(...withProtection.candidates.map((entry) => entry.preview.length))).toBeGreaterThan(4000);

      const withoutProtection = collectEntries(projection, {
        ...DEFAULT_OPTIONS,
        preserveUserMessages: false,
      });
      expect(withoutProtection.protectedEntries).toHaveLength(0);
      expect(withoutProtection.candidates.some((entry) => entry.role === "user")).toBe(true);

      const prompt = buildPlanPrompt({
        entries: withProtection,
        sessionFile: file,
        budgetTokens: 20_000,
        template: DEFAULT_PROMPT_TEMPLATE,
      });
      expect(prompt).toContain(file);
      expect(prompt).toContain("protected");
      expect(prompt).toContain("<candidates>");
      for (const entry of withProtection.candidates.slice(0, 5)) {
        expect(prompt).toContain(`[${entry.id}]`);
      }
      for (const entry of withProtection.protectedEntries) {
        expect(prompt).not.toContain(`[${entry.id}]`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(skipReal)("validation and application on the real session", () => {
  test("rejects unknown ids, duplicates, and rewrites of tool-call assistants", async () => {
    const { dir, file } = await copyRealSession();
    try {
      const manager = SessionManager.open(file);
      const entries = collectEntries(manager.buildSessionProjection(), DEFAULT_OPTIONS);
      const firstId = entries.candidates[0]!.id;
      expect(() => validatePlan({ items: [{ id: "deadbeef" }], summary: "x" }, entries, 20_000)).toThrow(
        /unknown or protected/,
      );
      expect(() =>
        validatePlan(
          { items: [{ id: firstId }, { id: firstId }], summary: "x" },
          entries,
          20_000,
        ),
      ).toThrow(/duplicate/);

      const toolAssistant = entries.candidates.find((entry) => entry.hasToolCalls);
      expect(toolAssistant).toBeDefined();
      expect(() =>
        validatePlan(
          { items: [{ id: toolAssistant!.id, rewrite: "bad" }], summary: "x" },
          entries,
          20_000,
        ),
      ).toThrow(/tool calls/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repairs tool pairs, trims over budget oldest-first, and keeps protected users", async () => {
    const { dir, file } = await copyRealSession();
    try {
      const manager = SessionManager.open(file);
      const entries = collectEntries(manager.buildSessionProjection(), DEFAULT_OPTIONS);
      const toolCall = entries.candidates.find((entry) => entry.hasToolCalls)!;
      const resolved = validatePlan(
        { items: [{ id: toolCall.id }], summary: "x" },
        entries,
        20_000,
      );
      for (const callId of toolCall.toolCallIds) {
        const result = entries.all.find((entry) => entry.toolResultCallId === callId);
        expect(result).toBeDefined();
        expect(resolved.kept.has(result!.id)).toBe(true);
      }
      for (const user of entries.protectedEntries) {
        expect(resolved.kept.has(user.id)).toBe(true);
      }

      const allIds = entries.candidates.map((entry) => ({ id: entry.id }));
      const budget = Math.max(
        entries.protectedEntries.reduce((sum, entry) => sum + entry.tokens, 0) + 1,
        10,
      );
      const trimmed = validatePlan({ items: allIds, summary: "x" }, entries, budget);
      expect(trimmed.tokens).toBeLessThanOrEqual(budget);
      for (const user of entries.protectedEntries) {
        expect(trimmed.kept.has(user.id)).toBe(true);
      }
      // Trimming removes non-protected units rather than keeping everything.
      expect(trimmed.kept.size).toBeLessThan(entries.protectedEntries.length + entries.candidates.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("applies context edits and compaction to produce a clean projection", async () => {
    const { dir, file } = await copyRealSession();
    try {
      const manager = SessionManager.open(file);
      const before = manager.buildSessionProjection();
      const entries = collectEntries(before, DEFAULT_OPTIONS);
      const protectedIds = new Set(entries.protectedEntries.map((entry) => entry.id));
      const rewriteable = entries.candidates.find(
        (entry) => entry.role === "assistant" && !entry.hasToolCalls && entry.preview.trim().length > 0,
      )!;
      const toolCall = entries.candidates.find((entry) => entry.hasToolCalls)!;
      const plainKeep = entries.candidates.find(
        (entry) =>
          entry.id !== rewriteable.id &&
          entry.id !== toolCall.id &&
          !entry.hasToolCalls &&
          entry.toolResultCallId === undefined,
      )!;
      const plainKeepText = messageText(plainKeep.messages[0] as { content?: unknown });
      const dropped = entries.candidates.find(
        (entry) =>
          !entry.hasToolCalls &&
          entry.toolResultCallId === undefined &&
          ![rewriteable.id, toolCall.id, plainKeep.id].includes(entry.id),
      )!;

      const resolved = validatePlan(
        {
          items: [
            { id: rewriteable.id, rewrite: "short replacement" },
            { id: plainKeep.id },
            { id: toolCall.id },
          ],
          summary: "handoff summary",
        },
        entries,
        20_000,
      );
      const edits = buildEdits(entries, resolved);
      let lastEditId: string | undefined;
      for (const edit of edits) {
        lastEditId = manager.appendContextEdit(edit.targetId, edit.replacement);
      }
      const firstKept = resolved.earliestKeptId ?? lastEditId!;
      manager.appendCompaction(
        formatCompactionSummary(resolved.summary, file),
        firstKept,
        10_000,
        { version: 1, sessionFile: file, items: [...resolved.kept.values()] },
        true,
      );

      const next = manager.buildSessionProjection();
      const compaction = next.entries[0]!.sourceEntry;
      expect(compaction.type).toBe("compaction");
      if (compaction.type === "compaction") {
        expect(compaction.summary).toContain(file);
        expect(compaction.summary).toContain("handoff summary");
        // Pi adds the <summary> wrapper when it projects the entry; the stored body
        // must stay tag-free so the model never sees two nested wrappers.
        expect(compaction.summary).not.toContain("<summary>");
      }

      const llm = convertToLlm(next.entries.flatMap((entry) => entry.messages) as never) as Array<{
        content: string | Array<{ text?: string }>;
      }>;
      const summaryText = llm
        .map((message) => (typeof message.content === "string" ? message.content : message.content.map((block) => block.text ?? "").join("\n")))
        .find((text) => text.includes("compacted into the following summary"));
      expect(summaryText).toBeDefined();
      expect(summaryText!.match(/<summary>/g)).toHaveLength(1);
      expect(summaryText!.match(/<\/summary>/g)).toHaveLength(1);
      expect(summaryText).toContain(CHECKPOINT_PREAMBLE);

      const visible = next.entries.filter((entry) => entry.messages.length > 0);
      const visibleIds = new Set(visible.map((entry) => entry.sourceEntry.id));
      expect(visibleIds.has(rewriteable.id)).toBe(true);
      expect(visibleIds.has(plainKeep.id)).toBe(true);
      expect(visibleIds.has(toolCall.id)).toBe(true);
      expect(visibleIds.has(dropped.id)).toBe(false);
      for (const id of protectedIds) expect(visibleIds.has(id)).toBe(true);

      const rewritten = visible.find((entry) => entry.sourceEntry.id === rewriteable.id)!;
      expect(messageText(rewritten.messages[0] as { content?: unknown })).toContain("short replacement");
      expect(messageText(rewritten.messages[0] as { content?: unknown })).toContain(`[${rewriteable.id}]`);

      const plain = visible.find((entry) => entry.sourceEntry.id === plainKeep.id)!;
      expect(messageText(plain.messages[0] as { content?: unknown })).toContain(`[${plainKeep.id}]`);
      const head = plainKeepText.trim().slice(0, 30);
      if (head) expect(messageText(plain.messages[0] as { content?: unknown })).toContain(head);

      const calls = new Set<string>();
      const results = new Set<string>();
      let thinking = 0;
      let unprefixed = 0;
      const prefixedIds = new Set<string>();
      for (const entry of visible) {
        for (const message of entry.messages) {
          const blocks = Array.isArray((message as { content?: unknown }).content)
            ? ((message as { content: Array<{ type?: unknown; id?: unknown; text?: unknown }> }).content)
            : [];
          for (const block of blocks) {
            if (block.type === "thinking") thinking++;
            if (block.type === "toolCall" && typeof block.id === "string") calls.add(block.id);
          }
          if ((message as { role?: unknown }).role === "toolResult") {
            results.add((message as { toolCallId: string }).toolCallId);
          }
          if (entry.sourceEntry.type === "message") {
            const first = blocks[0];
            if (first?.type === "text" && typeof first.text === "string" && first.text.startsWith(`[${entry.sourceEntry.id}]`)) {
              prefixedIds.add(entry.sourceEntry.id);
            } else {
              unprefixed++;
            }
          }
        }
      }
      expect(thinking).toBe(0);
      expect(unprefixed).toBe(0);
      expect([...calls].filter((id) => !results.has(id))).toEqual([]);
      expect([...results].filter((id) => !calls.has(id))).toEqual([]);
      expect(prefixedIds.has(rewriteable.id)).toBe(true);
      expect(prefixedIds.has(plainKeep.id)).toBe(true);

      // A second compaction must not double-prefix surviving entries.
      const secondEntries = collectEntries(next, DEFAULT_OPTIONS);
      const surviving: EntryView = secondEntries.candidates.find((entry) => entry.id === plainKeep.id)!;
      const secondResolved = validatePlan(
        { items: [{ id: surviving.id }], summary: "second" },
        secondEntries,
        20_000,
      );
      const secondEdits = buildEdits(secondEntries, secondResolved).filter(
        (edit) => edit.targetId === surviving.id,
      );
      expect(secondEdits).toHaveLength(0);
      expect(surviving.preview.match(new RegExp(`\\[${surviving.id}\\]`, "g"))?.length).toBe(1);
      const extra = secondEntries.candidates.find(
        (entry) => entry.id !== surviving.id && !entry.hasToolCalls && !entry.toolResultCallId,
      );
      if (extra) {
        const extraResolved = validatePlan(
          { items: [{ id: surviving.id }, { id: extra.id }], summary: "second" },
          secondEntries,
          20_000,
        );
        const prefixEdits = buildEdits(secondEntries, extraResolved).filter(
          (edit) => edit.targetId === surviving.id && edit.replacement !== null,
        );
        expect(prefixEdits).toHaveLength(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function fakeEntry(id: string, index: number, tokens: number, role = "user"): EntryView {
  return {
    id,
    index,
    role,
    messages: [],
    tokens,
    preview: `entry ${id}`,
    toolCallIds: [],
    hasToolCalls: false,
    protected: false,
  };
}

function fakeEntries(count: number, tokens = 50): CollectedEntries {
  const all = Array.from({ length: count }, (_, index) => fakeEntry(`e${index + 1}`, index, tokens));
  return { all, candidates: all, protectedEntries: [] };
}

describe("summary shape", () => {
  test("normalizeSummary reduces every stored shape to the bare body", () => {
    expect(normalizeSummary("<summary>\nState:\n- a\n</summary>")).toBe("State:\n- a");
    expect(
      normalizeSummary(
        "Session log: /tmp/s.jsonl\nEntry ids in this context are permanent session entry ids.\n\n<summary>\nState:\n- a\n</summary>",
      ),
    ).toBe("State:\n- a");
    expect(normalizeSummary(`${CHECKPOINT_PREAMBLE}\n\nSession log: /tmp/s.jsonl\n\nState:\n- a`)).toBe("State:\n- a");
    // A closing tag the planning model wrote itself would end Pi's wrapper early.
    expect(normalizeSummary("State:\n- use </summary> carefully")).toBe("State:\n- use [/summary] carefully");
    const normalized = normalizeSummary("State:\n- a");
    expect(normalizeSummary(normalized)).toBe(normalized);
  });

  test("formatCompactionSummary leaves the wrapper to Pi", () => {
    const text = formatCompactionSummary("<summary>\nState:\n- done\n</summary>", "/tmp/s.jsonl");
    expect(text).toContain(CHECKPOINT_PREAMBLE);
    expect(text).toContain("/tmp/s.jsonl");
    expect(text).not.toContain("<summary>");
    expect(normalizeSummary(text)).toBe("State:\n- done");
  });
});

describe("plan prompt layout", () => {
  test("candidates come before the rules and the tool call comes last", () => {
    const prompt = buildPlanPrompt({
      entries: fakeEntries(3),
      sessionFile: "/tmp/s.jsonl",
      budgetTokens: 1000,
      template: DEFAULT_PROMPT_TEMPLATE,
    });
    const candidatesAt = prompt.indexOf("<candidates>");
    const rulesAt = prompt.indexOf("\nRules:");
    const callAt = prompt.indexOf(`Call ${SUBMIT_PLAN_TOOL_NAME}`);
    expect(candidatesAt).toBeGreaterThan(-1);
    expect(rulesAt).toBeGreaterThan(candidatesAt);
    expect(callAt).toBeGreaterThan(rulesAt);
    expect(prompt).not.toContain("<summary>");
    expect(prompt).not.toContain("{{");
  });

  test("a previous summary is normalized and wrapped exactly once", () => {
    const entries = fakeEntries(2);
    entries.previousSummary = "<summary>\nState:\n- older\n</summary>";
    const prompt = buildPlanPrompt({
      entries,
      sessionFile: "/tmp/s.jsonl",
      budgetTokens: 1000,
      template: DEFAULT_PROMPT_TEMPLATE,
    });
    expect(prompt.match(/<previous-summary>/g)).toHaveLength(1);
    expect(prompt.match(/<\/previous-summary>/g)).toHaveLength(1);
    expect(prompt).not.toContain("<summary>");
    expect(prompt).toContain("State:\n- older");
  });
});

describe("plan budgeting", () => {
  test("the summary shares the budget with the kept entries", () => {
    const entries = fakeEntries(3);
    expect(() => validatePlan({ items: [], summary: "x".repeat(4000) }, entries, 100)).toThrow(/summary/);

    const resolved = validatePlan({ items: [{ id: "e1" }, { id: "e2" }, { id: "e3" }], summary: "short" }, entries, 100);
    expect(resolved.summaryTokens).toBeGreaterThan(0);
    expect(resolved.tokens + resolved.summaryTokens).toBeLessThanOrEqual(102);
    expect(resolved.kept.size).toBeLessThan(3);
  });
});
