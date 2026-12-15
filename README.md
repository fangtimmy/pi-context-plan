# pi-context-plan

Plan-based compaction for [Pi](https://pi.dev). Instead of replacing old history with prose, a real model call chooses which session entries to keep by their permanent 8-character entry id, optionally rewrites an entry, and writes one summary. The selection is applied with Pi's native `context_edit` entries and a native compaction entry.

## Why

- **No id translation.** The model sees and outputs the real session entry ids, so the resulting context can point straight at the JSONL log.
- **One list for keep and rewrite.** The same item list is the plan; omitted ids are dropped.
- **Verbatim where it matters.** Kept entries remain the original messages (plus an id prefix). Rewrites are optional.
- **User messages survive by default.** Protected user entries are not even shown as candidates and are always kept.
- **One cold read.** Planning and summarization happen in one request; the summary is part of the same JSON response.

## Install

Requirements: Pi 1.10 or newer.

Load directly while developing:

```bash
pi -e /Users/timmy/Projects/pi-context-plan/src/index.ts
```

Or add the package path to `~/.pi/agent/settings.json` `packages`.

## How it works

1. Build the current session projection and collect model-visible entries (`user`, `assistant`, `toolResult`, `custom`). Thinking blocks are omitted from the planning view.
2. User messages are protected when `PI_CONTEXT_PLAN_PRESERVE_USER` is enabled (default): they are excluded from the candidate list and always kept.
3. Flatten the remaining candidates with their real entry id, role, token estimate, and a bounded preview. Include the absolute session JSONL path and any previous summary.
4. Ask the current model for one JSON object:

```json
{
  "items": [
    { "id": "c3d4e5f6" },
    { "id": "9f8e7d6c", "rewrite": "condensed replacement" }
  ],
  "summary": "handoff summary"
}
```

5. Validate the plan: ids must exist, be unique, and come from the candidate list; rewrites are rejected on assistant entries containing tool calls; tool call/result pairs are repaired; over-budget plans are trimmed oldest-first per tool pair/entry (protected messages never trimmed). Any invalid plan falls back to Pi's default compaction.
6. Apply edits: dropped entries get `context_edit` omissions, kept entries get an id prefix (thinking stripped), rewrites replace content, and a compaction entry is appended whose summary starts with the session log path. The stored `details` contains the selected items and session path.

The tool/tool-result closure and budget trim are mechanical; the model only chooses content.

## Configuration

| Environment variable | Default | Meaning |
|---|---|---|
| `PI_CONTEXT_PLAN_PRESERVE_USER` | `true` | Force-keep every human user message (`0`/`false` disables). |
| `PI_CONTEXT_PLAN_MAX_CHARS` | `2000` | Max characters per candidate preview in the planning prompt. |
| `PI_CONTEXT_PLAN_MAX_OUTPUT` | `8192` | Max output tokens for the planning request (clamped to `model.maxTokens`). |

## Tests

```bash
bun run typecheck
bun test
```

`test/plan.test.ts` runs against the real session at `PI_CONTEXT_PLAN_SESSION` (defaults to the session this extension was built from). `test/live.test.ts` starts the real Pi CLI on a copy of that session with an isolated agent directory, forces compaction, and sends a real request through the configured provider (`models.json` from `~/.pi/agent/models.json`). It is skipped automatically when the session or models file is unavailable. Override either path with `PI_CONTEXT_PLAN_SESSION` / `PI_CONTEXT_PLAN_MODELS`.
