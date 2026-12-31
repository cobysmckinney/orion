// The report and its saved conversation have separate lifetimes. Check the
// current session listing even on a report cache hit. Older sessions without
// an explicit owner are bound by the job, like recall and report detail.
import { basename, join } from 'node:path';
import { SCHEDULE_RUNS_DIR } from '../constants.js';
import { defineStore } from '../core/store.js';
import { hasTaskThread, isBotId, ownerOf } from '../bot-tasks.js';
import { isReplyWatch } from '../outlook-watch.js';
import { savedSessionInfo } from '../sessions.js';
import { automaticStamp, executionSummary, isRunStart, listRunStems, runStartedOf, RUNS_KEPT_PER_JOB } from '../run-records.js';
import { needsReview, reviewFacts } from '../run-outcome.js';
import { skippedApproval } from '../run-review-facts.js';
import { reportExcerpt } from '../run-report-text.js';
import { findJob } from '../schedule.js';
import { reviewOwner } from '../run-issues.js';

export const RECENT_REPORTS = 8;

// Capture the run when the notice is posted. Only the validated start
// time crosses the bridge, never the local report path.
export function runNotificationEvent(job, result) {
  const owner = ownerOf(job);
  const thread = hasTaskThread(job);
  const started = thread && typeof result?.runRecord === 'string'
    ? runStartedOf(basename(result.runRecord, '.md')) : null;
  return { type: 'open-run', jobId: job.id, botId: isBotId(owner) ? owner : null, thread, ...(started && { started }) };
}

export function matchingRunSession(job, id, read = savedSessionInfo) {
  if (!id) return null;
  try {
    const session = read(id);
    const owner = ownerOf(job);
    if (session?.id === id && session.scheduled === job.id && (!session.botChat || session.botChat === owner) &&
        (session.scheduledBot === undefined || session.scheduledBot === owner)) return session;
  } catch { /* A report can outlive its checkpoint. */ }
  return null;
}

// Keep the existing plain timestamp so earlier versions see the same
// read position. Different windows can acknowledge reports out of order.
const seenStore = id => defineStore({
  name: 'task-seen', path: join(SCHEDULE_RUNS_DIR, id, '.seen'), kind: 'record',
  parse(text) {
    const started = text.trim();
    if (!isRunStart(started)) throw new Error('Invalid task read position.');
    return started;
  },
  empty: () => null, format: started => `${started}\n`,
});

// A report can finish loading after a newer run arrives or its task
// changes hands. Recheck the displayed identity under the marker lock.
// Keep the earlier timestamp-only form for callers setting a read position.
export async function markResultsSeen(id, through = null) {
  const display = through !== null && typeof through === 'object';
  const starts = listRunStems(id).map(runStartedOf);
  const started = display ? through.started : through ?? starts[0];
  if (!isRunStart(started) || !starts.includes(started)) return;
  await seenStore(id).updateAsync(current => {
    if (current && started <= current) return;
    if (display) {
      const job = findJob(id);
      if (!job || !hasTaskThread(job) || reviewOwner(job) !== through.owner || runStartedOf(listRunStems(id)[0]) !== started) return;
    }
    return started;
  });
}

// The folder is the thread. Only send the retained run identities with
// the roster. The panel reads a full report on demand via review.detail.
export function taskHistory({ names, newResults }) {
  return { runStarts: retainedStarts(names), newResults };
}

export const retainedStarts = names => names.slice(0, RUNS_KEPT_PER_JOB).map(runStartedOf).filter(Boolean);

// The first visit owes only the newest result. Reading an older one must
// not create a marker and make the rest of the folder look unread.
export function newResultCount(id, names = listRunStems(id)) {
  const starts = names.map(runStartedOf).filter(Boolean);
  if (!starts.length) return 0;
  let through;
  try { through = seenStore(id).read(); } catch { return 1; }
  if (!through) return 1;
  return starts.filter(started => started > through).length;
}

export function jobReports(job) {
  const names = listRunStems(job.id);
  const recent = new Map();
  for (const stem of names.slice(0, RECENT_REPORTS)) {
    const run = executionSummary(job.id, stem);
    if (run) recent.set(stem, { ...run, session: matchingRunSession(job, run.session)?.id ?? null });
  }
  return { owner: ownerOf(job), names, recent, lastSession: matchingRunSession(job, job.last_session)?.id ?? null,
    newResults: newResultCount(job.id, names),
    // Only an on-demand mission posts in chat, where consent decides.
    ...(!hasTaskThread(job) && { automatic: new Map(names.map(stem => [stem, automaticStamp(job.id, stem)])) }) };
}

// The directory is read again after the worker finishes. Never attach
// earlier results to a different owner. The synchronous path also serves
// consumers outside the desktop host.
export function reportHistory(jobs, prepared) {
  return new Map(jobs.map(job => {
    const result = prepared ? prepared.get(job.id) : jobReports(job);
    if (!result || result.owner !== ownerOf(job)) {
      return [job.id, { names: [], recent: new Map(), lastSession: null, newResults: 0 }];
    }
    const lastSession = result.lastSession === job.last_session ? result.lastSession : null;
    return [job.id, { ...result, lastSession }];
  }));
}

// Only an issue's short description leaves the worker. Fetch the report,
// evidence and any matching session again when the user opens it.
export function jobIssues(job) {
  const issues = [];
  for (const stem of listRunStems(job.id)) {
    const run = executionSummary(job.id, stem);
    if (!run) { issues.push({ stem, unreadable: true }); continue; }
    if (!needsReview(run)) continue;
    const text = run.errors[0] || (isReplyWatch(job) ? run.report.split('\n\n', 1)[0] : run.report);
    issues.push({ stem, started: run.started, ...reviewFacts(run), ...(run.causes && { causes: run.causes }), skip: skippedApproval(run),
      summary: reportExcerpt(text.replace(/\s+/g, ' '), 240).report });
  }
  return issues;
}
