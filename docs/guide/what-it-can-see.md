# What Gizmo can and cannot see

Gizmo works on this computer with your account. It sees what a task needs, when the task needs it, and every step appears in the bot's reply.

## What it can see

- **Files** include attachments, files in the working folder and other files the bot can access under your account. Set approval rules for changes you want to review.
- **Its own browser**: the pages it opens in the Browser panel. It does not see your other browsers, their tabs or their sign-ins.
- **The clipboard**: in the desktop app, when a task reads or writes it.
- **Microsoft 365**: your mail, calendar, contacts, To Do and OneDrive, only after you sign in.
- Each bot can recall its own saved conversations and scheduled work. Right-click it in the sidebar and choose **Memory** to review what it remembers.

## What it cannot see

- **Your screen and other apps.** Gizmo does not take screenshots of your screen, and does not click or type in other programs.
- **Passwords and stored sign-ins.** It never reads its browser's cookies or stored site data, or what is typed in a password field. Microsoft 365 sign-ins and saved keys never reach the model or the window.
- **Another session's browser tabs.** Each session has its own tabs. A bot and its tasks use the same website sign-ins. Bots that share a browser profile also share those sign-ins and history.

## When you invite a bot

An **@mention** in a new message invites a bot or a group to a board for that request. Grouping bots in the sidebar alone shares nothing. Check the names above the message before sending.

On a new assignment, a bot can propose a specialist even without an **@mention**. Gizmo compares your message with public specialties on this computer and checks the name and instructions locally for a blank role. A suggestion can show matching words from your message. It leaves out the specialists’ instructions and notebooks. By default, Gizmo shows you the question and asks before sharing with a new guest. If you choose **Always allow for all bots**, bots can invite others on future assignments without asking. Remove **Bot invitations** in **Settings → Permissions** to be asked again.

Each guest sees your message, its own instructions and notebook, and posts on this board. Guests can read public pages and connected Microsoft 365 data. They use your configured model service, just as the lead bot does.

For an edit, check the lead and the names above the message. When you continue with the writers, only those guests receive the edit, even with automatic invitations on. Use **×** to work with your current bot alone. Gizmo can keep a contributor’s work and original shared request with the conversation. A returning bot gets its own part. If a revision fails, “Try again” in that chat can give the same bot the edit it was asked to make.

To continue from another open chat, choose the reply yourself. For a direct chat, only the specialist’s last piece of work goes back to that specialist. Gizmo skips a brief exchange of thanks or an unanswered request. Other chat history, browser hand-backs and attachments stay in their original chat.

## What leaves this computer

- **To the AI model services you connected** in Settings, AI model: your messages, and what Gizmo reads to answer them (file contents, page text, search results, the results of its steps). Nothing goes to a model service you did not connect.
- **To the web**: searches go to the search service in Settings, Extensions, and pages are fetched from their sites.
- **To Microsoft**, when you use Microsoft 365.
- **To GitHub**, when GitHub CLI checks or changes your sign-in, when a bot uses GitHub, or when you open the pstack catalog or preview a workflow. The catalog and preview requests use public links without your GitHub credentials.
- **To Gizmo’s feedback service**, only when you approve a [public bug report or feature request](when-something-goes-wrong.md#report-a-bug-or-suggest-a-feature). It receives the selected choices, Gizmo release, a checksum of the preview and, for a bug, the technical facts shown in it. The service posts the title and body through its own GitHub App. Like any website, the hosting provider handles connection information such as your IP address. The report excludes it.

What stays here: your conversations, memories, skills, bots, browser sign-ins and keys, all in Gizmo's data folder. Dictation turns speech into text on this computer, and the audio never leaves it. Logs and debug packs stay on this computer and leave out conversation and page content, keys and passwords. Gizmo sends no usage statistics. It also connects to check for and download updates, list provider models and download the dictation model when you request it.

The full list of what Gizmo keeps is in [Where Gizmo keeps things](../files.md).
