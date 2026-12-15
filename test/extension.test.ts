import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { updateScopeConfig } from "../src/config.ts";
import contextPlanExtension from "../src/index.ts";
import {
  collectEntries,
  DEFAULT_OPTIONS,
  SUBMIT_PLAN_TOOL_NAME,
} from "../src/plan.ts";
import { copyRealSession, REAL_SESSION } from "./helpers.ts";

const skipReal = !existsSync(REAL_SESSION);

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function makeHarness(options: { sessionFile: string; responseContent: unknown[]; agentDir: string; cwd: string }) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, unknown>();
  const streamCalls: Array<{ model: unknown; context: unknown; options: unknown }> = [];
  const plannerModel = {
    provider: "fake",
    id: "planner-model",
    name: "Planner",
    maxTokens: 16000,
    contextWindow: 200000,
    reasoning: true,
  };
  const activeModel = {
    provider: "active",
    id: "active-model",
    name: "Active",
    maxTokens: 32000,
    contextWindow: 200000,
    reasoning: true,
  };
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerCommand(name: string, command: unknown) {
      commands.set(name, command);
    },
  };
  const sessionManager = SessionManager.open(options.sessionFile);
  const ctx = {
    cwd: options.cwd,
    hasUI: false,
    mode: "json",
    model: activeModel,
    ui: { notify() {} },
    sessionManager,
    modelRegistry: {
      find(provider: string, id: string) {
        return provider === "fake" && id === "planner-model" ? plannerModel : undefined;
      },
      getAvailable() {
        return [plannerModel, activeModel];
      },
      streamSimple(model: unknown, context: unknown, streamOptions: unknown) {
        streamCalls.push({ model, context, options: streamOptions });
        return {
          async result() {
            return {
              role: "assistant",
              content: options.responseContent,
              stopReason: "stop",
              usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: {} },
            };
          },
        };
      },
    },
  };
  contextPlanExtension(pi as never);
  return { handlers, commands, streamCalls, ctx, sessionManager, plannerModel, activeModel };
}

test.skipIf(skipReal)("compaction uses configured model, thinking level, prompt template, and output tool", async () => {
  const { dir: sessionDir, file: sessionFile } = await copyRealSession();
  const root = await mkdtemp(join(tmpdir(), "pi-context-plan-ext-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await mkdir(cwd, { recursive: true });
    const projection = SessionManager.open(sessionFile).buildSessionProjection();
    const entries = collectEntries(projection, DEFAULT_OPTIONS);
    const selected = entries.candidates.find((entry) => !entry.hasToolCalls && !entry.toolResultCallId)!;
    const dropped = entries.candidates.find(
      (entry) =>
        entry.id !== selected.id && !entry.hasToolCalls && !entry.toolResultCallId,
    )!;
    updateScopeConfig("global", cwd, agentDir, {
      model: { provider: "fake", id: "planner-model" },
      thinkingLevel: "high",
      maxOutputTokens: 1234,
      promptTemplate:
        "CUSTOM session={{sessionLog}} budget={{budgetTokens}} tool={{toolName}} protected={{protectedCount}}\n{{protectedNote}}\nprev={{previousSummary}}\n{{candidates}}",
    });

    const harness = makeHarness({
      sessionFile,
      cwd,
      agentDir,
      responseContent: [
        {
          type: "toolCall",
          id: "call-1",
          name: SUBMIT_PLAN_TOOL_NAME,
          arguments: { items: [{ id: selected.id }], summary: "tool summary" },
        },
      ],
    });
    const handler = harness.handlers.get("session_before_compact")![0]!;
    const result = (await handler(
      {
        preparation: {
          tokensBefore: 12345,
          settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
        },
        branchEntries: harness.sessionManager.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      harness.ctx,
    )) as { compaction?: Record<string, unknown> } | undefined;

    expect(harness.streamCalls).toHaveLength(1);
    const call = harness.streamCalls[0]!;
    expect(call.model).toBe(harness.plannerModel);
    const streamOptions = call.options as { reasoning?: string; maxTokens: number; toolChoice: string };
    expect(streamOptions.reasoning).toBe("high");
    expect(streamOptions.maxTokens).toBe(1234);
    expect(streamOptions.toolChoice).toBe("auto");
    const context = call.context as { tools: Array<{ name: string }>; messages: Array<{ content: Array<{ text: string }> }> };
    expect(context.tools.map((tool) => tool.name)).toEqual([SUBMIT_PLAN_TOOL_NAME]);
    const prompt = context.messages[0]!.content[0]!.text;
    expect(prompt).toContain("CUSTOM session=");
    expect(prompt).toContain(sessionFile);
    expect(prompt).toContain("budget=20000");
    expect(prompt).toContain(`tool=${SUBMIT_PLAN_TOOL_NAME}`);
    expect(prompt).toContain(`protected=${entries.protectedEntries.length}`);
    expect(prompt).toContain(`[${selected.id}]`);
    // Candidate content can itself contain braces (the fixture session discusses these
    // very placeholders), so only the substitution of the template is asserted here.
    expect(prompt).toMatch(/prev=(?!\{\{)/);

    expect(result?.compaction).toBeDefined();
    expect(result!.compaction!.summary).toContain(sessionFile);
    expect(result!.compaction!.summary).toContain("tool summary");
    const details = result!.compaction!.details as { model: string; thinkingLevel: string; planSource: string };
    expect(details.model).toBe("fake/planner-model");
    expect(details.thinkingLevel).toBe("high");
    expect(details.planSource).toBe("model");

    // Edits were appended to the session; compaction itself is appended by Pi.
    const appended = harness.sessionManager.getEntries();
    const edits = appended.filter((entry) => entry.type === "context_edit");
    expect(edits.length).toBeGreaterThan(0);
    expect(edits.some((edit) => edit.type === "context_edit" && edit.targetId === dropped.id && edit.replacement === null)).toBe(
      true,
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(skipReal)("falls back deterministically when the output tool is not called", async () => {
  const { dir: sessionDir, file: sessionFile } = await copyRealSession();
  const root = await mkdtemp(join(tmpdir(), "pi-context-plan-ext-fallback-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await mkdir(cwd, { recursive: true });
    const harness = makeHarness({
      sessionFile,
      cwd,
      agentDir,
      responseContent: [{ type: "text", text: '{"items":[],"summary":"I ignored the tool"}' }],
    });
    const handler = harness.handlers.get("session_before_compact")![0]!;
    const result = (await handler(
      {
        preparation: {
          tokensBefore: 12345,
          settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
        },
        branchEntries: harness.sessionManager.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      harness.ctx,
    )) as { compaction?: { summary: string; details: { model: string; planSource: string } } } | undefined;
    expect(result?.compaction).toBeDefined();
    // Prose JSON is ignored; the deterministic fallback is used instead.
    expect(result!.compaction!.summary).not.toContain("I ignored the tool");
    expect(result!.compaction!.details.model).toBe("active/active-model");
    expect(result!.compaction!.details.planSource).toBe("fallback");
    const edits = harness.sessionManager.getEntries().filter((entry) => entry.type === "context_edit");
    expect(edits.length).toBeGreaterThan(0);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("registers the settings command and prints status when UI is unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-context-plan-cmd-"));
  try {
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const piWithMap = {
      on() {},
      registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands.set(name, command);
      },
    };
    contextPlanExtension(piWithMap as never);
    const command = commands.get("context-plan")!;
    const notes: string[] = [];
    await command.handler("status", {
      cwd: root,
      mode: "json",
      hasUI: false,
      ui: { notify: (message: string) => notes.push(message) },
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("pi-context-plan: enabled");
    expect(notes[0]).toContain("global config:");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
