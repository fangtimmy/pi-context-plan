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

describe("plan tool call", () => {
  test("parses the dedicated tool call and rejects malformed plans", () => {
    expect(
      parsePlanArguments({
        items: [{ id: "abcd1234" }, { id: "ef567890", rewrite: "condensed" }],
        summary: "keep going",
      }),
    ).toEqual({
      items: [{ id: "abcd1234" }, { id: "ef567890", rewrite: "condensed" }],
      summary: "keep going",
    });
    expect(
      extractSubmitPlanArgs([
        { type: "text", text: "I will answer in prose instead." },
        {
          type: "toolCall",
          name: SUBMIT_PLAN_TOOL_NAME,
          arguments: { items: [{ id: "abcd1234" }], summary: "ok" },
        },
      ]),
    ).toEqual({ items: [{ id: "abcd1234" }], summary: "ok" });
    expect(extractSubmitPlanArgs([{ type: "text", text: '{"items":[],"summary":"x"}' }])).toBeUndefined();

    expect(() => parsePlanArguments(null)).toThrow();
    expect(() => parsePlanArguments({ items: [], summary: "" })).toThrow();
    expect(() => parsePlanArguments({ items: [{ rewrite: "x" }], summary: "s" })).toThrow();
    expect(() => parsePlanArguments({ items: [{ id: "a", rewrite: 1 }], summary: "s" })).toThrow();
  });
});

describe.skipIf(skipReal)("the real session", () => {
  test("collection protects user messages and keeps entries whole", async () => {
    const { dir, file } = await copyRealSession();
    try {
      const projection = SessionManager.open(file).buildSessionProjection();
      const entries = collectEntries(projection, DEFAULT_OPTIONS);
      expect(entries.protectedEntries.length).toBeGreaterThan(0);
      expect(entries.protectedEntries.every((entry) => entry.role === "user")).toBe(true);
      expect(entries.candidates.some((entry) => entry.role === "user")).toBe(false);
      expect(entries.candidates.every((entry) => !entry.preview.includes('"type":"thinking"'))).toBe(true);
      expect(Math.max(...entries.candidates.map((entry) => entry.preview.length))).toBeGreaterThan(4000);

      const all = collectEntries(projection, { preserveUserMessages: false });
      expect(all.protectedEntries).toHaveLength(0);
      expect(all.candidates.some((entry) => entry.role === "user")).toBe(true);

      const prompt = buildPlanPrompt({
        entries,
        sessionFile: file,
        budgetTokens: 20_000,
        template: DEFAULT_PROMPT_TEMPLATE,
      });
      expect(prompt).toContain("<candidates>");
      expect(prompt).toContain(`[${entries.candidates[0]!.id}]`);
      for (const entry of entries.protectedEntries) expect(prompt).not.toContain(`[${entry.id}]`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("validation, application, and projection stay consistent", async () => {
    const { dir, file } = await copyRealSession();
    try {
      const manager = SessionManager.open(file);
      const entries = collectEntries(manager.buildSessionProjection(), DEFAULT_OPTIONS);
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

      expect(() => validatePlan({ items: [{ id: "deadbeef" }], summary: "x" }, entries, 20_000)).toThrow(
        /unknown or protected/,
      );
      expect(() =>
        validatePlan({ items: [{ id: plainKeep.id }, { id: plainKeep.id }], summary: "x" }, entries, 20_000),
      ).toThrow(/duplicate/);
      expect(() =>
        validatePlan({ items: [{ id: toolCall.id, rewrite: "bad" }], summary: "x" }, entries, 20_000),
      ).toThrow(/tool calls/);

      const resolved = validatePlan(
        {
          items: [{ id: rewriteable.id, rewrite: "short replacement" }, { id: plainKeep.id }, { id: toolCall.id }],
          summary: "handoff summary",
        },
        entries,
        20_000,
      );
      // Tool results follow their calls, and protected user messages are never dropped.
      for (const callId of toolCall.toolCallIds) {
        const result = entries.all.find((entry) => entry.toolResultCallId === callId)!;
        expect(resolved.kept.has(result.id)).toBe(true);
      }
      for (const user of entries.protectedEntries) expect(resolved.kept.has(user.id)).toBe(true);

      let lastEditId: string | undefined;
      for (const edit of buildEdits(entries, resolved)) {
        lastEditId = manager.appendContextEdit(edit.targetId, edit.replacement);
      }
      manager.appendCompaction(
        formatCompactionSummary(resolved.summary, file),
        resolved.earliestKeptId ?? lastEditId!,
        10_000,
        { version: 1, sessionFile: file, items: [...resolved.kept.values()] },
        true,
      );

      const next = manager.buildSessionProjection();
      const compaction = next.entries[0]!.sourceEntry;
      expect(compaction.type).toBe("compaction");
      if (compaction.type === "compaction") {
        expect(compaction.summary).toContain(file);
        // Pi adds the <summary> wrapper when it projects the entry; the stored
        // body must stay tag-free so the model never sees two nested wrappers.
        expect(compaction.summary).not.toContain("<summary>");
      }

      const llm = convertToLlm(next.entries.flatMap((entry) => entry.messages) as never) as Array<{
        content: string | Array<{ text?: string }>;
      }>;
      const summaryText = llm
        .map((message) =>
          typeof message.content === "string"
            ? message.content
            : message.content.map((block) => block.text ?? "").join("\n"),
        )
        .find((text) => text.includes("compacted into the following summary"));
      expect(summaryText!.match(/<summary>/g)).toHaveLength(1);
      expect(summaryText).toContain(CHECKPOINT_PREAMBLE);

      const visible = next.entries.filter((entry) => entry.messages.length > 0);
      const visibleIds = new Set(visible.map((entry) => entry.sourceEntry.id));
      expect(visibleIds.has(dropped.id)).toBe(false);
      for (const id of [rewriteable.id, plainKeep.id, toolCall.id]) expect(visibleIds.has(id)).toBe(true);

      const rewritten = visible.find((entry) => entry.sourceEntry.id === rewriteable.id)!;
      expect(messageText(rewritten.messages[0] as { content?: unknown })).toContain("short replacement");
      const plain = visible.find((entry) => entry.sourceEntry.id === plainKeep.id)!;
      const plainText = messageText(plain.messages[0] as { content?: unknown });
      expect(plainText).toContain(`[${plainKeep.id}]`);
      expect(plainText).toContain(plainKeepText.trim().slice(0, 30));

      // Surviving entries keep their prefix exactly once across compactions.
      const secondEntries = collectEntries(next, DEFAULT_OPTIONS);
      const surviving: EntryView = secondEntries.candidates.find((entry) => entry.id === plainKeep.id)!;
      const secondResolved = validatePlan({ items: [{ id: surviving.id }], summary: "second" }, secondEntries, 20_000);
      expect(buildEdits(secondEntries, secondResolved).filter((edit) => edit.targetId === surviving.id)).toHaveLength(0);
      expect(surviving.preview.match(new RegExp(`\\[${surviving.id}\\]`, "g"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("summary and prompt", () => {
  test("stored summaries are bare bodies and the prompt keeps one wrapper", () => {
    expect(normalizeSummary("<summary>\nState:\n- a\n</summary>")).toBe("State:\n- a");
    expect(
      normalizeSummary(
        "Session log: /tmp/s.jsonl\nEntry ids in this context are permanent session entry ids.\n\n<summary>\nState:\n- a\n</summary>",
      ),
    ).toBe("State:\n- a");
    expect(normalizeSummary(`${CHECKPOINT_PREAMBLE}\n\nSession log: /tmp/s.jsonl\n\nState:\n- a`)).toBe("State:\n- a");
    // A closing tag the planning model wrote itself would end Pi's wrapper early.
    expect(normalizeSummary("State:\n- use </summary> carefully")).toBe("State:\n- use [/summary] carefully");

    const stored = formatCompactionSummary("<summary>\nState:\n- done\n</summary>", "/tmp/s.jsonl");
    expect(stored).toContain(CHECKPOINT_PREAMBLE);
    expect(stored).toContain("/tmp/s.jsonl");
    expect(stored).not.toContain("<summary>");
    expect(normalizeSummary(stored)).toBe("State:\n- done");

    const entries = fakeEntries(2);
    entries.previousSummary = "<summary>\nState:\n- older\n</summary>";
    const prompt = buildPlanPrompt({
      entries,
      sessionFile: "/tmp/s.jsonl",
      budgetTokens: 1000,
      template: DEFAULT_PROMPT_TEMPLATE,
    });
    expect(prompt.match(/<previous-summary>/g)).toHaveLength(1);
    expect(prompt).toContain("State:\n- older");
    expect(prompt).not.toContain("<summary>");
    expect(prompt.indexOf("<candidates>")).toBeLessThan(prompt.indexOf("\nRules:"));
    expect(prompt.indexOf("\nRules:")).toBeLessThan(prompt.indexOf(`Call ${SUBMIT_PLAN_TOOL_NAME}`));
  });

  test("the summary shares the budget with the kept entries", () => {
    const entries = fakeEntries(3);
    expect(() => validatePlan({ items: [], summary: "x".repeat(4000) }, entries, 100)).toThrow(/summary/);

    const resolved = validatePlan({ items: [{ id: "e1" }, { id: "e2" }, { id: "e3" }], summary: "short" }, entries, 100);
    expect(resolved.summaryTokens).toBeGreaterThan(0);
    expect(resolved.tokens + resolved.summaryTokens).toBeLessThanOrEqual(102);
    expect(resolved.kept.size).toBeLessThan(3);
  });
});

function fakeEntry(id: string, index: number, tokens: number): EntryView {
  return {
    id,
    index,
    role: "user",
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
