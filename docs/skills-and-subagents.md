# Skills and subagents

## Skills

A skill is a set of instructions a bot can follow for a recurring task. Every bot has eight **Gizmo skills**. Ask in your own words or name the skill in a message.

| Gizmo skill | Try asking |
| --- | --- |
| `ask_bot` | “Check the launch date with @Editor and explain any disagreement.” |
| `create_bot` | “Create an Editor bot that checks my drafts for clarity and leaves publishing to me.” |
| `teach_bot` | “Teach Editor to keep product names exactly as I wrote them.” |
| `schedule_work` | “Every Friday at 3 pm, list the open questions in our project notes.” |
| `manage_skills` | “How can I turn the way we checked these invoices into a reusable skill?” |
| `recall_work` | “Where did we leave the office move? Find the latest decision in this bot’s chats.” |
| `manage_memory` | “Remember that I want dates written as day, month and year for this project.” |
| `connect_apps` | “Can this bot read Google Calendar in a scheduled task? Show me what’s missing.” |

To ask another bot, select **Use skill** under **Ask another bot** or type `@` in a regular desktop message. Pick up to four other bots or open the **@** menu and choose **Invite everyone**. Include the question in that message. The invited bots see the question and the board for this exchange. The lead bot can ask each guest for one follow-up if it still has a reply available. Slash commands cannot send invitations. See [Invite bots to a message](bots-and-schedules.md#invite-bots-to-a-message).

For a named group, you can [assign duties and save a reviewed workflow](bots-and-schedules.md#assign-duties-to-a-group). Choose independent reviews when two bots should assess the same evidence separately. The lead can ask who supplied a missing fact or check a discrepancy before answering.

Right-click a bot in the sidebar to open **Skills** or **Memory**. Its chat and scheduled tasks share its personal skills, memories and suggestions. Ask the bot a question such as “What did we decide about the May digest?” to recall its past conversations and scheduled work.

Your existing skills and memories stay with Gizmo in `~/.orion/skills` and `~/.orion/memory`. Each additional bot starts with empty folders under `~/.orion/bots/<id>/`. You can give two bots different instructions under the same skill name.

**Add skill → Add from pstack** in the bot's Skills page lists the public [Cursor pstack workflows](https://github.com/cursor/plugins/tree/main/pstack/skills). Selecting one fetches its Markdown for review. Adding it saves the reviewed copy as `pstack-<name>`. Each bot keeps its own versions. Gizmo checks the instructions before saving and refuses unsafe workflows, names already in use and skills longer than 12,000 characters. It does not install plugin code or fetch related files. Ask for these skills by name.

In a chat, use `/skills` to list workflows and `/skills run <name> <task>` to start one.

```
/skills run create_bot Design a bot for proofreading reports. Show me the proposed instructions first.
```

The Skills page names each skill for people: a title and a one-line summary, with the skill's id beside a title that does not already say it. A skill file can give its own in front matter at its very start:

```
---
title: Month-end close
summary: Reconciles the ledger and sends the close report.
---
```

Without them the title is the skill's first `# heading`, else its id, and the summary is its description, else its first paragraph. Both are worked out on this computer, never by the model, and only the Skills page shows them; Gizmo keeps them when it updates a learned skill but never writes them itself. A skill saved by `/learn` also shows the source it was learned from.

Name a workflow in your message or use `/skills run` to select it. The model can also select a workflow from the bot’s catalog with `use_skill`. Each request carries up to 6,000 characters of selected instructions. A longer personal skill can be read from its file as needed. Other skills appear as short catalog entries.

The eight Gizmo names are reserved. If you already have a personal file with one of those names, Gizmo leaves it in place and lists it under **Skipped files**. Rename it to use it again. If two names differ only by punctuation, use the exact spelling, such as `create-bot` or `create_bot`. **Run details** and `/skills` also explain when a file exceeds 32,000 characters or has a malformed `edith-skill-metadata` block.

## Optional skills

Open **Skills** in the sidebar and check the bot beside **Skills for**. Search by name or task. Choose **Installed** for personal, built-in and enabled optional skills, or **Available** for optional skills you can turn on. Expand a row to see an example and links to relevant apps in **Settings → Accounts**.

After you enable a skill, **Read instructions** shows its steps. **Try in chat** drafts the example for you to edit and send. If the bot already has a draft or files, the command waits above the draft. Send or clear the draft, then choose **Use command**. Turning a skill off removes it from future requests. Previous messages keep their contents.

All 23 optional skills start off for each bot. Enabling one for a bot requires no download or sign-in. A personal file with the same name takes precedence. Rename that file if you want the bundled version. [Connected apps](connected-apps.md) have independent sign-ins. You choose which bots can use Google Workspace and token-based apps.

If a saved prompt names one of the six retired workflows, update it before the next run. The old names don’t turn on a replacement. For inbox triage, enable **Inbox catch-up** and use `/skills run mail-digest Show unanswered requests from today.` For web research, data entry or a weekly review, try **Compare sources**, **Fill web forms** or **Plan the week**. For a team’s ticket queue or troubleshooting checklist, use `/learn` with the team’s own procedure.

| Skill | Name for `/skills run` | Try it with |
| --- | --- | --- |
| Inbox catch-up | `mail-digest` | A mailbox and date range. Ask which messages still need a reply. |
| Meeting prep | `meeting-prep` | A calendar event. Gather decisions, relevant files and questions. |
| Meeting follow-up | `meeting-notes` | Rough notes or a transcript. List commitments, owners and deadlines. |
| Plan the week | `weekly-plan` | Calendar commitments and deadlines. Check what fits and what needs to move. |
| Compare sources | `evidence-brief` | A shortlist and criteria. Ask for a [cited report you can refresh](guide/research.md#a-report-you-can-check-and-refresh). |
| Fill web forms | `web-forms` | A spreadsheet and the destination form. Preview the field mapping and duplicate checks. |
| Make documents and slides | `document-builder` | A brief and the audience for a report, presentation or workbook. |
| Expense reports | `expense-report` | Receipts and a statement. Match transactions and flag exceptions by currency. |
| Organize files | `file-organizer` | A folder and naming rules. Preview changes before moving anything. |
| Project updates | `project-update` | A reporting period, project notes and issues. Separate progress from blockers. |
| Front-end design | `front-end-design` | A grid width, gutter and type range. Ask for responsive CSS and contrast checks. |
| Accessibility review | `accessibility-review` | A form or component. Ask about keyboard access, focus, labels and color contrast. |
| Network engineering | `network-engineering` | Two IPv4 or IPv6 prefixes to compare, or a file size and link speed. Calculations run locally without contacting devices. |
| Windows client support | `windows-client` | An update code, an app failure timeline or evidence of an unexpected restart. |
| Windows Server administration | `windows-server` | A server role, workload dependencies, restart evidence and time left for validation and recovery. |
| Windows app rollouts | `windows-rollout` | Pilot size and distinct counts of verified, failed and pending installs. Missing results stay unknown. |
| Release readiness | `release-readiness` | A build, acceptance checks and rollback criteria. |
| Incident review | `incident-review` | A timeline, impact and outstanding questions. |
| Spreadsheet audit | `spreadsheet-audit` | A workbook and the total you want to reconcile. |
| Data visualization | `data-visualization` | A series of measurements and the question the chart should answer. |
| User research | `user-research` | Interview or survey notes, including conflicting feedback. |
| Project planning | `project-planning` | A deadline, deliverables and team availability. |
| Technical writing | `technical-writing` | The steps of a task, the expected outcome and common errors. |

For a Windows review, start with a redacted summary and when each observation was made. Include the original installer or update code. For example, ask “A pilot targets 100 devices. We verified 78, 5 failed and 10 await a restart. What remains unknown?” The answer should account for seven devices with no reported outcome.

The [local helpers](tools.md#optional-skill-tools) work on every platform. On Windows, a bot can also use the existing [Windows admin pack](tools.md#windows-admin-pack) subject to its normal permissions. Enabling a skill grants no new account access or administrative privileges. A maintenance assessment is advice. The operator still decides whether to proceed.

## Learning skills from your work

**Learn from my work** controls what Gizmo infers during chat, after a task and on scheduled runs. In **Auto**, Gizmo can save new lessons and you can undo them. Updates to handwritten skills and changes based on incomplete information wait for review. **Suggest** puts proposed memories, skills and notebook changes together on the selected bot’s **Skills** page. You can also review the same memory proposals on **Memory**. If a proposal goes out of date while you edit it, your text stays there to copy, but you can no longer approve it. Unsaved edits to skills and suggestions stay when you open another page. Closing or restarting Gizmo discards them. **Off** stops new inferences, and you can still save a workflow yourself. Standing instructions from chats wait for your review unless you choose **Auto** yourself. Switching to Auto never approves a pending suggestion.

To keep a procedure yourself, choose **Reuse this task** on a completed reply. Review the steps and choose **Save skill**. This saves version 1 for the bot that handled the reply, even with learning off. Your administrator can disable skill saving. Gizmo still checks for unsafe text and duplicate names. Skills you save this way, by asking or with `/author-skill` are marked as yours so future automatic updates wait for your review.

After a finished task with at least five tool calls, a correction from you, a skill whose steps failed and were then fixed, or “remember how to do this”, one background model call reviews a redacted record of the task. It uses the same provider and model with up to 2,000 output tokens and may create or update a personal skill or save a memory for that bot.

Learned skills carry their origin, version and usage counts in front matter. Earlier versions stay in `.history` in that bot’s skills folder. Gizmo rejects skills containing secrets, approval bypasses or Gizmo settings and keeps built-in skills unchanged. Use `/skills undo <name>` to restore a previous version.

The `/skills curate` command and optional weekly review flag learned skills with more than 60 days of inactivity. They also compare up to 40 skills for near-duplicates, rotating through larger libraries on successive passes. Skills learned from a named source stay out of curation.

Even in Auto, each merge or archive waits for your decision under **Skills**. Check the reason, usage dates and changes to each original. A merge keeps one name and archives the other skills. Use **Undo last change** on the merged skill or `/skills undo <name>` to restore the prior version and the copies that merge archived. You can also restore individual copies under **Archived skills**. If an original changes before approval, reject the outdated suggestion and run the review again.

The inactivity check runs locally. With at least two eligible skills, a comparison uses one daily review for up to 6 model requests, one to find duplicates and up to 5 to write merges. The review counts when the first request starts. A completed pass covers the next 7 days of weekly curation, even if there were too few skills to compare.

If the review stops or fails, Gizmo reports any proposals already waiting for your decision and leaves the same group due for review.

`LEARNING` and the `LEARNING_*` keys in [Configuration](configuration.md#learning) set how much the bots learn. They share a daily review limit. [Assigning duties](bots-and-schedules.md#assign-duties-to-a-group) uses no daily reviews. The `session_search` tool refreshes a local keyword index in `~/.orion/index` and searches the current bot’s sessions. Deleting or pruning a session removes it from the index.

Recall masks recognized credentials in titles and excerpts before sending them to the model. Your local conversation keeps its original title. The search covers up to 2,000 records for the bot, giving the latest save of each conversation priority over older copies. If the index is still updating, repeating a search checks more records. A separate notice says when older saves fall outside the limit.

## Asking for a skill

Ask in your own words, for example “make a skill out of how we just checked these invoices” or “turn this PDF into a skill”. The bot drafts the skill and shows you its full text with the name. Nothing is saved until you approve it, in every approval mode, and a scheduled run cannot save one. The skill goes to that bot’s skills folder as version 1 and `/skills undo <name>` removes it.

This only adds skills. To change one you have, ask for the change (“add a step to my invoice skill”). The same safety checks apply as for `/learn`. For a whole folder of documents, use `/learn`, which saves each skill without asking. To be interviewed about a task first, use `/author-skill`.

## Learning from documents: /learn

`/learn <what to learn from>` has Gizmo learn from something and save it as skills, so it can do that work the way the source says:

```
/learn the SOPs in C:\Company\SOPs
/learn https://docs.example.com/returns-policy, focus on refunds
/learn how I just filed that expense report
```

You can describe a folder of manuals, a document (text, PDF, Word, Excel, PowerPoint), a web page, a workflow, work from the conversation or attached files. During the task the bot reads one document at a time with its usual tools and uses `save_skill` to save one skill per procedure in its skills folder.

Each skill has the built-in workflows' shape (When to use, Before starting, Procedure, Pitfalls, Verification), ends with the document it came from, and keeps the source's order, roles, thresholds and required approvals as steps where Gizmo stops and asks; nothing the source does not say is added. Gizmo then follows a learned skill whenever a task matches it.

During a `/learn` task, the bot saves skills automatically subject to your safety rules and lists them in its report. Continue with `/continue`. A new message ends the learning task. Outside that task, each new skill asks for confirmation. Learning a changed source again updates the same skills and keeps earlier versions for `/skills undo <name>`. Background reviews can suggest changes to a skill learned from a source, but only you can approve them. The curator leaves these skills alone. In the desktop app, choose **Skills → Add skill → Teach from a source**.

## Teaching a skill: /author-skill

Choose **Skills → Add skill → Create with guidance** or use `/author-skill <name> [description]` to teach a bot a new skill in conversation. The bot asks follow-up questions until it understands the task, then asks permission to save `<name>.md` in its skills folder. Use lowercase letters, digits and dashes in the name. The same safety checks and undo command apply as for other learned skills. Existing skills keep their contents.

## Subagents

`delegate_task` hands a self-contained task to a subagent. A subagent is a second run of Gizmo's engine inside the conversation's request: it has its own context (only the brief Gizmo writes for it), its own tools and budget, and it runs the same model loop, approvals, task evidence and protocol checks as Gizmo itself. Only its report enters the conversation, so bulky reading and long tool sequences do not crowd it. Several `delegate_task` calls in one reply run at the same time (at most four).

The brief has fields, each in its own section of the subagent's first message: `task` (the goal), `context` (known facts, exact paths and addresses, what was tried or ruled out), `constraints` (scope, what not to touch, sources to prefer) and `report` (what the report must answer). Gizmo is told to give reading of more than two pages, or of one long document, to the researcher.

Built-in subagents:

- The **researcher** reads public web sources, local files, documents and saved memory. Each finding must cite a source it actually read. Gizmo flags any finding without a source as a gap.
- The **verifier** checks files, settings and web sources without changing them. It reports the evidence and any checks it could not complete.
- The **worker** can make changes with available tools for files, shell commands and Gizmo's browser. Your usual approvals apply. Each approval names the subagent that asked.

A subagent finishes with `submit_report`: status (complete, partial or blocked), a summary, findings with sources, and gaps. Gizmo checks the report before the conversation sees it: cited sources must be ones this subagent read, conflicting findings are flagged, and the list of changes comes from Gizmo's own task evidence, never from the model. A report that ends without `submit_report`, past its budget (its replies, its tool calls or the request's time budget), or after a failure is marked partial, stopped or failed; one with a change Gizmo refused because a matching earlier change has an unknown effect is partial. A task with a report that is not complete ends Partial at best, the same in the terminal, the desktop chat and a scheduled run's report.

In the desktop chat, choose **Stop this helper** beside the assignment you want to leave out. The other helpers and their approvals continue. Expand the stopped row to check earlier changes. Stopping a helper does not undo its work. An action already in progress may still take effect. Check its destination before trying again.

What Gizmo enforces for every subagent:

- Subagents cannot use `delegate_task`, `update_plan`, `task_notes`, `use_skill`, `ask_user`, memory writes, schedules, saved host edits, skill edits, the elevated shell or the batch ledger. Their `run_shell` calls run in one-off processes. Gizmo refuses calls that require elevation and leaves them for the main conversation.
- read-only access: a change is refused before anyone is asked;
- its budget of replies and tool calls;
- the desktop: one subagent at a time per request may use the computer and clipboard tools;
- cancellation: `/stop` stops every subagent; `/update` stops them before their next step so Gizmo can re-plan;
- evidence: its changes are task actions like Gizmo's own, so an unknown outcome still blocks a matching retry; what it left unresolved is listed for it before its report, and for Gizmo before its answer.

### Personal subagents

A personal subagent can list an optional helper such as `network_subnet`. It can use that helper only when the bot delegating the task has the corresponding skill enabled. Use `/tools` in that bot’s chat to check.

Personal subagents are Markdown files in `~/.orion/subagents/<name>.md` (lowercase name, at most 24 files):

```
---
description: Drafts replies to customer emails
tools: read_file, web_fetch      (read-only | all | tool names)
access: read-only                (read-only | act; optional)
model: gpt-5-mini                (optional)
max_rounds: 12                   (optional, up to 60)
max_tool_calls: 40               (optional, up to 200)
---
Instructions for the subagent.
```

Without `access`, a tool list that contains a tool able to change something makes the subagent able to act. A subagent can use a model from a saved, enabled provider or fall back to the chat’s model. Built-in names are reserved. Use `/subagents` to see the list. In Settings, Extensions you can turn off delegation or individual subagents and change their model and budget (`~/.orion/subagents/settings.json`).
