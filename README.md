# pi-context-plan

Pi compaction where a planning call decides what stays verbatim, what gets rewritten, and what becomes a summary.

![Before and after a plan-based compaction](https://raw.githubusercontent.com/fangtimmy/pi-context-plan/main/docs/compaction.svg)

## Why

Default compaction replaces the whole history with prose. Exact wording, failing output, and the reasons behind a decision disappear into a summary that is itself an approximation. Re-reading a file or re-running a command then costs a full turn.

This extension keeps the decision with the model that can judge it, and keeps the guarantees with code.

## What one compaction does

```text
session projection ──▶ planner ──▶ keep / rewrite / summarize
                                        │
                       local rules ─────┘  ids, tool pairs, user messages
                                        ▼
                    context_edit records + compaction summary
```

The planner reads every supported entry as text — user, assistant, tool result, and custom messages — with its original entry ID. Thinking blocks are omitted; images appear as `[image]`. It answers with one tool call: `{ items: [{ id, rewrite? }], summary }`.

Entries it leaves out are omitted from future model context. Everything it keeps is prefixed with its original `[entryId]`:

```text
[7c1f9e02] user: Fix the login redirect loop. Do not change the public API.
[c4a8b310] assistant: Loop came from a missing token branch; fix belongs in refreshSession.
```

Those IDs are stable. The same entry keeps `[7c1f9e02]` across later compactions, even after its content is rewritten again, so a model that needs detail can read that entry straight out of the session JSONL.

## Rules enforced in code

The planner judges content. These hold regardless of what it answers.

| Rule | Behavior |
|---|---|
| Rewrite scope | `rewrite` replaces the whole content of one user or assistant entry. Tool results, custom messages, and assistant entries containing tool calls can only be kept or dropped. |
| Tool pairs | A kept tool call keeps its result, and a kept result keeps its call. |
| User messages | Visible to the planner, but with `preserveUserMessages` enabled they are kept unchanged afterwards. The planner is not told this. |
| Original records | Nothing in the JSONL is deleted or overwritten. Compaction adds records. |

Direct shell executions (`bashExecution`) and branch summaries are outside this editing path: they are neither rewritten nor given ID prefixes.

The previous summary is stored as a bare body in the compaction `details` and fed into the next planning call. The checkpoint preamble and session-log reference are added only to the summary the model sees.

## When planning fails

| Situation | Result |
|---|---|
| Model replies without the tool, or sends an invalid plan (unknown or duplicate ID, illegal rewrite, empty summary) | The exact reason goes back to the planner, which gets one more request |
| Provider or network error | No retry; rephrasing cannot fix it |
| Second attempt also fails, or the user cancels | Nothing is written; Pi's default summarizer takes over, or the compaction stops |
| Plan may not reduce context | Applied anyway, with a warning |

Validation always finishes before the first record is written. Every retry, fallback, and ineffective plan is reported:

```text
context-plan: unknown entry id in plan; asking the planner to correct it
context-plan: context plan failed: socket hang up. Pi's default summarizer took over for ~157k tokens
```

Notices are UI only. They are not stored in the session and not sent to the model.

## Configuration

`/context-plan` edits the effective settings; `/context-plan status` prints them.

- Global: `<agent-dir>/pi-context-plan.json` (normally `~/.pi/agent/pi-context-plan.json`)
- Project: `<cwd>/.pi/pi-context-plan.json`

Project fields override global ones, which override the defaults. Settings show the effective value for the selected scope, so an inherited value is visible as inherited. Explicit choices are written as chosen, including defaults and `null`; delete a field to inherit it again. Invalid fields are ignored with a warning, and the settings editor never overwrites a malformed file.

```json
{
  "enabled": true,
  "model": null,
  "thinkingLevel": "low",
  "preserveUserMessages": true
}
```

`model` accepts `{ "provider": "...", "id": "..." }`, `"provider/id"`, or `null` to use the session model. Levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.

`promptTemplate`, `systemPrompt`, and `summaryPreamble` are editable in the same dialog or in JSON. An empty system prompt or preamble disables it; the prompt template cannot be empty.

| Placeholder | Value |
|---|---|
| `{{sessionLog}}` | Session JSONL path, or an ephemeral-session note |
| `{{previousSummary}}` | Previous summary, or `(none)` |
| `{{candidates}}` | All supported entries, including user messages |
| `{{toolName}}` | `submit_compaction_plan` |

Without `{{candidates}}` the entries are appended. Old `{{protectedCount}}` and `{{protectedNote}}` placeholders expand to empty text.

## Install

```bash
pi install npm:pi-context-plan
pi install git:github.com/fangtimmy/pi-context-plan
pi -e ./src/index.ts          # one run from a checkout
```

Requires Pi 1.10 or newer. Compaction runs whenever Pi compacts, automatically or through `/compact [instructions]`.

## Development

```bash
bun install
bun run typecheck
```

`index.ts` runs the compaction hook, `plan.ts` handles entries and plans, `config.ts` reads and writes settings, and `settings.ts` is the dialog.
