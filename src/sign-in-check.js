// Before a scheduled run: are the accounts the task uses still signed in?
// It asks only about accounts Gizmo already knows the task uses (a daily
// brief's own, or the ones its latest runs read from), and reads only what
// is saved on this computer: no request, no model. It never holds up the run,
// and a problem is reported once until it changes (sign_in_reported on the job).
import { appService } from "./apps/index.js";
import { isDailyBrief } from "./daily-brief.js";
import { sharedGraphConnection } from "./graph/connection.js";
import { isSuccess } from "./outcomes.js";
import { causeText, isSignInCause, runAccounts } from "./run-causes.js";
import { executionSummary, listRunStems } from "./run-records.js";
import { readJobs, updateJobs } from "./schedule.js";

const RUNS_READ = 5;

// The latest run that read an account says which. A run that went as planned
// without one no longer uses any; one that stopped early says nothing.
export function taskAccounts(job) {
  if (isDailyBrief(job)) return runAccounts([job.briefSource ?? "microsoft"]);
  for (const stem of listRunStems(job.id).slice(0, RUNS_READ)) {
    const run = executionSummary(job.id, stem);
    if (run?.accounts?.length) return run.accounts;
    if (run && isSuccess(run.outcome)) return [];
  }
  return [];
}

function microsoftProblem(status) {
  if (status.signedIn) return null;
  // Without an account, a problem means the saved sign-in could not be read.
  if (status.problem) return status.account ? "sign_in_expired" : undefined;
  return "sign_in_needed";
}

const signedOut = app => app && (!app.connection || app.connection.removing ? "sign_in_needed" : null);

// account -> its cause, or null when it is signed in. One whose state cannot
// be read is left out.
export function accountStates(ids, { graph = () => sharedGraphConnection().session.status(), apps = () => appService.directory().apps } = {}) {
  const states = new Map();
  let directory;
  for (const id of ids) {
    try {
      const state = id === "microsoft" ? microsoftProblem(graph()) : signedOut((directory ??= apps()).find(app => app.id === id));
      if (state !== undefined) states.set(id, state);
    } catch { /* an account store that cannot be read is no news about a sign-in */ }
  }
  return states;
}

const reported = job => Array.isArray(job.sign_in_reported)
  ? job.sign_in_reported.filter(mark => typeof mark === "string" && isSignInCause(mark.split(":")[1])) : [];

// Records what was found and returns the problems nobody was told about.
// Tasks share accounts, so one that works again, or has another problem, is
// forgotten on every task.
function newProblems(job, states) {
  const outdated = mark => {
    const [account, cause] = mark.split(":");
    return states.has(account) && states.get(account) !== cause;
  };
  const found = [...states].filter(([, cause]) => cause).map(([account, cause]) => ({ account, cause, mark: `${account}:${cause}` }));
  const plan = jobs => {
    const known = new Set(jobs.flatMap(reported));
    const fresh = found.filter(({ mark }) => !known.has(mark));
    return { fresh, changed: fresh.length > 0 || [...known].some(outdated) };
  };
  if (!plan(readJobs()).changed) return [];
  let fresh = [];
  updateJobs(jobs => {
    ({ fresh } = plan(jobs));
    return jobs.map(entry => {
      const { sign_in_reported: _earlier, ...rest } = entry;
      const marks = [...reported(entry).filter(mark => !outdated(mark)), ...(entry.id === job.id ? fresh.map(({ mark }) => mark) : [])];
      return marks.length ? { ...rest, sign_in_reported: marks } : _earlier === undefined ? entry : rest;
    });
  });
  return fresh;
}

// What to tell the user before this run starts, or null.
export function signInNotice(job, sources) {
  const ids = taskAccounts(job);
  if (!ids.length) return null;
  const problems = newProblems(job, accountStates(ids, sources));
  if (!problems.length) return null;
  return `${problems.map(causeText).join(". ")}. This task uses ${problems.length === 1 ? "this account" : "these accounts"} and is starting now. ` +
    "Sign in under Settings, Accounts.";
}
