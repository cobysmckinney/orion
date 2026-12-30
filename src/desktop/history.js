// Storage information and the current chat's history actions.
import { Worker } from 'node:worker_threads';
import { randomBytes } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { isBotId } from '../bot-tasks.js';
import { MAIN_BOT_IDENTITY } from '../bot-mentions.js';
import { MAX_SESSION_BYTES, MAX_SESSION_MESSAGES } from '../constants.js';
import { updateSavedConversation, historyStorage, sessionExists, SESSION_ID_PATTERN } from '../sessions.js';
import { workerStop } from '../worker-stop.js';
import { createWorkerQueue } from '../worker-queue.js';
import { requireArtifactFile, requireOutputFile } from './artifact-files.js';
import { historyFileViews } from './turn-files.js';
import { createHistoryStager } from './history-attachments.js';
import { HISTORY_FILE_ID } from './ipc/contract.js';
import { fileRevision } from '../file-writes.js';
import { actionRows } from './action-rows.js';
import { listFileChanges, undoFileChange, clearFileChanges } from '../file-undo.js';

// Finish the current bounded worker batch, then let the user decide
// whether to spend more time looking through older records.
const SEARCH_BUDGET_MS = 2_000;

// Search normally needs only an excerpt of each live chat. With recovery
// off, a request for earlier messages in the active chat needs the same
// range as a save. Never copy file contents or tool results separately.
function liveMessages(history, whole) {
  const messages = [];
  let room = whole ? MAX_SESSION_BYTES : 100_000;
  const oldest = Math.max(0, history.length - (whole ? MAX_SESSION_MESSAGES : 2_000));
  const limit = whole ? MAX_SESSION_MESSAGES : 400;
  for (let i = history.length - 1; i >= oldest && room && messages.length < limit; i--) {
    const { role, content, attachments, sent_at } = history[i];
    if (role === 'tool' || typeof content !== 'string') continue;
    messages.push({ role, content: content.slice(0, room), sent_at,
      ...(attachments && { attachments: attachments.slice(0, 10).map(({ name }) => ({ name })) }) });
    room -= Math.min(content.length, room);
  }
  return messages.reverse();
}

function liveWork(chat, includeFiles, searchActive) {
  const { agent } = chat;
  const history = agent?.conversation ?? [];
  const unsaved = Boolean(searchActive && history.length && agent.recoveryId && !sessionExists(agent.recoveryId));
  return {
    owner: chat.botId ?? null, chatId: chat.id, sessionId: history.length ? agent.recoveryId : chat.restoreSessionId,
    conversationId: history.length ? agent.conversationId : null, at: chat.lastActivity,
    title: chat.botId ? '' : chat.title, pinned: agent?.kept, done: chat.settled, toolMode: agent?.toolMode,
    messages: liveMessages(history, unsaved), unsaved, files: includeFiles && history.length ? liveFiles(chat) : [],
  };
}

function liveFiles(chat) {
  const artifacts = chat.agent.featureAction('artifacts') ?? [];
  // The chat's own record survives replay trimming and is repopulated
  // on resume. Older live UIs may only have the per-turn events.
  const outputs = chat.ui.recordedFiles?.().toReversed() ?? chat.replay.view().events.toReversed()
    .flatMap(event => event.type === 'turn-files' ? event.files : []);
  return historyFileViews(
    artifacts.map(view => ({ path: chat.agent.featureAction('artifactRecord', view.id)?.path, view })),
    outputs.map(({ id, name, updatedAt }) => ({ path: chat.ui.recordedFile(id), view: { name, fileId: id, updatedAt } }))
      .filter(file => file.path),
  );
}

function historyOwner(chats, chatId) {
  const chat = chats.get(chatId);
  if (chats.activeChatId !== chatId || chat.closing) throw new Error('Open this bot to search its history.');
  return chat.botId ?? null;
}

// A calendar day, including across a clock change. Date.parse alone
// accepts February 30 and interprets a bare date as midnight UTC.
function midnight(day, following = false) {
  if (!day) return null;
  const date = new Date(day + 'T00:00:00');
  const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate()];
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !day.split('-').every((part, i) => Number(part) === parts[i])) {
    throw new Error('Choose a valid history date.');
  }
  if (following) date.setDate(date.getDate() + 1);
  return date.getTime();
}

function searchRange(scope = 'current', from = '', through = '') {
  if (!['current', 'all', MAIN_BOT_IDENTITY.id].includes(scope) && !isBotId(scope)) throw new Error('Invalid history scope.');
  const start = midnight(from), end = midnight(through, true);
  if (start !== null && end !== null && start >= end) throw new Error('Choose an end date on or after the start date.');
  return { scope, start, end };
}

// A saved match outside the active bot gets a short-lived reference for
// precisely that conversation or file. Never accept an owner supplied by
// the window for detail or reveal. A new query retires the previous page.
function historyReferences() {
  const issued = new Map();
  function grant(chatId, active, items, conversationId) {
    // While refreshing this page a detail read or a copy into the draft
    // can still be using its reference. Keep only exact matches that
    // survived the refresh.
    const held = new Map(issued);
    const previous = new Map(Array.from(issued, ([token, match]) => [JSON.stringify(match), token]));
    issued.clear();
    for (const item of items) {
      const owner = item.owner === MAIN_BOT_IDENTITY.id ? null : item.owner;
      const id = item.attachmentId ?? item.outputId ?? item.artifactId;
      if (active === owner && item.attachmentId) {
        // The path-based id survives a replacement. Bind it to the file
        // seen in this search and the destination, even in a blank chat.
        const match = { chatId, active, conversationId, sessionId: item.sessionId, identity: item.identity, name: item.name };
        const kept = held.get(id);
        issued.set(id, JSON.stringify(kept) === JSON.stringify(match) ? kept : match);
        item.retained = Boolean(item.identity);
        delete item.identity;
      }
      if (active === owner || !item.sessionId || (item.type !== 'chat' && !id)) continue;
      const match = { chatId, active, owner, sessionId: item.sessionId, id };
      item.reference = previous.get(JSON.stringify(match)) ?? randomBytes(16).toString('hex');
      issued.set(item.reference, match);
    }
  }
  function attachment(chatId, active, sessionId, id) {
    const item = issued.get(id);
    if (!item || item.chatId !== chatId || item.active !== active || item.sessionId !== sessionId) {
      throw new Error('This attachment is no longer available. Refresh history.');
    }
    return item;
  }
  function resolve(chatId, active, { sessionId, id, reference }) {
    if (reference === undefined) return active;
    const match = issued.get(reference);
    if (!match || match.chatId !== chatId || match.active !== active || match.sessionId !== sessionId || match.id !== id) {
      throw new Error('This saved item is no longer available. Refresh history.');
    }
    return match.owner;
  }
  function clear(chatId) {
    for (const [token, item] of issued) if (!chatId || item.chatId === chatId) issued.delete(token);
  }
  return { grant, resolve, attachment, clear };
}

// Only one search and one detail can be visible. A new query cancels the
// previous walk, even if the storage device is slow. Never forward a path
// or a storage exception in an IPC error.
function historyReader(chats, now = () => performance.now()) {
  const running = new Map();
  const search = createWorkerQueue(new URL('./history-worker.js', import.meta.url),
    { label: 'History', timeoutMs: 10_000, idleMs: 30_000, cooperative: true });
  const references = historyReferences();
  // A page change cancels the old visit and retires its grants. Only a
  // partial-coverage warning may follow the exact cursor into the next page,
  // where it stays while background work refreshes the same results.
  let partialCursor;
  let page = null;
  function cancelAll(chatId) {
    if (!chatId || page?.chatId === chatId) page = null;
    references.clear(chatId);
    for (const entry of running.values()) if (!chatId || entry.chatId === chatId) entry.cancel(true);
    return true;
  }
  function check(chatId, request) {
    return references.resolve(chatId, historyOwner(chats, chatId), request);
  }
  function read(chatId, request) {
    const active = historyOwner(chats, chatId);
    const owner = references.resolve(chatId, active, request);
    const { kind, sessionId } = request;
    if (kind !== 'search' && (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId))) throw new Error('Invalid conversation.');
    const cursor = offset => fileRevision(JSON.stringify([chatId, active, { ...request, offset }]));
    if (kind === 'search') {
      // The same query, filters and offset refresh the rows still on
      // screen. Only a new page should interrupt its open reader.
      const key = JSON.stringify([active, request]);
      if (page?.chatId !== chatId || page.key !== key) {
        cancelAll();
        page = { chatId, key, partial: request.offset > 0 && partialCursor === cursor(request.offset) };
      }
    }
    running.get(kind)?.cancel(true);
    const unavailable = kind === 'search' ? 'History could not be read. Try again.' : 'This saved item is no longer available. Refresh history.';
    if (kind === 'search') {
      const controller = new AbortController();
      const conversationId = chats.get(chatId).agent?.conversationId;
      const { partial: warned } = page;
      const cancel = () => controller.abort();
      running.set(kind, { chatId, cancel });
      async function find() {
        const deadline = now() + SEARCH_BUDGET_MS;
        let offset = request.offset;
        let incomplete = warned;
        const live = [];
        if (['all', 'chats', 'pinned', 'files', 'documents', 'attachments'].includes(request.filter)) {
          // Let the worker validate the roster before copying live work.
          // Ordinary single-owner searches need no directory round-trip.
          const owners = request.scope === 'current' ? [owner]
            : await search({ kind: 'owners', scope: request.scope, owner }, controller.signal);
          controller.signal.throwIfAborted();
          if (historyOwner(chats, chatId) !== active) throw new Error(unavailable);
          const files = ['all', 'files', 'documents'].includes(request.filter);
          const text = request.query.trim() && ['all', 'chats', 'pinned'].includes(request.filter);
          for (const id of owners) for (const chat of chats.historyChats(id)) live.push(liveWork(chat, files, text && chat.id === chatId));
        }
        // Stay in this search. Re-entering read() would cancel a newer
        // query and invalidate its references. The worker's cursor also
        // includes the position within a conversation with many files.
        for (;;) {
          const { items, next, incomplete: partial } = await search({ ...request, offset, owner, live }, controller.signal);
          incomplete ||= partial;
          if (next !== null && (!Number.isSafeInteger(next) || next <= offset)) throw new Error(unavailable);
          if (items.length || next === null) return { items, next, incomplete };
          await setImmediate();
          controller.signal.throwIfAborted();
          if (historyOwner(chats, chatId) !== active) throw new Error(unavailable);
          if (now() >= deadline) return { items, next, incomplete };
          offset = next;
        }
      }
      return find().then(value => {
        if (controller.signal.aborted) return { items: [], next: null, incomplete: true };
        if (historyOwner(chats, chatId) !== active) throw new Error(unavailable);
        partialCursor = value.incomplete && value.next !== null ? cursor(value.next) : null;
        references.grant(chatId, active, value.items, conversationId);
        return value;
      }, () => {
        if (controller.signal.aborted) return { items: [], next: null, incomplete: true };
        throw new Error(unavailable);
      }).finally(() => { if (running.get(kind)?.cancel === cancel) running.delete(kind); });
    }
    return new Promise((resolve, reject) => {
      // Recovery can be off. Only a request for this active chat's own
      // recovery id may page its unsaved conversation. Use the same worker
      // to strip host messages and tool details as for a saved preview.
      const agent = kind === 'detail' && request.reference === undefined && chats.get(chatId).agent;
      const unsaved = agent?.recoveryId === sessionId && agent.conversation?.length && !sessionExists(sessionId)
        ? { messages: liveMessages(agent.conversation, true), toolMode: agent.toolMode } : null;
      const worker = new Worker(new URL('./history-worker.js', import.meta.url), { workerData: { ...request, owner, unsaved } });
      const stop = workerStop(worker);
      function finish(result) {
        if (running.get(kind)?.cancel !== cancel) return;
        running.delete(kind);
        clearTimeout(timer);
        try {
          if (check(chatId, request) !== owner || !result?.value) throw new Error(unavailable);
          if (unsaved && chats.get(chatId).agent?.recoveryId !== sessionId) throw new Error(unavailable);
          resolve(result.value);
        } catch (error) { reject(error); }
      }
      const cancel = () => {
        stop();
        finish(null);
      };
      const timer = setTimeout(cancel, 10_000);
      running.set(kind, { chatId, cancel });
      worker.once('message', finish);
      worker.once('error', () => finish(null));
      worker.once('exit', () => finish(null));
    });
  }
  return { read, check, cancelAll, attachment: references.attachment };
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

// Keep in History applies to the whole conversation. Stopping also
// clears the kept flag on earlier saves of the same conversation.
export function keepConversation(chats, sessionList, chatId, kept) {
  const summary = chats.keep(chatId, kept);
  if (!kept) {
    const saved = chats.get(chatId).agent.reopenSessionId ?? summary.sessionId;
    if (saved) {
      const row = sessionList().find(item => item.ids.includes(saved));
      if (row) updateSavedConversation(row.ids, { kept });
    }
  }
  return summary;
}

export function installHistoryHandlers({ handle, chats, sessionList, reveal, choose, now }) {
  const { read, check, cancelAll, attachment } = historyReader(chats, now);
  handle('history:search', (chatId, query, filter, offset, scope, from, through) =>
    read(chatId, { kind: 'search', query, filter, offset, ...searchRange(scope, from, through) }));
  handle('history:cancel', chatId => cancelAll(chatId));
  handle('history:stage-attachment', createHistoryStager({ chats, read, attachment, choose }));
  handle('history:detail', (chatId, sessionId, page, reference) => read(chatId, { kind: 'detail', sessionId, page, reference }));
  handle('history:open-chat', (chatId, sessionId, reference) => {
    const expectedBot = check(chatId, { sessionId, reference });
    if (!expectedBot) throw new Error('Choose a specialist conversation.');
    return chats.openSession(sessionId, { expectedBot });
  });
  handle('history:reveal', async (chatId, sessionId, id, reference) => {
    const request = { kind: 'file', sessionId, id, reference };
    const owner = check(chatId, request);
    if (typeof id !== 'string' || !HISTORY_FILE_ID.test(id)) throw new Error('Invalid file.');
    const file = await read(chatId, request);
    if (id.startsWith('o')) await requireOutputFile(file.path);
    else await requireArtifactFile(file.path);
    if (check(chatId, request) !== owner) throw new Error('This bot changed.');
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

  handle('chats:keep', (chatId, kept) => keepConversation(chats, sessionList, chatId, kept));

  // { conversations, kept, bytes, limits: { conversations, bytes } } (Settings, Data and transfer).
  handle('sessions:storage', () => historyStorage());
}
