// Delivery to chat and opening a report do not acknowledge an outstanding
// decision. The report, saved conversation and issue have separate lifetimes.
import { readJobs } from '../schedule.js';
import { isReplyWatch } from '../outlook-watch.js';
import { listRunStems, readRunAsync, runStartedOf, RUNS_KEPT_PER_JOB } from '../run-records.js';
import { reviewed, markExpired, reviewOwner, reviewId, earlierKey } from '../run-issues.js';
import { knownOutcome } from '../outcomes.js';
import { executionFacts } from '../run-outcome.js';
import { reviewCounts } from '../run-review-facts.js';
import { claimProposal, invalidateTicket, proposalView, reviewStates } from '../review-proposals.js';
import { claimStep, invalidateSteps, isStepTicket, readySteps, stepViews } from '../skipped-steps.js';
import { reportPage } from '../run-report-text.js';
import { MAIN_BOT_IDENTITY } from '../bot-mentions.js';
import { loadSession } from '../sessions.js';
import { matchingRunSession } from './run-summaries.js';
import { loadRunSummaries } from './run-summary-reader.js';
import { actionRows } from './action-rows.js';
import { waitingRows } from './waiting-runs.js';

const unavailable = () => new Error('This run is no longer available.');

function lookup(id, allowGroup = false) {
  const [, jobId, stem] = String(id).split('/');
  const jobs = readJobs();
  const job = jobs.find(item => item.id === jobId);
  const group = allowGroup && stem?.startsWith('earlier-');
  if (!job || (!group && !runStartedOf(stem)) || reviewId(job, stem) !== id) throw unavailable();
  return { job, stem, jobs };
}

function reviewItem(job, current, { stem, ...preview }) {
  const owner = reviewOwner(job);
  const item = { id: reviewId(job, stem), owner, bot: current.get(owner)?.name ?? MAIN_BOT_IDENTITY.name, task: job.name, ...preview };
  if (isReplyWatch(job)) {
    // Keep the subject out of the follow-up draft (which uses task).
    item.watch = { id: job.id, subject: String(job[job.kind]?.title ?? '').slice(0, 160) };
  }
  return item;
}

function expiredIssues(history) {
  if (!history) return [];
  const rows = history.rows.filter(row => !row.done).map(({ stem, outcome, refused, gaps, partial, errorCount, review }) =>
    ({ stem, started: runStartedOf(stem), outcome: knownOutcome(outcome), refused, gaps, expired: true,
      ...(reviewCounts(review) && { review: reviewCounts(review) }),
      ...(partial && { partial }), ...(errorCount && { errorCount }) }));
  const group = history.earlier;
  if (group) rows.push({ stem: earlierKey(group), started: runStartedOf(group.stem), expired: true, count: group.count });
  return rows;
}

export async function reviewList() {
  const jobs = readJobs();
  const results = await loadRunSummaries(jobs, true);
  // A run may have been reviewed or retired, or the task removed or
  // promoted, during the scan. Use the current owner and acknowledgements.
  const current = new Map(readJobs().map(job => [job.id, job]));
  const record = reviewed.read();
  const seen = new Set(record.ids);
  const expired = new Map(record.expired?.map(entry => [entry.jobId, entry]));
  const items = [];
  const lastSkips = {};
  let unreadable = 0;
  for (const previous of jobs) {
    const job = current.get(previous.id);
    if (!job || reviewOwner(job) !== reviewOwner(previous)) continue;
    const history = expired.get(job.id);
    const rows = results.get(job.id);
    const states = rows.some(row => row.review?.skipped === 1) ? reviewStates(job) : null;
    const waitingSteps = rows.some(row => row.review?.skipped) ? readySteps(job) : null;
    // The worker already scanned the retained reports, newest first.
    // Keep one small historical fact per task, even beyond the preview
    // list or after Mark reviewed. It never adds to the review count.
    for (const { skip, ...row } of rows) {
      if (skip) lastSkips[job.id] ??= { id: reviewId(job, row.stem), ...skip };
      if (seen.has(reviewId(job, row.stem)) || history?.rows.some(old => old.stem === row.stem)) continue;
      if (row.unreadable) { unreadable++; continue; }
      const continuation = row.review?.skipped === 1 ? states?.get(row.stem) : null;
      items.push(reviewItem(job, current, { ...row, ...(continuation && { continuation }),
        ...(waitingSteps?.has(row.stem) && { steps: waitingSteps.get(row.stem) }) }));
    }
    for (const row of expiredIssues(history)) items.push(reviewItem(job, current, row));
  }
  // A run that waits for the user is not an issue yet: it is listed apart.
  const waiting = waitingRows([...current.values()]);
  const waits = new Set(waiting.map(row => row.reviewId));
  items.sort((a, b) => b.started.localeCompare(a.started) || a.id.localeCompare(b.id));
  return { items: items.filter(item => !waits.has(item.id)), unreadable, ...(waiting.length && { waiting }), ...(Object.keys(lastSkips).length && { lastSkips }) };
}

export async function reviewDetail(id, page = 0) {
  const { job, stem } = lookup(id);
  const run = await readRunAsync(job.id, stem);
  if (!run) throw unavailable();
  // The task could have been removed or turned into a bot during the read.
  const { job: current, jobs } = lookup(id);
  const owner = reviewOwner(current);
  const bot = owner === MAIN_BOT_IDENTITY.id ? MAIN_BOT_IDENTITY.name : jobs.find(job => job.id === owner)?.name ?? owner;
  const source = { owner, bot, taskId: current.id, task: current.name, started: run.started };
  const session = matchingRunSession(current, run.session, loadSession);
  const continuation = run.review?.skipped ? proposalView(current, stem) : null;
  const steps = run.review?.skipped ? stepViews(current, stem) : [];
  return { source, ...reportPage(run.report, page), errors: run.errors, outcome: knownOutcome(run.outcome),
    ...(run.approval && { approval: run.approval }), ...executionFacts(run),
    ...(continuation && { continuation }), ...(steps.length && { steps }),
    actions: session ? actionRows(session.taskEvidence) : [], sessionId: session?.id ?? null };
}

export async function continueReview(id, ticket, chats, edit) {
  const { job, stem } = lookup(id);
  if (edit !== undefined && isStepTicket(job, stem, ticket)) throw new Error('This step can’t be edited here. Review it in chat.');
  const { request, settle } = isStepTicket(job, stem, ticket) ? await claimStep(job, stem, ticket) : await claimProposal(job, stem, ticket, edit);
  try {
    return await chats.reviewAction(request, settle);
  } catch (error) {
    await settle('unavailable');
    throw error;
  }
}

export async function setReviewed(id, done) {
  if (typeof done !== 'boolean') throw new Error('Invalid review.');
  const { job, stem } = lookup(id, true);
  const run = await readRunAsync(job.id, stem);
  await reviewed.updateAsync(current => {
    lookup(id, true); // Recheck the owner after waiting for both the record and the lock.
    if (markExpired(current, job, stem, done)) return current;
    if (!run) throw unavailable();
    if (done) { invalidateTicket(job, stem); invalidateSteps(job, stem); }
    const ids = new Set(current.ids);
    if (done) ids.add(id);
    else ids.delete(id);
    // Prune by membership, never evict an older acknowledgement for a
    // still-retained run. Expired issues have their own bounded history.
    if (ids.size > 100 * RUNS_KEPT_PER_JOB) {
      const retained = new Set(readJobs().flatMap(item => listRunStems(item.id).map(name => reviewId(item, name))));
      for (const old of ids) if (!retained.has(old)) ids.delete(old);
    }
    return { ...current, ids: [...ids] };
  });
  return true;
}
