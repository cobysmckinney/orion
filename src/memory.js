// Persistent memory across sessions: one Markdown file per memory in
// ~/.edith/memory with a small front matter header. The index (names and
// one-line descriptions) goes into every request; full text is read on
// demand with memory_search.
import { readdirSync, lstatSync, mkdirSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { join } from "node:path";
import { libraryStore } from "./learning/library-store.js";
import { FRONT_MATTER, formatFrontMatter } from "./learning/front-matter.js";
import { SESSION_ID_PATTERN as CONVERSATION_PATTERN } from "./constants.js";
import { botCache, botKnowledge, knowledgeDirectory } from "./bot-knowledge.js";
import { rankTerms, tokenize } from "./search-terms.js";
import { memoryFeatures, memoryPassage, rankRecall, recallQuery, recallTerms } from "./memory-recall.js";
import { localMemoryDay, memoryExpired, validMemoryDate } from "./memory-validity.js";
import { prepareEmbeddingModel } from "./memory-embedding.js";
import { encodeMemory, queryWords, semanticCandidates, semanticMatches } from "./memory-semantic.js";
import { memoryFacts, pairKey, similarMemories } from "./memory-conflicts.js";
import { createWorkerQueue } from "./worker-queue.js";
import { checkedSource, fileSource, formatSource, parseSource, resolveSource, sourceLine, sourceOf, sourceStates } from "./memory-source.js";
import { modelRecallFilter } from "./learning/recall.js";
import { loadSession, recallCandidates } from "./sessions.js";
import { oneLine, holdsControlCharacters } from "./plain-text.js";
import { toolDefinition, param } from "./features/tool-definition.js";
import { containsSecret, redactText, REDACTED } from "./learning/redact.js";
import { queueSuggestion } from "./learning/state.js";
import { addsTaskProgress } from "./task-notes.js";
import { checkMemorySafety, safetyReasonText } from "./learning/safety.js";
import { SAVE_REQUEST, SAVE_REQUEST_FIELD, howToAsk } from "./learning/save-request.js";

export const MEMORY_TYPES = ["user", "preference", "project", "reference", "fact"];
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_MEMORIES = 500;
const MAX_CONTENT_CHARS = 8_000;
const MAX_DESCRIPTION_CHARS = 200;
const MAX_INDEX_CHARS = 6_000;
const MAX_SEARCH_OUTPUT_CHARS = 40_000;
const MEMORY_PREVIEW_CHARS = 300;
const SECRET_PATTERN = /\bsk-[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[baprs]-[A-Za-z0-9-]{10,}/;
// The learning loop's check (src/learning/redact.js) also catches
// assignments such as "password = hunter2" and keeps prose such as "the
// password is in 1Password". The older token patterns stay as they were.
const holdsSecret = (text) => SECRET_PATTERN.test(text) || containsSecret(text);
const SCOPE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
function scope(value) {
  if (value !== undefined && (typeof value !== 'string' || !SCOPE_PATTERN.test(value) || holdsSecret(value))) throw new Error('Invalid or private memory scope; use a short project/application slug.');
  return value;
}
function observedDate(value) {
  if (value !== undefined && (typeof value !== 'string' || !DATE_PATTERN.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value)) throw new Error('Invalid observed_at date.');
  return value;
}

function ensureMemoryDir() {
  const { memory } = botKnowledge();
  mkdirSync(knowledgeDirectory(memory), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(memory, 0o700);
}

export function parseMemory(text, fallbackName = "") {
  const match = FRONT_MATTER.exec(text);
  const fields = {};
  for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
    const field = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]] = field[2].trim();
  }
  const dated = ["dated", "dated_off"].includes(fields.auto_recall);
  const content = (match ? text.slice(match[0].length) : text).trim();
  return {
    name: fields.name || fallbackName,
    description: fields.description || "",
    type: MEMORY_TYPES.includes(fields.type) ? fields.type : "fact",
    updated: fields.updated || "",
    provenance: ['user-explicit', 'inferred', 'legacy'].includes(fields.provenance) ? fields.provenance : 'legacy',
    project: SCOPE_PATTERN.test(fields.project ?? '') ? fields.project : undefined,
    application: SCOPE_PATTERN.test(fields.application ?? '') ? fields.application : undefined,
    observed_at: DATE_PATTERN.test(fields.observed_at ?? '') ? fields.observed_at : undefined,
    status: fields.status === "replaced" && fields.auto_recall !== "excluded" && !dated ? "replaced" : "active",
    ...((dated || fields.valid_through !== undefined) && { valid_through: validMemoryDate(fields.valid_through) ? fields.valid_through : null }),
    replaces: NAME_PATTERN.test(fields.replaces ?? '') ? fields.replaces : undefined,
    replaced_by: NAME_PATTERN.test(fields.replaced_by ?? '') ? fields.replaced_by : undefined,
    ...(["off", "excluded", "dated_off"].includes(fields.auto_recall) && { auto_recall: "off" }),
    learned_from: CONVERSATION_PATTERN.test(fields.learned_from ?? '') ? fields.learned_from : undefined,
    ...parseSource(fields, content),
    ...(DATE_PATTERN.test(fields.confirmed_at ?? '') && { confirmed_at: fields.confirmed_at }),
    content,
  };
}

// A memory's file as the store layer reads it: its text, unchanged. A file
// that is not a memory any more (control characters: garbage; a front matter
// block that starts but never ends: cut short) is damaged. Empty is damaged
// too (the layer's rule): no memory is ever written empty. A damaged file is
// set aside as <name>.md.unreadable-<time> and its last good copy,
// <name>.md.bak, put back; 6.4 lists only *.md, so neither shows up there.
// Text without a front matter block is a hand-written memory, not damage.
// The same check runs on the text being written (format), so a save never
// leaves a file the next read sets aside (#989).
function checkMemoryText(text) {
  if (holdsControlCharacters(text)) throw new Error("The memory file holds control characters.");
  if (/^---\r?\n/.test(text) && !FRONT_MATTER.test(text)) throw new Error("The memory file's header is cut short.");
  return text;
}

const memoryPath = name => join(botKnowledge().memory, `${name}.md`);
const memoryStore = (name) => libraryStore({ name: "memory", path: memoryPath(name), parse: checkMemoryText, format: checkMemoryText, empty: () => null });

// Keep one prior file in the same atomic write as a learned edit. The
// optional header is ignored by older readers, omitted from recall and
// removed by an ordinary save or Forget. Never nest an older undo copy.
const previousLine = /^---\nlearning_previous: ([a-f0-9]{64}) ("[^\r\n]*")\n/;
const withoutPrevious = text => text.replace(FRONT_MATTER, header => header.replace(/^learning_previous:[^\r\n]*\r?\n/gm, ""));
const editDigest = (current, previous) => createHash("sha256").update(current).update("\n").update(previous).digest("hex");
// A positive safe integer fits the existing undoMemory channel. Keep edit
// versions distinct from the millisecond stamps that authorize deletion.
const EDIT_VERSION = 2 ** 52;
const editVersion = digest => EDIT_VERSION + Number.parseInt(digest.slice(0, 13), 16);
export const isMemoryEditVersion = version => Number.isSafeInteger(version) && version >= EDIT_VERSION;

function keepMemoryCopy(current, original, saved) {
  const previous = JSON.stringify(withoutPrevious(original));
  const digest = editDigest(current, previous);
  saved.restoreVersion = editVersion(digest);
  return current.replace(/^---\n/, () => `---\nlearning_previous: ${digest} ${previous}\n`);
}

function memoryCopy(text) {
  const match = previousLine.exec(text);
  if (!match || editDigest(withoutPrevious(text), match[2]) !== match[1]) return null;
  return { version: editVersion(match[1]), previous: match[2] };
}

function formatMemory({ content, ...fields }, original) {
  // On a channel switch, earlier versions only know active and replaced.
  // Give them an inactive record with no stale backlink to reactivate it.
  // Here we still derive genuine successors from their own files.
  const dated = fields.valid_through !== undefined;
  if ((dated || fields.auto_recall === "off") && (fields.status === "active" || fields.replaced_by)) {
    fields.status = "replaced";
    // Both 6.4 and builds with manual exclusion must see dated entries
    // as retired, even before the cutoff. Only this reader knows the date.
    fields.auto_recall = dated ? (fields.auto_recall === "off" ? "dated_off" : "dated") : "excluded";
    fields.replaced_by = undefined;
  }
  return `${formatFrontMatter({ ...fields, auto_recall: fields.auto_recall, ...formatSource({ ...fields, content }), confirmed_at: fields.confirmed_at,
    learning_previous: undefined }, original)}\n${content}\n`;
}

// Parsed records keyed by each file's identity, size and change times,
// so the per-request memory index and repeated lookups do not re-read
// and re-parse every file. Saves and deletes invalidate it; external edits
// change the key.
const parsedCache = botCache(() => ({ files: new Map(), generation: Symbol() }));

function invalidateMemoryCache(...changed) {
  const cache = parsedCache();
  for (const name of changed) cache.files.delete(name);
  cache.generation = Symbol();
  cache.prepared = false;
}

function memoryFiles() {
  let names;
  const directory = botKnowledge().memory;
  try { names = readdirSync(knowledgeDirectory(directory)).filter((name) => name.endsWith(".md")); } catch { return []; }
  const files = [];
  for (const file of names.sort()) {
    const name = file.slice(0, -3);
    if (!NAME_PATTERN.test(name)) continue;
    const path = join(directory, file);
    try {
      const stats = lstatSync(path);
      if (stats.isFile() && stats.nlink === 1) files.push({ name, path, stamp: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` });
    } catch {}
  }
  return files;
}

function memoryEntries() {
  const files = memoryFiles();
  const cache = parsedCache();
  if (cache.files.size === files.length && files.every(file => cache.files.get(file.name)?.stamp === file.stamp)) return cache.files;
  const entries = new Map();
  for (const { name, path, stamp } of files) {
    const prior = cache.files.get(name);
    if (prior?.stamp === stamp) { entries.set(name, prior); continue; }
    try {
      const text = memoryStore(name).read();
      if (text !== null) {
        const copy = memoryCopy(text);
        entries.set(name, { stamp, memory: { ...parseMemory(text, name), name, path, ...(copy && { restoreVersion: copy.version }) } });
      }
    } catch { /* Leave it out of the cache so the next listing retries the read. */ }
  }
  cache.files = entries;
  invalidateMemoryCache();
  return entries;
}

const sameScope = (a, b) => a.project === b.project && a.application === b.application;

// Whether `successor` is a stored record that retires `previous`.
const retires = (successor, previous) => Boolean(successor) && successor.replaces === previous.name && successor.name !== previous.name &&
  sameScope(successor, previous);

export function listMemories({ forSearch = false } = {}) {
  // Copies, because the reverse-link derivation below and callers mutate them.
  const memories = Array.from(memoryEntries().values(), ({ memory }) => ({ ...memory }));
  // The successor is the single commit record for a replacement. Derive the
  // reverse link rather than writing the predecessor in a second transaction.
  // Every stored successor retires its predecessor whatever its own state: in
  // a chain A <- B <- C, B retires A although C has retired B.
  const byName = new Map(memories.map(memory => [memory.name, memory]));
  const successorOf = new Map();
  for (const successor of memories) {
    const previous = byName.get(successor.replaces);
    if (previous && retires(successor, previous) && !successorOf.has(previous.name)) successorOf.set(previous.name, successor.name);
  }
  for (const memory of memories) {
    // A link stored in the file (an edit of a retired record writes it) holds
    // while that successor does; once it is deleted the memory is current again.
    const successor = retires(byName.get(memory.replaced_by), memory) ? memory.replaced_by : successorOf.get(memory.name);
    if (successor) { memory.status = 'replaced'; memory.replaced_by = successor; }
    else if (memory.replaced_by) { memory.status = 'active'; memory.replaced_by = undefined; }
  }
  // Keep the stored link for edits and revision checks, but never show a
  // searcher the name of a predecessor from a different scope.
  if (forSearch) for (const memory of memories) {
    if (memory.replaces && byName.get(memory.replaces)?.replaced_by !== memory.name) memory.replaces = undefined;
  }
  return memories;
}

export function readMemory(name) {
  return listMemories().find((memory) => memory.name === name) ?? null;
}

export function recallableMemory(memory, day) {
  return memory.status === "active" && memory.auto_recall !== "off" && !memoryExpired(memory.valid_through, day);
}

// A request uses one consistent read for its index, changes and excerpts.
// The opaque token lets a turn reuse its ranking without holding the files.
// A pending review reserves even hidden names against a concurrent Forget.
export function memoryView({ reserveNames } = {}) {
  const all = listMemories();
  if (reserveNames) for (const memory of all) reserveNames.add(memory.name);
  const cache = parsedCache();
  const day = localMemoryDay();
  // File stamps and cached embeddings do not change at local midnight.
  if (cache.day !== day) {
    cache.day = day;
    cache.generation = Symbol();
  }
  return { memories: all.filter(memory => recallableMemory(memory, day)), generation: cache.generation };
}

// A hand edit may leave the timestamp alone. Compare the values in the
// file, excluding reverse links and status derived from other files.
export function memoryRevision(memory) {
  const { description, type, updated, content, provenance, project, application, observed_at, replaces, learned_from } = memory;
  return createHash("sha256").update(JSON.stringify([description, type, updated, content, provenance,
    project, application, observed_at, replaces, learned_from, ...(memory.auto_recall === "off" ? ["off"] : []),
    ...(memory.valid_through !== undefined ? ["valid_through", memory.valid_through] : [])])).digest("hex");
}

const staleMemory = () => Object.assign(new Error("This memory changed elsewhere. Reopen Memory and review the latest copy before trying again."), { code: "ESTALE" });

function checkRevision(text, expected) {
  if (expected === undefined) return;
  const actual = text === null ? null : memoryRevision(parseMemory(text));
  if (expected !== actual) throw staleMemory();
}

// A new successor retires the original without changing its file. Check
// that derived link too, under the original's lock, before acting on it.
function checkSuccessor(memory) {
  const current = readMemory(memory.name);
  if (!current || current.status !== memory.status || current.replaced_by !== memory.replaced_by) throw staleMemory();
}

// origin.learnedFrom: the conversation the learning loop took this memory
// from, or the one it was saved in. It is the host's record, not something a
// model can set through memory_save, and later edits keep it. origin.source:
// the file or tool the wording came from (src/memory-source.js). It goes
// with that wording: new text without a source has none.
export function saveMemory(fields, options) {
  const { saved, lockName, change } = memoryToSave(fields, options);
  try { memoryStore(lockName).update(change); }
  catch (error) { throw error.code === "ESTALE" ? error : new Error(SAVE_FAILED); }
  finally { invalidateMemoryCache(saved.name); }
  return saved;
}

// saveMemory for the desktop's main process: waiting for the file's lock
// never holds up the window (#915).
export async function saveMemoryAsync(fields, options) {
  const { saved, lockName, change } = memoryToSave(fields, options);
  try { await updateMemoryAsync(lockName, change); }
  catch (error) { throw error.code === "ESTALE" ? error : new Error(SAVE_FAILED); }
  finally { invalidateMemoryCache(saved.name); }
  return saved;
}

const SAVE_FAILED = 'Memory storage failed; no replacement committed.';
const DELETE_FAILED = 'Memory storage failed; nothing was deleted.';

function checkProvenance(provenance) {
  if (provenance !== undefined && !['user-explicit', 'inferred'].includes(provenance)) throw new Error('Invalid memory provenance; verified observation cannot be declared by a model.');
}

// The last day an edit without a date keeps. A day that has passed belongs to
// the old wording: new wording must not be saved already expired. Repeating
// the same wording is no evidence that it holds again, so its day stays.
export function inheritedLastDay(existing, content) {
  if (!existing || existing.valid_through === undefined) return undefined;
  return memoryExpired(existing.valid_through) && oneLine(existing.content) !== oneLine(content) ? undefined : existing.valid_through;
}

// The proposed memory and the check to run under the file lock.
function memoryToSave({ name, description, type = "fact", content, provenance, project, application, observed_at, valid_through, replaces, ...unsupported },
    { learnedFrom, source, expectedRevision, reviewedRevision, checkBeforeSave, keepPrevious = false, clearValidThrough = false } = {}) {
  if (Object.keys(unsupported).length) throw new Error('Unsupported memory fields; contradiction invalidation requires host-verified source and value evidence.');
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) throw new Error("name must be lowercase letters, digits and dashes (1-64), like home-address or prefers-short-replies.");
  if (!MEMORY_TYPES.includes(type)) throw new Error(`type must be one of ${MEMORY_TYPES.join(", ")}.`);
  if (typeof content !== "string" || !content.trim() || content.length > MAX_CONTENT_CHARS) throw new Error(`content must be 1-${MAX_CONTENT_CHARS} characters.`);
  if (typeof description !== "string" || !description.trim()) throw new Error("description must be a one-line summary.");
  if (holdsControlCharacters(content)) throw new Error("content holds control characters (such as terminal color codes); remove them and save again.");
  // Checked on the text as given, before the description is cut to one line.
  if (holdsSecret(content) || holdsSecret(description)) throw new Error("This looks like a credential. Gizmo does not store secrets in memory.");
  const memories = listMemories();
  const existing = memories.find((memory) => memory.name === name) ?? null;
  // A memory saved before this check may still hold a secret, which the
  // model only ever sees as <redacted>. Saving that copy back would erase it.
  if (existing && (holdsSecret(existing.content) || holdsSecret(existing.description)) &&
      (keepPrevious || content.includes(REDACTED) || description.includes(REDACTED)))
    throw new Error(`${name} holds text that looks like a credential, which Gizmo hides from the model. The user can edit or forget it on the Memory page.`);
  checkProvenance(provenance);
  scope(project); scope(application); observedDate(observed_at);
  if (valid_through !== undefined && !validMemoryDate(valid_through)) throw new Error("Choose a real date for Valid through (YYYY-MM-DD).");
  if (learnedFrom !== undefined && (typeof learnedFrom !== 'string' || !CONVERSATION_PATTERN.test(learnedFrom))) throw new Error('Invalid conversation id.');
  const nextScope = { project: project ?? existing?.project, application: application ?? existing?.application };
  const moving = existing && !sameScope(existing, nextScope);
  // A plain edit preserves even a broken link from an older version.
  // Moving the successor can activate that link, so validate it just
  // like an explicit replacement and lock the predecessor if necessary.
  const link = moving && replaces === undefined ? existing.replaces : replaces;
  const replaced = link === undefined ? null : memories.find((memory) => memory.name === link) ?? null;
  if (existing?.provenance === 'user-explicit' && provenance !== 'user-explicit')
    throw new Error('Inferred memory cannot overwrite an explicit record.');
  // Repeating a valid link edits the successor. It must still be the
  // active record at commit time for a reviewed save.
  const alreadyReplacedByThis = existing?.replaces === link && replaced?.replaced_by === name;
  // A review names the active fact it saw, or null for a new fact. An
  // update under a new name must still claim a free destination.
  if (reviewedRevision !== undefined) {
    const original = existing ?? replaced;
    if ((replaced && existing && !alreadyReplacedByThis) || (original && original.status !== "active")) throw staleMemory();
    if ((original ? memoryRevision(original) : null) !== reviewedRevision) throw staleMemory();
  }
  if (replaces && existing && existing.replaces !== replaces) throw new Error('Replacement needs a new name.');
  // Check incoming links too, even if a mismatch hid the backlink.
  if (moving && memories.some(entry => entry.replaces === name))
    throw new Error("Linked memories must stay in the same scope. Use a new name for a different project or application.");
  if (link !== undefined && (!NAME_PATTERN.test(link) || link === name || !replaced || !sameScope(nextScope, replaced) ||
      (replaced.status !== 'active' && !alreadyReplacedByThis)))
    throw new Error('Replacement must name an active memory in the same scope.');
  const observation = observed_at ?? existing?.observed_at;
  if (observation && ((existing?.observed_at && observation < existing.observed_at) ||
      (!alreadyReplacedByThis && replaced?.observed_at && observation < replaced.observed_at)))
    throw new Error('Older memory observation cannot overwrite a newer record.');
  if (replaced?.provenance === 'user-explicit' && provenance !== 'user-explicit')
    throw new Error('Inferred memory cannot replace an explicit record.');

  if (!existing && memories.length >= MAX_MEMORIES) throw new Error(`Memory is full (${MAX_MEMORIES}). Delete outdated memories first.`);
  const memory = { name, description: oneLine(description, MAX_DESCRIPTION_CHARS), type, updated: new Date().toISOString(), content: content.trim(),
    provenance: provenance ?? existing?.provenance ?? 'inferred', ...nextScope,
    observed_at: observation, status: existing?.status ?? 'active', replaces: replaces ?? existing?.replaces,
    valid_through: clearValidThrough ? undefined : valid_through ?? inheritedLastDay(existing, content),
    ...(existing?.auto_recall === "off" && { auto_recall: "off" }),
    replaced_by: existing?.replaced_by, learned_from: learnedFrom ?? existing?.learned_from,
    ...(source ? checkedSource(source) : existing && oneLine(existing.content) === oneLine(content) ? sourceOf(existing) : {}) };
  if (!existing && memories.some(entry => retires(entry, memory)))
    throw new Error("That name is still linked to a replacement in this scope. Use a different name.");
  // Provenance and date checks apply to the record we just read. Another
  // writer can change it (or claim a free name) before we get the lock.
  const revision = expectedRevision === undefined ? (existing ? memoryRevision(existing) : null) : expectedRevision;
  const change = text => {
    checkBeforeSave?.();
    checkRevision(text, revision);
    if (existing && (reviewedRevision || moving)) checkSuccessor(existing);
    ensureMemoryDir();
    const next = formatMemory(memory, text);
    return keepPrevious && existing ? keepMemoryCopy(next, text, saved) : next;
  };
  const saved = { ...memory, path: memoryPath(name), created: !existing };
  if (existing?.valid_through && !memory.valid_through) saved.removedLastDay = existing.valid_through;
  if (!replaced || alreadyReplacedByThis) return { saved, lockName: name, change };
  // Two proposals can use different new names for the same original.
  // Serialize them on that original and commit only the successor file.
  const replacedRevision = memoryRevision(replaced);
  return { saved, lockName: replaced.name, change(text) {
    checkRevision(text, replacedRevision);
    checkSuccessor(replaced);
    memoryStore(name).update(change, { waitMs: 0 });
  } };
}

// Recheck the exact edit and both halves of its restore copy while holding
// the memory's lock. A successor can retire the file without changing it.
export function restoreMemoryEdit(name, version, { async = false } = {}) {
  const memory = readMemory(name);
  if (!memory || memory.status !== "active" || !Number.isSafeInteger(version) || memory.restoreVersion !== version) {
    throw new Error("This memory changed after Gizmo saved it. Edit or forget it on the Memory page.");
  }
  const change = text => {
    const copy = memoryCopy(text);
    if (copy?.version !== version) throw staleMemory();
    checkSuccessor(memory);
    const previous = JSON.parse(copy.previous);
    if (!previous || typeof previous !== "string" || parseMemory(previous, name).name !== name) throw staleMemory();
    return checkMemoryText(previous);
  };
  const result = { action: "memory_restored", name };
  if (async) return updateMemoryAsync(name, change).then(() => result).finally(() => invalidateMemoryCache(name));
  try { memoryStore(name).update(change); return result; }
  finally { invalidateMemoryCache(name); }
}

// Deleting B from a chain A <- B <- C must not bring A back as current: C
// takes over B's link first, in one write, so a crash in between leaves A
// retired. Deleting the current end of a chain does make the memory it
// replaced current again; the result names it (`reactivated`) so the caller
// can say so, or delete that one too.
export function deleteMemory(name, expectedRevision) {
  const deletion = memoryDeletion(name, expectedRevision);
  memoryStore(name).update(deletion.change);
  return deletion.result();
}

// deleteMemory for the desktop's main process (#915).
export async function deleteMemoryAsync(name, expectedRevision) {
  const deletion = memoryDeletion(name, expectedRevision);
  await updateMemoryAsync(name, deletion.change);
  return deletion.result();
}

// Only the user changes this preference. It is distinct from replacement
// and forgetting, and an ordinary edit preserves it. A model cannot set it.
export async function setMemoryRecall(name, revision, enabled) {
  if (!NAME_PATTERN.test(name) || !/^[0-9a-f]{64}$/.test(revision) || typeof enabled !== "boolean") throw staleMemory();
  try {
    await updateMemoryAsync(name, text => {
      if (!text) throw staleMemory();
      const memory = parseMemory(text, name);
      if (memory.name !== name || memoryRevision(memory) !== revision) throw staleMemory();
      if (memory.status !== "active") throw staleMemory();
      checkSuccessor(memory);
      return formatMemory({ ...memory, auto_recall: enabled ? undefined : "off" }, text);
    });
  } finally { invalidateMemoryCache(name); }
}

// "Still right" on the Memory page: the user vouches for the memory as it
// stands. Its time of saving stays, and its file is read again, so the next
// change of that file counts from here.
export async function confirmMemory(name, revision) {
  const seen = typeof name === "string" ? readMemory(name) : null;
  if (!seen || seen.status !== "active" || memoryRevision(seen) !== revision) throw staleMemory();
  const source = seen.source_file && (await fileSource(seen.source_file))?.source;
  try {
    await updateMemoryAsync(name, text => {
      checkRevision(text, revision);
      checkSuccessor(seen);
      return formatMemory({ ...parseMemory(text, name), provenance: "user-explicit", confirmed_at: new Date().toISOString(), ...source }, text);
    });
  } finally { invalidateMemoryCache(name); }
}

// The parsed facts of a stored memory live as long as its parsed file.
function storedFacts(memory) {
  const entry = parsedCache().files.get(memory.name);
  if (!entry || entry.memory.description !== memory.description || entry.memory.content !== memory.content) return memoryFacts(memory);
  return entry.facts ??= memoryFacts(memory);
}

// Pairs the user keeps on purpose, in this bot's own folder. A digest of both
// texts, so an edit of either brings the pair back. A damaged list only means
// the pairs are listed again.
const MAX_KEPT_PAIRS = 500;
const keptPairs = () => libraryStore({ name: "memory-conflicts", path: join(botKnowledge().learning, "memory-conflicts.json"), kind: "record",
  parse(text) {
    const list = JSON.parse(text);
    if (!Array.isArray(list)) throw new Error("Not a list of memory pairs.");
    return list;
  }, format: list => JSON.stringify(list), empty: () => [] });

function readKeptPairs() {
  try { return new Set(keptPairs().read()); } catch { return new Set(); }
}

const isKeptPair = () => {
  let kept;
  return (a, b) => (kept ??= readKeptPairs()).has(pairKey(a, b));
};

// Comparing a full library takes a while, so the list is made in a worker.
const findConflicts = createWorkerQueue(new URL("./memory-conflicts-worker.js", import.meta.url), { label: "Memory comparison", timeoutMs: 20_000, scoped: false });

// { pairs, more }: active memories of this bot that seem to give different
// answers, without the pairs the user keeps. more: there are others.
export async function memoryConflicts(memories = listMemories()) {
  const active = memories.filter(memory => recallableMemory(memory));
  if (active.length < 2) return { pairs: [], more: false };
  const { pairs, more } = await findConflicts({ kept: [...readKeptPairs()],
    memories: active.map(({ name, description, content, project, application }) => ({ name, description, content, project, application })) });
  return { pairs: pairs.map(pair => pair.map(index => active[index])), more };
}

// "Keep both": each memory stays exactly as it is.
export async function keepConflictingMemories(first, second) {
  const pair = [first, second].map(({ name, revision }) => {
    const memory = readMemory(name);
    if (!memory || memoryRevision(memory) !== revision) throw staleMemory();
    return memory;
  });
  const key = pairKey(...pair);
  await keptPairs().updateAsync(list => [...list.filter(item => item !== key), key].slice(-MAX_KEPT_PAIRS));
}

async function updateMemoryAsync(name, change) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      return await memoryStore(name).updateAsync(change, { waitMs: Math.max(0, deadline - Date.now()) });
    } catch (error) {
      if (error.code !== "ELOCKED" || Date.now() >= deadline) throw error;
      // The successor was busy. Drop the first lock and yield before
      // rechecking both files. Never hold either lock across an await.
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

// Check the memory being forgotten under its lock, then check and relink
// its successor without waiting on a second lock. A conflict must leave
// the original chain intact, including when a user edits the middle link.
function memoryDeletion(name, expectedRevision) {
  const memories = listMemories();
  const memory = memories.find((entry) => entry.name === name);
  if (!memory) throw new Error(`No memory named ${name}.`);
  const previous = memories.find((entry) => entry.name === memory.replaces && entry.replaced_by === name);
  const successor = memories.find((entry) => entry.name === memory.replaced_by && entry.replaces === name);
  const revision = expectedRevision ?? memoryRevision(memory);
  const successorRevision = successor && memoryRevision(successor);
  let result;
  const change = text => {
    checkRevision(text, revision);
    checkSuccessor(memory);
    if (successor) {
      try {
        memoryStore(successor.name).update(current => {
          checkRevision(current, successorRevision);
          // Deleting the oldest link detaches its successor. Otherwise
          // reusing the name would immediately retire a different memory.
          // Keep the rest of the header and the body exactly as written.
          return current.replace(FRONT_MATTER, header =>
            header.replace(/^replaces:[^\r\n]*(\r?\n)/gm, previous ? `replaces: ${previous.name}$1` : ""));
        }, { waitMs: 0 });
      } catch (error) {
        if (error.code === "ESTALE" || error.code === "ELOCKED") throw error;
        throw new Error(DELETE_FAILED);
      }
    }
    try { memoryStore(memory.name).remove(); } finally { invalidateMemoryCache(memory.name, successor?.name); }
    const reactivated = previous && !successor && readMemory(previous.name)?.status === 'active' ? previous.name : undefined;
    result = { ...memory, reactivated };
    // The file is gone. Return undefined so the store leaves it empty.
  };
  return { change, result: () => result };
}

// Whether a memory belongs to the given project/application context (an
// unscoped memory belongs everywhere).
function inScope(memory, context = {}) {
  return recallableMemory(memory) && (!memory.project || memory.project === context.project) &&
    (!memory.application || memory.application === context.application);
}

// "project=alpha, application=portal", or "" for an unscoped memory.
export function scopeLabel(memory) {
  return [memory.project && `project=${memory.project}`, memory.application && `application=${memory.application}`].filter(Boolean).join(", ");
}

const hasScope = (context) => Boolean(context.project || context.application);

// Terms and vectors have the same lifetime and owner as the parsed file.
// A caller can also rank its own snapshot, including older text.
function memoryTerms(memory, files) {
  const entry = files.get(memory.name);
  if (!entry || entry.memory.description !== memory.description || entry.memory.content !== memory.content) return memoryFeatures(memory);
  return entry.features ??= memoryFeatures(memory);
}

// A search can explore all scopes. Don't volunteer a scoped body unless
// the message names its scope, including both parts of a combined scope.
export function automaticRecallCandidates(userText, memories) {
  const message = " " + String(userText).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ") + " ";
  const named = slug => !slug || message.includes(" " + slug.replaceAll("-", " ") + " ");
  return memories.filter(memory => recallableMemory(memory) && named(memory.project) && named(memory.application));
}

// A full store can contain four million characters. Prepare cold caches
// in slices on agent calls, letting the desktop respond and Stop take
// effect. The caller reads the current records again after any yield.
// A learning review supplies its own candidates across all projects. It
// needs word features even for identifiers and long, word-only queries.
export async function prepareMemorySearch(query, signal, { context, related = false, candidates } = {}) {
  signal?.throwIfAborted();
  const semantic = queryWords(query);
  if (!semantic && (!candidates || !recallQuery(query).terms.length)) return;
  const all = candidates ? null : listMemories();
  const cache = parsedCache();
  if (cache.prepared) return;
  const { generation } = cache;
  const memories = candidates ?? (related ? all.filter(relatedCandidate)
    : context ? searchCandidates(all, context, true) : automaticRecallCandidates(query, all));
  if (!memories.length) return;
  const current = () => generation === parsedCache().generation;
  async function prepare(encode) {
    let started = performance.now();
    for (const memory of memories) {
      const features = memoryTerms(memory, cache.files);
      if (encode) encodeMemory(memory, features);
      if (performance.now() - started >= 8) {
        await yieldToHost(undefined, { signal });
        if (!current()) return;
        started = performance.now();
      }
    }
  }
  // Match semanticCandidates' exact lexical cutoff on precisely the same
  // eligible records. The Memory page can hide an exact hit with a filter
  // and always asks for related passages as well.
  if (!related) {
    await prepare(false);
    signal?.throwIfAborted();
    if (!semantic || !current()) return;
    const parsed = recallQuery(query);
    if (!parsed.terms.length || rankRecall(parsed, memoryDocuments(memories))[0]?.coverage === parsed.terms.length) return;
  }
  if (!await prepareEmbeddingModel()) return;
  signal?.throwIfAborted();
  if (!current()) return;
  await prepare(true);
  if (all && current() && memories.length === all.filter(memory => memory.status === "active").length) cache.prepared = true;
}

// Scope and observation date can change without an edit to the indexed text.
function memoryDocuments(memories) {
  const { files } = parsedCache();
  return memories.map(memory => {
    const features = memoryTerms(memory, files);
    const { head, body, entities } = features;
    const metadata = recallTerms([memory.project, memory.application, memory.observed_at?.slice(0, 10)].join(" "));
    return { item: { memory, entities, features }, head: [...head, ...metadata], body };
  });
}

export function rankMemories(query, memories) {
  const parsed = recallQuery(query);
  if (!parsed.terms.length) return [];
  const documents = memoryDocuments(memories.filter(memory => !memoryExpired(memory.valid_through)));
  return semanticMatches(query, documents, rankRecall(parsed, documents), parsed.terms);
}

const relatedCandidate = memory => memory.status === "active" && !memoryExpired(memory.valid_through);

// The Memory page already has the text. Let it apply its own filters to
// current matches without sending vectors, paths or another copy of a note.
export async function relatedMemories(query) {
  if (typeof query !== "string" || !query.trim() || query.length > 512) throw new Error("Invalid memory query.");
  if (!queryWords(query)) return [];
  await prepareMemorySearch(query, undefined, { related: true });
  const documents = memoryDocuments(listMemories().filter(relatedCandidate));
  const { terms } = recallQuery(query);
  // A literal hit hidden by a page filter must not suppress other matches.
  // Keep partial word evidence so "bank account" cannot suggest a river bank.
  const partial = rankTerms(terms, documents).filter(hit => hit.matched < terms.length)
    .map(({ item, matched, matches }) => ({ memory: item.memory, matched, matches }));
  return semanticCandidates(query, documents, terms, partial)
    .map(({ memory }) => ({ name: memory.name, revision: memoryRevision(memory) }));
}

// A query without a project or application searches every scope (results
// carry their scope); with one, only that scope and unscoped memories.
function searchCandidates(all, context, hasTerms) {
  const everyScope = hasTerms && !hasScope(context);
  return all.filter(memory => everyScope ? recallableMemory(memory) : inScope(memory, context));
}

function searchEntries(query, limit, context) {
  const hasTerms = tokenize(query).length > 0;
  const memories = searchCandidates(listMemories({ forSearch: true }), context, hasTerms);
  if (!hasTerms) return memories.slice(0, limit).map(memory => ({ memory }));
  return rankMemories(query, memories).slice(0, limit);
}

export function searchMemories(query, limit = 8, context = {}) {
  return searchEntries(query, limit, context).map(entry => entry.memory);
}

// One line per scope outside the context: how many memories it holds and
// how to search it, so scoped memories are discoverable without listing them.
function scopeCounts(memories, context) {
  const counts = new Map();
  for (const memory of memories) {
    if (!recallableMemory(memory) || inScope(memory, context)) continue;
    const label = scopeLabel(memory);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return counts;
}

function scopeSummaryLines(counts) {
  return [...counts].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 40).map(([label, count]) =>
    `- ${count} ${count === 1 ? "memory" : "memories"} for ${label}; search with memory_search ${label.replace(", ", " ")}`);
}

// The index that goes into the stable context block.
export function memoryIndexText(memories = listMemories(), context = {}) {
  return indexText(memories.filter(memory => inScope(memory, context)), scopeCounts(memories, context));
}

function indexText(memories, scopes) {
  const scoped = scopeSummaryLines(scopes);
  // The cached index can outlive a change of learning mode.
  if (!memories.length && !scoped.length) return "No saved memories yet.";
  const lines = [];
  let used = 0, omitted = 0;
  for (const memory of [...memories].sort((a, b) => b.updated.localeCompare(a.updated))) {
    const detail = memory.provenance === 'legacy' ? '' : `; ${memory.provenance}${memory.observed_at ? `, observed ${memory.observed_at}` : ''}`;
    const line = `- ${memory.name} (${memory.type}): ${redactText(memory.description)}${detail}${validityLabel(memory)}`;
    if (used + line.length > MAX_INDEX_CHARS) { omitted++; continue; }
    used += line.length + 1;
    lines.push(line);
  }
  if (omitted) lines.push(`[${omitted} older memories not listed; find them with memory_search.]`);
  if (scoped.length) lines.push("Scoped memories (not listed; memory_search with a query also searches them):", ...scoped);
  return lines.join("\n");
}

// The memory index as of one moment, kept for a conversation so the request
// prefix that carries it stays the same (and prompt caches keep hitting)
// when memories are saved mid-conversation. memoryChangesText lists what
// was added since, for the varying end of the request. Once an entry it
// lists is edited, replaced, deleted or moved to another scope, in Gizmo or
// by hand, the snapshot no longer holds (memorySnapshotHolds) and the caller
// takes a new one, so the old entry is not sent again.
export function memorySnapshot(memories = listMemories(), context = {}) {
  const scoped = memories.filter(memory => inScope(memory, context));
  const scopes = scopeCounts(memories, context);
  return { text: indexText(scoped, scopes), scopes, versions: new Map(scoped.map(memory => [memory.name, snapshotVersion(memory)])) };
}

// What an index entry shows, with its time and scope. A hand edit may leave
// `updated` alone; one that changes only the body leaves the entry true.
const snapshotVersion = (memory) => JSON.stringify([memory.updated, memory.type, memory.description, memory.provenance,
  memory.observed_at, memory.project, memory.application, memory.valid_through]);

const validityLabel = memory => memory.valid_through ? `; valid through ${memory.valid_through}` : "";

// A changed count also invalidates the prefix, including the last memory
// leaving a scope. New entries and scopes can go after the prefix.
export function memorySnapshotHolds(snapshot, memories = listMemories(), context = {}) {
  if (!snapshot) return false;
  const counts = scopeCounts(memories, context);
  for (const [label, count] of snapshot.scopes) if (counts.get(label) !== count) return false;
  const current = new Map(memories.filter(memory => inScope(memory, context)).map(memory => [memory.name, memory]));
  for (const [name, version] of snapshot.versions) {
    const memory = current.get(name);
    if (!memory || snapshotVersion(memory) !== version) return false;
  }
  return true;
}

const MAX_CHANGES_CHARS = 2_000;
export function memoryChangesText(snapshot, memories = listMemories(), context = {}) {
  if (!snapshot) return "";
  const current = memories.filter(memory => inScope(memory, context));
  const lines = [];
  for (const memory of [...current].sort((a, b) => b.updated.localeCompare(a.updated))) {
    const before = snapshot.versions.get(memory.name);
    if (before === snapshotVersion(memory)) continue;
    lines.push(`- ${memory.name} (${memory.type}): ${redactText(memory.description)}${validityLabel(memory)} [${before === undefined ? "new" : "updated"}]`);
  }
  const names = new Set(current.map(memory => memory.name));
  for (const name of snapshot.versions.keys()) if (!names.has(name)) lines.push(`- ${name}: deleted`);
  const addedScopes = scopeCounts(memories, context);
  for (const label of snapshot.scopes.keys()) addedScopes.delete(label);
  lines.push(...scopeSummaryLines(addedScopes));
  if (!lines.length) return "";
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > MAX_CHANGES_CHARS) break;
    used += line.length + 1;
    kept.push(line);
  }
  if (kept.length < lines.length) kept.push(`[${lines.length - kept.length} more changes; find them with memory_search.]`);
  return "MEMORY CHANGES SINCE THE MEMORY LIST ABOVE WAS TAKEN (these supersede it)\n" + kept.join("\n");
}

// What memory_search shows the model. A memory saved before the credential
// check may hold a secret: the file keeps it for the user, and the model
// gets it redacted and marked so.
const storedMemories = new WeakMap();
function publicMemory(memory) {
  const { name, description, type, updated, content, provenance, project, application, observed_at, valid_through, status, replaces, replaced_by } = memory;
  const shown = { description: redactText(description), content: redactText(content) };
  const redacted = shown.description !== description || shown.content !== content;
  const view = { name, description: shown.description, type, updated, content: shown.content, provenance, project, application, observed_at, status,
    ...(valid_through && { valid_through }), replaces, replaced_by, ...(project || application ? { scope: scopeLabel({ project, application }) } : {}), ...(redacted ? { redacted: true } : {}) };
  storedMemories.set(view, memory);
  return view;
}

// Bind the committed version to the exact host result, outside the JSON
// sent to the model. A custom tool cannot forge an undo by returning the
// same object shape. Replacing an existing memory has no restore copy.
const creations = new WeakMap();
export const memoryCreation = result => creations.get(result);

// A required review covers only the version and library the user saw.
// Reuse the same validation before showing the proposal and at dispatch.
const memoryReviews = new WeakMap();

// The tool's word for removing a last day. A stored date is only ever a day.
const NO_LAST_DAY = "none";
function lastDayChange({ [SAVE_REQUEST]: _request, source: _source, ...args }) {
  if (args.valid_through !== NO_LAST_DAY) return { memory: args, clearValidThrough: false };
  const { valid_through, ...memory } = args;
  return { memory, clearValidThrough: true };
}

function memoryApprovalDetail(args) {
  const existing = readMemory(args.name);
  const original = existing ?? (args.replaces ? readMemory(args.replaces) : null);
  const { memory, clearValidThrough } = lastDayChange(args);
  const check = { reviewedRevision: original ? memoryRevision(original) : null, clearValidThrough };
  memoryToSave(memory, check);
  const owner = botKnowledge().id;
  memoryReviews.set(args, { owner, check });
  return { effect: {
    kind: "save_memory",
    what: existing ? "Replace the saved memory with the proposed text." :
      original ? "Save a new memory and retire the one it replaces." : "Save this for future conversations and tasks.",
    where: owner ? "This specialist’s memory" : "Gizmo’s memory",
    undo: existing ? "Editing replaces the previous text. No restore copy is kept." : "You can remove the new entry in Memory.",
    undoable: existing ? "no" : "yes",
  } };
}

// Inferences from a normal tool call must not bypass the review list or
// declare themselves explicit. Validate the exact same fields before a
// proposal as before a save, including scope, provenance and replacement.
function inferredMemory(args, mode, sessionId, ask, source) {
  const skipped = () => ({ action: "memory_unchanged", note: `Learning is off. Nothing was saved.${ask}` });
  if (mode() === "off") return skipped();
  const safety = checkMemorySafety(args);
  if (!safety.ok) throw new Error(`Cannot remember this because ${safetyReasonText(safety.reasons)}.`);
  checkProvenance(args.provenance);
  const change = lastDayChange(args);
  const memory = { ...change.memory, provenance: "inferred" };
  const original = readMemory(args.replaces ?? args.name);
  if (change.clearValidThrough && inheritedLastDay(original, memory.content)) {
    throw new Error("Only the user can remove a memory’s last day. Ask them to confirm. Nothing was saved.");
  }
  if (original) {
    for (const field of ["project", "application"]) {
      if (memory[field] !== undefined && memory[field] !== original[field]) throw staleMemory();
      if (original[field]) memory[field] = original[field];
    }
  }
  const reviewedRevision = original ? memoryRevision(original) : null;
  const options = { reviewedRevision, learnedFrom: sessionId || undefined, source, keepPrevious: true };
  memoryToSave(memory, options);
  // Do not hand out a deletion receipt for a replacement. Review the
  // complete pair first and let the ordinary approval keep a restore copy.
  if (!original && mode() === "auto") {
    try {
      const saved = saveMemory(memory, { ...options, checkBeforeSave() {
        if (mode() !== "auto") throw staleMemory();
      } });
      return memoryResult(saved, args);
    } catch (error) { if (mode() === "auto") throw error; }
  }
  if (mode() === "off") return skipped();
  const proposed = { ...memory };
  delete proposed.provenance;
  if (original) proposed.replaces = original.name;
  const { status } = queueSuggestion({ kind: "memory", memory: proposed, sessionId, ...(source && { source }), expectedMemoryRevision: reviewedRevision ?? undefined },
    { when: () => mode() !== "off" });
  if (status === "outdated") return skipped();
  if (status === "deferred") throw new Error("The learning review list is full. No memory was saved.");
  return { action: "memory_suggested", name: memory.name, note: `Queued for review in Skills. The memory has not been saved.${ask}` };
}

// A day the call did not give is easy to overlook. Say what became of it.
function lastDayNote({ valid_through: day, removedLastDay }, args) {
  if (args.valid_through !== undefined) return {};
  if (removedLastDay) return { note: `Its earlier last day, ${removedLastDay}, had passed and was removed. This memory now has no end date.` };
  if (!day) return {};
  return { note: memoryExpired(day)
    ? `This memory expired after ${day} and is still not used. If it holds again, save it with a new valid_through or "none".`
    : `It keeps its last day, ${day}. If that no longer applies, save it with a new valid_through or "none".` };
}

function memoryResult(saved, args) {
  const result = { action: saved.created ? "memory_created" : "memory_updated", name: saved.name,
    ...(saved.valid_through && { valid_through: saved.valid_through }), ...lastDayNote(saved, args) };
  if (saved.created) creations.set(result, saved);
  return result;
}

const SIMILAR_CHARS = 300;
const MAY_CONFLICT = "may_conflict marks memories that may disagree with this one. Both stay saved. ";
const CONFLICT_STEPS = {
  chat: "If they really disagree, show the user the old and new facts together and ask which is right, then delete the wrong one. If both hold, say nothing.",
  unattended: "Do not ask or delete. The pair is listed under Possible conflicts on the Memory page for the user to review.",
};

// The saved memories closest to the one just saved, so the model can replace
// the old one, keep both or ask. Found from the words, with no model request.
function withSimilar(result, saved, unattended) {
  // One that is already replaced is out of use, so it contradicts nothing.
  if (saved.status !== "active" || !["memory_created", "memory_updated"].includes(result.action)) return result;
  let similar;
  // The save is done. A failure here must not report it as failed.
  try { similar = similarMemories(saved, listMemories().filter(memory => recallableMemory(memory)), { facts: storedFacts, keep: isKeptPair() }); } catch { return result; }
  if (!similar.length) return result;
  result.similar = similar.map(({ memory, conflict }) => ({ name: memory.name, description: redactText(memory.description),
    content: oneLine(redactText(memory.content), SIMILAR_CHARS), ...(conflict && { may_conflict: true }) }));
  if (similar.some(item => item.conflict)) {
    result.similar_note = MAY_CONFLICT + CONFLICT_STEPS[unattended ? "unattended" : "chat"];
  }
  return result;
}

const NO_SOURCE = "The source was not recorded. Name a file on this computer's own disks or a tool that ran in this request.";

export function memorySaveTool(args = {}, context = {}) {
  const { headless, scheduled, toolCalls, signal } = context;
  const finish = source => {
    const result = saveFromTool(args, context, source);
    const saved = !result.error && readMemory(args.name);
    if (saved) withSimilar(result, saved, scheduled || headless?.());
    if (args.source?.trim?.() && !source && !result.error && result.action !== "memory_unchanged") result.source_note = NO_SOURCE;
    return result;
  };
  if (args.source === undefined || (typeof args.source === "string" && !args.source.trim())) return finish();
  return resolveSource(args.source, toolCalls?.(), signal).then(finish, error => ({ error: error.message }));
}

function saveFromTool(args, { inference, conversationId, scheduled, headless }, source) {
  try {
    const reviewed = memoryReviews.get(args);
    memoryReviews.delete(args);
    if (reviewed && reviewed.owner !== botKnowledge().id) throw staleMemory();
    if (scheduled && addsTaskProgress(args.content)) {
      return { action: "memory_unchanged", note: "Put progress for this job in task_notes. No memory was saved." };
    }
    if (inference) return inferredMemory(args, inference, conversationId, howToAsk(headless), source);
    const { memory, clearValidThrough } = lastDayChange(args);
    return memoryResult(saveMemory(memory, { ...reviewed?.check, clearValidThrough, source,
      learnedFrom: CONVERSATION_PATTERN.test(conversationId ?? "") ? conversationId : undefined }), args);
  } catch (error) { return { error: error.message }; }
}

// Where each memory came from, in one short line, now that it is being read.
// Without a signal (a direct library call) no file or conversation is checked.
function withSources(result, signal) {
  const read = result.memories.filter(memory => !memory.content_truncated && storedMemories.has(memory));
  const show = (states, conversations) => {
    for (const memory of read) {
      const stored = storedMemories.get(memory);
      const line = sourceLine(stored, { state: states?.get(stored.name), conversation: conversations?.get(stored.learned_from) });
      if (line) memory.source = line;
    }
    return result;
  };
  const stored = read.map(memory => storedMemories.get(memory));
  if (!signal || !stored.some(memory => memory.source_file || memory.learned_from)) return show();
  return sourceStates(stored, signal).then(states => show(states, savedConversations(stored)));
}

// The session_read id of each conversation that is still saved for this bot.
const MAX_SESSION_READS = 200;
function savedConversations(memories) {
  const wanted = new Set(memories.map(memory => memory.learned_from).filter(Boolean));
  const found = new Map();
  if (!wanted.size) return found;
  try {
    const allowed = modelRecallFilter();
    for (const session of recallCandidates(MAX_SESSION_READS).sessions) {
      const id = session.conversationId || session.id;
      if (!wanted.has(id) || found.has(id) || !allowed(session)) continue;
      // The list does not say which automatic run a session is of, and with
      // that session_read may refuse it.
      try { if (!session.scheduled || allowed({ ...loadSession(session.id), id: session.id })) found.set(id, session.id); }
      catch { /* Gone or unreadable, so there is nothing to point to. */ }
    }
  } catch { /* The memory itself was read. */ }
  return found;
}

export function memorySearchTool(args = {}, { signal } = {}) {
  if (typeof args.name === "string" && args.name) {
    const memory = listMemories({ forSearch: true }).find(entry => entry.name === args.name);
    if (memory && memoryExpired(memory.valid_through)) return { count: 0, memories: [], note: "That memory expired. Ask for current information." };
    return memory ? withSources({ count: 1, memories: [publicMemory(memory)] }, signal) : { count: 0, memories: [], note: `No memory named ${args.name}.` };
  }
  if (signal && args.query) return prepareMemorySearch(args.query, signal, { context: args }).then(() => {
    signal.throwIfAborted();
    return withSources(memorySearchResults(args), signal);
  });
  return withSources(memorySearchResults(args), signal);
}

function memorySearchResults(args) {
  const limit = Math.min(Math.max(Math.floor(Number(args.max_results) || 8), 1), 25);
  const memories = searchEntries(args.query, limit, { project: args.project, application: args.application });
  return fitSearchResults(memories, recallQuery(args.query).terms);
}

// Up to 25 memories of 8,000 characters would overflow the tool result
// budget. Later (lower-ranked) results keep a preview; read one in full by name.
function fitSearchResults(memories, terms) {
  let used = 0;
  let shortened = 0;
  const fitted = memories.map((entry) => {
    const memory = publicMemory(entry.memory);
    if (entry.semantic) memory.match = entry.matched ? "hybrid" : "semantic";
    const size = JSON.stringify(memory).length;
    if (used + size <= MAX_SEARCH_OUTPUT_CHARS) {
      used += size;
      return memory;
    }
    shortened++;
    const preview = { ...memory, content: memoryPassage(memory.content, terms, MEMORY_PREVIEW_CHARS, entry.focus), content_truncated: true };
    used += JSON.stringify(preview).length;
    return preview;
  });
  return { count: fitted.length, memories: fitted,
    ...(shortened ? { note: `${shortened} lower-ranked memories show only a ${MEMORY_PREVIEW_CHARS}-character preview (content_truncated). Read one in full with memory_search name.` } : {}) };
}

export function memoryDeleteTool(args = {}) {
  try {
    const { reactivated } = deleteMemory(args.name);
    return { action: "memory_deleted", name: args.name, ...(reactivated ? { reactivated,
      note: `${reactivated}, which this memory had replaced, is current again. Delete it too if it should also be forgotten.` } : {}) };
  } catch (error) { return { error: error.message }; }
}

export const MEMORY_TOOL_DEFINITIONS = [
  toolDefinition("memory_save",
    "Save or update a durable memory. Do not save secrets, private paths, one-off task state or unverified model claims as observations. Reusing a name edits it; replaces links to an obsolete named memory.",
    {
      name: param.string("Short slug: lowercase letters, digits and dashes, like prefers-morning-meetings."),
      description: param.string("One-line summary shown in the memory index."),
      type: param.string("user: who they are; preference: how they like things done; project: ongoing work; reference: where to find things; fact: anything else.", { enum: MEMORY_TYPES }),
      content: param.string("The memory itself, with enough context to be useful months from now."),
      provenance: param.string("User explicitly stated this, or an unverified inference. Never label model output verified.", { enum: ['user-explicit', 'inferred'] }),
      project: param.string("Optional project slug for a fact that holds only there; the index then counts it under that scope."),
      application: param.string("Optional application slug for a fact that holds only there; the index then counts it under that scope."),
      observed_at: param.string("Optional actual observation date in UTC ISO milliseconds; not a verification claim."),
      valid_through: param.string("Explicit last local day for a temporary fact (YYYY-MM-DD), or none to remove it. Never infer from age. Asks for confirmation."),
      replaces: param.string("Optional existing name to retire while keeping it inspectable/deletable."),
      source: param.string("Where you read this fact: the file's path or the tool's name. Omit if the user said it."),
      [SAVE_REQUEST]: param.string(SAVE_REQUEST_FIELD),
    }, ["name", "description", "type", "content"], {
      approval: args => args.valid_through === undefined ? "never" : "always",
      approvalDetail: memoryApprovalDetail,
      // Subagents never get it (src/agent/subagents.js).
      subagents: false,
    }),
  toolDefinition("memory_search",
    "Read saved memories. An exact name can open a replaced record for correction or deletion. A query finds active records across all scopes unless filtered by project or application. Results show scope.",
    {
      name: param.string("Exact memory name from the index."),
      query: param.string("Words or a short phrase. Semantic matches suggest related meanings."),
      max_results: param.integer("Default 8, at most 25.", { minimum: 1 }),
      project: param.string("Exact project slug: only that project's and unscoped memories."),
      application: param.string("Exact application slug: only that application's and unscoped memories."),
    }, null),
  toolDefinition("memory_delete",
    "Delete a saved memory that is wrong or outdated, or that the user asked you to forget.",
    { name: param.string("Exact memory name.") }, ["name"], {
      // Subagents never get it (src/agent/subagents.js).
      subagents: false,
    }),
];
