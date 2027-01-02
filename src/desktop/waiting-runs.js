// Runs that wait for the user to sign in to a site, as Needs review shows them,
// and what the user decides there (#1609, src/waiting-runs.js).
import { MAIN_BOT_IDENTITY } from '../bot-mentions.js';
import { clearsOnQuit } from '../browser/clear-on-quit.js';
import { recordDiagnostic } from '../diagnostics.js';
import { reviewOwner, reviewId } from '../run-issues.js';
import { findJob, readJobs } from '../schedule.js';
import { sitesWork } from '../sign-in-notices.js';
import { endWait, ownerJob, queueContinue, waitCause, waitOver } from '../waiting-runs.js';
import { waitingEntries, waitingEntry } from '../waiting-store.js';
import { schedulerView } from './data.js';

const GONE = 'This run is no longer waiting.';
// The setting wins over the wait (src/desktop/browser-clearing.js).
const clears = profile => { try { return clearsOnQuit(profile); } catch { return false; } };

// The runs the user can decide on, oldest first. One that goes on already is
// a running task again. reviewId: its report, which is not an issue yet.
export function waitingRows(jobs = readJobs()) {
  const rows = [];
  for (const [id, entry] of waitingEntries()) {
    const job = jobs.find(item => item.id === id);
    if (!job || entry.state === 'continuing') continue;
    const owner = reviewOwner(job);
    rows.push({ id, ticket: entry.ticket, state: entry.state, task: job.name, owner, bot: ownerJob(job, jobs)?.name ?? MAIN_BOT_IDENTITY.name,
      site: entry.site, proxy: entry.proxy === true, signIn: waitCause(entry).cause !== 'needs_user', origin: entry.origin, since: Date.parse(entry.since), until: Date.parse(entry.until), skipped: entry.skipped?.count ?? 0,
      reviewId: reviewId(job, entry.stem), clearsOnQuit: clears(entry.profile ?? null) });
  }
  return rows.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
}

// Why this window cannot start a run now, or null.
function schedulerProblem() {
  const view = schedulerView();
  if (view.runsDisabled) return view.reason;
  if (!view.enabled) return 'Scheduled tasks are off. Turn them on in Settings, then choose Continue.';
  return view.here ? null : 'Another Gizmo runs your scheduled tasks right now, without this browser. Close it, wait a moment, then choose Continue.';
}

// The user signed in and chose Continue. start(): the scheduler looks for
// work now. Resolves { ended: reason } when the run may not go on any more.
async function continueRun(job, entry, start) {
  const jobs = readJobs();
  const over = waitOver(entry, job, jobs);
  if (over) {
    await endWait(job, entry, over);
    return { ended: over };
  }
  const problem = schedulerProblem();
  if (problem) throw new Error(problem);
  if (!await queueContinue(job.id, entry.ticket)) throw new Error(GONE);
  // The user says the sign-in is done: if the site still asks, that is news.
  await sitesWork(new Map([[entry.site, Date.now()]]), entry.profile ?? null)
    .catch(error => recordDiagnostic('scheduled_run_wait_failed', { job: job.id, phase: 'desktop', error }));
  start();
  return { ended: null };
}

export async function decideWaiting(id, ticket, action, start) {
  const job = findJob(id), entry = waitingEntry(id);
  if (!job || entry?.ticket !== ticket) throw new Error(GONE);
  if (action === 'continue') return continueRun(job, entry, start);
  if (!await endWait(job, entry, 'You cancelled the run.')) throw new Error(GONE);
  return { ended: 'You cancelled the run.' };
}

// A change of the task or its bot ends the wait at once, rather than at the
// scheduler's next look. The user made the change, so nothing announces it.
export async function endChangedWaits() {
  const jobs = readJobs();
  for (const [id, entry] of waitingEntries()) {
    const job = jobs.find(item => item.id === id);
    const reason = job && waitOver(entry, job, jobs);
    if (reason) await endWait(job, entry, reason);
  }
}

// The click on the notification of a waiting run: its browser, on the site.
export const waitingEvent = (job, { ticket }) => ({ type: 'open-waiting', jobId: job.id, ticket });
