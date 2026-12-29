# Approvals

## When Gizmo asks

Gizmo works on its own. Routine changes run automatically, including edits to files and ordinary shell commands. Use **Settings → Rules** to ask before a particular action or block it. For example, you can require approval for every edit in a shared folder.

Gizmo still asks before Administrator actions, actions that require review under a managed policy, and changes such as sending a Microsoft 365 message. A risky shell command prompts for review unless an exact approval already covers that command, its working folder and the scripts it runs. An explicit block always wins.

Posting a [Gizmo issue](guide/when-something-goes-wrong.md#report-a-bug-or-suggest-a-feature) always requires **Allow once**. The prompt shows the public destination, title and full body. You can block `submit_gizmo_issue` in Rules. Scheduled runs and subagents cannot post.

## What an approval says

An approval leads with what will happen, in plain words that Gizmo's code writes from the call and the risk checks, never the model:

- **What**: for example "Delete every item matching "2024-*" and everything in them (3 found)", with the number of items when it is known.
- **Where**: the folder, the site or the Microsoft 365 account.
- **Undo**: whether it can be undone, and how.
- **Why**: the model's own explanation, quoted and labelled as such, last. It can be persuasive, so it never becomes the headline.

These are written for shell deletes and moves, file changes, saved documents, browser forms that are filled in or sent, public Gizmo issues and Microsoft 365 requests. Other tools keep their usual description. The exact request stays visible for mandatory reviews, risky commands and Administrator actions. For routine actions, open Details. The desktop card, the terminal and the plain line-by-line terminal show the same lines.

On the desktop card "Don't allow" has the focus for risky and Administrator actions, "Allow once" accepts nothing for a moment after the card appears, and no shortcut approves. "Always allow…" first shows what the saved rule would cover, with its own "Always allow" and "Back".

In the terminal, press **y** to allow once or **n** to decline. Press **a** for **Always allow** only if the prompt offers it. In the full-screen terminal you can also select a choice with the arrow keys and Enter. **No** is selected initially, and Esc declines. The line-by-line terminal treats an empty line or any unrecognized answer as a refusal. File edits show a diff. Risky requests list the findings.

A scheduled task cannot wait for your answer. It skips any step that requires approval and explains it in the task report. You can ask the bot to complete that step while you are there. See [Approvals for scheduled tasks](bots-and-schedules.md#approvals).

## Approval rules

`~/.orion/approvals.json` refines when tools need approval:

```json
{ "rules": [
  { "tool": "run_shell", "command": "^git (status|diff|log)\\b", "decision": "allow" },
  { "tool": "edit_file", "path": "~/Work/**", "decision": "ask" },
  { "tool": "browser", "operation": "click", "decision": "ask" },
  { "tool": "delete_path", "decision": "deny" } ] }
```

A matching `deny` blocks the action wherever the rule appears. For routine actions, the first matching `ask` or `allow` rule applies. A general allow rule cannot bypass a mandatory review.

If the rules file is damaged, Gizmo preserves it and restores the last good backup. Without a usable backup, Gizmo adds a block for **Any tool**. Recreate your rules in **Settings → Rules**, then remove the recovery block. If a rule is invalid, correct or remove it there. If Gizmo cannot access the file, restore access. Gizmo checks again on the next tool call.

Use a tool name or `*` in `tool`. For `run_shell`, `command` takes a regular expression. A command rule cannot allow a command chained to another or substituted into it. For browser actions, `operation` matches the requested operation.

A `path` uses a glob, with `**` matching across folders. All path arguments must match for an allow rule to apply. A single match triggers a block or a request for approval, so a move into or out of a protected folder is covered.

Review the scope of **Always allow** before confirming. A file rule can cover the entire working folder and its subfolders. A local shell rule applies to the exact command in the specified folder while the scripts it runs remain unchanged. If the rules change while the prompt is open, Gizmo stops the action for another review. It saves a new rule only after the action succeeds.

You can reorder or remove rules in **Settings → Rules**. Gizmo’s file tools refuse to change the rules file. Other programs running under your account can still access it.

Microsoft 365 has its own rules about what always asks; see [Microsoft 365](microsoft-365.md#what-needs-your-approval).
