# Where Gizmo keeps things

<!-- help: administrators -->

Run `gizmo data-folder` to find the folder on this computer. A new installation stores its settings, schedules and conversations in `~/.orion` (on Windows, `%USERPROFILE%\.orion`). Open Settings, Data to check space usage. Uninstalling keeps these files unless you ask to remove them. See [Moving to another computer](installing.md#moving-to-another-computer) for export and import.

## Data folders on upgrade

If you used Orion, Gizmo keeps using `~/.orion`. A marked `~/.wingman` folder also stays in place. If you only have `~/.edith`, Gizmo renames it to `~/.orion` when no other copy is using it. A link at `~/.edith` lets older releases and saved paths find the same files. New installations get this link too. On Windows it’s a junction. On macOS and Linux it’s a symbolic link.

Gizmo leaves the folder alone when a file is busy, the folder is on a different drive or synced by OneDrive, or another program already has a folder with the new name. Keep the marker file (`.orion-data` or `.wingman-data`) so Gizmo recognizes its own folder. For a custom folder, Gizmo uses the first absolute path in `GIZMO_HOME`, `ORION_HOME` or `WINGMAN_HOME`. Gizmo never moves or uninstalls data in an override folder.

For support, close Gizmo and run `gizmo data-folder --revert` to move the folder back to `~/.edith` and leave a link at the previous location. It stays there until you run `gizmo data-folder --move`. When you explicitly choose to remove data, `gizmo uninstall --data` removes links before the data folder.

## What is in it

| Path | What it holds |
| --- | --- |
| `config` | Your configuration, `KEY=value` lines; see [Configuration](configuration.md). API keys typed into Gizmo are kept in the protected store, with a plain-text copy here for now (see [Saved API keys](configuration.md#saved-api-keys)). |
| `providers.json` | Saved model providers, with a plain-text copy of their keys for now. Owner-only; never sent to the window or put in debug packs. |
| `keys/` | Saved API keys in the protected store on Windows (DPAPI), and `index.json`, which lists them without the keys; see [Saved API keys](configuration.md#saved-api-keys). |
| `approvals.json` | [Approval rules](approvals.md#approval-rules) shared by all bots. |
| `bot-permissions.json` | Permissions for individual bots on this computer. Task permissions last only while the original task is live. Neither goes into the shared rules or a data export. |
| `desktop-preferences.json` | Desktop preferences including bot shapes, colors and animation. Open the updated app once before exporting to bring over choices saved by older versions. |
| `sessions/` | [Saved conversations and recovery checkpoints](context-and-recovery.md) in private plain text. Recent replies can include a bounded list of sources and actions. |
| `side-questions/` | Side questions you chose to keep, their replies and short excerpts of the original chat. These private plain-text files stay out of conversation exports, data exports and search. |
| `task-queues/` | Pending messages in plain text, references to their files and a record of which requests have started. Queues stay on this computer, and an export says so. |
| `brief-decisions.json` | Local hides, snoozes and earlier brief decisions with item fingerprints and expiration times. Not in a data export. |
| `shared-results.json` | [Results your bots share](bots-and-schedules.md#share-a-result-between-bots): who publishes, who may read, and the last five versions of each in plain text. No backup copy is kept, so a reader you removed cannot come back. Older versions of Gizmo ignore this file. Not in a data export. |
| `open-work/` | Each bot's private Open work checklist. Not in a data export. |
| `file-undo/` | [File change history](guide/undo-something.md#undo-a-file-change) and private, unencrypted restore copies, kept locally for up to seven days. Scheduled runs by specialists skip file undo. Copies stay out of exports and diagnostics. |
| `index/` | A cached session listing and search index. Each bot can recall its own conversations and scheduled work. |
| `memory/` | Gizmo’s memories, one Markdown file each. |
| `skills/` | Gizmo’s personal and learned skills. The `.history` folder keeps earlier versions and `.archive` holds retired skills. |
| `learning/` | Gizmo’s suggestions, undo records and skill usage counts, plus the daily review count for all bots. |
| `learning/teamwork.json` | [Earlier agreements](bots-and-schedules.md#earlier-agreements) and counts preserved for older versions. You can inspect or forget them in Settings, Data. |
| `learning/group-duties.json` | [Group duties and reviewed workflows](bots-and-schedules.md#assign-duties-to-a-group) for this lead, with membership and profile revisions, source reply identifiers and choices about repeat suggestions. |
| `tools/` | Custom JavaScript tools; see [Tools](tools.md#custom-tools). |
| `subagents/` | Personal subagents and `settings.json`; see [Skills and subagents](skills-and-subagents.md#subagents). |
| `schedule.json`, `schedule-runs/`, `scheduler.lock` | Scheduled tasks, bots, recurring task history, run reports, review decisions and the runner lock. Treat exports containing these as private. |
| `sign-in-notices.json` | Which expired or missing sign-ins you have already been told about, by account type, so each is reported once. Not in a data export. |
| `waiting-runs.json` | Scheduled runs that [wait for you to sign in](bots-and-schedules.md#wait-for-a-sign-in): the site, the times, how often the run clicked or typed on which site and what must stay the same for the run to go on. No page content, passwords or full addresses. Not in a data export. |
| `reviewed-runs.json` | Which task results you reviewed, and short records of older issues whose reports are gone. A data export includes it with the reports. |
| `run/` | On macOS and Linux, the sockets of the scheduler's leases: one is connectable only while the process holding it runs. On Windows they are named pipes and leave no files. |
| `bots/<id>.md`, `<id>.previous.md`, `<id>.history` | Standing instructions, the previous notebook and up to 30 versions. Gizmo uses `main` in place of a specialist id. |
| `bots/<id>.chat.json` | What was said in the bot's chat that its notebook has not taken in yet. Removed once it has. |
| `bots/<id>.reported` | The latest on-demand mission report delivered to the bot’s chat. |
| `schedule-runs/<id>/.seen` | The latest run seen in that task’s history. |
| `bots/<id>/skills/`, `bots/<id>/memory/`, `bots/<id>/learning/` | The bot’s own skills, memories and learning records. Deleting the bot removes these folders. Saved conversations keep their original owner. |
| `graph/token.bin`, `graph/account.json` | The Microsoft 365 sign-in, encrypted with DPAPI (Windows), and a summary without secrets; see [Microsoft 365](microsoft-365.md). |
| `artifacts/` | Documents Gizmo created as artifacts when no other place was given. Gizmo never removes them; delete what you no longer need. |
| `browser/` | Gizmo’s browser profile and separate bot profiles under `bots/`. Each keeps its own cookies, site data and cache. **Clear browsing data** in Browser clears the selected profile. The contents stay out of tool results and debug packs. Cookies are not encrypted; see [how website sign-ins are stored](tools.md#how-website-sign-ins-are-stored). |
| `browser-clear-on-quit.json` | Which browser profiles [clear their sign-ins when Gizmo quits](tools.md#how-website-sign-ins-are-stored). Not in a data export. |
| `bookmarks.json` | The pages saved for later in Gizmo's browser, by you or by Gizmo: addresses, titles and notes. "Clear browsing data" leaves it. |
| `labs.json` | Which [Labs](desktop.md#labs) you turned on or off. |
| `windows-sign-in-hosts.json` | The sites that may [use your Windows account](desktop.md#sign-in-prompts-and-windows-sign-in) in Gizmo's browser. Host names only. Exports leave it out. |
| `attachments/` | Copies of attached files, by day (removed after 90 days). |
| `apps/` | Connected app names, account labels, permissions, check times and secure storage references. On Windows this also holds encrypted sign-in data. Excluded from data transfers. |
| `downloads/` | Documents `web_fetch` and Microsoft 365 saved for `extract_document`. |
| `outputs/` | Full copies of results too large to show. |
| `tool-results/<chat>/` | Tool results too long to send whole (over 12,000 characters), one folder per chat, which Gizmo reads back in parts. Deleted with the chat; a chat's folder keeps at most 32 MB and the whole at most 256 MB, oldest first. Never put in debug packs or sent out of the computer. |
| `usage.json` | Daily token and cost totals. |
| `logs/`, `debug/` | The metadata-only event log and saved debug packs; see [Troubleshooting](troubleshooting.md). |
| `crashes/` | Crash dumps of the desktop app's processes, newest 10 kept. Never uploaded; they hold process memory, so share one only on purpose. See [Troubleshooting](troubleshooting.md). |
| `background` | Chat and recovery ids of chats finishing without a window. |
| `connections.json` | Legacy only: the retired Microsoft connector's tokens, if present. Never opened by Gizmo and refused to the model's file tools. |
| `notes.md` | Notes from earlier versions. Gizmo keeps the file and no longer sends it with requests. |

Outside `~/.orion`:

- `%ProgramFiles%/Wingman` holds the shared Windows installation. The existing path keeps the approved runtime and deployment policy working. The installer places Gizmo in `app` and the runtime in `electron`.
- `%LOCALAPPDATA%/Programs/Orion` and `%LOCALAPPDATA%/edith-electron`: the program and the runtime where they were installed for you only: an install with `GIZMO_PER_USER=1`, a copy installed before the move to Program Files, or (the runtime) a checkout set up with `-PerUser` or started without setup.
- The install folder: the program itself, with each release under `versions/` (see [Installing and updating](installing.md#install-layout)).
