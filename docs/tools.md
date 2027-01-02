# Tools

Gizmo runs tools on this computer with your account’s privileges. The shell and custom tools can access files and programs available to your account. Review custom code before installing it. See [Approvals](approvals.md) for when Gizmo asks before acting.

Gizmo loads the browser, bots, connected apps, Microsoft Graph and Windows admin tool groups when a task needs them. A bot can start with the groups you choose for it: see [Starting tools](bots-and-schedules.md#starting-tools).

A message that clearly asks for your mail, calendar, trackers or a connected app by name loads that group with the first request, which saves a step. “Check my inbox”, “What meetings do I have tomorrow?” and “Search Slack for the outage thread” do this. The account must be connected and open to the current bot, and scheduled tasks need scheduled access. A scheduled task also starts with the groups that most of its last three successful runs used, until you change its instructions. Loading a group doesn’t give Gizmo permission to do anything. Your approval rules still decide each step.

## Gizmo feedback

### submit_gizmo_issue(kind, action, subject, ...)

The `feedback` group prepares a public issue for Gizmo’s own tracker on request. Choose `bug` with an `observed` symptom or `feature` with an optional `benefit`. Both can include a surface, an option, up to six preceding steps in order and an expected result. Bugs can also include `details` that set the case apart, the `conditions` it happens in, frequency, when the problem began, impact, what was `tried` without success and a tested workaround. Feature requests can also say how it’s done `today`, what the feature `needs` to do and `how_often` it would be used. Every field uses predefined choices. There are no fields for prose, links, attachments, recipients or credentials.

Gizmo adds technical facts to a bug: the operating system family, processor type and shell, the kind of model connection and how the model calls tools, requests that ended with an error, built-in tools that recently failed or asked repeatedly in this chat with the kind of failure, whether earlier messages were condensed, and recent errors in Gizmo itself. They come from the same fixed wording, with ranges instead of counts. Custom tools, connected app tools and unknown model services aren’t named. Set `technical_facts` to `Leave out` to file without them.

Gizmo shows the issue for [one-time approval](approvals.md) and sends the choices, technical facts, product release and preview checksum to `https://feedback.ascii.computer/v1/issues`. The service checks the wording and posts through its GitHub App. Success returns the issue number and link with `issue_created` or `issue_already_filed`. When the shared limit is reached, Gizmo reports the wait in `retry_after_seconds` if the service supplies it. A retry needs a new request and approval. On an uncertain outcome, check the tracker before requesting another submission.

## Files

### read_file(path, start_line, max_lines)

Reads and pages local text. Returns the SHA-256 revision of the complete raw file and its line endings (LF, CRLF, CR, mixed, none), even on paged reads. Content keeps its original line terminators. While lines remain, `next_start` is the `start_line` of the next page. UTF-16 and windows-1252 files are read as text. A PDF or Office file gets a pointer to `extract_document`.

You can stop a read while Gizmo prepares the first page. Later pages can reuse the line index while the file’s identity, size and timestamps stay the same. If the revision changes between pages, start again to read a consistent copy.

### list_files(path, sort, start, max_items)

Lists a folder: each entry's name, type (file, dir, link, other), `size_bytes` for files and modified time. `sort` is name (default), modified (newest first) or size (largest first). At most `max_items` entries are returned (200 by default, 500 at most); while more remain, `next_start` is the start of the next page.

When sorting by size or modification time, later pages can reuse the same listing for up to 30 seconds. Keep the same sort and pass `next_start` as `start` to continue. Request the first page again to see fresh sizes and dates.

Results of the file tools name their file as `path`, always absolute. Every paged result (`read_file`, `list_files`, `extract_document`, `read_document_excerpt`, `web_fetch`) carries `next_start` while more remains: pass it back as that tool's `start`.

### edit_file(path, old_str, new_str, expected_revision, overwrite)

Exact-match edit; an ambiguous or absent match changes nothing. An empty `old_str` creates a new file. Replacing an existing whole file needs `overwrite=true` and the matching `expected_revision` from `read_file`. Exact edits accept `expected_revision` too; without it Gizmo warns that unrelated stale changes cannot be detected.

Files with uniform LF or CRLF endings keep their style; mixed-ending files need exact old text and keep the replacement verbatim. A UTF-8 byte order mark is kept; edits to windows-1252 files are refused rather than corrupting them. Writes go to a sibling temporary file that is then installed atomically; conflicts fail without truncating. Existing symlinks edit their target; dangling symlinks and files with several hard links are refused. POSIX mode and ownership are kept; Windows ACLs, extended attributes and security descriptors are not guaranteed to be. Revision checks reduce races, but are not an atomic compare-and-swap.

### search_files, find_files, file_info

Search text, find paths, or inspect metadata. Name matching supports exact names, wildcards and braces (`*.{js,ts}`). A missing or relative path means the chat's folder. Searches do not enter build, dependency and tool folders (.git, node_modules, dist, build, bin, obj, target, venv, coverage and similar); `search_files` also leaves out binary files and files over 4 MB. The result lists what was left out under `skipped` and is then not `complete`; `include_skipped: true` enters those folders. A file named as the path is searched up to 32 MB, and a file that cannot be searched is an error, not "no matches". Gizmo's private configuration and session files are blocked from these tools.

### make_directory, move_path, copy_path, delete_path

In the desktop app `delete_path` moves the item to the Recycle Bin (Windows) or Trash (macOS, Linux), and its result says so with `moved_to`. A single file or an empty folder on a drive without one is deleted for good, marked `permanent`; a folder with contents there is left alone. The terminal and scheduled runs have no Recycle Bin, so their deletes are `permanent`. A link is removed itself, never what it points to. Shell commands do not use the Recycle Bin.

`move_path` and `copy_path` never overwrite an existing destination. `copy_path` copies a file or a whole folder; it refuses Gizmo's private files as a source, also inside a folder, and removes a folder copy that fails or is stopped. Gizmo's own files and dangerous deletes or moves of a folder above them are refused. On Windows these tools and `edit_file` refuse a name with ":" after the drive (an NTFS alternate data stream such as `notes.txt:hidden`): it would change a file the name does not appear to mention.

## Shell

### run_shell(command, cwd, timeout_ms, fresh)

Runs PowerShell on Windows and bash on Linux and macOS, with your privileges, without a terminal and without profile scripts. The chat's folder is the starting directory. On Windows that is PowerShell 7 (`pwsh.exe` from `Program Files\PowerShell\7`) when it is installed, otherwise Windows PowerShell 5.1 (`powershell.exe` from System32); Gizmo never starts a `pwsh` found on PATH or in your own folders. Where policy blocks Windows PowerShell 5.1, install PowerShell 7 (see [Installing and updating](installing.md#powershell-7)).

On Windows, the calls of one chat share one persistent PowerShell session. Variables, functions, imported modules, PSSessions and the location set by Set-Location or `cwd` carry over to later calls. A command therefore runs wherever an earlier one left the session: a relative path means relative to the session's current location, not the workspace. `fresh: true` runs one command in a separate one-off process instead. `/new` starts a new conversation with a clean session, and a command that could not be stopped restarts it; the result says so.

On Linux and macOS every call is a new bash process, so directory changes and variables do not persist between calls. Chain related statements with `;` or pass `cwd`.

Results include stdout, stderr and the process exit code, which is the shell's result: PowerShell keeps the last native program's exit code and escalates cmdlet errors. Native stderr alone does not mean failure. Output is cut at 60,000 characters per stream, keeping the head and the tail. `timeout_ms` defaults to 60000 and is capped at 300000. Before running a PowerShell command Gizmo parses it, in the same PowerShell, and refuses one that would not parse.

A timeout or Stop requests cancellation. In a persistent session, `stop_acknowledged` says whether the shell reported receiving the request. A command can still finish and return its exit code. `pipeline_stopped` records a reported pipeline stop separately from `child_cleanup`. Even when taskkill reports success, descendants may still be running. Check the effects of the command before retrying.

### shell_session(action)

Windows only. `status` reports whether the chat's persistent PowerShell session is running, its location, PowerShell version, loaded modules, open PSSessions and age. `reset` ends it; the next `run_shell` call starts a clean session in the workspace.

## Clipboard

Gizmo does not control desktop apps: it does not click, type or take screenshots in other programs. Websites go to its own [browser](#browser).

### read_clipboard, write_clipboard(text)

Read or replace text on the clipboard, in the desktop app only (Electron's clipboard). A read returns at most 25,000 characters and says how long the text was; `write_clipboard` is limited to 4,000 characters; use `edit_file` for larger content. The terminal and scheduled runs do not have these tools.

## Browser

### browser(operation, ...)

Gizmo's own browser, built into the desktop app (tool group "browser"; not in the terminal). See [Desktop app](desktop.md#gizmos-browser) for the panel.

`open` returns a tab id; `snapshot` returns the page as an outline in which every control has a ref such as `[e12]`; `click`, `type`, `press`, `select` and `upload` act on a ref. Refs belong to one page: after a navigation a new snapshot is needed, and a stale ref is refused. Ref numbers are not reused within a tab, so a ref kept from an earlier page never names a control of a later one. A control inside another control (an item of a tree, the field of a combobox, a link in a clickable row) has its own ref. A click on a control that something covers (a cookie banner, a dialog) is refused with what covers it.

An action returns once the page has stopped changing: no change to its elements and no request the page made for data (fetch or XMLHttpRequest) still running for 0.3 s, waiting at most 2 s; a page still busy after that is left to `wait_for`. Embedded frames are part of the page: a frame of another site (a card form, a sign-in, a map) shows in the snapshot between `frame "..."` and `end of frame` with refs of its own, which every operation takes like any other, so typing a card number into a payment provider's frame needs no screenshot. A frame Gizmo cannot read is a line that says to use `screenshot` and click by `x`, `y`; frames under 4 pixels (trackers) are left out. `select` picks from a native dropdown, and also from a site's own: a list of options (`listbox`), a field that lists matches as you type (a combobox: the text is typed, then the option clicked), or a button that opens a list.

An option is matched by its text, then ignoring case, then as the only one that starts with what was given; a pick that matches nothing closes the list again and says which options there are. `read` returns the page text in pages; `screenshot` sends the page as an image for one model request, and `click` by `x`, `y` takes a point from it. `hover` moves the pointer onto a ref or a point without pressing anything, for menus and tips that open on hover. `wait_for` waits for text, for text to go (`text_gone`, such as "Loading"), part of the address, or the page to settle (at most 15 s; a timeout means "not seen", not absent). `navigate`, `back`, `forward`, `reload`, `close_tab`, `tabs` and `downloads` manage the tabs; `dialog` answers a page's alert, confirm or prompt.

`bookmark` saves a page for later: the page of a `tab`, or a `url`, with an optional `title` (default: the page's title) and a one-line `note` on why it was saved. `bookmarks` lists the saved pages (id, title, address, note, who saved it), newest first, optionally only those with the words of `query`; `remove_bookmark` removes one by its `bookmark_id`. It is the same list the star and Bookmarks in the Browser panel show, at most 500 pages, and it holds addresses without any user name or password. Saving a bookmark never asks, like saving a memory; removing one follows your approval rules. To open a saved page Gizmo uses `open` or `navigate` with its address.

`show` brings a tab to your Browser panel, which Gizmo uses to hand you a sign-in, a CAPTCHA or a verification code: `reason` (at most 200 characters) is shown in a banner over the tab, and `wait: true` holds the call until you press "Done, continue" or "I can't do this" (`handed_back` true or false, with where the page is now and `navigated`), or for 10 minutes (`timed_out`). Meanwhile Gizmo does nothing in that tab. An unattended run cannot hand a tab to anyone: `show` is refused there with `not_executed`, and the run reports which site needs you instead.

Every result says where the page is now; when an action closes its own tab (a sign-in window closes itself when it is done) the result says so, with the tabs still open. Looking (`snapshot`, `read`, `screenshot`, `scroll`, `hover`, `wait_for`, `tabs`, `downloads`, `bookmarks`, `show`) never asks; in ask mode each change asks, described by the control and page it acts on rather than a bare ref. Input is delivered to the page itself, so it does not take your keyboard or mouse and works while the panel is closed.

Each session has its own tabs, downloads and popups. `tabs`, `status`, `downloads` and tab operations stay within that session. A subagent works in its parent’s tabs. Another session’s tab id is refused. Tabs opened by the user are exempt from the eight-tab limit. At the limit the tool returns `not_executed` and lists the tabs it can close or reuse. The panel stays with the bot in view. Idle tabs can unload to save memory and reload on use.

A bot and its scheduled tasks use the same browser profile. New bots get separate profiles by default. Sign-ins and browsing history belong to the selected profile. Signing out affects all bots sharing that profile. Bookmarks are shared across profiles.

A scheduled or bot run started by the open desktop app uses the desktop's browser over the run's own channel: it sees and acts only on the tabs it opened, which close when the run ends, and they open without raising the panel. A run started without the desktop app gets `not_executed` saying so.

What the browser keeps private: Gizmo never reads the browser's cookies or stored site data and never returns what a password field holds; the model sees a page's content when Gizmo reads that page. Sign-in cookies are kept on your disk without encryption; see [how website sign-ins are stored](#how-website-sign-ins-are-stored). Camera, microphone, location and notification requests are refused. Dialogs raised inside another site's embedded frame are declined, as are dialogs on sites that forbid blocking requests. A page cannot open a window of the operating system.

Printing from a page prints nothing, and a file field shows a file window only for your own click on it in the Browser panel; when Gizmo's action made the page ask, no window opens, the result says so, and Gizmo attaches files with `upload`. A client certificate is chosen only by you, in the panel. A site or proxy that asks for a name and password through the browser (HTTP Basic, Digest or NTLM) waits for you there too: Gizmo is told only that the site asks you to sign in (`sign_in_request` in the result), and an unattended run ends with a report naming the site or proxy. Which sites use your Windows account is [your list](desktop.md#sign-in-prompts-and-windows-sign-in) or your administrator's; no tool reads or changes it. A tab belongs to whoever opened it, also when a page opened it: one that Gizmo's click opened is Gizmo's to close, one that your click opened is left to you. A new tab the page asked for and did not get (Gizmo has its 8 tabs open in the chat, or 24 pages are loaded in all) is reported with the action's result. The newest 12 screenshots are kept, in a temporary folder of that Gizmo process that is removed when Gizmo closes.

### How website sign-ins are stored

Chromium keeps the browser's cookies, site data and cache in `~/.orion/browser`, with a folder for each bot that has its own profile under `bots/`. Gizmo does not encrypt them. The folder is meant for your account, administrators and the system only.

- **What this protects against.** With those folder permissions (see below), other accounts on the computer cannot read your sign-ins. One bot's profile does not hold another's.
- **What it does not.** A program running as you can copy the cookies and use your signed-in sessions. So can an administrator, or anyone who can read the disk while it is not encrypted (BitLocker, FileVault or LUKS protect a lost computer).

**One profile per bot, not per site.** Every site a bot signs in to shares that bot's profile. For a sensitive site, use a separate bot with a separate browser profile, and sign in there only.

**Clear website sign-ins when Gizmo quits** is off at first. Choose the bot's name at the top of Browser to turn it on for that profile. In the shared profile it affects Gizmo and every bot that uses it.

- **Cleared:** cookies, site storage, service workers and the cache. Names and passwords typed for an HTTP sign-in and certificate choices are only in memory, so they end with Gizmo whether the setting is on or not.
- **Kept:** bookmarks, downloads and Gizmo's list of visited pages. **Clear browsing data** clears that list too.
- **When:** as Gizmo quits, also after bots finish in the background or when it restarts for an update. Closing the window to the tray does not quit Gizmo. If Gizmo was ended too soon (a crash, or Windows signing out or shutting down), the sign-ins are cleared after the next start, before that browser opens. Until then they are still on the disk. If they cannot be cleared, that browser stays closed and says so. If Gizmo can no longer read which profiles have the setting on, it turns the setting on for every profile there is and says so, until you turn it off there.
- **Scheduled tasks** that need a sign-in stop there until you sign in again. A run that [waits for a sign-in](bots-and-schedules.md#wait-for-a-sign-in) keeps waiting, but its sign-in is cleared too: if you quit before the run goes on, sign in again before you choose **Continue**.

It shortens the time a copied disk or cookie is useful. It does not sign you out at the site itself: a session that was already copied works until the site ends it.

**Who can open the folder.** Gizmo limits a new browser folder to you, administrators and the system. **Settings, Data** says when other accounts can open the folder.

On macOS and Linux, Gizmo also corrects an existing folder of yours to mode 700 the next time its browser opens. It goes by the mode only: access lists set with `chmod +a` or `setfacl` are not checked. To close the folder at once, run `chmod 700 ~/.orion/browser`, with the data folder that **Settings, Data** names if yours is another.

On Windows, Gizmo does not change an existing folder. To close it, quit Gizmo and run these commands in PowerShell. They replace the folder's permissions. If **Settings, Data** names another data folder, such as `~/.wingman`, put that in the first line:

```powershell
$folder = (Resolve-Path "~/.orion/browser" -ErrorAction Stop).Path
icacls $folder /reset
icacls $folder /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F"
```

## Documents and batches

### extract_document(path, query, max_items), read_document_excerpt(handle, start, offset, max_items)

Read-only, bounded reading of text, CSV and TSV, the PDF text layer and strict subsets of DOCX, XLSX and PPTX, with the source hash and line, page, section, cell or slide locations. Handles belong to this Gizmo process. Each excerpt rechecks the whole file against its hash.

To find a phrase in one call, give `query` (up to 200 characters). Matching ignores case and differences in spacing. The result includes snippets, locations and the total number of matches. Pass a match’s `start` and the document handle to `read_document_excerpt` for the surrounding text. `max_items` caps the matches shown (default 20).

Without a query, each page holds up to about 40,000 characters of items before the model’s result limit is applied. `max_items` can cap the number of items. Follow `next_start` when more follows. An item too large to send in one piece comes as slices of its JSON text (`item_json`). Pass `next_offset` as `offset` along with `next_start` as `start` to continue inside it. A spreadsheet comes one row per item, `{sheet, row, cells}` with cells by column letter and formulas as `{formula, cached_value}`. The method and warnings are on the first page only.

Excel extraction includes hidden values. For a visible total, skip rows marked `hidden` or `sheet_hidden` and any cells whose column letters appear in the row’s `hidden_columns`. Search results keep the row and sheet flags and mark hits in hidden columns with `column_hidden`.

PDF pages without extractable text may be blank or scanned. Gizmo reports their page numbers. `extract_document` never runs OCR; [`read_scanned_pages`](#read_scanned_pagespath-pages) does. Graphics and unsupported Office structures can leave a document partially read or prevent extraction. The PDF worker limits its V8 heap and time. Total process memory is outside that limit. PDF reads check for cancellation between chunks. Other file reads and ZIP inflation cannot be interrupted.

### read_scanned_pages(path, pages)

Belongs to [Read scanned pages](desktop.md#read-scanned-pages), a Lab that ships switched off. It reads printed English in the pages of a PDF that have no text layer, or in a PNG or JPEG file, with an OCR engine that runs inside Gizmo without a network. It works the same in the desktop app, the terminal and scheduled runs.

Each page read has `source: "OCR"`, its text in `ocr_text`, `confidence_percent` from the engine and the words it was unsure of. Tabs separate the columns of a table. Pages under 92%, or with 4% of their letters in unsure words, are marked `low_confidence`. The result also lists blank pages, pages that could not be read and why, and pages with a text layer, which are left to `extract_document`.

OCR can miss pale print, stamps, handwriting and text on colored backgrounds without noticing, and can be wrong at high confidence. Never take something for absent because it is not in the text. Every result says so to the model.

`all_pages_read` says only that every page asked for was processed. It does not mean that all text was found. `pages_with_signs_of_missed_text` lists the pages where Gizmo saw such signs; a page that is not listed can still lack text. A page's `notes` say what was left out:

- marks that look like text and were not read, a pen's mark or a stamp over words, or a page longer than fits
- a picture that is damaged, cut off, has light marks on a clear background, or has print too small for the size it was drawn in
- shapes that can be letters or a signature. Rules, boxes and table lines do not count
- a stamp, a comment, a signature or a filled form field

A note also says when text stands side by side and whether it was read across or down, because Gizmo cannot tell columns from a table.

A page with a text layer and a picture over a quarter of it or more, such as a scan with a stamped page number, is listed in `pages_with_unread_pictures`. Name it in `pages` to read the picture. With the Lab on, `extract_document` adds a warning for pages with under 200 characters of text, which may be such scans.

| Limit | Value |
| --- | --- |
| File size | 100 MB |
| Pages read in one call | 10; the result names the rest, for another call with `pages`, such as `"11-20"` |
| Size of one picture | 40 million pixels (a letter page at 600 dpi is 34 million) |
| Memory | 900 MB, then the page is given up. A noisy photo can reach the engine's own limit sooner |
| Time | 60 seconds for a page, 3 minutes for a call |

Only pictures on a page are read. Text hidden or cropped by the PDF can still be read. Pages tilted up to 45 degrees are straightened. One document is read at a time.

Known to go unnoticed at times: a wrong or missing digit in clear print, most often in typewriter fonts, very pale print on grainy paper, a stamp crossed by a table's lines, a stray letter from a photo, and a fax picture that is cut off and stored with black and white exchanged. Text photographed on a wooden desk or at an angle is often misread; the page is then marked.

### batch_begin, batch_interpret, batch_read, batch_report

Exact accounting of CSV rows by ID (up to 100 rows, 20 per page); source and method revisions are rechecked. Counts keep proposed apart from applied and verified. A `batch_link` ties one `edit_file` (its exact file destination), browser or `graph_request` call to a proposed row under normal approval, receipt and read-back; uncertain writes are not retried. `batch_export` writes the results as a CSV file. This is not a graphical batch.

The results CSV starts with the source ID column, followed by `decision`, `label` and `effect`. If the ID column has one of those exact names, only the matching result header changes to `result_decision`, `result_label` or `result_effect`. You can reuse the original `id_column` when starting a batch from that export.

### tracker_read, tracker_create, tracker_change, tracker_export

The [Trackers tab](bots-and-schedules.md#keep-a-tracker-across-chats) and the `trackers` tool group share the current bot’s local tables. Call `tracker_read` with no arguments to list them. Supply `tracker_id` to read rows in column order. Use an exact `filter` with `column` and `value`, `group_by` for group counts, and `sum` for a number column. The filter, matching `row_count` and sums describe the entire selection. Only the list of rows or groups is paged. Continue with the same query and `revision`, passing `next_start` as `start` and any `next_offset` as `offset` for a split item.

Creation, row changes and exports each need interactive approval. Create a blank table or supply the reviewed CSV’s path, `source_sha256` from `extract_document` and all headers in order with their types. A row edit names its `row_id` and `version`. Undo names the tracker revision. Give each creation or change a new `operation_id` and reuse it with identical arguments to retrieve the original receipt on retry. On conflict, read again. Export writes all rows of the specified revision to a new CSV.

### write_document(path, markdown, sheets, overwrite)

Writes a new Word file from Markdown or a new Excel file from rows of values (tool group `documents`, loaded with a turn that names a Word or Excel file). It writes values only, never formulas.

### edit_document(path, destination, cells, add_rows, replace_formulas, replace, overwrite)

Changes part of an existing `.docx`, `.docm`, `.xlsx` or `.xlsm` file and keeps the rest (tool group `documents`). The result goes to a new file at `destination`, with the same extension. To replace the original, `destination` is the same path and `overwrite` is `true`. The approval lists each change with its old and new value. All changes in a request are made, or none.

Everything that is not changed is copied byte for byte: styles, charts, pivot tables, comments, pictures, macros and parts Gizmo does not know. Macros are never created or run, and links to other files are never followed.

- `cells` (Excel): each `{sheet, cell, value}`. `cell` is an address or a name defined in the workbook. The cell keeps its style. A value like `2026-12-30` becomes a date in a cell formatted as one. Text starting with `=` stays text. A cell with a formula is refused unless `replace_formulas` is `true`.
- `add_rows` (Excel): each `{table, rows}` or `{sheet, rows}`. A table grows with its rows, and its formula columns are filled in when the formula does not depend on the row's address. The request is refused if something is in the way below the table, or if the table has a totals row.
- `replace` (Word): each `{text}` with one of `find` (exact text, replaced everywhere in the body, headers, footers and notes), `control` (the title or tag of a content control), or `table`, `row` and `cell` as `extract_document` numbers them. Text that Word split into several pieces is found too, and the new text gets the formatting of the first piece. Text in a date, a list of choices or a checkbox is not changed with `find`, nor a table cell that a control with a value stands around: name the `control`, if it is one that takes text.

Gizmo does not calculate. It sets the workbook to recalculate when Excel opens it. Until then the stored formula results are out of date, and the result says so. A pivot table shows its old data until it is refreshed. Charts, formulas, validation and conditional formatting that name a fixed range keep it, so they may not include added rows. The result says that too.

Encrypted and digitally signed files are refused, as are protected sheets and documents, files with a password to modify, anything inside a locked or data-linked content control (except the controls in a locked group), and Word paragraphs with tracked changes. Older `.doc` and `.xls` files and Strict Open XML files must be saved in the current format first. So must a file whose part to change is not written as UTF-8 or ASCII. Limits: 500 cells and 1,000 new rows, or 200 replacements in one request, and 20,000 cells written in all.

Before it saves, Gizmo reads the changed file again. Parts that were not to change must have the same bytes. In the others the XML declaration and every element, attribute and text must be as before, except what the request named. On macOS and Linux the copy's permission bits for the group and for others are never wider than the original's. That is not a promise that nobody else can open it: access lists and the folder it is saved in count too.

## Artifacts

### create_artifact(type, title, path, overwrite, html, page, slides, theme)

Creates a document as a file and shows it in the desktop app's Files panel (tool group `artifacts`, loaded on demand, or with a turn that asks for a PDF, a page or slides).

- `html`: `html` is one complete, self-contained page (inline CSS and JavaScript, images as `data:` URIs).
- `pdf`: `html` written for print, printed by Chromium. `page` sets the size (Letter, A4, Legal, Tabloid, A3, A5), `landscape` and `margin_mm`; CSS `@page` rules win. The desktop app prints it; the terminal and scheduled runs start the desktop runtime without a window for the print.
- `pptx`: `slides`, each with a title and any of subtitle, bullets (a text starting with `- ` is a sub-point), text, columns, notes and one visual: an image (a local PNG, JPEG or GIF), a table or a chart (bar, bar_horizontal, stacked_bar, line, area, pie, doughnut). Gizmo lays the slides out in a 16:9 design; `theme` sets an accent color, a dark variant and the font. Charts stay editable in PowerPoint.

The Files panel and PDF printer work offline. They run the page's own scripts but cannot load separate files, even from the same folder, or resources from the web. The result lists up to eight such references in `not_loaded`. Include CSS and scripts directly in the page and embed images as data URLs.

The file goes to `path` (its folder must exist), or to `~/.orion/artifacts` (the chat's working folder when one is chosen) under a name made from the title. An existing file is replaced only with `overwrite: true`, which is also how a document is revised; a protected file, or one with several hard links, never is. The request is checked completely before anything is written, and a refused request changed nothing. In Ask mode the approval names the document and its file, not its content. Limits: 100 slides, 3,000,000 characters of HTML.

Word and Excel files are made by `write_document` and changed by `edit_document`; a workbook they save is shown as an artifact too. `extract_document` reads a PDF or a presentation made this way: a deck's slide text, tables and notes, with a warning that its charts were left out. `show_artifact` reads a deck back with its chart data.

### show_artifact(path, title)

Shows an existing `.html`, `.pdf`, `.pptx` or `.xlsx` file (up to 64 MB) in the Files panel, or brings an earlier artifact back into view. Read-only: it changes nothing on disk. For a presentation the result also carries an outline of what the slides say (text, tables, chart data, notes; at most 20,000 characters), read with the same reader as the preview.

## Notifications

### notify(title, message)

Shows a desktop notification: a Windows toast, notify-send on Linux, or osascript on macOS. Title and message are limited to 500 characters each.

## Other tools

- `web_search`, `web_fetch`, `memory_save`, `memory_search`, `memory_delete`, `update_plan`, `task_notes`, `use_skill`, `view_image`: see [Web, memory and plans](web-and-memory.md).
- `delegate_task`, `save_skill`, `session_search`: see [Skills and subagents](skills-and-subagents.md).
- `ask_user` asks you one question within the task; see [Desktop app](desktop.md#while-gizmo-works).
- `bot_create`, `bot_list`, `bot_get`, `bot_update`, `bot_run`, `bot_notebook`, `bot_delete`, `schedule_task`, `watch_event`, `list_scheduled_tasks`, `read_scheduled_result`, `update_scheduled_task`, `cancel_scheduled_task` belong to the bots tool group. With your approval, `watch_event` sets up a [repeating trigger](bots-and-schedules.md#set-up-an-event-trigger) for a new file, a matching Outlook or Gmail message, a Linear issue entering a chosen status, or one of the bot’s own task results. Choose `notify` for a ping or `run` for a task with instructions. Each bot can use `read_scheduled_result` to check one of its own saved reports by task id and run time. The desktop links the answer to the report. Unattended tasks cannot change schedules. `cancel_scheduled_task` always asks when the task publishes a [shared result](#shared-results), because its readers lose it. A specialist running its own instructions can update its notebook. The usual approval rules apply to edits in chat. See [Bots and scheduled tasks](bots-and-schedules.md).
- `graph_status`, `graph_sign_in`, `graph_sign_out`, `graph_request` (tool group "graph"): see [Microsoft 365](microsoft-365.md).
- `apps_list(app?)` lists [connected apps](connected-apps.md) available to the current bot and their read operations. Give an app ID to see each operation’s accepted inputs. Scheduled runs only see apps you have allowed for scheduled reads.
- `app_read(app, action, query?, id?, parent?, limit?)` reads a specific item or list. Use IDs returned by the service. A list defaults to 10 items and accepts up to 25 per call. Only the named operations are available. Sign in from **Settings → Accounts**.

For lists that include `more`, a value of `true` means the result is partial. A value of `null` means the app did not confirm whether another page exists. Narrow the query or raise the limit before drawing conclusions about the whole list.

## Gizmo's own settings and status

These read-only tools belong to [Ask Gizmo about itself](desktop.md#ask-gizmo-about-itself), a Lab that ships switched off.

- `gizmo_status()` reports the version, updates, model, approval mode, scheduled tasks, Labs, administrator limits and recent problems.
- `gizmo_settings(search?)` gives a setting’s value, default, where the value came from and the Settings page that changes it. Without `search` it lists every setting.
- `gizmo_help(search?, topic?, section?)` searches this manual or reads one topic or section.
- `open_gizmo_settings(setting)` shows the page in Settings. Only a chat in the desktop app has it, and it changes nothing.

Keys are reported as configured or not configured, and Microsoft 365 application, cloud and tenant values as set or not set. Addresses are the host name only, or “a custom address” for a private or internal one. A model chosen by its path is only its file name. Recent problems are counts of known kinds from the last seven days. The tools never return conversations, tool arguments or log lines.

## Changing settings and organizing conversations

These belong to [Let Gizmo change itself](desktop.md#let-gizmo-change-itself), a Lab that ships switched off. Only a chat in the desktop app has them.

- `change_gizmo_setting(setting, value)` proposes one of six display settings: `theme`, `text_size`, `notifications`, `usage_display`, `closing_window` or `idle_to_done`. It always asks and returns the saved value and how to undo it.
- `conversations_list(search?, offset?)` lists this bot’s conversations with title, last activity and state.
- `conversations_change(changes)` renames, keeps, finishes or reopens up to 50 conversations. One approval lists them all. It is refused as a whole while another Gizmo process has one of them open. It cannot delete.
- `conversation_open(id)` shows a conversation unless you have an unsent message, are using the browser beside the chat or are looking at something else. If that happens, or you stop it, while a conversation loads from History, it closes there again.

## STIG checklists

These belong to [STIG checklists](desktop.md#stig-checklists), a Lab that ships switched off. They read `.ckl` files (XML, STIG Viewer 2) and `.cklb` files (JSON, STIG Viewer 3) up to 25 MB and 20,000 rules.

- `checklist_read(path)` gives the system, each STIG with its version, and counts by status and severity. A severity override counts as the rule’s severity.
- `checklist_findings(path, stig?, status?, severity?, rules?, guidance?)` lists rules in pages with status, severity, finding details and comments. `guidance` adds the discussion, check and fix text.
- `checklist_compare(before, after, status_only?)` lists added, removed and changed rules. It matches rules by STIG and group ID, so it works between the two formats and between releases of a STIG.
- `checklist_update(path, output_path, changes)` changes the status, finding details or comments of the rules you name and saves a new file in the same format. Every other byte stays as it was, including fields Gizmo does not know. If several STIGs hold a rule, the change must name the STIG.
- `checklist_export(path, output_path)` saves the filtered list as a `.csv` or `.xlsx` file. An Excel export holds up to 10,000 filled cells of 8,000 characters each.

Setting a rule to Not a Finding needs evidence in the request, which is saved as its finding details. Not Applicable needs a reason in the finding details or comments. `checklist_update` [always asks](approvals.md#when-gizmo-asks) before any change to a rule that ends in one of these, and shows the old and new status with the evidence or reason. A checklist is replaced only with `overwrite`, and that always asks too. A read-only checklist is never replaced. Scheduled runs and subagents cannot do either.

These checks belong to the checklist tools. `edit_file`, `run_shell` and other file tools can change a checklist as text, a status included, under the normal [approval rules](approvals.md#approval-rules).

A checklist with a document type declaration, custom entities or an encoding other than UTF-8 or UTF-16 is refused. Reading one never opens another file or a web address.

## Shared results

These belong to [Shared results](desktop.md#shared-results), a Lab that ships switched off. While the Lab is on, every bot sees the group in its list of tools and can load it. A chat or run starts with it loaded, and the bot is told about the result, only where the bot can read or publish one. Otherwise the list it gets is empty.

- `shared_result_read(result_id?, version?)` without arguments lists what this bot may read or publish. With an id it returns one version whole: summary, data, sources, who published it, when, its age and whether it is out of date. The content is marked as untrusted data from another bot.
- `shared_result_publish(result_id, summary, data?, sources?)` adds a version to a result that this bot or task publishes. It is refused above 8,000 characters, or when two data fields have the same name once hidden characters are taken out, and says when it replaced a password or key. It runs unattended without asking, because you chose the publisher, unless one of your rules asks or blocks.

No tool creates a result, deletes one on its own or changes its readers. Deleting a bot or task also deletes the results it publishes, so `bot_delete`, and `cancel_scheduled_task` for a task that publishes, always ask first and name those results. If the results change before you answer, nothing is deleted. Subagents never get these tools.

## Optional skill tools

These helpers do calculations or interpret supplied evidence on this computer. They appear for the selected bot when you turn on the corresponding [optional skill](skills-and-subagents.md#optional-skills). The conversation, including inputs and results, can still go to the model provider.

- Front-end design offers `design_grid` and `design_type` for layout and responsive type. Both Front-end design and Accessibility review offer `design_contrast` for opaque hex colors. It compares the full ratio with the [WCAG text contrast thresholds](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html).
- Network engineering offers `network_subnet` for CIDR ranges, overlaps and bounded splits, and `network_transfer` for bandwidth estimates in MiB and megabits per second.
- Each Windows skill offers `windows_update_code` for common [Windows Update HRESULTs](https://learn.microsoft.com/en-us/windows/deployment/update/windows-update-error-reference) and [decimal MSI codes](https://learn.microsoft.com/en-us/windows/win32/msi/error-codes). Use `windows_restart_timeline` to check the order of installation, boot and version detection from timestamps with time zones. Use `windows_maintenance_review` to identify role-specific checks, blockers, missing evidence and time left for recovery. The Windows app rollouts skill also offers `windows_rollout_summary` to reconcile disjoint outcomes against the total target.

## Windows admin pack

On Windows, Gizmo loads these tool groups on demand.

- `powershell` checks a script for syntax errors, compatibility and risks with `check_script` without running it.
- `health` runs health checks, records baselines and schedules checks that need no model.
- `eventlog` queries Windows event logs.
- `admin` runs commands as Administrator with `run_shell_elevated`. The session closes after `ADMIN_IDLE_MINUTES` of inactivity.
- `hosts` manages the host inventory and runs commands with `run_remote`.

Linux and macOS omit these groups. A saved Windows health job on those platforms reports a failure.

If a command stops before Gizmo receives its result, check the computer’s state before trying again.

## Bridge and native tool modes

`TOOL_MODE` (or `/tools bridge|native`) sets how the model asks for tools. `/tools test` runs a read-only connection test.

In **bridge mode** (the default), the model writes a machine-readable directive like this.

```
gizmo: tool_name({"arg": "val"})
```

Gizmo also accepts `orion:`, `wingman:`, `edith:` and `tool:` from earlier conversations. It parses the directive, runs the tool locally and returns the result as a user-role host-result message. The endpoint only has to pass the text through; it does not need to support function declarations. A reply may open with a short note and must end with its directives, one per line: read-only ones run together, state-changing ones run in the order written. The note streams to the conversation; the directives are hidden. Fenced or inline-code directives, empty `()` arguments and pretty-printed JSON are accepted. A directive in any other position is rejected with a correction the model retries within the same turn; nothing runs. The request explains that Gizmo, on your computer, performs each operation, with a worked example, and repeats a short reminder at the end of every request. If the model still declines because it runs in the cloud before any operation has run, Gizmo explains once more within the same turn and lets it answer again.

**Native mode** uses the API's tool_calls and role=tool results, which the provider or proxy must support. Independent reads can run together. Results stay in call order, with a matching result for every accepted call even on cancellation. A call with invalid JSON or arguments that break the schema gets an error result the model can correct.

In both modes, a failed, denied or uncertain operation stops later changes in the same reply. Independent reads can still run after a failed read. A browser wait can finish with its condition still unmet. This also stops later changes, and Gizmo can keep waiting for a download in progress. After a failed or uncertain change, Gizmo skips the rest of the reply's operations and reports each one as not executed. A helper's unresolved changes count too. A missing citation alone does not stop the sequence. Gizmo removes host-only effect metadata from tool definitions before sending them to the provider.

## Custom tools

Custom tools are `.js` or `.mjs` modules in `~/.orion/tools`, loaded at startup. Each exports `default { name, description, parameters, execute, effect }`:

- `effect` is optionally "read-only" or "mutating"; unspecified means it may change something. A read-only declaration is trusted, not enforced.
- `execute(args, { signal, workspace, onOutput, requestId, generation })` should honor `signal` for cancellation; `workspace` is the chat's working folder (use it instead of `process.cwd()`), and `onOutput(text)` shows live progress in the step, for you only. Ignoring `signal` may allow side effects after Gizmo stops waiting for the tool; late results cannot change replaced history or UI.
- If a changing tool's `execute` throws or returns a rejected promise, the change may already have happened. Gizmo records an unknown outcome and requires a successful inspection before trying the same operation again. An exception before `execute` starts leaves the operation marked as not executed.
- Names must be valid and unique, and not built-in or reserved names. A description and an `execute` function are required.
- `parameters` use a bounded JSON Schema subset: explicit single types, properties, required, boolean additionalProperties, array items, enum, numeric bounds, string and item length bounds, and annotations. References, unions, compositions and unsupported keywords are rejected.

Gizmo excludes a module that fails to load and shows a warning in **Run details** with the file and error. `/tools status` and **Settings → Extensions → Custom tools** list each file and its status. `/tools new <name>` writes a working template called `<name>.mjs` and leaves existing files untouched. You can register a tool without adding a package.
