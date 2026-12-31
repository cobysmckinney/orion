# Undo something

Check what a step did before trying to reverse it. Your bot can restore some kinds of saved work. Other actions, such as sending mail, may be permanent.

## Before it happens

Gizmo makes routine changes automatically. Use **Settings → Permissions** to block an action or require approval. When an approval appears, check whether you can undo the change and how. See [How much Gizmo asks](how-much-it-asks.md).

To stop a task that is under way, press **Stop** in the bot's header. Stopping does not undo a step that already ran, so check what it did.

## Undo a file change

1. Open the chat where Gizmo changed the file. Choose **Action history** under the reply that changed it or open the bot’s details and choose **Activity → Action history**.
2. Under **File changes in this chat**, check the path and the time. If Gizmo changed the same file several times, start with the latest change.
3. Choose **Undo edit** or **Undo move** and confirm. Gizmo checks the current file, the original location for a move, and your current rules. If another program changed the file, review the new version before deciding what to do.

Undo covers eligible edits to existing text files and moves of individual files on the same volume, up to 4 MiB each. **Undo move** can restore a file name’s original capitalization. Other moves need a file system that supports hard links. Creating a file, deleting one, running a command, and changing a folder have no automatic undo.

A file or folder a bot deleted from a chat in the desktop app is usually in the Recycle Bin (Windows) or Trash (macOS, Linux). Restore it from there. A single file on a drive without a Recycle Bin, anything a scheduled task deleted and anything deleted with a command are gone for good.

Gizmo keeps plain local copies of previous file contents for up to seven days, with a shared limit of 100 changes or 32 MiB of copies. **Clear file history** removes this chat's copies and move records. It leaves your working files and the task record in place.

## What you can undo

- Choose **Undo** on the notice after selecting **⋯ → Finish**. Closed browser tabs stay closed. To revisit an older task, open **History** in the bot’s header or press Ctrl+K.
- For something Gizmo learned, choose **Undo** on the notice in chat. You can also right-click the bot and open **Memory**. To restore the previous version of a skill, type `/skills undo <name>` in that bot’s chat.
- Right-click a bot and open **Memory**. Under **Standing instructions**, choose **Undo last change** or open **Versions** to restore any of its last 30 notebook versions.
- For a document, ask the bot to reverse its edits. To preserve a particular version, save a copy from the Files panel before asking for changes.

## What you cannot undo

- Mail sent, invitations answered and files shared through Microsoft 365.
- A conversation you confirmed you wanted to delete.
- Changes made on websites: what a site did after a click is up to the site.
- A command that already ran on this computer. Some effects require a separate repair or a backup.

When you are unsure what a step did, ask Gizmo to check or open **⋯ → Run details** in the chat header.
