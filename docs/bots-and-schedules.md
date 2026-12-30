# Bots and scheduled tasks

**Gizmo** is your main bot. Pick it in the sidebar and send a message. Every bot has its own conversations, personal skills and memory. You can use a bot whenever you like, with or without a schedule.

## Keep track of open work

Choose the bot’s name above its chat, then **Activity → Open work**. Use **Add work item** to write a short title, or choose **Add to Open work** under a completed reply. Pick the lines you want to keep. Gizmo offers short list items or a short answer locally, without asking the model. The list holds up to 64 items per bot on this device, including completed ones. It stays out of exports.

An item shows its source conversation when available. If you accept two lines from the latest reply, each can have its own link to that conversation’s automatic follow-up. When follow-ups are allowed, the bot considers each accepted line separately under the usual limits. It uses the original line from the reply. Your edited titles and manually added notes stay private. A newer exchange, a deleted source or a finished check can end the link.

Choose **Mark done** or **Remove** to stop just that item’s automatic follow-up. **Reopen** puts it back on the list without restoring a reminder. No list edit schedules a task, changes permissions or cancels a timer, trigger or reply watch. Use **Manage schedules and reply watches separately** for those.

## Choose what happens while Gizmo is idle

Open **Settings → Behavior → When Gizmo is idle**. On a new installation, or after an update if you have never chosen, Gizmo stays **Quiet**. The chat offers **Review options** and **Keep quiet**. Opening the preview gives no permission. Your saved choices and individual mutes still apply.

- **Quiet** leaves your timers, file triggers, reply watches and other requested work in place. It stops unsolicited checks and private work.
- **Suggestions** lets a bot ask the model whether to message you. The bot can use recent conversation, assignments, notes and tasks awaiting review.
- **Suggestions and private work** also lets eligible bots prepare private files. A specialist with its own folder and an on-demand assignment can create new files in **Work** without reading existing documents.

**Automatic work by bot** shows what each bot can do and why. Check the folder path before choosing **Filenames only** or **Names and documents**. Without that separate choice, Gizmo skips the folder during idle checks. Filenames alone can reveal sensitive information. The second choice also permits a specialist on **Suggestions and private work** to send eligible new document contents to your configured provider. Changing the global choice never upgrades a filenames-only permission.

A watch belongs to that bot and folder on this computer. Existing files are skipped. Choose **Don’t watch** to revoke access, even while paused. After restoring preferences, or if the folder is replaced, choose again. A folder you selected for an explicit trigger keeps that trigger’s own rules.

## When a bot messages you first

With either suggestions option, no trigger or schedule is needed. For example, if a venue is holding a date until Friday, a bot can decide to check back on Thursday. If you tell it the booking is settled in the meantime, the old check is dropped. A specialist with a new assignment can also start its first conversation by asking for a missing decision. Specialists created in **New bot** also wait for you to allow them there or in **Activity**.

While the desktop app is running, including in the tray, an idle bot can use a short model request to decide whether to do some work, speak up, wait for a better time or stay quiet. A later check looks at the situation again. The bot posts in its own chat. Reply there to continue. Your current chat and unsent draft stay where they are.

- A bot can consider its latest exchange, assignment and notebook, names of new files directly in a folder you chose to watch, and the name and status of a task that still needs review an hour later. The decision uses no tools. It skips shared folders, file contents, saved reports and mailboxes.
- These checks use your configured model and can incur usage charges. All bots together get up to 16 checks and four follow-ups in 24 hours. Each bot can send at most two, at least four hours apart. Automatic work counts toward these limits. A bot can choose to revisit something for up to 14 days.
- Choose a bot’s name above the chat and turn off **Activity → Automatic follow-ups** to mute it. Choose **Quiet** in **Settings → Behavior** to mute all bots. These choices leave your explicit schedules and triggers alone. Pausing scheduled tasks also pauses automatic follow-ups.
- **Settings → General → Bot notifications** controls desktop alerts. Follow-up alerts appear only while Gizmo is in the background, between 8 a.m. and 9 p.m. local time. The message itself stays in the chat.

## When a bot takes action on its own

Choose **Suggestions and private work** to allow automatic actions. No rule or first message is needed. Choose whether each new specialist can take automatic actions in **New bot** or its **Activity** panel.

- **Drafts and checklists** use information the bot already has. For example, after you discuss a launch, Gizmo can put together a meeting agenda. Choose **Open in Files** in its chat to read it. A draft stays private until you share it.
- **Specialists** can start an on-demand assignment when you save new instructions or a relevant document arrives in a folder you allowed for **Names and documents**. For example, a bot responsible for meeting notes can read newly arrived notes, create minutes in Word and keep a copy of the original. Choose **Open bot folder** under the report, then open **Work** to find the files. A scheduled mission keeps its own timing.

A specialist decides whether a new document needs work. For a task you want done every time, [set up a file trigger](#set-up-an-event-trigger) and choose **Run a task**. The bot’s automatic checks skip matching files, even when its rule is paused or set to **Ping me**. For example, a rule for `.pdf` handles incoming invoices while the bot can still consider a new spreadsheet on its own.

Both routes wait for a nonempty file with the same identity, size and file times across two checks. The specialist waits if its **Work** folder is blocked. Even an automatic message about a filename waits for a stable file. A long pause in a download can look like a finished file.

When you resume follow-ups, turn automatic actions back on or restore settings, bots or permission rules from a backup, the specialist skips files already present at its first folder check. This keeps a file that arrived during a pause from starting work later. You can still ask the bot to handle that file in chat.

A bot can check back later on one group of documents while it handles other arrivals. If its folder has more than 200 files at the top level, automatic file checks pause until the count falls back to 200 or fewer. The bot keeps pending checks for up to 14 days.

With document access, the bot can read up to 20 new text, Markdown, CSV, TSV, Word, Excel, PowerPoint or PDF files per run, each up to 16 MiB. It skips other file types. If a filename looks like it contains private information, Gizmo gives the model a label such as **Document 1.xlsx**. The name on your computer stays the same.

The bot can create and check up to five new files in **Work**. It can save text, Word, Excel and PowerPoint files or copy an incoming document. It cannot replace or delete existing files, run commands, use a browser or connected accounts, or send anything to someone else. Your approval rules still apply. Restricted bots can only send follow-ups.

All bots together can start up to two automatic actions in 24 hours, at most one per bot. A specialist run can use additional model requests and send the relevant document text to your configured model. If you start chatting just as a draft is saved, Gizmo can show you the file when the chat is idle again. If Gizmo can’t confirm how an action ended, it won’t repeat that action automatically.

For messages only, turn off **Activity → Automatic actions** for one bot or choose **Suggestions** in **Settings → Behavior** for all bots. Turning follow-ups off also pauses automatic actions.

If you edit a bot’s instructions, pause it or turn off its automatic actions before you open a finished report, Gizmo keeps that report out of the chat, and the bot can’t quote it there. To read it, choose the bot’s name above the chat, then **Activity → Run reports**. Renaming the bot doesn’t hold anything back.

## Create a specialist

1. Choose **New bot** (Ctrl+N) and enter a name. Describe the job or start with **Inbox**, **Writing**, **Research** or **Briefing**. Each template keeps its own edits in the draft. **Custom** returns to your own instructions.
2. Under **When can this bot work?**, leave **Only when I ask** selected for a quiet specialist. You can also allow follow-up messages or both follow-ups and automatic actions. These apply once you [allow them for all bots](#choose-what-happens-while-gizmo-is-idle). None of these choices adds a schedule or watches a folder.
3. Enter an optional **Specialty** for other bots to see. Gizmo suggests a face that stands out from the others. **Change appearance** opens shapes, colors, custom controls and expression previews. Switching templates keeps your chosen face.
4. Select **Create bot** to start messaging. The bot gets a separate working folder and browser profile. To change either, open **Bot settings → Folder and browser profile**. To edit its instructions or identity later, use **Bot settings → Profile** and select **Save changes**. This leaves schedules and permissions alone.

Closing the creation dialog with **×** or Escape keeps the draft in this window. If a bot needs your approval, choose **View request** to check it without losing your draft. Reopen **New bot** to resume. **Start over** clears the draft. **Cancel** clears it and closes the dialog.

The **Inbox** and **Briefing** templates guide chat. Select **Check my inbox** to open a separate [read-only task](#set-up-a-daily-brief). The Inbox template starts with one mail check. Briefing starts with mail and calendar every day. Review the choices before saving.

### Start with a Morning briefing

In **New bot**, choose **Morning briefing** for a sample report. Review the skill, edit the instructions and choose an account type and a weekday time on this computer. The preview uses sample data. Creating the bot neither signs you in nor grants access.

**Create paused briefing** saves the specialist and its task together, both paused, then adds the editable **morning-briefing** skill to its library. If saving the skill fails, choose **Retry skill save** in **Tasks**. **New bot → Open Morning briefing** returns to the same bot and keeps your edits.

In **Tasks**, choose **Check saved access**. The selected account needs saved read access to mail and calendar, and your rules must allow those reads without asking. For Google Workspace, allow scheduled reads and give this specialist access to the account too. Use **Settings → Accounts** to make changes, then check again. **Turn on briefing** starts only the read-only task. You can chat with the specialist while its automatic follow-ups stay off.

Try a suggestion under the message box to get started. For example, **Compare sources** helps you ask Research a question. Choose another suggestion to replace it. Gizmo keeps what you typed and waits for you to send the message.

Pick a bot in the sidebar to open its chat. Right-click its name or point to it and select **⋯**. Choose **Bot settings**, **Scheduled tasks**, **Skills**, **Memory** or **Folder and browser profile** to make changes for that bot.

In **Bot settings**, you can switch between **Profile**, **Skills**, **Memory** and the other tabs without losing unfinished edits. Save your changes before leaving the settings page or switching bots.

Specialists also have **Notebook**, **Use as a template** and **Delete**. A template lets you edit the original’s instructions, specialty and appearance before saving. Check the instructions for private details. The new bot gets a separate folder and browser profile. Messages, files, notebook entries, personal skills, memory, permissions and schedules stay with the original.

**Create quiet bot** starts the copy on demand in Ask mode. Choose its name above the chat and open **Activity** to allow **Automatic follow-ups**. That gives the bot permission to message you first about new work. To let it do private work too, turn on **Automatic actions** separately. The switch changes the on-demand bot from Ask to Auto. Both switches need the matching choice in **Settings → Behavior → When Gizmo is idle**, where you can also choose to watch the new folder. Earlier files and the copied assignment stay out of automatic work.

## Find a bot by specialty

Gizmo and every specialist read the same roster at the start of each message and scheduled run. When you add, rename or delete a bot, even an open chat gets the change on the next message. Try asking “Who can compare these quotes?” or type `@quotes` and choose a bot from the suggestions.

When AI suggestions are on, leave **Specialty** blank and save a bot with custom instructions. Gizmo asks your AI provider for a short description of its role. For instance, a bot that identifies birds by their calls and checks observations against migration dates might get **Birdsong identification**. The label appears in the roster when it’s ready. You can start chatting right away. Quiet bots and the Morning briefing starter skip the request.

When Gizmo opens with suggestions enabled, it fills in missing specialties for active, unmuted bots one at a time. Pausing scheduled tasks also pauses these startup suggestions. Saving new instructions can still request a label. Each suggestion uses a model request and may count toward your provider’s usage or cost. Only the saved instructions go into that request. Gizmo keeps the result until the instructions change. Built-in templates have ready-made labels and the default bot offers **General help**. Neither needs a request.

If Gizmo rejects a suggestion, for example because it copies your instructions, it skips automatic retries for 24 hours. Save the profile again with **Specialty** blank to retry sooner. New instructions can get a suggestion right away.

All bots see the label. The roster leaves out the instructions, notebook, chats and reports. Gizmo filters common private details, but it can miss names. If your instructions contain sensitive information, enter a **Specialty** before saving to skip the suggestion. Review suggested labels in **Bot settings → Profile**. If there’s too little information, the bot still appears by name and @handle. If the provider is unavailable, Gizmo tries again when you next save the profile or open the app.

To choose your own wording, enter a **Specialty** in **Bot settings → Profile**. All bots can see it, so leave out private details. Your label stays in place when you edit instructions and skips the AI request. Clear it and save to switch back to automatic suggestions.

Pausing a schedule leaves the bot available for messages. You can [invite bots](#invite-bots-to-a-message) directly or let a bot propose a guest. Only you can invite a group. Guests see the specialties of the bots on that board.

## Group bots in the sidebar

Choose **New group** in the expanded sidebar and name it, for example **Admin Team**. Select up to four bots or create the group empty and drag bots onto its name. You can include Gizmo. Each bot has one place in the sidebar, so dragging it to a second group moves it there.

Select a group’s name to collapse or expand it. Use the pencil beside the name to rename the group, change its members or delete it. You can also drag a member to **Move out of group**. Removing a bot from a group or deleting a group leaves the bots, chats and schedules intact.

If a member is unavailable, Gizmo keeps its place and pauses group invitations. Wait for it to return or uncheck it in **Edit group** before sending. Deleting a bot in the sidebar, a desktop chat or **Bot settings** removes its pin and group membership.

Type **@** in any bot’s message box and choose **Admin Team**. Try “@Admin-Team check this week’s deadlines and suggest what to do first.” You can also type `@Admin Team`. If two groups share a first word, the longest complete name wins. If a bot already uses `@Admin`, use `@Admin-Team`. The group editor shows the exact handle, including a `~group` suffix if a bot has the same name as the group.

## Invite bots to a message

Keep the bots you talk to most at the top of the sidebar. Right-click a bot and choose **Pin bot**. You can pin up to three, including Gizmo. You can still message any specialist directly.

Start with Gizmo or any specialist and ask for what you need. You don’t have to name a bot. For example, ask “When is the supplier invoice due?” If you have a bot that checks invoices, the lead bot can ask it first. Gizmo compares your message with bot names and instructions on this computer to suggest a match. The lead can work on its own if no one fits. You can also ask it to work alone.

To pick the guests yourself, try “@Inbox find the latest quote. @Research check the warranty. Write a recommendation.”

To ask everyone, type `@All` or pick **All** from the **@** menu. This built-in group always includes every other bot, even if you have more than four. In a specialist’s chat, that includes Gizmo. You don’t need to set up a sidebar group. If a bot or saved group already uses the name All, it keeps its handle. Choose **All** with the handle `@All~everyone` to reach everyone.

If you type the start of a name like **All Sales & Ops**, Gizmo pauses sending at `@All Sales`. Pick the bot or group from the menu to use its exact handle, or put a comma after `@All` to address everyone. A complete group mention like `@All Hands` still goes to that group.

1. Type **@** or select **@** in the message box. Start typing a name. Pick a bot or group with the arrow keys and Enter or Tab. Escape closes the list.
2. Check the names above the message. Unless you choose **All**, you can invite up to four other bots in total. The current bot leads the discussion. Mentioning a group member separately still invites that bot only once. Use **×** to remove a mention. To write a handle as plain text, put a backslash before it, as in `\@Inbox`.
3. Send the message. The invited bots can read connected sources, post findings and ask each other for a follow-up. The bot you started with combines their work into one answer and handles any changes under your usual approval rules. Open the steps beside the reply to read the board.

The lead bot and guests in their first post can ask a specialist to help with a part of the task. For example, Inbox might ask “@Calendar, is Tuesday at noon free?” Only the first handle at the start of a bot’s post can invite someone. You choose groups yourself.

By default, Gizmo shows you who would join and the question. Choose **Allow once** for this request or **Don’t allow** to continue without that guest. To skip future prompts, choose **Always allow… → Always allow for all bots**. After the guest replies successfully, lead bots and guests can invite other bots automatically in any desktop chat, including bots you create later. To ask again, open **Settings → Rules** and remove **Bot invitations**. Blocks and required reviews still apply.

Guests see your message and the board posts. Each guest uses its own instructions and notebook. It can use read-only web search, public pages and Microsoft 365 where connected. It cannot use your browser, change a file or send mail. The board runs inside Gizmo and uses your configured model service. Except when you choose **All**, the four-guest limit includes bots added along the way. Each bot can contribute once and reply once. For example, Writing can ask Calendar for a date and use the answer to finish the email. Asking several bots can take more time and use more model requests.

## Revise work with the same bot

Ask your usual bot to draft an email, and let Writing help. Once the reply arrives, try “Make it warmer” or “Change the date to Friday.” Look for **With Writing** above your message. Send to have Writing revise its draft and your usual bot bring back the result. You can keep making changes there.

- Select the name above the message to choose a different contributor or the team. Use **×** to send to your current bot alone. If Gizmo suggests working alone based on your wording, choose **Allow suggestions** to use your usual invitation rules again.
- If no name appears, use **Continue with a bot** beside the message box. You can also choose a contribution from another open chat or give a specialist its last direct reply to revise. You choose when to move work between chats.
- For less obvious edits your lead can propose bringing back the previous contributor. The usual invitation rules apply.

Gizmo remembers who contributed to the latest work. A quick “Thank you” keeps the draft available, even in a direct chat. If the writer can’t finish a revision, type “Try again” or choose **Continue** in the same chat. Gizmo checks invitation permissions again. A retry goes to the bots you asked for that change. If they were revising a draft together, they start from the last version they completed together.

After a broadcast to more than four contributors, Gizmo can suggest the author of a draft used in the reply. Choose **All** again to share another message with everyone.

A returning bot gets its own work and the original request you shared with it, when available. Other history, files and browser notes stay in their chat. A new topic replaces the previous work. **New conversation** and `/task new` clear the selection.

When you use **All**, Gizmo may share shorter excerpts between bots or skip follow-up questions to fit the request. The original posts stay visible in the steps. If the model can’t fit a short contribution from everyone, Gizmo tells you before sending any invitations.

**Stop** cancels the whole request. An update while the bot is working closes outstanding invitations. When you choose to work with the current bot alone, its reply stays in that chat. Slash commands and scheduled tasks cannot start a new board. A manual `/continue` without extra text or files can resume a failed revision with the same contributors.

## How bots learn to work together

After a shared task, Gizmo waits for 90 seconds of quiet in the desktop app. Idle conversations require **Suggestions and private work** for both bots and **Run scheduled tasks** turned on. You can still invite bots and use saved roles while idle conversations are paused. One pair can then chat about how to divide the next job. For example, if @Inbox asked @Research a question, @Inbox might offer to flag urgent requests and @Research might offer to check the facts. When you invite them together again, each sees those roles as suggestions. Your new request takes priority.

Gizmo counts the lead’s assignments and questions between bots. Each pair gets one count per task, even if both bots ask questions. Inviting everyone with **All** leaves unrelated pairs’ histories alone. An incomplete exchange counts against just that pair.

In **Settings → Behavior → Teamwork**, expand a pair to see its roles and how many tasks it has finished in full since saving them. The bots use recent outcomes to decide whether to keep the split or try a different one.

With **Learn from my work** set to **Suggest**, choose **Use these roles** or **Dismiss**. Until you approve a change, the previous roles stay in effect. **Undo role change** restores the previous roles. **Forget pair** clears that history and its roles. The pair can learn again on future tasks. Deleting a bot removes its pairs.

- **After shared tasks** is the default. Only bots that worked together on your message can start a conversation.
- **All bots** also lets a pair introduce themselves after a solo task. Gizmo gives less familiar pairs a turn.
- **Off** pauses conversations, new counts and saved role hints. Turning off **Learn from my work** does the same. You can still invite bots with **@**.

Each exchange uses your configured model and reserves two requests from the shared [daily learning limit](configuration.md#learning_daily_limit). Gizmo allows up to two attempts per UTC day, at most one for the same pair. Starting another task interrupts a conversation. Closing the app cancels pending conversations.

The bots use their handles, previous roles and counts of how often they worked together, needed follow-ups or left work incomplete. They take one turn each, with no tools or access to your messages, board posts, files, missions or notebooks. Gizmo saves counts and a choice of roles on this computer. It keeps no transcript of these exchanges.

If a bot’s name looks like a secret or an instruction, Teamwork shows a substitute name and pauses that bot’s conversations and role hints. You can still forget its pairs. Give the bot a new name to resume.

## Customize a face

Select the avatar beside the bot’s name above its messages. This works for Gizmo and specialists.

- Choose a starting shape. The **sliders** in the last tile open **Custom shape**. Adjust width, roundness, taper, slant or tilt. **Reset** restores the selected base shape.
- Pick one of the 12 colors. The bot’s color accents the send button, links and other controls only in its chat. Gizmo adjusts the accent for contrast in light and dark themes. A custom color saved in an earlier version stays on the bot until you pick a different color.
- Select **Use shape** to keep the edit in the preview. **Play all** shows the five activities. Select an activity again to see another reaction, such as a wink or a little bow for **Done**.
- Select **Use this look** to apply the changes. When creating or editing a profile, save the profile to finish.

For still faces, turn off **Animate bot avatars** in Settings, General, Appearance. Gizmo also follows your computer’s reduced motion preference.

## Folder and browser profile

Right-click a bot and choose **Folder and browser profile**. Both settings apply to this device and its user account. New specialists start with a separate folder and profile. Existing bots keep their settings until you change them.

- **Working folder** sets the starting folder for the bot and its tasks. **Open current folder** shows its files. A separate folder has its own Downloads subfolder. Switching back to the original workspace restores your usual Downloads location. A folder you choose for a chat takes precedence for that chat alone. If the separate folder goes missing, restore it or choose **Create folder** for an empty replacement. Gizmo leaves existing files and links alone.
- **Browser profile** controls website sign-ins and browsing history. Choose **Open browser** in bot details to sign in yourself. A separate profile belongs to this bot and its tasks. Sharing gives the bot and its tasks access to sites signed into Gizmo’s profile. Clearing shared data signs everyone using that profile out. Each task uses fresh tabs and closes them when it finishes.
- **Bookmarks** are shared across profiles. **Connected accounts** and their permissions stay as configured in **Settings → Accounts**. Choosing a separate working folder still allows access to other files permitted by your account and Gizmo’s tools.

Review the current and proposed folders, download locations, website sign-ins and affected tasks. Finish any running work. **Save changes** waits for this bot’s downloads, then closes its tabs. **Cancel switch** leaves downloads running. Turn off **Wait for downloads to finish** only if you want to stop unfinished downloads when saving. If the task list changes while you wait, review the updated list before saving again. Switching, renaming or deleting a bot leaves existing files in place.

To remove a specialist, right-click it in the sidebar and choose **Delete**. You can also choose **Delete bot** in **Bot settings**. Expand **Review tasks** to check what will be removed, then choose **Delete bot** to confirm. If the task list changes during review, Gizmo stops the deletion and refreshes the list.

Finish or remove tasks in the specialist’s **Task queue** before deleting it, including tasks held after a restart. Deleting the specialist stops its work and removes its scheduled tasks, notebook, personal skills, memories and reports. Saved messages and files stay on your computer. If the bot has used a separate browser profile, you can also clear that profile’s sign-ins, cache and browsing history. Other bots’ shared sign-ins stay in place.

## Scheduled tasks

Right-click the bot that should do the work and choose **Scheduled tasks → New task**. Give it a name, instructions and timing. You can also select the bot’s name above its messages and use **+** beside **Scheduled tasks** on the **Activity** tab. Older standalone tasks appear under Gizmo.

To repeat something you already asked, point to the completed reply or move keyboard focus to its controls. Choose **Reuse this task → Schedule**. Check the procedure and use **Edit details** to specify missing inputs, or choose **Original request only**. Chat history, files, invitations and approvals stay in the chat.

Select **Choose schedule** to open the task editor. Check the bot, replace references like “this spreadsheet” with details it can use each time, and pick a time. Confirm any missing context, then review the suggested sources and **Approvals and timing** before saving. **Cancel** discards the draft. Saving schedules the first run for the previewed time.

One research bot can check for new publications on Mondays and compare prices every morning. Each task has its own instructions and timing. Both use the bot’s working folder, personal skills, memory and notebook. Pausing one task leaves the other alone.

Choose **Schedule the bot’s own instructions** to run the whole mission on a schedule. **Remove schedule** stops that schedule and leaves the bot and its other tasks in place.

You can also ask your bot, “Every weekday at 8, summarize my unread email.” Gizmo uses `schedule_task`. Schedules use local time. You can use cron (`0 8 * * 1-5`), an interval (`every 2h`) or a single time (`at 2027-06-15 09:00`). Repeating schedules leave at least five minutes between automatic starts, even after catching up on a missed run. **Run once in background** can start sooner. The next automatic run of a repeating task still waits at least five minutes.

For a repeating task, choose **Last day** or ask “Check the delivery every weekday at 9 through Friday.” The preview shows the local time zone and up to three eligible starts. Friday is included. After Friday on this computer’s clock, even a missed run or one waiting for the network stays skipped. A run already in progress can finish. Calendar times follow the local clock when you travel. Intervals count elapsed time and still respect the local last day.

After the last eligible start, the task shows **Ended** and its reports stay in **Activity**. **Run once in background** runs it once. To restart it, edit **Last day**, check the new times and save. Clear the field for an ongoing schedule. An intentionally paused task stays paused when you edit the date. In chat, review the times before approving. The tools use `last_day` in `YYYY-MM-DD` format, or `none` to remove it on an edit.

Gizmo saves each schedule and its workspace in `~/.orion/schedule.json` and keeps a backup in `schedule.json.bak`. If the file becomes unreadable, Gizmo sets it aside as `schedule.json.unreadable-<time>`, restores the last good copy when available and shows a notice in the bot’s task settings.

The editor previews the next three times on this computer’s clock. It flags daylight saving changes and explains missed times and steps that need approval under **Approvals and timing**. **Run once in background** stays in the task’s row.

The editor suggests sources named in your instructions. “Check Gmail and Outlook Calendar” shows each separately. For “Check my inbox,” Gizmo leaves the source unknown. Use **Choose sources** to check a particular account, browser or working folder. Confirming that list only changes the preview. Name the sources in your instructions to tell the task which ones to use.

- **Available now** means you can use the source in chat. Check the reason shown before scheduling. Google Workspace and token-based apps need a saved connection, [access for this bot](connected-apps.md#choose-which-bots-can-use-an-account) and **Allow scheduled reads**.
- **Available on schedule** means local settings allow scheduled use. Rules and service permissions still apply to each read.
- **Needs setup** means a source is unavailable or Gizmo couldn’t check it. Choose its name to review the account without losing the draft, or **Open working folder** to inspect a folder that’s available. Choose **Recheck** after changing settings.

Only the desktop app provides a browser. A specialist’s separate browser keeps its own website sign-ins. Tasks run by the terminal or background scheduler can still use authorized accounts without a browser. The preview doesn’t test website sign-ins, contact providers, run a model or grant access.

Edit a task in place to keep its past reports. **Run once in background** starts a paused task once and leaves it paused. Removing a task in progress stops it without recording or announcing an outcome.

To reuse a standalone Gizmo task, open **Edit** and choose **Create a specialist from these instructions**. Only the name and instructions shown in the editor go into the draft. Review them and choose **Create bot** or **Cancel**. Either way, the original task keeps its owner, next run, permissions, alerts and comparison history. Use **Save changes** only if you want to edit the task itself.

The new specialist starts without a schedule. You can message it right away. Automatic follow-ups and actions stay off unless you allow them under **When can this bot work?** or later in **Activity**. Your usual rules and settings still apply. If you paused an on-demand bot, **Activity → Enable automatic work** turns it back on without adding a schedule.

On desktop, `/schedule` opens the selected bot’s tasks. Use `/schedule list` for that bot’s task ids or `/schedule pause|resume|run|remove <id>` to manage one. In the terminal you can manage tasks across all bots.

### Compare recurring checks

Expand a recurring task and open **Task history**. You can see the latest attempt, up to eight successful runs, the last verified checks and what changed. Each task keeps its own history, even when several belong to the same bot. Gizmo gives the next run a short recap, including any processed items, observations, outstanding work and progress markers the bot recorded.

Gizmo compares current source results with the previous complete check. A successful retry of the same source can complete a failed read. For a paged text file, Gizmo checks that every line came from the same revision. Changing a web search query starts a new comparison for that search. An unresolved failure, a cached page, an incomplete list or a missing check leaves the previous baseline in place. A report by itself cannot establish a baseline. If the task starts checking different sources, review the reports before choosing **Reset history**. Confirm the reset to clear the recap, comparisons and pending digest. It keeps run reports and the bot’s notebook. Changing instructions or switching a brief’s source also starts a fresh history.

For a browser check, ask for a full read of the same page on each run. Opening the page, taking an outline or reading just one field cannot establish a comparison. Gizmo compares fingerprints of the address and visible text. **Task history** shows whether the page changed.

Choose **Notifications** when creating or editing a recurring task. Every run still saves a report.

- **Always** sends an alert after every run. Existing tasks start here.
- **Changes only** waits for a difference after the first verified check. Gizmo also alerts you if it cannot make a reliable comparison or something needs your attention.
- **Attention only** alerts you to problems, requests for review and outstanding work.
- **Daily digest** counts runs, changes and alerts. The first run starts the count. The first run to finish on a later local date delivers the digest, including that run. Open **Task history → Latest digest** for up to six distinct recent results. Problems and outstanding work still alert you right away.

### Set up a daily brief

Choose **Tasks → Check my inbox** on any bot. Leave **Include calendar** off for mail only, or turn it on for a daily brief. Under **Required sources**, choose Microsoft 365 or Google Workspace. Check whether this bot can use the selected account on a schedule, then review the next run before saving. For Google, [connect Gmail](connected-apps.md#google-workspace) and turn on **Allow scheduled reads**. Include Calendar access if you want meetings too. Both sources use the same account.

Choose **Once** for a single check at a local time, or set it to repeat. Check the account and next run before saving. You can customize the instructions. The task and its helpers can only read. An ordinary chat request or skill follows the usual approval rules.

Gizmo records whether it checked each selected source, even if the result was empty. Missing or incomplete checks send the report to **Needs review** as **Partial** with a reason and a suggested fix. This includes results with unread pages. If there are too many results, narrow the date range and choose **Run once in background**. Editing instructions keeps the selected checks. Changing sources starts a new comparison history.

Existing daily briefs keep both sources. Those saved before the account choice continue to use Microsoft 365 until you switch them. If the mailbox changes or Gizmo cannot match the previous account, it starts a fresh comparison and keeps the earlier run reports. Keep the suggested headings for an interactive list.

Read the source and check time beside each item. **Could not check** lists gaps the bot found. **Show draft** reveals suggested wording to copy or revise. **Draft a reply** prepares a request in the message box. Neither action writes to your mailbox.

Choose **Hide until changed** to hide this item from the bot’s briefs on this computer. **Undo** brings it back. Your mail and calendar stay unchanged, and no commitment is marked complete. Earlier decisions still say **Dismissed** or **Resolved**.

Open **Snooze or check again later** for two other options.

- **Later today** snoozes the item for three hours or until midnight, whichever comes first. **Tomorrow** and a date you choose bring it back at 8 a.m. local time.
- **Check again later** opens a read-only task draft for the same bot, initially set for 9 a.m. tomorrow. Check the instructions and timing, then save or cancel. An older release that can’t enforce this restriction won’t run the follow-up.

Gizmo remembers the same item across briefs, even if the check time changes. An updated item, such as a meeting at a different time, reappears. The decision list stores fingerprints and status, without copying the item text, source links or drafts.

### Watch mail

Open **Tasks** or **Activity** on the bot you want to use. **Watch mail** offers two choices. Opening this menu reads no mail.

- **This conversation** opens the [reply picker](#watch-for-an-outlook-or-gmail-reply). For example, choose the thread where you asked a vendor for a quote and set a Friday deadline. A different thread with the same subject won’t end the watch. A reply during a pause can still count when you resume. No model runs.
- **New messages matching a filter** opens an [inbox trigger](#set-up-an-event-trigger). For example, a subject filter for “Quote” can catch messages from both threads. The trigger keeps watching after a match. Choose an alert or a task. Resuming skips messages that arrived while paused unless you choose to review them.

Before saving, check the account, interval, response and when the watch ends. A brief’s **Watch for a reply** shortcut goes straight to the conversation picker.

### Set up an event trigger

In **Bot settings → Tasks** or **Activity**, choose **New event trigger** for a folder, a connected app or a task result. For email, choose **Watch mail → New messages matching a filter**. You can also ask the bot, “Ping me whenever a PDF arrives in my Invoices folder.” In chat, review the bot, source and response before approving.

Choose what counts as an event.

- **New file in a folder** watches for new filenames directly in the selected folder. Set **Filename ends with** to `.pdf` to watch just PDFs. Edits to an existing filename don’t count. Gizmo skips subfolders, links, dotfiles and common temporary files. It checks after a folder change and rescans every five minutes.
- **New Outlook email** and **New Gmail message** check the saved account’s Inbox every 5, 15, 30 or 60 minutes. [Connect the account](#watch-for-an-outlook-or-gmail-reply) first. You can match an exact **From** address, part of a subject, or both. Leave both blank to match every new inbox message. Switching mailboxes clears the draft, including any approval choice. Matching ignores case. The check reads headers only. A sender address alone doesn’t establish who sent a message.
- **Connected app change** watches one Linear issue. [Connect Linear](connected-apps.md) and allow scheduled reads for this bot. Check the account, enter an issue key such as `ENG-42`, choose **Look up statuses** and select a **Target status**. Choose 5, 15, 30 or 60 minutes between checks. In chat, try “Ping me when Linear issue ENG-42 moves to Done.”
- **Another task finishes** watches a scheduled task belonging to this bot. Choose **Succeeded** or **Needs review**. A skipped step can mean a result needs review even when the task finished. You can’t chain event triggers.

Give the trigger a name you’re comfortable seeing in notifications. Choose how to respond.

- **Ping me** saves a report in Activity and alerts you without using a model. Open the report from the alert in the bot’s chat. Your draft stays in place.
- **Run a task** gives the model your instructions and the matching filenames, email headers and message ids, Linear issue key and status, or task result references. For example, “Read the new PDFs, list invoice totals and flag duplicates. Don’t pay or send anything.” Matches are grouped into one run, at most once every five minutes per trigger. The bot reports the outcome. Leave **Allow changes without asking** off to limit changes to steps that already have permission. [Unattended limits](#approvals) always apply. Check **Needs review** for skipped steps.

Choose **Start watching**. Gizmo first records what’s already there. Only new matches produce reports, and checks without matches don’t use a model. Leave [scheduling on](#when-tasks-run) and Gizmo or its background scheduler running. A check can miss a short-lived file or a message that leaves the Inbox between checks. Desktop notifications depend on your system settings.

For Linear, saving or choosing **Resume from now** records the current status silently. If ENG-42 is already Done, a title edit won’t trigger a ping. Once a check sees another status, the next check that sees Done triggers one ping. Changes between checks can be missed. Gizmo saves the selected account, issue and target, plus a fingerprint of the last verified state. An incomplete read pauses the watch and leaves that fingerprint intact. Check the issue before resuming. A different sign-in needs a new trigger.

For a file trigger, **Ping me · Name only** can alert you on the first check, even for an empty file. Filling in that file won’t send a second alert. **Run a task** waits for two stable, nonempty checks, usually about 30 seconds apart, and an available working folder. Gizmo checks again just before sending the task to the model. If the PDF empties while the task is starting, Gizmo waits for two stable checks of the refill. Other ready files can run while it waits. For long transfers, use a temporary filename ending in `.part` and rename it when the transfer finishes.

If the watched folder is temporarily disconnected, **Tasks** shows **Waiting for folder** and Gizmo keeps the pending files. It can continue when the same folder returns. A different folder at the old path requires a new trigger.

If the watched source is available but the bot’s working folder is disconnected, **Ping me** still works. **Run a task** checks again after the folder returns. Leave the trigger active and the file in place. If the working folder disconnects while a file task is starting, the files stay pending until it returns. If the task already reached the model, check Activity before running it yourself.

Save output in a separate folder. Gizmo ignores files that its built-in file tools reported creating or copying during that trigger’s run. A script or another program could still create a match and start another run.

If Gizmo quits while checking a source, it can keep watching when it restarts. If it stops after accepting a match and can’t confirm the outcome, it pauses the trigger for review. It never automatically repeats the action. **Run a task** uses the same [network wait](#when-tasks-run) as other scheduled work. **Ping me** needs no model connection.

In **Tasks**, expand the trigger to see **Last checked**, **Last match** and any files waiting at the last check. **Pause** stops future checks. A run already under way can finish. To change the source or instructions, create a new trigger. Deleting the old trigger removes its saved reports. There’s no **Run once in background** for a trigger.

Pausing a trigger in **Tasks** and pausing all scheduling in **Settings → Behavior** or the tray give you the same choice when you resume. If both are paused, the last switch you turn back on decides what happens. Closing Gizmo without pausing still lets it pick up new matches when it restarts.

- **Resume from now** is the default. It skips matches already waiting, including files still copying. New arrivals after you confirm count even before the next check. The terminal commands `/schedule resume` and `/config SCHEDULER_ENABLED 1` also skip waiting matches.
- **Review missed items** lists matching filenames, mail headers, Linear issue keys and statuses, or task outcomes before you include them. For example, if one invoice arrived, check its name and folder, then choose **Include listed files** to let the saved task process it once it finishes copying. The task may create or change files. **Ping me** gives an alert instead. **Cancel** leaves work paused.
- If 21 invoices arrived, you can skip the batch or cancel and check the folder yourself. Gizmo won’t run a partial list. The same applies when Gizmo can’t check the full history. Triggers paused after a problem or recovered from an older version start fresh.

If a source is unavailable or a trigger is still writing files, pause that trigger in **Tasks** to resume other schedules. Reply watches keep their deadlines and still check for replies received during the pause.

If the inbox is temporarily unavailable, Gizmo tries again at the next interval, starting from the last successful check. Three failures in a row pause the trigger. An incomplete result or a change of account or permissions pauses it immediately.

Gizmo also pauses if more than 20 matches arrive in one check, a folder exceeds 5,000 entries or 1,000 matching files, or an inbox check exceeds 50 messages before filtering. Check for anything missed before resuming. If the folder or account changed, create a new trigger.

### Watch for an Outlook or Gmail reply

1. Save the connection on this computer under **Settings → Accounts**. For Outlook, sign in to [Microsoft 365](microsoft-365.md). For Gmail, [connect Google Workspace](connected-apps.md#google-workspace) with Gmail access and turn on **Allow scheduled reads**.
2. Choose **Tasks → Watch mail → This conversation** or **Watch for a reply** on a brief. Pick **Outlook** or **Gmail**, check the account and select a conversation. Search by subject if needed. Outlook lists conversations from up to 50 messages and Gmail from up to 20. A matching brief link can highlight a conversation in the current results. Check the sender and subject before saving.
3. Choose **Reply received**, **Still waiting at deadline** or **Reply or deadline**. The last option alerts you once, whichever happens first. Set an interval from five minutes to one day and a local deadline within 90 days. Review the next time and maximum number of checks, then confirm. The initial read establishes which messages are already there.

Gizmo reads headers and compares message identifiers locally, without calling a model or changing mail. It ignores drafts, sent copies and messages from your own address. Each successful check updates **Last checked**. An incoming reply or the deadline ends the watch. The final report links to the thread when available. Only the chosen event or a problem sends a notification.

Checks need scheduling on and the computer awake. **Pause** keeps the history. On resume Gizmo can still recognize a reply received during the pause. **Cancel watch** stops checks and removes the watch. If a deadline was missed, Gizmo reports the delay and the last successful check. After a temporary connection failure, Gizmo tries again at the next scheduled check, up to the deadline. Three consecutive failures, lost access, an incomplete thread or a failed final check create a review item. Choose **Needs review → Open watch** to check the mailbox before resuming. A different sign-in requires a new watch, even when reconnecting the same Gmail address. Gizmo reports a gap if it cannot read the complete thread within the limit of 500 messages or five Outlook pages.

Version 6.4 can’t run tasks with a last day, event triggers, reply watches or read-only briefing follow-ups. If you edit the schedule there, check **Scheduled tasks** when you switch back. Gizmo restores a matching local copy paused or ended, with any previous **Run once in background** request cleared. Review the source, account or instructions before resuming. If the local copy or the original owner can’t be matched, recreate the missing task or watch. A switch back to 6.4 also interrupts monitoring until you return.

### When tasks run

The terminal and desktop app both run the scheduler. Turn off **Run scheduled tasks** in **Settings → Behavior** or set `SCHEDULER_ENABLED=0` to pause all schedules. **Run once in background** is unavailable while scheduling is off. You can still message your bots. After travel, calendar schedules follow your current time zone and skip any slot that has already run.

When you turn scheduling back on, **Resume from now** skips overdue runs and queued **Run once in background** requests. A missed one-time task stays paused. To catch up, choose **Review missed items** in the desktop app. Check the names and due times, then choose **Run listed tasks once**. A task that missed several intervals runs just once. A missed automatic run still expires after **Last day**. An individually paused task stays paused until you resume it in **Tasks**. Choose a new time or **Run once in background** for a one-time task whose time has passed.

Gizmo can check one reply watch or **Ping me** trigger while another task is running. Tasks that use a model, including **Run a task** triggers, still run one at a time. If a run starts at least 30 seconds after its scheduled time or **Run once in background** request, the activity log shows how long it waited. This includes time asleep or offline.

On Windows and macOS, installed copies of Gizmo start at sign-in in the notification area or menu bar. A startup block in Windows still applies. The desktop scheduler can use Gizmo’s browser and show notifications. The icon’s menu lets you open Gizmo, pause scheduling or quit.

On Windows and macOS, closing the window keeps Gizmo in the tray or menu bar when you have active or scheduled work and choose to keep working. **Quit** asks before interrupting a running chat or scheduled task. Open Gizmo from the tray icon, a shortcut or a notification to pick up where you left off.

In **Settings → Updates**, you choose when to restart while the window is open. If the window is hidden and both chats and scheduled tasks have been idle for two minutes, a downloaded update can restart Gizmo automatically in the tray.

On Linux, the background scheduler starts at sign-in through `~/.config/autostart/edith-scheduler.desktop`. Closing the window lets an active scheduled run finish in its current process, even if it is the last run. The background scheduler takes over the next runs.

`npm start scheduler` runs the same scheduler by hand. A lock prevents a second active runner. After a crash, Gizmo clears a stale lock automatically. If it can verify that a task process is still running, it waits for that process to exit. A saved process ID alone cannot hold up scheduling or cause Gizmo to stop another program. Gizmo recovers any saved result or marks the run interrupted. It never repeats that slot automatically. Check what the task changed before running it again. A missed job may run at startup.

An unattended run may take as long as a request's time budget (`REQUEST_DEADLINE_MS`, 30 minutes unless changed), plus 5 minutes in which a step still running is stopped, plus 2 minutes to save its conversation and write its report: 37 minutes by default, and never less than 35. A run that reaches that limit stops itself a minute before, saves what it did, and reports "Timed out". A background scheduler started with `--detach` (the Windows sign-in entry did so before 27.1) is started again if it is killed or fails (at most 5 times an hour; each restart is in the event log as `scheduler_daemon_restart`), and an error inside it is logged without stopping it. After the computer wakes from sleep, a run that needs the model waits until the provider can be reached (a TCP connection to its address, nothing sent), for up to 15 minutes, before it starts; the slot is kept while it waits, so it runs once. While it waits, its task row (and `/schedule list`) says "Waiting for the network". **Run once in background** skips that network check. If the provider is unreachable, the run reports the network error right away.

### What a run can do

Each scheduled task runs in a separate process in its working folder. If a timed task’s folder has been renamed, deleted or disconnected, Gizmo reports a failure and sends a notification. The task has no clipboard access and cannot ask questions or control desktop apps. The desktop app can give it separate tabs in Gizmo’s browser, even from the tray. The terminal and Linux background scheduler have no browser access.

### Approvals

Gizmo works on its own. An unattended task skips any step that requires approval and reports it. This includes Administrator actions, commands that need review and Microsoft 365 changes such as sending a message. Your [approval rules](approvals.md#approval-rules) still apply.

Older tasks that required approval for changes keep that restriction when you edit the task. To see why the bot skipped a step, open the report or check **Last skipped step** in the task editor. Choose [**Review and edit in chat**](approvals.md#review-a-scheduled-run) to prepare a follow-up with the same bot. Opening the draft leaves the schedule and the completed work alone.

Task notifications can include the outcome and up to 200 characters from the report. [Choose when to receive them](#compare-recurring-checks) for recurring tasks. If a task times out, crashes, fails to start or is interrupted, the scheduler records what happened and what to check. Gizmo keeps the five newest scheduled sessions per task and stores reports under `~/.orion/schedule-runs/<id>`.

## Working with a specialist

You can ask Gizmo, “Make a bot that checks the supplier portal every weekday at 9 and lists new orders.” Agree on the instructions and timing. Once the specialist has its own instructions, choose **⋯ → Run once in background** in the chat header to run them in the background. You can also ask Gizmo to start it or enter `/schedule run <id>`.

### Mission and notebook

A specialist starts with the instructions you give it and keeps a notebook of useful steps, pitfalls, corrections and where its work left off. Its scheduled work starts with those instructions, the notebook and the last three results. The bot can save up to 8,000 characters in the notebook. Gizmo refuses text that looks like a password, token or key.

Right-click a specialist and choose **Notebook** to read or edit it. If the notebook changes while the bot is working, Gizmo refuses to replace your edits so the bot can merge its notes. **Undo last change** restores the previous version. **Versions** shows what changed and lets you restore an older version. Gizmo keeps 30 versions in `~/.orion/bots/<id>.history` until you delete the bot.

### Messaging a specialist

Ask the bot what it found, tell it what to do differently or have it work while you watch. Each message gives the bot its mission, notebook, schedule and recent reports, including up to 12,000 characters of the newest one. Gizmo marks shortened reports. Open **Recent reports** in **Tasks** to read the full text while the run is still in history, even if it has no saved conversation.

“Skip newsletters from now on” can update the notebook. “Run every weekday at 9 instead” can change the schedule. Unattended runs start from the mission and notebook, so corrections need to reach the notebook.

To teach the bot, ask it to follow its instructions with you watching. Answer its questions and correct anything it should do differently. You can also tell Gizmo, “Tell the inbox bot to skip newsletters.” The usual approval rules apply to notebook edits in chat.

To start fresh with the same specialist, select **New conversation** (the pencil). The bot saves its messages in History and keeps its working folder, tabs, instructions, notebook and scheduled tasks. To keep the messages in view too, choose **⋯ → Start a new task in this conversation**. **End session** closes a specialist’s chat while keeping its messages. Opening that bot again picks up where you left off, even after a restart. Gizmo protects its latest conversation from automatic cleanup.

### Finding earlier work

Select the bot’s name above the conversation. In **Activity → Scheduled tasks**, select a task to read its results, newest first. Choose **Show older results** for earlier runs. Gizmo keeps the last 50 reports per task. The gear opens the task’s settings. A notification opens the report it came from. You can also find it under **History → Reports**.

The **New** badge clears when the latest report appears. Opening task settings, reading an older report or failing to load a report leaves the badge alone. A failure stays in **Needs review** until you acknowledge it. Reading a report leaves the task’s comparison history unchanged.

Scheduled reports stay out of the conversation. You can ask the same bot, “Which supplier had the lowest price last Thursday?” When it checks a saved report, select the task name under its answer to see the original. **Older** and **Newer** move through that task’s reports. Your draft stays in the conversation.

To search saved conversations and scheduled work yourself, open **History** in the bot’s header. Choose **All bots** to look across specialists. Each result names its owner.

Gizmo and each specialist can still recall their own conversations and scheduled work. The **History** button in the header searches both. A specialist with instructions that only run on demand still reports back in chat when you choose **Run once in background**.

### Learning from messages

Each exchange with a specialist is queued in `~/.orion/bots/<id>.chat.json` (the last 12, each side cut to 1500 characters, with anything that looks like a credential redacted). Once the bot has been quiet for 90 seconds, one background model request reads the queue against the notebook and answers either NO CHANGE or with the complete updated notebook. An update is checked like any notebook write, keeps the previous version, and shows in its messages as "<bot> updated its notebook: ..." with View and Undo. Undo puts back the notebook that update replaced (an empty one, for a bot's first lesson); once the notebook has changed again it is refused, and you can review earlier versions under **Notebook → Versions**.

Each review uses one request from the shared [daily learning limit](configuration.md#learning_daily_limit). In **Suggest** mode, open the bot’s **Skills** page to approve or reject the complete proposed notebook. If the notebook changes before you approve, Gizmo keeps the newer notes. Turning learning off stops reviews and leaves messages queued, even when a reply is on its way.

The review is told to keep only what should change future runs (corrections, preferences, what to skip, where things are) and to ignore small talk and one-off requests. It never runs alongside a turn of that chat, never replaces a notebook that changed while it worked, and skips a turn in which the bot already saved its notebook. Whatever is still queued when an unattended run starts is included in that run's first message, so the run follows it and records it when it rewrites the notebook. The queue is cleared once the run has done so.

### How scheduled work is stored

When a specialist runs its own instructions on a schedule, it uses the same process isolation, approvals and notifications as other tasks. Gizmo keeps the five newest sessions for those instructions and stores reports in `~/.orion/schedule-runs/<id>`. Unattended tasks cannot create, change, run or delete bots. A specialist can update its own notebook. Subagents cannot manage bots.

For compatibility, each specialist has a profile in `~/.orion/schedule.json` with kind `bot`. Its additional tasks are stored under the profile. Earlier releases can still use the original profile and skip those additional tasks.
