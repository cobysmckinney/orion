# Bots and scheduled tasks

**Gizmo** is your main bot. Pick it in the sidebar and send a message. Every bot has its own conversations, personal skills and memory. You can use a bot whenever you like, with or without a schedule.

## When a bot messages you first

Automatic follow-ups are on by default. No trigger or schedule is needed. For example, if a venue is holding a date until Friday, a bot can decide to check back on Thursday. If you tell it the booking is settled in the meantime, the old check is dropped. A specialist with a new assignment can also start its first conversation by asking for a missing decision.

While the desktop app is running, including in the tray, an idle bot can use a short model request to decide whether to do some work, speak up, wait for a better time or stay quiet. A later check looks at the situation again. The bot posts in its own chat. Reply there to continue. Your current chat and unsent draft stay where they are.

- A bot can consider its latest exchange, assignment and notebook, names of new files directly in its separate working folder, and the name and status of a task that still needs review an hour later. The decision uses no tools. It skips shared folders, file contents, saved reports and mailboxes.
- These checks use your configured model and can incur usage charges. All bots together get up to 16 checks and four follow-ups in 24 hours. Each bot can send at most two, at least four hours apart. Automatic work counts toward these limits. A bot can choose to revisit something for up to 14 days.
- A due check can wait for a busy provider. Gizmo tries again when there’s room and checks for changes in the conversation and your settings before posting. Waiting uses none of the 16 checks. An interrupted request still counts.
- Choose a bot’s name above the chat and turn off **Activity → Automatic follow-ups** to mute it. Use **Settings → Behavior → Let bots message me first** for all bots. These choices leave your explicit schedules and triggers alone. Pausing scheduled tasks also pauses automatic follow-ups.
- **Settings → General → Bot notifications** controls desktop alerts. Follow-up alerts appear only while Gizmo is in the background, between 8 a.m. and 9 p.m. local time. The message itself stays in the chat.

## When a bot takes action on its own

Automatic actions are on by default. You don’t need to write a rule or message the bot first.

- **Drafts and checklists** use information the bot already has. For example, after you discuss a launch, Gizmo can put together a meeting agenda. Choose **Open in Files** in its chat to read it. A draft stays private until you share it.
- **Specialists** can start an on-demand assignment when you save new instructions or a relevant document arrives in their separate working folder. For example, a bot responsible for meeting notes can read newly arrived notes, create minutes in Word and keep a copy of the original. Choose **Open bot folder** under the report, then open **Work** to find the files. A scheduled mission keeps its own timing.

Automatic assignments use the saved notebook as read-only guidance. Queued chat messages stay separate. If you edit the notebook after the bot decides to start, Gizmo stops the old assignment before the next operation. Check any files the bot already saved in **Work**.

A specialist decides whether a new document needs work. For a task you want done every time, [set up a file trigger](#set-up-an-event-trigger) and choose **Run a task**. The bot’s automatic checks skip matching files, even when its rule is paused or set to **Ping me**. For example, a rule for `.pdf` handles incoming invoices while the bot can still consider a new spreadsheet on its own.

Both routes wait for a nonempty file with the same identity, size and file times across two checks. The specialist waits if its **Work** folder is blocked. Even an automatic message about a filename waits for a stable file. A long pause in a download can look like a finished file.

When you resume follow-ups, turn automatic actions back on or restore settings, bots or permission rules from a backup, the specialist skips files already present at its first folder check. This keeps a file that arrived during a pause from starting work later. You can still ask the bot to handle that file in chat.

A bot can check back later on one group of documents while it handles other arrivals. If its folder has more than 200 files at the top level, automatic file checks pause until the count falls back to 200 or fewer. The bot keeps pending checks for up to 14 days.

The bot can read up to 20 new text, Markdown, CSV, TSV, Word, Excel, PowerPoint or PDF files per run, each up to 16 MiB. It skips other file types. If a filename looks like it contains private information, Gizmo gives the model a label such as **Document 1.xlsx**. The name on your computer stays the same.

The bot can create and check up to five new files in **Work**. It can save text, Word, Excel and PowerPoint files or copy an incoming document. It cannot replace or delete existing files, run commands, use a browser or connected accounts, or send anything to someone else. Your approval rules still apply. Restricted bots can only send follow-ups.

All bots together can start up to two automatic actions in 24 hours, at most one per bot. A specialist run can use additional model requests and send the relevant document text to your configured model. If you start chatting just as a draft is saved, Gizmo can show you the file when the chat is idle again. If Gizmo can’t confirm how an action ended, it won’t repeat that action automatically.

For messages only, turn off **Activity → Automatic actions** for one bot or **Settings → Behavior → Let bots take action on their own** for all bots. Turning follow-ups off also pauses automatic actions.

## Create a specialist

1. Choose **New bot** (Ctrl+N) and enter a name. To give it a job now, choose **Add instructions**. Enter an optional public **Specialty** to help others find it. Gizmo suggests a face that’s easy to tell apart from your other bots. Choose a shape and color, or select the face to preview expressions.
2. Select **Create bot** to start messaging. A new specialist works on demand with a separate working folder and browser profile. To change either, open **Bot settings → Computer**.
3. In **Bot settings → Profile**, write instructions or choose **Inbox**, **Writing**, **Research** or **Briefing**. Try different templates without changing the name or face. Each keeps your edits until you leave settings. Choose **Custom** to return to your own instructions, then **Save changes**. Settings stay open so you can finish drafts on the other tabs. Save each draft before you leave.

Closing the creation dialog with **×** or Escape keeps the draft in this window. If a bot needs your approval, choose **View request** to check it without losing your draft. Reopen **New bot** to resume. **Start over** clears the draft. **Cancel** clears it and closes the dialog.

The **Briefing** template works on demand. Select **Set up a daily brief** to schedule a separate [Daily brief](#set-up-a-daily-brief) task. Choose Microsoft 365 or Google Workspace and check the next local run before you save.

Try a suggestion under the message box to get started. For example, **Compare sources** helps you ask Research a question. Choose another suggestion to replace it. Gizmo keeps what you typed and waits for you to send the message.

Pick a bot in the sidebar to open its chat. Right-click its name or point to it and select **⋯**. Choose **Bot settings**, **Scheduled tasks**, **Skills**, **Memory** or **Computer** to make changes for that bot.

In **Bot settings**, you can switch between **Profile**, **Skills**, **Memory** and the other tabs without losing unfinished edits. Save your changes before leaving the settings page or switching bots.

Specialists also have **Duplicate bot** and **Delete**. A copy starts with the same profile instructions, specialty and appearance and a fresh notebook, personal skills and memory. Messages, trackers and scheduled tasks stay with the original bot.

## Keep a tracker across chats

Open **Bot settings → Trackers**, or select the bot’s name above the chat and choose **Library → Trackers**. The table stays on this computer with that bot. When the bot reads it, your configured AI provider can see the results. Leave out passwords and other secrets.

1. Choose **Blank tracker** and name the columns, or **Review CSV** to check the file, row count and sample. Choose **Text**, **Number** or **Date** for each column. Use text for IDs with leading zeros and YYYY-MM-DD for dates. Import copies the entire CSV and leaves the original alone.
2. Use **Add row** or **Edit**. Each row has a permanent number and a version. If two items have the same name, use the row number or a column such as Loan ID to tell them apart. You can also ask the bot to propose a change. Check the row and the old and new values before allowing it. An edit starts no scheduled work.
3. To count equipment on loan, set **Filter by** to Status, enter On loan in **Equals**, choose Team in **Group by** and Units in **Sum**, then select **Apply**. Counts and sums cover every matching row, even with one row per page. Text matches exactly. Blank numbers contribute zero.

Use **Refresh** to see changes from another chat. A stale edit stops with a conflict. Check the updated row before trying again. **Undo** reverses the latest addition or edit, up to 20 changes per tracker. **Export all rows** writes a new CSV including rows outside the filter. Text that could run as a spreadsheet formula gets a leading apostrophe.

Each bot can keep up to 32 trackers within 8 MiB including history and retry records. Each tracker holds up to 10,000 rows and 32 columns, with up to 8,000 characters per cell. Numbers can have up to 18 digits before the decimal point and nine after it.

## Find a bot by specialty

Gizmo and every specialist read the same roster at the start of each message and scheduled run. When you add, rename or delete a bot, even an open chat gets the change on the next message. Try asking “Who can compare these quotes?” or type `@quotes` and choose a bot from the suggestions.

In **Bot settings → Profile**, enter a **Specialty** such as **Supplier invoices and payments**. All bots see the label, so leave out private details. Your wording stays in place when you change the instructions. Clear it to use a matching template label or a previous suggestion for the same instructions.

Built-in templates have ready-made labels and the default bot offers **General help**. A custom bot can have a blank specialty. Gizmo still shows its name and @handle. Saving or reopening the app leaves it blank.

To request a label, choose **Suggest a specialty on this save** or ask for a suggestion in chat. Your AI provider gets one request based on the saved instructions. This can count toward usage or cost. Gizmo filters common private details but may miss names. Avoid this option for sensitive instructions. The public label appears in the roster when ready and lasts until the instructions change. A manual edit takes priority. The roster leaves out instructions, notebooks, chats and reports.

In **Bot settings → Profile → What this bot can contribute**, describe the inputs the bot can supply, what it returns, the checks it can perform and its limits. For example, a buyer might supply base prices and check quantities but have no access to delivery terms. These optional details are public to other bots. Keep customer names, account details and instructions out. The lead can use them to find help for the current request before inviting anyone. Editing them grants no access.

Pausing a schedule leaves the bot available for messages. You can [invite bots](#invite-bots-to-a-message) directly or let a bot propose a guest. Only you can invite a group. Guests see the specialties of the bots on that board.

## Group bots in the sidebar

Choose **New group** in the expanded sidebar and name it, for example **Admin Team**. Select up to four bots or create the group empty and drag bots onto its name. You can include Gizmo. Each bot has one place in the sidebar, so dragging it to a second group moves it there.

Select a group’s name to collapse or expand it. Use the pencil beside the name to rename the group, change its members or delete it. You can also drag a member to **Move out of group**. Removing a bot from a group or deleting a group leaves the bots, chats and schedules intact.

If a member is unavailable, Gizmo keeps its place and pauses group invitations. Wait for it to return or uncheck it in **Edit group** before sending. Deleting a bot in the sidebar, a desktop chat or **Bot settings** removes its pin and group membership.

Type **@** in any bot’s message box and choose **Admin Team**. Try “@Admin-Team check this week’s deadlines and suggest what to do first.” You can also type `@Admin Team`. If two groups share a first word, the longest complete name wins. If a bot already uses `@Admin`, use `@Admin-Team`. The group editor shows the exact handle, including a `~group` suffix if a bot has the same name as the group.

## Invite bots to a message

Keep the bots you talk to most at the top of the sidebar. Right-click a bot and choose **Pin bot**. You can pin up to three, including Gizmo. You can still message any specialist directly.

Start with Gizmo or any specialist and ask for what you need. For example, ask “When is the supplier invoice due?” Gizmo compares your message with the public specialties on this computer. For a blank specialty it checks the bot’s name and instructions locally. An invitation can show which words matched. The lead can answer routine questions directly or invite someone whose expertise would help. You can also ask it to work alone.

To pick the guests yourself, try “@Inbox find the latest quote. @Research check the warranty. Write a recommendation.”

To ask everyone, open the **@** menu and choose **Invite everyone**. The command shows the count and names. Check the recipients above your message before sending. It includes every other bot, even if you have more than four. In a specialist’s chat, that includes Gizmo.

You can also type `@All` in full. If a bot or saved group already uses the name All, it keeps its handle. Type `@All~everyone` to reach everyone in that case. The broadcast never appears in name suggestions.

If you type the start of a name like **All Sales & Ops**, Gizmo pauses sending at `@All Sales`. Pick the bot or group from the menu to use its exact handle, or put a comma after `@All` to address everyone. A complete group mention like `@All Hands` still goes to that group.

1. Type **@** or select **@** and **Invite someone** in the message box. Start typing a name. Pick a bot or group with the arrow keys and Enter or Tab. Escape closes the list.
2. Check the names above the message. You can invite up to four guests individually or in groups. At the limit, open **@** to replace one name or switch to a saved group. The current bot leads the discussion. Mentioning a group member separately still invites that bot only once. Use **×** to remove a mention. To write a handle as plain text, put a backslash before it, as in `\@Inbox`.
3. Send the message. The invited bots can read connected sources, post findings and ask each other for a follow-up. The bot you started with combines their work into one answer and handles any changes under your usual approval rules. Open the steps beside the reply to read the board.

The lead bot and guests in their first post can ask a specialist to help with a part of the task. For example, Inbox might ask “@Calendar, is Tuesday at noon free?” Only the first handle at the start of a bot’s post can invite someone. You choose groups yourself.

By default, Gizmo shows you who would join and the question. Choose **Allow once** for this request or **Don’t allow** to continue without that guest. To skip future prompts, choose **Always allow… → Always allow for all bots**. After the guest replies successfully, lead bots and guests can invite other bots automatically in any desktop chat, including bots you create later. To ask again, open **Settings → Rules** and remove **Bot invitations**. Blocks and required reviews still apply.

Guests see your message and the board posts. Each guest uses its own instructions and notebook. It can use read-only web search, public pages and Microsoft 365 where connected. It cannot use your browser, change a file or send mail. The board runs inside Gizmo and uses your configured model service. Except when you choose **Invite everyone**, the four-guest limit includes bots added along the way. Each bot can contribute once and reply once. For example, Writing can ask Calendar for a date and use the answer to finish the email. Asking several bots can take more time and use more model requests.

## Revise work with the same bot

Ask your usual bot to draft an email, and let Writing help. Once the reply arrives, try “Make it warmer” or “Change the date to Friday.” Look for **With Writing** above your message. Send to have Writing revise its draft and your usual bot bring back the result. You can keep making changes there.

- Check the lead and the names above your message. For a joint draft, Gizmo suggests the writers together. A guest who only supplied a fact can still be chosen individually. When the writers are unclear, the lead handles the edit alone.
- Select the names above your message or **@** beside it. Choose a previous contribution, **Invite someone** or **Current bot only**. You can also type an @mention directly. An edit goes only to the lead and the guests shown. **×** removes the suggested writers. **Allow suggestions** restores your usual invitation rules.
- To move work between chats, choose a contribution from another open chat or select a specialist’s last direct reply. If the reply changes or a writer becomes unavailable, choose again. For an unsent message, choose **Restore** to recover your draft and files.
- For less obvious edits your lead can propose bringing back the previous contributor. The usual invitation rules apply.

Gizmo remembers who contributed to the latest work. A quick “Thank you” keeps the draft available, even in a direct chat. If the writer can’t finish a revision, type “Try again” or choose **Continue** in the same chat. Gizmo checks invitation permissions again. A retry goes to the bots you asked for that change. If they were revising a draft together, they start from the last version they completed together.

After a broadcast to more than four contributors, Gizmo can suggest the author of a draft used in the reply. Choose **Invite everyone** again to share another message with everyone.

A returning bot gets its own work and the original request you shared with it, when available. Other history, files and browser notes stay in their chat. A new topic replaces the previous work. **New conversation** and `/task new` clear the selection.

When you invite everyone or fill all four places, Gizmo checks for room to combine the replies before sending any invitations. It may share shorter excerpts between bots or skip follow-up questions. The original posts stay visible in the steps. If the model can’t fit a short contribution from everyone, Gizmo asks you to shorten the request or start a new chat.

**Stop** cancels the whole request. An update while the bot is working closes outstanding invitations. When you choose to work with the current bot alone, its reply stays in that chat. Slash commands and scheduled tasks cannot start a new board. A manual `/continue` without extra text or files can resume a failed revision with the same contributors.

## Assign duties to a group

Mention a sidebar group and choose **Assign duties** above the message box. For a supplier comparison, you might ask @Inbox to find the base prices and @Research to check delivery fees. Leave a field blank to let that guest choose its part. Choose **Apply to message** and review who will see it before sending. All the invited bots can see the duties. Guests can only read.

Two bots can check the same claim. Enter both duties and select **Review independently before comparing findings**. Each reviewer gets the assignment and questions directed to it, with other initial assessments held back for comparison. The lead can ask for a missing fact, check conflicting sources and return an edit to its author. You can also ask the lead to “work alone” in a message without mentions.

For a price comparison, ask for labelled quotes with quantities, currency, dates and delivery terms. Gizmo can check the arithmetic on simple reported prices. A $95 quote plus $18 mandatory delivery costs $113, so a $106 delivered offer is cheaper. If delivery is unknown, the comparison should say which terms are missing. Check the original quotes before ordering. The arithmetic alone can’t verify a source or authorize a purchase.

You can skip this step. Removing the group clears its duties even if you still mention those people individually. **@All** and individual mentions alone don’t select a group.

If the split worked well, open **Reply actions → Save workflow** on the completed reply while it’s current. Choose **Group duties**, review the names and assignments, give the split a name and choose **Save duties**. To reuse it, invite the same group from the same bot and open **Assign duties → Saved duties for this bot**. Choose **Use**, make any changes for this message and apply them. **Forget** removes a saved split after confirmation. It’s safe to save different splits for different jobs. Each use needs a new invitation, with the current group and profiles. Turning learning off still allows one-time assignments and forgetting.

### Repeat a group workflow

On a successful group reply, open **Reply actions → Save workflow → Group workflow** while the reply is current. Check the owners, their duties, when to use it, the required inputs, steps, result, verification and fallback. Choose **Preview procedure**, read the changes and **Approve and save**. You can also save a procedure after inviting a named group without assigning duties. In that case, start from the contributors’ public descriptions.

In a new message to the same lead, include the saved phrase or name and ask to work as before. For example, “Compare the supplier quotes the way we did last time.” A single matching workflow can guide the lead before it invites anyone. You still control invitations. To share the checklist with the original group yourself, mention the group and select the saved plan in **Assign duties**. Changing a duty there applies a one-time split.

Open **Skills** for that lead and expand a name under **Group workflows** to read, edit or forget a plan. **Draft scheduled task** copies the checklist to a separate editor. Review its instructions, supply current inputs and choose when to run it. No invitation, prior approval or access to another bot’s notebook carries over. A changed group or profile can make a plan unavailable. If you dispute the result, save a fresh plan from the corrected work.

### Earlier agreements

Gizmo no longer starts idle conversations, reserves learning requests for them or gives bots roles from an earlier agreement. Open **Settings → Data and transfer → Earlier bot agreements** to inspect saved or suggested roles from an older version. A substitute name protects sensitive or missing profiles. Choose **Forget pair** and confirm to remove only that pair’s roles and history. This also works with learning off.

## Customize a face

Select the avatar beside the bot’s name above its messages. This works for Gizmo and specialists.

- Choose a starting shape. The **sliders** in the last tile open **Custom shape**. Adjust width, roundness, taper, slant or tilt. **Reset** restores the selected base shape.
- Pick one of the 12 colors. The bot’s color accents the send button, links and other controls only in its chat. Gizmo adjusts the accent for contrast in light and dark themes. A custom color saved in an earlier version stays on the bot until you pick a different color.
- Select **Use shape** to keep the edit in the preview. **Play all** shows the five activities. Select an activity again to see another reaction, such as a wink or a little bow for **Done**.
- Select **Use this look** to apply the changes. When creating or editing a profile, save the profile to finish.

For still faces, turn off **Animate bot avatars** in Settings, General, Appearance. Gizmo also follows your computer’s reduced motion preference.

## Local computers

New specialists start with a separate working folder and browser profile. Older bots keep their previous settings. Right-click the bot in the sidebar and choose **Computer** to change either setting. The bot and its scheduled tasks use the same computer.

- **Working folder** is where the bot starts work. **Open folder** shows its files. Browser downloads go in a Downloads subfolder. If you pick a different folder for your current session, that choice takes precedence for messages. Clear it to use the bot's folder again. Scheduled tasks keep their usual working folder. If a separate folder goes missing, restore it or use **Computer** → **Create folder** to create an empty replacement. Gizmo leaves existing files and links alone.
- **Browser profile** keeps website sign-ins and browsing history together. Open **Browser** while messaging the bot to sign in yourself. Sharing Gizmo's profile gives this bot and its tasks access to the same signed-in sites as Gizmo and any other bots using that profile. Bookmarks are shared by everyone. Each task gets fresh tabs and closes them when it finishes.
- **Permissions** come from the user account running Gizmo. These settings organize files and website sessions. All bots still run on your device and can access files allowed by your account and Gizmo's tools. They share system resources and connections. Each bot keeps its own personal skills and memories.

Finish any work in progress before switching. Saving closes the bot's tabs and stops its active browser downloads. Switching back restores its previous folder and browser profile. Renaming or deleting the bot leaves its files in place. Clearing data in a shared profile signs out everyone using it.

To remove a specialist, right-click it in the sidebar and choose **Delete**. You can also choose **Delete bot** in **Bot settings**. Expand **Review tasks** to check what will be removed, then choose **Delete bot** to confirm. If the task list changes during review, Gizmo stops the deletion and refreshes the list.

Finish or remove tasks in the specialist’s **Task queue** before deleting it, including tasks held after a restart. Deleting the specialist stops its work and removes its scheduled tasks, notebook, personal skills, memories, trackers and reports. Saved messages and files stay on your computer. If the bot has used a separate browser profile, you can also clear that profile’s sign-ins, cache and browsing history. Other bots’ shared sign-ins stay in place.

## Scheduled tasks

Right-click the bot that should do the work and choose **Scheduled tasks → New task**. Give it a name, instructions and timing. You can also select the bot’s name above its messages and use **+** beside **Scheduled tasks** on the **Activity** tab. Older standalone tasks appear under Gizmo.

To repeat something you already asked, point to the completed reply or move keyboard focus to its controls. Open **Reply actions → Repeat on a schedule**. Check the bot, edit the original request and pick a time. Chat history, files, invitations and approvals stay in the chat. Replace references like “this spreadsheet” with details the bot can use each time. The editor flags likely missing context and asks you to confirm it. Review the suggested sources and **Approvals and timing** before saving. **Cancel** discards the draft. Saving schedules the first run for the previewed time.

One research bot can check for new publications on Mondays and compare prices every morning. Each task has its own instructions and timing. Both use the bot’s working folder, personal skills, memory and notebook. Pausing one task leaves the other alone.

Choose **Schedule the bot’s own instructions** to run the whole mission on a schedule. **Remove schedule** stops that schedule and leaves the bot and its other tasks in place.

You can also ask your bot, “Every weekday at 8, summarize my unread email.” Gizmo uses `schedule_task`. Schedules use local time. You can use cron (`0 8 * * 1-5`), an interval (`every 2h`) or a single time (`at 2027-06-15 09:00`). Repeating schedules leave at least five minutes between automatic starts, even after catching up on a missed run. **Run now** can start sooner. The next automatic run of a repeating task still waits at least five minutes.

For a repeating task, choose **Last day** or ask “Check the delivery every weekday at 9 through Friday.” The preview shows the local time zone and up to three eligible starts. Friday is included. After Friday on this computer’s clock, even a missed run or one waiting for the network stays skipped. A run already in progress can finish. Calendar times follow the local clock when you travel. Intervals count elapsed time and still respect the local last day.

After the last eligible start, the task shows **Ended** and its reports stay in **Activity**. **Run now** runs it once. To restart it, edit **Last day**, check the new times and save. Clear the field for an ongoing schedule. An intentionally paused task stays paused when you edit the date. In chat, review the times before approving. The tools use `last_day` in `YYYY-MM-DD` format, or `none` to remove it on an edit.

Gizmo saves each schedule and its workspace in `~/.orion/schedule.json` and keeps a backup in `schedule.json.bak`. If the file becomes unreadable, Gizmo sets it aside as `schedule.json.unreadable-<time>`, restores the last good copy when available and shows a notice in the bot’s task settings.

The editor previews the next three times on this computer’s clock. It flags daylight saving changes and explains missed times and steps that need approval under **Approvals and timing**. **Run now** stays in the task’s row.

The editor suggests sources named in your instructions. “Check Gmail and Outlook Calendar” shows each separately. For “Check my inbox,” Gizmo leaves the source unknown. Use **Choose sources** to check a particular account, browser or working folder. Confirming that list only changes the preview. Name the sources in your instructions to tell the task which ones to use.

- **Available now** means you can use the source in chat. Check the reason shown before scheduling. Google Workspace and token-based apps need a saved connection, [access for this bot](connected-apps.md#choose-which-bots-can-use-an-account) and **Allow scheduled reads**.
- **Available on schedule** means local settings allow scheduled use. Rules and service permissions still apply to each read.
- **Needs setup** means a source is unavailable or Gizmo couldn’t check it. Choose its name to review the account without losing the draft, or **Open working folder** to inspect a folder that’s available. Choose **Recheck** after changing settings.

Only the desktop app provides a browser. A specialist’s separate browser keeps its own website sign-ins. Tasks run by the terminal or background scheduler can still use authorized accounts without a browser. The preview doesn’t test website sign-ins, contact providers, run a model or grant access.

Edit a task in place to keep its past reports. For a standalone Gizmo task, **Make this task a bot** creates a specialist with the same id, timing and past reports. This conversion is permanent. **Run now** starts a paused task once and leaves it paused. Removing a task in progress stops it without recording or announcing an outcome.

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

Choose **Tasks → Set up a daily brief** on any bot. Under **Required sources**, choose Microsoft 365 or Google Workspace. Check mail and calendar access separately for the selected suite, then review the next run before saving. For Google, [connect Gmail and Calendar](connected-apps.md#google-workspace) and turn on **Allow scheduled reads**.

The scheduled brief and its helpers can only read. Editing the prompt keeps that restriction. Gizmo records whether it checked mail and calendar. Missing or incomplete checks send the report to **Needs review** as **Partial** with a reason and a suggested fix. This includes results with unread pages. If there are too many results, narrow the date range and choose **Run now**.

Earlier daily brief templates continue to use Microsoft 365 until you switch them. Keep the suggested headings for an interactive list.

Read the source and check time beside each item. **Could not check** lists gaps the bot found. **Show draft** reveals suggested wording to copy or revise. **Draft a reply** prepares a request in the message box. Neither action writes to your mailbox.

Choose **Dismiss** to hide an item or open **Resolve, snooze or follow up** for more choices.

- **Resolve** marks the item handled in Gizmo. You can **Undo** a decision from the brief.
- **Later today** snoozes the item for three hours or until midnight, whichever comes first. **Tomorrow** and a date you choose bring it back at 8 a.m. local time.
- **Follow up** opens a read-only task draft for the same bot, initially set for 9 a.m. tomorrow. Check the instructions and timing, then save or cancel. An older release that can’t enforce this restriction won’t run the follow-up.

These decisions stay on this computer and leave the mailbox and calendar alone. Gizmo remembers the same item across briefs, even if the check time changes. An updated item, such as a meeting at a different time, reappears. The decision list stores fingerprints and status, without copying the item text, source links or drafts.

### Set up an event trigger

For a specific rule, choose **New event trigger** in **Bot settings → Tasks**. You can also open **Activity** above the chat, or ask the bot, “Ping me whenever a PDF arrives in my Invoices folder.” In chat, review the bot, source and response before approving.

Choose what counts as an event.

- **New file in a folder** watches for new filenames directly in the selected folder. Set **Filename ends with** to `.pdf` to watch just PDFs. Edits to an existing filename don’t count. Gizmo skips subfolders, links, dotfiles and common temporary files. It checks after a folder change and rescans every five minutes.
- **New Outlook email** and **New Gmail message** check the saved account’s Inbox every 5, 15, 30 or 60 minutes. [Connect the account](#watch-for-an-outlook-or-gmail-reply) first. You can match an exact **From** address, part of a subject, or both. Matching ignores case. The check reads headers only. A sender address alone doesn’t establish who sent a message.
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

In **Tasks**, expand the trigger to see **Last checked**, **Last match** and any files waiting at the last check. **Pause** stops future checks. A run already under way can finish. To change the source or instructions, create a new trigger. Deleting the old trigger removes its saved reports. There’s no **Run now** for a trigger.

Pausing a trigger in **Tasks** and pausing all scheduling in **Settings → Behavior** or the tray give you the same choice when you resume. If both are paused, the last switch you turn back on decides what happens. Closing Gizmo without pausing still lets it pick up new matches when it restarts.

- **Resume from now** is the default. It skips matches already waiting, including files still copying. New arrivals after you confirm count even before the next check. The terminal commands `/schedule resume` and `/config SCHEDULER_ENABLED 1` also skip waiting matches.
- **Review missed items** lists matching filenames, mail headers, Linear issue keys and statuses, or task outcomes before you include them. For example, if one invoice arrived, check its name and folder, then choose **Include listed files** to let the saved task process it once it finishes copying. The task may create or change files. **Ping me** gives an alert instead. **Cancel** leaves work paused.
- If 21 invoices arrived, you can skip the batch or cancel and check the folder yourself. Gizmo won’t run a partial list. The same applies when Gizmo can’t check the full history. Triggers paused after a problem or recovered from an older version start fresh.

If a source is unavailable or a trigger is still writing files, pause that trigger in **Tasks** to resume other schedules. Reply watches keep their deadlines and still check for replies received during the pause.

If the inbox is temporarily unavailable, Gizmo tries again at the next interval, starting from the last successful check. Three failures in a row pause the trigger. An incomplete result or a change of account or permissions pauses it immediately.

Gizmo also pauses if more than 20 matches arrive in one check, a folder exceeds 5,000 entries or 1,000 matching files, or an inbox check exceeds 50 messages before filtering. Check for anything missed before resuming. If the folder or account changed, create a new trigger.

### Watch for an Outlook or Gmail reply

1. Save the connection on this computer under **Settings → Accounts**. For Outlook, sign in to [Microsoft 365](microsoft-365.md). For Gmail, [connect Google Workspace](connected-apps.md#google-workspace) with Gmail access and turn on **Allow scheduled reads**.
2. Choose **Tasks → Watch for a reply** or use that action on a brief. Pick **Outlook** or **Gmail**, check the account and select a conversation. Search by subject if needed. Outlook lists conversations from up to 50 messages and Gmail from up to 20. A matching brief link can highlight a conversation in the current results. Check the sender and subject before saving.
3. Choose **Reply received**, **Still waiting at deadline** or **Reply or deadline**. The last option alerts you once, whichever happens first. Set an interval from five minutes to one day and a local deadline within 90 days. Review the next time and maximum number of checks, then confirm. The initial read establishes which messages are already there.

Gizmo reads headers and compares message identifiers locally, without calling a model or changing mail. It ignores drafts, sent copies and messages from your own address. Each successful check updates **Last checked**. An incoming reply or the deadline ends the watch. The final report links to the thread when available. Only the chosen event or a problem sends a notification.

Checks need scheduling on and the computer awake. **Pause** keeps the history. On resume Gizmo can still recognize a reply received during the pause. **Cancel watch** stops checks and removes the watch. If a deadline was missed, Gizmo reports the delay and the last successful check. After a temporary connection failure, Gizmo tries again at the next scheduled check, up to the deadline. Three consecutive failures, lost access, an incomplete thread or a failed final check create a review item. Choose **Needs review → Open watch** to check the mailbox before resuming. A different sign-in requires a new watch, even when reconnecting the same Gmail address. Gizmo reports a gap if it cannot read the complete thread within the limit of 500 messages or five Outlook pages.

Version 6.4 can’t run tasks with a last day, event triggers, reply watches or read-only briefing follow-ups. If you edit the schedule there, check **Scheduled tasks** when you switch back. Gizmo restores a matching local copy paused or ended, with any previous **Run now** request cleared. Review the source, account or instructions before resuming. If the local copy or the original owner can’t be matched, recreate the missing task or watch. A switch back to 6.4 also interrupts monitoring until you return.

### When tasks run

The terminal and desktop app both run the scheduler. Turn off **Run scheduled tasks** in **Settings → Behavior** or set `SCHEDULER_ENABLED=0` to pause all schedules. **Run now** is unavailable while scheduling is off. You can still message your bots. After travel, calendar schedules follow your current time zone and skip any slot that has already run.

When you turn scheduling back on, **Resume from now** skips overdue runs and queued **Run now** requests. A missed one-time task stays paused. To catch up, choose **Review missed items** in the desktop app. Check the names and due times, then choose **Run listed tasks once**. A task that missed several intervals runs just once. A missed automatic run still expires after **Last day**. An individually paused task stays paused until you resume it in **Tasks**. Choose a new time or **Run now** for a one-time task whose time has passed.

Gizmo can check one reply watch or **Ping me** trigger while another task is running. Tasks that use a model, including **Run a task** triggers, still run one at a time. If a run starts at least 30 seconds after its scheduled time or **Run now** request, the activity log shows how long it waited. This includes time asleep or offline.

On Windows and macOS, installed copies of Gizmo start at sign-in in the notification area or menu bar. A startup block in Windows still applies. The desktop scheduler can use Gizmo’s browser and show notifications. The icon’s menu lets you open Gizmo, pause scheduling or quit.

On Windows and macOS, closing the window keeps Gizmo in the tray or menu bar when you have active or scheduled work and choose to keep working. **Quit** asks before interrupting a running chat or scheduled task. Open Gizmo from the tray icon, a shortcut or a notification to pick up where you left off.

In **Settings → Updates**, you choose when to restart while the window is open. If the window is hidden and both chats and scheduled tasks have been idle for two minutes, a downloaded update can restart Gizmo automatically in the tray.

On Linux, the background scheduler starts at sign-in through `~/.config/autostart/edith-scheduler.desktop`. Closing the window lets an active scheduled run finish in its current process, even if it is the last run. The background scheduler takes over the next runs.

`npm start scheduler` runs the same scheduler by hand. A lock prevents a second active runner. After a crash, Gizmo clears a stale lock automatically. If it can verify that a task process is still running, it waits for that process to exit. A saved process ID alone cannot hold up scheduling or cause Gizmo to stop another program. Gizmo recovers any saved result or marks the run interrupted. It never repeats that slot automatically. Check what the task changed before running it again. A missed job may run at startup.

An unattended run may take as long as a request's time budget (`REQUEST_DEADLINE_MS`, 30 minutes unless changed), plus 5 minutes in which a step still running is stopped, plus 2 minutes to save its conversation and write its report: 37 minutes by default, and never less than 35. A run that reaches that limit stops itself a minute before, saves what it did, and reports "Timed out". A background scheduler started with `--detach` (the Windows sign-in entry did so before 27.1) is started again if it is killed or fails (at most 5 times an hour; each restart is in the event log as `scheduler_daemon_restart`), and an error inside it is logged without stopping it. After the computer wakes from sleep, a run that needs the model waits until the provider can be reached (a TCP connection to its address, nothing sent), for up to 15 minutes, before it starts; the slot is kept while it waits, so it runs once. While it waits, its task row (and `/schedule list`) says "Waiting for the network". Run now never waits: you are watching, so the run starts at once and, if the provider cannot be reached, fails with the usual network error.

### What a run can do

Each scheduled task runs in a separate process in its working folder. If a timed task’s folder has been renamed, deleted or disconnected, Gizmo reports a failure and sends a notification. The task has no clipboard access and cannot ask questions or control desktop apps. The desktop app can give it separate tabs in Gizmo’s browser, even from the tray. The terminal and Linux background scheduler have no browser access.

### Approvals

Gizmo works on its own. An unattended task skips any step that requires approval and reports it. This includes Administrator actions, commands that need review and Microsoft 365 changes such as sending a message. Your [approval rules](approvals.md#approval-rules) still apply.

Older tasks that required approval for changes keep that restriction, even if you edit the task or convert it to a bot. You can ask the bot to complete a skipped step while you’re there to review it.

Task notifications can include the outcome and up to 200 characters from the report. [Choose when to receive them](#compare-recurring-checks) for recurring tasks. If a task times out, crashes, fails to start or is interrupted, the scheduler records what happened and what to check. Gizmo keeps the five newest scheduled sessions per task and stores reports under `~/.orion/schedule-runs/<id>`.

## Working with a specialist

You can ask Gizmo, “Make a bot that checks the supplier portal every weekday at 9 and lists new orders.” Agree on the instructions and timing. Once the specialist has its own instructions, choose **⋯ → Run instructions now** in the chat header to run them in the background. You can also ask Gizmo to start it or enter `/schedule run <id>`.

### Mission and notebook

Keep a specialist’s job in **Profile**, reusable procedures in **Skills** and progress in the task’s history. Each recurring task and scheduled mission keeps its own progress, including processed items and open work. Right-click any bot and choose **Memory** to review what it remembers.

- **Standing instructions** shows the bot’s notebook. Add a lasting preference or exclusion, such as “For North Star Ledger, skip canceled rows.” A specialist can use these notes in its chats and scheduled work. An automatic mission reads the same rules as the decision that started it. Editing the rules invalidates a pending decision. Gizmo’s own chats and scheduled tasks use its separate instructions, which you edit here.
- **Pending changes** lets you review proposed instructions and facts before they take effect. The bot’s **Skills** page lists the same proposals with its suggested skills. Compare the full replacement with the saved text. A proposal based on an older version cannot replace your edits.
- **Relevant facts** lets you add a fact and optionally give it a project, an app and a last day for recall. The bot can recall a few details that match the topic. For example, a fact about an invoice prefix for project North Star and app Ledger needs all three in the request or assignment. Words in standing instructions cannot supply missing names. Expired facts remain available for review and renewal.

**Undo last change** restores the preceding notebook. **Versions** shows what changed and lets you restore an older version. Gizmo keeps the latest 30 versions in `~/.orion/bots/<id>.history`. The notebook holds up to 8,000 characters. Gizmo refuses text that looks like a password, token or key.

### Messaging a specialist

Ask the bot what it found, tell it what to do differently or have it work while you watch. Each message gives the bot its mission, notebook, schedule and recent reports, including up to 12,000 characters of the newest one. Gizmo marks shortened reports. Open **Recent reports** in **Tasks** to read the full text while the run is still in history, even if it has no saved conversation.

“Skip newsletters from now on” can update the notebook. “Run every weekday at 9 instead” can change the schedule. Unattended runs start from the mission and notebook, so corrections need to reach the notebook.

To teach the bot, ask it to follow its instructions with you watching. Answer its questions and correct anything it should do differently. You can also tell Gizmo, “Tell the inbox bot to skip newsletters.” The usual approval rules apply to notebook edits in chat.

To start a fresh conversation with the same specialist, select the green checkmark beside **⋯**. The bot keeps its instructions, notebook and scheduled tasks. **End session** closes a specialist’s chat while keeping its messages. Opening that bot again picks up where you left off, even after a restart. Gizmo protects its latest conversation from automatic cleanup.

### Finding earlier work

Select the bot’s name above the conversation. In **Activity → Scheduled tasks**, select a task to read its results, newest first. Choose **Show older results** for earlier runs. Gizmo keeps the last 50 reports per task. The gear opens the task’s settings. A notification opens the task for you.

Scheduled reports stay out of the conversation. You can ask the same bot, “Which supplier had the lowest price last Thursday?” When it checks a saved report, select the task name under its answer to see the original. **Older** and **Newer** move through that task’s reports. Your draft stays in the conversation.

To search saved conversations and scheduled work yourself, open **History** in the bot’s header. Choose **All bots** to look across specialists. Each result names its owner.

Gizmo and each specialist can still recall their own conversations and scheduled work. The **History** button in the header searches both. A specialist with instructions that only run on demand still reports back in chat when you choose **Run instructions now**.

### Learning from messages

In **Auto** and **Suggest**, a specialist can review completed exchanges after 90 seconds of quiet. Gizmo keeps up to 12 pending entries in `~/.orion/bots/<id>.chat.json` with likely credentials redacted. A message longer than 3,000 characters keeps its start and its end, and the gap is marked. Replies are cut to 1,500 characters. When the list is full, the oldest entry goes first.

You can add directions while the bot works. The reviewer reads your messages in the order you sent them, and later words win. After “Always use an orange cover”, saying “Change it to green” or “Forget that rule” leaves no orange rule to save. “Always use a table for short lists” and “Always use a table for long lists” can both be saved. If the reviewer can’t tell which rule you changed, it’s told to leave the rules in question out.

The reviewer looks for lasting preferences and corrections and skips one-time requests. If Gizmo already offered your correction for approval, or the bot saved it, the reviewer sees it only to understand what changed. Messages such as “Don’t save this”, “Off the record”, “Keep this confidential” or “Leave your notebook alone” keep the whole exchange out.

If the list already holds messages when you ask Gizmo not to save something, stop a task or turn learning off, it adds only a note that you said something more. Your words stay out. The same happens if the task fails, pauses or never finishes. The reviewer is told to leave out any earlier rule you may have changed, and a change it proposes with such a note or gap always waits for your approval, even in **Auto**. Say a rule again if you still want it.

By default, review proposed standing instructions under **Memory → Pending changes** or on the bot’s **Skills** page, alongside its skill and memory suggestions. Explicitly choosing **Auto** lets the specialist save them with **View** and **Undo** in chat. Undo works while that change is current. Older versions stay available under **Memory → Standing instructions → Versions**.

Each review uses one request from the shared [daily learning limit](configuration.md#learning_daily_limit). A later edit takes precedence over a proposal. **Off** stops new reviews and keeps your words out of the queue. An exchange recorded while proposals needed review still needs it if you later switch to Auto or restart Gizmo.

Unattended runs never receive pending exchanges as instructions. They use the same learning preference for any new lesson. To give a specialist standing instructions yourself, edit them in **Memory** or ask it to save the change. Do this for a rule that names an email address, because Gizmo leaves personal details out of the review.

### How scheduled work is stored

When a specialist runs its own instructions on a schedule, it uses the same process isolation, approvals and notifications as other tasks. Gizmo keeps the five newest sessions for those instructions and stores reports in `~/.orion/schedule-runs/<id>`. Unattended tasks cannot create, change, run or delete bots. A specialist can propose or save lessons in its own notebook according to your learning preference. Subagents cannot manage bots.

For compatibility, each specialist has a profile in `~/.orion/schedule.json` with kind `bot`. Its additional tasks are stored under the profile. Earlier releases can still use the original profile and skip those additional tasks.
