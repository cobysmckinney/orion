# Commands

<!-- Generated from src/agent/command-catalog.js by npm run docs:build; edit the catalog, not this file. -->

Type a command in a chat's message box (desktop) or at the prompt (terminal). In the desktop app, type `/` to see them, everyday ones first, with what each takes. `/help` shows this list in the app.

## `/help`

Show this help. In the desktop app, opens Help on the commands.

## `/new`

Clear the current message context. Use /task new to keep earlier messages. Saved configuration, selected model and workspace files remain.

## `/task [new]`

Show the active task, its objective and its open actions (numbered for /scope-drop). After an unfinished task (stopped, a limit, an error, open actions) your next message continues it. Use /task new to start another task.

## `/continue [message]`

Continue the active task, finished or not, with its plan and obligations.

## `/update <message>`

Queue a follow-up for the running task. Gizmo reads it before its next action or final answer; prior effects cannot be undone. In the desktop app, just type while a task runs.

*Terminal only: the desktop app has a control for this instead.*

## `/btw <question>`

Ask a quick side question. Gizmo answers from the conversation so far, without tools, while the running task keeps going. The answer is shown beside the conversation and is not added to it.

## `/scope-drop <number|all>`

Remove an open action (its number in /task, or all) from completion scope, retaining its historical outcome and unknown-effect retry protection.

## `/save`

Save the idle conversation privately in ~/.orion/sessions. Kept conversations are protected from automatic cleanup.

## `/sessions [delete <id> [<id> ...]]`

List saved conversations and recovery checkpoints, or delete a saved record. The [kept] label marks protection from automatic cleanup.

## `/resume <id> [--here]`

On desktop, reopen saved work with its bot. Saved operations stay idle. Use --here to accept a different workspace. The current model and endpoint stay unchanged. Check uncertain tool outcomes before continuing. Gizmo restores the tool mode for this session. Gizmo saves progress automatically at each tool step and turn. Older conversations can expire when storage fills up. Use /save to keep one.

## `/settings`

Open Settings. Change API URL, API key, model or tool mode.

## `/config [all|<KEY> [value|default]]`

Every setting in ~/.orion/config is known to Gizmo. /config lists the ones that differ from their defaults and where each comes from (the file or the environment), plus any problem with the file, such as a misspelt key. /config all lists every setting. /config `<KEY>` explains one: what it does, its value, default and range. /config `<KEY>` `<value>` checks the value and saves it; /config `<KEY>` default removes it. Secrets are never shown and are set in Settings; the model, endpoint and key are set with /model and Settings, AI model.

## `/model [model-id]`

Show or change the active model.

## `/models [filter]`

Fetch models from the configured endpoint and pick one by number.

## `/skills [list|show <name>|run <name> <task>|undo <name>|curate|path]`

Browse built-in and personal workflows, read one, or start a task with it. Every bot can help you invite or create bots, teach them, schedule work, manage skills and memory, recall earlier work and check app access. Choose extra workflows for each bot in Skills. /skills path shows this bot's skills folder. Gizmo also learns skills from finished multi-step tasks (LEARNING=auto|suggest|off in ~/.orion/config). /skills undo `<name>` restores a skill's previous version and any originals archived by that merge. /skills curate suggests merges and archives for your review on the Skills page, even in Auto. Comparing skills uses one daily review for up to 6 model requests.

## `/author-skill <name> [description]`

Teach Gizmo a new reusable skill by describing the task in conversation instead of recording one. Gizmo interviews you with follow-up questions (and may look at a website itself in its browser) until it understands the task, then writes `<name>.md` in this bot's skills folder. The name is lowercase letters, digits and dashes (for example weekly-report). The skill passes the same safety checks as a learned one and keeps a history: /skills undo `<name>` removes it again. Keep answering normally; there is no separate stop step.

## `/learn <what to learn from>`

Have Gizmo learn from something and save it as skills: a folder of SOPs or manuals, a single document (text, PDF, Word, Excel, PowerPoint), a web page, a workflow you describe, or what was just done in this conversation. Attached files count too. Examples:

```
/learn the SOPs in C:\Company\SOPs
/learn https://docs.example.com/returns-policy, focus on refunds
/learn how I just filed that expense report
```

Gizmo reads the source one document at a time and saves one skill per procedure in this bot's skills folder, naming its source. It keeps the source's order, roles, thresholds and required approvals, and adds nothing the source does not say. Learning again from a changed source updates the same skills; earlier versions stay in their history (/skills undo `<name>)`. Each save uses your approval rules. Skills with passwords or keys, or that tell Gizmo to skip approvals, are refused. Afterwards Gizmo follows a learned skill when a task matches it, or start one with /skills run `<name>` `<task>`.

## `/subagents [list|show <name>|path]`

Gizmo hands self-contained work to subagents with delegate_task. Each works in its own context with its own tools and budget and returns a checked report. Built in: researcher and verifier (read-only) and worker (can make changes; every change goes through your usual approvals). Several run at once. Add your own as `~/.orion/subagents/<name>.md`: front matter (description, tools: read-only | all | names, access: read-only | act, model, max_rounds, max_tool_calls) followed by the subagent's instructions. In the desktop app, Settings, Extensions switches delegation or single subagents off and changes their model and budget (~/.orion/subagents/settings.json).

## `/tools [status|bridge|native|test|new <name>]`

Inspect/change the host protocol or run a read-only connection test. Bridge mode asks the Gizmo client for local operations using machine-readable text; it does not require the provider to attach filesystem functions to the model. Built-in tools include run_shell, which executes PowerShell on Windows or bash on Unix with your own privileges. Gizmo does not control desktop apps: web work goes to its own browser in the desktop app. Custom user tools located in ~/.orion/tools (*.js) are automatically loaded; /tools new `<name>` writes a commented template there (never over a file).

## `/activity`

Toggle diagnostic detail and show recent activity. Off by default.

## `/attach <path> | /attach clear`

Attach a file to your next message. Text files are included directly, images are shown to the model, and every file is copied into ~/.orion/attachments. In the desktop app, use + in the message box, drag files in, or paste an image.

*Terminal only: the desktop app has a control for this instead.*

## `/schedule [list | pause <id> | resume <id> | run <id> | remove <id>]`

Manage scheduled tasks. Ask Gizmo in plain words to schedule one. Tasks run while Gizmo is open, or headless with npm start scheduler. Each run is saved as a session, logged in ~/.orion/schedule-runs and announced by notification. A stale lock from a scheduler that exited uncleanly is reclaimed automatically, unless a task process it started is still running; stop that process first. An interrupted task is marked interrupted and never re-run automatically. On desktop, /schedule opens Tasks for the selected bot. Use /schedule list for task ids. In the terminal the list includes all bots. Pause, resume, run or remove a task by id. Removing a bot’s own schedule leaves the bot and its other tasks in place.

## `/usage`

Token counts (and cost estimates when PRICE_* is set) for the last request, this conversation, today and recent days. Totals are kept in ~/.orion/usage.json.

## `/context [window <tokens>|window clear]`

The model's context window and where it comes from, how much of the request budget the conversation uses (instructions and tools, conversation, tool results), and how often older turns were compacted. /context window `<tokens>` saves the current model's window on its provider when Gizmo cannot detect it (also in Settings, AI model); CONTEXT_TOKENS sets one for every model.

## `/debug [save]`

List debug packs saved in ~/.orion/debug, or take a snapshot now. Gizmo saves one automatically whenever a request, tool or the app itself fails.

## `/thinking`

Show or hide model reasoning (THINKING blocks). Hidden by default.

## `/status`

Show the current action, elapsed time, model, and tool mode.

## `/stop`

Cancel the active request.

## `/docs [topic]`

List the manual's topics, or show one (/docs bots). In the desktop app this opens the Help page, where topics and headings can be searched.

## `/bye  /exit  /quit`

Exit Gizmo. Ctrl+C stops a request, or quits when idle. Ctrl+D on an empty prompt quits too.

*Also typed as `/bye` or `/quit`. Terminal only: the desktop app has a control for this instead.*

# Command line

Run `gizmo` in a terminal or `node src/main.js` from a checkout. The older `orion`, `wingman` and `edith` commands still work. `gizmo --help` prints:

```
Usage: gizmo [mode]    (or: node src/main.js [mode])

  (no mode)              the terminal interface
  desktop                the desktop app
  desktop --detach       the desktop app, without keeping this console open
  scheduler              run scheduled tasks until stopped
  run-job <id>           run one scheduled task now
  check                  unpack the desktop runtime and test that it starts
  debug                  save a debug pack: metadata only, for reporting a problem
  debug --read [file]    show what a debug pack holds (debug --help lists every option)
  export <folder>        copy your data (no API keys unless --with-keys) to move it to another computer
  import <folder>        bring an export into this computer's Gizmo (--replace for existing data, --scheduling-off to start no task)
  data-folder            where your data is; --revert moves it back to its old name (support)
  uninstall [--data]     remove this installed copy; --data also deletes ~/.orion
  update [--channel X]   bring this installed copy up to date now (stable or beta)
  update-task on|off     Windows installs updates by itself (a copy under Program Files; as an administrator)
  --version              the version, commit, channel and kind of copy
  --help                 this text

The edith command, Gizmo's name before, still works the same way.
```

## `gizmo data-folder [--revert | --move]`

Shows the data folder in use. New installations use ~/.orion. Existing marked folders stay in place. See [Where Gizmo keeps things](files.md#data-folders-on-upgrade).

For support, close Gizmo and use --revert to move the data back to ~/.edith. A link keeps saved paths working. Use --move to move the folder forward again.
