// Storage information and the current chat's history actions.
import { Worker } from 'node:worker_threads';
import { updateSavedConversation, historyStorage, SESSION_ID_PATTERN } from '../sessions.js';
import { workerStop } from '../worker-stop.js';
import { createWorkerQueue } from '../worker-queue.js';
import { requireArtifactFile } from './artifact-files.js';
import { HISTORY_FILE_ID } from './ipc/contract.js';
import { fileRevision } from '../file-writes.js';
import { actionRows } from './action-rows.js';
import { listFileChanges, undoFileChange, clearFileChanges } from '../file-undo.js';

// Include work that has not been saved yet (recovery can be off). Bound
// what is copied out of each live agent, even during a long streamed task.
function liveWork(chat, includeFiles) {
  const { agent } = chat;
  const history = agent.conversation;
  const messages = [];
  let room = 100_000;
  for (let i = history.length - 1; i >= 0 && room && messages.length < 400; i--) {
    const { role, content, attachments, sent_at } = history[i];
    if (role === 'tool' || typeof content !== 'string') continue;
    messages.push({ role, content: content.slice(0, room), sent_at,
      ...(attachments && { attachments: attachments.slice(0, 10).map(({ name }) => ({ name })) }) });
    room -= Math.min(content.length, room);
  }
  return {
    chatId: chat.id, sessionId: history.length ? agent.recoveryId : chat.restoreSessionId,
    conversationId: history.length ? agent.conversationId : null, at: chat.lastActivity,
    title: chat.botId ? '' : chat.title, pinned: agent.kept, done: chat.settled, toolMode: agent.toolMode,
    messages: messages.reverse(), files: includeFiles ? liveFiles(chat) : [],
  };
}

function liveFiles(chat) {
  const files = chat.agent.featureAction('artifacts') ?? [];
  // A workbook can have both a card and a turn receipt. Distinct files
  // with the same basename must still get their own results.
  const paths = new Set(files.map(file => chat.agent.featureAction('artifactRecord', file.id)?.path));
  for (const event of chat.replay.view().events.reverse()) {
    if (files.length >= 100) break;
    if (event.type !== 'turn-files') continue;
    for (const { id, name } of event.files) {
      if (files.length >= 100) break;
      const path = chat.ui.recordedFile(id);
      if (path && !paths.has(path)) {
        paths.add(path);
        files.push({ name, fileId: id });
      }
    }
  }
  return files;
}

function historyOwner(chats, chatId) {
  const chat = chats.get(chatId);
  if (chats.activeChatId !== chatId || chat.closing) throw new Error('Open this bot to search its history.');
  return chat.botId ?? null;
}

// Only one search and one detail can be visible. A new query cancels the
// previous walk, even if the storage device is slow. Never forward a path
// or a storage exception in an IPC error.
function historyReader(chats) {
  const running = new Map();
  const search = createWorkerQueue(new URL('./history-worker.js', import.meta.url),
    { label: 'History', timeoutMs: 10_000, idleMs: 30_000, cooperative: true });
  return (chatId, request) => {
    const owner = historyOwner(chats, chatId);
    const { kind, sessionId } = request;
    if (kind !== 'search' && (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId))) throw new Error('Invalid conversation.');
    if (kind === 'search') {
      const files = ['all', 'files'].includes(request.filter);
      request.live = ['tasks', 'reports'].includes(request.filter) ? [] : chats.historyChats(owner).map(chat => liveWork(chat, files));
    }
    running.get(kind)?.(true);
    const unavailable = kind === 'search' ? 'History could not be read. Try again.' : 'This saved item is no longer available. Refresh history.';
    if (kind === 'search') {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      running.set(kind, cancel);
      return search({ ...request, owner }, controller.signal).then(value => {
        if (controller.signal.aborted) return { items: [], next: null, incomplete: true };
        if (historyOwner(chats, chatId) !== owner) throw new Error(unavailable);
        return value;
      }, () => {
        if (controller.signal.aborted) return { items: [], next: null, incomplete: true };
        throw new Error(unavailable);
      }).finally(() => { if (running.get(kind) === cancel) running.delete(kind); });
    }
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./history-worker.js', import.meta.url), { workerData: { ...request, owner } });
      const stop = workerStop(worker);
      function finish(result) {
        if (running.get(kind) !== cancel) return;
        running.delete(kind);
        clearTimeout(timer);
        try {
          if (!result?.value || historyOwner(chats, chatId) !== owner) throw new Error(unavailable);
          resolve(result.value);
        } catch (error) { reject(error); }
      }
      const cancel = () => {
        stop();
        finish(null);
      };
      const timer = setTimeout(cancel, 10_000);
      running.set(kind, cancel);
      worker.once('message', finish);
      worker.once('error', () => finish(null));
      worker.once('exit', () => finish(null));
    });
  };
}

function changeScope(chats, chatId) {
  const chat = chats.get(chatId);
  const conversationId = chat.agent?.conversationId;
  if (!chat.agent?.ready || chat.closing || !conversationId) throw new Error('Reopen Action history when this conversation is idle.');
  return { chatId, botId: chat.botId ?? null, conversationId, directory: chat.agent.directory ?? null };
}

// Confirmation covers precisely the visible receipts. A new change in
// another window must not have its only backup cleared by a stale dialog.
const reviewKey = (scope, files) => fileRevision(JSON.stringify([scope, files]));
function reviewed(chats, scope, expected) {
  return files => {
    const current = changeScope(chats, scope.chatId);
    return !chats.busy(scope.chatId) && reviewKey(current, files) === expected && reviewKey(scope, files) === expected;
  };
}

export function installHistoryHandlers({ handle, chats, sessionList, reveal }) {
  const read = historyReader(chats);
  handle('history:search', (chatId, query, filter, offset) => read(chatId, { kind: 'search', query, filter, offset }));
  handle('history:detail', (chatId, sessionId, page) => read(chatId, { kind: 'detail', sessionId, page }));
  handle('history:reveal', async (chatId, sessionId, id) => {
    const owner = historyOwner(chats, chatId);
    if (typeof id !== 'string' || !HISTORY_FILE_ID.test(id)) throw new Error('Invalid file.');
    const file = await read(chatId, { kind: 'file', sessionId, id });
    await requireArtifactFile(file.path);
    if (historyOwner(chats, chatId) !== owner) throw new Error('This bot changed.');
    reveal(file.path);
    return true;
  });
  handle('chats:changes', async chatId => {
    const scope = changeScope(chats, chatId);
    const files = await listFileChanges(scope);
    const key = reviewKey(scope, files);
    if (key !== reviewKey(changeScope(chats, chatId), files)) throw new Error('The conversation changed.');
    return { actions: actionRows(chats.get(chatId).agent.sessionSnapshot().taskEvidence), files, scope: key };
  });
  handle('chats:undo-change', (chatId, expected, id) => {
    const scope = changeScope(chats, chatId);
    return undoFileChange(scope, id, reviewed(chats, scope, expected));
  });
  handle('chats:clear-changes', (chatId, expected) => {
    const scope = changeScope(chats, chatId);
    return clearFileChanges(scope, reviewed(chats, scope, expected));
  });

  // The Pin button of a chat: the chat saves its conversation as kept, and
  // letting go also clears the older records of it (a save made earlier).
  handle('chats:keep', (chatId, kept) => {
    const summary = chats.keep(chatId, kept);
    if (!kept) {
      const saved = chats.get(chatId).agent.reopenSessionId ?? summary.sessionId;
      if (saved) {
        const row = sessionList().find(item => item.ids.includes(saved));
        if (row) updateSavedConversation(row.ids, { kept });
      }
    }
    return summary;
  });

  // { conversations, kept, bytes, limits: { conversations, bytes } } (Settings, Data and transfer).
  handle('sessions:storage', () => historyStorage());
}
