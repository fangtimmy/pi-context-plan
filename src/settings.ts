import { getAgentDir, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Container,
  SettingsList,
  Text,
  type Component,
  type SettingItem,
} from "@earendil-works/pi-tui";
import {
  DEFAULT_CONFIG,
  DEFAULT_PROMPT_TEMPLATE,
  DEFAULT_SYSTEM_PROMPT,
  THINKING_LEVELS,
  configPaths,
  loadConfig,
  loadScopedConfig,
  updateScopeConfig,
  type ConfigPatch,
  type ConfigScope,
  type ContextPlanConfig,
  type ModelRef,
} from "./config.ts";

export const SETTINGS_COMMAND = "context-plan";

const SESSION_MODEL_VALUE = "__session_model__";


function modelKey(model: ModelRef): string {
  return `${model.provider}/${model.id}`;
}

function modelDisplay(model: ModelRef | null): string {
  return model ? modelKey(model) : "(session model)";
}

function parseModelKey(key: string): ModelRef | undefined {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return undefined;
  return { provider: key.slice(0, slash), id: key.slice(slash + 1) };
}

function buildModelSubmenu(
  models: readonly { provider: string; id: string; name?: string }[],
  current: ModelRef | null,
  done: (value?: string) => void,
): Component {
  const currentKey = current ? modelKey(current) : SESSION_MODEL_VALUE;
  const top: SettingItem[] = [
    {
      id: SESSION_MODEL_VALUE,
      label: `${currentKey === SESSION_MODEL_VALUE ? "✓ " : "  "}(session model)`,
      description: "Use the session's active model",
      currentValue: "",
      values: [""],
    },
  ];
  const seen = new Set<string>();
  const sorted = [...models].sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
  for (const model of sorted) {
    const key = `${model.provider}/${model.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    top.push({
      id: key,
      label: `${currentKey === key ? "✓ " : "  "}${key}${model.name ? ` · ${model.name}` : ""}`,
      description: `Use ${key} for compaction planning`,
      currentValue: "",
      values: [""],
    });
  }
  const list = new SettingsList(
    top,
    10,
    getSettingsListTheme(),
    (id) => done(id),
    () => done(),
    { enableSearch: true },
  );
  const title = new Text("Select compaction model", 0, 1);
  const container = new Container();
  container.addChild(title);
  container.addChild(list);
  return {
    render(width: number) {
      return container.render(width);
    },
    invalidate() {
      container.invalidate();
    },
    handleInput(data: string) {
      list.handleInput(data);
    },
  };
}

interface OverlayState {
  scope: ConfigScope;
  config: ContextPlanConfig;
}

interface OverlayResult {
  reason: "close" | "edit-prompt" | "edit-system" | "edit-preamble";
}

async function openSettingsOverlay(
  ctx: ExtensionContext,
  initialScope: ConfigScope,
): Promise<{ result: OverlayResult; scope: ConfigScope }> {
  const agentDir = getAgentDir();
  const models = ctx.modelRegistry.getAvailable();
  const state: OverlayState = {
    scope: initialScope,
    config: loadScopedConfig(initialScope, ctx.cwd, agentDir),
  };

  const result = await ctx.ui.custom<OverlayResult>((tui, theme, _keybindings, done) => {
    let settingsList: SettingsList;

    const scopeLabel = () => (state.scope === "global" ? "Global · ~/.pi/agent" : "Project · .pi");
    const items = (): SettingItem[] => [
      {
        id: "scope",
        label: "Scope",
        description: "Which config file this overlay reads and writes. Project overrides global.",
        currentValue: scopeLabel(),
        values: [scopeLabelFor("global"), scopeLabelFor("project")],
      },
      {
        id: "model",
        label: "Compaction model",
        description: "Model used to plan and summarize compaction. Enter opens a searchable model list.",
        currentValue: modelDisplay(state.config.model),
        submenu: (_current, close) =>
          buildModelSubmenu(models, state.config.model, (value) => close(value)),
      },
      {
        id: "thinkingLevel",
        label: "Thinking level",
        description: "Reasoning effort sent to the compaction model.",
        currentValue: state.config.thinkingLevel,
        values: [...THINKING_LEVELS],
      },
      {
        id: "preserveUserMessages",
        label: "Preserve user messages",
        description: "Force-keep every human user message; protected entries are hidden from candidates.",
        currentValue: String(state.config.preserveUserMessages),
        values: ["true", "false"],
      },
      {
        id: "promptTemplate",
        label: "Prompt template",
        description:
          "Enter to edit in the multiline editor. Placeholders: {{sessionLog}}, {{protectedNote}}, {{previousSummary}}, {{candidates}}, {{toolName}}.",
        currentValue: "edit...",
        values: ["edit..."],
      },
      {
        id: "systemPrompt",
        label: "System prompt",
        description: "Enter to edit. Sent with the planning request; leave empty to send none.",
        currentValue: "edit...",
        values: ["edit..."],
      },
      {
        id: "summaryPreamble",
        label: "Checkpoint preamble",
        description: "Text stored ahead of the summary so the next model treats it as background. Enter to edit.",
        currentValue: "edit...",
        values: ["edit..."],
      },
      {
        id: "enabled",
        label: "Enabled",
        description: "Disable to hand compaction back to Pi's default summarizer.",
        currentValue: String(state.config.enabled),
        values: ["true", "false"],
      },
    ];

    const note = new Text("", 0, 0);
    const noteText = () =>
      theme.fg(
        "muted",
        `Writes ${state.scope === "global" ? configPaths(ctx.cwd, agentDir).global : configPaths(ctx.cwd, agentDir).project}`,
      );
    const refreshValues = () => {
      settingsList.updateValue("scope", scopeLabel());
      settingsList.updateValue("model", modelDisplay(state.config.model));
      settingsList.updateValue("thinkingLevel", state.config.thinkingLevel);
      settingsList.updateValue("preserveUserMessages", String(state.config.preserveUserMessages));
      settingsList.updateValue("enabled", String(state.config.enabled));
      note.setText(noteText());
      container.invalidate();
    };

    const save = (patch: ConfigPatch) => {
      updateScopeConfig(state.scope, ctx.cwd, agentDir, patch);
      state.config = loadScopedConfig(state.scope, ctx.cwd, agentDir);
    };

    settingsList = new SettingsList(
      items(),
      10,
      getSettingsListTheme(),
      (id, newValue) => {
        switch (id) {
          case "scope": {
            state.scope = newValue === scopeLabelFor("project") ? "project" : "global";
            state.config = loadScopedConfig(state.scope, ctx.cwd, agentDir);
            refreshValues();
            break;
          }
          case "model": {
            if (newValue === SESSION_MODEL_VALUE) {
              save({ model: null });
            } else {
              const model = parseModelKey(newValue);
              if (model) save({ model });
            }
            refreshValues();
            break;
          }
          case "thinkingLevel":
            if ((THINKING_LEVELS as readonly string[]).includes(newValue)) {
              save({ thinkingLevel: newValue as ContextPlanConfig["thinkingLevel"] });
            }
            break;
          case "preserveUserMessages":
            save({ preserveUserMessages: newValue === "true" });
            break;
          case "enabled":
            save({ enabled: newValue === "true" });
            break;
          case "promptTemplate":
            done({ reason: "edit-prompt" });
            return;
          case "systemPrompt":
            done({ reason: "edit-system" });
            return;
          case "summaryPreamble":
            done({ reason: "edit-preamble" });
            return;
        }
        tui.requestRender();
      },
      () => done({ reason: "close" }),
      { enableSearch: true },
    );

    const header = new Text(theme.fg("accent", theme.bold("pi-context-plan")), 0, 0);
    note.setText(noteText());
    const container = new Container();
    container.addChild(header);
    container.addChild(note);
    container.addChild(settingsList);

    return {
      capturesViewportInput: settingsList.capturesViewportInput,
      render(width: number) {
        return container.render(width);
      },
      invalidate() {
        container.invalidate();
      },
      handleInput(data: string) {
        settingsList.handleInput(data);
        tui.requestRender();
      },
    };
  });

  return { result, scope: state.scope };
}

function scopeLabelFor(scope: ConfigScope): string {
  return scope === "global" ? "Global · ~/.pi/agent" : "Project · .pi";
}

export function formatConfigSummary(cwd: string, agentDir: string): string {
  const config = loadConfig(cwd, agentDir);
  const paths = configPaths(cwd, agentDir);
  const lines = [
    `pi-context-plan: ${config.enabled ? "enabled" : "disabled"}`,
    `model: ${config.model ? `${config.model.provider}/${config.model.id}` : "(session model)"}`,
    `thinking level: ${config.thinkingLevel}`,
    `preserve user messages: ${config.preserveUserMessages}`,
    `prompt template: ${config.promptTemplate === DEFAULT_PROMPT_TEMPLATE ? "default" : `custom (${config.promptTemplate.length} chars)`}`,
    `system prompt: ${
      config.systemPrompt === DEFAULT_SYSTEM_PROMPT
        ? "default"
        : config.systemPrompt.trim()
          ? `custom (${config.systemPrompt.length} chars)`
          : "none"
    }`,
    `checkpoint preamble: ${
      config.summaryPreamble === DEFAULT_CONFIG.summaryPreamble
        ? "default"
        : config.summaryPreamble.trim()
          ? `custom (${config.summaryPreamble.length} chars)`
          : "none"
    }`,
    `global config: ${paths.global}`,
    `project config: ${paths.project}`,
  ];
  return lines.join("\n");
}

export function registerSettingsCommand(pi: ExtensionAPI): void {
  pi.registerCommand(SETTINGS_COMMAND, {
    description: "Configure pi-context-plan (model, thinking, prompts, protection)",
    handler: async (args, ctx) => {
      const agentDir = getAgentDir();
      if (args.trim() === "status" || ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify(formatConfigSummary(ctx.cwd, agentDir), "info");
        return;
      }
      let scope: ConfigScope = "global";
      // Prompt editing uses the multiline editor, which is a separate dialog;
      // close the overlay, edit, save, then reopen in the same scope.
      for (;;) {
        const { result, scope: nextScope } = await openSettingsOverlay(ctx, scope);
        scope = nextScope;
        if (result.reason === "close") break;
        const current = loadScopedConfig(scope, ctx.cwd, agentDir);
        if (result.reason === "edit-system") {
          const edited = await ctx.ui.editor("Planner system prompt (empty to send none)", current.systemPrompt);
          if (edited !== undefined) {
            updateScopeConfig(scope, ctx.cwd, agentDir, { systemPrompt: edited });
            ctx.ui.notify(edited.trim() ? "Saved planner system prompt." : "Planner system prompt disabled.", "info");
          }
          continue;
        }
        if (result.reason === "edit-preamble") {
          const edited = await ctx.ui.editor("Checkpoint preamble (empty to disable)", current.summaryPreamble);
          if (edited !== undefined) {
            updateScopeConfig(scope, ctx.cwd, agentDir, { summaryPreamble: edited });
            ctx.ui.notify(edited.trim() ? "Saved checkpoint preamble." : "Checkpoint preamble disabled.", "info");
          }
          continue;
        }
        if (result.reason === "edit-prompt") {
          const edited = await ctx.ui.editor("Compaction prompt template", current.promptTemplate);
          if (edited !== undefined) {
            if (!edited.trim()) {
              ctx.ui.notify("Prompt template cannot be empty.", "warning");
              continue;
            }
            updateScopeConfig(scope, ctx.cwd, agentDir, { promptTemplate: edited });
            ctx.ui.notify("Saved compaction prompt template.", "info");
          }
          continue;
        }
      }
    },
  });
}
