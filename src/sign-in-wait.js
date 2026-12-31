// Which tasks may wait when a site needs the user to sign in (#1609,
// src/waiting-runs.js), and for how long. Shared with the task editor.
import { isBriefFollowUp, isDailyBrief } from "./daily-brief.js";

// How long a run waits before it ends as incomplete.
export const WAIT_HOURS = 24;

// Only an ordinary task with a model has the choice: a brief, its follow-up
// and a watch read their own sources, and a health check has no browser.
export const canWaitForSignIn = job => Boolean(job) && job.kind === undefined && !isDailyBrief(job) && !isBriefFollowUp(job);
export const waitsForSignIn = job => canWaitForSignIn(job) && job.wait_for_sign_in === true;
