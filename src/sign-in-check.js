// Before a scheduled run: are the accounts the task uses still signed in?
// It asks only about accounts Gizmo already knows the task uses (a daily
// brief's own, or the ones its latest runs read from), and reads only what
// is saved on this computer: no request, no model. It never holds up the run,
// and a problem is reported once until it changes (src/sign-in-notices.js).
import { appService } from "./apps/index.js";
import { isDailyBrief } from "./daily-brief.js";
import { sharedGraphConnection } from "./graph/connection.js";
import { isSuccess } from "./outcomes.js";
import { causeText, runAccounts } from "./run-causes.js";
import { executionSummary, listRunStems } from "./run-records.js";
import { reportSignIns, signInsWork } from "./sign-in-notices.js";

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

// A saved sign-in says nothing about itself until it is used: this process
// may have started a moment ago. It is known to have worked when the user
// signed in and when Microsoft last renewed it here.
function microsoftState({ signedIn, account, problem, renewedAt }) {
  if (signedIn) return { worked: Math.max(renewedAt || 0, Date.parse(account?.signed_in_at) || 0) };
  // Without an account, a problem means the saved sign-in could not be read.
  if (problem) return account ? { cause: "sign_in_expired" } : null;
  return { cause: "sign_in_needed" };
}

function appState(app) {
  if (!app) return null;
  return !app.connection || app.connection.removing ? { cause: "sign_in_needed" } : { worked: Date.parse(app.connection.checkedAt) || 0 };
}

// account -> { cause } for a problem, or { worked } (ms) with the last time
// it is known to have worked. One whose state cannot be read is left out.
export function accountStates(ids, { graph = () => sharedGraphConnection().session.status(), apps = () => appService.directory().apps } = {}) {
  const states = new Map();
  let directory;
  for (const id of ids) {
    try {
      const state = id === "microsoft" ? microsoftState(graph()) : appState((directory ??= apps()).find(app => app.id === id));
      if (state) states.set(id, state);
    } catch { /* an account store that cannot be read is no news about a sign-in */ }
  }
  return states;
}

// Tells the user, with send(message), about a problem they do not know of yet
// as this run starts.
export async function signInNotice(job, send, sources) {
  const ids = taskAccounts(job);
  if (!ids.length) return;
  const states = [...accountStates(ids, sources)];
  await signInsWork(new Map(states.filter(([, state]) => state.worked).map(([account, state]) => [account, state.worked])));
  await reportSignIns(states.filter(([, state]) => state.cause).map(([account, { cause }]) => ({ account, cause })), problems =>
    send(`${problems.map(causeText).join(". ")}. This task uses ${problems.length === 1 ? "this account" : "these accounts"} and is starting now. ` +
      "Sign in under Settings, Accounts."));
}
