# pi-context-plan

Pi compaction extension: a planning call selects which session entries to keep, optionally rewrites entries, and produces a handoff summary. The result is applied with Pi's native `context_edit` and compaction entries.

## Install

Requires Pi 1.10 or newer.

```bash
pi -e /Users/timmy/Projects/pi-context-plan/src/index.ts
```

Or add the package path to `~/.pi/agent/settings.json` `packages`.

## Usage

Compaction runs automatically when Pi compacts (threshold, overflow, or `/compact`).

Run `/context-plan` in the TUI to configure:

- **Scope** — global or project config file
- **Compaction model** — any available model, or the session model
- **Thinking level** — `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`
- **Preserve user messages** — keep every user message (default on)
- **Max output tokens**
- **Prompt template** — multiline editor
- **System prompt** — multiline editor; empty sends no system prompt at all
- **Enabled**

`/context-plan status` prints the effective configuration and config paths.

## Configuration

Config files (project overrides global):

- global: `<agent-dir>/pi-context-plan.json` (normally `~/.pi/agent/pi-context-plan.json`)
- project: `<cwd>/.pi/pi-context-plan.json`

Example:

```json
{
  "model": { "provider": "magpie", "id": "deepseek/deepseek-flash" },
  "thinkingLevel": "low",
  "preserveUserMessages": true,
  "maxOutputTokens": 8192,
  "promptTemplate": "...",
  "systemPrompt": "..."
}
```

Setting a value back to its default removes it from that scope's file.

### Prompt template placeholders

| Placeholder | Replaced with |
|---|---|
| `{{sessionLog}}` | Absolute session JSONL path, or an ephemeral-session note |
| `{{protectedCount}}` | Number of protected user messages |
| `{{protectedNote}}` | Sentence describing protected messages (empty when none) |
| `{{budgetTokens}}` | Post-compaction target from Pi's effective `keepRecentTokens` (a target, not a quota) |
| `{{previousSummary}}` | Previous compaction summary, or `(none)` |
| `{{candidates}}` | Candidate lines with `[entryId]`, role, token estimate, preview |
| `{{toolName}}` | Output tool name (`submit_compaction_plan`) |

If a template omits `{{candidates}}`, the candidate list is appended automatically.

## Behavior

1. Model-visible entries (`user`, `assistant`, `toolResult`, `custom`) are collected; thinking blocks are omitted from the planning view. Entries are sent whole — the planner reads exactly what the next model would read, so its per-entry token estimate matches the content.
2. With `preserveUserMessages` enabled, user entries are hidden from candidates and always kept.
3. The planning call declares a single tool, `submit_compaction_plan`, with `{ items: [{ id, rewrite? }], summary }`. The plan is read from the tool-call arguments.
4. Validation checks ids exist and are unique, rejects rewrites on assistant entries with tool calls, repairs tool call/result pairs, and trims over-budget selections oldest-first (protected messages are never trimmed). The summary shares the same budget as the kept entries.
5. Dropped entries receive `context_edit` omissions; kept entries receive an id prefix (thinking stripped); rewrites replace content; a compaction entry is appended whose summary is a tag-free handoff body (Pi wraps it in `<summary>` itself) plus the session log path, with the plan in `details`.
6. If the model answers without calling the tool, the request is repeated once with a nudge. If it still does not produce a usable plan, the extension returns nothing and Pi runs its own summarizer.

## Tests

```bash
bun run typecheck
bun test
```

`PI_CONTEXT_PLAN_SESSION` and `PI_CONTEXT_PLAN_MODELS` select test fixtures for the real-session and live provider tests.
