import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PROMPT_TEMPLATE } from "../src/config.ts";
import {
  buildEdits,
  buildPlanPrompt,
  collectEntries,
  DEFAULT_OPTIONS,
  extractSubmitPlanArgs,
  formatCompactionSummary,
  parsePlanArguments,
  SUBMIT_PLAN_TOOL_NAME,
  validatePlan,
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
      expect(withProtection.candidates.every((entry) => entry.preview.length <= DEFAULT_OPTIONS.maxPreviewChars + 120)).toBe(
        true,
      );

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
      }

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
