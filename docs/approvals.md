# Approvals

## When Gizmo asks

Gizmo works on its own. Routine changes run automatically, including edits to files and ordinary shell commands. Use **Settings → Permissions** to ask before a particular action or block it. For example, you can require approval for every edit in a shared folder.

Gizmo still asks before Administrator actions, actions that require review under a managed policy, and changes such as sending a Microsoft 365 message. A risky shell command prompts for review unless an exact approval already covers that command, its working folder and the scripts it runs. An explicit block always wins.

For shell commands, Gizmo asks when a mistake is hard to take back:

| Asks first | Runs without asking |
| --- | --- |
| Deleting folders, or files outside the workspace | Clearing build output in the workspace, such as `node_modules`, or a `dist` folder that `.gitignore` names |
| Deleting live resources, such as a GitHub repository, a Kubernetes or cloud resource, a Docker volume or a database table, and applying Terraform or Pulumi changes | Looking at them, updating them with other tools such as `kubectl apply`, and rehearsals such as `terraform plan` or `--dry-run` |
| Publishing a package or release, or sending mail from the command line | Building, testing, committing and ordinary pushes |
| Sending a file of secrets, such as `.env`, to another computer | Using that file on this computer |
| Taking control of the screen or opening a program or web address | Opening a document, image or PDF from a chat |

Searching for a risky command’s name isn’t running it, so `grep SendKeys src` doesn’t ask. Reading a private key or saved password still does. Scheduled runs skip every step that asks and [keep commands for you to approve](#review-a-scheduled-run), unless you chose **Always allow** for that exact command, and they don’t open documents. Gizmo judges a command by what is written in it. These checks catch mistakes in ordinary work. They can’t stop a program that hides what it does.

Posting a [Gizmo issue](guide/when-something-goes-wrong.md#report-a-bug-or-suggest-a-feature) always requires **Allow once**. The prompt shows the public destination, title and full body. You can block `submit_gizmo_issue` in Rules. Scheduled runs and subagents cannot post.

With the Lab [Let Gizmo change itself](desktop.md#let-gizmo-change-itself) on, a change to a Gizmo setting or to your conversations also always requires **Allow once**. The prompt shows the old and new value or lists each conversation and its change.

With the Lab [STIG checklists](desktop.md#stig-checklists) on, `checklist_update` always requires **Allow once** to change a rule that is or becomes Not a Finding or Not Applicable, and to replace a checklist. The prompt lists each rule with its old and new status and the evidence or reason. Unattended runs cannot do it. This applies to the checklist tools only. `edit_file`, `run_shell` and other tools that can change a file follow the usual approval rules, also for a checklist. To protect a folder of checklists from Gizmo’s file tools, add a **Block** or **Ask** rule for it.

In desktop chats, a bot asks before [inviting another bot](bots-and-schedules.md#invite-bots-to-a-message). Choose **Always allow… → Always allow for all bots** to let any lead or guest share the current message and board posts with other bots automatically. Returning guests can also receive their own previous contribution and original shared request. After a successful reply, this saves **Bot invitations** (`ask_bot` with operation `invite`) in **Settings → Permissions**. Remove it there to restore prompts. A general Allow rule for a tool or for all tools doesn’t enable automatic invitations.

## What an approval does not limit

An approval decides whether a command runs. It does not limit what the command can do once it runs: an allowed command, and every program it starts, can read and change everything your account can. Gizmo has no sandbox for `run_shell` or custom tools.

For work you don't trust, such as unknown scripts or downloaded code, use a separate Windows account or a virtual machine. A **Block** rule for `run_shell` in **Settings → Permissions** stops only that tool. To stop bots from running commands they write, also block `run_shell_elevated` (commands as an administrator), `run_remote` (commands on other computers) and `health_check_define` (read-only PowerShell commands saved as health checks). Custom health checks saved earlier can still run. To stop those too, block `health_check_run`, `health_baseline` and `health_schedule`, and remove any scheduled health checks. Rules in Settings apply to every bot. Custom tools are programs too: remove them, or block each one by name. An administrator can block tools for everyone on a computer with [machine policy](deploying.md#machine-policy).

## What an approval says

An approval leads with what will happen, in plain words that Gizmo's code writes from the call and the risk checks, never the model:

- **What**: for example "Delete every item matching "2024-*" and everything in them (3 found)", with the number of items when it is known.
- **Where**: the folder, the site or the Microsoft 365 account.
- **Undo**: whether it can be undone, and how.
- **Why**: the model's own explanation, quoted and labelled as such, last. It can be persuasive, so it never becomes the headline.

These are written for shell deletes and moves, file changes, saved documents, browser forms that are filled in or sent, public Gizmo issues and Microsoft 365 requests. Other tools keep their usual description. The exact request stays visible for mandatory reviews, risky commands and Administrator actions. For routine actions, open Details. The desktop card, the terminal and the plain line-by-line terminal show the same lines.

On the desktop card, **Don't allow** has the focus for risky, Administrator and mandatory reviews. The approval buttons wait a moment before accepting a click. If you decline, Gizmo won’t try that operation again until you send another message. Simply resuming the task keeps that decision.

## Choose who can use a permission

For eligible file changes and local commands, choose **Allow for longer…** to inspect the scope. The card shows the folder or exact destination and names the bot. **Back** or Esc returns to the original decision.

| Choice | What happens |
| --- | --- |
| **Allow once** | Gizmo can take this one action. The next matching request follows your existing rules. |
| **Allow for this task** | The open task and its helpers can repeat matching actions. Finishing or replacing the task, closing the chat or restarting Gizmo clears this permission. |
| **Always allow for this bot** | Only the named bot gains this permission, including in future chats and its scheduled tasks. |
| **Always allow for all bots** | A rule at the top of your global list covers every bot, including new bots and scheduled work. |

Gizmo saves a permission only after the action succeeds. Task and bot permissions can answer the same **Ask** prompt again. A different matching **Ask** rule needs a new decision. Blocks, mandatory review and administrator restrictions still apply. For actions where only a global rule is available, **Always allow…** shows its full scope first.

Open **Settings → Permissions** and filter **Task and bot permissions** by bot. Choose **Revoke**, then **Confirm revoke**. Review global rules separately because another matching allowance may still apply. Task permissions stay in memory. Gizmo keeps bot permissions in `bot-permissions.json`, separate from global rules so an older copy cannot apply one to every bot. For local shell commands this file stores a fingerprint of the command, working folder and script versions. Match the permission number in chat to the one in Settings when several commands use the same folder.

In the terminal, press **y** to allow once or **n** to decline. When offered, **t** means this task, **b** this bot and **a** all bots. In the full-screen terminal you can also select a choice with the arrow keys and Enter. **No** is selected initially, and Esc declines. The line-by-line terminal treats an empty line or any unrecognized answer as a refusal. File edits show a diff. Risky requests list the findings.

Declining an action stops it, and any reworded version of it, for the rest of that reply. Your next message, in any words and any language, lets Gizmo ask about it again. While that task is open it always asks, even if an allow rule now covers the action, and you can decline again. A plain “continue” leaves the refusal in place. A memory, skill or notebook change you declined stays declined until you ask for that kind of save. Block rules are not affected.

You can also request different edits to the same file. Say what to keep and what to change, for example “Keep the title and change the date.” Put quotation marks around file names with spaces or punctuation and include the folder when names repeat. Gizmo asks before the first revised edit, even if you later allowed changes across the folder. Once you approve one, your usual rules apply to other edits of that file. Gizmo still asks before changing the text you declined to change. Check the file and proposed changes before confirming.

## Review a scheduled run

In chat, you can answer an approval request. **Run once in background** follows the same approval rules as the timer, even while you’re watching. It skips any step that needs an answer and records it in the report. Running a paused task once leaves it paused. **Allow for this task** applies only to the open chat task.

The task editor shows the most recent skip in the saved reports. The report explains which bot needed your input, the last step it skipped and why. Older reports may have only a count. Changing a rule leaves past reports alone. In **Needs review**, you can also see what a policy blocked or what you declined. If an outcome is uncertain, check the destination first. A change might already have happened.

**Review and edit in chat** opens a draft for that exact run with the bot that ran it. For example, if the bot saved a note and skipped creating a folder, the draft asks about the folder and leaves the note alone. You decide what to send. **Mark reviewed** dismisses a report without running anything. Undo restores the issue. It cannot repeat a decision.

When a run skips a shell command that needs approval or a Microsoft 365 request that needs you, such as sending a message, Gizmo keeps that exact step. Choose **Review steps** to see it, then **Review and run**. The usual approval opens in chat with the task’s bot, and only that step runs, not the rest of the task. For a command, **Always allow** lets the task do it by itself next time. You can approve the steps of the latest run for seven days, up to ten per run, and each only once. If the task runs again while the approval is open, review the new run instead. Gizmo doesn’t keep steps from subagents or event triggers, or from a run that ended with errors, reached its limit or is waiting for a sign-in. On Windows, it also doesn’t keep a command if the run did more than read or search in the same PowerShell session before it, because an earlier setting could change what the command does. If you change the task’s instructions, run it again. If you decline, the task won’t ask for that step again until its instructions change.

For a single proposed folder or short plain-text note inside the task’s workspace, **Review proposal** shows the destination, content if applicable, and expiry. **Edit** changes the name in the same folder or the proposed note. **Approve and continue** opens a fresh approval in chat. Check the final details before choosing **Allow once**. **Dismiss** leaves the destination alone.

Gizmo checks the same local account, bot, task, saved receipt, permissions and destination again. The parent must still exist and be writable, the destination must still be absent, and this must be the latest run, less than 24 hours old. Notes must be short, nonsensitive `.txt` files. Nothing is overwritten. A changed destination, an interrupted decision or a refusal requires new instructions. After you decline, repeat runs of the same task keep that destination blocked until you change its instructions. Other file changes require review in chat.

See [Approvals for scheduled tasks](bots-and-schedules.md#approvals).

## Approval rules

`~/.orion/approvals.json` refines when tools need approval:

```json
{ "rules": [
  { "tool": "run_shell", "command": "^git (status|diff|log)\\b", "decision": "allow" },
  { "tool": "edit_file", "path": "~/Work/**", "decision": "ask" },
  { "tool": "browser", "operation": "click", "decision": "ask" },
  { "tool": "delete_path", "decision": "deny" } ] }
```

A matching `deny` blocks the action wherever the rule appears, including in scheduled work. For routine actions, the first matching `ask` or `allow` rule applies. A general allow rule cannot bypass a mandatory review.

If the rules file is damaged, Gizmo preserves it and restores the last good backup. Without a usable backup, Gizmo adds a block for **Any tool**. Recreate your rules in **Settings → Permissions**, then remove the recovery block. If a rule is invalid, correct or remove it there. If Gizmo cannot access the file, restore access. Gizmo checks again on the next tool call.

Use a tool name or `*` in `tool`. For `run_shell`, `command` takes a regular expression. A command rule cannot allow a command chained to another or substituted into it. For browser actions, `operation` matches the requested operation.

A `path` uses a glob, with `**` matching across folders. All path arguments must match for an allow rule to apply. A single match triggers a block or a request for approval, so a move into or out of a protected folder is covered. That includes the files a tool compares and the file an export or update saves.

Review the scope of **Always allow** before confirming. A file rule can cover the entire working folder and its subfolders. A local shell rule applies to the exact command in the specified folder while the scripts it runs remain unchanged. If the rules change while the prompt is open, your answer still counts when the new rules allow the action or the same **Ask** rule still applies. Otherwise Gizmo stops the action for another review. It also stops an **Always allow for all bots** answer when an **Ask** or **Block** rule was added meanwhile, because the saved rule would go above it. A follow-up you send while a prompt is open closes the prompt, and Gizmo asks again if the action is still needed. It saves a new rule only after the action succeeds.

Risky commands still ask unless you allowed that exact command in that folder.

In **Settings → Permissions**, use **Move up** and **Move down** to change the order of Allow and Ask rules, or **Remove** to delete one. Gizmo’s file tools refuse to change the rules file. Other programs running under your account can still access it.

Microsoft 365 has its own rules about what always asks; see [Microsoft 365](microsoft-365.md#what-needs-your-approval).
