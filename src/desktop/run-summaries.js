// The report and its saved conversation have separate lifetimes. Check the
// current session listing even on a report cache hit. Older sessions without
// an explicit owner are bound by the job, like recall and report detail.
import { basename, join } from 'node:path';
import { SCHEDULE_RUNS_DIR } from '../constants.js';
import { defineStore } from '../core/store.js';
import { hasTaskThread, isBotId, ownerOf } from '../bot-tasks.js';
import { isReplyWatch } from '../outlook-watch.js';
import { savedSessionInfo } from '../sessions.js';
import { executionSummary, isRunStart, listRunStems, runStartedOf, RUNS_KEPT_PER_JOB } from '../run-records.js';
import { needsReview, reviewFacts } from '../run-outcome.js';
import { reportExcerpt } from '../run-report-text.js';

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

// A new result may have arrived since the panel was drawn. Only mark
// through the newest result in the view the user actually opened.
export async function markResultsSeen(id, through = null) {
  const starts = listRunStems(id).map(runStartedOf).filter(Boolean);
  const newest = through ?? starts[0];
  if (!newest || !starts.includes(newest)) return;
  await seenStore(id).updateAsync(current => current && newest <= current ? undefined : newest);
}

// The folder is the thread. Only send the retained run identities with
// the roster. The panel reads a full report on demand via review.detail.
export function taskHistory({ names, newResults }) {
  return { runStarts: names.slice(0, RUNS_KEPT_PER_JOB).map(runStartedOf).filter(Boolean), newResults };
}

// The first visit owes only the newest result. Expanding the task and
// marking an issue reviewed remain independent.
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
    newResults: newResultCount(job.id, names) };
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
    issues.push({ stem, started: run.started, ...reviewFacts(run), summary: reportExcerpt(text.replace(/\s+/g, ' '), 240).report });
  }
  return issues;
}
