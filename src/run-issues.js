// Acknowledging a run, and retiring its report, change the same store under
// the same lock. Old readers use only ids. Never copy any reply, error text,
// task name, subject, workspace or session reference into the longer history.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "./constants.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { ownerOf } from "./bot-tasks.js";
import { jobIdsForPruning } from "./schedule.js";
import { MAIN_BOT_IDENTITY } from "./bot-mentions.js";
import { knownOutcome } from "./outcomes.js";
import { reviewFacts } from "./run-outcome.js";
import { EXPIRED_ISSUES_PER_JOB } from "./run-report-text.js";

export const reviewOwner = job => ownerOf(job) ?? MAIN_BOT_IDENTITY.id;
export const reviewId = (job, stem) => [reviewOwner(job), job.id, stem].join("/");
export const earlierKey = group => `earlier-${group.stem}-${group.count}`;

const count = n => Number.isSafeInteger(n) && n >= 0;
const validStem = stem => typeof stem === "string" && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(stem);
const validGroup = group => group === undefined || (validStem(group?.stem) && count(group.count) && group.count > 0);
function validHistory(history) {
  return typeof history?.jobId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(history.jobId) &&
    validGroup(history.earlier) && validGroup(history.undo) && Array.isArray(history.rows) &&
    history.rows.every(row => validStem(row?.stem) && typeof row.outcome === "string" &&
      count(row.refused) && count(row.gaps) && typeof row.done === "boolean" &&
      (row.partial === undefined || typeof row.partial === "boolean") && (row.errorCount === undefined || count(row.errorCount)));
}

const parseObject = jsonObjectParser("Invalid review history.");
// An import checks a moved copy the same way (src/data-transfer.js).
export function parseReviewed(text) {
  const record = parseObject(text);
  if (!Array.isArray(record.ids) || record.ids.some(id => typeof id !== "string") ||
      (record.expired !== undefined && (!Array.isArray(record.expired) || !record.expired.every(validHistory)))) {
    throw new Error("Invalid review history.");
  }
  return record;
}
export const reviewed = defineStore({
  name: "reviewed-runs", path: join(CONFIG_DIR, "reviewed-runs.json"),
  parse: parseReviewed,
  empty: () => ({ ids: [] }),
});

// Keep the newest issues individually (including recently acknowledged ones
// so Undo still works). Older outstanding issues become one count per task.
export function archiveIssue(job, stem, run) {
  const id = reviewId(job, stem);
  reviewed.update(current => {
    let expired = current.expired ?? [];
    let history = expired.find(entry => entry.jobId === job.id);
    if (!history) {
      // Older versions can remove a job without knowing about this field.
      // Only an intact schedule proves an old task is actually gone.
      if (expired.length >= 100) {
        const ids = jobIdsForPruning();
        if (ids) expired = expired.filter(entry => ids.has(entry.jobId));
      }
      history = { jobId: job.id, rows: [] };
      expired.push(history);
    }
    // Retrying a prune after a failed unlink must not count an issue twice.
    if (history.rows.some(row => row.stem === stem)) return;
    history.rows.push({ stem, ...reviewFacts(run), outcome: knownOutcome(run.outcome), done: current.ids.includes(id) });
    history.rows.sort((a, b) => b.stem.localeCompare(a.stem));
    for (const row of history.rows.splice(EXPIRED_ISSUES_PER_JOB)) {
      if (!row.done) history.earlier = addGroup(history.earlier, { stem: row.stem, count: 1 });
    }
    return { ...current, ids: current.ids.filter(value => value !== id), expired };
  }, { waitMs: 0 });
}

// A result the user need not look at any more: a later one replaced it.
export const markReviewed = (job, stem) => reviewed.updateAsync(current => current.ids.includes(reviewId(job, stem)) ? undefined
  : { ...current, ids: [...current.ids, reviewId(job, stem)] });

function addGroup(group, added) {
  return { stem: group?.stem > added.stem ? group.stem : added.stem, count: (group?.count ?? 0) + added.count };
}

// A group action names the exact group the user saw. A newer issue must
// never be dismissed by a stale button. Keep one undo per task, even if
// another issue has since been added to the count.
export function markExpired(current, job, stem, done) {
  const history = current.expired?.find(entry => entry.jobId === job.id);
  if (!history) return false;
  const row = history.rows.find(item => item.stem === stem);
  if (row) { row.done = done; return true; }
  const group = done ? history.earlier : history.undo;
  if (!group || stem !== earlierKey(group)) return false;
  if (done) {
    history.undo = group;
    delete history.earlier;
  } else {
    history.earlier = addGroup(history.earlier, group);
    delete history.undo;
  }
  return true;
}

export function forgetIssues(jobId) {
  if (!existsSync(reviewed.path())) return;
  reviewed.update(current => {
    const expired = current.expired?.filter(entry => entry.jobId !== jobId);
    const ids = current.ids.filter(id => id.split("/")[1] !== jobId);
    if (ids.length === current.ids.length && expired?.length === current.expired?.length) return;
    return { ...current, ids, expired };
  }, { waitMs: 0 });
}
