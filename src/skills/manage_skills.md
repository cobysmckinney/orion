# Build and edit skills

Capture a routine from a chat or document, correct a step or find a skill to turn on.

## When to use

Use for repeatable procedures. If the user asks to remember a single preference, use memory. Enabling a skill never schedules work or connects an account.

## Before starting

Confirm which bot will use the procedure. Check its current index for a match. Work in that bot’s chat and keep its files, examples and private details out of other bots’ libraries.

## Procedure

1. For an optional workflow, have the user open Skills in the sidebar, choose the bot and search for the task. Once enabled, check the index and call use_skill to load it. A personal file with the same name takes precedence.
2. For a new procedure, suggest a concrete command like “/learn how we prepared this report” or “/author-skill check-invoices Walk me through the checks”. The user starts the command. In an active teaching task, follow its save_skill rules.
3. When drafting, separate stable steps from inputs that change each time. Include when to use it, checks, approval points and how to handle failure. Remove sample identities and secrets. For a source, keep its order and limits.
4. For a correction, load the skills group. Call update_skill with the personal name alone. Preserve unrelated text, send the complete revision with the version just read, then check the saved result. Re-read after a conflict.

## Pitfalls

Built-in and enabled optional workflows are read-only. Use a distinct personal name for a variation. Never edit the library through shell or file tools.

## Report

Provide the saved name and a realistic /skills run example, or the exact next command when setup still needs the user.

## Verification

Confirm the save or version before calling it installed. For an unwanted edit, point to Versions or /skills undo followed by the name.
