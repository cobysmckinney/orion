// Where a memory came from: the file it was read in (path and digest) or the
// tool that showed it (name and time). The conversation is learned_from in
// src/memory.js. The host keeps these records. They never hold a file's text,
// a command or its output, and the path stays out of diagnostics.
import { createWorkerQueue } from "./worker-queue.js";
import { isPrivateConfigFile, resolveAbsPath } from "./paths.js";
import { holdsControlCharacters } from "./plain-text.js";
import { containsSecret, redactText } from "./learning/redact.js";

const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_PATH = 1_000;
const HASH = /^[0-9a-f]{64}$/;
const TOOL = /^[a-z][a-z0-9_.-]{0,63}$/i;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const validTime = value => TIME.test(value ?? "") && Number.isFinite(Date.parse(value));

// The header lines, and the same fields on a parsed memory. 6.4 skips them.
export const SOURCE_FIELDS = ["source_file", "source_hash", "source_tool", "source_at"];

const filePath = value => typeof value === "string" && value.length > 0 && value.length <= MAX_PATH && !holdsControlCharacters(value) && !/[\r\n]/.test(value);

// A path is written as a JSON string, so its spaces and backslashes survive.
export const formatSourceFile = path => path === undefined ? undefined : JSON.stringify(path);

export function parseSource(fields) {
  const at = validTime(fields.source_at) && { source_at: fields.source_at };
  let file;
  try { file = JSON.parse(fields.source_file ?? "null"); } catch { /* A hand edit. Read it as no source. */ }
  if (filePath(file)) return { source_file: file, ...(HASH.test(fields.source_hash ?? "") && { source_hash: fields.source_hash }), ...at };
  return TOOL.test(fields.source_tool ?? "") && at ? { source_tool: fields.source_tool, ...at } : {};
}

// A source from the review queue is checked like one from a file's header.
export const checkedSource = source => source && typeof source === "object"
  ? parseSource({ ...source, source_file: formatSourceFile(source.source_file) }) : {};

export const sourceOf = memory => Object.fromEntries(SOURCE_FIELDS.filter(key => memory?.[key] !== undefined).map(key => [key, memory[key]]));

const readInWorker = createWorkerQueue(new URL("./memory-source-worker.js", import.meta.url),
  { label: "Memory source check", timeoutMs: 8_000, idleMs: 15_000 });

// A share that no longer answers must not hold up the local files.
async function readHashes(paths, signal) {
  const found = new Map();
  const isShare = path => /^[\\/]{2}/.test(path);
  for (const group of [paths.filter(path => !isShare(path)), paths.filter(isShare)]) {
    if (!group.length) continue;
    try { (await readInWorker({ paths: group, maxBytes: MAX_SOURCE_BYTES }, signal)).forEach((result, index) => found.set(group[index], result)); }
    catch { signal?.throwIfAborted(); /* Reported as not checked. */ }
  }
  return found;
}

// same, changed, missing (not at that place on this computer) or unchecked
// (too large, unreadable, or its digest was never taken).
export async function sourceStates(memories, signal) {
  const files = memories.filter(memory => memory.source_file);
  const states = new Map();
  if (!files.length) return states;
  const hashes = await readHashes([...new Set(files.map(memory => memory.source_file))], signal);
  for (const { name, source_file: path, source_hash: saved } of files) {
    const { hash, missing } = hashes.get(path) ?? {};
    states.set(name, missing ? "missing" : !hash || !saved ? "unchecked" : hash === saved ? "same" : "changed");
  }
  return states;
}

// The source the model named: a file that is there, or a tool that ran in
// this request (calls: [{ name, at, failed }]). Null when it is neither.
export async function resolveSource(value, calls = [], signal) {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const call = calls.findLast(item => item.name === text && !item.failed && validTime(item.at));
  if (call && TOOL.test(text)) return { source_tool: text, source_at: call.at };
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(text) || !filePath(text) || containsSecret(text)) return null;
  const path = resolveAbsPath(text);
  if (!filePath(path) || isPrivateConfigFile(path)) return null;
  return fileSource(path, signal);
}

export async function fileSource(path, signal) {
  const found = (await readHashes([path], signal)).get(path);
  if (!found || found.missing) return null;
  return { source_file: path, ...(found.hash && { source_hash: found.hash }), source_at: new Date().toISOString() };
}

const STATE_TEXT = { same: "unchanged since", changed: "changed since, so check it again", missing: "not on this computer", unchecked: "not checked" };

// One short line for the model when it reads a memory.
export function sourceLine(memory, { state, conversation } = {}) {
  const parts = [];
  if (memory.source_file) parts.push(`file ${redactText(memory.source_file)}${state ? ` (${STATE_TEXT[state]})` : ""}`);
  if (memory.source_tool) parts.push(`${memory.source_tool} on ${memory.source_at.slice(0, 10)}`);
  if (conversation) parts.push(`conversation ${conversation}`);
  return parts.join("; ");
}
