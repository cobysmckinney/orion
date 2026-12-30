// A chat's artifacts: the documents Gizmo created or showed in it. The list
// belongs to the conversation: it is saved with the session and comes back
// when the conversation is resumed. The files themselves stay where they
// were written; a record only points at one.
import { basename, isAbsolute } from "node:path";
import { artifactKindOf, isArtifactType, MAX_VIEW_BYTES } from "./kinds.js";
import { canonicalPath } from "../paths.js";
import { withoutUnsupportedCharacters } from "../documents/xml.js";
import { MAX_ARTIFACTS } from "../file-lists.js";
import { savedReviewNotes } from "./review.js";
import { isBotId } from "../bot-tasks.js";
import { SESSION_ID_PATTERN } from "../constants.js";

export { MAX_ARTIFACTS };
export const MAX_TITLE_CHARS = 120;
export const ARTIFACT_ID = /^a[1-9][0-9]{0,5}$/;
const MAX_PATH_CHARS = 4096;

export function createArtifactState({ ui = null } = {}) {
  return { ui, items: [], nextId: 1 };
}

// A title also names a presentation inside its file, so a character XML
// cannot hold (U+FFFE, U+FFFF, an unpaired surrogate, as when the length
// limit splits a pair) becomes a space, as a control character does.
const tidyTitle = (text) => withoutUnsupportedCharacters(text).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();

export function cleanTitle(value, fallback = "Untitled") {
  const title = typeof value === "string" ? tidyTitle(value) : "";
  return tidyTitle((title || fallback).slice(0, MAX_TITLE_CHARS));
}

// What the user interface is told about an artifact: no path, only its name.
function artifactView(record) {
  return { id: record.id, kind: record.kind, title: record.title, name: basename(record.path), bytes: record.bytes,
    version: record.version, updatedAt: record.updatedAt, ...(record.shown && { shown: true }),
    ...(record.comparison && { comparison: true }) };
}

export function findArtifact(state, id) {
  if (typeof id !== "string" || !ARTIFACT_ID.test(id)) return null;
  return state?.items.find((item) => item.id === id) ?? null;
}

export function listArtifacts(state) {
  return (state?.items ?? []).map(artifactView);
}

const samePath = (a, b) => { try { return canonicalPath(a) === canonicalPath(b); } catch { return a === b; } };

// A restored list may end with the largest valid ID. Keep IDs acceptable
// to the panel and skip any still in use when the counter wraps.
function nextArtifactId(state) {
  let id;
  do {
    if (!ARTIFACT_ID.test(`a${state.nextId}`)) state.nextId = 1;
    id = `a${state.nextId++}`;
  } while (findArtifact(state, id));
  return id;
}

// Adds an artifact, or records a new version of the one already at this
// path. Showing a file again whose bytes are the ones recorded (revision, the
// SHA-256 of its content) is not a new version, so nothing tied to this one
// changes (#1555). The oldest record is dropped past MAX_ARTIFACTS (its file stays).
export function registerArtifact(state, { kind, title, path, bytes = 0, shown = false, comparison, revision = null }, now = Date.now()) {
  const existing = state.items.find((item) => samePath(item.path, path));
  if (existing) {
    // Showing a prior output again does not change where it came from.
    if (!shown) delete existing.shown;
    // Showing an existing page leaves both research dates alone. Writing
    // an ordinary page over a report removes its refresh action.
    if (comparison !== undefined || existing.path !== path || kind !== "html") delete existing.comparison;
    if (comparison) existing.comparison = comparison;
    const unchanged = shown && revision !== null && existing.revision === revision && existing.path === path && existing.kind === kind;
    if (title) existing.title = cleanTitle(title, existing.title);
    if (unchanged) return existing;
    Object.assign(existing, { kind, path, bytes, version: existing.version + 1, updatedAt: now });
    if (revision) existing.revision = revision;
    else delete existing.revision;
    return existing;
  }
  const record = { id: nextArtifactId(state), kind, title: title ? cleanTitle(title, basename(path)) : basename(path).slice(0, MAX_TITLE_CHARS), path, bytes, version: 1, createdAt: now, updatedAt: now };
  if (shown) record.shown = true;
  if (comparison) record.comparison = comparison;
  if (revision) record.revision = revision;
  state.items.push(record);
  while (state.items.length > MAX_ARTIFACTS) state.items.shift();
  return record;
}

// A card asks the desktop to open the file. Only the viewer can say it
// loaded. The card is still useful for a file too large to preview.
export async function announceArtifact(state, record, { show = true, card = true, previewOnly = false } = {}) {
  if (typeof state.ui?.artifact !== "function") return "unavailable";
  const tooLarge = record.bytes > MAX_VIEW_BYTES;
  try {
    // Only the host uses the path to match a write with its preview.
    const sent = await state.ui.artifact(artifactView(record), { show: show && !tooLarge, card, ...(previewOnly && { previewOnly }) }, record.path);
    if (sent === false) return "failed";
    return tooLarge ? "too_large" : "requested";
  } catch { return "failed"; }
}

// A file another tool of this chat wrote (write_document's workbook): when
// it is a kind the panel shows, it becomes an artifact of the chat and is
// shown. featureStates: the chat's feature states. Returns its record, or
// null when the file is not a kind Gizmo shows.
export function offerArtifact(featureStates, { path, bytes = 0, revision } = {}) {
  const state = featureStates?.artifacts;
  const kind = artifactKindOf(path);
  if (!state || !kind || typeof path !== "string" || !isAbsolute(path)) return null;
  const record = registerArtifact(state, { kind, title: null, path, bytes, revision });
  // Keep transient display state out of the saved record.
  return { ...record, preview: announceArtifact(state, record) };
}

// --- Saved with the session ---------------------------------------------------

const isRevision = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const number = (value, fallback) => (Number.isFinite(value) && value >= 0 ? value : fallback);

function savedRecord(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !ARTIFACT_ID.test(entry.id) || !isArtifactType(entry.kind)) return null;
  if (typeof entry.path !== "string" || !entry.path || entry.path.length > MAX_PATH_CHARS || !isAbsolute(entry.path)) return null;
  // The file's extension must be the kind's: a record never names another sort of file.
  if (artifactKindOf(entry.path) !== entry.kind) return null;
  const notes = savedReviewNotes(entry.notes);
  const { owner, conversationId, revision } = entry.comparison ?? {};
  const comparison = entry.kind === "html" && (owner === null || isBotId(owner)) &&
    typeof conversationId === "string" && SESSION_ID_PATTERN.test(conversationId) &&
    isRevision(revision);
  return { id: entry.id, kind: entry.kind, title: cleanTitle(entry.title, basename(entry.path)), path: entry.path, bytes: number(entry.bytes, 0),
    ...(comparison && { comparison: { owner, conversationId, revision } }),
    version: Number.isSafeInteger(entry.version) && entry.version > 0 ? entry.version : 1,
    createdAt: number(entry.createdAt, 0), updatedAt: number(entry.updatedAt, 0), ...(entry.shown === true && { shown: true }),
    ...(isRevision(entry.revision) && { revision: entry.revision }), ...(notes.length && { notes }) };
}

// A saved list from an untrusted session file. A malformed entry is dropped;
// the conversation still loads.
export function validateSavedArtifacts(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const items = [];
  for (const entry of value.slice(-MAX_ARTIFACTS)) {
    const record = savedRecord(entry);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    items.push(record);
  }
  return items;
}

export function saveArtifacts(state) {
  return state?.items.length ? state.items.map((item) => ({ ...item })) : null;
}

// value: a validated list (a resumed conversation), null (a conversation
// saved without artifacts) or undefined (a new task: the list is kept).
export function restoreArtifacts(state, value) {
  if (!state || value === undefined) return;
  state.items = Array.isArray(value) ? value.map((item) => ({ ...item })) : [];
  state.nextId = state.items.reduce((next, item) => Math.max(next, Number(item.id.slice(1)) + 1), 1);
}

export function resetArtifacts(state) {
  if (!state) return;
  state.items = [];
  state.nextId = 1;
}
