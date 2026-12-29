// Limit background requests and interruptions across restarts. The local
// record contains only hashes, times and counts. Once posted, a follow-up
// is saved in its own conversation like any other message.
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { defineStore, jsonObjectParser } from "../core/store.js";
import { isRecord } from "../is-record.js";
import { DAY, MINUTE, REVIEW_HORIZON } from "../agent/outreach.js";
import { fingerprint } from "./outreach-sources.js";

const MAX_REQUESTS = 16;
const MAX_MESSAGES = 4;
const INTERRUPTED_RETRY = 5 * MINUTE;
const parse = jsonObjectParser("Invalid follow-up history.");
const stamp = value => typeof value === "string" && /^[\w-]{43}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0;
const optional = (validate, value) => value === undefined || validate(value);

function parseHistory(text) {
  const record = parse(text);
  if (!Array.isArray(record.checks) || record.checks.length > 256 || !record.checks.every(item => isRecord(item) &&
      [item.key, item.owner, item.chat, item.context].every(stamp) && time(item.at) && time(item.observed) &&
      optional(time, item.next) && optional(stamp, item.sent) &&
      (item.pending === undefined || (item.pending === true && time(item.next) && !item.sent))) ||
      !isRecord(record.folders) || !Object.entries(record.folders).every(([key, folder]) => stamp(key) &&
        isRecord(folder) && stamp(folder.directory) && time(folder.at) && typeof folder.version === "string" &&
        Array.isArray(folder.seen) && folder.seen.length <= 200 && folder.seen.every(stamp) &&
        (folder.pending === undefined || (Array.isArray(folder.pending) && folder.pending.length <= 20 &&
          folder.pending.every(stamp) && time(folder.observed))))) {
    throw new Error("Invalid follow-up history.");
  }
  return record;
}

export const outreachStore = (path = join(CONFIG_DIR, "bot-outreach.json")) => defineStore({
  name: "bot-outreach", path, kind: "record", parse: parseHistory, empty: () => ({ checks: [], folders: {} }),
});

// A request for a later look belongs to exactly this evidence. New
// instructions, another chat or a different set of files get a new key.
export function opportunity(checks, reason, now) {
  const last = checks.findLast(item => item.key === reason.key);
  if (last) return last.next && now >= last.next && now - last.observed <= REVIEW_HORIZON;
  return now >= reason.observed && now - reason.observed <= DAY;
}

export function withinLimits(checks, owner, now) {
  const today = checks.filter(item => now - item.at < DAY);
  const sent = today.filter(item => item.sent);
  const own = sent.filter(item => item.owner === owner);
  return today.length < MAX_REQUESTS && sent.length < MAX_MESSAGES && own.length < 2 &&
    sent.every(item => now - item.at >= 15 * MINUTE) && own.every(item => now - item.at >= 240 * MINUTE);
}

export async function saveFolders(store, previous, folders) {
  if (JSON.stringify(previous) === JSON.stringify(folders)) return;
  await store.updateAsync(current => {
    if (JSON.stringify(previous) !== JSON.stringify(current.folders)) return;
    return { ...current, folders };
  });
}

// Claim before the model call. The claim outlasts the 30-second request
// timeout. If foreground work interrupts it or the app closes, a fresh
// check can resume later. Interrupted requests count toward cost, but do
// not consume the bot's opportunities to choose a better time.
export async function claimOpportunity(store, reason, chatId, context, now) {
  let claim;
  await store.updateAsync(current => {
    const checks = current.checks.filter(item => now - item.at <= REVIEW_HORIZON + DAY);
    if (!opportunity(checks, reason, now) || !withinLimits(checks, reason.owner, now)) return;
    const prior = checks.filter(item => item.key === reason.key);
    const entry = { owner: reason.owner, key: reason.key, chat: fingerprint(chatId), context, at: now,
      pending: true, next: now + INTERRUPTED_RETRY,
      observed: prior.at(-1)?.observed ?? reason.observed };
    claim = { entry, attempts: prior.filter(item => !item.pending).length + 1 };
    return { ...current, checks: [...checks.slice(-255), entry] };
  });
  return claim;
}

export async function finishOpportunity(store, { entry, attempts }, decision) {
  let send = false;
  await store.updateAsync(current => {
    const item = current.checks.findLast(row => row.key === entry.key);
    if (!item || item.at !== entry.at || !item.pending) return;
    delete item.pending;
    delete item.next;
    if (decision?.decision === "message") {
      const digest = fingerprint(decision.message.toLowerCase().replace(/\s+/g, " "));
      if (current.checks.some(row => row.sent === digest && row.owner === entry.owner)) return current;
      item.sent = digest;
      send = true;
    } else if (decision?.decision === "later" && attempts < 3 && decision.next <= entry.observed + REVIEW_HORIZON) {
      item.next = decision.next;
    } else if (!decision && attempts === 1) {
      // A busy model or a transport failure gets one later chance.
      item.next = entry.at + 30 * MINUTE;
    }
    return current;
  });
  return send;
}

// A task can start while the final history write is waiting for its lock.
// Undo only our own reservation, and only when no message was posted.
export async function releaseUnsent(store, { entry }) {
  await store.updateAsync(current => {
    const item = current.checks.findLast(row => row.key === entry.key);
    if (item?.at !== entry.at || !item.sent) return;
    delete item.sent;
    item.pending = true;
    item.next = entry.at + INTERRUPTED_RETRY;
    return current;
  });
}
