import { isSuccess, partialOutcome } from "./outcomes.js";
import { plainLine } from "./approval-wording.js";
import { reviewInfo, reviewCounts, reviewLine } from "./run-review-facts.js";
import { requiredBriefSources } from "./daily-brief.js";
import { runAccounts, runCauses } from "./run-causes.js";

// A saved result and a live task use the same vocabulary on every surface.
// A paused schedule can still have an in-flight or manually queued run.
export function executionPhase(job) {
  if (job.lastStatus === "running") return "running";
  if (job.runsDisabled) return "disabled";
  if (job.waitingForNetwork) return "waiting";
  if (job.runNow || (job.enabled && job.nextRunAt && !job.schedule)) return "queued";
  if (!job.enabled) return "paused";
  return job.lastStatus ? "finished" : "idle";
}

const sourceStates = ["checked", "unavailable", "unconfigured", "not checked", "partial"];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

// Optional, host-produced fields on a result. Keep existing records readable
// and retain only small facts, never arguments, recipients or account data.
export function executionFacts(run) {
  const provider = plainLine(run.provider, 80);
  const facts = provider ? { provider } : {};
  const attempted = count(run.actionCounts?.attempted);
  if (attempted) facts.actionCounts = { attempted, verified: Math.min(attempted, count(run.actionCounts.verified)) };
  if (Array.isArray(run.sourceChecks)) {
    const required = requiredBriefSources(run);
    if (run.requiredSources !== undefined) facts.requiredSources = required;
    facts.sourceChecks = required.map(source => {
      const check = run.sourceChecks.find(value => value?.source === source);
      const status = sourceStates.includes(check?.status) ? check.status : "not checked";
      const at = typeof check?.at === "string" && Number.isFinite(Date.parse(check.at)) ? new Date(check.at).toISOString() : null;
      return { source, status, at };
    });
  }
  const causes = runCauses(run.causes);
  if (causes.length) facts.causes = causes;
  const accounts = runAccounts(run.accounts);
  if (accounts.length) facts.accounts = accounts;
  return { ...facts, ...reviewInfo(run.review) };
}

// Resolve once, before persisting the report, updating the job or sending
// the notification. A specific failure always outranks partial coverage.
export function executionOutcome(run) {
  // A cleanup or checkpoint error still goes to review. It cannot undo
  // work already completed or make it safe to run a second time.
  return incomplete(run) ? partialOutcome(run.outcome) : run.outcome;
}

export function executionLine(run) {
  const { provider, actionCounts: actions, review } = executionFacts(run);
  return [provider && "Model provider · " + provider,
    actions && `${actions.attempted} ${actions.attempted === 1 ? "action" : "actions"} attempted · ${actions.verified} verified`,
    reviewLine(review)]
    .filter(Boolean).join(" · ");
}

// A completed report can still have a gap or an operation requiring a person.
function incomplete(run) {
  return Boolean(run.approval?.refused || reviewCounts(run.review) || run.coverage?.partial || run.coverage?.gaps ||
    run.sourceChecks?.some(check => check.status !== "checked"));
}

export function needsReview(run) {
  return !isSuccess(run.outcome) || incomplete(run) || Boolean(run.errors?.length);
}

// Keep the reason a successful run needs checking even after its text expires.
export function reviewFacts(run) {
  const review = reviewCounts(run.review);
  return { outcome: run.outcome, refused: run.approval?.refused ?? 0, gaps: run.coverage?.gaps ?? 0,
    ...(review && { review }),
    ...((run.coverage?.partial || run.sourceChecks?.some(check => check.status !== "checked")) && { partial: true }),
    ...(run.errors?.length && { errorCount: run.errors.length }) };
}

// One older row can stand for a group of expired reports.
export function reviewRunCount(items = []) {
  return items.reduce((total, item) => total + (item.count ?? 1), 0);
}
