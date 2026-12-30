// Learning settings (from ~/.edith/config) and the small learning state in
// ~/.edith/learning: the daily reflection count and the review queue used in
// "suggest" mode.
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readSavedConfig } from "../config.js";
import { LEARNING_MODES, readSetting } from "../settings-registry.js";
import { botKnowledge, withBotKnowledge } from "../bot-knowledge.js";
import { oneLine } from "../plain-text.js";
import { libraryStore } from "./library-store.js";
import { jsonObjectParser } from "../core/store.js";
import { machinePolicy, toolDisabled } from "../machine-policy.js";

export { LEARNING_MODES };
export const MAX_SUGGESTIONS = 50;

// LEARNING=auto|suggest|off, LEARNING_DAILY_LIMIT (reviews per day),
// LEARNING_SCHEDULED (also reflect on scheduled runs), LEARNING_MIN_TOOL_CALLS,
// LEARNING_NUDGE_EVERY (turns between memory nudges, 0 = never),
// LEARNING_CURATE_WEEKLY (run the curator weekly in the background).
// Defaults and ranges are in src/settings-registry.js.
export function readLearningConfig(config = readSavedConfig()) {
  return {
    mode: readSetting("LEARNING", config),
    dailyLimit: readSetting("LEARNING_DAILY_LIMIT", config),
    scheduled: readSetting("LEARNING_SCHEDULED", config),
    minToolCalls: readSetting("LEARNING_MIN_TOOL_CALLS", config),
    nudgeEvery: readSetting("LEARNING_NUDGE_EVERY", config),
    curateWeekly: readSetting("LEARNING_CURATE_WEEKLY", config),
  };
}

// A conversation alone is not a standing instruction. Keep an explicit
// choice of automatic learning, but otherwise a change that a chat review
// proposes to a notebook needs a decision.
export function readNotebookLearning(settings = readSavedConfig()) {
  const learning = readLearningConfig(settings);
  return learning.mode === "auto" && String(settings.LEARNING).trim().toLowerCase() !== "auto"
    ? { ...learning, mode: "suggest" } : learning;
}

// An inference can lose permission while the model or a file lock is
// outstanding. A later, more permissive setting only applies to new work.
// Explicit saves go through their own validation and approval instead.
export function learningMode(...modes) {
  if (modes.some(mode => mode !== "auto" && mode !== "suggest")) return "off";
  return modes.includes("suggest") ? "suggest" : "auto";
}

export function learningGuard({ initial = "auto", readConfig = readLearningConfig, scheduled = false,
  policy = machinePolicy(), eligible, tool } = {}) {
  let allowed = initial;
  return () => {
    if (allowed === "off") return allowed;
    const config = readConfig();
    if ((scheduled && !config.scheduled) || eligible?.() === false || (tool && toolDisabled(tool, policy))) allowed = "off";
    else allowed = learningMode(allowed, config.mode, tool && policy.requireApproval.includes(tool) ? "suggest" : "auto");
    return allowed;
  };
}

// Approving an existing item is deliberate even when learning has since
// been turned off. A restriction on this machine still applies.
export function checkSuggestionPolicy(item, policy = machinePolicy()) {
  const tool = item.kind === "memory" ? "memory_save" : item.kind === "notebook" ? "bot_notebook" :
    item.kind === "skill" && item.mode !== "update" ? "save_skill" : "update_skill";
  if (toolDisabled(tool, policy)) throw new Error("Your administrator has disabled this change. Nothing was saved.");
}

// Both files on the store layer (src/core/store.js), written as 6.4 reads
// them (compact JSON, same names). Desktop chats, terminal sessions and
// scheduled runs all change them, so every change is a read-change-write
// under the file's lock. A damaged file is set aside as
// <file>.unreadable-<time> and reported, never written over:
//   state.json        a record (today's count, the last curation): read as
//                     empty, so at worst a reflection or a curation runs again;
//   suggestions.json  the review queue, config-class: its last good copy
//                     (suggestions.json.bak) is put back.
const parseObject = jsonObjectParser("Not the learning state.");
function parseQueue(text) {
  const queue = JSON.parse(text);
  if (!Array.isArray(queue)) throw new Error("Not a suggestion queue.");
  return queue;
}
const compact = (value) => JSON.stringify(value);
function stateStore() {
  return libraryStore({ name: "learning-state", path: join(botKnowledge().learning, "state.json"),
    kind: "record", parse: parseObject, format: compact, empty: () => ({}) });
}
const queueStore = () => libraryStore({ name: "learning-suggestions", path: join(botKnowledge().learning, "suggestions.json"),
  parse: parseQueue, format: compact, empty: () => [] });

const today = () => new Date().toISOString().slice(0, 10);

// Curation and suggestions belong to the bot. The daily review
// limit belongs to the app, including its unattended work.
function countReflections(state, limit) {
  const day = today();
  const count = state.day === day ? Number(state.reflections) || 0 : 0;
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(count) || count < 0 || count + 1 > limit) return undefined;
  return { ...state, day, reflections: count + 1 };
}

// Avoid preparing or queuing a review when the allowance is already spent.
// Another chat can take the last slot, so dispatch still checks under lock.
export function reflectionSlotAvailable(limit) {
  return limit > 0 && withBotKnowledge(null, () => !!countReflections(readState(), limit, 1));
}

export function takeReflectionSlot(limit) {
  return withBotKnowledge(null, () => !!stateStore().update(state => countReflections(state, limit)));
}

// A state file that cannot be read now counts as no curation yet.
function readState() {
  try { return stateStore().read(); } catch { return {}; }
}

export function lastCurated() {
  const value = Date.parse(readState().lastCurate ?? "");
  return Number.isFinite(value) ? value : 0;
}

// Charge one review as the comparison starts, even if it later fails.
// For a specialist, check the owning library under its lock before taking
// the app-wide slot. For the main bot these are the same file.
export function reserveCuration(limit = readLearningConfig().dailyLimit) {
  return !!stateStore().update(state => {
    if (botKnowledge().id === null) state = countReflections(state, limit);
    else if (!takeReflectionSlot(limit)) return;
    if (state) return { ...state, lastCurateAttempt: new Date().toISOString() };
  });
}

// Only a completed pass advances this bot's comparison and weekly date.
export function markCurated(offset) {
  stateStore().update(state => ({ ...state, lastCurate: new Date().toISOString(),
    ...(offset === undefined ? {} : { curatorOffset: offset }) }));
}

// The next group to compare belongs to this bot, just like lastCurate.
export function curatorOffset() {
  const offset = readState().curatorOffset;
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

// The review queue. A missing file is an empty queue. One that cannot be
// read at all (held by another program) throws, so changing the queue never
// replaces the pending suggestions with an empty list.
export function listSuggestions() {
  let queue;
  try { queue = queueStore().read(); }
  catch (error) { throw new Error(`Could not read the learning suggestions (${error.code ?? "read failed"}); they were left unchanged.`, { cause: error }); }
  return queue.filter((item) => item && typeof item.id === "string");
}

function changeSuggestions(change) {
  try {
    queueStore().update(stored => change(stored.filter(item => item && typeof item.id === "string")));
  } catch (error) {
    if (error.code !== "ESTORE") throw error;
    throw new Error("The learning suggestions file could not be read or set aside; it was left unchanged.", { cause: error });
  }
}

// A reflection can invent a fresh slug for the same fact. Use the same
// comparison for pending and saved facts. A shared body alone isn't enough.
export function sameMemoryFact(a, b) {
  return a.project === b.project && a.application === b.application && (a.type ?? "fact") === (b.type ?? "fact") &&
    oneLine(a.description) === oneLine(b.description) && oneLine(a.content) === oneLine(b.content);
}

const rewritesInPlace = memory => memory.name === memory.replaces;

// Only the source membership matters. Keep the proposed order for display
// and approval, and compare the snapshots separately, keyed by skill name.
function orderedSources(from) {
  return Array.isArray(from) && from.every(name => typeof name === "string") ? from.toSorted() : from;
}

function sameReview(item, entry) {
  if (item.kind !== entry.kind) return false;
  if (entry.kind === "skill") return Boolean(item.markdown) === Boolean(entry.markdown) && item.mode === entry.mode &&
    item.expected?.revision === entry.expected?.revision && item.expectedSkillRevision === entry.expectedSkillRevision &&
    isDeepStrictEqual(item.skill, entry.skill);
  if (entry.kind === "notebook") return item.botId === entry.botId && item.notebook === entry.notebook &&
    item.expectedNotebookRevision === entry.expectedNotebookRevision;
  if (entry.kind === "memory") {
    const a = item.memory, b = entry.memory;
    if (item.expectedMemoryRevision !== entry.expectedMemoryRevision) return false;
    if (!a?.name || !b?.name) return isDeepStrictEqual(a, b);
    // A replacement names its target. Rewriting in place and retiring
    // the old name under a new one are different decisions.
    // So are two different last days for the same fact.
    return a.replaces === b.replaces && rewritesInPlace(a) === rewritesInPlace(b) && a.valid_through === b.valid_through && sameMemoryFact(a, b);
  }
  if (entry.kind === "archive") return item.name === entry.name && isDeepStrictEqual(item.expected, entry.expected) &&
    item.lastUsed === entry.lastUsed && item.lastActivity === entry.lastActivity;
  return entry.kind === "merge" && item.into === entry.into &&
    isDeepStrictEqual(orderedSources(item.from), orderedSources(entry.from)) &&
    isDeepStrictEqual(item.expected, entry.expected) && isDeepStrictEqual(item.skill, entry.skill);
}

// Decide under the queue lock so two chats cannot claim the last slot.
// Even at capacity, an already pending decision is not deferred work.
// when() rechecks there that the change still applies and is still allowed.
// A queued or duplicate decision comes with its id.
export function queueSuggestion(suggestion, { when } = {}) {
  let result;
  changeSuggestions((queue) => {
    if (when && !when()) { result = { status: "outdated" }; return; }
    const pending = queue.find(item => sameReview(item, suggestion));
    if (pending) { result = { status: "duplicate", id: pending.id }; return; }
    if (queue.length >= MAX_SUGGESTIONS) { result = { status: "deferred" }; return; }
    const entry = { id: `s-${randomUUID().slice(0, 12)}`, createdAt: new Date().toISOString(), ...suggestion };
    result = { status: "queued", id: entry.id };
    return [...queue, entry];
  });
  return result;
}

// A pending suggestion, left in the queue.
export function findSuggestion(id) {
  const found = listSuggestions().find((item) => item.id === id);
  if (!found) throw new Error("That suggestion is no longer pending.");
  return found;
}

// Older queues can already contain copies of a decision. Once applied,
// none of those copies need approval. Reject only the chosen row.
export function takeSuggestion(id, { applied = false } = {}) {
  let found = null;
  changeSuggestions((queue) => {
    found = queue.find((item) => item.id === id);
    if (!found) throw new Error("That suggestion is no longer pending.");
    return queue.filter(item => item.id !== id && !(applied && sameReview(item, found)));
  });
  return found;
}
