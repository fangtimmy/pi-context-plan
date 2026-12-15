# pi-context-plan

Plan-based compaction for [Pi](https://pi.dev). Instead of replacing old history with prose, a dedicated model call selects which session entries to keep by their permanent 8-character entry id, optionally rewrites an entry, and returns one handoff summary through a dedicated output tool. The selection is applied with Pi's native `context_edit` entries and a native compaction entry.

## Why

- **No id translation.** The model sees and outputs the real session entry ids, so the resulting context can point straight at the JSONL log.
- **One list for keep and rewrite.** The same item list is the plan; omitted ids are dropped.
- **Structured output via a tool.** The planning request declares a single `submit_compaction_plan` tool and reads its typed arguments; assistant prose is never parsed as JSON.
- **Configurable planner.** Pick a different model and thinking level for compaction, and edit the prompt template.
- **User messages survive by default.** Protected user entries are not shown as candidates and are always kept.
- **One cold read.** Planning and summarization happen in one request; the summary is part of the same tool call.

## Install

Requirements: Pi 1.10 or newer.

Load directly while developing:

```bash
pi -e /Users/timmy/Projects/pi-context-plan/src/index.ts
```

Or add the package path to `~/.pi/agent/settings.json` `packages`.

## Configuration

Settings live in JSON files (project overrides global):

- global: `<agent-dir>/pi-context-plan.json` (normally `~/.pi/agent/pi-context-plan.json`)
- project: `<cwd>/.pi/pi-context-plan.json`

Run `/context-plan` in the TUI to open the settings overlay. It edits the selected scope directly and covers:

- **Compaction model** — searchable list of available models, or `(session model)`.
- **Thinking level** — `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.
- **Preserve user messages** — force-keep every human user message.
- **Preview chars per entry** — bounded preview size in the planning prompt.
- **Max output tokens** — output cap for the planning request.
- **Prompt template** — opens the multiline editor; supports placeholders below.
- **Enabled** — disable to hand compaction back to Pi's default summarizer.
- **Scope** — switch between global and project config files.

`/context-plan status` (or running it without a TUI) prints the effective configuration and config file paths.

Example `pi-context-plan.json`:

```json
{
  "model": { "provider": "magpie", "id": "deepseek/deepseek-flash" },
  "thinkingLevel": "low",
  "preserveUserMessages": true,
  "maxPreviewChars": 2000,
  "maxOutputTokens": 8192,
  "promptTemplate": "..."
}
```

Setting a key back to its default removes it from that scope's file, so project files stay sparse overrides.

### Prompt template placeholders

| Placeholder | Replaced with |
|---|---|
| `{{sessionLog}}` | Absolute session JSONL path, or an ephemeral-session note |
| `{{protectedCount}}` | Number of protected user messages |
| `{{protectedNote}}` | Sentence describing protected messages (empty when none) |
| `{{budgetTokens}}` | Planning budget from Pi's effective `keepRecentTokens` |
| `{{previousSummary}}` | Previous compaction summary wrapped in `<previous_summary>`, or `(none)` |
| `{{candidates}}` | Flattened candidate lines with `[entryId]`, role, token estimate, preview |
| `{{toolName}}` | Name of the output tool (`submit_compaction_plan`) |

If a custom template omits `{{candidates}}`, the candidate list is appended automatically so the planner always sees the entries.

## How it works

1. Build the current session projection and collect model-visible entries (`user`, `assistant`, `toolResult`, `custom`). Thinking blocks are omitted from the planning view.
2. User messages are protected by default: they are excluded from the candidate list and always kept.
3. Flatten the remaining candidates with their real entry id, role, token estimate, and a bounded preview, then render the configured prompt template with the session log path and previous summary.
4. Call the configured planner model with a single tool, `submit_compaction_plan`, whose JSON schema is `{ items: [{ id, rewrite? }], summary }`. Read the plan from the tool-call arguments, not from assistant text.
5. Validate the plan: ids must exist, be unique, and come from the candidate list; rewrites are rejected on assistant entries containing tool calls; tool call/result pairs are repaired; over-budget plans are trimmed oldest-first per tool pair/entry (protected messages never trimmed). Missing/invalid tool calls use a deterministic fallback plan that still protects user messages.
6. Apply edits: dropped entries get `context_edit` omissions, kept entries get an id prefix (thinking stripped), rewrites replace content, and a compaction entry is appended whose summary starts with the session log path. `details` stores the selected items, model, thinking level, session path, and whether the plan came from the model or fallback.

## Tests

```bash
bun run typecheck
bun test
```

`test/plan.test.ts`, `test/config.test.ts`, and `test/extension.test.ts` cover plan validation, config/TUI helpers, and the extension hook (including configured model, thinking level, custom prompt template, and output-tool call) against the real session at `PI_CONTEXT_PLAN_SESSION` (defaults to the session this extension was built from). `test/live.test.ts` starts the real Pi CLI on a copy of that session with an isolated agent directory, forces automatic compaction, and sends real provider requests through the configured model in `models.json` (default `~/.pi/agent/models.json`); it is skipped automatically when the session or models file is unavailable. Override either path with `PI_CONTEXT_PLAN_SESSION` / `PI_CONTEXT_PLAN_MODELS` (these select test fixtures, not extension settings).
