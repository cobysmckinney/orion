# Teach a bot

Update a specialist’s job or save a lesson in its notebook while keeping earlier instructions.

## When to use

Use for corrections meant to carry into a specialist’s future work. Keep directions for this reply in the chat. A change to one scheduled task belongs to that task.

## Before starting

Use the current bot id or resolve the named specialist with bot_list in the bots group. Check the exact id with bot_get. Gizmo itself has memory and personal skills, but no specialist notebook. If several bots match, clarify the target before writing.

## Procedure

1. Decide where the instruction belongs. A new role, name or standing limit changes the profile. A working convention, checked location or lesson from a run belongs in the notebook. Keep a reusable multi-step procedure in that bot’s skills.
2. For a requested profile change, call bot_update with the id and only the fields to change. The mission field replaces the full text. Merge the edit into the current mission and keep unrelated constraints and timing intact. Omit specialty so automatic labels follow the mission and custom labels stay put. Only change this public label on request. An empty string restores automatic naming.
3. For a lesson, use bot_notebook with the complete updated notebook. Keep still-valid notes and omit secrets, raw messages and temporary guesses. On a conflict, merge with current_notebook before resubmitting. If the two edits conflict in meaning, ask.
4. Check the result and read the bot back. Confirm the correction appears once and unrelated instructions survived.

## Pitfalls

A chat reply alone cannot guarantee what a future run will know. Unattended runs can write only their own permitted notebook. Never change a mission or start a run as a side effect of teaching.

## Report

Say which bot changed, where the lesson lives and what the next run will do differently.

## Verification

If the tool refused, the id changed or the read-back differs, report the gap. Keep proposed wording distinct from saved instructions.
