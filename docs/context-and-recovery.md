# Context and recovery

## The request budget

Each request has a budget that covers the runtime instructions, guidance, skills, tool definitions and the conversation. It follows the model's context window, or `MAX_CONTEXT_CHARS` and `CONTEXT_TOKENS` when you set them (see [Configuration](configuration.md#requests-and-context)). `/context` shows the window and where it comes from, how much of the budget the conversation uses (instructions and tools, conversation, tool results), and how often older turns were compacted; the desktop shows the same in **Run details**.

Completed older turns may be compacted at whole user-turn boundaries, keeping paired native calls and results, earlier summaries, your requirements and the assistant's task state. `COMPACTION` chooses a model-written summary or only a factual record, which Gizmo makes on this computer without a request. The current task is never silently dropped. If the fixed context, the active turn or the kept summary cannot fit, Gizmo says so; raise the budget or use `/new` with a short task. Image attachments count as a fixed allowance.

Large tool results are shortened as valid JSON, keeping the revision, path, status and paging fields. An explicit omission warning can mean a change already happened: inspect the state rather than retrying blindly. `OLD_RESULT_CHARS` shortens results from earlier tasks; the saved history keeps them whole.

Three identical failing tool operations, or three identical operations with the same result, stop the request with guidance. Each request also has a time budget (`REQUEST_DEADLINE_MS`, 30 minutes); time waiting for you does not count, and when it is used up Gizmo finishes its step and writes what was done and what remains.

## Automatic recovery

Automatic recovery keeps one atomic checkpoint per running conversation, updated at each finished turn and tool step. Before tools run, a separate snapshot marks every unresolved operation as unconfirmed, with paired native results; each finished result replaces its placeholder. After a crash a tool's effects may be uncertain: not undone, and not proven unexecuted. `/new` and quitting release the checkpoint; they do not erase saved history. `/stop` keeps completed work.

When the desktop reopens a chat, you can read the messages right away. If you chose a working folder for that chat, Gizmo keeps using it while it’s available. If the chat needs the default folder and the original workspace was different or unknown, Gizmo asks before sending your next message. Choose **Continue here** to use the folder shown, or **Cancel** and pick **+ → Work in a folder…**. If the chat was saved while Gizmo worked in a system folder such as `C:\Windows\System32`, this question names that folder and, when Gizmo now works in your home folder, the button is **Use home folder**. Opening such a chat from **History**, or as a read-only preview, names the folder too and offers **Use home folder**. **Continue here** is there as well when Gizmo’s default is another folder. A system folder you chose for a chat yourself is kept.

`/sessions` lists recovery records with the saved conversations. To reopen one yourself, use `/resume <id>`. Add `--here` to accept the current workspace if the saved one was different or unknown. Gizmo keeps the current endpoint, key and model and restores the saved tool mode for that conversation only. When the desktop reopens a chat with its own provider, it keeps that provider’s current tool mode.

Reopening a chat never runs the task or repeats saved operations. If an operation was interrupted, Gizmo warns you and the model to check what happened before trying again.

A resume keeps the logical conversation id but gets a new checkpoint file, so simultaneous resumes cannot overwrite each other. A checkpoint owned by another running (or unknown) Gizmo cannot be resumed or deleted. Ownership checks are conservative: PID reuse, permission failures or unknown owners keep old records.

If the active checkpoint changes elsewhere or disappears, Gizmo saves the open conversation in a new checkpoint and continues in the same chat. It leaves the other file alone and never restores a deleted file at its old path. If Gizmo can’t save progress, it reports the failure and blocks changes until it can save again. You can still chat and read data.

## How long conversations are kept

Gizmo keeps up to 1,000 conversations and 1 GB of session files. Check your current totals in **Settings → Data → Storage**. At either limit Gizmo removes the oldest eligible conversations first, one whole conversation at a time.

The latest conversation with each specialist is protected, as are messages needed to reopen a desktop chat and records held by a running or unknown process. To protect another conversation, choose **Keep in History** from the chat’s **⋯** menu where available, or use `/save` in the terminal. Earlier manual saves stay protected too. Find the conversations you keep under **History → Kept**.

**Stop keeping in History** lets automatic cleanup remove the conversation when History reaches either limit. Unpinning a bot only changes its place in the sidebar.

To find earlier work, open the bot you worked with and ask it to recall the topic. Including a date, file name or phrase can help narrow the search.

A scheduled or bot run is kept as its own scheduled session (pruned per job, not counted as a conversation) and leaves no recovery record. A record Gizmo wrote by itself (a closed checkpoint, or an automatic save from a previous release) is removed once a newer record of the same conversation holds all of it; a save you made stays. Temporary files from writers that are gone are cleaned up too. Startup and release recheck ownership before removing anything.

Gizmo keeps a local index in `~/.orion/index/session-list.json` so listing saved conversations only requires reading files that changed. The index contains titles and task status. Removing a session removes its entry. Each session file is limited to 8,000,000 bytes and 5,000 messages. Gizmo refuses invalid, oversized or unpaired sessions and keeps unreadable files out of the list.

## Privacy of saved sessions

Sessions hold prompts, results and provider reasoning, and may contain sensitive data. They are plain text under `~/.orion/sessions`, with private file and folder modes (0600/0700 on POSIX); check Windows ACLs on your own machine. No provider credentials are saved on purpose, but text may itself contain secrets. A resumed conversation is sent only when you submit another message, to the endpoint and model configured now: consider compatibility and privacy before resuming on another provider. Delete old records with `/sessions delete <id>`; deletion is not secure erasure.

Files are written with fsynced temporary data and an atomic rename; on POSIX the directory entries are fsynced too. Behavior on sudden power loss and on Windows file systems depends on the platform.
