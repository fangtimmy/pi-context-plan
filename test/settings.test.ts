import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import contextPlanExtension from "../src/index.ts";
import { SETTINGS_COMMAND } from "../src/settings.ts";

test("settings command renders the TUI overlay in TUI mode", async () => {
  initTheme("dark");
  const root = await mkdtemp(join(tmpdir(), "pi-context-plan-settings-ui-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    contextPlanExtension({
      on() {},
      registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands.set(name, command);
      },
    } as never);
    const command = commands.get(SETTINGS_COMMAND)!;

    let component: { render(width: number): readonly string[]; handleInput(data: string): void } | undefined;
    let close: ((value: { reason: "close" | "edit-prompt" }) => void) | undefined;
    const ctx = {
      cwd: root,
      mode: "tui",
      hasUI: true,
      ui: {
        notify() {},
        async editor() {
          return undefined;
        },
        custom(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: unknown) => void) => unknown) {
          return new Promise((resolve) => {
            close = (value) => resolve(value);
            component = factory(
              { requestRender() {} },
              { fg: (_color: string, text: string) => text, bold: (text: string) => text },
              {},
              (value) => resolve(value),
            ) as typeof component;
          });
        },
      },
      modelRegistry: {
        getAvailable() {
          return [
            { provider: "magpie", id: "deepseek/deepseek-flash", name: "DeepSeek Flash" },
            { provider: "magpie", id: "chainreactors/deepseek-flash" },
          ];
        },
      },
    };
    const running = command.handler("", ctx);
    await Promise.resolve();
    expect(component).toBeDefined();
    const lines = component!.render(100).join("\n");
    expect(lines).toContain("pi-context-plan");
    expect(lines).toContain("Compaction model");
    expect(lines).toContain("Thinking level");
    expect(lines).toContain("Preserve user messages");
    expect(lines).toContain("Prompt template");
    expect(lines).toContain("Writes");
    close?.({ reason: "close" });
    await running;
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
