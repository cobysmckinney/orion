import {
  readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync,
  lstatSync, chmodSync, openSync, closeSync, fsyncSync, renameSync, fstatSync, constants,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { sessionText } from "./session-encoding.js";
import { hasPendingTasks, forgetTaskQueue } from "./task-queue.js";
import { removeSideQuestions } from "./side-questions.js";
import { retryWhileBusy, withStoreLock } from "./store-file.js";
import { fileRevision, readFileRevision, writeExclusiveFile } from "./file-writes.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { DATA_DIR_LABEL } from "./data-dir.js";
import { Worker } from "node:worker_threads";
import { isDeepStrictEqual } from "node:util";
import {
  SESSION_DIR, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES, SESSION_TITLE_CHARS, CUSTOM_TITLE_CHARS, MAX_TOOL_CALLS, OPEN_CHATS_PATH,
  HISTORY_MAX_CONVERSATIONS, HISTORY_MAX_BYTES, SESSION_ID_PATTERN,
} from "./constants.js";
import { isInternalUserMessage, isRealUserMessage } from "./context.js";
import { savedKnowledgeHolds, validTaskEvidence } from './task-evidence.js';
import { validOpenTask, validTaskStart } from './agent/continuation.js';
import { acknowledgesWork, beforeRevisionLookups, savedBotHandoff } from './bot-handoff.js';
import { isSuccess } from './outcomes.js';
import { endsWithPost, validPostId } from './agent/host-posts.js';
// Per-task feature state (the batch ledger's taskBatch, for example).
import { stepNote, stepActivity } from "./plan-details.js";
import { MAX_REPLY_ITEMS, savedReplies } from "./reply-records.js";
import { savedOutputs } from "./conversation-files.js";
import { validateFeatureSessionFields, featureSessionKeepKey, featureSessionKeepFields } from './features/session-fields.js';
import { processAlive, PROCESS_STARTED_AT } from './process-owner.js';
import { normalizeTaskNotes } from './task-notes.js';
import { normalizeDirectory } from './workspace.js';
import { forgetIndexedSessions } from './learning/session-index-store.js';
import { forgetStoredEntries, readStoredListing, writeStoredListing } from './session-listing-store.js';
import { isRecord as record } from './is-record.js';
import { removeConversationResults, sweepToolResults } from './result-store.js';
import { pruneFileChanges } from './file-undo-store.js';
import { jobIdsForPruning } from './schedule.js';
import { isBotId } from "./bot-tasks.js";

// The desktop checks session ids with this too (src/desktop/ids.js).
export { SESSION_ID_PATTERN };
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// The file-name prefix lets a job find its runs from a directory listing.
const SCHEDULED_PREFIX = "scheduled-";

// Save times only move forward within a process, so two saves in the same
// millisecond keep their order wherever sessions are sorted by savedAt (#450).
let lastSavedAtMs = 0;
function nextSavedAt() {
  lastSavedAtMs = Math.max(Date.now(), lastSavedAtMs + 1);
  return new Date(lastSavedAtMs).toISOString();
}

export function makeSessionId(date = new Date()) {
  return `${date.toISOString().replace(/[:.]/g, "-").replace("Z", "")}-${randomUUID()}`;
}

export function sessionPath(id) {
  if (typeof id !== "string" || !SESSION_ID_PATTERN.test(id)) {
    throw new Error(`Invalid session id: ${JSON.stringify(id)}.`);
  }
  return join(SESSION_DIR, `${id}.json`);
}

function checkSessionDir() {
  if (!lstatSync(SESSION_DIR).isDirectory()) throw new Error("Session directory must not be a symlink.");
}

export function ensureSessionDir() {
  mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
  checkSessionDir();
  if (process.platform !== "win32") chmodSync(SESSION_DIR, 0o700);
  return SESSION_DIR;
}

function titleLine(messages) {
  for (const message of messages) {
    if (message?.role !== "user" || typeof message.content !== "string" || isInternalUserMessage(message.content)) continue;
    const line = message.content.split(/\r?\n/).find((entry) => entry.trim());
    const trimmed = line?.trim().replace(/^\/[a-z]+\s*/i, "");
    if (trimmed) return trimmed;
  }
  return "(no user message yet)";
}

function shortenTitle(line) {
  return line.length > SESSION_TITLE_CHARS ? `${line.slice(0, SESSION_TITLE_CHARS - 3)}...` : line;
}

export function sessionTitle(messages) {
  return shortenTitle(titleLine(messages));
}

// A name the user gives a conversation: one line of 1 to CUSTOM_TITLE_CHARS
// characters, control characters and runs of spaces turned into one space.
export function cleanConversationTitle(value) {
  if (typeof value !== "string") throw new Error("Enter a name for the conversation.");
  const title = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!title || title.length > CUSTOM_TITLE_CHARS) throw new Error(`Enter a name of 1 to ${CUSTOM_TITLE_CHARS} characters.`);
  return title;
}

// Whether a record keeps its conversation from History's budget (Keep). A
// save the user made before Keep existed (a manual save: neither a recovery
// record, an automatic save nor a scheduled run) carries no flag and was
// promised never to be removed automatically: it counts as kept.
function keptOf(payload) {
  if (typeof payload.kept === "boolean") return payload.kept;
  return payload.recovery !== true && payload.automatic !== true && typeof payload.scheduled !== "string";
}

const MESSAGE_ROLES = new Set(["user", "assistant", "tool"]);
const ASSISTANT_METADATA = ["refusal", "reasoning_content", "reasoning_details", "extra_content"];
const optionalText = (value) => value == null || typeof value === "string";

function hasValidMessageShape(message) {
  if (!record(message) || !MESSAGE_ROLES.has(message.role)) return false;
  if (!optionalText(message.content) || message.function_call !== undefined) return false;
  return message.role !== "assistant" || (optionalText(message.refusal) && optionalText(message.reasoning_content));
}

function hasObjectArguments(text) {
  try { return record(JSON.parse(text)); } catch { return false; }
}

// A call ID must be unique among the calls still waiting for their results.
function isValidToolCall(call, pending) {
  return record(call) && call.type === "function" && typeof call.id === "string" && call.id !== "" && !pending.has(call.id)
    && record(call.function) && typeof call.function.name === "string" && call.function.name !== ""
    && typeof call.function.arguments === "string" && hasObjectArguments(call.function.arguments);
}

// Reject malformed groups instead of filtering/truncating them into a different
// conversation. IDs need only be unique within a single pending call group.
export function validateSessionMessages(messages) {
  if (!Array.isArray(messages) || messages.length > MAX_SESSION_MESSAGES) {
    throw new Error(`Session messages must be an array of at most ${MAX_SESSION_MESSAGES} messages.`);
  }
  const pending = new Set();
  return messages.map((message, index) => {
    const invalid = () => { throw new Error(`Invalid session message/tool-call structure at index ${index}.`); };
    if (!hasValidMessageShape(message)) invalid();
    // Tool results must directly follow the assistant message that requested them.
    if (pending.size && message.role !== "tool") invalid();
    const clean = { role: message.role, content: message.content ?? null };
    if (message.role === "tool") {
      if (!pending.delete(message.tool_call_id) || typeof message.content !== "string") invalid();
      clean.tool_call_id = message.tool_call_id;
    } else if (message.tool_call_id !== undefined) invalid();
    if (message.tool_calls !== undefined) {
      if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length > MAX_TOOL_CALLS) invalid();
      clean.tool_calls = message.tool_calls.map((call) => {
        if (!isValidToolCall(call, pending)) invalid();
        pending.add(call.id);
        // Provider-specific signatures can live on calls as well as messages.
        return structuredClone(call);
      });
    }
    if (message.role === "user" && typeof message.sent_at === "string" && !Number.isNaN(Date.parse(message.sent_at))) {
      clean.sent_at = message.sent_at;
    }
    // An applied follow-up continues the same reply on replay. Older
    // readers ignore this field and still show the user's message.
    if (message.role === "user" && message.follow_up === true) clean.follow_up = true;
    // Tool groups this message's turn loaded (src/agent/root-frame.js); 6.4
    // drops the field, which only places their tools in a request.
    if (message.role === "user" && Array.isArray(message.tool_groups)) {
      const groups = message.tool_groups.filter((id) => typeof id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id)).slice(0, 32);
      if (groups.length) clean.tool_groups = groups;
    }
    if (message.role === "user" && Array.isArray(message.attachments)) {
      clean.attachments = message.attachments.slice(0, 10).filter((item) => record(item) && typeof item.path === "string" && typeof item.name === "string")
        .map(({ name, path, mime, kind, size }) => ({ name: name.slice(0, 200), path: path.slice(0, 4096), mime: String(mime ?? "").slice(0, 120),
          kind: ["image", "text", "file"].includes(kind) ? kind : "file", size: Number.isSafeInteger(size) ? size : 0 }));
    }
    if (message.role === "assistant") {
      for (const field of ASSISTANT_METADATA) {
        if (message[field] !== undefined) clean[field] = structuredClone(message[field]);
      }
    }
    // The conversation cannot end with requested calls that have no results.
    if (index === messages.length - 1 && pending.size) invalid();
    return clean;
  });
}

// Task state saved beside the messages. Invalid entries are dropped rather
// than failing the whole session: they are a convenience, not history.
const PLAN_STATUSES = new Set(["pending", "in_progress", "done", "blocked"]);
function validPlan(plan) {
  if (!Array.isArray(plan)) return [];
  return plan.slice(0, 30).filter((item) => record(item) && typeof item.text === "string" && item.text.trim() && PLAN_STATUSES.has(item.status))
    .map((item) => ({ text: item.text.slice(0, 200), status: item.status, ...stepNote(item), ...stepActivity(item) }));
}
// A personal skill is named after its file, and nothing stops a file from
// being called "weekly report.md", "inbox.v2.md" or "Prüfung.md". Any such
// name can be stored: up to 64 characters, no control characters and no path
// separators.
const storableSkillName = (name) => typeof name === "string" && name.trim() !== "" && name.length <= 64 && !/[\x00-\x1f\x7f\\/]/.test(name);
function validSkillNames(names) {
  return Array.isArray(names) ? names.filter(storableSkillName).slice(0, 20) : [];
}

// Loaded on-demand tool group ids (src/toolsets.js); unknown ids are dropped on restore.
function validToolGroupIds(ids) {
  return Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id)))].slice(0, 32) : [];
}

function pendingReplyQuote(quote, update, conversationId) {
  if (quote == null || update?.status !== "received") return {};
  if (!record(quote) || quote.conversationId !== conversationId ||
      typeof quote.replyId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(quote.replyId) ||
      typeof quote.digest !== "string" || !/^[0-9a-f]{64}$/.test(quote.digest) ||
      !Number.isSafeInteger(quote.start) || quote.start < 0 ||
      typeof quote.text !== "string" || !quote.text.trim() || quote.text.length > 4000 || !quote.text.isWellFormed()) {
    throw new Error("Invalid task update quote.");
  }
  const { replyId, digest, start, text } = quote;
  return { pendingQuote: { conversationId, replyId, digest, start, text } };
}

function validTaskUpdate(update, taskEvidence) {
  if (update == null) return null;
  if (!record(update) || !taskEvidence || update.taskId !== taskEvidence.taskId ||
      typeof update.text !== 'string' || !update.text.trim() || update.text.length > 50000 ||
      !['received', 'applied', 'cancelled'].includes(update.status) ||
      Object.keys(update).some(key => !['taskId', 'text', 'status'].includes(key))) {
    throw new Error('Invalid task update metadata.');
  }
  return { taskId: update.taskId, text: update.text, status: update.status };
}

function validTaskWorkspace(value, evidence) {
  if (value == null) return null;
  if (!record(value) || !evidence || value.taskId !== evidence.taskId || !Array.isArray(value.methods) || value.methods.length > 20 ||
      Object.keys(value).some(key => !['taskId', 'plan', 'methods'].includes(key))) throw new Error('Invalid task workspace metadata.');
  // A method whose name cannot be stored (a file name over 64 characters) is
  // left out, like an unstorable active skill. It must not fail the
  // checkpoint: that refuses every change for the rest of the task.
  const methods = value.methods.filter(method => !record(method) || typeof method.name !== 'string' || storableSkillName(method.name)).map(method => {
    if (!record(method) || !record(method.input) ||
        !storableSkillName(method.name) || method.input.name !== method.name ||
        method.receipt !== 'skill_loaded' || Object.keys(method.input).some(key => key !== 'name') ||
        Object.keys(method).some(key => !['name', 'input', 'receipt'].includes(key))) throw new Error('Invalid task method metadata.');
    return { name: method.name, input: { name: method.name }, receipt: method.receipt };
  });
  return { taskId: value.taskId, plan: validPlan(value.plan), methods };
}

// Tie the optional draft to a real exchange. A failed edit can be
// unanswered or have a plain reply reporting a guest failure. Verify
// every later message so a change, cancellation or report ends the chain.
function conversationHandoff(value, replies, messages, taskId, leadId) {
  const latest = replies.at(-1);
  if (!value || !latest || latest.taskId !== taskId) return null;
  let index = replies.length - 1;
  let end = messages.length;
  const carried = value.retryAfter ?? value.acknowledgedBy;
  if (carried !== undefined) {
    const guestFailure = reply => !value.direct && reply.outcome === "Partial";
    if (carried !== latest.id || latest.id === value.replyId ||
        (value.retryAfter !== undefined) !== (latest.outcome === "Needs attention" || guestFailure(latest))) return null;
    while (index >= 0 && replies[index].id !== value.replyId) {
      const reply = replies[index--];
      if (reply.updates.length) return null;
      if (isSuccess(reply.outcome) || guestFailure(reply)) {
        const answer = messages[--end];
        if (answer?.role !== "assistant" || answer.tool_calls?.length ||
            (!guestFailure(reply) && !acknowledgesWork(messages[end - 1]?.content))) return null;
      } else if (reply.outcome !== "Needs attention") return null;
      if (!value.direct && !isSuccess(reply.outcome)) end = beforeRevisionLookups(messages, end, reply);
      const message = messages[--end];
      if (!message || !isRealUserMessage(message) || message.sent_at !== reply.sentAt) return null;
    }
  }
  const reply = replies[index];
  const history = end === messages.length ? messages : messages.slice(0, end);
  const last = history.at(-1);
  if (!reply || last?.role !== "assistant" || last.tool_calls?.length || endsWithPost(history) ||
      history.findLast(isRealUserMessage)?.sent_at !== (reply.updates.at(-1) ?? reply.sentAt)) return null;
  const handoff = savedBotHandoff(value, reply, leadId);
  if (!handoff || !carried) return handoff;
  return value.retryAfter ? { ...handoff, retryAfter: latest.id } : { ...handoff, acknowledgedBy: latest.id };
}

export function serializeSession({ messages, summary = "", model = "", toolMode = "bridge", workspace = process.cwd(), conversationId = "", plan = [], activeSkills = [], taskEvidence = null, taskUpdate = null, taskWorkspace = null, openTask = null, toolGroups = [], approvalMode = null, taskNotes = [], directory = null, title, customTitle = false, kept, ...rest }) {
  if (typeof summary !== "string" || typeof model !== "string" || typeof workspace !== "string" ||
      typeof conversationId !== "string" || (conversationId && !SESSION_ID_PATTERN.test(conversationId)) ||
      !["bridge", "native"].includes(toolMode)) throw new Error("Invalid session metadata or tool mode.");
  const safeMessages = validateSessionMessages(messages);
  const evidence = validTaskEvidence(taskEvidence);
  const taskStart = validTaskStart(rest.taskStart, evidence?.taskId, safeMessages);
  const replies = savedReplies(rest.replyRecords);
  const outputs = savedOutputs(rest.outputFiles);
  const holds = savedKnowledgeHolds(rest.knowledgeHolds, replies, evidence);
  // Said as what it is, not as a fault of the workspace bound to the record.
  if (!evidence && taskEvidence != null && taskWorkspace != null) throw new Error('Invalid task evidence metadata: the task record cannot be saved.');
  const bound = validTaskWorkspace(taskWorkspace, evidence);
  const featureFields = validateFeatureSessionFields(rest, evidence?.taskId);
  const botHandoff = conversationHandoff(rest.botHandoff, replies, safeMessages, evidence?.taskId, featureFields.botChat);
  // customTitle: the title is a name the user gave the conversation (renamed
  // in the sidebar or in History), not one taken from its first message.
  let named = null;
  if (customTitle === true) { try { named = cleanConversationTitle(title); } catch { /* not a usable name: derived below */ } }
  return {
    version: 1, savedAt: nextSavedAt(),
    title: named ?? (typeof title === "string" && title.trim() ? title.trim().slice(0, SESSION_TITLE_CHARS) : sessionTitle(safeMessages)),
    ...(named ? { customTitle: true } : {}), ...(typeof kept === "boolean" ? { kept } : {}),
    model, workspace, toolMode, summary, conversationId, plan: bound?.plan ?? (evidence ? [] : validPlan(plan)),
    activeSkills: bound ? bound.methods.map(method => method.name) : (evidence ? [] : validSkillNames(activeSkills)),
    taskEvidence: evidence, taskUpdate: validTaskUpdate(taskUpdate, evidence), taskWorkspace: bound, ...featureFields,
    ...(taskStart && { taskStart }),
    ...pendingReplyQuote(rest.pendingQuote, taskUpdate, conversationId),
    ...(validPostId(rest.lastPostId) ? { lastPostId: rest.lastPostId } : {}),
    // The unfinished task a plain message continues (src/agent/continuation.js).
    ...(validOpenTask(openTask, evidence?.taskId) ? { openTask: validOpenTask(openTask, evidence.taskId) } : {}),
    toolGroups: validToolGroupIds(toolGroups), ...(["ask", "auto", "plan"].includes(approvalMode) ? { approvalMode } : {}),
    // The folder the chat chose to work in (src/workspace.js); absent when it
    // worked in `workspace`, the directory Gizmo was started from.
    ...(normalizeDirectory(directory) ? { directory: normalizeDirectory(directory) } : {}),
    ...(replies.length && { replyRecords: replies }),
    ...(outputs.length && { outputFiles: outputs }),
    ...(botHandoff && { botHandoff }),
    ...(holds.length || rest.knowledgeHolds !== undefined ? { knowledgeHolds: holds } : {}),
    taskNotes: normalizeTaskNotes(taskNotes), messages: safeMessages,
  };
}

const temporaryPath = () => join(SESSION_DIR, `.session-${process.pid}-${randomUUID()}.tmp`);

function removeTemporary(temporary) {
  try { unlinkSync(temporary); } catch (err) { if (err.code !== "ENOENT") throw err; }
}

// The order of the saves of each session id in this process. A save that
// finishes writing after a later one is in place (an asynchronous checkpoint
// overtaken by a save at a turn boundary, a release or a delete) is dropped
// instead of putting older state back.
// Only records being written asynchronously need an order. A synchronous
// save or removal supersedes every checkpoint already issued for that id.
const saveOrder = new Map();
function beginSave(id, ownerToken) {
  const order = saveOrder.get(id) ?? { id, issued: 0, placed: 0, pending: 0, ownerToken };
  saveOrder.set(id, order);
  order.pending++;
  return { order, serial: ++order.issued };
}
function markPlaced(id, serial, destination = id) {
  const order = saveOrder.get(id);
  if (!order) return;
  order.placed = serial ?? order.issued + 1;
  // A later snapshot may already be writing. It follows the live chat to
  // its new file, and a slower, older snapshot stays superseded.
  if (destination !== id) {
    saveOrder.delete(id);
    order.id = destination;
    saveOrder.set(destination, order);
  }
}
function endSave(order) {
  if (--order.pending) return;
  saveOrder.delete(order.id);
  if (order.release && order.placed) releaseRecovery(order.id, order.ownerToken, order.release);
}

// What a listing shows of a session: the fields History, the desktop, the
// terminal's /sessions and pruning read, never the task state (#525). A
// feature's field that keeps a record (a bot's chat) is listed too.
// session: a loaded session or a payload as written, recovery, owner and
// kept already settled.
const LISTED_FIELDS = ["title", "customTitle", "savedAt", "model", "workspace", "directory", "toolMode", "conversationId", "scheduled", "automatic"];
function listedMetadata(id, session, messageCount) {
  const listed = {};
  for (const field of [...LISTED_FIELDS, ...featureSessionKeepFields()]) if (session[field] != null) listed[field] = session[field];
  if (session.scheduled && session.scheduledBot !== undefined) listed.scheduledBot = session.scheduledBot;
  // Through JSON, like the file: a copy that holds exactly what was written.
  return { ...JSON.parse(JSON.stringify(listed)), recovery: session.recovery, owner: structuredClone(session.owner), kept: session.kept,
    id, file: sessionPath(id), messageCount };
}

// What a listing shows of a session, from the payload as it is written.
function writtenMetadata(id, payload) {
  return listedMetadata(id, { ...payload, recovery: payload.recovery === true,
    owner: Object.hasOwn(payload, "owner") ? payload.owner : { unknown: true }, kept: keptOf(payload) }, payload.messages.length);
}

const DIRECTORY_SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EISDIR", "EBADF"]);

// Flushes a folder's entries to disk, where the file system can.
function syncDirectory(path) {
  let fd;
  try { fd = openSync(path, "r"); fsyncSync(fd); }
  catch (error) { if (!DIRECTORY_SYNC_UNSUPPORTED.has(error?.code)) throw error; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// A timestamp can change without an edit. Only a checkpoint we wrote can
// prove that the same file still holds exactly the bytes we put there.
// Recheck the path after reading, and on every retry of a busy rename.
function unchangedCheckpoint(file, current, { stats, revision }) {
  if (!current?.isFile() || current.nlink !== 1n || !current.ino || current.dev !== stats.dev ||
      current.ino !== stats.ino || current.size !== stats.size || current.size > MAX_SESSION_BYTES) return false;
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    return opened.dev === current.dev && keyOf(opened) === keyOf(current) &&
      readFileRevision(fd, Number(current.size)) === revision && fileKey(file) === keyOf(current);
  } finally { closeSync(fd); }
}

function unchanged(file, expected, checkpoint) {
  if (expected === undefined) return true;
  const current = fileStats(file);
  return keyOf(current) === expected || (checkpoint?.revision && unchangedCheckpoint(file, current, checkpoint));
}

const changedSession = () => Object.assign(new Error("The saved conversation changed or was removed. It was left alone."), { code: "ESTALE" });

// Returns null only for a conflicting destination. I/O and lock errors
// still fail the save, including when trying a fresh name.
function tryPlaceSession(id, temporary, payload, { serial, ownerToken, revision, expectedKey, metadata = writtenMetadata(id, payload) }) {
  const file = sessionPath(id);
  const checkpoint = ownerToken && ownedRecoveries.get(id);
  const expected = ownerToken ? checkpoint?.key ?? null : expectedKey;
  const place = () => retryWhileBusy(() => {
    if (!unchanged(file, expected, checkpoint)) return false;
    renameSync(temporary, file);
    return true;
  });
  // Serialize a first claim or a History edit with other Gizmo writers.
  // Later checkpoints already have a single live owner.
  const placed = expected === null || expectedKey !== undefined ? withStoreLock(file, place, { waitMs: 0 }) : place();
  if (!placed) return null;
  markPlaced(id, serial);
  ownedRecoveries.delete(id);
  // Persist the directory entry on POSIX. Windows directory fsync is not
  // supported by Node; power-loss durability there requires platform testing.
  // The file is already in place, so a file system that cannot sync a folder
  // (some network and FUSE mounts; Windows, where the request-budget
  // scenario stands in for Linux) does not make the save fail.
  if (process.platform !== "win32") syncDirectory(SESSION_DIR);
  const written = rememberWritten(id, file, metadata.id === id ? metadata : { ...metadata, id, file });
  if (ownerToken && written) ownedRecoveries.set(id, { ownerToken, revision, ...written });
  return { id, file, payload };
}

// Only a live chat can move its already written snapshot to a fresh name.
// Don't release the conflicting file, even if it still names us. Move the
// outstanding writes only once the new checkpoint has succeeded.
function placeSession(id, temporary, payload, options) {
  const saved = tryPlaceSession(id, temporary, payload, options);
  if (saved) return saved;
  if (!options.allowNewId || !options.ownerToken || saveOrder.get(id)?.release) throw changedSession();
  const next = `recovery-${makeSessionId()}`;
  if (ownedRecoveries.has(next) || saveOrder.has(next)) throw changedSession();
  const fresh = tryPlaceSession(next, temporary, payload, options);
  if (!fresh) throw changedSession();
  markPlaced(id, options.serial, next);
  ownedRecoveries.delete(id);
  return { ...fresh, previousId: id };
}

function writeSession(id, payload, options) {
  const text = sessionText(payload, MAX_SESSION_BYTES);
  const revision = options?.ownerToken ? fileRevision(text) : undefined;
  ensureSessionDir();
  const temporary = temporaryPath();
  writeExclusiveFile(temporary, fd => {
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  });
  try { return placeSession(id, temporary, payload, { ...options, revision }); }
  catch (error) { removeTemporary(temporary); throw error; }
}

// --- Writing off the main thread ---------------------------------------------
// A checkpoint during a task (saveRecoveryAsync) must not hold the thread that
// also runs the desktop app. The file is written with asynchronous I/O, and a
// large conversation is also serialized in a worker thread (session-writer.js).

// Conversations from this size on are serialized in the worker: below it,
// copying the conversation to the worker costs about what it saves.
const WORKER_MIN_CHARS = 500_000;

function conversationChars(messages) {
  let total = 0;
  for (const message of messages) {
    total += message.content?.length ?? 0;
    for (const call of message.tool_calls ?? []) total += call.function.arguments.length;
  }
  return total;
}

let writer = null;
let writerUnavailable = false;
let writerJob = 0;
const writerJobs = new Map();

function failWriterJobs(error) {
  writer = null;
  for (const job of writerJobs.values()) job.reject(Object.assign(error, { writerFailed: true }));
  writerJobs.clear();
}

function sessionWriter() {
  if (writer) return writer;
  const worker = new Worker(new URL("./session-writer.js", import.meta.url));
  worker.on("message", ({ job, error, code, revision }) => {
    const waiting = writerJobs.get(job);
    writerJobs.delete(job);
    // The worker keeps the process alive only while a write is waiting.
    if (!writerJobs.size) worker.unref();
    if (!waiting) return;
    if (error) waiting.reject(Object.assign(new Error(error), code ? { code } : {}));
    else waiting.resolve(revision);
  });
  worker.on("error", (error) => { if (writer === worker) failWriterJobs(error); });
  worker.on("exit", () => { if (writer === worker) failWriterJobs(new Error("The session writer stopped.")); });
  worker.unref();
  writer = worker;
  return worker;
}

// Rejects with writerFailed set when the worker itself failed (the write is
// then done on this thread), and with the error of the write otherwise.
function writeInWorker(temporary, payload) {
  return new Promise((resolve, reject) => {
    const job = ++writerJob;
    try {
      const worker = sessionWriter();
      writerJobs.set(job, { resolve, reject });
      worker.ref();
      // The payload is copied here, so later changes to the state cannot reach the file.
      worker.postMessage({ job, temporary, payload, maxBytes: MAX_SESSION_BYTES });
    } catch (error) {
      writerJobs.delete(job);
      if (!writerJobs.size) writer?.unref();
      reject(Object.assign(error, { writerFailed: true }));
    }
  });
}

async function writeOnThisThread(temporary, payload) {
  const text = sessionText(payload, MAX_SESSION_BYTES);
  const revision = fileRevision(text);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
  } catch (error) { removeTemporary(temporary); throw error; }
  return revision;
}

// Digest the serialized bytes on the thread that writes them.
async function writeTemporary(payload) {
  if (!writerUnavailable && conversationChars(payload.messages) >= WORKER_MIN_CHARS) {
    const temporary = temporaryPath();
    try { return { temporary, revision: await writeInWorker(temporary, payload) }; }
    catch (error) {
      if (!error.writerFailed) throw error;
      removeTemporary(temporary);
      writerUnavailable = true;
    }
  }
  const temporary = temporaryPath();
  return { temporary, revision: await writeOnThisThread(temporary, payload) };
}

function sessionFileNames() {
  try { checkSessionDir(); return readdirSync(SESSION_DIR).filter((name) => name.endsWith(".json")); }
  catch (err) { if (err.code === "ENOENT") return []; throw err; }
}

// New runs name the bot as well as the job, so cancelling the job cannot
// reassign its conversation. Explicit null belongs to the main Gizmo bot.
// Older records only have the job and need a schedule lookup for recall.
// automaticRun: the permission stamp of a run the bot started by itself
// (src/automatic-work.js), on its checkpoint and its session, so recall can
// decide without the run's record (#1549). Older versions ignore it.
function scheduledFields(scheduled, scheduledBot, automaticRun) {
  if (typeof scheduled !== "string" || !JOB_ID_PATTERN.test(scheduled)) throw new Error("Invalid scheduled job id.");
  const run = { scheduled, ...(typeof automaticRun === "string" && { automaticRun }) };
  if (scheduledBot === undefined) return run;
  if (scheduledBot !== null && !isBotId(scheduledBot)) throw new Error("Invalid scheduled bot id.");
  return { ...run, scheduledBot };
}

// Saves the conversation as a new session. A save never fails because of a
// count: History's budget (pruneToBudget) removes the oldest conversations
// that are not kept, and never one the user kept.
// options.scheduledJob marks a scheduled run's session, pruned per job by
// pruneScheduledSessions. options.automatic marks a save Gizmo made by itself
// (a chat closing with recovery turned off): unlike a save the user asked
// for, it is replaced by a later record that holds the same conversation
// (removeRedundantCopies).
export function saveSession(state, { scheduledJob, scheduledBot, automaticRun, automatic = false } = {}) {
  const payload = serializeSession({ ...state, conversationId: state.conversationId || makeSessionId() });
  if (scheduledJob !== undefined) {
    const run = scheduledFields(scheduledJob, scheduledBot, automaticRun);
    return writeSession(`${SCHEDULED_PREFIX}${scheduledJob}-${makeSessionId()}`, { ...payload, ...run });
  }
  return writeSession(makeSessionId(), automatic ? { ...payload, automatic: true } : payload);
}

// The search index (learning/session-index-store.js) holds every session's
// title and word counts, and the stored listing its title and task state.
// They go when the session goes. Best effort: removing the session has
// already succeeded, and the next search or listing drops whatever is still
// held of a session that no longer exists.
function forgetIndexed(ids) {
  try { forgetIndexedSessions(ids); } catch { /* see above */ }
  try { forgetListed(ids); } catch { /* see above */ }
}

// A newer session format can share results with an older, readable record.
// Never infer that a conversation is gone from a listing with hidden files.
function savedConversations(sessions) {
  if (!sessions) return null;
  const saved = new Set(sessions.map(entry => entry.conversationId || entry.id));
  if (sessions.length !== metadataCache.size) {
    for (const entry of metadataCache.values()) if (entry.unlistedId) saved.add(entry.unlistedId);
  }
  return saved;
}

// A conversation's saved tool results (src/result-store.js) go with its
// last record: conversations is the conversation ids of records just
// removed, and a folder goes only when no record of it is left.
function dropStoredResults(conversations) {
  if (!conversations.length) return;
  let remaining;
  try { remaining = savedConversations(completeListing()); } catch { return; }
  if (!remaining) return;
  const gone = new Set(conversations.filter(id => !remaining.has(id)));
  for (const id of gone) {
    removeConversationResults(id);
    forgetTaskQueue(id);
    removeSideQuestions(id);
  }
  if (gone.size) pruneFileChanges({ conversations: gone });
}

// Only delete the revision we examined. An edit or a Keep made while
// housekeeping was working on the listing gets another look next time.
function removeRecord(id, key) {
  const file = sessionPath(id);
  withStoreLock(file, () => {
    if (!unchanged(file, key)) throw changedSession();
    unlinkSync(file);
  }, { waitMs: 0 });
  ownedRecoveries.delete(id);
  markPlaced(id);
  return file;
}

function pruneListed(id) {
  const key = listedKey(id);
  if (!key) return false;
  try { removeRecord(id, key); return true; }
  catch (error) {
    if (["ELOCKED", "ESTALE", "ENOENT"].includes(error.code)) return false;
    throw error;
  }
}

// Interrupted runs leave checkpoints. A running process's checkpoint and
// anything kept or reopened by the user are outside the job's rotation.
function prunableRun(entry, jobId, openChats) {
  return entry.scheduled === jobId && !entry.kept && !openChats.has(entry.id) &&
    !(entry.recovery && ownerAlive(entry.owner));
}

// Keeps the newest `keep` sessions of one scheduled job, counting the
// checkpoints its interrupted runs left (ids sort by time after their prefix).
export function pruneScheduledSessions(jobId, keep, newestId) {
  if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) throw new Error("Invalid scheduled job id.");
  const openChats = openChatRecords();
  if (!openChats) return;
  // A clock correction must never discard the session just saved.
  const time = ({ id, recovery }) => id.slice(recovery ? id.indexOf("-") + 1 : SCHEDULED_PREFIX.length + jobId.length + 1);
  const listing = completeListing();
  if (!listing) return;
  const sessions = listing.filter(entry => prunableRun(entry, jobId, openChats))
    .sort((a, b) => Number(a.id === newestId) - Number(b.id === newestId) || time(a).localeCompare(time(b)));
  const removed = [];
  const conversations = [];
  try {
    for (const session of sessions.slice(0, Math.max(0, sessions.length - keep))) {
      // Recheck the file before deletion, even if the listing came from cache.
      let current;
      try { current = loadSession(session.id); } catch { continue; }
      if (!prunableRun(current, jobId, openChats) || !pruneListed(session.id)) continue;
      conversations.push(current.conversationId || current.id);
      removed.push(session.id);
    }
  } finally { forgetIndexed(removed); dropStoredResults(conversations); }
}

// A session file that cannot be read (empty, cut short, garbage: not a JSON
// object) is damaged. The store layer (src/core/store.js, kind "session")
// moves it to sessions/unreadable, all of them kept, and reports
// store_unreadable with the store's name only; History counts them
// (unreadableSessionCount). A readable file of another version or shape is
// not damaged (a newer release may have written it): it is left in place
// and only skipped, as before. Sessions are up to MAX_SESSION_BYTES, so they
// are set aside, never copied.
const parseSessionFile = jsonObjectParser("Not a session file.");

const sessionStore = (file) => defineStore({ name: "session", path: file, kind: "session", parse: parseSessionFile, empty: () => null });

export const UNREADABLE_SESSIONS_DIR = join(SESSION_DIR, "unreadable");

// How many session files were set aside as unreadable, and where people
// find them.
export function unreadableSessions() {
  let count = 0;
  try {
    checkSessionDir();
    if (lstatSync(UNREADABLE_SESSIONS_DIR).isDirectory()) {
      count = readdirSync(UNREADABLE_SESSIONS_DIR, { withFileTypes: true }).filter((entry) => entry.isFile()).length;
    }
  }
  catch { /* none set aside */ }
  return { count, folder: `${DATA_DIR_LABEL}/sessions/unreadable` };
}

function readSessionFile(id) {
  const file = sessionPath(id);
  checkSessionDir();
  const stats = lstatSync(file, { bigint: true });
  if (!stats.isFile() || stats.size > MAX_SESSION_BYTES) throw new Error("Session must be a regular file within the size limit.");
  const { value: payload, incident } = sessionStore(file).check();
  if (incident?.outcome === "unrepaired") throw Object.assign(new Error("This conversation could not be read and could not be moved to sessions/unreadable. It remains in place."), { code: "ESESSIONUNREADABLE" });
  if (incident) throw Object.assign(new Error("This conversation could not be read; it was moved to sessions/unreadable."), { code: "ESESSIONUNREADABLE" });
  if (payload === null) throw Object.assign(new Error("Session not found."), { code: "ENOENT" });
  return { payload, stats };
}

// A session file as stored (raw: every field, those this version does not
// know too) and as this version reads it (session: validated, with the
// listing's defaults for recovery, owner and kept filled in).
function readStoredSession(id, { payload, stats } = readSessionFile(id)) {
  if (payload.version !== 1) throw new Error("Unsupported session version.");
  const validated = serializeSession({ ...payload, workspace: payload.workspace ?? "", conversationId: payload.conversationId || id });
  const session = { ...validated, savedAt: typeof payload.savedAt === "string" ? payload.savedAt : stats.mtime.toISOString(),
    recovery: payload.recovery === true, owner: Object.hasOwn(payload, "owner") ? payload.owner : { unknown: true },
    ...(typeof payload.scheduled === "string" && JOB_ID_PATTERN.test(payload.scheduled)
      ? scheduledFields(payload.scheduled, payload.scheduledBot, payload.automaticRun) : {}),
    ...(payload.automatic === true && payload.recovery !== true ? { automatic: true } : {}), kept: keptOf(payload) };
  return { raw: payload, session, key: keyOf(stats) };
}

// Changes a few top-level fields of a stored record in place (a name, Keep,
// a released owner): the file as it was, every field a newer release wrote
// and every message as stored, plus the change. The record was validated
// when it was read; nothing this version only fills in for a listing
// (owner, recovery, kept) is written (#909). The record keeps its date: a
// file without savedAt gets the one it was listed under (its old mtime).
function rewriteStoredSession(id, { raw, session, key }, change) {
  const payload = { ...raw, ...(typeof raw.savedAt === "string" ? {} : { savedAt: session.savedAt }), ...change };
  return writeSession(id, payload, { expectedKey: key, metadata: writtenMetadata(id, { ...session, ...change }) });
}

// Opening a session first routes it to its chat, then resumes it. Pass only
// a routing ticket between those steps. Neither a renderer object nor a
// caller editing the routing fields can supply the conversation to restore.
const preparedResumes = new WeakMap();
export function prepareResume(id) {
  const { session, key } = readStoredSession(id);
  const ticket = Object.freeze({ id, conversationId: session.conversationId, botChat: session.botChat,
    workspace: session.workspace, directory: session.directory });
  preparedResumes.set(ticket, { session, key });
  return ticket;
}

export function loadSession(id, { redactTitle, resume } = {}) {
  const prepared = preparedResumes.get(resume);
  if (prepared && !redactTitle) {
    preparedResumes.delete(resume);
    checkSessionDir();
    if (resume.id !== id || !sessionKeyHolds(id, prepared.key)) throw new Error("The saved conversation changed. Open it again.");
    return { ...prepared.session, id, file: sessionPath(id) };
  }
  const { raw, session } = readStoredSession(id);
  if (redactTitle) {
    // A cut inside a credential can hide its shape from the redactor. Use the
    // whole source line for automatic titles and the original field for older
    // or named records. The title shown locally stays exactly as saved.
    const line = titleLine(session.messages);
    if (!session.customTitle && session.title === shortenTitle(line)) session.title = shortenTitle(redactTitle(line));
    else {
      const source = typeof raw.title === "string" ? raw.title.trim() : session.title;
      session.title = redactTitle(source).slice(0, session.customTitle ? CUSTOM_TITLE_CHARS : SESSION_TITLE_CHARS);
    }
  }
  return { ...session, id, file: sessionPath(id) };
}

// Whether a session file with this id is on disk; its contents are not read.
export function sessionExists(id) {
  try { checkSessionDir(); return lstatSync(sessionPath(id)).isFile(); } catch { return false; }
}

// Parsed metadata per file name, reused while the file's identity, size and
// modification time are unchanged. Invalid files are cached as null too, so
// a corrupt 8 MB file is not re-parsed on every listing.
const metadataCache = new Map();
const listedKey = id => metadataCache.get(`${id}.json`)?.key;

// The cache outlives the process (session-listing-store.js), so a listing
// reads only the files that changed since any Gizmo process last listed
// them. Kept there: the records nobody is writing. A record a chat is still
// working in is rewritten at every checkpoint and would rewrite the stored
// listing as often; it is stored once the chat lets go of it. Files that
// cannot be read are not stored either, so each new process (possibly a
// newer version that can read them) looks at them once.
// A crashed writer may never clear its owner. Once it is demonstrably
// gone, cache the record too. Keep the PID and start time for a fresh
// liveness check, but never put an ownership token in the listing.
const storedInListing = metadata => Boolean(metadata) && (!metadata.recovery || !ownerAlive(metadata.owner));

function storedMetadata(metadata) {
  if (!metadata.recovery || !metadata.owner) return metadata;
  const { pid, startedAt } = metadata.owner;
  return { ...metadata, owner: { pid, startedAt } };
}
let storedListingLoaded = false;
let storedListingStale = false;

function loadStoredListing() {
  if (storedListingLoaded) return;
  storedListingLoaded = true;
  for (const [name, entry] of readStoredListing()) {
    if (!metadataCache.has(name)) metadataCache.set(name, { key: entry.key, metadata: entry.metadata, stored: true });
  }
}

// Best effort: the stored listing only saves reading files again.
function saveStoredListing() {
  if (!storedListingStale) return;
  storedListingStale = false;
  try {
    const entries = [...metadataCache].filter(([, entry]) => entry.stored)
      .map(([name, { key, metadata }]) => [name, { key, metadata: storedMetadata(metadata) }]);
    writeStoredListing(entries, sessionKeyHolds);
  } catch { storedListingStale = true; }
}

function forgetCached(name) {
  if (metadataCache.get(name)?.stored) storedListingStale = true;
  metadataCache.delete(name);
  differingPairs.delete(name.slice(0, -5));
}

// Removed sessions leave the stored listing at once, like the search index.
function forgetListed(ids) {
  if (!ids.length) return;
  for (const id of ids) forgetCached(`${id}.json`);
  forgetStoredEntries(ids);
}

// The size on disk of a session's file as of the last listing (0 when it has
// not been listed). The size is part of the file's key.
export function sessionFileBytes(id) {
  return Number(listedKey(id)?.split(":")[1] ?? 0) || 0;
}

function keyOf(stats) {
  return stats ? `${stats.mtimeNs}:${stats.size}:${stats.ino}:${stats.isFile()}:${stats.ctimeNs}` : null;
}

const fileStats = file => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const fileKey = file => keyOf(fileStats(file));

// Revalidate before publishing cache entries from a worker. A stable
// listing alone never authorizes a read, a rewrite or a deletion.
export function sessionKeyHolds(id, key) {
  try { return Boolean(key) && fileKey(sessionPath(id)) === key; }
  catch { return false; }
}

// A file this process just wrote is listed from what was written, so the
// next listing does not read a possibly large conversation back to show its
// title. Any later change to the file changes its key and is read as before.
function rememberWritten(id, file, metadata) {
  const name = `${id}.json`;
  const stored = storedInListing(metadata);
  if (stored || metadataCache.get(name)?.stored) storedListingStale = true;
  try {
    const stats = fileStats(file);
    if (!stats) return forgetCached(name);
    const key = keyOf(stats);
    metadataCache.set(name, { key, metadata, stored });
    return { key, stats };
  }
  catch { forgetCached(name); }
}

function sessionMetadata(name, uncached) {
  let key;
  try { key = fileKey(join(SESSION_DIR, name)); } catch { forgetCached(name); return null; }
  if (!key) { forgetCached(name); return null; }
  const cached = metadataCache.get(name);
  if (cached?.key === key && (!cached.metadata || `${cached.metadata.id}.json` === name)) return cached.metadata;
  if (uncached) {
    // Until the metadata is read we know only when the file last changed.
    uncached.push({ name, key, modified: BigInt(key.split(":", 1)[0]) });
    return null;
  }
  return readMetadata(name, key);
}

function readMetadata(name, key) {
  const id = name.slice(0, -5);
  let metadata = null, conversationId = id;
  try {
    const file = readSessionFile(id);
    const savedId = file.payload.conversationId;
    if (typeof savedId === "string" && SESSION_ID_PATTERN.test(savedId)) conversationId = savedId;
    const { session } = readStoredSession(id, file);
    metadata = listedMetadata(id, session, session.messages.length);
  } catch (error) {
    // Cache unsupported formats, but retry I/O failures and unfinished
    // repairs even when the file's size and timestamps have not changed.
    if (error.code) { forgetCached(name); return null; }
  }
  const stored = storedInListing(metadata);
  if (stored || metadataCache.get(name)?.stored) storedListingStale = true;
  metadataCache.set(name, { key, metadata, stored, ...(!metadata ? { unlistedId: conversationId } : {}) });
  return metadata;
}

function listing(maxReads, check) {
  let names;
  try { names = sessionFileNames(); } catch { return { sessions: [], incomplete: true }; }
  loadStoredListing();
  const present = new Set(names);
  for (const name of metadataCache.keys()) if (!present.has(name)) forgetCached(name);
  const sessions = [], uncached = [];
  for (const name of names) {
    check?.();
    const metadata = sessionMetadata(name, uncached);
    if (metadata) sessions.push(metadata);
  }
  const incomplete = uncached.length > maxReads;
  if (incomplete) uncached.sort((a, b) => Number(b.modified - a.modified));
  for (const { name, key } of uncached.slice(0, maxReads)) {
    check?.();
    const metadata = readMetadata(name, key);
    if (metadata) sessions.push(metadata);
  }
  saveStoredListing();
  sessions.sort((a, b) => b.savedAt.localeCompare(a.savedAt) || b.id.localeCompare(a.id));
  return { sessions, incomplete: incomplete || metadataCache.size !== names.length };
}

// History can show the records we could read. Destructive housekeeping
// needs every file accounted for, including records sharing a conversation.
function completeListing() {
  const { sessions, incomplete } = listing(Infinity);
  return incomplete ? null : sessions;
}

export function listSessions() {
  return listing(Infinity).sessions.map(metadata => structuredClone(metadata));
}

// Recall and history need identity, ownership and ordering, never the raw
// titles from a cache. Bound the work to fill a cold listing as well as the index.
export function recallCandidates(maxReads, check) {
  const { sessions, incomplete } = listing(maxReads, check);
  return { incomplete, sessions: sessions.map(({ id, conversationId, botChat, scheduled, scheduledBot, savedAt, kept }) =>
    ({ id, conversationId, botChat, scheduled, scheduledBot, savedAt, kept, key: listedKey(id),
      changing: !metadataCache.get(`${id}.json`)?.stored })) };
}

// Records written by this build carry the owner's start time, so an owner
// from before the last reboot reads as dead even if its PID was reused.
function ownerAlive(owner) {
  if (owner === null) return false;
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return true;
  return processAlive(owner.pid, owner.startedAt);
}

export function assertRecoveryAvailable(session, ownerToken) {
  const own = typeof ownerToken === "string" && session.owner?.token === ownerToken && session.owner?.pid === process.pid;
  if (session.recovery && !own && ownerAlive(session.owner)) {
    throw new Error("Recovery belongs to a running Gizmo process or has unknown ownership. Close that conversation/process or inspect the record before resuming or deleting it.");
  }
}

function pruneAbandonedTemps() {
  let entries;
  try { checkSessionDir(); entries = readdirSync(SESSION_DIR, { withFileTypes: true }); }
  catch (err) { if (err.code === "ENOENT") return; throw err; }
  for (const entry of entries) {
    const match = /^\.session-(\d+)-[0-9a-f-]{36}\.tmp$/.exec(entry.name);
    if (!entry.isFile() || !match || ownerAlive({ pid: Number(match[1]) })) continue;
    try { unlinkSync(join(SESSION_DIR, entry.name)); }
    catch (err) { if (err.code !== "ENOENT") throw err; }
  }
}

// Records a feature keeps (a bot's chat conversation): the newest record per
// key is never removed. Expects newest-first order.
function withoutKeptRecords(entries) {
  const kept = new Set();
  return entries.filter((entry) => {
    const key = featureSessionKeepKey(entry);
    if (!key || kept.has(key)) return true;
    kept.add(key);
    return false;
  });
}

// The recovery records the desktop's open chats reopen from, read from the
// saved chat list: that list is a chat's only link to its conversation. Any
// Gizmo process may prune (the desktop quitting, a scheduled run, the
// terminal), so the list on disk is what all of them consult. Returns null
// when the list exists but cannot be read; nothing is pruned then.
function openChatRecords(path = OPEN_CHATS_PATH) {
  let data;
  try { data = JSON.parse(readFileSync(path, "utf8")); }
  catch (err) { return err.code === "ENOENT" ? new Set() : null; }
  if (!Array.isArray(data?.chats) || (data.moreChats !== undefined && !Array.isArray(data.moreChats))) return null;
  // The desktop keeps overflow chats beside the list older releases open.
  const rows = data.chats.concat(data.moreChats ?? []);
  return new Set(rows.map((chat) => chat?.sessionId).filter((id) => typeof id === "string"));
}

// --- Copies a newer record has made redundant -------------------------------
// No conversation is removed here: every one is kept until the user deletes
// it. What is removed is a second copy. Reopening a conversation never
// rewrites the record it is read from (see groupSessionsByConversation): it
// goes on in a new record that starts as a copy, and with recovery off every
// automatic save is a new file. Each restart of the desktop app would so
// leave one more full copy of every open chat's conversation behind.
//
// A record Gizmo wrote by itself is removed once nothing reopens from it and
// the newest record of the same conversation holds every message it holds,
// in the same order. A save the user asked for, a record a process may still
// be writing, the record an open chat reopens from, a feature's kept record
// (a bot's chat) and a conversation that went on differently in two records
// are all left alone.
const writtenUnasked = (entry) => !entry.scheduled && (entry.automatic === true || (entry.recovery === true && !ownerAlive(entry.owner)));

// A kept record is not made redundant by one that is not: removing it would
// drop the conversation's Keep.
function holdsWholeConversation(newer, older) {
  // Loading normalizes messages and drops unknown fields. Compare the
  // original records before deleting the only copy of newer-version data.
  return (!older.session.kept || newer.session.kept) && (!older.session.summary || older.session.summary === newer.session.summary)
    && older.raw.messages.length <= newer.raw.messages.length
    && older.raw.messages.every((message, index) => isDeepStrictEqual(message, newer.raw.messages[index]))
    && Object.keys(older.raw).every(key => Object.hasOwn(older.session, key) || isDeepStrictEqual(older.raw[key], newer.raw[key]));
}

// Pairs already compared and found to differ, by older record: they are not
// read again until one of the two changes.
const differingPairs = new Map();

// Reads both records again: a listing alone is never permission to delete.
function isRedundantCopy(older, newest) {
  if (older.messageCount > newest.messageCount) return false;
  const pair = `${listedKey(older.id)} ${newest.id} ${listedKey(newest.id)}`;
  if (differingPairs.get(older.id) === pair) return false;
  let redundant = false;
  try {
    const [current, successor] = [readStoredSession(older.id), readStoredSession(newest.id)];
    if (current.key !== listedKey(older.id) || successor.key !== listedKey(newest.id)) return false;
    redundant = writtenUnasked(current.session) && current.session.conversationId === successor.session.conversationId && holdsWholeConversation(successor, current);
  } catch { return false; } // A failed read says nothing about whether the two records differ.
  if (redundant) differingPairs.delete(older.id); else differingPairs.set(older.id, pair);
  return redundant;
}

function removeRedundantCopies(openChats, sessions, stillClosed) {
  const removable = new Set(withoutKeptRecords(sessions.filter(writtenUnasked)).filter((entry) => !openChats.has(entry.id)).map((entry) => entry.id));
  const byId = new Map(sessions.map((entry) => [entry.id, entry]));
  const removed = [];
  try {
    for (const newest of groupSessionsByConversation(sessions)) {
      // A scheduled run's session is pruned per job, so it is never the
      // reason to remove another record.
      if (newest.scheduled) continue;
      for (const id of newest.ids.slice(1)) {
        if (!removable.has(id) || !isRedundantCopy(byId.get(id), newest)) continue;
        if (stillClosed(id) && sessionKeyHolds(newest.id, listedKey(newest.id)) && pruneListed(id)) removed.push(id);
      }
    }
  } finally { forgetIndexed(removed); }
  return removed.length;
}

// --- History's budget -----------------------------------------------------------
// Every conversation is kept until the user deletes it, within one budget:
// HISTORY_MAX_CONVERSATIONS conversations and HISTORY_MAX_BYTES of session
// files. Past either, the oldest conversations that may go are removed, whole,
// until both hold again. One may go when it is not kept (Keep, or a save made
// before Keep existed), does not belong to an existing job (pruned per job), and
// none of its records is held by a running Gizmo, reopened by an open desktop
// chat or kept by a feature (a bot's chat conversation).

// Conversation storage and limits (Settings, Data and transfer). Scheduled
// runs' sessions take space but are not counted as conversations.
export function historyStorage() {
  const sessions = listSessions();
  const conversations = groupSessionsByConversation(sessions).filter((group) => !group.scheduled);
  return {
    unreadable: unreadableSessions(),
    conversations: conversations.length, kept: conversations.filter((group) => group.kept).length,
    bytes: sessions.reduce((total, entry) => total + sessionFileBytes(entry.id), 0),
    limits: { conversations: HISTORY_MAX_CONVERSATIONS, bytes: HISTORY_MAX_BYTES },
  };
}

// Read again before removal: a listing alone is never permission to delete.
function mayPruneRecord(id, openChats, scheduled) {
  if (openChats.has(id)) return false;
  try {
    const file = sessionPath(id);
    // Check every member before deleting the first. A lock left by a dead
    // writer can still be reclaimed, without waiting for a live writer.
    if (existsSync(`${file}.lock`)) withStoreLock(file, () => {}, { waitMs: 0 });
    const { session: current, key } = readStoredSession(id);
    return key === listedKey(id) && !current.kept && current.scheduled === scheduled && !(current.recovery && ownerAlive(current.owner));
  } catch { return false; }
}

function pruneToBudget(openChats, limits, sessions, stillClosed) {
  const groups = groupSessionsByConversation(sessions);
  let count = groups.filter((group) => !group.scheduled).length;
  let bytes = sessions.reduce((total, entry) => total + sessionFileBytes(entry.id), 0);
  const within = () => count <= limits.conversations && bytes <= limits.bytes;
  if (within()) return;
  const featureKept = new Set(sessions.map((entry) => entry.id));
  for (const entry of withoutKeptRecords(sessions)) featureKept.delete(entry.id);
  const byId = new Map(sessions.map((entry) => [entry.id, entry]));
  const jobs = bytes > limits.bytes && sessions.some((entry) => entry.scheduled) ? jobIdsForPruning() : null;
  const mayGo = (group) => !group.kept && !hasPendingTasks(group.conversationId || group.id) && group.ids.every((id) => {
    const entry = byId.get(id);
    return !openChats.has(id) && !featureKept.has(id) && entry.scheduled === group.scheduled && !(entry.recovery && ownerAlive(entry.owner));
  });
  const removed = [];
  const conversations = [];
  try {
    // Oldest first: groups come newest first.
    for (const group of [...groups].reverse()) {
      if (within()) break;
      // A removed job will never run its own rotation again. Its runs
      // count only toward the byte limit, even after the job is gone.
      if (group.scheduled && (bytes <= limits.bytes || !jobs || jobs.has(group.scheduled))) continue;
      if (!mayGo(group) || !group.ids.every((id) => mayPruneRecord(id, openChats, group.scheduled))) continue;
      let complete = true;
      for (const id of group.ids) {
        const size = sessionFileBytes(id);
        if (!stillClosed(id) || !pruneListed(id)) { complete = false; break; }
        removed.push(id);
        bytes -= size;
      }
      if (!complete) continue;
      conversations.push(group.conversationId || group.id);
      if (!group.scheduled) count--;
    }
  } finally { forgetIndexed(removed); dropStoredResults(conversations); }
  return removed.length;
}

// Housekeeping at startup and whenever a chat lets go of its record: removes
// temporary files of writers that died, copies made redundant (above) and,
// past History's budget, the oldest conversations that may go. It runs in any
// Gizmo process, the desktop app or not. The name is from when only the
// newest ten closed conversations survived it. limits: for tests.
export function pruneRecoverySessions({ openChats, limits = { conversations: HISTORY_MAX_CONVERSATIONS, bytes: HISTORY_MAX_BYTES } } = {}) {
  pruneAbandonedTemps();
  pruneFileChanges();
  // Opening a chat can race a background scan. Consult the persisted open
  // list again immediately before destructive work. An unreadable list
  // never authorizes removal. Tests can supply their own open-chat set.
  const current = openChats === undefined ? openChatRecords : () => openChats;
  const stillClosed = id => current()?.has(id) === false;
  openChats = current();
  if (openChats === null) return;
  // Share one snapshot unless a pass actually removed records. Most chat
  // releases then inspect each file only once and never clone the listing.
  let sessions = completeListing();
  if (sessions && removeRedundantCopies(openChats, sessions, stillClosed)) sessions = completeListing();
  if (sessions && pruneToBudget(openChats, limits, sessions, stillClosed)) sessions = completeListing();
  const saved = savedConversations(sessions);
  if (saved) try { sweepToolResults({ saved }); } catch { /* next time */ }
}

const inUse = (session) => session.recovery && ownerAlive(session.owner);

// Those of the records `ids` that a running Gizmo process (this one too)
// holds, which updateSavedConversation leaves alone. Throws when one cannot
// be read.
export const heldSessions = (ids) => ids.filter((id) => inUse(readStoredSession(id).session));

// Names a saved conversation or keeps it (History): changes { title } (a
// name the user gave it) or { kept }. Each of the records `ids` that no
// running Gizmo holds is rewritten with the change; its date and contents
// stay as they were. A record a running chat holds is that chat's to write:
// the desktop gives the change to the chat. Returns { updated, held }: how
// many records were rewritten and how many were left to the process holding them.
export function updateSavedConversation(ids, changes = {}) {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string")) throw new Error("Invalid conversation.");
  const keys = Object.keys(changes);
  if (keys.length !== 1 || !["title", "kept"].includes(keys[0])) throw new Error("Invalid conversation change.");
  if (keys[0] === "kept" && typeof changes.kept !== "boolean") throw new Error("Invalid conversation change.");
  const update = keys[0] === "title" ? { title: cleanConversationTitle(changes.title), customTitle: true } : { kept: changes.kept };
  let updated = 0, held = 0;
  for (const id of ids) {
    const stored = readStoredSession(id);
    const payload = stored.session;
    if (inUse(payload)) { held++; continue; }
    if (update.customTitle ? payload.customTitle === true && payload.title === update.title : payload.kept === update.kept) continue;
    rewriteStoredSession(id, stored, update);
    updated++;
  }
  return { updated, held };
}

// A background learning review can finish after /new releases its chat.
// Append only to the exact released checkpoint. The usual file identity
// check prevents replacing a concurrent edit or reviving a deleted chat.
export function releasedReplyWriter(id, conversationId, replyId) {
  const stored = readStoredSession(id);
  const { session, raw } = stored;
  if (!session.recovery || session.owner !== null || session.conversationId !== conversationId ||
      session.knowledgeHolds?.length || !session.replyRecords?.some(reply => reply.id === replyId && !reply.feedback)) return null;
  const index = raw.replyRecords.findLastIndex(reply => reply?.id === replyId);
  const original = raw.replyRecords[index];
  return action => {
    const [checked] = savedReplies([{ ...original, actions: [action] }]);
    if (!checked?.actions.length) return false;
    const actions = Array.isArray(original.actions) ? original.actions : [];
    const replyRecords = raw.replyRecords.with(index, { ...original,
      actions: [...actions.slice(1 - MAX_REPLY_ITEMS), checked.actions[0]],
      ...(actions.length >= MAX_REPLY_ITEMS && { more: true }) });
    rewriteStoredSession(id, stored, { replyRecords });
    return true;
  };
}

// Recovery ids this process wrote, with their owner token and file identity.
// A checkpoint to one of these skips re-reading its own (possibly large) file.
const ownedRecoveries = new Map();
const RECOVERY_IN_USE = "Recovery belongs to another instance (possibly a running Gizmo process). Use a fresh checkpoint ID; old files are never reclaimed.";

// An idle chat can skip its last write only if the file still holds the
// checkpoint it saved. Otherwise let a normal save verify it or move on.
export function recoveryIsCurrent(id, ownerToken) {
  const checkpoint = ownedRecoveries.get(id);
  if (!checkpoint || checkpoint.ownerToken !== ownerToken) return false;
  try { checkSessionDir(); return fileKey(sessionPath(id)) === checkpoint.key; }
  catch { return false; }
}

function assertRecoveryWritable(id, ownerToken) {
  // A missing path does not free an id that this process is still using.
  const owned = ownedRecoveries.get(id);
  const claim = owned ?? saveOrder.get(id);
  if (claim && claim.ownerToken !== ownerToken) throw new Error(RECOVERY_IN_USE);
  if (owned || !existsSync(sessionPath(id))) return;
  const { session: existing, key } = readStoredSession(id);
  if (!existing.recovery) throw new Error("Refusing to replace a manual save with recovery data.");
  if (existing.owner?.pid !== process.pid || existing.owner?.token !== ownerToken) throw new Error(RECOVERY_IN_USE);
  ownedRecoveries.set(id, { ownerToken, key });
}

// state.scheduled: the job of a scheduled or bot run, kept on its checkpoint.
function recoveryPayload(state, id, ownerToken) {
  if (typeof ownerToken !== "string" || !ownerToken) throw new Error("Recovery requires an instance owner token.");
  assertRecoveryWritable(id, ownerToken);
  const { scheduled, scheduledBot, automaticRun, ...conversation } = state;
  const run = scheduled === undefined ? {} : scheduledFields(scheduled, scheduledBot, automaticRun);
  return { ...serializeSession({ ...conversation, conversationId: conversation.conversationId || id }), recovery: true,
    ...run, owner: { pid: process.pid, token: ownerToken, startedAt: PROCESS_STARTED_AT } };
}

// A caller that can update its reopen target may opt into a fresh id on
// conflict. The result then includes previousId. Fixed-id writes stay strict.
export function saveRecovery(state, id, ownerToken, { allowNewId = false } = {}) {
  // No prune here: checkpoints run at every tool boundary, and pruning parses
  // every session file. New recovery records only appear per conversation, so
  // startup and releaseRecovery prune often enough.
  return writeSession(id, recoveryPayload(state, id, ownerToken), { ownerToken, allowNewId });
}

// The same checkpoint without holding the thread while it is written. The
// state is validated and copied before this returns, so what is saved is the
// conversation as it was at the call. Resolves once the record is on disk and
// in place, with superseded: true when a later save of the same record (a
// turn boundary, a release, a delete) was put in place first: the newer state
// is then the one on disk.
export async function saveRecoveryAsync(state, id, ownerToken, { allowNewId = false } = {}) {
  const payload = recoveryPayload(state, id, ownerToken);
  const metadata = writtenMetadata(id, payload);
  ensureSessionDir();
  const { order, serial } = beginSave(id, ownerToken);
  let temporary, revision;
  try {
    ({ temporary, revision } = await writeTemporary(payload));
    if (order.placed > serial) return { id, file: sessionPath(id), payload, superseded: true };
    checkSessionDir();
    if (order.id !== id && !allowNewId) throw changedSession();
    const saved = placeSession(order.id, temporary, payload, { serial, metadata, ownerToken, revision, allowNewId });
    temporary = null;
    return saved;
  } finally {
    try { if (temporary) removeTemporary(temporary); }
    finally { endSave(order); }
  }
}

// One entry per conversation. Resuming never rewrites an existing record, so
// a resumed conversation continues in a new recovery record that shares the
// original's conversationId; listing each record would show duplicates. The
// newest record represents the conversation, and ids lists every record so
// all of them can be deleted together. Expects listSessions' newest-first order.
// kept: any record keeps the conversation (Keep). bytes: what its records
// take on disk, as of the last listing.
export function groupSessionsByConversation(sessions) {
  const groups = new Map();
  for (const session of sessions) {
    const key = session.conversationId || session.id;
    const group = groups.get(key);
    if (!group) groups.set(key, { ...session, ids: [session.id], kept: session.kept === true, bytes: sessionFileBytes(session.id) });
    else { group.ids.push(session.id); group.kept ||= session.kept === true; group.bytes += sessionFileBytes(session.id); }
  }
  return [...groups.values()];
}

// What a listing shows of one saved session (no messages), or null when it
// cannot be read. Served from the listing's cache, so a file that has not
// changed is not read again.
export function savedSessionInfo(id) {
  try { sessionPath(id); checkSessionDir(); } catch { return null; }
  loadStoredListing();
  const metadata = sessionMetadata(`${id}.json`);
  return metadata ? structuredClone(metadata) : null;
}

export function releaseRecovery(id, ownerToken, prune = pruneRecoverySessions) {
  if (!id) return;
  const order = saveOrder.get(id);
  if (order && order.ownerToken === ownerToken) {
    // A closed chat must not switch files when a late write finishes.
    // Keep a first checkpoint still being written, then release it.
    if (ownedRecoveries.has(id)) markPlaced(id);
    else order.release = prune;
  }
  if (!existsSync(sessionPath(id))) return;
  const stored = readStoredSession(id);
  const payload = stored.session;
  if (!payload.recovery || payload.owner?.pid !== process.pid || payload.owner?.token !== ownerToken) return;
  rewriteStoredSession(id, stored, { owner: null });
  prune();
}

export function deleteSession(id, ownerToken) {
  const { session, key } = readStoredSession(id);
  assertRecoveryAvailable(session, ownerToken);
  if (hasPendingTasks(session.conversationId || id)) throw new Error("Finish or remove the queued tasks before deleting this conversation.");
  const file = removeRecord(id, key);
  forgetIndexed([id]);
  dropStoredResults([session.conversationId || id]);
  return file;
}
