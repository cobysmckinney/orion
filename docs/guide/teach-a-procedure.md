# Teach it a procedure

Select the bot you want to teach. It can learn a procedure from a manual, checklist or other source and save it as a skill for that bot.

## Save a successful procedure

On a completed answer, choose **Reply actions → Save workflow**. Gizmo drafts the steps locally from that task’s successful actions, sources and relevant corrections. It uses general descriptions to keep private material out of the draft. Fill in the inputs, what changes each time, connected accounts, expected output and checks for success. Remove anything personal. The draft carries no previous approval.

Choose **Preview instructions** to read what will be saved without running tools or contacting accounts. Return to **Edit details** to change the draft. A skill stays with the current bot. A scheduled task opens the schedule editor for your confirmation. A specialist opens the new bot editor with separate knowledge. Each run follows its current permissions.

If you [assigned duties to a group](../bots-and-schedules.md#assign-duties-to-a-group), you can also save just the split while the successful reply is current. Choose **Group duties** and check each assignment before saving. You can reuse the split when you next invite that group.

### Reuse a group’s checks

To keep the method too, choose **Group workflow** on a successful reply from a named group. Check each owner and the phrase, inputs, steps, expected result, verification and fallback. Choose **Preview procedure** to see your changes. Only **Approve and save** keeps it. **Undo** removes the new plan.

When two separate jobs with the same duties passed matching checks, **Save workflow** can explain what you could reuse and show when you did it before. Choose **Dismiss suggestion** to skip it or **Stop suggestions for this bot** to pause these reminders. You can still save a workflow yourself. Use **Skills → Group workflows** for the same bot to resume suggestions, edit or forget plans, or draft a scheduled task.

To [repeat the workflow](../bots-and-schedules.md#repeat-a-group-workflow), include the saved phrase and ask to work as before. Invitations and actions need their usual permissions. Turning learning off prevents saving or using a plan. It leaves one-time duties, live questions and forgetting available.

## Teach a correction

Correct Gizmo in a message or update the running task. For example, “Actually, always exclude cancelled orders from these reports.” If Gizmo offers to remember it, choose **Just this time**, **Remember for this bot** or, when available, **Update the relevant skill**. Check the exact wording and edit it before saving. You can undo an eligible change under that reply in **Action history**.

If you explicitly ask Gizmo to save a preference, the usual memory controls apply. When one message contains a temporary instruction and a separate request to remember something, check the proposed memory before allowing it. You can also ask for a correction to go in a specialist’s notebook. Check the proposed notebook change before saving. It replaces the complete notebook. If someone updates that notebook or a memory while you review it, Gizmo keeps the newer version. Review it before trying again. If you decline, Gizmo leaves it alone. Saying “Ask me again” in the same task can bring the latest proposal back for a one-time decision. You can still ask to save a different preference or notebook entry and review its exact wording.

A declined save can leave a task blocked. To move on, choose **Start a new task instead** above the message box. This keeps the refusal in the earlier task’s history. Until you explicitly approve that same proposal, Gizmo pauses automatic learning in this conversation. This includes memory, notebook and skill changes, even after you close a task or reopen the chat. Approving a different preference won’t undo your decision. A new conversation has its own decisions.

Gizmo also pauses automatic learning in this chat when you give a one-time instruction, leave a correction pending, choose **Just this time** or undo a learned change. This protection also covers a correction that Gizmo couldn’t offer because the task stopped, the wording included private details or learning was turned off. Saving a pending correction releases only that suggestion.

To withdraw a request to save something, say “I take that back” or “Don’t remember this.” A privacy instruction takes effect when Gizmo accepts the update, even if you stop the task or replace an unread message with another `/update` in the terminal. Check the response’s action history for anything already saved. Use **Undo** there when available.

While automatic learning is paused, you can still read skills and ask for a specific change. Try “Save that to memory. I use A4 paper.” or “Update the weekly orders skill to include refunds.” Check the proposed memory or the changed lines of the skill before you agree. **Action history** under the reply lets you undo a saved skill revision while it’s still current. A **New conversation** uses your usual learning setting.

Gizmo recognizes common English corrections and requests to stop learning. Short replies such as “Ignore it” can be ambiguous. If privacy matters, turn learning off or say “Do not remember this” explicitly. When requesting a skill edit, use its full name. If you start a fresh conversation while a review is running, check the original response for the result.

Saying “Try again” or “Just finish” by itself gives Gizmo no new preference to learn. If you flag an incorrect result, Gizmo stops offering that answer as a workflow. It adjusts a skill’s reliability only when it can identify the responsible skill.

The offer skips temporary directions, repeats and potentially sensitive details. It also respects the learning setting. Gizmo leaves skills learned from a source out of correction offers. To refresh one, update the original instructions and teach them again. If you directly request a change to the saved copy, Gizmo always asks you to review that edit. The source stays untouched.

## Use /learn

Type `/learn` and say what to learn from:

```
/learn the SOPs in C:\Team\SOPs
/learn https://docs.example.com/returns-policy, focus on refunds
/learn how I just filed that expense report
```

Choose a folder of documents, one document (text, PDF, Word, Excel or PowerPoint), a web page, a procedure you describe in a message, or a task you just completed together. You can also right-click the bot in the sidebar and choose **Skills → Add skill → Teach from a source**.

Gizmo reads the source one document at a time and saves one skill per procedure. Each skill keeps the source's order, roles, thresholds and approvals, and where the source says someone must approve, the skill stops and asks. Nothing the source does not say is added.

## Check what it saved

Gizmo lists the skills it saved in its report. Open **Skills** from that bot’s sidebar menu to read one, start it or correct it. You can also tell the bot what to change.

## Add a pstack workflow

Right-click the bot and choose **Skills → Add skill → Add from pstack**. Choose a workflow to read the instructions from Cursor’s public repository. Review any steps that use external services or change files before adding it.

Only the selected bot gets that copy. To start it, select the skill in that bot’s **Skills** page or name it in a message, for example `/skills run pstack-how Explain this project`. Gizmo loads pstack workflows only by request. It imports Markdown and leaves out plugins, scripts and linked files. A workflow that depends on those extras may need different instructions.

## Change or undo

Learning again from a changed source updates the same skills. Earlier versions are kept: `/skills undo <name>` puts back the one before. See [Undo something](undo-something.md).

Skills that contain passwords or keys, or that tell Gizmo to skip approvals, are refused.

The reference is in [Skills and subagents](../skills-and-subagents.md#learning-from-documents-learn).
