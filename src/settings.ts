import { getAgentDir, getSettingsListTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SettingsList, Text, type SettingItem } from "@earendil-works/pi-tui";
import {
  DEFAULT_CONFIG,
  THINKING_LEVELS,
  configPaths,
  loadConfig,
  parseModel,
  updateScopeConfig,
  type ConfigPatch,
  type ConfigScope,
  type ContextPlanConfig,
  type ModelRef,
} from "./config.ts";

const TEXT_SETTINGS = {
  promptTemplate: { label: "Prompt template", description: "Edit the planning prompt. Placeholders: {{sessionLog}}, {{previousSummary}}, {{candidates}}, {{toolName}}." },
  systemPrompt: { label: "System prompt", description: "Edit the planner's system prompt. Empty disables it." },
  summaryPreamble: { label: "Checkpoint preamble", description: "Edit the text before the summary. Empty disables it." },
};
type TextSetting = keyof typeof TEXT_SETTINGS;

function modelLabel(model: ModelRef | null): string {
  return model ? `${model.provider}/${model.id}` : "(session model)";
}

function modelMenu(ctx: ExtensionContext, current: ModelRef | null, done: (value?: string) => void): SettingsList {
  const keys = [...new Set(ctx.modelRegistry.getAvailable().map(modelLabel))].sort();
  const items = ["(session model)", ...keys].map((key): SettingItem => ({
    id: key,
    label: `${key === modelLabel(current) ? "✓ " : ""}${key}`,
    currentValue: "",
    values: [""],
  }));
  const list = new SettingsList(items, 10, getSettingsListTheme(), (id) => done(id), () => done(), { enableSearch: true });
  list.selectItem(modelLabel(current));
  return list;
}

async function openSettings(ctx: ExtensionContext, initialScope: ConfigScope, selected = "scope") {
  const agentDir = getAgentDir();
  let scope = initialScope;
  const warn = (message: string) => ctx.ui.notify(message, "warning");
  let config = loadConfig(ctx.cwd, agentDir, scope, warn);
  const edit = await ctx.ui.custom<TextSetting | undefined>((tui, theme, _keys, done) => {
    const items = (): SettingItem[] => [
      {
        id: "scope", label: "Scope", currentValue: scope, values: ["global", "project"],
        description: "Shown values include inherited settings. Project overrides global; delete a JSON field to inherit it again.",
      },
      {
        id: "model", label: "Compaction model", currentValue: modelLabel(config.model),
        description: "Enter to choose a model, or use the session's active model.",
        submenu: (_value, close) => modelMenu(ctx, config.model, close),
      },
      {
        id: "thinkingLevel", label: "Thinking level", currentValue: config.thinkingLevel, values: [...THINKING_LEVELS],
        description: "Reasoning effort for the planning request.",
      },
      {
        id: "preserveUserMessages", label: "Preserve user messages", currentValue: String(config.preserveUserMessages), values: ["true", "false"],
        description: "Keep user messages unchanged when applying the model's plan.",
      },
      ...Object.entries(TEXT_SETTINGS).map(([id, setting]) => ({ ...setting, id, currentValue: "edit...", values: ["edit..."] })),
      {
        id: "enabled", label: "Enabled", currentValue: String(config.enabled), values: ["true", "false"],
        description: "Disable to use Pi's default compaction.",
      },
    ];
    const container = new Container();
    const note = new Text("", 0, 0);
    const refresh = () => {
      config = loadConfig(ctx.cwd, agentDir, scope, warn);
      for (const item of items()) list.updateValue(item.id, item.currentValue);
      note.setText(theme.fg("muted", `Writes ${configPaths(ctx.cwd, agentDir)[scope]}`));
      container.invalidate();
      tui.requestRender();
    };
    const list = new SettingsList(items(), 10, getSettingsListTheme(), (id, value) => {
      if (id === "promptTemplate" || id === "systemPrompt" || id === "summaryPreamble") {
        done(id);
        return;
      }
      const patch: ConfigPatch = {};
      switch (id) {
        case "scope": scope = value === "project" ? "project" : "global"; break;
        case "model": {
          const model = value === "(session model)" ? null : parseModel(value);
          if (model !== undefined) patch.model = model;
          break;
        }
        case "thinkingLevel": patch.thinkingLevel = value as ContextPlanConfig["thinkingLevel"]; break;
        case "preserveUserMessages": patch.preserveUserMessages = value === "true"; break;
        case "enabled": patch.enabled = value === "true"; break;
      }
      if (id !== "scope") {
        try {
          updateScopeConfig(scope, ctx.cwd, agentDir, patch);
        } catch (error) {
          ctx.ui.notify(`Could not save settings: ${String(error)}`, "error");
        }
      }
      refresh();
    }, () => done(undefined));
    list.selectItem(selected);
    container.addChild(new Text(theme.fg("accent", theme.bold("pi-context-plan")), 0, 0));
    container.addChild(note);
    container.addChild(list);
    refresh();
    return {
      capturesViewportInput: list.capturesViewportInput,
      render: (width) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput(data) { list.handleInput(data); tui.requestRender(); },
    };
  });
  return { scope, edit };
}

export function formatConfigSummary(cwd: string, agentDir: string): string {
  const config = loadConfig(cwd, agentDir);
  const paths = configPaths(cwd, agentDir);
  return [
    `pi-context-plan: ${config.enabled ? "enabled" : "disabled"}`,
    `model: ${modelLabel(config.model)}`,
    `thinking level: ${config.thinkingLevel}`,
    `preserve user messages: ${config.preserveUserMessages}`,
    ...Object.entries(TEXT_SETTINGS).map(([key, { label }]) => {
      const value = config[key as TextSetting];
      return `${label}: ${value === DEFAULT_CONFIG[key as TextSetting] ? "default" : value.trim() ? `custom (${value.length} chars)` : "none"}`;
    }),
    `global config: ${paths.global}`,
    `project config: ${paths.project}`,
  ].join("\n");
}

export function registerSettingsCommand(pi: ExtensionAPI): void {
  pi.registerCommand("context-plan", {
    description: "Configure compaction model, prompts, and user-message preservation",
    handler: async (args, ctx) => {
      const agentDir = getAgentDir();
      if (args.trim() === "status" || ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify(formatConfigSummary(ctx.cwd, agentDir), "info");
        return;
      }
      let scope: ConfigScope = "global";
      let selected = "scope";
      for (;;) {
        const result = await openSettings(ctx, scope, selected);
        scope = result.scope;
        const key = result.edit;
        if (!key) return;
        selected = key;
        const current = loadConfig(ctx.cwd, agentDir, scope);
        const edited = await ctx.ui.editor(TEXT_SETTINGS[key].label, current[key]);
        if (edited === undefined) continue;
        if (key === "promptTemplate" && !edited.trim()) {
          ctx.ui.notify("Prompt template cannot be empty.", "warning");
          continue;
        }
        try {
          updateScopeConfig(scope, ctx.cwd, agentDir, { [key]: edited });
        } catch (error) {
          ctx.ui.notify(`Could not save settings: ${String(error)}`, "error");
        }
      }
    },
  });
}
