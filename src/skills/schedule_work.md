# Schedule a task

Turn a request into work the right bot can repeat and check when it will run next.

## When to use

Use for reminders, recurring work, timing changes and missed runs. Keep one-off requests for immediate work in chat.

## Before starting

Confirm the owner, instructions, local time and recurrence with the user. Resolve ambiguous dates and time zones. Use the bots group. Unattended runs cannot manage schedules.

## Procedure

1. Check list_scheduled_tasks for an existing task and bot_get for a specialist’s mission schedule. Match the owner and id.
2. For a new task, call schedule_task in the intended bot’s chat. Include sources the bot can reopen, a date window, permitted actions, duplicate checks, where to report and what to do if access fails. Replace “this attachment” with a stable location.
3. Call update_scheduled_task with the id and changed fields only. Its prompt replaces the full instruction. Never rebuild it from the listing’s 300-character preview. Use bot_update for the whole mission schedule.
4. Recheck the saved id, owner, enabled state and next local start. Look for an existing task after a timeout. For a missed run, check last status, scheduling settings, app availability and access.

## Pitfalls

Use local cron for a fixed hour and an interval for elapsed time. A bot’s separate tasks keep their own schedules when its mission pauses. Website tasks need the desktop app and the right profile signed in. Steps needing approval can be skipped and must be reported.

## Report

Give the owner, timing, next start and open prerequisites. For pause or resume, point to Scheduled tasks. Only use cancel_scheduled_task for an explicit deletion request.

## Verification

A saved schedule proves only setup. Check a dated report before claiming a run succeeded. Never run the task as an unrequested test.
