<img align="right" src="src/desktop/icons/orion-mark.png" width="64" alt="">

# Gizmo

**A personal AI agent that runs on your computer.** Ask Gizmo to compare quotes, organize invoices, or flag emails that need a reply.

**[Try the demo](https://agent.ascii.computer/#demo)** · **[Install Gizmo](#install-gizmo)** · [First steps](docs/guide/getting-started.md)

<a href="https://agent.ascii.computer/#demo">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/gizmo-invoices-dark.png">
    <img src="docs/images/gizmo-invoices.png" alt="Try the Gizmo demo. The invoice chat shows October’s total and a breakdown by vendor.">
  </picture>
</a>

**Five invoices. One message.** Gizmo renames the PDFs by vendor and date. October’s total comes to **$12,480**.

Choose **Invoices** in the [demo](https://agent.ascii.computer/#demo) to replay the steps. The demo uses sample data and scripted replies. It can’t access your files or accounts.

## Let Gizmo Work

> We need 20 seats. Which quote has the lowest first-year cost, including setup fees?

Drop three quotes into chat. Gizmo can check each vendor’s terms in [its own browser](docs/guide/use-a-website.md) and put the comparison in an [Excel workbook](docs/guide/documents-and-files.md). Open it beside the conversation and ask, “What if we add five more seats?”

> @Inbox find the latest offer. @Writing draft a reply asking for a shorter contract.

Create [specialist bots](docs/bots-and-schedules.md#create-a-specialist) with their own instructions, skills, and memory. Invite them with **@** and get one answer back. When a task goes well, [save the workflow](docs/guide/teach-a-procedure.md) for next time.

> Every weekday at 7:30 AM, tell me which emails need a reply and when.

[Connect your inbox](docs/connected-apps.md) and give Gizmo a [morning routine](docs/guide/inbox-every-morning.md). Read each digest in **Activity** or ask in chat, “What did Finance need from me today?”

## How it works

<details open>
<summary>Which apps can I connect?</summary>

Open **Settings → Accounts** to connect Microsoft 365, Google Workspace, Slack, Notion, and [other apps](docs/connected-apps.md). Try asking, “Does the project brief in Notion match what we agreed on in #launch?”

</details>

<details>
<summary>Which AI models can I use?</summary>

Choose a cloud provider, run a local model with Ollama or LM Studio, or use an existing Codex or Claude Code sign-in. You can [switch models](docs/providers.md) in **Settings → AI model**.

</details>

<details>
<summary>What can I review before Gizmo acts?</summary>

Follow each step in chat. Gizmo asks before sending a Microsoft 365 email or running an administrator command. Routine edits run automatically. You can [set rules](docs/approvals.md) to require approval for changes to a particular folder.

</details>

<details>
<summary>Where does my data go?</summary>

Gizmo keeps chats, memories, and settings [on your computer](docs/files.md). Your model provider can receive messages, file contents, and tool results needed for a task. [See what Gizmo can access](docs/guide/what-it-can-see.md).

Saved conversations are plain text. Gizmo also keeps a [plain-text copy of saved API keys](docs/configuration.md#saved-api-keys) for compatibility with older versions.

</details>

## Install Gizmo

**Windows 10 or 11 (x64)** · Run in PowerShell. If your organization blocks Windows PowerShell 5.1, use [PowerShell 7](docs/installing.md#powershell-7).

```powershell
irm https://agent.ascii.computer/install.ps1 | iex
```

Setup includes the desktop runtime and adds Start Menu and Desktop shortcuts. Installing for everyone requires administrator access.

**macOS and Linux** · Run in a terminal with [Node.js 24 or newer](https://nodejs.org/).

```bash
curl -q -fsSL https://agent.ascii.computer/install.sh | bash
```

Run `gizmo` to start in the terminal. For the desktop app, set `GIZMO_ELECTRON_PATH` to your [Electron executable](docs/installing.md#the-desktop-runtime) and run `gizmo desktop`.

**Your first message** · Choose a [model](docs/providers.md) and try “Find three 27-inch monitors under $300. Which has the longest warranty?”

[Installation options and updates](docs/installing.md) · [Run from source](docs/installing.md#setting-up-a-checkout) · [Troubleshooting](docs/troubleshooting.md)

## Documentation

Start with the [user guide](docs/guide/README.md) or open **Help** in Gizmo to read it offline.

<details>
<summary>Browse the full manual</summary>

- [Desktop app](docs/desktop.md): the window, chats and folders, live work, Gizmo's browser, keyboard shortcuts
- [Providers and models](docs/providers.md): API endpoints, Codex and Claude Code sign-ins, load balancing, usage limits
- [Approvals](docs/approvals.md) explains when Gizmo asks and how to set rules.
- [Bots and scheduled tasks](docs/bots-and-schedules.md): scheduling work, bots that learn their job
- [Skills and subagents](docs/skills-and-subagents.md) covers bot-specific workflows, learning from documents and delegation.
- [Web, memory and plans](docs/web-and-memory.md): web search and pages, memory, plans and notes
- [How Gizmo recalls related memories](docs/memory-recall.md) and the designs considered
- [Connected apps](docs/connected-apps.md) covers sign-in, permissions, scheduled access and disconnecting.
- [Microsoft 365](docs/microsoft-365.md): mail, calendar, contacts, To Do and OneDrive through Microsoft Graph
- [Tools](docs/tools.md): every built-in tool, tool modes, custom tools
- [Context and recovery](docs/context-and-recovery.md): the request budget, compaction, recovery, saved conversations
- [Installing and updating](docs/installing.md): installers, shortcuts, updates, uninstalling, moving computers
- [Deploying in an organization](docs/deploying.md): silent install from Intune or Configuration Manager, detection, updates, silent uninstall, hosts to allow
- [Troubleshooting](docs/troubleshooting.md): debug packs, logs and common problems
- [Where Gizmo keeps things](docs/files.md): every file in `~/.orion`
- [Configuration](docs/configuration.md): every configuration key and environment variable (generated)
- [Commands](docs/commands.md): every slash command (generated)
- [Terminal](docs/terminal.md): the terminal interface, a maintenance tool
- [Maintaining Gizmo](docs/maintaining.md): development, tests, built files and releases
- [Releases on GitHub (plan, done)](docs/github-releases-plan.md): how releases moved to GitHub Releases and the website to GitHub Pages, kept for the record

</details>

## License

MIT.
