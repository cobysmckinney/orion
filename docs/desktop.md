# Desktop app

Open the Gizmo shortcut, or run `npm start desktop` from a checkout. The desktop shares configuration, workspace, tools, skills and saved work with the [terminal](terminal.md).

On first launch, choose a [model service](providers.md). Enter the address and key if your service needs them. Choose from the available models or type a model ID when the service can’t list them. You can also use a local Codex or Claude Code sign-in.

Choose **I don't have a key** to try a signed-in Codex or Claude Code client, or a local model running in Ollama or LM Studio. Gizmo checks the service you select. You can also copy a request for whoever manages your service or enter a server manually. **Back** restores your address and model with the key blank.

**Import setup** on the welcome screen lets you bring a setup from another computer. **Set up in Settings instead** opens AI model in Settings. The banner there offers **Set up step by step** to return.

## The window

Start by messaging **Gizmo**. You can use this one bot for everything. If you want a specialist with its own instructions, notebook and optional schedule, choose **New bot** (Ctrl+N). See [Bots and scheduled tasks](bots-and-schedules.md).

- Select a bot to go straight to its messages. You can keep typing where you left off. **Find a bot** (Ctrl+Shift+K) matches bot and group names, @handles and bot instructions, even with the sidebar hidden. Enter opens the first match. Use ↑ and ↓ to choose a different bot.
- Choose **New group** in the expanded sidebar. Select up to four bots or drag them into the group. In a message, type **@** and choose the group to [invite its members](bots-and-schedules.md#group-bots-in-the-sidebar) to work together.
- Select the bot’s name above the conversation to open its details. Choose a model here. In **Activity**, select a scheduled task to read its reports. You can also ask the bot about a result and open the report it checked from the link under its answer. **Library** opens memory, skills, files and apps. Press Escape or click outside to close the menu.
- Open **⋯** on a bot and choose **Pin bot** to keep it at the top of the sidebar. You can pin up to three bots, including Gizmo. They stay in the order you pin them. Choose **Unpin bot** to put one back in the list. A pinned bot stays in its group for invitations. Pinning or unpinning a bot leaves its conversations unchanged.
- An unavailable bot keeps its pin. If all three spots are taken and you pin another bot, it replaces the last unavailable pin. If all three pinned bots are visible, unpin one first.
- Ctrl+1 through Ctrl+9 switch to bots in sidebar order, starting with your pins. Ctrl+Tab and Ctrl+Shift+Tab move forward and back. **Compact bot list** leaves just the avatars.
- Right-click a bot or point to it and select **⋯**. Open **Bot settings**, **Scheduled tasks**, [Skills](skills-and-subagents.md), [Memory](web-and-memory.md) or **Folder and browser profile** for that bot. Memory includes the bot’s standing instructions. Specialists also have **Use as a template** and **Delete**.
- Choose **Usage** in the sidebar to review tokens and cost across conversations, helpers and scheduled tasks. To find earlier work, choose **History** in the bot’s header.
- Choose **Skills** in the sidebar to search a bot’s [installed and available skills](skills-and-subagents.md#optional-skills). Choose **Add skill** to teach or import one. Manage [shared accounts](connected-apps.md) and scheduled access in **Settings → Accounts**.
- **Help** and **Settings** sit above the update notice. Use the back arrow, Escape or Ctrl+W to return.

Use **Find a setting** in **Settings**. Try “notifications”, “schedule”, “backup” or a key such as `MAX_WORKING_CHATS`. Press Enter for the first match, use the arrow keys to pick another or press Escape to clear your search. Search jumps directly to common controls, including folded ones, and still finds a page by the name it had before Settings was regrouped. The search uses a built-in list of names and terms. Saved values stay out of the search.

- **General** changes the theme, avatar motion, text size, notifications, dictation, what happens when you close the window, when idle conversations finish and whether replies show their usage.
- **AI model** manages providers, the default model, Claude Code and context windows Gizmo cannot detect. Expand **Advanced** at the end for message history, token counts and prices.
- **Bots and automation** lets you pause all scheduled tasks, change the default limit of eight concurrent tasks, choose what bots do while Gizmo is idle and set how Gizmo learns. Pausing schedules leaves your bots available for messages.
- **Accounts** lets you [connect apps](connected-apps.md), see what Gizmo can read, choose which accounts scheduled work may use and disconnect them. [GitHub CLI accounts](guide/getting-started.md#connect-github) are shared with your terminal.
- **Permissions** controls which actions require your approval and which to block.
- **Extensions** holds subagents, custom tools and the web search service.
- **Data** shows storage totals and includes **Move to another computer**. Use **Export…** to save your setup, then **Import…** on the destination computer to review what will change. Both computers run the scheduled tasks that are on, so turn off scheduling on the old one after the move or import with scheduling off.
- **Updates** shows the running release, notes, channel and automatic updates.

**Bot notifications** in **General** alerts you when a bot finishes, follows up or needs you while Gizmo is in the background. You also get an alert if a task fails while a page or panel covers the chat.

Use the arrow keys, Home or End to move between tabs. If Gizmo detects a problem in `~/.orion/config`, a dot appears on **Settings** and a warning explains what needs attention. The window never receives saved API keys.

**The update line**, at the foot of the sidebar under Settings, is where an update waits for you; nothing appears above the conversation. It says one of: **Gizmo 27.2 is ready** with **Restart** ("Restart after tasks finish."), **Gizmo 27.2 is available** ("An administrator needs to install it.") with **Install…**, or **Updating to Gizmo 27.2…** with its step and percent. It never takes the keyboard. Its **×** ("Remind me in 3 days") hides it for three days; a release ready for two days turns the line amber, and after seven days it has no ×. With a window open Gizmo never restarts without your click; with no window open and nothing working, Gizmo in the notification area restarts into the update by itself.

Restart (here or in Settings, Updates) brings back the selected bot, the text in its message box and the side panel. After an update, a **What's new in Gizmo 27.2** card on the welcome screen shows a few lines from the notes the release carries, with **Show me** when the release added tour steps and **All release notes** (Settings, Updates); × dismisses it for that release. No tour starts by itself: the very first launch offers the tour on the welcome screen instead. See [Updates](installing.md#updates) for how they arrive.

### Working with a bot

An empty message area shows the bot's face, a message box and a few ways to start. Gizmo shows unfinished work, the next scheduled task and a count of new results when available. To view or edit a specialist’s instructions, open **Bot settings → Profile**. Pick a suggestion to fill the message box, then edit it before sending. **Summarize a file** also opens the file picker. The optional tour covers messaging, watching work, answering questions and switching bots. In Settings, open Updates and choose **Take the tour** to replay it or **Feature guide** to explore individual topics.

The header puts **History** on the left and **Browser** and **Files** on the right. Open **⋯** in the header to copy messages, manage the conversation or check **Run details**. **Stop** interrupts a running task. A specialist’s messages, notebook and reports stay with it when you end a session.

Select the pencil (**New conversation**) to start fresh with the same bot and working folder. Gizmo opens a blank conversation. Your earlier messages, draft, browser tabs and running or queued work stay together in **History → Open conversations**. A specialist saves its previous messages in History and starts fresh in its own chat, keeping its tabs. Finish or set aside its current task and handle any draft, files, browser notes or queued work first.

Open **⋯ (Conversation actions)** and choose **Start a new task in this conversation** to keep your messages, draft, working folder and tabs while ending the earlier task’s permissions. Your next message starts a new task. **Finish** saves eligible conversations and closes their tabs. **New bot** in the roster (Ctrl+N or Cmd+N) creates a separate specialist.

You can still type `/task new` to start another task here, or `/new` to reset this chat in place. The reset keeps the working folder, tabs and staged files. Gizmo asks before discarding unsaved messages or browser notes. Cancel keeps the conversation, notes and draft intact.

Open **Browser** or **Files** beside the bot’s messages. Use the switch at the top of the panel to change views. **Expand** fills the window, and the back arrow returns to the bot. If a request needs an answer, the panel offers a way back to it.

Closing the panel with × or Ctrl+W keeps the pages open. Switching bots shows the selected bot's panel. Gizmo remembers the size and visibility of Browser and Files across launches.

### Returning to earlier work

Choose **History** in the bot’s header or press Ctrl+K. History starts with this bot. In **Bot**, choose another bot or **All bots** to search across them. Each result names its owner. Searches stay on this computer and don’t give any bot access to another bot’s work.

**Open conversations** lists live work, drafts and working folders first. Choose a row to return to it. **New conversation** reuses an untouched blank in the same folder. At the limit of 24 general conversations, you can return to an open one or choose **Close** on an idle row. Closing saves messages in History and closes the tabs. Empty conversations have no saved messages. Review waiting requests and send or clear drafts before closing.

Use **From** and **Through** to include whole days in your local time. Try words from a conversation or report, a task name or a date such as `2026-02-03`. **Files** searches document titles and filenames. Narrow it to **Documents** or **Attachments**. **Memories** and **Skills** search the bot’s own library.

History keeps checking older items until it finds a match or finishes. If the search takes more than a couple of seconds, it can pause between batches. Choose **Continue search** to pick up where it stopped. After a page of results, choose **Search older items** to look for more. If some items couldn’t be checked, choose **Refresh history** to try again from the start.

Use ↑ and ↓ to move between matches. Enter in the search field opens the first result. Escape clears the field, then returns to the bot. You can read a saved conversation without replacing your draft, view a report or open a document in Files or its folder. Tasks, memories and skills open in the owning bot’s settings or library.

In **Files → Attachments**, check the bot, date and conversation, then choose **Use in draft** to add a fresh copy to the current bot’s message. Your text and other attachments stay in place. Nothing is sent until you send the message. Removing the new copy leaves the earlier attachment alone. If the saved copy has expired or changed, use **Choose file** to pick the right file yourself.

After inspecting a task, memory or skill, choose **Back to results** to return to the same search and filters. The result you opened gets keyboard focus again if it’s still available.

A bot waiting for an answer shows it in the sidebar. If a bot has other work open, use **⋯** on its row to switch to it. Open **Scheduled tasks** on that bot to check task reports.

Open **Needs review** in the sidebar. **Waiting now** shows each live question, approval or browser request with its bot, chat and waiting time. **Open chat** goes to the question. **Open browser** brings the waiting tab into view. You still decide what to answer or approve. Answering or cancelling removes that request automatically. A scheduled run that [waits for a sign-in](bots-and-schedules.md#wait-for-a-sign-in) is listed there too, with **Open browser**, **Continue** and **Cancel run**.

Below the live requests are scheduled runs that failed, skipped work or left a result uncertain. Filter by bot and choose **View report** for the saved result and any available action records. **Review in chat** drafts a question for the bot that owns the task. The row [names the cause](bots-and-schedules.md#see-why-a-run-was-incomplete) when Gizmo knows it, and repeated failures of a task with the same cause share one row. Gizmo uses a blank chat for a review. A specialist uses its own chat and leaves a draft or active task alone. Check the draft before sending it. If a report arrives during a break in an unfinished task, choose **Resume previous task** above the message box to continue it. A plain reply starts new work.

For eligible new folders and short text notes, choose **Review proposal**. Check the destination, edit the proposal if needed, then choose **Approve and continue** to open a fresh confirmation. [See which actions qualify](approvals.md#review-a-scheduled-run).

Gizmo keeps the latest 50 reports per task. **Open report details** is available while the saved conversation still exists. When a report expires, the issue stays in **Needs review** without its text. Gizmo lists the latest 25 expired issues per task by date and outcome and groups earlier unresolved issues into a count. **Mark reviewed** clears the issue or group you selected. Choose **Undo** to put it back.

On a completed reply, choose **Reuse this task**. Review the procedure, required inputs and what changes each time. Use **Edit details** to refine the instructions for a skill, schedule or specialist. Choose **Original request only** to start from your message. [Teach a procedure](guide/teach-a-procedure.md) explains what goes into the draft. In **Tasks**, choose **Check my inbox** to [set up a daily brief](bots-and-schedules.md#set-up-a-daily-brief). Choose **Watch mail** to [track one conversation or filter new messages](bots-and-schedules.md#watch-mail) in Outlook or Gmail.

Open **Sources and context** under a reply to see websites, documents, connected apps, recalled memories and loaded skills. Check the time and any gaps. A search, a page opening and a read are different events. None tells you whether a source supports a particular claim. Use **View or correct** to inspect a memory. **Exclude from automatic recall** keeps the note and stops automatic inclusion in future requests. It leaves earlier messages intact. You can turn recall back on in Memory.

**File details only** means Gizmo inspected the file’s properties. **Searched** means it looked for a match. If a document is still listed at the same version, **Open in Files** returns to its preview, even after a restart. The preview shows the file currently on disk. For other local documents, **Show in folder** is available while Gizmo can still verify the file reference.

Choose **Action history** under a reply to inspect what happened during that response, including work by helpers. Submitted means the tool reported the action. Verified means Gizmo also checked its effect: it compares a file it wrote with what is on the disk before it finishes. A search that finds nothing is not a failure, and a question you ask after a failed step finishes by itself while the task stays open to continue. An edit that failed counts as done once a corrected edit wrote the same words or the file holds the text it was to add. When a result is uncertain, inspect the destination before trying again. Choose **Undo** where available. The **Activity** tab in the bot’s details also lists the latest task and recent file restore copies. Details are bounded and older replies may have no records. See [Undo something](guide/undo-something.md).

If a resumed task confirms an earlier file edit, the original action shows when it was checked. For Word and Excel files, Gizmo checks the saved contents. For pages, presentations and PDFs up to 8 MiB, it can compare the saved bytes with what it wrote. Review the layout separately before sharing a document.

Gizmo saves progress automatically. For conversations with Gizmo, choose **⋯ → Keep in History** to protect a conversation from automatic cleanup. Find it under **History → Kept**. Keeping a conversation uses no sidebar slot. If you choose **Stop keeping in History**, the conversation stays saved but automatic cleanup can remove it when History reaches its limit for conversation count or storage space.

**Rename conversation** changes the title. **Finish** saves the conversation in History and closes its browser tabs. Undo brings the conversation back without its tabs. A **Finish this conversation** suggestion under a reply does the same thing if you confirm. Opening another chat, History, Settings or Usage leaves the conversation open. **Delete conversation** removes the saved conversation after confirmation. Files you saved in your folders stay there. See [Automatic recovery](context-and-recovery.md#automatic-recovery).

In **Settings → General**, you can turn off Finish suggestions and choose when idle conversations move to Done. The default is seven days. Choose **Never** to disable idle cleanup. Gizmo skips the current chat, specialists, kept conversations, drafts, unread replies, active requests and chats waiting on you.

Help (at the foot of the sidebar, or `/help` and `/docs`) opens on a home page: a search box, six "How do I…" cards (ask for research, use a website, check my inbox each morning, teach it a procedure, undo something, what it can and cannot see), the other short guides, then Reference (commands, keyboard shortcuts and this manual by topic) and, folded at the end, the pages for administrators and developers. Type to narrow the topics and headings; **Help home** brings the home page back. The guides are the files in [docs/guide](guide/README.md).

In Settings, General, **Appearance**, choose System, Light or Dark, change text size or turn off **Animate bot avatars**. Reduced motion on your computer also keeps the faces still. The theme and size apply from the splash screen onward. The message box and header become more compact when space is tight.

## Writing a message

After the first message, the composer stays at the bottom. Enter sends and Shift+Enter adds a line. Type `/` for common actions. Keep typing to search all desktop commands by name or description. For example, `/deb` finds `/debug`. Use the arrow keys to select and Tab or Enter to insert. Open **Help → Commands** or type `/help` for the [full command reference](commands.md). Up in an empty message box brings back the message you last sent to that bot. Down goes forward.

To switch models, select the bot’s name above the conversation, then select the current model. Choose a recent model, load a provider’s full list or type a model ID. The picker is hidden when your only provider’s full list has just one model. Your choice applies to this session and becomes the default for new ones. Other open sessions keep their models.

Use **+ → Attach files…** in the message box, drop files on it, or paste an image. Text files up to 20,000 characters are included in the message; images are shown to the model with it; every file is copied to `~/.orion/attachments` (day folders older than 90 days are removed).

The microphone in the message box turns your speech into a draft on this computer once you download the dictation model. Review or edit the draft before sending it. Your model provider receives the message you send. In **Settings → General → Dictation**, choose the microphone, stop automatically after a pause or leave out filler words. Gizmo removes um, uh, er and hmm and keeps words such as like and so.

If a send fails, the unsent message stays separate from the new draft in that chat. So does a message Gizmo hands back while you are writing another one. **Retry** sends the original text with its files and invited bots. **Restore** puts it back into an empty message box for editing. **Discard** removes only that unsent message and its staged files. Resolve any unsent messages before closing the chat or restarting Gizmo.

**Restart** and **Try again** for an update bring back the open chat's draft, including a queue or side question choice. If the draft had files, attach them again or choose **Continue without files** before sending. Finish or clear drafts in other chats first. In the tray, an automatic restart waits for all drafts to clear.

For steps that need your approval, a card appears above the message box. Select the **Review rules** shield in the message box to open **Settings → Permissions** and set limits. See [how approvals work](approvals.md).

## Working in a folder

Typing a filename or a path leaves it as ordinary text. Choose **Collapse paths** in a draft or a message to shorten long paths just there. **Expand paths** restores the full spelling. In a draft, click a shortened label to edit the original path. Sending and copying keep the full paths either way. Only files you attach appear as attachments. Typing a paperclip and a filename adds text, and Up recalls that text along with your message.

Without a folder of its own, a chat works in the folder Gizmo was started in: your home folder from a shortcut, or a project when you ran `gizmo desktop` there. The desktop app uses your home folder instead when it was started in the Windows folder, Gizmo's install folder or the top of a drive, as Windows does at sign-in.

Choose **Work in a folder…** from the **+** menu. The folder appears under the message box. Relative paths and shell commands then start there. Use **×** to return to the bot’s usual working folder.

The folder stays with the saved conversation across restarts and `/new`. You can only change it while the bot is idle. Changing it ends the current shell session, so the next command starts in the new folder. Open (the folder's name, or Open Gizmo's workspace without a chosen folder) in the **+** menu shows that folder in the file manager.

## While Gizmo works

Each reply shows the work as it happens: one row per tool call with its status, result and duration from a second up (click for details), and a live status line that says "Thinking" while the model reasons. A file or folder shows by its name; its whole path is in the details. With "Show reasoning" on, each stretch of reasoning gets a row you can open. The plan has its own checklist, so updating it is not a row. When the reply finishes, the work folds into one line such as "Worked for 9s · 2 steps" above the answer; click it to review each step. Failed steps stay marked. For multi-step tasks, the model's plan shows as a checklist above the composer.

Choose where a message goes while the bot works.

- **Update current task** sends instructions before the next action. Unread updates are combined. An update the task never read goes back to the composer.
- **Queue next task** keeps a separate request and its files with this conversation. Commands are unavailable in the queue. Switch back to **Update current task** for `/stop` and `/btw`, or **Send now** once the task has finished. Open **Task queue** to edit, replace attachments, move or remove pending tasks. **Pause queue** keeps later requests from starting and lets the current task finish. Queued work starts in order after successful completion, when a worker is available.
- **Ask a side question** opens a separate answer without adding it to the conversation. Escape closes the answer and cancels an unfinished question. If there’s no conversation yet, the question stays above the message box. Choose **Send normally** to start the conversation with just the question, or **Edit as message** to change it first. Files already in the box stay there.

If you attach a file while writing a correction, **Send correction now** sends only your text and leaves the file in the message box. To send both as a separate request, choose **Move text and file to queue**, then **Queue**. If the original task ends while the file is being added, choose a destination before sending.

Side answers are temporary by default. Choose **Keep and continue** to save the exchange and a short excerpt from when you asked on this computer. Use **Ask here** in the side panel to follow up. Each completed exchange is saved with it. The bot uses the original excerpt and earlier side replies, without tools or later chat messages. Usage counts as usual.

Open **Kept side questions** above the message box in the original conversation to return to an exchange. **Forget** removes that exchange and its excerpt. Deleting the last saved copy of the conversation also removes its side questions.

While a question or approval is open, **Queue next task** lets you set aside another request without answering the card. If the original task finishes while you’re typing a follow-up, Gizmo keeps the draft and asks you to choose where it should go.

After a failure or interruption, resolve the earlier task before choosing **Resume queue**. Reopening the app holds pending work for review. An entry marked **Outcome unknown** may already have started. Check its results, then remove that entry. Gizmo won’t run it twice.

If the original folder is gone, open **Task queue** and compare the previous and current folders. Check any paths in your instructions and make sure the attachments are still right. Confirm **Use current folder for these tasks** only when the new location is suitable. This leaves the queue paused until you resume it.

Choose **Pause after current action** beside the running reply to pause this task. Actions already running can finish. Gizmo closes pending approvals and waits before starting another action. Choose **Resume task** when ready. A saved research comparison has no pause, only **Stop**. A queue you paused stays paused until you choose **Resume queue**.

Open a step on the checklist to inspect its status, result or reason for waiting. For a pending step, suggest skipping it, move it or add instructions. If the plan changes or the run pauses or ends while you type, your text stays on screen to copy. Plan changes are requests to the bot. All normal checks and approvals still apply.

If Gizmo needs information, it asks in the chat and marks the bot as waiting for you. Answer the card above the message box. You can switch chats and finish an answer when you return. The window keeps it in memory only while that question is open. Password and credential fields clear when you switch away. Skipping a question lets the bot continue with a stated assumption. Choose **Allow once** for a single action. Where **Allow for longer…** is available, review who can use the [permission](approvals.md#approval-rules), what it covers and how long it lasts.

Stop cancels a task. Cancelling does not undo an action already sent, or prove it did not happen: check uncertain effects.

Select a passage in a completed answer, then choose **Quote in reply** above the message box. With the keyboard, focus the answer, select with Shift and the arrow keys, then press Tab and Enter. **Go to source** selects the same passage. **Remove quote** leaves your draft and files in place. Send a message or a follow-up with a quote of up to 4,000 characters. Invited bots receive the question without the quote. If the reply changed or the chat started a new conversation, remove the quote or select a passage again before sending.

A reply whose tools created, changed, moved, copied or downloaded files lists them under the answer. Choose **Preview** or **Show in folder** beside a file.

Copy under a reply, a run report or your own message copies its Markdown. **⋯ → Copy messages** in the chat header copies the conversation as Markdown, leaving out work steps. Right-click in the window for Cut, Copy, Paste and Select all, spelling suggestions on a misspelled word in the message box, and Copy link address on a link.

## Run details and usage

Open **⋯ → Run details** in the chat header for the live log, context window, token usage and debug packs. "Show reasoning in replies" there (or `/thinking`) opens reasoning by default. Debug packs save themselves when something fails. Save snapshot adds one now and Open shows `~/.orion/debug` (see [Troubleshooting](troubleshooting.md)).

Choose **Usage** in the sidebar for totals across your work. Turn on **Show usage and cost** in **Settings → General → Conversations** to see token counts under replies and a session total below **Run details** in the chat menu. This setting starts off.

Add token prices in **Settings → AI model → Advanced** for estimates. A dash means some requests in the total had no prices. A complete estimate of zero shows $0.00. The `/usage` command shows tokens for the last request, the conversation, today and the last 7 and 30 days, including the cached share. Daily totals are kept in `~/.orion/usage.json`.

## Gizmo's browser

Open **Browser** in the selected bot’s header to browse beside your messages. On a narrow window, use the back arrow to return to the bot. Closing the panel leaves its tabs open. Switching bots changes which tabs you see.

- **Find a page.** Enter a URL or a web search. Suggestions include the bot’s open tabs, shared bookmarks and pages visited in this profile. Choose **Ask** to put your words in the message box for review.
- **Work on a page.** Choose **Ask about this page** below an idle page, finish your request and send it. The draft references the tab without copying its URL or text. Keep the tab open until the bot finishes.
- **Take over.** Click or type in the page yourself. Use **Take over** to pause the bot on that tab, then **Hand back** with an optional note. When the bot asks you to sign in, select **Done, continue** or **I can’t do this**. A banner links to a request in another tab. Only you can choose a client certificate. For a smart card, the operating system asks for the PIN.
- **[Teach a browser skill](guide/use-a-website.md#teach-a-browser-skill).** Take over a tab and choose **Start teaching**. Confirm short descriptions, input names and checks as you go. Review and edit the instructions before saving them to this bot’s skills.
- **Manage sign-ins.** Click the bot’s name at the top of Browser. New specialists start with separate profiles. **Folder and browser profile** lets a specialist use the shared profile instead. **Clear browsing data** signs out of sites and clears history for every bot using the selected profile. **Clear website sign-ins when Gizmo quits** does the first part each time, for that profile. See [how website sign-ins are stored](tools.md#how-website-sign-ins-are-stored).
- **Save a page.** Press the star to bookmark the current page or edit its name, note and folder. A new tab shows the four most recently saved pages. Search all bookmarks in the address bar or choose **Bookmarks** to filter by folder or by **Saved by a bot**. In the address bar, Enter opens what you typed unless you choose a suggestion with ↑ or ↓. **Library** also holds tabs, history and downloads. The **Bot** label marks bookmarks saved by a bot. Check the site beneath each title. Bookmarks survive clearing a profile. A bot with its own folder keeps downloads in its Downloads subfolder. Other downloads go to your usual Downloads folder.

Each bot sees its own tabs. Popups stay with their opener. Each session can have eight bot-created tabs plus the ones you open. After 24 loaded pages, Gizmo can unload idle background tabs. A tab with work, a request for help or an active download stays loaded. Unloaded tabs keep their address and title, but reloading can lose unsaved entries. Finishing a task with **⋯ → Finish**, ending a session, deleting it or restarting Gizmo closes its tabs.

Scheduled tasks use their bot’s sign-ins in fresh tabs when the open desktop app runs them. These tabs close when the run ends. The terminal and scheduler daemon have no browser. See [Tools](tools.md#browser).

### Sign-in prompts and Windows sign-in

Some sites and proxies ask for a name and password through the browser instead of on a page. The request appears in the Browser panel and names who asks, whether that is a proxy or a part of the page from another site, and whether the connection is not encrypted. Only you can answer it. What you type goes to that site or proxy and nowhere else: bots never see it, and Gizmo does not save it. Until Gizmo closes, the browser reuses it for that site in every tab of the same profile. **Clear browsing data** forgets it sooner. After three failed or cancelled tries for the same site or proxy, the tab stops asking for it until you reload the tab or enter an address. Parts of the page from other sites share one count of three. The request never takes the keyboard while you type in the page: click it, or press Ctrl+L (Cmd+L on a Mac) to go to the address bar and then Tab until you reach it, past the buttons beside the address. A name that could mislead shows its unusual characters as codes, such as `%21` for an exclamation mark.

The request closes if the part of the page that asked goes away. If that happens while you type in it, the rest of what you type goes nowhere, not even to a request that took its place. The same holds after you press **Sign in**, until the site lets you in, and when it refuses the password and asks again. Gizmo says so in the panel, for example "The sign-in request is gone. Click, or pause and press Tab." Click where you want to type, in the page too, use a shortcut, or pause and press Tab: the first Tab goes to who asks, and the next one, after another pause, moves on.

The page gets the keyboard once the site has let you in. If Gizmo cannot tell that it did, for example because the page sent other requests to the same address, or if the site has not answered yet, click in the page. It also gets it when you enter an address or go back, forward or reload in the panel, as soon as the page is there, unless a request comes first or you do something else in the meantime. While you work in another program, a page that finishes loading does not bring Gizmo to the front. The page gets the keyboard when you come back.

On Windows, sites you list can sign you in with your Windows account instead. Click the bot's name at the top of Browser and add one exact host name, such as `intranet` or `portal.example.com`, under **Windows sign-in**. The list starts empty and applies to every bot, including scheduled tasks. Subdomains and other sites the page redirects to are not included. Add only sites your organization runs. If your administrator sets the list, you can see it but not change it.

A proxy set in Windows can still use your Windows account without asking when it uses Kerberos or NTLM, as in Edge and Chrome.

Security keys, Windows Hello and sign-in that depends on a managed device (device-based conditional access) have not been tested in Gizmo's browser. Neither have Kerberos and NTLM on a domain-joined computer.

| Action | Shortcut |
| --- | --- |
| New, close or reopen tab | Ctrl+T, Ctrl+W or Ctrl+Shift+T |
| Next or previous tab | Ctrl+PageDown or Ctrl+PageUp |
| Go to the address | Ctrl+L |
| Back or forward | Alt+Left or Alt+Right |
| Reload | Ctrl+R or F5 |
| Find in page | Ctrl+F, then Enter or Shift+Enter. Esc closes Find. |
| Bookmark or open Library | Ctrl+D or Ctrl+H |
| Take over or hand back | Ctrl+Shift+P |

On macOS, use Cmd for Ctrl. Middle-click a tab to close it. The last ten closed tabs can be reopened during this session. Right-click a page for link, image, text, search and navigation commands. If a page fails to load, check the address and press **Try again**.

### Browser hardening

Gizmo's browser is the Chromium inside Gizmo's desktop runtime. That is Electron 44.4.5 with Chromium 152, which stays as it is on computers that allow only that approved build (see [Maintaining](maintaining.md#the-pinned-desktop-runtime)), so it falls behind Chromium's security fixes. It is meant for the work you do with Gizmo. For sites you do not trust, use an up-to-date browser when you have one.

To leave a page less to attack, Gizmo's browser tabs and artifact pages go without web features Gizmo does not use (`src/desktop/page-hardening.js`). Measured on Electron 44.4.5 (Chromium 152) on Windows 11, from a page on a local test server:

| Option | Measured | Taken |
| --- | --- | --- |
| Sandbox and site isolation | Both on already: each page's renderer and a cross-site frame's own process report sandboxed, and the cross-site frame runs in a separate process. Every renderer is now sandboxed whatever its settings (`app.enableSandbox`). Nothing turns site isolation off, and a test checks that no code does. | Yes (kept, enforced) |
| WebUSB, WebHID, Web Serial, Web Bluetooth, WebXR | Turned off per page (`disableBlinkFeatures`): `navigator.usb`, `.hid`, `.serial`, `.bluetooth` and `.xr` are gone. Device requests were already refused. | Yes |
| WebGPU | Cannot be turned off per page: `navigator.gpu` stays with `disableBlinkFeatures` or `--disable-blink-features`. Without Chromium's WebGPU service (`--disable-features=WebGPUService`, set as the desktop starts) `requestAdapter()` finds no adapter, so sites fall back to WebGL, which still works. This applies to the whole app; Gizmo's own window does not use WebGPU. | Yes |
| JavaScript without the JIT (`--js-flags=--jitless`) | Applies to every renderer, Gizmo's own window included; Electron cannot set it per page. Median of three runs: recursive fib(27) 4 → 29 ms, a 20-million-step loop 90 → 665 ms, regular expressions 115 → 630 ms, sorting 300,000 numbers 171 → 310 ms. JSON parsing and building 20,000 DOM nodes were unchanged. `WebAssembly` is undefined, which many sites need. | No |

## Files

Saving a file and opening its preview are separate steps. If a preview takes a while or fails, Gizmo gives you the file path. Use **Reload from the file** to try the preview again without repeating the save. Switching files or closing the panel cancels a preview that is still loading.

**Files** under a reply lists the files its tools reported writing. **Files** in the header counts distinct outputs in this conversation. Two files with the same name in different folders count separately. Replacing a file or previewing a workbook that was just saved does not count it twice.

For a large batch, look in the panel for files beyond the first 20 listed under the reply. A saved conversation keeps up to 500 output references and 50 previews. The panel also lists the latest 100 incoming attachments.

Choose **Preview** for a page, PDF, presentation or workbook. For a Word document, CSV or other file without a preview, **Show in folder** selects it in the file manager. Files you attached and existing files opened only for preview appear separately. **All files from this bot** opens History with the current bot and Files selected. You can filter by documents or attachments.

A page is shown live, a PDF in the built-in PDF viewer, and a presentation or workbook as a preview drawn from the file: slides with their text, tables, charts and pictures, or sheets as a grid with number formats and the results stored for formulas. The preview is simplified; Open shows a presentation, workbook or PDF in PowerPoint, Excel or your PDF reader; a page is shown only in the panel, never opened in another program. The panel also reloads the file, saves a copy where you choose, shows it in its folder, and lists every artifact of this session. Ask Gizmo to change a document and the panel shows the new version.

Select **Ask about this file** or **Summarize** to attach a copy to an editable message in the same chat. Finish or clear any existing draft first. Nothing is sent until you send the message. If the original changes while it’s open, choose **Reload from the file** before trying again.

Use **Review notes** to collect changes as you read. Choose **Add note**, enter a page, slide, heading, cell range or excerpt, and describe the change. **Save note** keeps it locally with this bot’s conversation and file version. You can edit, resolve or reopen a note. Select the open notes you want and choose **Create a revised version** or one of the workbook options below. Preparing a draft leaves the notes open. If the file's content changes, reload it and add fresh notes after reviewing it again. Earlier notes stay visible for reference. Showing the same file again, or saving it without a change, keeps your notes usable.

Under **More**, use **Explain this section** to type a heading, page number or cell range, or paste a short passage. **Suggest improvements** asks for advice. **Create a revised version** asks the bot to save a new file and keep the original unchanged. **Compare with another file** lets you choose a second file on this computer and attaches copies of both. Cancelling the picker leaves your draft alone.

For workbooks, **Review suggested edits** asks for advice without changing the file. **Export a values-only copy** explains what the built-in writer can keep before you choose **Draft export request**. The draft asks for a separate workbook with stored values. Formula results may be missing or out of date. The export drops formulas, charts and original formatting and won’t recalculate. To keep the workbook exactly as it is, use **Save a copy** in the file header.

The panel's page is offline and separate from the app: it cannot load anything from the internet, reach Gizmo or leave for another address. A link it follows is offered to you to open in Gizmo's browser. Use the switch at the top of the panel to return to Browser or Files.

Files are saved in `~/.orion/artifacts` unless you name a place or the bot works in a folder you chose, and they stay there after the session ends. The terminal and scheduled runs create the same files and say where they are. Reopening a conversation restores its recorded outputs to Files and the replies that produced them. Earlier conversations may only have preview records. If a file has moved, Gizmo tells you when you try to use its old location. What the tools take is in [Tools](tools.md#artifacts).

## How replies are shown

Replies support headings, emphasis, links, lists, compact Markdown tables, inline code and fenced code. Gizmo usually keeps answers short and writes longer findings to a file.

When a comparison finishes, click a column heading or focus its sort button and press Enter. Each press cycles through ascending, descending and original order. Ties keep their original order and blank cells stay last. A column sorts by amount when every filled cell is a price in the same currency, such as `$1,299`, or a percentage. Mixed currencies and unclear forms such as `€1.299` sort as text. **Copy rows** copies the headers and displayed rows as tab-separated text for a spreadsheet. Formula-like cells paste as text. A warning appears if a row has more cells than the header or a table exceeds 40 columns. Sorting leaves the saved answer and **Copy as Markdown** unchanged.

Model reasoning (streamed by providers that expose it) is shown for inspection only, hidden by default, and never treated as a tool request.

## Closing the window while bots work

If you close the window during a task, Gizmo asks whether to keep working in the background, stop and quit, or cancel. "Don't ask again" saves the answer as `ON_CLOSE` (Settings changes it). Restarting into an update does not ask.

On Windows and macOS, keeping them working hides the window and Gizmo waits in the notification area (the menu bar on macOS), also when no bot is working but a task or bot is scheduled ([Bots and scheduled tasks](bots-and-schedules.md#when-tasks-run)). Everything goes on in the same process. A bot that needs an approval or an answer waits for it and notifies you, and opening Gizmo shows the window as it was. The rest of this section is about Linux, and about Restart to update, whose new window takes over while the old process finishes its tasks.

In the background, running tasks continue without a window and idle sessions close at once. Gizmo exits when the last one finishes. The next window (an update, or Gizmo opened again) shows them as "Finishing in the background" and opens each conversation when its task ends, ready to continue. Stop there ends the task. A task that needs an approval or an answer stops instead of waiting, with a note to continue it. `~/.orion/background` holds session and recovery ids only. Ctrl+C in the launcher's console and Force quit still stop everything; to stop one task, press Stop above its messages.

Gizmo's browser stays with the process that is finishing: tabs only you used close with the window, the tabs Gizmo opened or worked in stay for its tasks, muted. Only one Gizmo process can use the browser's sign-ins at a time, so if that process has used the browser, the next window's Browser panel says so and opens no tab until those tasks have finished.

## Labs

**Settings, Labs** holds experimental features. They ship switched off, and the page appears when there is one to try. Each has a sentence about what it does and a link to follow its progress or send feedback. A Lab can change or disappear in any release.

Turning a Lab on takes effect with the next request. While it is off, Gizmo has none of its tools, skills or instructions, does no background work for it and makes no model requests for it. Turning one off stops its work in every running Gizmo process within about 15 seconds, with no restart, and keeps its saved data. An action it had already started can finish, and its scheduled checks are skipped until you turn it on again. The usual [approvals](approvals.md) apply to a Lab.

When a feature leaves Labs it is on for everyone and its switch moves to another page of Settings. If you had turned it off, it stays off. Your choices are kept in `labs.json` in the data folder and move with an export. An administrator can [turn off Labs](deploying.md#turn-off-labs).

### Ask Gizmo about itself

With this Lab on, ask Gizmo why your scheduled tasks are paused, which model is active, whether an update is waiting or how to change the text size. It reads its [settings, status and manual](tools.md#gizmos-own-settings-and-status), tells you where to make the change and can open that page of Settings. It stays on the conversation while you have an unsent message or an open question, or while you look at something else, and names the page instead. It works in the terminal and in scheduled runs too, without opening Settings. It changes nothing.

### Let Gizmo change itself

With this Lab on, a chat in the desktop app can propose two kinds of change. Gizmo asks every time, in every approval mode, and there is no option to always allow it.

- **Settings:** theme, text size, bot notifications, usage under replies, what closing the window does and when idle conversations move to Done. The request shows the setting with its old and new value. Keys, provider addresses, approval rules, accounts and everything else stay yours to change in Settings.
- **Conversations:** ask Gizmo to rename them, keep them in History, move them to Done or reopen them. One request lists every title and change, with the last activity to tell two of the same name apart. It never deletes one. It leaves a conversation in place if it is working, waiting for you, holding an unsent message or showing a result you haven’t seen. Ask to see a conversation and Gizmo opens it.

If something changed while the request was open, Gizmo saves nothing and says so. Each bot sees only its own conversations. Scheduled runs, helpers and the terminal cannot make these changes.

### STIG checklists

With this Lab on, ask Gizmo about a STIG Viewer checklist, a `.ckl` or `.cklb` file. For example: “Which high findings are still open in web01.ckl?”, “What changed since last month’s checklist?” or “Export the open findings to Excel”. Gizmo can also change the status, finding details and comments of the rules you name. It saves [a new file](tools.md#stig-checklists) and leaves the rest as it was.

To set a rule to Not a Finding, give the evidence: what was checked and what it showed. Not Applicable needs a reason. Gizmo is told never to make either up. Its checklist tool shows you each rule with its old and new status and that text, and saves only after you approve. It also asks before it replaces a checklist. Gizmo’s other file tools follow your normal [approval rules](approvals.md#approval-rules), also for a checklist.

What Gizmo reads goes to your AI provider, including host names, addresses and findings. Check that your provider is approved for them first. Open an updated checklist in STIG Viewer before you submit it.

### Read scanned pages

With this Lab on, Gizmo can read printed English text from scanned PDFs and from PNG and JPEG pictures. The pictures and their text are read on this computer. Nothing is downloaded or uploaded for it. As with any file Gizmo reads, the text it finds goes to your model as part of the conversation.

This kind of reading (OCR) makes mistakes, also when it reports high confidence: a poor scan can turn "$18,450" into "18.450", and a clear one can lose a digit. It can also miss pale print, stamps, handwriting and text on colored backgrounds without noticing, so text that Gizmo did not find may still be on the page. Gizmo says which text came from OCR, how sure it is and which pages, or parts of a page, it could not read or left out. Check names, amounts and dates that matter against the page. Handwriting and other languages are not supported. The limits are in [Tools](tools.md#read_scanned_pagespath-pages).

### Shared results

With this Lab on, one bot can publish a result that other bots use, such as weekly figures that your report bot needs. You choose [who publishes and who reads](bots-and-schedules.md#share-a-result-between-bots) under **Bot settings → Shared results**. Nothing is shared until you do. A published result goes to the AI provider of each bot that reads it.

## Keyboard shortcuts

Use Cmd instead of Ctrl on a Mac, except for Ctrl+Tab. Each works anywhere in the window, also while a page in the browser has the keyboard; none approves or denies a request. Help lists them too.

| Keys | Action |
| --- | --- |
| Ctrl+N | New bot |
| Ctrl+Tab | Next bot (Ctrl+Shift+Tab goes back one bot) |
| Ctrl+1 … Ctrl+9 | Switch directly to a bot in sidebar order |
| Ctrl+W | Return to the bot or close the side panel. Running work continues. |
| Ctrl+J | Go to the message box |
| Ctrl+. | Stop the current task |
| Ctrl+B | Show or hide the sidebar |
| Ctrl+Shift+B | Open or close the bot’s browser |
| Ctrl+K | Search this bot’s history |
| Ctrl+Shift+K | Find a bot |
| Ctrl+, | Settings |
| Ctrl+/ | The list of shortcuts (Help) |
| Ctrl+= / Ctrl+- | Larger or smaller text (kept across launches; also Settings, General, Appearance) |
| Ctrl+0 | Text at its usual size |

The terminal's keys are in [Terminal](terminal.md#keys).
