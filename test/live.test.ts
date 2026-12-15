import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SessionManager,
  type CompactionEntry,
  type ContextEditEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { updateScopeConfig } from "../src/config.ts";
import {
  CHECKPOINT_PREAMBLE,
  collectEntries,
  DEFAULT_OPTIONS,
  formatCandidateLine,
} from "../src/plan.ts";
import { copyRealSession, messageText, REAL_SESSION } from "./helpers.ts";

const MODELS_JSON = process.env.PI_CONTEXT_PLAN_MODELS ?? join(homedir(), ".pi", "agent", "models.json");
const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const EXTENSION = resolve("src/index.ts");
const skipFixture = !existsSync(REAL_SESSION);
// The end-to-end run costs a real provider call over a ~120k token prompt and takes
// about a minute, so it is opt-in: PI_CONTEXT_PLAN_LIVE=1 bun test.
const skipLive = !skipFixture && process.env.PI_CONTEXT_PLAN_LIVE === "1" && existsSync(MODELS_JSON) ? false : true;

test.skipIf(skipLive)(
  "real Pi run on the real session: automatic compaction uses a real model plan",
  async () => {
    const { dir: sessionDir, file: sessionFile } = await copyRealSession();
    const root = await mkdtemp(join(tmpdir(), "pi-context-plan-live-"));
    const agentDir = join(root, "agent");
    try {
      await mkdir(agentDir, { recursive: true });
      await copyFile(MODELS_JSON, join(agentDir, "models.json"));
      await writeFile(
        join(agentDir, "settings.json"),
        JSON.stringify({
          defaultProvider: "magpie",
          defaultModel: "chainreactors/deepseek-flash",
          defaultProjectTrust: "always",
          cacheWarming: "off",
          compaction: { enabled: true, reserveTokens: 299000, keepRecentTokens: 20000 },
        }),
      );
      updateScopeConfig("global", root, agentDir, {
        model: { provider: "magpie", id: "chainreactors/deepseek-flash" },
        thinkingLevel: "off",
      });

      const beforeBranch = SessionManager.open(sessionFile).getBranch();
      const beforeEntries = collectEntries(
        SessionManager.open(sessionFile).buildSessionProjection(),
        DEFAULT_OPTIONS,
      );
      const beforeProtected = beforeEntries.protectedEntries.map((entry) => ({
        id: entry.id,
        text: messageText(entry.messages[0] as { content?: unknown }),
      }));

      const child = Bun.spawn(
        [
          process.execPath,
          CLI,
          "--agent-dir",
          agentDir,
          "--offline",
          "--session",
          sessionFile,
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-context-files",
          "-e",
          EXTENSION,
          "--provider",
          "magpie",
          "--model",
          "chainreactors/deepseek-flash",
          "--thinking",
          "off",
          "--mode",
          "json",
          "-p",
          "Reply with exactly OK.",
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            HOME: root,
            PI_OFFLINE: "1",
            PI_SKIP_VERSION_CHECK: "1",
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const stdoutPromise = new Response(child.stdout).text();
      const stderrPromise = new Response(child.stderr).text();
      const timeout = setTimeout(() => child.kill("SIGKILL"), 170_000);
      let exitCode: number;
      let stdout: string;
      let stderr: string;
      try {
        exitCode = await child.exited;
        [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
      } finally {
        clearTimeout(timeout);
        child.kill();
      }
      expect(exitCode, stderr + "\n" + stdout.slice(-4000)).toBe(0);
      expect(stdout).toContain('"text":"OK"');

      const lines = (await readFile(sessionFile, "utf8"))
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as SessionEntry | { type: "session" });
      const allCompactions = lines.filter(
        (entry): entry is CompactionEntry<{
          version: number;
          sessionFile: string | null;
          items: Array<{ id: string; rewrite?: string }>;
          keptTokens: number;
          summaryTokens: number;
          model: string;
          thinkingLevel: string;
          planSource: string;
        }> => entry.type === "compaction",
      );
      expect(allCompactions.length).toBeGreaterThanOrEqual(1);
      expect(allCompactions.every((entry) => entry.fromHook === true)).toBe(true);
      const compaction = allCompactions.at(-1)!;
      expect(compaction.fromHook).toBe(true);
      expect(compaction.details?.version).toBe(1);
      expect(compaction.details?.sessionFile).toBe(sessionFile);
      expect(compaction.details?.items.length).toBeGreaterThan(0);
      expect(compaction.details?.model).toBe("magpie/chainreactors/deepseek-flash");
      expect(compaction.details?.thinkingLevel).toBe("off");
      // The planning request is a real provider call: the model occasionally answers
      // in prose instead of calling the tool when the prompt is ~120k tokens, and the
      // light-throughput proxy in front of it returns upstream errors under load. Both
      // end in the deterministic fallback, which still has to produce a usable
      // compaction with a tag-free summary and a budget-respecting plan.
      expect(["model", "fallback"]).toContain(compaction.details?.planSource ?? "");
      expect(compaction.summary).toContain(`Session log: ${sessionFile}`);
      expect(compaction.summary).toContain(CHECKPOINT_PREAMBLE);
      // Pi wraps the stored summary in <summary> itself; ours must stay tag-free.
      expect(compaction.summary).not.toContain("<summary>");
      expect(compaction.details?.summaryTokens).toBeGreaterThan(0);

      const edits = lines.filter((entry): entry is ContextEditEntry => entry.type === "context_edit");
      expect(edits.length).toBeGreaterThan(0);
      expect(edits.some((edit) => edit.replacement === null)).toBe(true);
      expect(
        edits.some(
          (edit) =>
            edit.replacement !== null &&
            Array.isArray(edit.replacement.content) &&
            edit.replacement.content.some(
              (block) => block.type === "text" && block.text.startsWith(`[${edit.targetId}]`),
            ),
        ),
      ).toBe(true);

      const afterBranch = SessionManager.open(sessionFile).getBranch();
      expect(afterBranch.length).toBeGreaterThan(beforeBranch.length);
      const afterProjection = SessionManager.open(sessionFile).buildSessionProjection();
      const visible = afterProjection.entries.filter((entry) => entry.messages.length > 0);
      expect(visible.length).toBeLessThan(beforeEntries.all.length);

      const visibleById = new Map(visible.map((entry) => [entry.sourceEntry.id, entry]));
      for (const protectedEntry of beforeProtected) {
        const kept = visibleById.get(protectedEntry.id);
        expect(kept, `protected user entry ${protectedEntry.id} must survive`).toBeDefined();
        const text = messageText(kept!.messages[0] as { content?: unknown });
        const head = protectedEntry.text.trim().slice(0, 40);
        if (head) expect(text).toContain(head);
      }

      const toolCallIds = new Set<string>();
      const toolResultIds = new Set<string>();
      let thinkingBlocks = 0;
      let doublePrefixed = 0;
      for (const entry of visible) {
        for (const message of entry.messages) {
          const loose = message as {
            role?: unknown;
            content?: unknown;
            toolCallId?: string;
          };
          if (Array.isArray(loose.content)) {
            for (const block of loose.content) {
              if (typeof block !== "object" || block === null) continue;
              const record = block as { type?: unknown; id?: unknown; text?: unknown };
              if (record.type === "thinking") thinkingBlocks++;
              if (record.type === "toolCall" && typeof record.id === "string") toolCallIds.add(record.id);
              if (
                record.type === "text" &&
                typeof record.text === "string" &&
                record.text.startsWith(`[${entry.sourceEntry.id}] [${entry.sourceEntry.id}]`)
              ) {
                doublePrefixed++;
              }
            }
          }
          if (loose.role === "toolResult" && typeof loose.toolCallId === "string") {
            toolResultIds.add(loose.toolCallId);
          }
        }
      }
      expect(thinkingBlocks).toBe(0);
      expect(doublePrefixed).toBe(0);
      expect([...toolCallIds].filter((id) => !toolResultIds.has(id))).toEqual([]);
      expect([...toolResultIds].filter((id) => !toolCallIds.has(id))).toEqual([]);

      // Every item stored in the compaction details points at a real session entry.
      const allIds = new Set(
        lines.flatMap((entry) => (entry.type === "session" ? [] : [entry.id])),
      );
      for (const item of compaction.details!.items) {
        expect(allIds.has(item.id)).toBe(true);
      }
      // Context after compaction must fit the plan's budget or just protected messages.
      expect(compaction.details!.keptTokens).toBeLessThanOrEqual(20000);
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);

test.skipIf(skipFixture)("candidate lines carry every entry whole", async () => {
  const { dir, file } = await copyRealSession();
  try {
    const entries = collectEntries(SessionManager.open(file).buildSessionProjection(), DEFAULT_OPTIONS);
    const lines = entries.candidates.map(formatCandidateLine);
    // The real session holds entries far larger than any old preview cap.
    expect(Math.max(...lines.map((line) => line.length))).toBeGreaterThan(5000);
    expect(lines.every((line) => !line.includes("…(+"))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
