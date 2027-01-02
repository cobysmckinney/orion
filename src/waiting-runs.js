// A scheduled run that stopped at a sign-in only the user can do waits for
// it, and goes on when the user says so (#1609). A choice per task, off by
// default. While it waits nothing runs: its process has ended, and the
// scheduler, its lease and the browser are free for other work.
//
// - The run (src/scheduler.js, runJobHere) saves its conversation, then its
//   entry (src/waiting-store.js), and reports as Paused.
// - The user signs in in the bot's own browser and chooses Continue in
//   Needs review (src/desktop/waiting-runs.js). Nothing else continues a run.
// - The desktop's scheduler starts it, once, in a process of its own. That
//   process checks what the run relied on (src/waiting-basis.js) before it
//   opens the saved conversation.
// - A wait that ends any other way makes the run Partial, with its cause.
import { createHash, randomUUID } from "node:crypto";
import { isBotJob } from "./bot-tasks.js";
import { recordDiagnostic } from "./diagnostics.js";
import { causeText, causesText, runAccounts, runCauses, siteName } from "./run-causes.js";
import { markReviewed } from "./run-issues.js";
import { amendRunRecord } from "./run-records.js";
import { updateJobsAsync } from "./schedule.js";
import { sitesWork } from "./sign-in-notices.js";
import { canonicalJson, toolOperationKey } from "./tool-results.js";
import { WAIT_HOURS } from "./sign-in-wait.js";
import { dropEntry, moveEntry, saveEntry, waitingEntries, waitingEntry } from "./waiting-store.js";

const MAX_DONE = 1_000;
const MAX_TIMES = 5;
// How long a run the user continued may take to start, at least.
const START_HOURS = 1;
export const WAITING_OUTCOME = "Paused";
export const digest = value => createHash("sha256").update(canonicalJson(value ?? null)).digest("hex");

// The run's process is told by its argument that it goes on (run-job). An
// older release that gets it finds no such task, and runs nothing.
export const continueArgument = (id, ticket) => `continue:${id}:${ticket}`;
export function readContinueArgument(argument) {
  const [, id, ticket] = /^continue:([^:]+):([a-f0-9-]{36})$/.exec(argument) ?? [];
  return id ? { id, ticket } : null;
}

// --- What a run relied on -------------------------------------------------------

// The bot a task belongs to, or null.
export const ownerJob = (job, jobs) => jobs.find(item => isBotJob(item) && item.id === job.ownerBotId) ?? null;

// What the user can edit about a task. A change of any of it ends the wait.
export const taskBasis = job => digest(["id", "created_at", "ownerBotId", "kind", "name", "prompt", "schedule", "last_day", "workspace", "scope",
  "approval_mode", "notification_mode", "wait_for_sign_in"].map(key => job[key] ?? null));

export const botBasis = bot => digest(bot ? ["id", "created_at", "prompt", "specialty", "contributions", "workspace", "computer", "approval_mode"]
  .map(key => bot[key] ?? null) : null);

export const CHANGED = Object.freeze({
  task: "The task was changed after the run stopped.",
  bot: "The bot’s instructions, folder, browser or permissions were changed after the run stopped.",
  approvals: "The permissions for this task were changed after the run stopped.",
  tools: "A tool the run used was changed or is no longer available.",
  accounts: "An account the run used was signed out or changed.",
});

// --- Whether it can go on -------------------------------------------------------

// Whether the run got past what it waited for. sites: those that showed it a
// page (src/step-causes.js). Who asked in a sign-in prompt may show none of
// its own: a proxy, a frame, a site that only passes on.
export const gotPast = ({ site, page }, sites) => sites.has(page ?? site);

// Whether the task has had another run since. 6.4 and earlier 27.x leave
// last_run_stem alone, but every release sets when the task last ran.
export const ranSince = (entry, job) => job.last_run_stem !== entry.stem || job.last_run_at !== entry.ran;

// Why a wait is over although the user did not continue it, or null. A run
// in progress is not judged: its entry is written before it has ended.
export function waitOver(entry, job, jobs, now = Date.now()) {
  if (job.last_status === "running") return null;
  if (ranSince(entry, job)) return "The task ran again first.";
  if (entry.basis.task !== taskBasis(job)) return CHANGED.task;
  if (entry.basis.bot !== botBasis(ownerJob(job, jobs))) return CHANGED.bot;
  if (entry.state === "queued") return Date.parse(entry.startBy ?? entry.until) > now ? null : "It could not go on in time.";
  if (entry.state === "waiting" && Date.parse(entry.until) <= now) return handedOver(entry) ? "The time to do it ran out." : "The time to sign in ran out.";
  return null;
}

// --- Steps already done ---------------------------------------------------------

// A change the run made before it stopped is never made again: the same call
// is refused in every frame (src/agent/tool-dispatch.js). Only digests are
// kept. A browser step names a control of a page that has closed since, so
// it cannot be matched: the run is told what it did there instead
// (src/browser-steps.js). A command that only looks may run again.
export function createDoneSteps(earlier = []) {
  const before = new Set(earlier);
  const now = new Set();
  const key = tool => digest([tool.name, toolOperationKey(tool)]);
  return {
    note(tool) { if (tool.name !== "browser") now.add(key(tool)); },
    async refuse(tool) {
      if (tool.name === "browser" || !before.has(key(tool)) || await onlyLooks(tool)) return null;
      return { error: "Not executed: this run already did exactly this before it waited for the sign-in, and it is not done twice. " +
        "Its result is earlier in this conversation. To check it, read what it changed.", not_executed: true, already_done: true };
    },
    digests: () => [...new Set([...before, ...now])],
    // Whether nothing is missing. A run without the whole list does not wait.
    complete: () => new Set([...before, ...now]).size <= MAX_DONE,
  };
}

// Whether a shell command is known to change nothing (src/read-only-commands.js).
async function onlyLooks({ name, args }) {
  if (name !== "run_shell" || typeof args?.command !== "string") return false;
  try {
    const { bashReadOnlyProblem, powerShellReadOnlyProblem } = await import("./read-only-commands.js");
    return !await (process.platform === "win32" ? powerShellReadOnlyProblem(args.command) : bashReadOnlyProblem(args.command));
  } catch { return false; }
}

// --- Its texts ------------------------------------------------------------------

const localTime = value => new Date(value).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
// The site wants something else than a sign-in: a check, a code, a review.
const handedOver = entry => entry.cause === "needs_user";
export const waitCause = ({ cause, site, proxy }) => ({ cause: cause ?? "sign_in_needed", site, ...(proxy && { proxy }) });
export const waitedFor = entry => handedOver(entry) ? `This run waited for you at ${entry.site}.` : `This run waited for a sign-in to ${siteName(entry)}.`;
const waitsUntil = entry => `${causeText(waitCause(entry))}. This run waits until `;
const waitingNote = entry => `${waitsUntil(entry)}${localTime(entry.until)}. ` +
  `${handedOver(entry) ? `Do what ${entry.site} asks` : `Sign in to ${siteName(entry)}`} in the bot’s browser, then choose Continue in Needs review.`;

export const waitingReport = (entry, answer) => [waitingNote(entry), answer].filter(Boolean).join("\n\n");
// Without that note, which is its first paragraph.
const answerOf = (entry, reply) => reply.startsWith(waitsUntil(entry)) ? reply.split("\n\n").slice(1).join("\n\n") : reply;

// What the runs left out while this one waited come to, or "".
export function skippedNote({ skipped }) {
  if (!skipped?.count) return "";
  const times = skipped.times.map(localTime).join(", ");
  return `${skipped.count === 1 ? "1 scheduled run was" : `${skipped.count} scheduled runs were`} skipped while this one waited: ${times}` +
    `${skipped.count > skipped.times.length ? ` and ${skipped.count - skipped.times.length} earlier` : ""}.`;
}

export const waitingNotice = (job, entry) => `${causeText(waitCause(entry))}. “${job.name}” waits for you. ` +
  `${handedOver(entry) ? "Do what the site asks" : "Sign in"}, then choose Continue in Needs review.`;

// --- Its steps ------------------------------------------------------------------

// fields: { stem, ran (the task's last_run_at), started, cause, site, origin, proxy, page, profile, session, used, basis,
// done (createDoneSteps), browser (src/browser-steps.js), earlier }.
// previous: the entry this run went on from, when it stopped once more. It
// keeps the time the first wait was given.
export function newEntry(fields, previous, now = Date.now()) {
  const since = new Date(now).toISOString();
  return { ...fields, state: "waiting", ticket: randomUUID(), since,
    started: previous?.started ?? fields.started, until: previous?.until ?? new Date(now + WAIT_HOURS * 3_600_000).toISOString(),
    ...(previous?.skipped && { skipped: previous.skipped }) };
}

export async function startWaiting(job, entry) {
  await saveEntry(job.id, entry);
  recordDiagnostic("scheduled_run_waiting", { job: job.id, phase: "run-job" });
}

// The user was told of the site for a wait that is over: the next run that
// stops there tells them again, unless another one still waits for it.
async function forgetSite({ site, profile = null }) {
  const waits = [...waitingEntries().values()].some(entry => entry.site === site && (entry.profile ?? null) === profile);
  if (!waits) await sitesWork(new Map([[site, Date.now()]]), profile);
}

// The task was deleted, and its records with it.
export async function dropWait(id) {
  const entry = waitingEntry(id);
  await dropEntry(id);
  if (entry) await forgetSite(entry);
}

// Ends a wait nobody continued: the run becomes Partial, for the reason
// given. Resolves its record's path, or null when it had moved on.
export async function endWait(job, entry, reason) {
  if (!await moveEntry(job.id, entry.ticket, ["waiting", "queued"], () => null)) return null;
  await forgetSite(entry);
  const path = amendRunRecord(job, entry.stem, record => ({ outcome: "Partial", finished: new Date().toISOString(),
    reply: [`${causesText(record.causes)} ${reason} The run did not go on.`, skippedNote(entry), answerOf(entry, String(record.reply ?? ""))].filter(Boolean).join("\n\n") }));
  await updateJobsAsync(jobs => jobs.map(current => current.id === job.id && current.last_run_stem === entry.stem && current.last_status === WAITING_OUTCOME
    ? { ...current, last_status: "Partial" } : current));
  recordDiagnostic("scheduled_run_wait_ended", { job: job.id });
  return path;
}

// The user chose Continue. Resolves whether the entry was still waiting. A
// run in progress may hold the scheduler past the time the user was given.
export const queueContinue = async (id, ticket, now = Date.now()) => Boolean(await moveEntry(id, ticket, ["waiting"], entry => ({ ...entry, state: "queued",
  startBy: new Date(Math.max(Date.parse(entry.until), now + START_HOURS * 3_600_000)).toISOString() })));

// The scheduler starts the run now, once. false: something else took it.
export const claimContinue = async (id, ticket) => Boolean(await moveEntry(id, ticket, ["queued"], entry => ({ ...entry, state: "continuing" })));
// Its start could not be claimed on the task: nothing was started.
export const unclaimContinue = (id, ticket) => moveEntry(id, ticket, ["continuing"], ({ opened, ...entry }) => opened ? { ...entry, opened } : { ...entry, state: "waiting" });

// The run's process takes the entry, once: a second process gets null.
export async function openContinue(id, ticket) {
  const before = waitingEntry(id);
  if (before?.ticket !== ticket || before.opened) return null;
  let first = false;
  const entry = await moveEntry(id, ticket, ["continuing"], current => { first = !current.opened; return { ...current, opened: true }; });
  return first ? entry : null;
}

// The run is over, unless it waits again (with a ticket of its own).
export const finishContinue = (id, ticket) => moveEntry(id, ticket, ["continuing"], () => null);

// The report of the part before the wait says that the next one follows: how
// the run went on, or why it did not. So nobody has to look at this one.
export async function markContinued(job, entry, at) {
  try {
    amendRunRecord(job, entry.stem, record => ({ reply: [`${waitedFor(entry)} You chose Continue, and the next report, from ${localTime(at)}, says how it went on.`,
      answerOf(entry, String(record.reply ?? ""))].filter(Boolean).join("\n\n") }));
    await markReviewed(job, entry.stem);
  } catch (error) { recordDiagnostic("scheduled_run_record_failed", { job: job.id, phase: "scheduler", error }); }
}

export const noteSkipped = (id, ticket, slot) => moveEntry(id, ticket, ["waiting", "queued", "continuing"], entry => ({ ...entry,
  skipped: { count: (entry.skipped?.count ?? 0) + 1, times: [...(entry.skipped?.times ?? []), slot].slice(-MAX_TIMES) } }));

// --- Both parts as one run ------------------------------------------------------

const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0;

function joinReviews(first, second) {
  if (!first || !second) return first ?? second;
  const steps = [...(first.steps ?? []), ...(second.steps ?? [])];
  return { ...first, ...second, ...Object.fromEntries(["skipped", "blocked", "denied", "uncertain"].map(key => [key, count(first[key]) + count(second[key])])),
    ...(steps.length && { steps }) };
}

function joinCoverage(first, second) {
  if (!first || !second) return first ?? second;
  return { partial: Boolean(first.partial || second.partial),
    ...Object.fromEntries(["gaps", "artifacts", "changes"].map(key => [key, count(first[key]) + count(second[key])])) };
}

// A gap the first part left stays one, whatever the second part did.
export function joinFacts(earlier, facts) {
  if (!earlier) return facts;
  return { ...facts, causes: runCauses([...facts.causes, ...(earlier.causes ?? [])]), accounts: runAccounts([...(earlier.accounts ?? []), ...facts.accounts]),
    review: joinReviews(earlier.review, facts.review), coverage: joinCoverage(earlier.coverage, facts.coverage),
    approval: facts.approval && { ...facts.approval, refused: count(facts.approval.refused) + count(earlier.refused) } };
}

export function joinChecks(earlier, observed) {
  if (!earlier || !observed) return observed;
  const checks = new Map([...(earlier.checks ?? []), ...observed.checks].map(check => [check.key, check]));
  const joined = { ...observed, problem: observed.problem ?? earlier.problem, checks: [...checks.values()] };
  // What was missing before the wait keeps the strict comparison.
  if (earlier.problem) delete joined.lenient;
  return joined;
}
