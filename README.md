# pi-context-plan

Pi compaction with a model-selected plan: keep entries, shorten verbose assistant text, and summarize the rest. Requires Pi 1.10+.

## Install

```bash
pi install npm:pi-context-plan
pi install git:github.com/fangtimmy/pi-context-plan
pi -e ./src/index.ts   # from a checkout, for one run
```

Package installs are recorded in `~/.pi/agent/settings.json`. Add `--local` to write the declaration to `.pi/settings.json` instead.

## Use

Compaction runs whenever Pi compacts, automatically or through `/compact [instructions]`.
Use `/context-plan` to configure the model, thinking level, user-message preservation, prompts, and enabled state. `/context-plan status` shows the effective configuration.

## How it works

1. Read the current session projection. Send user, assistant, tool-result, and custom-message entries to the planner as text, including their original entry IDs. Thinking is omitted; images are represented by `[image]`.
2. The model calls `submit_compaction_plan` with `{ items: [{ id, rewrite? }], summary }`. Unlisted entries are dropped from future model context.
3. Validate IDs, apply user-message preservation locally, and keep tool calls together with their results. User messages are visible to the planner; preservation is not part of its instructions. Rewrites are allowed only for user and assistant text, mainly to shorten verbose assistant messages. User preservation overrides user rewrites. Tool results, custom messages, and assistant entries containing tool calls cannot be rewritten; they can only be kept or dropped, with tool pairs kept together. ID prefixes are still added to all retained supported entries.
4. Append native `context_edit` records, then let Pi append the compaction summary. Every retained supported entry carries its original `[entryId]`, even when its body was not rewritten. Thinking is removed from retained assistant messages.

Pi's direct shell-execution (`bashExecution`) and branch-summary entries are outside this planner's native editing scope; they are not rewritten or given ID prefixes.

Original JSONL records are never deleted or overwritten. On subsequent compactions, the planner reads the latest effective content with the same original IDs. Search the session log by entry ID to recover the original content, or by `targetId` for its edits.

The previous summary's bare body is stored in compaction `details` and passed into the next planning call. The checkpoint preamble and session-log reference are added only to the displayed/model-facing summary.

## Failure handling

A plan is validated before anything is written. If the model replies without calling the tool, or calls it with unknown ids, duplicate ids, an illegal rewrite, or an empty summary, the exact reason is sent back and the planner gets one more request. Provider and network errors are not retried here, since rephrasing cannot fix them. Cancellation stops immediately.

If the second attempt fails too, the extension returns nothing and Pi's default summarizer compacts the session instead. Plans are never trimmed or capped silently: a plan that may not reduce context is applied with a warning. Edits and the compaction record remain separate native appends, not a transaction.

Every failure, retry, fallback, and ineffective plan shows a warning notice; the fallback notice names the reason and how much context Pi summarized, for example:

```
context-plan: context plan failed: socket hang up. Pi's default summarizer took over for ~157k tokens
```

Notices are UI only: they are not added to the session or sent to the model.

## Configuration

- Global: `<agent-dir>/pi-context-plan.json` (normally `~/.pi/agent/pi-context-plan.json`)
- Project: `<cwd>/.pi/pi-context-plan.json`

Project fields override global fields, which override the built-in defaults. Settings show the effective values for the selected scope. Explicit values are saved as selected, including defaults and `null`; delete a field from the JSON file to inherit it again. Invalid fields are ignored with a warning. A malformed file is never overwritten by the settings editor.

```json
{
  "enabled": true,
  "model": null,
  "thinkingLevel": "low",
  "preserveUserMessages": true
}
```

`model` accepts `{ "provider": "...", "id": "..." }`, `"provider/id"`, or `null` for the session model. Thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.

`promptTemplate`, `systemPrompt`, and `summaryPreamble` can be edited through `/context-plan` or set in JSON. An empty system prompt or preamble disables it; the prompt template must not be empty.

Prompt template placeholders:

| Placeholder | Value |
|---|---|
| `{{sessionLog}}` | Session JSONL path, or an ephemeral-session note |
| `{{previousSummary}}` | Previous summary, or `(none)` |
| `{{candidates}}` | All supported entries, including user messages |
| `{{toolName}}` | `submit_compaction_plan` |

If `{{candidates}}` is absent, the entries are appended. Old `{{protectedCount}}` and `{{protectedNote}}` placeholders expand to empty text.

## Development

```bash
bun install
bun run typecheck
```

Source layout: `index.ts` runs compaction, `plan.ts` handles messages and plans, `config.ts` reads/writes configuration, and `settings.ts` provides the settings UI.
