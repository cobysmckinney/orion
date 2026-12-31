// Large tool results (#793). A request never carries more than
// SENT_RESULT_CHARS of one tool result. A larger result is
//   - a page of something the model can read again (a file read by lines,
//     output already saved at full_output_path): shortened, and its paging
//     fields say where the next page starts (boundToolResult);
//   - anything else (a web page, a browser read, a custom tool's reply):
//     saved whole in the conversation's own folder, and sent as a preview:
//     the beginning and end of each long text, an outline of the headings
//     (with their line numbers in the file) and links, and full_output_path
//     to read with read_file or search with search_files.
//
// The folder is <data folder>/tool-results/<conversation id>/, which 6.4
// never reads (#826). It goes with the conversation: deleting it, or
// History's budget removing it, removes the folder (src/sessions.js); a
// conversation that was never saved has its folder removed after
// UNSAVED_KEEP_MS. Sizes are bounded per conversation and in total. Stored
// text is conversation content: it is never logged or put in a debug pack.
import { lstatSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hash, randomBytes } from "node:crypto";
import { MAX_TOOL_RESULT_CHARS, SENT_RESULT_CHARS, SESSION_ID_PATTERN, TOOL_RESULTS_DIR } from "./constants.js";
import { boundResultData, boundToolResult, toolResultFingerprint, toolResultSnapshot } from "./tool-results.js";
import { createWorkerQueue } from "./worker-queue.js";
import { fileStamp } from "./output-files.js";
import { removeTreeSync } from "./core/remove-tree.js";
import { isRecord } from "./is-record.js";

const HEAD_CHARS = 4_000;
const TAIL_CHARS = 1_500;
// Every other long text of the same result gets a smaller preview.
const OTHER_HEAD_CHARS = 1_000;
const OTHER_TAIL_CHARS = 400;
const OUTLINE_CHARS = 1_500;
// A text this long is part of what is saved.
const SAVED_TEXT_MIN = 2_000;
export const MAX_CONVERSATION_RESULT_BYTES = 32 * 1024 * 1024;
export const MAX_TOTAL_RESULT_BYTES = 256 * 1024 * 1024;
// A folder whose conversation has no saved record (never saved, or deleted
// by a release that does not know these folders) goes after this long idle.
export const UNSAVED_KEEP_MS = 7 * 86_400_000;
const SWEEP_INTERVAL_MS = 60 * 60_000;

export const STORED_RESULT_NOTE = "This result was too long to send whole: the complete text is saved at full_output_path. " +
  "Read the part you need with read_file (start_line; the outline gives line numbers) or find it with search_files, instead of running the call again.";

// Said as full_output_error, the field a command's own failed save uses.
const UNSAVED_RESULT_NOTE = "The full output was not kept: no file could be saved. The other fields are what the tool reported. " +
  "Ask for a smaller part if you need the output, and do not repeat a change to see it.";

// When a custom payload can't be shortened, its file is the payload.
// Keep the fields used by toolResultState, feature waits and task evidence
// so an export, a helper's changes or an interruption keeps its outcome.
const RECEIPT_FIELDS = ["ok", "error", "exit_code", "not_executed", "denied", "approval_status", "outcome_unknown",
  "cancelled", "interrupted", "timeout", "timed_out", "satisfied", "tab_closed", "download",
  "blocked_by_unknown", "blocked_by_running", "blocked_by_verification", "blocked_by_update", "blocked_retries",
  "action", "status", "path", "source", "destination", "saved_path", "revision", "artifact", "exists", "receipts",
  "complete", "partial", "incomplete", "http_status", "bodyUnavailable", "sign_in_required", "sign_in_expired", "missing_permission", "failure",
  "full_output_truncated", "result_omitted", "tool_group_loaded", "gizmo_note"];

function operationReceipt(result) {
  const fields = result.action === "agent_report" ? [...RECEIPT_FIELDS, "changes"] : RECEIPT_FIELDS;
  return Object.freeze(Object.fromEntries(fields.filter(key => Object.hasOwn(result, key)).map(key => [key, result[key]])));
}

// Losing the output does not change what the tool reported (#1554): send
// its receipt and say that the rest is gone. Per-operation receipts that
// cannot fit are themselves the outcome, so that one stays unknown (#646).
function withUnsavedReceipt(preview, receipt, limit) {
  const sent = { ...receipt, truncated: true, full_output_error: UNSAVED_RESULT_NOTE };
  if (typeof sent.error === "string" && JSON.stringify(sent).length > limit) {
    sent.error = textPreview(sent.error, OTHER_HEAD_CHARS, OTHER_TAIL_CHARS, "and not kept");
  }
  return JSON.stringify(sent).length <= limit ? sent : preview;
}

// A mixed result may still fit as a shorter text and a shorter list. Only
// fall back to its receipt once those previews have all been tried.
function withReceipt(preview, receipt, note, limit) {
  if (!preview.result_omitted || receipt.result_omitted) return preview;
  if (!preview.full_output_path) return withUnsavedReceipt(preview, receipt, limit);
  const { full_output_path, full_output_chars } = preview;
  const saved = { ...receipt, full_output_path, full_output_chars, truncated: true };
  if (note) saved.full_output_note = note;
  if (JSON.stringify(saved).length <= limit) return saved;
  // A long error is still an error. Preview it only if our own saved
  // file contains the complete message.
  if (typeof saved.error === "string" && !saved.full_output_truncated && note === STORED_RESULT_NOTE) {
    saved.error = textPreview(saved.error, OTHER_HEAD_CHARS, OTHER_TAIL_CHARS);
    if (JSON.stringify(saved).length <= limit) return saved;
  }
  delete saved.full_output_note;
  // If per-operation receipts themselves cannot fit, keep the unknown
  // outcome and the retry guard, with the file available to inspect (#646).
  return JSON.stringify(saved).length <= limit ? saved : preview;
}

// A page of a source the model can read again: a file read by lines, a
// list or document read by items, output a tool already saved whole.
// What is left of a result whose output was not kept is not saved either: its
// file would pass for the whole result.
function readableAgain(result) {
  if (result.full_output_error === UNSAVED_RESULT_NOTE) return true;
  if (typeof result.full_output_path === "string" && result.full_output_path) return true;
  if (typeof result.path !== "string") return false;
  return Number.isInteger(result.start_line) || Number.isInteger(result.start);
}

// Texts long enough to save, longest first: top-level fields and the fields
// of a top-level object (a browser action's page).
function longTexts(result) {
  const found = [];
  for (const [key, value] of Object.entries(result)) {
    if (typeof value === "string" && value.length >= SAVED_TEXT_MIN) found.push({ path: [key], text: value });
    else if (isRecord(value)) {
      for (const [inner, entry] of Object.entries(value)) {
        if (typeof entry === "string" && entry.length >= SAVED_TEXT_MIN) found.push({ path: [key, inner], text: entry });
      }
    }
  }
  return found.sort((a, b) => b.text.length - a.text.length);
}

// Keep one long text as it is (so its lines are the result's lines), or
// put several under a heading each.
function storedText(texts) {
  if (texts.length === 1) return texts[0].text;
  return texts.map(({ path, text }) => `===== ${path.join(".")} =====\n${text}`).join("\n\n");
}

// The beginning and end of a text, cut at line ends where that loses little.
export function textPreview(text, head = HEAD_CHARS, tail = TAIL_CHARS, rest = `here: all ${text.length} are in the file at full_output_path`) {
  if (text.length <= head + tail + 200) return text;
  let start = text.slice(0, head);
  const lineEnd = start.lastIndexOf("\n");
  if (lineEnd > head / 2) start = start.slice(0, lineEnd + 1);
  let end = text.slice(text.length - tail);
  const lineStart = end.indexOf("\n");
  if (lineStart >= 0 && lineStart < tail / 2) end = end.slice(lineStart + 1);
  const omitted = text.length - start.length - end.length;
  return `${start}\n[... ${omitted} characters omitted ${rest} ...]\n${end}`;
}

// Markdown headings with their line numbers in the saved file, then links,
// within OUTLINE_CHARS. "" when the text has neither.
export function textOutline(text, limit = OUTLINE_CHARS) {
  const headings = [];
  text.split("\n").forEach((line, index) => {
    const heading = /^(#{1,6})\s+(\S.{0,119})/.exec(line);
    if (heading) headings.push(`line ${index + 1}: ${heading[1]} ${heading[2].trim()}`);
  });
  const links = new Map();
  for (const match of text.matchAll(/\[([^\]\n]{1,80})\]\((https?:\/\/[^)\s]{1,200})\)/g)) {
    if (!links.has(match[2])) links.set(match[2], `[${match[1]}](${match[2]})`);
  }
  const lines = [];
  let used = 0;
  const add = (entries, title) => {
    if (!entries.length) return;
    const kept = [];
    for (const entry of entries) {
      if (used + entry.length + 1 > limit) break;
      kept.push(entry);
      used += entry.length + 1;
    }
    if (!kept.length) return;
    lines.push(title, ...kept);
    if (kept.length < entries.length) lines.push(`(${entries.length - kept.length} more)`);
  };
  add(headings, "Headings:");
  add([...links.values()], "Links:");
  return lines.join("\n");
}

function setAt(target, path, value) {
  let place = target;
  for (const key of path.slice(0, -1)) place = place[key];
  place[path.at(-1)] = value;
}

function realFolder(path) {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats && !stats.isDirectory()) throw new Error("The tool results folder is not a folder.");
}

// The conversation's folder, created private.
function conversationFolder(conversationId, root) {
  if (typeof conversationId !== "string" || !SESSION_ID_PATTERN.test(conversationId) || conversationId.startsWith(".")) {
    throw new Error("Invalid conversation id.");
  }
  realFolder(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const folder = join(root, conversationId);
  realFolder(folder);
  mkdirSync(folder, { mode: 0o700, recursive: true });
  return folder;
}

const safeName = (name) => String(name || "result").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40) || "result";

// Files of one folder, oldest first (names begin with their time).
function folderFiles(folder) {
  return readdirSync(folder).filter((name) => name.endsWith(".txt")).sort()
    .map((name) => { try { return { path: join(folder, name), bytes: statSync(join(folder, name)).size }; } catch { return null; } })
    .filter(Boolean);
}

// Keeps the conversation's folder within its budget, oldest files first,
// never the one just written.
function trimFolder(folder, keep) {
  const files = folderFiles(folder);
  let total = files.reduce((sum, file) => sum + file.bytes, 0);
  for (const file of files) {
    if (total <= MAX_CONVERSATION_RESULT_BYTES) break;
    if (file.path === keep) continue;
    try { unlinkSync(file.path); total -= file.bytes; } catch { /* still there: counted */ }
  }
}

// Count the actual path against the request budget before choosing what
// to write. Create just one file, exclusively, once the preview fits.
function resultFile({ conversationId, tool, root = TOOL_RESULTS_DIR, now = new Date() }) {
  const folder = conversationFolder(conversationId, root);
  const path = join(folder, `${fileStamp(now)}-${safeName(tool)}-${randomBytes(3).toString("hex")}.txt`);
  return { path, save(text) {
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    trimFolder(folder, path);
    return path;
  } };
}

export function saveResultText(text, options) {
  return resultFile(options).save(text);
}

// Two nonempty JSON objects join with a comma in place of two braces.
// If the tool supplied a placeholder, measure the replacement normally.
function sizeWithFields(data, text, fields) {
  if (Object.keys(fields).some(key => Object.hasOwn(data, key))) return undefined;
  return text.length + JSON.stringify(fields).length - (text === "{}" ? 2 : 1);
}

function previewForFile(original, text, path, limit) {
  const texts = longTexts(original);
  // Only the text previews change nested fields. List-only results can
  // use the original snapshot throughout, including the final JSON save.
  const sent = texts.length ? JSON.parse(text) : original;
  const reference = whole => ({ full_output_path: path, full_output_chars: whole.length, full_output_note: STORED_RESULT_NOTE });
  if (texts.length) {
    const whole = storedText(texts);
    for (const share of [1, 0.5, 0.25]) {
      texts.forEach(({ path: field, text: value }, index) => setAt(sent, field, index === 0
        ? textPreview(value, HEAD_CHARS * share, TAIL_CHARS * share)
        : textPreview(value, OTHER_HEAD_CHARS * share, OTHER_TAIL_CHARS * share)));
      const outline = "outline" in sent ? "" : textOutline(whole, OUTLINE_CHARS * share);
      const preview = { ...sent, ...reference(whole), ...(outline ? { outline } : {}) };
      if (JSON.stringify(preview).length <= limit) return { whole, sent: preview };
    }
  }
  // Shortening just the texts isn't enough. Save every field before
  // shortening a list too. A text outline would point at the wrong lines
  // in the JSON file (#1191).
  const whole = JSON.stringify(original, null, 2);
  const fields = reference(whole);
  const bounded = boundResultData({ ...original, ...fields }, limit, sizeWithFields(original, text, fields));
  // Keep short summaries intact when possible. Some custom fields need
  // the smallest text preview as well as a shortened list.
  if (bounded.result_omitted && texts.length) return { whole, sent: boundResultData({ ...sent, ...fields }, limit) };
  return { whole, sent: bounded };
}

// The result as one request carries it: itself when it is small enough,
// else shortened or saved and previewed (see the top of this file). Never
// throws: when saving fails, the result is shortened instead.
export function referenceLargeResult(result, options = {}) {
  const { limit = SENT_RESULT_CHARS } = options;
  let text;
  try { text = JSON.stringify(result); } catch { return boundToolResult(result, limit); }
  if (text === undefined || text.length <= limit) return result;
  const large = asRecord(JSON.parse(text), text);
  return referenceData(large.data, large.text, limit, options);
}

// A tool may return a plain list. One too long to send is saved or
// receipted under `result`, as a plain value already is (#391).
function asRecord(data, text) {
  if (isRecord(data)) return { data, text };
  return { data: { result: data }, text: '{"result":' + text + "}" };
}

function referenceData(result, text, limit, storage, check) {
  const receipt = operationReceipt(result);
  const preview = saveOrShorten(result, text, limit, storage, check);
  const note = preview.full_output_path === result.full_output_path ? result.full_output_note : STORED_RESULT_NOTE;
  return withReceipt(preview, receipt, note, limit);
}

function saveOrShorten(result, text, limit, storage, check) {
  if (storage && !readableAgain(result)) {
    try {
      const file = resultFile(storage);
      const { whole, sent } = previewForFile(result, text, file.path, limit);
      check?.();
      file.save(whole);
      return sent;
    } catch { /* A missing file must never be advertised. */ }
  }
  return boundResultData(result, limit, text.length);
}

// Serialize saves so concurrent calls cannot trim a file while another
// is still writing it. Never pass the tool context or handler to a worker.
// Results wait their turn however many there are; only the text they hold
// is bounded. Stop leaves a save that has started STOP_GRACE_MS to finish.
const MAX_WAITING_CHARS = 64 * 1024 * 1024;
const STOP_GRACE_MS = 2_000;
const saveInWorker = createWorkerQueue(new URL("./result-store-worker.js", import.meta.url),
  { label: "Tool result", timeoutMs: 120_000, cooperative: true, scoped: false,
    stopGraceMs: STOP_GRACE_MS, sizeOf: input => input.text.length, maxPendingSize: MAX_WAITING_CHARS });

// Dispatch waits for one file before closing the step. If the worker is
// unavailable or cancelled, bound both views locally without a file write.
export async function prepareResultViews(raw, { conversationId, tool, root = TOOL_RESULTS_DIR, signal } = {}) {
  const { text, problem } = toolResultSnapshot(raw);
  if (problem) return { result: problem, preview: problem, observed: hash("sha256", toolResultFingerprint(problem, tool)) };
  if (text.length > SENT_RESULT_CHARS) {
    const storage = { conversationId, tool, root, now: new Date() };
    try { return await saveInWorker({ text, tool, storage }, signal); }
    catch { /* No usable result from the worker. */ }
  }
  return resultViews({ text, tool });
}

// Only the worker receives storage. The step, request and repeat detector
// all use the same snapshot, even if the tool defines a custom toJSON.
export function resultViews({ text, tool, storage }, check) {
  let data = JSON.parse(text);
  // Timing alone can push the same read or failure over the save limit.
  // Compare the original content even when saving fails or a preview omits it.
  const observed = hash("sha256", toolResultFingerprint(data, tool, text));
  if (text.length <= SENT_RESULT_CHARS) return { result: data, preview: data, observed };
  ({ data, text } = asRecord(data, text));
  const preview = referenceData(data, text, SENT_RESULT_CHARS, storage, check);
  const saved = preview?.full_output_path && preview.full_output_path !== data.full_output_path;
  // Put the locator first in the capped step detail, replacing any empty
  // placeholder the tool supplied (#1192). Always save before shortening.
  const locator = saved && { full_output_path: preview.full_output_path, full_output_chars: preview.full_output_chars };
  const bounded = saved
    ? boundResultData({ ...locator, ...data, ...locator }, MAX_TOOL_RESULT_CHARS, sizeWithFields(data, text, locator))
    : boundResultData(data, MAX_TOOL_RESULT_CHARS, text.length);
  const result = bounded?.result_omitted || preview?.result_omitted ? preview : bounded;
  return { result, preview, observed };
}

// --- Going with the conversation -------------------------------------------

// Removes a conversation's saved results. A bad id removes nothing.
export function removeConversationResults(conversationId, { root = TOOL_RESULTS_DIR } = {}) {
  if (typeof conversationId !== "string" || !SESSION_ID_PATTERN.test(conversationId) || conversationId.startsWith(".")) return false;
  const folder = join(root, conversationId);
  const stats = lstatSync(folder, { throwIfNoEntry: false });
  if (!stats) return false;
  try { removeTreeSync(folder, { maxRetries: 2 }); return true; } catch { return false; }
}

let lastSweep = 0;

// Housekeeping (src/sessions.js, with History's own): removes the folders
// of conversations with no saved record once idle for UNSAVED_KEEP_MS, then,
// past MAX_TOTAL_RESULT_BYTES, the least recently used folders. saved: the
// ids of conversations that have a saved record. At most once an hour in a
// process, unless force.
export function sweepToolResults({ saved, root = TOOL_RESULTS_DIR, now = Date.now(), force = false } = {}) {
  if (!force && now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweep = now;
  let names;
  try { names = readdirSync(root); } catch { return; }
  const folders = [];
  for (const name of names) {
    if (!SESSION_ID_PATTERN.test(name) || name.startsWith(".")) continue;
    const folder = join(root, name);
    let files;
    try { if (!lstatSync(folder).isDirectory()) continue; files = folderFiles(folder); } catch { continue; }
    let used = 0;
    try { used = statSync(folder).mtimeMs; } catch { /* below */ }
    for (const file of files) { try { used = Math.max(used, statSync(file.path).mtimeMs); } catch { /* gone */ } }
    if (!saved?.has(name) && now - used > UNSAVED_KEEP_MS) { removeConversationResults(name, { root }); continue; }
    folders.push({ name, used, bytes: files.reduce((sum, file) => sum + file.bytes, 0) });
  }
  let total = folders.reduce((sum, folder) => sum + folder.bytes, 0);
  for (const folder of folders.sort((a, b) => a.used - b.used)) {
    if (total <= MAX_TOTAL_RESULT_BYTES) break;
    if (removeConversationResults(folder.name, { root })) total -= folder.bytes;
  }
}
