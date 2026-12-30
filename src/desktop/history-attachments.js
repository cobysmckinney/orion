// History can show another bot's files, but only the active bot gets an
// attachment reference for its draft. Never use a reveal grant here.
import { isAbsolute } from 'node:path';
import { attachmentName } from '../agent/history-view.js';
import { discardStagedAttachments, MAX_ATTACHMENTS, stageAttachmentsFromPaths, stageSavedAttachment } from '../attachments.js';
import { artifactStamp } from './artifact-actions.js';
import { HISTORY_ATTACHMENT_ID } from './ipc/contract.js';
import { SESSION_ID_PATTERN } from './ids.js';
import { stagedView } from './chats/draft-files.js';

export function createHistoryStager({ chats, read, attachment, choose }) {
  let pending = false;
  return async (chatId, sessionId, id, pick) => {
    if (pending) throw new Error('The previous file is still being attached.');
    if (!HISTORY_ATTACHMENT_ID.test(id) || !SESSION_ID_PATTERN.test(sessionId)) throw new Error('Invalid attachment.');
    const chat = chats.get(chatId);
    const current = () => attachment(chatId, chat.botId ?? null, sessionId, id);
    const result = current();
    function check() {
      if (chats.activeChatId !== chatId || chats.get(chatId) !== chat || chat.closing || current() !== result ||
          !result.conversationId || chat.agent?.conversationId !== result.conversationId) {
        throw new Error('The conversation changed. Refresh history.');
      }
      if (!chat.agent.ready || chat.workspaceMismatch || chats.busy(chatId) || chats.draining) {
        throw new Error('Wait for this conversation to be ready.');
      }
      if (chat.staged.size >= MAX_ATTACHMENTS) throw new Error('Remove an attachment from the draft first.');
    }
    check();
    pending = true;
    // The chat's own copy queue keeps the draft occupied until the file
    // is in it, and gives a window reloaded meanwhile the result.
    let outcome;
    try {
      await chats.copyForDraft(chatId, async () => {
        outcome = await stage(chat, id, result, check, pick);
        return outcome ? [outcome] : [];
      });
      return outcome && stagedView(outcome);
    } finally { pending = false; }
  };

  // Returns the staged file, null if the saved copy can't be used, or
  // false if the user closed the picker.
  async function stage(chat, id, result, check, pick) {
    const copies = new Map();
    try {
      let source;
      if (pick) {
        let selection;
        try { selection = await choose(); }
        catch { throw new Error('The file picker couldn’t open. Try again.'); }
        if (selection.canceled) return false;
        check();
        if (selection.filePaths.length !== 1 || !isAbsolute(selection.filePaths[0])) throw new Error('Choose one file.');
        source = { path: selection.filePaths[0] };
      } else {
        if (!result.identity) return null;
        // Reopen the exact session with the active owner. A missing save,
        // like a pruned copy, can only be replaced by the user's choice.
        source = await read(chat.id, { kind: 'attachment', sessionId: result.sessionId, id }).catch(() => null);
        check();
        if (!source || attachmentName(source) !== result.name) return null;
      }
      const before = await artifactStamp(source.path);
      check();
      if (!pick && before !== result.identity) return null;
      let file;
      try {
        if (!before) throw new Error('File unavailable.');
        file = pick ? stageAttachmentsFromPaths(copies, [source.path])[0] : stageSavedAttachment(copies, source);
        if (await artifactStamp(source.path) !== before) throw new Error('File changed.');
      } catch {
        if (pick) throw new Error('That file couldn’t be attached. Check its size and access, then try again.');
        return null;
      }
      check();
      if (chat.staged.has(file.id)) throw new Error('Try attaching this file again.');
      chat.staged.set(file.id, file);
      copies.clear();
      return file;
    } finally { discardStagedAttachments(copies); }
  }
}
