import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  DEFAULT_PROMPT_TEMPLATE,
  configPaths,
  loadConfig,
  loadScopedConfig,
  parseConfig,
  updateScopeConfig,
} from "../src/config.ts";
import { formatConfigSummary } from "../src/settings.ts";

test("parseConfig validates fields and reports warnings", () => {
  const warnings: string[] = [];
  const config = parseConfig(
    {
      enabled: false,
      preserveUserMessages: false,
      maxPreviewChars: 500,
      maxOutputTokens: 4096,
      model: "magpie/chainreactors/deepseek-flash",
      thinkingLevel: "high",
      promptTemplate: "custom",
    },
    (message) => warnings.push(message),
  );
  expect(config).toEqual({
    enabled: false,
    preserveUserMessages: false,
    maxPreviewChars: 500,
    maxOutputTokens: 4096,
    model: { provider: "magpie", id: "chainreactors/deepseek-flash" },
    thinkingLevel: "high",
    promptTemplate: "custom",
  });
  expect(warnings).toEqual([]);

  const bad: string[] = [];
  const fallback = parseConfig(
    { maxPreviewChars: -1, thinkingLevel: "turbo", model: { provider: "" }, promptTemplate: " " },
    (message) => bad.push(message),
  );
  expect(fallback).toEqual(DEFAULT_CONFIG);
  expect(bad.length).toBe(4);
});

test("global and project config files merge with project winning", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-context-plan-config-"));
  try {
    const cwd = join(root, "project");
    const agentDir = join(root, "agent");
    updateScopeConfig("global", cwd, agentDir, {
      preserveUserMessages: false,
      thinkingLevel: "minimal",
      model: { provider: "magpie", id: "deepseek/deepseek-flash" },
    });
    updateScopeConfig("project", cwd, agentDir, {
      thinkingLevel: "max",
      promptTemplate: "project {{candidates}}",
    });

    const globalRaw = JSON.parse(await readFile(configPaths(cwd, agentDir).global, "utf8")) as Record<string, unknown>;
    expect(globalRaw.thinkingLevel).toBe("minimal");
    expect(globalRaw.preserveUserMessages).toBe(false);

    const effective = loadConfig(cwd, agentDir);
    expect(effective.thinkingLevel).toBe("max");
    expect(effective.preserveUserMessages).toBe(false);
    expect(effective.model).toEqual({ provider: "magpie", id: "deepseek/deepseek-flash" });
    expect(effective.promptTemplate).toBe("project {{candidates}}");

    const project = loadScopedConfig("project", cwd, agentDir);
    expect(project.thinkingLevel).toBe("max");
    expect(project.preserveUserMessages).toBe(true);

    // Setting a value back to the default removes the override from that scope.
    updateScopeConfig("project", cwd, agentDir, { thinkingLevel: DEFAULT_CONFIG.thinkingLevel });
    const afterReset = JSON.parse(await readFile(configPaths(cwd, agentDir).project, "utf8")) as Record<string, unknown>;
    expect(afterReset.thinkingLevel).toBeUndefined();
    expect(loadConfig(cwd, agentDir).thinkingLevel).toBe("minimal");

    const summary = formatConfigSummary(cwd, agentDir);
    expect(summary).toContain("thinking level: minimal");
    expect(summary).toContain("project config:");
    expect(summary).toContain("preserve user messages: false");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid JSON is ignored with a warning", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-context-plan-bad-config-"));
  try {
    const cwd = join(root, "project");
    const agentDir = join(root, "agent");
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(agentDir, { recursive: true });
    await writeFile(configPaths(cwd, agentDir).global, "{ not json", "utf8");
    const warnings: string[] = [];
    const config = loadConfig(cwd, agentDir, (message) => warnings.push(message));
    expect(config.promptTemplate).toBe(DEFAULT_PROMPT_TEMPLATE);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("not valid JSON");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
