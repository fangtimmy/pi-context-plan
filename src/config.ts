import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const CONFIG_FILENAME = "pi-context-plan.json";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type PlanThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ModelRef {
  provider: string;
  id: string;
}

export interface ContextPlanConfig {
  enabled: boolean;
  preserveUserMessages: boolean;
  maxOutputTokens: number;
  model: ModelRef | null;
  thinkingLevel: PlanThinkingLevel;
  promptTemplate: string;
  systemPrompt: string;
}

export type ConfigScope = "global" | "project";

export const DEFAULT_SYSTEM_PROMPT = `You compact the context of a Pi coding-agent session: you decide which session entries survive verbatim and you write the handoff summary for the entries you drop.

Never continue the task, never answer a question from the session, and never describe the compaction itself. Your only output is one submit_compaction_plan tool call.`;

// The candidates sit between the framing and the rules on purpose: the model
// reads the data first and hits the hard constraints immediately before it
// emits the tool call, which is where ids and conventions get violated. codex-rs,
// opencode, and DeepSeek's harness all end their prompt with the directive.
//
// The summary has no prescribed sections. Kept entries and the protected user
// messages already carry intent, requirements, and file contents verbatim, so a
// summary only has to cover the seams of what was dropped, and the model is a
// better judge of how to shape that than a fixed outline is.
export const DEFAULT_PROMPT_TEMPLATE = `Compact a Pi coding-agent session: keep the entries another model needs verbatim, and write a handoff for the rest.

Session log: {{sessionLog}}
Candidate lines are \`[entryId] role (~tokens): content\`, with complete content and no thinking blocks. Unlisted entries stay in the session log but leave the model's context.
{{protectedNote}}
{{previousSummary}}

<candidates>
{{candidates}}
</candidates>

Keep what no tool can reproduce: reasoning, decisions and their reasons, findings, failing output, and state that nothing else in this context states. Drop what a file read or a command re-run would hand back. Never drop the entries that carry the task in flight; when two entries say the same thing, keep the newer one.

The session aims to continue from about {{budgetTokens}} tokens. Going over is fine when it is the only way to keep something only this conversation knows.

Rules:
- Exact ids only; one unknown or duplicate id invalidates the plan.
- "rewrite" replaces an entry's whole content — shrink verbose entries to the facts that matter. Never rewrite an assistant entry that contains tool calls; keep calls with their results.
- The summary covers what the dropped entries carried, plus anything still true from a previous summary; newer entries win where they disagree.
- Do not restate kept content, do not mention compaction, no XML tags. Structure the summary however reads clearest for the next model.

Call {{toolName}} once with the ids and the summary. No plain-text answer.`;

export const DEFAULT_CONFIG: ContextPlanConfig = {
  enabled: true,
  preserveUserMessages: true,
  maxOutputTokens: 8192,
  model: null,
  thinkingLevel: "low",
  promptTemplate: DEFAULT_PROMPT_TEMPLATE,
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseModel(value: unknown): ModelRef | null | undefined {
  if (value === null) return null;
  if (typeof value === "string") {
    const slash = value.indexOf("/");
    if (slash <= 0 || slash === value.length - 1) return undefined;
    return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
  }
  if (!isRecord(value)) return undefined;
  const { provider, id } = value;
  if (typeof provider !== "string" || !provider.trim()) return undefined;
  if (typeof id !== "string" || !id.trim()) return undefined;
  return { provider: provider.trim(), id: id.trim() };
}

function parseThinkingLevel(value: unknown): PlanThinkingLevel | undefined {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value)
    ? (value as PlanThinkingLevel)
    : undefined;
}

function parsePositiveInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return undefined;
  }
  return value;
}

export function parseConfig(raw: unknown, warn?: (message: string) => void): ContextPlanConfig {
  const config: ContextPlanConfig = { ...DEFAULT_CONFIG };
  if (raw === undefined) return config;
  if (!isRecord(raw)) {
    warn?.("pi-context-plan config must be a JSON object; using defaults.");
    return config;
  }
  if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
  else if (raw.enabled !== undefined) warn?.("pi-context-plan.enabled must be a boolean.");

  if (typeof raw.preserveUserMessages === "boolean") config.preserveUserMessages = raw.preserveUserMessages;
  else if (raw.preserveUserMessages !== undefined) {
    warn?.("pi-context-plan.preserveUserMessages must be a boolean.");
  }

  if (raw.maxOutputTokens !== undefined) {
    const value = parsePositiveInt(raw.maxOutputTokens, 128, 1_000_000);
    if (value !== undefined) config.maxOutputTokens = value;
    else warn?.("pi-context-plan.maxOutputTokens must be an integer between 128 and 1000000.");
  }

  if (raw.model !== undefined) {
    const model = parseModel(raw.model);
    if (model !== undefined) config.model = model;
    else warn?.('pi-context-plan.model must be { "provider": "...", "id": "..." } or null.');
  }

  if (raw.thinkingLevel !== undefined) {
    const level = parseThinkingLevel(raw.thinkingLevel);
    if (level !== undefined) config.thinkingLevel = level;
    else warn?.(`pi-context-plan.thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}.`);
  }

  if (raw.promptTemplate !== undefined) {
    if (typeof raw.promptTemplate === "string" && raw.promptTemplate.trim()) {
      config.promptTemplate = raw.promptTemplate;
    } else {
      warn?.("pi-context-plan.promptTemplate must be a non-empty string.");
    }
  }

  if (raw.systemPrompt !== undefined) {
    if (typeof raw.systemPrompt === "string") config.systemPrompt = raw.systemPrompt;
    else warn?.("pi-context-plan.systemPrompt must be a string (empty disables it).");
  }

  return config;
}

export function configPaths(cwd: string, agentDir: string): Record<ConfigScope, string> {
  return {
    global: join(agentDir, CONFIG_FILENAME),
    project: join(cwd, ".pi", CONFIG_FILENAME),
  };
}

function readRaw(path: string, warn?: (message: string) => void): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed)) {
      warn?.(`${path} must contain a JSON object; ignoring it.`);
      return {};
    }
    return parsed;
  } catch (error) {
    warn?.(`${path} is not valid JSON (${String(error)}); ignoring it.`);
    return {};
  }
}

export function loadScopedConfig(
  scope: ConfigScope,
  cwd: string,
  agentDir: string,
  warn?: (message: string) => void,
): ContextPlanConfig {
  const path = configPaths(cwd, agentDir)[scope];
  return parseConfig(readRaw(path, warn), warn);
}

export function loadConfig(
  cwd: string,
  agentDir: string,
  warn?: (message: string) => void,
): ContextPlanConfig {
  const paths = configPaths(cwd, agentDir);
  const globalRaw = readRaw(paths.global, warn);
  const projectRaw = readRaw(paths.project, warn);
  return parseConfig({ ...globalRaw, ...projectRaw }, warn);
}

export type ConfigPatch = Partial<{
  enabled: boolean;
  preserveUserMessages: boolean;
  maxOutputTokens: number;
  model: ModelRef | null;
  thinkingLevel: PlanThinkingLevel;
  promptTemplate: string;
  systemPrompt: string;
}>;

export function updateScopeConfig(
  scope: ConfigScope,
  cwd: string,
  agentDir: string,
  patch: ConfigPatch,
): void {
  const path = configPaths(cwd, agentDir)[scope];
  const raw = readRaw(path);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const defaultValue = DEFAULT_CONFIG[key as keyof ContextPlanConfig];
    if (value === null || value === defaultValue) {
      delete raw[key];
    } else {
      raw[key] = value;
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
}

export function configSummaryPaths(cwd: string, agentDir: string): string {
  const paths = configPaths(cwd, agentDir);
  return `global: ${paths.global}\nproject: ${paths.project}`;
}
