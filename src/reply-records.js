// Reply details stay out of ordinary provider requests and never grant
// access to a file, memory or tool. A saved comparison requires explicit
// review of the public addresses in the selected answer.
import { isSuccess, knownOutcome } from "./outcomes.js";
import { containsSecret as holdsSecret } from "./learning/redact.js";
import { ARTIFACT_ID } from "./artifacts/store.js";
import { isBotId } from "./bot-tasks.js";
import { SESSION_ID_PATTERN } from "./constants.js";

export const MAX_REPLIES = 80;
export const MAX_REPLY_ITEMS = 80;
const MAX_DETAILS = 192_000;
const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const validId = id => typeof id === "string" && ID.test(id);
export { validId as isReplyId };
const date = value => typeof value === "string" && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const kind = new Set(["web", "document", "app", "memory", "skill", "history", "attachment", "search"]);
const access = new Set(["attached", "searched", "opened", "read", "metadata", "verified", "recalled", "loaded", "unavailable", "partial"]);
const states = new Set(["submitted", "verified", "unchanged", "failed", "skipped", "denied", "blocked", "unknown", "completed", "partial"]);
const key = value => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(value);

export function documentFormat(tool, format) {
  const supported = tool === "write_document" ? ["docx", "xlsx"] : tool === "edit_document" ? ["docx", "docm", "xlsx", "xlsm"] : tool === "create_artifact" ? ["pptx", "pdf", "html"] : [];
  return supported.includes(format) ? format : undefined;
}

export function displayName(text, limit = 128) {
  if (typeof text !== "string" || !text.trim() || text.length > limit ||
      /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(text) || holdsSecret(text)) return "";
  return text.trim();
}

// Never retain credentials, a query, fragment or a bearer link. For private
// apps and links with opaque path identifiers show only the site.
export function sourceUrl(value) {
  if (typeof value !== "string" || value.length > 8192 || !/^https?:\/\//i.test(value)) return "";
  try {
    const url = new URL(value);
    if (url.username || url.password || !url.hostname) return "";
    const path = decodeURIComponent(url.pathname);
    if (path.length > 360 || /[\x00-\x1f@%\\]|[^\s/]{48,}|(?:^|\/)(?=[a-z0-9_-]{18,}(?:\/|$))(?=[^/]*\d)[a-z0-9_-]+(?:\/|$)|(?:token|reset|sign[-_]?in|authorize|auth|invite|secret|session|password|magic[-_]?link|bearer|checkout|share|unsubscribe)(?:[=/._-]|$)/i.test(path) ||
        holdsSecret(path) || /^(?:mail|docs|drive|calendar)\.google\.com$|^outlook\./i.test(url.hostname)) return url.origin + "/";
    return url.origin + url.pathname;
  } catch { return ""; }
}

function validSource(item) {
  if (!item || !kind.has(item.kind) || !access.has(item.access) || !date(item.at)) return null;
  const label = displayName(item.label);
  if (!label || (["memory", "skill", "document", "attachment"].includes(item.kind) && /[\\/]/.test(label))) return null;
  const url = item.kind === "web" && sourceUrl(item.url);
  const file = item.kind === "document" && item.access !== "unavailable" &&
    typeof item.artifactId === "string" && ARTIFACT_ID.test(item.artifactId) &&
    Number.isSafeInteger(item.version) && item.version > 0 && Number.isSafeInteger(item.updatedAt) &&
    item.updatedAt > 0 && item.updatedAt <= Date.parse(item.at);
  return { kind: item.kind, label, access: item.access, at: item.at,
    ...(file && { artifactId: item.artifactId, version: item.version, updatedAt: item.updatedAt }),
    ...(item.kind === "memory" && typeof item.stamp === "string" && /^[a-f0-9]{64}$/.test(item.stamp) && { stamp: item.stamp }),
    ...(url && { url }), ...(item.helper === true && { helper: true }),
    ...(item.incomplete === true && { incomplete: true }) };
}

function validAction(item) {
  if (!item || !key(item.tool) || !states.has(item.state) || !date(item.at)) return null;
  const label = displayName(item.label);
  if (!label) return null;
  return { tool: item.tool, label, state: item.state, at: item.at,
    ...(documentFormat(item.tool, item.format) && { format: item.format }),
    ...(key(item.id) && { id: item.id }), ...(item.helper === true && { helper: true }),
    ...(item.undo === "move" || item.undo === "edit" ? { undo: item.undo } : {}),
    ...(item.corrective === true && { corrective: true }),
    ...(date(item.undoneAt) && { undoneAt: item.undoneAt }),
    ...(typeof item.revision === "string" && /^[0-9a-f]{64}$/.test(item.revision) && { revision: item.revision }),
    ...(date(item.verifiedAt) && { verifiedAt: item.verifiedAt }),
    ...(typeof item.name === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(item.name) &&
      ["skill", "memory"].includes(item.library) && Number.isSafeInteger(item.version) && item.version > 0
      ? { name: item.name, library: item.library, version: item.version } : {}) };
}

const items = (value, check) => Array.isArray(value) ? value.slice(-MAX_REPLY_ITEMS).map(check).filter(Boolean) : [];
const dates = value => Array.isArray(value) ? value.slice(-8).filter(date) : [];

// A tool checkpoint can include many prior turns. Only an immutable
// receipt validated in this process can skip repeat parsing and sizing.
// JSON restored from disk always takes the full validation path.
const checked = new WeakMap();
function seal(entry) {
  for (const list of [entry.sources, entry.actions]) {
    for (const item of list) Object.freeze(item);
    Object.freeze(list);
  }
  Object.freeze(entry.updates);
  Object.freeze(entry);
  checked.set(entry, JSON.stringify(entry).length);
  return entry;
}

// A damaged optional receipt must not make the original conversation
// unreadable. Reject unknown fields and unbounded records on both paths.
export function savedReplies(value) {
  if (!Array.isArray(value)) return [];
  const result = [], ids = new Set();
  let remaining = MAX_DETAILS;
  for (const raw of value.slice(-MAX_REPLIES).reverse()) {
    if (!validId(raw?.id) || !validId(raw.taskId) || ids.has(raw.id) || !date(raw.sentAt)) continue;
    const entry = checked.has(raw) ? raw : seal({ id: raw.id, taskId: raw.taskId, sentAt: raw.sentAt, updates: dates(raw.updates),
      outcome: knownOutcome(raw.outcome), sources: items(raw.sources, validSource), actions: items(raw.actions, validAction),
      ...(raw.more === true && { more: true }),
      ...(raw.reusable === true && { reusable: true }),
      ...((raw.comparisonOwner === null || isBotId(raw.comparisonOwner)) &&
        typeof raw.comparisonConversationId === "string" && SESSION_ID_PATTERN.test(raw.comparisonConversationId) &&
        { comparisonOwner: raw.comparisonOwner, comparisonConversationId: raw.comparisonConversationId }),
      ...(raw.groupWork === true && { groupWork: true }),
      ...(validId(raw.planId) && { planId: raw.planId }),
      ...(typeof raw.checkedHandoff === "string" && /^[a-f0-9]{64}$/.test(raw.checkedHandoff) && { checkedHandoff: raw.checkedHandoff }),
      ...(date(raw.correctedAt) && { correctedAt: raw.correctedAt }),
      ...(validId(raw.corrects) && { corrects: raw.corrects }),
      ...(raw.correction === "offered" || raw.correction === "saved" || raw.correction === "dismissed" ? { correction: raw.correction } : {}),
      ...(raw.feedback === true && { feedback: true }) });
    remaining -= checked.get(entry);
    if (remaining < 0) break;
    ids.add(raw.id);
    result.push(entry);
  }
  return result.reverse();
}

export function replySummary(reply) {
  return { id: reply.id, sources: reply.sources.length, unavailable: reply.sources.filter(item => item.access === "unavailable").length, actions: reply.actions.length, outcome: reply.outcome,
    ...(isSuccess(reply.outcome) && !reply.feedback && reply.comparisonOwner !== undefined && { comparison: true }),
    ...(isSuccess(reply.outcome) && !reply.feedback && (reply.reusable ||
      reply.sources.some(source => !source.incomplete && !["memory", "history"].includes(source.kind) &&
        ["read", "searched", "verified", "loaded"].includes(source.access)) ||
      reply.actions.some(action => !action.library && !action.undoneAt && ["verified", "completed"].includes(action.state)) ||
      reply.corrects && ["offered", "saved"].includes(reply.correction)) && { workflow: true }),
    ...(reply.correction === "offered" && { correction: true }),
    ...(reply.correction === "saved" && reply.actions.some(item => item.corrective && !item.undoneAt) && { remembered: true }), ...(reply.more && { more: true }) };
}
