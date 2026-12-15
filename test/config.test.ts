import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

test("config parsing keeps valid fields and falls back on invalid ones", async () => {
  const warnings: string[] = [];
  const config = parseConfig(
    {
      enabled: false,
      preserveUserMessages: false,
      model: "magpie/chainreactors/deepseek-flash",
      thinkingLevel: "high",
      promptTemplate: "custom",
      systemPrompt: "custom system",
      summaryPreamble: "custom preamble",
    },
    (message) => warnings.push(message),
  );
  expect(config).toEqual({
    enabled: false,
    preserveUserMessages: false,
    model: { provider: "magpie", id: "chainreactors/deepseek-flash" },
    thinkingLevel: "high",
    promptTemplate: "custom",
    systemPrompt: "custom system",
    summaryPreamble: "custom preamble",
  });
  expect(warnings).toEqual([]);

  const bad: string[] = [];
  const fallback = parseConfig(
    { thinkingLevel: "turbo", model: { provider: "" }, promptTemplate: " ", systemPrompt: 1 },
    (message) => bad.push(message),
  );
  expect(fallback).toEqual(DEFAULT_CONFIG);
  expect(bad.length).toBe(4);

  const root = await mkdtemp(join(tmpdir(), "pi-context-plan-bad-config-"));
  try {
    const cwd = join(root, "project");
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(configPaths(cwd, agentDir).global, "{ not json", "utf8");
    const readWarnings: string[] = [];
    const fromDisk = loadConfig(cwd, agentDir, (message) => readWarnings.push(message));
    expect(fromDisk.promptTemplate).toBe(DEFAULT_PROMPT_TEMPLATE);
    expect(readWarnings[0]).toContain("not valid JSON");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project config overrides global and resets remove the override", async () => {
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
    expect(loadScopedConfig("project", cwd, agentDir).preserveUserMessages).toBe(true);

    updateScopeConfig("project", cwd, agentDir, { thinkingLevel: DEFAULT_CONFIG.thinkingLevel });
    const afterReset = JSON.parse(await readFile(configPaths(cwd, agentDir).project, "utf8")) as Record<string, unknown>;
    expect(afterReset.thinkingLevel).toBeUndefined();
    expect(loadConfig(cwd, agentDir).thinkingLevel).toBe("minimal");

    const summary = formatConfigSummary(cwd, agentDir);
    expect(summary).toContain("thinking level: minimal");
    expect(summary).toContain("system prompt: default");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
