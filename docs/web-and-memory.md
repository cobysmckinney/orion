# Web, memory and plans

## Reading the web

`web_search` and `web_fetch` read the public web directly: search results come from `SEARCH_PROVIDER` (DuckDuckGo by default; Brave, Tavily or your SearXNG in Settings, Extensions), and pages are converted to Markdown-like text. Long pages are paged with `start`; the converted text of the last eight pages is kept in memory for five minutes, so paging does not download again. PDF, DOCX, XLSX, PPTX and CSV/TSV files (up to 25 MB) are saved to `~/.orion/downloads` (newest 40 files, 250 MB at most) and read with `extract_document`; images and other binaries are left to `run_shell`. These tools are read-only and much faster than a browser. Page text is marked as untrusted data.

DuckDuckGo limits automated searches, and many work and government networks throttle or block it. When it answers with a bot check instead of results, or with any status other than 200, `web_search` reports the search as blocked (with the status) rather than as "No results", and says that another search provider can be chosen in Settings, Extensions (`SEARCH_PROVIDER` in `~/.orion/config`). A page that really has no results still says "No results".

Sites that need a sign-in or interaction go to Gizmo's own browser (the `browser` tool) in the desktop app and in the scheduled runs it starts. A bot can also read a link you give it without searching. The terminal has no embedded browser and cannot open such pages. The optional **Compare sources**, **Inbox catch-up** and **Fill web forms** skills use Gizmo’s browser when it is available. In the desktop app a message about website work (browser, website, web page, web app, Gmail, "sign in to ...") loads the browser tools from its first request. `web_fetch` adds a hint naming the browser tool (or, in the terminal, saying that the page needs a real browser) when a page comes back as a sign-in page, as almost no text from a large HTML document, with a "turn on JavaScript" notice, or as HTTP 401 or 403.

`web_fetch` runs without approval, so it reads public internet addresses only. Each hostname, including every redirect hop, is resolved first and refused when it points to a loopback, private, link-local (including cloud metadata), carrier-grade NAT, multicast or reserved address, or an IPv6 form of one. Node's fetch resolves the name again to connect, so a DNS-rebinding server could still answer differently in between; the check narrows that window but does not pin the address. Read local or intranet pages with `run_shell` or Gizmo's browser instead.

## Memory

Right-click a bot and open **Memory**. Use **Standing instructions** for lasting preferences and exclusions, **Relevant facts** for details to recall by topic, and **Pending changes** to review suggestions. [How the notebook works](bots-and-schedules.md#mission-and-notebook).

Gizmo keeps its facts in `~/.orion/memory` as private Markdown, one file per fact. Each specialist has its own memory folder. Gizmo includes names and summaries of active general memories in the conversation index. It lists scoped memories by project or application and count. Use `memory_search` for details, `memory_save` to add or edit and `memory_delete` to remove. Gizmo refuses text that matches known credential patterns.

When you ask a question, Gizmo can bring up to three relevant excerpts into the turn. For example, one memory might say that the Harbor office uses printer PRN01. Another might say that PRN01 takes violet toner. Asking “Which toner do we use at Harbor?” can bring back both. Each must match part of the question and share a distinctive identifier or two-word name in the same scope. A shared name is a clue, not proof. Gizmo looks for the matching passage even in a long note.

For automatic recall, mention the project or application by name (both if the memory has both). A query with `memory_search` can explore all scopes. Giving project or application filters narrows the search to matching and general memories. An exact memory name can still open a replaced record.

Use “latest” or “earliest” to order equally complete matches by observation date, falling back to the edit date. A date such as `2026-03` or `2026-03-12` matches the observation date or text in a note. Gizmo shows the recorded source and any observation date alongside recalled text. These are declarations that Gizmo has not independently verified.

Gizmo can also find memories by meaning. For example, “When is the garbage collected?” can find a note about trash pickup. If the Memory page finds no active records matching the words you typed, **Related by meaning** shows up to three suggestions within your filters. In chat, Gizmo labels a close match “similar meaning” and skips automatic suggestions when two candidates are too close to call.

This works best with short English phrases. Queries containing numbers or longer than 512 characters use word search alone. Related phrases can have different meanings, especially when one says the opposite of the other. Check the original note when the distinction matters.

Retrieval runs locally using a small model included with Gizmo. It makes no additional model request and writes no index to disk. As with the memory index, the excerpts selected for a chat go to your configured chat model. See [the design comparison](memory-recall.md) for the tradeoffs.

A memory can replace another: an entry stays hidden while the one that replaced it exists, however long the chain. Deleting the current end of a chain makes the entry it replaced current again, and `memory_delete` says so; deleting an entry from the middle keeps the older ones hidden.

The desktop Memory page marks each memory "You told Gizmo" or "Gizmo inferred", shows the project or application it applies to, and keeps replaced memories in a folded list. A memory saved in a chat or scheduled run, or by the learning loop, records the conversation it came from (`learned_from` in its file), which the page can open. The learning loop’s chat notice has Undo. What you type or edit on the page is saved as your own statement.

When Gizmo suggests replacing a memory, compare the full current and proposed text under **Pending changes** on **Memory** or on the bot’s **Skills** page. Choose **Replace memory** or **Reject**. Even in Auto, the original stays active until you approve. The replacement keeps the project and application limits of the original. If it changed in the meantime, Gizmo leaves the newer copy alone.

Open the updated memory and choose **Undo memory update** to restore the previous version while the update is still current. An update under the same name keeps one prior copy in the file’s header, outside recall. Editing or forgetting the memory removes that copy. A replacement under a new name leaves the original in the replaced list.

Choose **Review inferred** to check what Gizmo learned. Filter by source or scope, sort by date or summary, and expand an entry to confirm, correct, copy or forget it. Editing keeps the original file name, scope and replacement links. If another window changes a memory while you are editing, review the newer copy before saving. When forgetting a memory restores an older one, the notice lets you review or forget that entry too.

### Possible conflicts

When Gizmo saves a memory, it looks for active memories of the same bot, project and app that seem to give another answer, such as “The compliance scanner runs on SCAN01” and “… runs on SCAN02”. It returns up to three close memories with the save. In a chat, Gizmo then shows you both facts and asks which is right, if they really disagree. A scheduled run keeps both and asks nothing.

**Possible conflicts** on the Memory page lists the pairs in full, 100 at a time, and says when there are more. Edit or forget one, or choose **Keep both**. A pair you keep comes back, there or in a chat, only if one of the two changes. Gizmo never deletes, hides or merges a memory because it looks similar to another, and it keeps using both until you decide.

The comparison uses the words alone. It runs on this computer and makes no extra model request. It prefers to miss a conflict over warning about two facts that agree. Facts about different environments, such as a production and a reporting database, are not compared; a fact that names none counts as production. Expect a wrong pair now and then, and some conflicts that are missed. In an independent check with 19 ordinary notes and 8 real conflicts, it found 6 and paired none wrongly. The [conflict tests](../test/memory-conflicts.test.js) use 239 made-up memories by the author of the rules, where it does better than you should expect.

### Where a memory came from

Each memory saved in a chat or scheduled run records its conversation. For a fact that Gizmo read in a file, it also records the file’s path and a SHA-256 digest. For a fact from a command or another tool, it records the tool’s name and the time. It never records file text, the command or its output. Gizmo names the source itself, so treat it as a pointer, not as proof. New wording without a source drops the old one.

The Memory page shows the source of an open memory, with **Open the conversation** and **Show file in folder** while they exist. **Source changed** marks a memory whose file no longer has the same content. A file that is not at its recorded place reads “Not on this computer”: it was moved or deleted, or the memory came from another computer. A different file at the same path there reads as changed.

Gizmo records and checks only regular files on this computer’s own fixed disks. It never contacts another computer to check a source, so it leaves out network shares, mapped network drives, removable drives, disks mounted in a folder and links that lead to one. It also leaves out a file in a folder that a Block or Ask rule for every tool or for `memory_save` covers, also through a link. A memory can still name such a path, from an import or an earlier rule. It then reads “Not checked”, like a file over 32 MB and a cloud file that is not downloaded. A file under 512 bytes in a cloud folder such as OneDrive also reads “Not checked” on Windows and macOS when it takes up no space of its own on the disk, because it can’t be told apart from one that is not downloaded. Another cloud drive’s file that small is recognized on Windows only if it is marked offline.

Files are read only when you open the Memory page, when you choose **Still right**, or when Gizmo saves or reads that memory. Gizmo then sees one short line with the source. The memory index does not hold it, and diagnostics never include the path.

An export for another computer (Settings, Data, or `gizmo export`) includes these records: the paths and digests of source files, tool names and conversation ids. Keep that in mind before you share its folder.

### Facts to check

**Facts to check** lists the memories whose file changed, and facts about systems and versions that nobody has confirmed for 180 days. Choose **Still right**, **Update** or **Delete**. Preferences, facts about you and facts with a last day are not listed for their age. Age alone never hides or expires a memory, and Gizmo sends no reminders about it.

## Plans and notes

`update_plan` keeps a checklist for multi-step work: shown above the desktop composer, printed in the terminal, repeated to the model each step, and saved with the session.

`task_notes` keeps the chat's findings and their sources (at most 30 notes): repeated to the model each step, kept when older turns are compacted, saved with the session and cleared by `/new`.

`use_skill` loads a workflow from the skill index for the current task; `view_image` shows the model a PNG or JPEG file.

The current local date, time and timezone go with every request, and each message carries the time it was sent.
