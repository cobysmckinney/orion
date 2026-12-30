// Limit background requests and interruptions across restarts. The local
// record contains only hashes, times and flags. Once posted, a follow-up
// is saved in its own conversation like any other message.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { defineStore, jsonObjectParser } from "../core/store.js";
import { isRecord } from "../is-record.js";
import { DAY, MINUTE, REVIEW_HORIZON } from "../agent/outreach.js";
import { fingerprint } from "./outreach-sources.js";

const MAX_REQUESTS = 16;
const MAX_MESSAGES = 4;
const MAX_ACTIONS = 2;
const INTERRUPTED_RETRY = 5 * MINUTE;
const BUSY_RETRY = 30 * MINUTE;
const parse = jsonObjectParser("Invalid follow-up history.");
const stamp = value => typeof value === "string" && /^[\w-]{43}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0;
const optional = (validate, value) => value === undefined || validate(value);
const draftKey = key => isRecord(key) && [key.name, key.revision, key.session].every(stamp) &&
  typeof key.empty === "boolean" && typeof key.checklist === "boolean";
const validBatch = batch => isRecord(batch) && time(batch.observed) && optional(stamp, batch.revision) && optional(stamp, batch.observing) &&
  Array.isArray(batch.pending) && batch.pending.length > 0 && batch.pending.length <= 20 && batch.pending.every(stamp);

function validBatches(folder) {
  if (folder.pending !== undefined || folder.revision !== undefined) return folder.batches === undefined && validBatch(folder);
  if (folder.batches === undefined) return true;
  if (!Array.isArray(folder.batches) || folder.batches.length > 200 || !folder.batches.every(validBatch)) return false;
  const files = folder.batches.flatMap(batch => batch.pending);
  return files.length <= folder.seen.length && new Set(files).size === files.length && files.every(id => folder.seen.includes(id));
}

function parseHistory(text) {
  const record = parse(text);
  if (!Array.isArray(record.checks) || record.checks.length > 256 || !record.checks.every(item => isRecord(item) &&
      [item.key, item.owner, item.chat, item.context].every(stamp) && time(item.at) && time(item.observed) &&
      optional(time, item.next) && optional(stamp, item.sent) &&
      (item.action === undefined || (item.action === true && stamp(item.sent) && item.next === undefined)) &&
      (item.draft === undefined || (item.action && draftKey(item.draft))) &&
      (item.failed === undefined || item.failed === true) &&
      (item.pending === undefined || (item.pending === true && time(item.next) && !item.sent))) ||
      !isRecord(record.folders) || !Object.entries(record.folders).every(([key, folder]) => stamp(key) &&
        isRecord(folder) && stamp(folder.directory) && optional(stamp, folder.access) && time(folder.at) && typeof folder.version === "string" &&
        Array.isArray(folder.seen) && folder.seen.length <= 200 && folder.seen.every(stamp) &&
        (folder.copies === undefined || (Array.isArray(folder.copies) && folder.copies.length <= 200 && folder.copies.every(stamp))) &&
        validBatches(folder))) {
    throw new Error("Invalid follow-up history.");
  }
  return record;
}

const historyPath = directory => join(directory, "bot-outreach.json");
export const outreachStore = (path = historyPath(CONFIG_DIR)) => defineStore({
  name: "bot-outreach", path, kind: "record", parse: parseHistory, empty: () => ({ checks: [], folders: {} }),
});

// An import can restore permissions from before a pause, bypassing the
// normal Resume controls. Keep local receipts and limits, but start the
// next scan from the files present in each specialist's folder then.
export function resetImportedFolders(directory) {
  const path = historyPath(directory);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile()) throw new Error("Cannot reset automatic file checks because the local follow-up history is not a regular file.");
  outreachStore(path).update(history => {
    if (Object.keys(history.folders).length) return { ...history, folders: {} };
  });
}

// A request for a later look belongs to exactly this evidence. New
// instructions, another chat or a different set of files get a new key.
// A suggestion accepted after an exchange was considered inherits that
// decision until the individual item has a decision of its own.
export function lastCheck(checks, reason) {
  return checks.findLast(item => item.key === reason.key) ??
    (reason.exchangeKey ? checks.findLast(item => item.key === reason.exchangeKey) : undefined);
}

export function opportunity(checks, reason, now) {
  const last = lastCheck(checks, reason);
  if (last) return last.next && now >= last.next && now - last.observed <= REVIEW_HORIZON;
  return now >= reason.observed && now - reason.observed <= DAY;
}

function canMessage(checks, owner, now) {
  const sent = checks.filter(item => item.sent && now - item.at < DAY);
  const own = sent.filter(item => item.owner === owner);
  return sent.length < MAX_MESSAGES && own.length < 2 &&
    sent.every(item => now - item.at >= 15 * MINUTE) && own.every(item => now - item.at >= 240 * MINUTE);
}

export function withinLimits(checks, owner, now) {
  return checks.filter(item => now - item.at < DAY).length < MAX_REQUESTS && canMessage(checks, owner, now);
}

export function actionAvailable(checks, owner, now) {
  const actions = checks.filter(item => item.action && now - item.at < DAY);
  return actions.length < MAX_ACTIONS && !actions.some(item => item.owner === owner);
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
export async function claimOpportunity(store, reason, chatId, context, now, ready = () => true) {
  let claim;
  await store.updateAsync(current => {
    const checks = current.checks.filter(item => now - item.at <= REVIEW_HORIZON + DAY);
    if (!ready() || !opportunity(checks, reason, now) || !withinLimits(checks, reason.owner, now)) return;
    const prior = checks.filter(item => item.key === reason.key || item.key === reason.exchangeKey);
    const entry = { owner: reason.owner, key: reason.key, chat: fingerprint(chatId), context, at: now,
      pending: true, next: now + INTERRUPTED_RETRY,
      observed: prior.at(-1)?.observed ?? reason.observed };
    claim = { entry, attempts: prior.filter(item => !item.pending).length + 1 };
    return { ...current, checks: [...checks.slice(-255), entry] };
  });
  return claim;
}

// Revocation while obtaining the lock can leave a claim for a request
// that never started. Remove only that pending row, exposing any earlier
// deferred decision. A started call always counts, even on cancellation.
export function releaseUnsent(store, { entry }) {
  return store.updateAsync(current => {
    const index = current.checks.findLastIndex(row => row.key === entry.key);
    const item = current.checks[index];
    if (!item?.pending || item.at !== entry.at || item.context !== entry.context || item.chat !== entry.chat) return;
    current.checks.splice(index, 1);
    return current;
  });
}

// A real effect must not be retried after a crash or uncertain outcome.
// Spend its slot before dispatch and only after checking the source again.
// Its receipt replaces a regular follow-up and shares the same limits.
export async function claimAction(store, { entry }, decision, ready, receipt) {
  const digest = fingerprint("action", decision.action === "mission" ? entry.key : decision);
  let claimed = false;
  const saved = await store.updateAsync(current => {
    const item = current.checks.findLast(row => row.key === entry.key);
    if (!item?.pending || item.at !== entry.at || !ready()) return;
    delete item.pending;
    delete item.next;
    if (!actionAvailable(current.checks, entry.owner, entry.at) || !canMessage(current.checks, entry.owner, entry.at) ||
        current.checks.some(row => row.owner === entry.owner && row.sent === digest)) return current;
    item.sent = digest;
    item.action = true;
    if (receipt) item.draft = receipt();
    claimed = true;
    return current;
  }, { waitMs: 0 });
  return claimed && Boolean(saved);
}

// A failed post owes only a receipt. Keep the spent action and its
// duplicate check intact, including after a crash or a busy chat.
export async function deliverDraft(store, entry, post) {
  let posted = false;
  await store.updateAsync(current => {
    const item = current.checks.find(row => row.key === entry.key && row.at === entry.at);
    if (!item?.draft || !post()) return;
    delete item.draft;
    posted = true;
    return current;
  }, { waitMs: 0 });
  return posted;
}

// Closing one item retires its outstanding decisions without refunding
// requests, consuming a message slot or changing any sibling's decision.
function retire(checks, key) {
  let changed = false;
  for (const item of checks) {
    if (item.key !== key || !item.next) continue;
    delete item.pending;
    delete item.next;
    changed = true;
  }
  return changed;
}

export async function retireOpportunity(store, key) {
  await store.updateAsync(current => {
    if (retire(current.checks, key)) return current;
  });
}

// The chat saves the message synchronously. Check ownership and duplicates,
// then save it before recording delivery, without yielding to a quit between
// the two writes. A refused post leaves the original pending claim intact.
export async function finishOpportunity(store, { entry, attempts }, decision, post, closed) {
  let posted = false;
  const sending = decision?.decision === "message";
  // Never wait on a lock with evidence that could go stale. A pending
  // claim permits a fresh look if another writer holds the lock.
  const options = sending ? { waitMs: 0 } : undefined;
  await store.updateAsync(current => {
    const item = current.checks.findLast(row => row.key === entry.key);
    if (!item || item.at !== entry.at || !item.pending) return;
    // Unlike a busy chat, a closed item must never be retried. Read its
    // saved state here, after acquiring the lock, even for a later decision.
    if (closed?.()) {
      retire(current.checks, entry.key);
      return current;
    }
    if (decision?.action === "mission") {
      // The scheduler yielded to other work before reserving this action.
      // Keep the request in the daily budget without spending a revisit.
      item.next = entry.at + BUSY_RETRY;
      return current;
    }
    if (sending) {
      const digest = fingerprint(decision.message.toLowerCase().replace(/\s+/g, " "));
      if (!current.checks.some(row => row.sent === digest && row.owner === entry.owner)) {
        // Another bot may have posted while this model was deciding.
        if (!canMessage(current.checks, entry.owner, entry.at) || post(decision.message) !== true) return;
        item.sent = digest;
        posted = true;
      }
    }
    delete item.pending;
    delete item.next;
    // Earlier readers ignore the additive flag. An unsuccessful model
    // request is distinct from an intentional quiet decision.
    if (!decision) item.failed = true;
    if (decision?.decision === "later" && attempts < 3 && decision.next <= entry.observed + REVIEW_HORIZON) {
      item.next = decision.next;
    } else if (!decision && attempts === 1) {
      // A failed request gets one later chance. Busy providers never claim.
      item.next = entry.at + BUSY_RETRY;
    }
    return current;
  }, options);
  return posted;
}
