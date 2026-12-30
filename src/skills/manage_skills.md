# Build and edit skills

Save a routine from a chat or document as a skill, correct a step or find a skill to turn on.

## When to use

Use for repeatable procedures. If the user asks to remember a single preference, use memory. Enabling a skill never schedules work or connects an account.

## Before starting

Confirm which bot will use the procedure. Check its current index for a match. Work in that bot’s chat and keep its files, examples and private details out of other bots’ libraries.

## Procedure

1. For an optional workflow, have the user open Skills in the sidebar, choose the bot and search for the task. Once enabled, check the index and call use_skill to load it. A personal file with the same name takes precedence.
2. For a new procedure, draft it from this chat, the user’s description or a document read to its end. Ask only for steps you cannot infer. Then call save_skill once per procedure with a lowercase-dashed name. The user reviews the text there, so no command is needed. Suggest /learn for a folder of documents and /author-skill for an interview. While either runs, follow its rules.
3. Write “# Title”, a paragraph on what it does and when to use it, then When to use, Before starting, numbered Procedure, Pitfalls and Verification. Separate stable steps from inputs that change. Include checks, approval points and how to handle failure. Remove sample identities and secrets. For a document, keep its order and limits and end with “Source: path or URL”.
4. For a correction, load the skills group. Call update_skill with the personal name alone. Preserve unrelated text, send the complete revision with the version just read, then check the saved result. Re-read after a conflict.

## Pitfalls

Built-in and enabled optional workflows are read-only. Use a distinct personal name for a variation. Never edit the library through shell or file tools.

## Report

Provide the saved name and a realistic /skills run example, or the exact next command when setup still needs the user.

## Verification

Confirm the save or version before calling it installed. If the user declines a draft, ask what to change. For an unwanted edit, point to Versions or /skills undo followed by the name.
