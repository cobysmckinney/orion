// Keyword recall over saved conversations: a small inverted index in
// ~/.edith/index/sessions.json (term counts per session file), refreshed
// incrementally by file size and modification time, and ranked with BM25.
// Snippets are read from the session file at query time and redacted.
import { isDeepStrictEqual } from "node:util";
import { loadSession, recallCandidates, sessionKeyHolds } from "../sessions.js";
import { unresolvedReceipts } from "../task-evidence.js";
import { postedLabel } from "../agent/host-posts.js";
import { HOST_RESULT_PREFIX, isInternalUserMessage, startsWithMarker } from "../context.js";
import { readIndex, writeIndex } from "./session-index-store.js";
import { modelRecallFilter } from "./recall.js";
import { redactText } from "./redact.js";
import { tokenize, termMatches } from "../search-terms.js";

const MAX_TERMS_PER_DOC = 4_000;
const MAX_TOOL_TEXT = 1_500;
const MAX_DOCS = 2_000;
// Sessions (re)indexed per refresh, newest first, so a first search over a
// large history does not read every session at once; the rest follow on
// later searches.
export const MAX_REINDEX_PER_REFRESH = 200;
// A history of long conversations can take longer than the search may
// (src/features/learning.js). Stop in time to save and search what is read.
const MAX_REINDEX_MS = 10_000;
export { tokenize };

const textOf = (content) => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => String(part.text ?? "")).join("\n") : "";

// Redacted before it is cut: a cut that falls inside a token leaves a piece
// too short for the redaction rules to recognise.
const toolText = (text) => redactText(text).slice(0, MAX_TOOL_TEXT);

// The text of each searchable message as it was saved, not yet redacted:
// what the user and Gizmo wrote, plus tool results. Images and internal
// notes are skipped.
function rawMessageTexts(messages = []) {
  const out = [];
  for (const [index, message] of messages.entries()) {
    const text = textOf(message?.content);
    if (!text.trim()) continue;
    if (message.role === "user") {
      if (startsWithMarker(text.trimStart(), HOST_RESULT_PREFIX)) out.push({ role: "tool", text });
      else if (!isInternalUserMessage(text)) out.push({ role: "user", text });
    } else if (message.role === "assistant") {
      // Look back in the saved messages, where hidden notes are still present.
      // Keep the bounded label out of the searchable text.
      const origin = !message.tool_calls?.length && postedLabel(messages[index - 1]);
      out.push({ role: "assistant", text, ...(origin && { origin }) });
    } else if (message.role === "tool") out.push({ role: "tool", text });
  }
  return out;
}

// Tool results are bounded as well as redacted.
const redactedText = ({ role, text }) => role === "tool" ? toolText(text) : redactText(text);

// The searchable text of each message, redacted (tool results bounded).
export function messageTexts(messages = []) {
  return rawMessageTexts(messages).map((entry) => ({ ...entry, text: redactedText(entry) }));
}

// Actions of the session's saved task that never reached a verified state
// (and were not excluded): work that may still be unfinished.
export function unresolvedActions(taskEvidence) {
  if (!taskEvidence || !Array.isArray(taskEvidence.actions)) return 0;
  const subrecords = Array.isArray(taskEvidence.subrecords) ? taskEvidence.subrecords : [];
  return unresolvedReceipts(taskEvidence).length + subrecords.reduce((sum, record) => sum + unresolvedActions(record), 0);
}

const readForRecall = id => loadSession(id, { redactTitle: redactText });

function indexDocument(id, key) {
  const session = readForRecall(id);
  const counts = new Map();
  let length = 0;
  for (const { text } of messageTexts(session.messages)) {
    for (const term of tokenize(text)) { counts.set(term, (counts.get(term) ?? 0) + 1); length++; }
  }
  for (const term of tokenize(session.title)) { counts.set(term, (counts.get(term) ?? 0) + 2); length += 2; }
  const tf = Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, MAX_TERMS_PER_DOC));
  return { key, title: session.title, savedAt: session.savedAt,
    conversationId: session.conversationId || id, botChat: session.botChat, scheduled: session.scheduled,
    scheduledBot: session.scheduledBot, automaticRun: session.automaticRun, recovery: session.recovery === true,
    unresolved: unresolvedActions(session.taskEvidence), length, tf };
}

// The listing is in save order. Give each visible conversation a place
// before any second checkpoint, regardless of the file's name or prefix.
// Spare places can keep other bots' unchanged entries warm between searches.
function selectSessions(sessions, docs, allowed, maxDocs) {
  const newest = [], earlier = [], spare = [];
  const seen = new Set();
  for (const session of sessions) {
    if (!allowed(session)) {
      if (docs[session.id]?.key === session.key) spare.push(session.id);
      continue;
    }
    const conversation = session.conversationId || session.id;
    (seen.has(conversation) ? earlier : newest).push(session);
    seen.add(conversation);
  }
  const selected = [...newest, ...earlier].slice(0, maxDocs);
  const retained = new Set(spare.slice(0, maxDocs - selected.length));
  return { selected, retained, omitted: newest.length + earlier.length - selected.length };
}

// Keep working records in this worker only. Every tool call can change
// their checkpoint. Rewriting the entire saved index each time was more
// expensive than re-indexing the one changed chat. When the index can't be
// saved, every record stays here, so later searches still make progress.
let working = new Map();

// Pending counts only changed records this bot can read. A cold listing
// may have records of unknown ownership: never report their count.
export function refreshSessionIndex({ maxReindex = MAX_REINDEX_PER_REFRESH, maxDocs = MAX_DOCS, maxMs = MAX_REINDEX_MS, allowed = () => true, check } = {}) {
  const startedAt = performance.now();
  const stored = readIndex();
  const index = { ...stored, docs: { ...stored.docs } };
  const { sessions, incomplete } = recallCandidates(maxReindex, check);
  const transient = new Set();
  for (const { id, changing, key } of sessions) {
    if (changing) transient.add(id);
    if (working.get(id)?.key === key) index.docs[id] = working.get(id);
  }
  const { selected, retained, omitted } = selectSessions(sessions, index.docs, allowed, maxDocs);
  // A read can fail briefly while the file stays unchanged. Retry after
  // new and changed sessions so a busy file cannot monopolize the budget.
  const fresh = [], retry = [];
  for (const session of selected) {
    retained.add(session.id);
    const doc = index.docs[session.id];
    if (doc?.key !== session.key) fresh.push(session);
    else if (doc.invalid) retry.push(session);
  }
  let changed = 0, reindexed = 0, pending = 0;
  for (const { id, key } of [...fresh, ...retry]) {
    check?.();
    const doc = index.docs[id];
    // At least one per search, so a slow history still gets indexed.
    if (reindexed >= maxReindex || (reindexed && performance.now() - startedAt >= maxMs)) {
      if (doc?.key === key) continue;
      // Do not rank a pending entry under its old title or bot.
      if (doc) { delete index.docs[id]; changed++; }
      pending++;
      continue;
    }
    reindexed++;
    try { index.docs[id] = indexDocument(id, key); }
    catch {
      if (doc?.key === key) continue;
      index.docs[id] = { key, invalid: true, length: 0, tf: {} };
    }
    changed++;
  }
  for (const id of Object.keys(index.docs)) if (!retained.has(id)) { delete index.docs[id]; changed++; }
  check?.();
  const stable = { ...index.docs };
  for (const id of transient) delete stable[id];
  let saved = true, saveError;
  if (Object.keys(stable).length !== Object.keys(stored.docs).length ||
      Object.keys(stable).some(id => stable[id] !== stored.docs[id])) {
    // The index only saves reading the sessions again. Another process or a
    // virus scanner holding its file must not fail the search.
    try { saved = writeIndex({ ...index, docs: stable }, sessionKeyHolds); }
    catch (error) { saved = false; saveError = error; }
  }
  working = new Map(Object.entries(index.docs).filter(([id]) => !saved || transient.has(id)));
  return { index, changed, pending, omitted, incomplete, saveError };
}

// BM25 over the indexed sessions.
export function rankSessions(index, query, options) {
  return rankEntries(Object.entries(index.docs).filter(([, doc]) => !doc.invalid), [...new Set(tokenize(query))], options);
}

function rankEntries(docs, terms, { k1 = 1.2, b = 0.75 } = {}) {
  if (!terms.length || !docs.length) return [];
  const average = docs.reduce((sum, [, doc]) => sum + doc.length, 0) / docs.length || 1;
  // Own entries only: "constructor" is a word in a query, not Object's.
  const count = (doc, term) => (Object.hasOwn(doc.tf, term) ? doc.tf[term] : 0);
  const idf = new Map(terms.map((term) => {
    let frequency = 0;
    for (const [, doc] of docs) if (count(doc, term)) frequency++;
    return [term, Math.log(1 + (docs.length - frequency + 0.5) / (frequency + 0.5))];
  }));
  const scored = [];
  for (const [id, doc] of docs) {
    let score = 0;
    for (const term of terms) {
      const tf = count(doc, term);
      if (!tf) continue;
      score += idf.get(term) * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.length / average));
    }
    if (score > 0) scored.push({ id, doc, score });
  }
  return scored.sort((x, y) => y.score - x.score || String(y.doc.savedAt).localeCompare(String(x.doc.savedAt)));
}

// Look up whole indexed words, including plurals and compatibility forms.
// Take the offset before normalization, which can change a word's length.
function snippetOffset(text, matches) {
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) {
    if (tokenize(match[0]).some(matches)) return match.index;
  }
  return -1;
}

function currentMatch({ id, doc }, allowed) {
  try {
    const session = loadSession(id);
    return allowed({ ...session, id }) && session.conversationId === doc.conversationId && sessionKeyHolds(id, doc.key) ? session : null;
  } catch { return null; }
}

// BM25 can favor a short early save. Keep its score for the conversation,
// but read the latest match that carries the same messages in order. Try
// newest first and bound the extra file reads even for a chat with many forks.
const MAX_CONTINUATION_READS = 4;
function continuedMatch(hit, session, matches, allowed, check) {
  const newer = matches.filter(({ doc }) => doc.savedAt > hit.doc.savedAt)
    .sort((a, b) => String(b.doc.savedAt).localeCompare(String(a.doc.savedAt)));
  for (const candidate of newer.slice(0, MAX_CONTINUATION_READS)) {
    check?.();
    const next = currentMatch(candidate, allowed);
    if (next && next.messages.length >= session.messages.length &&
        session.messages.every((message, index) => isDeepStrictEqual(message, next.messages[index]))) {
      return { ...candidate, session: next };
    }
  }
  return { ...hit, session };
}

// Only a message that holds a term is redacted, and its snippet is cut from
// the redacted text (#526): a long session is not redacted whole for one line.
function snippets(messages, terms) {
  const texts = rawMessageTexts(messages);
  const found = [];
  const wanted = new Set(terms);
  const mentions = (text) => { const lower = text.normalize("NFKC").toLowerCase(); return terms.some((term) => lower.includes(term)); };
  // What the user and Gizmo said first; tool output only if nothing else matches.
  for (const roles of [["user", "assistant"], ["tool"]]) {
    for (const entry of texts) {
      if (found.length === 3) return found;
      if (!roles.includes(entry.role) || !mentions(entry.text)) continue;
      const text = redactedText(entry);
      const at = snippetOffset(text, term => wanted.has(term));
      if (at < 0) continue;
      const start = Math.max(0, at - 100);
      found.push({ ...entry, text: `${start ? "…" : ""}${text.slice(start, at + 200).replace(/\s+/g, " ").trim()}${at + 200 < text.length ? "…" : ""}` });
    }
  }
  return found;
}

// session_search: the best match per conversation (saved sessions and
// recovery checkpoints of one conversation share a conversation id).
export function searchSessions(query, limit = 5, check, onIndex) {
  if (typeof query !== "string" || !query.trim() || query.length > 500) throw new Error("query must be 1-500 characters.");
  const count = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 10) : 5;
  const allowed = modelRecallFilter();
  const indexingAt = Date.now();
  const { index, changed, pending, omitted, incomplete, saveError } = refreshSessionIndex({ allowed, check });
  onIndex?.(Date.now() - indexingAt, changed, saveError);
  // Filter before scoring, deduplication and limits, so other bots' matches
  // cannot affect this bot's rankings or crowd its results out.
  const docs = Object.entries(index.docs).filter(([id, doc]) => !doc.invalid && allowed({ ...doc, id }));
  const terms = [...new Set(tokenize(query))];
  const ranked = rankEntries(docs, terms);
  const matches = Map.groupBy(ranked, hit => hit.doc.conversationId);
  const seen = new Set();
  const results = [];
  const visible = modelRecallFilter();
  for (const hit of ranked) {
    check?.();
    if (seen.has(hit.doc.conversationId)) continue;
    const original = currentMatch(hit, visible);
    if (!original) continue;
    const { id, doc, session } = continuedMatch(hit, original, matches.get(hit.doc.conversationId), visible, check);
    const excerpts = snippets(session.messages, terms);
    if (!sessionKeyHolds(id, doc.key)) continue;
    seen.add(doc.conversationId);
    results.push({ session_id: id, title: doc.title, date: doc.savedAt, score: Number(hit.score.toFixed(3)),
      ...(doc.scheduled ? { scheduled: true } : {}), ...(doc.unresolved ? { unresolved: doc.unresolved } : {}), snippets: excerpts });
    if (results.length >= count) break;
  }
  return { query, results, indexed: docs.length,
    ...(results.some((result) => result.unresolved) ? { note: "unresolved: task actions in that session never verified; the task may be unfinished (session_read to check)." } : {}),
    ...(pending ? { pending } : {}),
    ...(pending || incomplete ? { pending_note: "More saved sessions are being checked. Search again to include newly indexed sessions." } : {}),
    ...(omitted ? { omitted, omitted_note: "The search limit excludes some older records. The newest save of each conversation has priority." } : {}) };
}

// session_read: an excerpt of one saved session's messages, redacted and
// bounded. next_offset pages between messages. Each shortened message can
// also be read in pieces using its index and next_char_offset.
const READ_MAX_CHARS = 12_000;
const READ_MAX_MESSAGES = 30;
const READ_MESSAGE_CHARS = 2_000;
const READ_TOOL_CHARS = 300;
const READ_CONTEXT_BEFORE = 2;

function firstMatch(texts, query) {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return null;
  const matches = word => terms.some(term => termMatches(term, word));
  for (const [index, entry] of texts.entries()) {
    const text = redactedText(entry);
    const at = snippetOffset(text, matches);
    if (at >= 0) return { index, at, text };
  }
  return null;
}

// Positions refer to the redacted text, before collapsing whitespace. Keep
// a surrogate pair together when a page boundary falls in the middle.
function boundary(text, at) {
  return /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at]) ? at - 1 : at;
}

function messageExcerpt(entry, index, match, charOffset) {
  const { role, origin } = entry;
  const text = match?.text ?? redactedText(entry);
  const limit = role === "tool" ? READ_TOOL_CHARS : READ_MESSAGE_CHARS;
  if (charOffset !== undefined && charOffset >= text.length) throw new Error("char_offset is past the end of the message.");
  const from = match ? Math.max(0, Math.min(match.at - limit / 2, text.length - limit)) : charOffset ?? 0;
  const start = boundary(text, from);
  const end = boundary(text, Math.min(text.length, start + limit));
  const value = text.slice(start, end).replace(/\s+/g, " ").trim();
  const more = end < text.length;
  return { index, role, ...(origin && { origin }), text: `${start ? "…" : ""}${value}${more ? `… [${text.length} characters]` : ""}`,
    ...(start || more ? { char_offset: start } : {}), ...(more ? { next_char_offset: end } : {}) };
}

export function readSessionExcerpt(sessionId, { query, offset, char_offset: charOffset } = {}) {
  if (typeof sessionId !== "string" || !sessionId) throw new Error("session_id is required (from session_search).");
  if (query !== undefined && (typeof query !== "string" || query.length > 500)) throw new Error("query must be at most 500 characters.");
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) throw new Error("offset must be a message index (0 or more).");
  if (charOffset !== undefined && (!Number.isSafeInteger(charOffset) || charOffset < 0 || offset === undefined)) {
    throw new Error("char_offset must be a nonnegative integer paired with a message offset.");
  }
  let session;
  try {
    session = readForRecall(sessionId);
    if (!modelRecallFilter()({ ...session, id: sessionId })) throw new Error("Unavailable session.");
  } catch { throw new Error(`No readable saved session ${JSON.stringify(sessionId.slice(0, 160))}.`); }
  const texts = rawMessageTexts(session.messages);
  if (charOffset !== undefined && offset >= texts.length) throw new Error("char_offset needs an existing message.");
  let start = offset ?? 0;
  let note, match;
  if (offset === undefined && query?.trim()) {
    match = firstMatch(texts, query);
    if (match) start = Math.max(0, match.index - READ_CONTEXT_BEFORE);
    else note = "No message matches the query; showing the beginning.";
  }
  const messages = [];
  const maxMessages = charOffset === undefined ? READ_MAX_MESSAGES : 1;
  let used = 0;
  let index = start;
  for (; index < texts.length && messages.length < maxMessages; index++) {
    const message = messageExcerpt(texts[index], index, index === match?.index ? match : null, charOffset);
    const size = message.text.length + (message.origin?.length ?? 0);
    if (messages.length && used + size > READ_MAX_CHARS) break;
    used += size;
    messages.push(message);
  }
  return { session_id: sessionId, title: session.title ?? "", date: session.savedAt ?? "", total_messages: texts.length, offset: start,
    messages, ...(messages.some(message => message.char_offset !== undefined) ? { partial: true } : {}),
    ...(index < texts.length ? { next_offset: index } : {}), ...(note ? { note } : {}) };
}
