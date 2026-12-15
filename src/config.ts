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
  maxPreviewChars: number;
  maxOutputTokens: number;
  model: ModelRef | null;
  thinkingLevel: PlanThinkingLevel;
  promptTemplate: string;
}

export type ConfigScope = "global" | "project";

export const DEFAULT_PROMPT_TEMPLATE = `You are compacting the context of a Pi coding-agent session.
Session log: {{sessionLog}}
Each candidate entry starts with its permanent session entryId in square brackets. Thinking blocks are already omitted from this view.
{{protectedNote}}
Select which entries to keep so another model can continue the work with enough constraints, decisions, file paths, errors, and state. Drop redundant chatter and stale exploratory tool output. Entries not selected are removed from future model context, but remain in the session log.
Budgets: keep the selected entries (plus protected messages) under roughly {{budgetTokens}} tokens total.
{{previousSummary}}

Call the {{toolName}} tool exactly once with your selection and handoff summary. Do not answer in plain text.
Rules:
- Use exact ids from the candidate list below. Unknown or duplicate ids invalidate the whole plan.
- Each item's id is required. "rewrite" is optional; when present it replaces that entry's entire content.
- Never rewrite an assistant entry that contains tool calls.
- Keep each tool call together with its tool result; the validator repairs missing pairs automatically.
- "summary" must capture what the remaining conversation is doing and what comes next.
- Stay within the token budget; if it is tight, prefer dropping old tool results over dropping decisions or constraints.

<candidates>
{{candidates}}
</candidates>`;

export const DEFAULT_CONFIG: ContextPlanConfig = {
  enabled: true,
  preserveUserMessages: true,
  maxPreviewChars: 2000,
  maxOutputTokens: 8192,
  model: null,
  thinkingLevel: "low",
  promptTemplate: DEFAULT_PROMPT_TEMPLATE,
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

  if (raw.maxPreviewChars !== undefined) {
    const value = parsePositiveInt(raw.maxPreviewChars, 100, 50_000);
    if (value !== undefined) config.maxPreviewChars = value;
    else warn?.("pi-context-plan.maxPreviewChars must be an integer between 100 and 50000.");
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
  maxPreviewChars: number;
  maxOutputTokens: number;
  model: ModelRef | null;
  thinkingLevel: PlanThinkingLevel;
  promptTemplate: string;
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
