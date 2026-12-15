import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHECKPOINT_PREAMBLE } from "./plan.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ConfigScope = "global" | "project";
export interface ModelRef { provider: string; id: string }

export interface ContextPlanConfig {
  enabled: boolean;
  preserveUserMessages: boolean;
  model: ModelRef | null;
  thinkingLevel: (typeof THINKING_LEVELS)[number];
  promptTemplate: string;
  systemPrompt: string;
  summaryPreamble: string;
}
export type ConfigPatch = Partial<ContextPlanConfig>;

export const DEFAULT_CONFIG: ContextPlanConfig = {
  enabled: true,
  preserveUserMessages: true,
  model: null,
  thinkingLevel: "low",
  systemPrompt: `You compact a Pi coding-agent session. Select entries to keep, shorten verbose user or assistant text when useful, and summarize the rest.
Never continue the task or answer questions from the session. Submit one submit_compaction_plan tool call.`,
  promptTemplate: `Compact this session for the next model. Keep what it needs verbatim, shorten verbose assistant prose when useful, and write a handoff for the rest.

Session log: {{sessionLog}}
Entries are [entryId] role (~tokens): content. Thinking is omitted; images are represented by [image].
Previous summary: {{previousSummary}}

<candidates>
{{candidates}}
</candidates>

Keep reasoning, decisions and their reasons, findings, failures, and the task in flight. Drop what a file read or command re-run can reproduce. Prefer newer information when entries overlap or disagree.
The result should be clearly smaller than the input.

Rules:
- Use exact entry ids, without duplicates.
- Only user and assistant text can be rewritten, mainly to shorten verbose assistant prose. A rewrite replaces the whole content. Never rewrite tool results, custom messages, or assistant entries containing tool calls; keep calls with their results.
- Summarize what was dropped and anything still relevant from the previous summary. Do not restate kept content or mention compaction. No XML tags; choose whatever structure reads clearly.

Call {{toolName}} once with the entries and summary. No plain-text answer.`,
  summaryPreamble: CHECKPOINT_PREAMBLE,
};

export function parseModel(value: unknown): ModelRef | null | undefined {
  if (value === null) return null;
  if (typeof value === "string") {
    const slash = value.indexOf("/");
    if (slash < 1) return undefined;
    value = { provider: value.slice(0, slash), id: value.slice(slash + 1) };
  }
  if (!value || typeof value !== "object") return undefined;
  const { provider, id } = value as Record<string, unknown>;
  return typeof provider === "string" && provider.trim() && typeof id === "string" && id.trim()
    ? { provider: provider.trim(), id: id.trim() }
    : undefined;
}

function parseConfig(raw: Record<string, unknown>, warn: (message: string) => void): ConfigPatch {
  const config: ConfigPatch = {};
  for (const key of ["enabled", "preserveUserMessages"] as const) {
    const value = raw[key];
    if (typeof value === "boolean") config[key] = value;
    else if (value !== undefined) warn(`${key} must be a boolean; ignoring it.`);
  }
  for (const key of ["promptTemplate", "systemPrompt", "summaryPreamble"] as const) {
    const value = raw[key];
    if (typeof value === "string" && (key !== "promptTemplate" || value.trim())) config[key] = value;
    else if (value !== undefined) warn(`${key} must be ${key === "promptTemplate" ? "a non-empty" : "a"} string; ignoring it.`);
  }
  if (raw.model !== undefined) {
    const model = parseModel(raw.model);
    if (model !== undefined) config.model = model;
    else warn("model must be provider/id, { provider, id }, or null; ignoring it.");
  }
  if (raw.thinkingLevel !== undefined) {
    const level = raw.thinkingLevel;
    if (typeof level === "string" && THINKING_LEVELS.includes(level as ContextPlanConfig["thinkingLevel"])) {
      config.thinkingLevel = level as ContextPlanConfig["thinkingLevel"];
    } else warn(`thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}; ignoring it.`);
  }
  return config;
}

export function configPaths(cwd: string, agentDir: string): Record<ConfigScope, string> {
  return {
    global: join(agentDir, "pi-context-plan.json"),
    project: join(cwd, ".pi", "pi-context-plan.json"),
  };
}

function readConfig(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${path} must contain a JSON object`);
  return raw as Record<string, unknown>;
}

export function loadConfig(
  cwd: string,
  agentDir: string,
  scope: ConfigScope = "project",
  warn: (message: string) => void = () => {},
): ContextPlanConfig {
  const paths = configPaths(cwd, agentDir);
  const config = { ...DEFAULT_CONFIG };
  for (const path of scope === "global" ? [paths.global] : [paths.global, paths.project]) {
    try {
      Object.assign(config, parseConfig(readConfig(path), (message) => warn(`${path}: ${message}`)));
    } catch (error) {
      warn(`Could not load ${path}: ${String(error)}`);
    }
  }
  return config;
}

export function updateScopeConfig(scope: ConfigScope, cwd: string, agentDir: string, patch: ConfigPatch): void {
  const path = configPaths(cwd, agentDir)[scope];
  // Saving is strict: never overwrite a broken file with an empty/default config.
  const raw = { ...readConfig(path), ...patch };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
}
