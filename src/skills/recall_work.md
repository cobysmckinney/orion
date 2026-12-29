# Pick up past work

Find what you decided in a previous chat or run and check what still needs doing.

## When to use

Use for “where did we leave off?”, a decision from an earlier session or a question about a scheduled report. Use the current reply directly when it already contains the evidence.

## Before starting

Identify the owning bot, topic, rough date and whether the user wants a recap or further action. A bot searches its own conversations and scheduled work. If the conversation belongs elsewhere, direct the user to that bot’s chat.

## Procedure

1. Check the visible conversation and recent run reports. For older work, use session_search with a distinctive phrase, filename or project. Inspect titles and dates. If indexing is incomplete, allow for missing results.
2. Call session_read with the matching session_id and a focused query. Use next_offset to reach the decision and any later correction. Check the user’s words, the reply and the actual outcome separately.
3. For a named specialist’s reported result, bot_get can show recent runs. Check the task name, date, outcome and any truncation. Use memory_search for durable preferences that bear on the decision.
4. Before continuing a requested action, check the current file, record or task. Verify whether the last attempt took effect. Resume at the first genuinely unfinished step.

## Pitfalls

A proposal or partial report can sound like a decision. Earlier instructions and approvals do not grant new permission. Keep results scoped to the request. Never search private data folders to fill gaps.

## Report

Lead with the last confirmed decision, its date and the next open item. Cite the conversation or report briefly and flag conflicting or missing evidence.

## Verification

Check that a later correction has not superseded your answer. If the last action is uncertain, say what could confirm it before repeating it.
