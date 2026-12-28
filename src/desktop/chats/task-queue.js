// A queue advances only through the chat's usual submit path. The locked
// claim is on disk before the agent can accept a message. A claim surviving
// a restart has an unknown outcome, so it is never dispatched again.
import { randomUUID } from "node:crypto";
import { queueAttachment, queuedAttachment, MAX_ATTACHMENTS } from "../../attachments.js";
import { SESSION_ID_PATTERN } from "../../constants.js";
import { isSuccess } from "../../outcomes.js";
import { changeQueue, editQueue, queueStore, queueView, retireItem, validateQueuedRequest } from "../../task-queue.js";

const notReady = () => new Error("Reopen this conversation before changing its queue.");
const changed = () => new Error("The queue changed. Check it before trying again.");
const snapshot = chat => chat.agent.sessionSnapshot?.() ?? {};
const folderOf = chat => chat.agent.directory ?? process.cwd();

export function createTaskQueues({ get, active, working, canStart, start, update, closing, chats }) {
  const host = randomUUID();

  function scopeFor(chat) {
    const conversation = chat.agent?.conversationId;
    if (!chat.agent?.ready || !conversation || !SESSION_ID_PATTERN.test(conversation) || chat.closing) throw notReady();
    return { owner: chat.botId ?? null, conversation, folder: folderOf(chat), host };
  }

  function check(chat, scope) {
    if (closing(chat) || get(chat.id) !== chat || (chat.botId ?? null) !== scope.owner ||
        chat.agent.conversationId !== scope.conversation || folderOf(chat) !== scope.folder) throw notReady();
  }

  function show(chat, queue, scope) {
    if (chat.closing || chat.agent.conversationId !== scope.conversation || (chat.botId ?? null) !== scope.owner) return;
    const view = queueView(queue, scope);
    chat.pending = view.items.length ? { count: view.items.length, paused: view.paused, revision: view.revision } : null;
    update();
    return view;
  }

  function read(chat) {
    const scope = scopeFor(chat);
    const { value, incident } = queueStore(scope.conversation).check();
    if (incident) throw new Error("The saved task queue was unreadable. No queued tasks were started.");
    return show(chat, value, scope);
  }

  function restore(chat) {
    chat.pending = null;
    if (!chat.agent.ready || !chat.agent.conversation.length || !chat.agent.conversationId) return;
    try { read(chat); }
    catch { chat.ui.message("SYSTEM", "Gizmo couldn’t recover the task queue. Check the conversation before repeating work."); }
  }

  function current(id) {
    const chat = get(id);
    if (active() !== id || chat.opening || chat.background || chat.starting || !chat.agent.conversation.length) throw notReady();
    return chat;
  }

  async function write(chat, scope, change) {
    const queue = await changeQueue(scope, () => check(chat, scope), change);
    return show(chat, queue, scope);
  }

  // Reserve staged files while hashing. A normal send or a second click
  // cannot take the same files. A failed write returns them to the draft.
  async function withFiles(chat, ids, save) {
    if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS || new Set(ids).size !== ids.length || ids.some(id => !chat.staged.has(id))) {
      throw new Error("An attachment is no longer available. Attach it again.");
    }
    const staged = ids.map(id => chat.staged.get(id));
    for (const id of ids) chat.staged.delete(id);
    chat.queueWrites = (chat.queueWrites ?? 0) + 1;
    try {
      const files = [];
      for (const file of staged) {
        try { files.push(await queueAttachment(file)); }
        catch { throw new Error("An attachment could not be saved with this task. Remove it and attach it again."); }
      }
      return await save(files);
    } catch (error) {
      for (const file of staged) chat.staged.set(file.id, file);
      throw error;
    } finally { chat.queueWrites--; }
  }

  async function enqueue(chatId, conversation, id, text, ids) {
    const chat = current(chatId);
    const scope = scopeFor(chat);
    if (scope.conversation !== conversation) throw notReady();
    validateQueuedRequest(id, text, ids);
    const wasWorking = working(chat);
    const result = await withFiles(chat, ids, files => write(chat, scope, queue => {
      if (queue.consumed.includes(id) || queue.items.some(item => item.id === id)) throw new Error("This request was already queued. Check the queue or conversation.");
      if (!queue.items.length) {
        queue.host = host;
        queue.folder = scope.folder;
        queue.paused = !wasWorking && !isSuccess(chat.lastOutcome) ? "user" : "";
      }
      if (queue.host !== host && !queue.items[0]?.claim) {
        queue.host = host;
        queue.paused = "restart";
      }
      if (queue.folder !== scope.folder) throw new Error("Review the changed working folder before adding to this queue.");
      if (!working(chat) && chat.lastOutcome && !isSuccess(chat.lastOutcome)) queue.paused = "failed";
      queue.items.push({ id, text: text.trim(), files, addedAt: Date.now() });
    }));
    advance(chat);
    return result;
  }

  async function edit(chatId, revision, action, id, text, ids) {
    const chat = current(chatId);
    const scope = scopeFor(chat);
    if (action === "resume" && !working(chat) && snapshot(chat).openTask) {
      throw new Error("Finish the earlier task or choose Start a new task instead before resuming.");
    }
    if ((action === "pause" || action === "resume") && id !== null) throw changed();
    if (action !== "files" && (!Array.isArray(ids) || ids.length)) throw changed();
    if (action === "use-folder" && (working(chat) || chat.queuedRun || chat.claiming)) throw notReady();
    if (action !== "edit" && action !== "use-folder" && text !== "") throw changed();
    const result = await withFiles(chat, ids, files => write(chat, scope, queue =>
      editQueue(queue, scope, { revision, action, id, text, files })));
    advance(chat);
    return result;
  }

  function ready(chat) {
    return chat.pending && !chat.pending.paused && !chat.claiming && !chat.queuedRun && !chat.closing &&
      !chat.background && !chat.starting && !chat.opening && !chat.ui.prompting && !working(chat) && !closing(chat);
  }

  function problem(chat) {
    if (chat.heldNotes.length || chat.postingNote || chat.settled || snapshot(chat).openTask) return "failed";
    return "";
  }

  async function claimNext(chat) {
    const scope = scopeFor(chat);
    const queue = queueStore(scope.conversation).read();
    const view = show(chat, queue, scope);
    if (!view?.items.length || view.paused || queue.items[0].claim) return;
    const [item] = queue.items;
    let hold = problem(chat);
    const attachments = [];
    if (!hold) {
      try { for (const file of item.files) attachments.push(await queuedAttachment(file)); }
      catch { hold = "files"; }
    }
    check(chat, scope);
    let claimed = false;
    const claim = randomUUID();
    await write(chat, scope, live => {
      if (live.revision !== queue.revision || live.paused || live.host !== host || live.items[0]?.id !== item.id ||
          live.items[0].claim || working(chat)) return false;
      hold ||= problem(chat);
      if (hold) { live.paused = hold; return; }
      if (!canStart(chat)) return false;
      live.items[0].claim = claim;
      claimed = true;
    });
    if (!claimed) return;
    const run = { claim, scope, accepted: false };
    chat.queuedRun = run;
    try {
      check(chat, scope);
      if (problem(chat) || working(chat)) throw notReady();
      start(chat, item.text, attachments, () => { run.accepted = true; });
    } catch {
      // No handoff. Keep the item for explicit review instead of retrying.
      await settle(chat, run, null);
    }
  }

  function warn(chat) {
    if (chat.closing || closing(chat)) return;
    if (chat.pending) chat.pending = { ...chat.pending, paused: "unavailable" };
    chat.ui.message("SYSTEM", "The task queue couldn’t advance. Check what ran before continuing.");
    update();
  }

  function advance(chat) {
    if (!ready(chat)) return;
    chat.claiming = true;
    const revision = chat.pending.revision;
    claimNext(chat).catch(() => warn(chat)).finally(() => {
      chat.claiming = false;
      // An edit or a very fast completed turn won the race with the claim.
      if (chat.pending?.revision !== revision) advance(chat);
    });
  }

  async function settle(chat, run, outcome) {
    const scope = run?.scope ?? scopeFor(chat);
    try {
      await write(chat, scope, queue => {
        if (queue.host !== host || !queue.items.length) return false;
        if (run) {
          if (run.claim !== queue.items[0].claim) return false;
          if (run.accepted) retireItem(queue, 0);
          else { delete queue.items[0].claim; queue.paused = "unavailable"; }
        }
        if (!isSuccess(outcome) && !queue.paused) queue.paused = "failed";
        if (!run && !queue.paused) return false;
      });
    } finally { if (run && chat.queuedRun === run) chat.queuedRun = null; }
  }

  function finished(chat) {
    if (chat.closing || closing(chat)) return;
    const wake = () => { for (const item of chats.values()) advance(item); };
    const completed = chat.finishedQueueTurn;
    chat.finishedQueueTurn = false;
    if (!chat.pending || !completed && !chat.queuedRun) { wake(); return; }
    settle(chat, chat.queuedRun, chat.lastOutcome).then(wake, () => warn(chat));
  }

  return { restore, enqueue, edit, finished, view: chatId => read(current(chatId)) };
}
