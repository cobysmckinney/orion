// Pending messages are private, independent of messages already sent. A
// queue is tied to one conversation *and* owner. Its file is never included
// in an exported session, a model request, or a diagnostic. There is no
// backup fallback that could resurrect a consumed message.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID_PATTERN, TASK_QUEUES_DIR } from "./constants.js";
import { defineStore } from "./core/store.js";
import { fileRevision } from "./file-writes.js";
import { isBotId } from "./bot-tasks.js";
import { MAX_ATTACHMENTS, validQueuedFile } from "./attachments.js";
import { MAX_TASK_TEXT_CHARS, parseInput } from "./message-input.js";

const uuid = value => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const LIMIT = 24;
const reasons = new Set(["", "user", "restart", "failed", "files", "folder", "interrupted", "unavailable"]);
const validText = (text, files) => typeof text === "string" && text.length <= MAX_TASK_TEXT_CHARS &&
  (text.trim() || files.length) && !parseInput(text.trim()).isCommand;
function validItem(item) {
  return uuid(item?.id) && Array.isArray(item.files) && item.files.length <= MAX_ATTACHMENTS && item.files.every(validQueuedFile) &&
    validText(item.text, item.files) && Number.isSafeInteger(item.addedAt) && (!item.claim || uuid(item.claim));
}

function validQueue(queue) {
  return queue?.version === 1 && uuid(queue.revision) && uuid(queue.host) && reasons.has(queue.paused) &&
    typeof queue.conversation === "string" && SESSION_ID_PATTERN.test(queue.conversation) &&
    (queue.owner === null || isBotId(queue.owner)) && typeof queue.folder === "string" && queue.folder.length <= 4096 &&
    Array.isArray(queue.items) && queue.items.length <= LIMIT && queue.items.every(validItem) &&
    !queue.items.slice(1).some(item => item.claim) && Array.isArray(queue.consumed) && queue.consumed.length <= 128 && queue.consumed.every(uuid) &&
    new Set([...queue.items.map(item => item.id), ...queue.consumed]).size === queue.items.length + queue.consumed.length;
}

export function queueStore(conversation) {
  if (typeof conversation !== "string" || !SESSION_ID_PATTERN.test(conversation)) throw new Error("Invalid queue conversation.");
  return defineStore({
    name: "task-queue", path: join(TASK_QUEUES_DIR, fileRevision(conversation) + ".json"), kind: "record", empty: () => null,
    parse(text) {
      const queue = JSON.parse(text);
      if (!validQueue(queue) || queue.conversation !== conversation) throw new Error("Invalid queue.");
      return queue;
    },
  });
}

export function hasPendingTasks(conversation) {
  if (!conversation) return false;
  try {
    const store = queueStore(conversation);
    return existsSync(store.path()) && !!store.read()?.items.length;
  } catch { return true; } // A locked queue is not permission to prune its conversation.
}

export function forgetTaskQueue(conversation) {
  try { queueStore(conversation).remove(); } catch { /* No other conversation can claim it. */ }
}

export function validateQueuedRequest(id, text, files) {
  if (!uuid(id) || !Array.isArray(files) || files.length > MAX_ATTACHMENTS || new Set(files).size !== files.length ||
      !files.every(uuid) || !validText(text, files)) throw new Error("Queue a message or files. Commands must be sent separately.");
}

// All decisions, including cancellation and movement, run under the same
// lock as the claim. A stale edit never addresses the next item by position.
export async function changeQueue({ conversation, owner, folder, host }, check, mutate) {
  const store = queueStore(conversation);
  let latest;
  await store.updateAsync(stored => {
    check();
    if (stored && stored.owner !== owner) throw new Error("This queue belongs to another bot.");
    const queue = stored ?? { version: 1, revision: randomUUID(), owner, folder, host, conversation, paused: "", items: [], consumed: [] };
    latest = queue;
    if (mutate(queue) === false) return undefined;
    if (queue.items.length > LIMIT || queue.items.reduce((total, item) => total + item.text.length, 0) > 200_000) {
      throw new Error("The queue is full. Finish or remove a task first.");
    }
    queue.revision = randomUUID();
    if (!queue.items.length) Object.assign(queue, { host, folder, paused: "" });
    if (!validQueue(queue)) throw new Error("The task could not be queued. Check the message and files.");
    return queue;
  });
  return latest;
}

export function retireItem(queue, index) {
  const [removed] = queue.items.splice(index, 1);
  queue.consumed = [...queue.consumed, removed.id].slice(-128);
}

// A reviewed folder change never accepts a path from the renderer. Bind
// the confirmation to the folder shown, even across a second restoration.
const folderCheck = (revision, folder) => fileRevision(JSON.stringify([revision, folder]));

export function queueView(queue, { owner, host, folder }) {
  if (!queue || queue.owner !== owner || !queue.items.length) return { revision: null, items: [], paused: "" };
  const stale = queue.host !== host;
  const paused = stale && queue.items[0].claim ? "interrupted" :
    queue.folder !== folder ? "folder" : stale ? "restart" : queue.paused;
  const review = paused === "folder" && !queue.items[0].claim ?
    { from: queue.folder, to: folder, check: folderCheck(queue.revision, folder) } : null;
  return { revision: queue.revision, paused, ...(review && { review }), items: queue.items.map((item, index) => ({
    id: item.id, text: item.text, files: item.files.map(file => file.name), addedAt: item.addedAt,
    status: !index && item.claim ? stale ? "uncertain" : "running" : "pending",
  })) };
}

export function editQueue(queue, scope, { revision, action, id, text, files }) {
  if (!queue.items.length || queue.revision !== revision) throw new Error("The queue changed. Review the latest list.");
  const { host, folder } = scope;
  const first = queue.items[0];
  if (queue.host !== host && !first.claim) {
    queue.host = host;
    queue.paused = "restart";
  }
  if (action === "use-folder") {
    if (first.claim || id !== null || queue.folder === folder || text !== folderCheck(revision, folder)) {
      throw new Error("Review the working folder again before changing it.");
    }
    queue.folder = folder;
    queue.paused = "user";
    return;
  }
  if (action === "pause" || action === "resume") {
    if (action === "resume") {
      if (first.claim && queue.host !== host) throw new Error("Review the interrupted task and remove it before resuming.");
      if (queue.folder !== folder) throw new Error("Review the changed working folder before resuming.");
      queue.host = host;
    }
    queue.paused = action === "pause" ? "user" : "";
    return;
  }
  const index = queue.items.findIndex(item => item.id === id);
  const item = queue.items[index];
  if (!item) throw new Error("That task is no longer pending.");
  if (item.claim && (queue.host === host || action !== "remove")) throw new Error("The request already started.");
  if (action === "remove") {
    retireItem(queue, index);
    if (item.claim) queue.paused = "restart";
    return;
  }
  if (action === "edit" || action === "files") {
    const next = action === "files" ? { ...item, files } : { ...item, text };
    if (!validItem(next)) throw new Error("Keep a message or a file. Commands must be sent separately.");
    queue.items[index] = next;
    return;
  }
  if (action !== "up" && action !== "down") throw new Error("Invalid queue change.");
  const to = index + (action === "up" ? -1 : 1);
  if (!queue.items[to] || queue.items[to].claim) throw new Error("Only pending tasks can move.");
  [queue.items[index], queue.items[to]] = [queue.items[to], item];
}
