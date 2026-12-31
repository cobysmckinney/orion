// Where a memory came from: the file it was read in (path and digest) or the
// tool that showed it (name and time). The conversation is learned_from in
// src/memory.js. The host keeps these records. They never hold a file's text,
// a command or its output, and the path stays out of diagnostics.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createWorkerQueue } from "./worker-queue.js";
import { resolveAbsPath } from "./paths.js";
import { guardedFolders } from "./approvals.js";
import { pathKind } from "./local-file.js";
import { holdsControlCharacters, oneLine } from "./plain-text.js";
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
// Unicode's own line ends are escaped too: a header line would end there.
const formatSourceFile = path => path === undefined ? undefined :
  JSON.stringify(path).replace(/[\u0085\u2028\u2029]/g, character => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));

// The wording a source belongs to. Older builds keep header lines they do not
// know while they change the text, and the source must not pass to new text.
const wordingDigest = content => createHash("sha256").update(oneLine(content)).digest("hex").slice(0, 16);

// Every source line of a memory's header, also those to take out.
export function formatSource(memory) {
  const source = sourceOf(memory);
  return { ...Object.fromEntries(SOURCE_FIELDS.map(key => [key, source[key]])), source_file: formatSourceFile(source.source_file),
    source_text: source.source_file || source.source_tool ? wordingDigest(memory.content) : undefined };
}

export const parseSource = (fields, content) => fields.source_text === wordingDigest(content) ? readSource(fields) : {};

function readSource(fields) {
  const at = validTime(fields.source_at) && { source_at: fields.source_at };
  let file;
  try { file = JSON.parse(fields.source_file ?? "null"); } catch { /* A hand edit. Read it as no source. */ }
  if (filePath(file)) return { source_file: file, ...(HASH.test(fields.source_hash ?? "") && { source_hash: fields.source_hash }), ...at };
  return TOOL.test(fields.source_tool ?? "") && at ? { source_tool: fields.source_tool, ...at } : {};
}

// A source from the review queue is checked like one from a file's header.
export const checkedSource = source => source && typeof source === "object"
  ? readSource({ ...source, source_file: formatSourceFile(source.source_file) }) : {};

export const sourceOf = memory => Object.fromEntries(SOURCE_FIELDS.filter(key => memory?.[key] !== undefined).map(key => [key, memory[key]]));

const readInWorker = createWorkerQueue(new URL("./memory-source-worker.js", import.meta.url),
  { label: "Memory source check", timeoutMs: 8_000, idleMs: 15_000 });

// Where files may be placeholders for something online: OneDrive names its
// folders in the environment, macOS keeps all cloud drives in two places.
const cloudFolders = () => process.platform === "darwin"
  ? ["Mobile Documents", "CloudStorage"].map(name => join(homedir(), "Library", name))
  : ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"].map(name => process.env[name]).filter(Boolean);

// What the worker found for each path. One that is not a plain path of this
// system's own disks is not even handed over.
async function lookAt(paths, signal) {
  const found = new Map(paths.map(path => [path, pathKind(path) === "foreign" ? { missing: true } : {}]));
  const local = paths.filter(path => pathKind(path) === "local");
  if (!local.length) return found;
  try { (await readInWorker({ paths: local, maxBytes: MAX_SOURCE_BYTES,
    cloud: cloudFolders(), guards: guardedFolders("memory_save") }, signal)).forEach((result, index) => found.set(local[index], result)); }
  catch { signal?.throwIfAborted(); /* Reported as not checked. */ }
  return found;
}

// same, changed, missing (not at that place on this computer) or unchecked
// (perhaps on another computer, too large, unreadable, or without a digest).
export async function sourceStates(memories, signal) {
  const sourced = memories.filter(memory => memory.source_file);
  const states = new Map();
  if (!sourced.length) return states;
  const files = await lookAt([...new Set(sourced.map(memory => memory.source_file))], signal);
  for (const { name, source_file: path, source_hash: saved } of sourced) {
    const { hash, missing } = files.get(path);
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
  // Judged as written: resolving a share's path could already contact it.
  if (/^[\\/]{2}|^[a-z][a-z0-9+.-]+:\/\//i.test(text) || !filePath(text) || containsSecret(text)) return null;
  const path = resolve(resolveAbsPath(text));
  return filePath(path) ? (await fileSource(path, signal))?.source ?? null : null;
}

// { source, file } for a regular file on this computer's own disks: the
// record to keep, and where the file is with every link resolved. Else null.
export async function fileSource(path, signal) {
  const { file, hash } = (await lookAt([path], signal)).get(path);
  return file ? { file, source: { source_file: path, source_hash: hash, source_at: new Date().toISOString() } } : null;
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
