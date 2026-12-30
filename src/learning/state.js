// Learning settings (from ~/.edith/config) and the small learning state in
// ~/.edith/learning: the daily reflection count and the review queue used in
// "suggest" mode.
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readSavedConfig } from "../config.js";
import { LEARNING_MODES, readSetting } from "../settings-registry.js";
import { botKnowledge, withBotKnowledge } from "../bot-knowledge.js";
import { libraryStore } from "./library-store.js";
import { jsonObjectParser } from "../core/store.js";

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
function countReflections(state, limit, slots) {
  const day = today();
  const count = state.day === day ? Number(state.reflections) || 0 : 0;
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(count) || count < 0 || count + slots > limit) return undefined;
  return { ...state, day, reflections: count + slots };
}

// Avoid preparing or queuing a review when the allowance is already spent.
// Another chat can take the last slot, so dispatch still checks under lock.
export function reflectionSlotAvailable(limit) {
  return limit > 0 && withBotKnowledge(null, () => !!countReflections(readState(), limit, 1));
}

export function takeReflectionSlot(limit) {
  return withBotKnowledge(null, () => !!stateStore().update(state => countReflections(state, limit, 1)));
}

// Both speakers must fit before the first starts. Never hold a file
// lock while waiting on a provider, or wait on the desktop thread.
export async function reserveTeamDialogue(limit) {
  return withBotKnowledge(null, async () => !!await stateStore().updateAsync(state => countReflections(state, limit, 2)));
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
    if (botKnowledge().id === null) state = countReflections(state, limit, 1);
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
  let queue;
  try {
    queueStore().update((stored) => {
      queue = change(stored.filter((item) => item && typeof item.id === "string"));
      return queue;
    });
  } catch (error) {
    if (error.code !== "ESTORE") throw error;
    throw new Error("The learning suggestions file could not be read or set aside; it was left unchanged.", { cause: error });
  }
  return queue;
}

function sameReview(item, entry) {
  if (item.kind !== entry.kind) return false;
  if (entry.kind === "memory") return item.expectedMemoryRevision === entry.expectedMemoryRevision &&
    isDeepStrictEqual(item.memory, entry.memory);
  if (entry.kind === "archive") return item.name === entry.name && item.expected?.revision === entry.expected?.revision &&
    item.lastUsed === entry.lastUsed && item.lastActivity === entry.lastActivity;
  return entry.kind === "merge" && item.into === entry.into && isDeepStrictEqual(item.from, entry.from) &&
    isDeepStrictEqual(item.expected, entry.expected) && isDeepStrictEqual(item.skill, entry.skill);
}

export function queueSuggestion(suggestion, { ifRoom = false } = {}) {
  const entry = { id: `s-${randomUUID().slice(0, 12)}`, createdAt: new Date().toISOString(), ...suggestion };
  const saved = changeSuggestions((queue) => {
    // A library-wide review can find more unused skills than fit. Do not
    // displace pending decisions or queue the same change on every pass.
    if ((ifRoom && queue.length >= MAX_SUGGESTIONS) || queue.some(item => sameReview(item, entry))) return undefined;
    return [...queue, entry].slice(-MAX_SUGGESTIONS);
  });
  return saved ? entry : null;
}

// A pending suggestion, left in the queue.
export function findSuggestion(id) {
  const found = listSuggestions().find((item) => item.id === id);
  if (!found) throw new Error("That suggestion is no longer pending.");
  return found;
}

// Removes a pending suggestion from the queue and returns it.
export function takeSuggestion(id) {
  let found = null;
  changeSuggestions((queue) => {
    found = queue.find((item) => item.id === id);
    if (!found) throw new Error("That suggestion is no longer pending.");
    return queue.filter((item) => item.id !== id);
  });
  return found;
}
