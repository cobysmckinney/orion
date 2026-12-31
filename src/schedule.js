// Scheduled tasks: the job store (~/.edith/schedule.json), schedule parsing
// and the model-facing tools. Running jobs lives in scheduler.js.
//
// Schedules, all in local time:
//   "0 8 * * 1-5"          cron: minute hour day-of-month month day-of-week
//   "every 30m" / "every 2h" / "every 1d"
//   "at 2026-09-26 09:00"  once
import { randomUUID } from "node:crypto";
import { hasChosenDirectory, isExistingDirectory, workspaceDirectory } from "./workspace.js";
import { systemFolderKind } from "./start-folder.js";
import { botComputer, checkBotFolder, isManagedFolder, withComputer } from "./bot-computer.js";
import { botKnowledge } from "./bot-knowledge.js";
import { SCHEDULE_PATH } from "./constants.js";
import { readTunables } from "./config.js";
import { machinePolicy, SCHEDULE_BLOCKED } from "./machine-policy.js";
import { defineStore, formatJson } from "./core/store.js";
import { MAX_BOTS, isBotJob, isBotId, ownerOf, scheduledEntries, storedProfiles } from "./bot-tasks.js";
import { packInstructions, recordInstructions, unpackInstructions } from "./bot-instructions.js";
import { checkSpecialty, checkContributions } from "./bot-profile.js";
import { BRIEF_SCOPE, MAIL_AND_CALENDAR, MORNING_BRIEFING, briefFields, isBriefFollowUp, requiredBriefSources, withBriefScope } from "./daily-brief.js";
import { WATCH_KINDS, isReplyWatch } from "./outlook-watch.js";
import { isEventTask, eventLabel, checkEventOptions } from "./event-task.js";
import { checkNotificationMode, recurringTask } from "./task-notifications.js";
export { isBotJob } from "./bot-tasks.js";
import { canWaitForSignIn } from "./sign-in-wait.js";
import { isWaiting } from "./waiting-store.js";
import { oneLine } from "./plain-text.js";
import { JOB_APPROVAL_MODES, RUN_ONCE_LABEL, UNATTENDED_MODE_NOTES, modeName } from "./approval-wording.js";
import { toolDefinition, param } from "./features/tool-definition.js";
import { MAX_PROMPT_CHARS, MAX_NAME_CHARS, ONE_TIME, parseSchedule, nextRunAfter, sameSchedule, scheduleSlot,
  cronWallTime, localScheduleSlot, checkLastDay, eligibleStart } from "./schedule-spec.js";
import { previewSlot } from "./schedule-preview.js";
export { parseSchedule, nextRunAfter, sameSchedule };

const MAX_JOBS = 100;

// The job store, on the store layer (src/core/store.js): a damaged
// schedule.json is set aside as schedule.json.unreadable-<time> and the jobs
// run from its last good copy, schedule.json.bak, so scheduling never stops
// until the user fixes JSON by hand. Without a good copy the damaged file is
// still kept and the list starts empty. Top-level fields this release does
// not know are kept; the file stays { jobs: [...] }, as 6.4 reads it.
// The old scheduler preserves per-job fields but writes only { jobs }.
// Keep a random reference there, never a thread, a prompt or a runnable
// entry. A new save, including a cancellation, invalidates the reference.
const scheduleRefs = Symbol("schedule refs");
const validRef = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const WATCH_LISTS = [...WATCH_KINDS, "event"];
const isWatch = job => isReplyWatch(job) || isEventTask(job);
const bounded = job => job?.last_day !== undefined;
const supplemental = job => isWatch(job) || isBriefFollowUp(job) || bounded(job);

function profileWithoutRef(job, refs) {
  if (!job || typeof job !== "object" || !("schedule_ref" in job)) return job;
  const { schedule_ref: ref, ...profile } = job;
  if (validRef(ref) && isBotId(job.id)) refs.set(job.id, ref);
  return profile;
}

function recoverSiblings(current, previous) {
  // The older writer never produced any of the new sibling lists.
  if (Object.keys(current).length !== 1 || !current.jobs.every(identifiedJob) || current.jobs.some(supplemental)) return;
  const refs = current[scheduleRefs];
  // An unreadable backup does not make an ordinary, intact schedule
  // unavailable. When a reference needs that copy, preserve it for retry.
  let before;
  try { before = previous(); }
  catch (error) { if (refs.size) throw error; return; }
  const lost = before?.jobs.filter(supplemental) ?? [];
  if (!refs.size && !lost.length) return;
  const matches = new Set();
  for (const job of current.jobs) {
    if (!refs.has(job.id) || before?.[scheduleRefs].get(job.id) !== refs.get(job.id) ||
        current.jobs.some(other => other !== job && other.id === job.id)) continue;
    const prior = before.jobs.find(item => item?.id === job.id);
    if (prior && prior.kind === job.kind && prior.created_at === job.created_at && prior.workspace === job.workspace) matches.add(job.id);
  }
  // No verified owner, no import. Never continue an in-flight operation,
  // reinstate a queued run or restore prior authority to check an account.
  const jobs = [...current.jobs];
  let missing = !lost.length;
  // With only standalone bounded tasks there was nowhere to put a
  // schedule_ref. Preserve those records after a legacy { jobs: [] }
  // rewrite, never their permission to run or a pending manual request.
  const standalone = !jobs.length && before?.jobs.every(task => bounded(task) && !task.ownerBotId);
  for (const task of lost) {
    if ((!matches.size && !standalone) || (task.ownerBotId && !matches.has(task.ownerBotId)) ||
        jobs.some(item => item.id === task.id) || task.child_pid || task.last_status === "running") {
      missing = true;
      continue;
    }
    const { run_now_at, waiting_for_network, pause_after_run, ...entry } = task;
    const done = isReplyWatch(task) ? task[task.kind].closed : task.disabled_reason === "completed" || task.disabled_reason === "ended";
    jobs.push({ ...entry, enabled: false, next_run_at: null,
      ...(!done && { disabled_reason: "paused", recovered_paused: true }),
      ...(isWatch(task) && { watch_revision: randomUUID() }) });
  }
  return { jobs, ...(missing && { schedule_interrupted: randomUUID() }) };
}

// Ending never removes a task or interrupts its current run. Latch the
// decision even if the computer later moves back across the date line.
export function endIfPast(job, now) {
  if (!bounded(job)) return job;
  const manual = job.enabled && isRunNow(job);
  const slot = job.enabled && !manual ? Date.parse(job.next_run_at) : now;
  if (job.disabled_reason !== "ended" && eligibleStart(job.last_day, slot, now)) return job;
  if (job.disabled_reason === "ended" && !job.waiting_for_network &&
      (manual ? job.pause_after_run : !job.enabled && !job.next_run_at)) return job;
  const { waiting_for_network, run_now_at, pause_after_run, recovered_paused, ...rest } = job;
  return { ...rest, enabled: manual, disabled_reason: "ended", next_run_at: manual ? run_now_at : null,
    ...(manual && { run_now_at, pause_after_run: true }) };
}

function reconcileSchedule(current, previous) {
  const recovered = recoverSiblings(current, previous);
  const schedule = recovered ?? current;
  if (!schedule.jobs.some(bounded)) return recovered;
  const now = Date.now();
  const jobs = schedule.jobs.map(job => endIfPast(job, now));
  if (sameJobs(schedule.jobs, jobs)) return recovered;
  // The store rechecks both copies before persisting a repair on a read.
  if (!recovered) previous();
  return { ...schedule, jobs };
}

function parseScheduleFile(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.jobs)) throw new Error("Not a scheduled tasks file.");
  const { jobs: profiles, ...rest } = data;
  // Bind legacy starters before an edit can replace their old prompt. The
  // next ordinary store update persists the scope without a migration write.
  const refs = new Map();
  const jobs = scheduledEntries(profiles.map(job => profileWithoutRef(job, refs))).map(unpackInstructions).map(withBriefScope);
  if (jobs.some(bounded)) throw new Error("A task with a last day must be stored separately.");
  // Earlier readers ignore the sibling lists. They must never interpret
  // a watch as an agent task or run a follow-up without its read-only guard.
  const ids = new Set(jobs.map(job => job?.id));
  const limited = rest.boundedTasks;
  delete rest.boundedTasks;
  if (limited !== undefined) {
    if (!Array.isArray(limited)) throw new Error("Invalid tasks with a last day.");
    for (const task of limited) {
      if (!isBotId(task?.id) || ids.has(task.id) || !recurringTask(task) || isBriefFollowUp(task) ||
          typeof task.prompt !== "string" || (task.ownerBotId !== undefined && !isBotId(task.ownerBotId))) {
        throw new Error("Invalid task with a last day.");
      }
      checkLastDay(task.last_day, parseSchedule(task.schedule));
      ids.add(task.id);
      const owner = task.ownerBotId && jobs.find(job => isBotJob(job) && job.id === task.ownerBotId);
      if (task.ownerBotId && !owner) continue;
      jobs.push(withBriefScope(owner ? { ...task, workspace: owner.workspace } : task));
    }
  }
  const followUps = rest.briefFollowUps;
  delete rest.briefFollowUps;
  if (followUps !== undefined) {
    if (!Array.isArray(followUps)) throw new Error("Invalid brief follow-ups.");
    for (const task of followUps) {
      if (!isBotId(task?.id) || ids.has(task.id) || task.kind !== undefined || !isBriefFollowUp(task) || bounded(task) ||
          typeof task.prompt !== "string" || typeof task.schedule !== "string" ||
          (task.ownerBotId !== undefined && !isBotId(task.ownerBotId))) throw new Error("Invalid brief follow-up.");
      ids.add(task.id);
      const owner = task.ownerBotId && jobs.find(job => isBotJob(job) && job.id === task.ownerBotId);
      if (task.ownerBotId && !owner) continue;
      jobs.push(withBriefScope(owner ? { ...task, workspace: owner.workspace } : task));
    }
  }
  for (const kind of WATCH_LISTS) {
    const key = kind + "Watches";
    const watches = rest[key] === undefined ? [] : rest[key];
    delete rest[key];
    if (!Array.isArray(watches)) throw new Error("Invalid watches.");
    for (const watch of watches) {
      if (!isBotId(watch?.id) || ids.has(watch.id) || watch.kind !== kind || !watch[kind] || bounded(watch) ||
          typeof watch[kind] !== "object" || Array.isArray(watch[kind]) ||
          (watch.ownerBotId != null && !isBotId(watch.ownerBotId))) throw new Error("Invalid watch.");
      ids.add(watch.id);
      const owner = watch.ownerBotId && jobs.find(job => isBotJob(job) && job.id === watch.ownerBotId);
      if (watch.ownerBotId && !owner) continue;
      jobs.push(owner ? { ...watch, workspace: owner.workspace } : watch);
    }
  }
  return { ...rest, jobs: jobs.map(localJobTime), [scheduleRefs]: refs };
}

function formatSchedule(data) {
  const ordinary = data.jobs.filter(job => !supplemental(job));
  const stored = { ...data, jobs: storedProfiles(ordinary.map(storedJobTime)).map(packInstructions) };
  const limited = data.jobs.filter(bounded);
  if (limited.length) stored.boundedTasks = limited.map(storedJobTime);
  const followUps = data.jobs.filter(isBriefFollowUp);
  if (followUps.length) stored.briefFollowUps = followUps.map(storedJobTime);
  for (const kind of WATCH_LISTS) {
    const watches = data.jobs.filter(job => job.kind === kind);
    if (watches.length) stored[kind + "Watches"] = watches;
  }
  if (ordinary.length !== data.jobs.length) {
    const ref = randomUUID();
    stored.jobs = stored.jobs.map(job => ({ ...job, schedule_ref: ref }));
  }
  return formatJson(stored);
}

// An automatic cron slot follows the local calendar. A manual run, interval
// or one-off keeps its instant. A bad schedule is dealt with when due, not
// mistaken for a damaged file just because the clock changed.
function calendarSchedule(job) {
  if (!job?.enabled || typeof job.next_run_at !== "string" || !job.next_run_at || typeof job.schedule !== "string" || isRunNow(job)) return null;
  try {
    const schedule = parseSchedule(job.schedule);
    return schedule.kind === "cron" ? schedule : null;
  } catch { return null; }
}

// The UTC slot stays readable by earlier releases. Bind its optional local
// minute to that exact slot in case an earlier writer only changes the UTC
// time. The extra field belongs to the file, not the tools or job views.
function storedJobTime(job) {
  const schedule = calendarSchedule(job);
  const wall = schedule && cronWallTime(schedule, Date.parse(job.next_run_at));
  return wall === null ? job : { ...job, next_run_clock: { at: job.next_run_at, wall } };
}

function localJobTime(job) {
  const schedule = calendarSchedule(job);
  if (!schedule && !job?.next_run_clock) return job;
  const { next_run_clock: clock, ...entry } = job;
  if (!schedule) return entry;
  const at = Date.parse(job.next_run_at);
  const next = localScheduleSlot(schedule, at, { wall: clock?.at === job.next_run_at ? clock.wall : null,
    lastRunAt: job.last_run_at, createdAt: job.created_at });
  if (next === at || !Number.isFinite(next)) return entry;
  // Neither an old network wait nor a stale manual mark names this slot.
  delete entry.waiting_for_network;
  delete entry.run_now_at;
  return { ...entry, next_run_at: new Date(next).toISOString() };
}

const identifiedJob = (job) => job && typeof job.id === "string";

// Local reads can still show the identifiable tasks in a partial list.
// Importing it over an intact schedule would silently lose the rest.
export function checkScheduleImport(text) {
  if (!parseScheduleFile(text).jobs.every(identifiedJob)) throw new Error("Incomplete scheduled tasks file.");
}

// Only process registrations belong to the source computer. Keep a running
// claim (including a watch's check marker) so ordinary scheduler recovery
// can find an already saved report or record an interruption, never replay it.
// Work on the transfer's raw JSON to preserve fields from other versions.
export function detachScheduleProcesses(data) {
  let changed = false;
  function detach(job) {
    if (!job || typeof job !== "object") return;
    for (const field of ["child_pid", "child_started", "child_identity"]) {
      if (!Object.hasOwn(job, field)) continue;
      delete job[field];
      changed = true;
    }
    // A stale one-off slot must not become due again after recovery.
    // Run now can leave a separate, later appointment intact.
    if (job.last_status === "running" && typeof job.next_run_at === "string" && typeof job.schedule === "string" &&
        ONE_TIME.test(job.schedule.trim().replace(/\s+/g, " ")) &&
        !(typeof job.last_run_at === "string" && Date.parse(job.next_run_at) > Date.parse(job.last_run_at))) {
      job.next_run_at = null;
      if (!isBotJob(job)) Object.assign(job, { enabled: false, disabled_reason: "completed" });
      changed = true;
    }
  }
  if (Array.isArray(data?.jobs)) for (const job of data.jobs) {
    detach(job);
    if (isBotJob(job) && Array.isArray(job.bot_tasks)) job.bot_tasks.forEach(detach);
  }
  for (const list of ["boundedTasks", "briefFollowUps", ...WATCH_LISTS.map(kind => kind + "Watches")]) {
    if (Array.isArray(data?.[list])) data[list].forEach(detach);
  }
  return changed;
}

// How many tasks and bots in a schedule file would start by themselves: on,
// with a next run. A transfer counts them before and after a move.
export function activeTaskCount(text, now = Date.now()) {
  const data = JSON.parse(text);
  detachScheduleProcesses(data);
  return parseScheduleFile(JSON.stringify(data)).jobs.map(job => endIfPast(job, now)).filter(job => job?.enabled && job.next_run_at).length;
}

const scheduleStores = new Map();
function scheduleStore(path) {
  let store = scheduleStores.get(path);
  if (!store) {
    store = defineStore({ name: "schedule", path, parse: parseScheduleFile, format: formatSchedule, reconcile: reconcileSchedule, empty: () => ({ jobs: [] }) });
    scheduleStores.set(path, store);
  }
  return store;
}

// Reads the store's value. A missing file means no jobs; a damaged one is
// dealt with by the store layer. A file that cannot be read at all (held by
// antivirus) throws, so a read-modify-write never replaces the stored jobs
// with an empty list.
export function readJobs(path = SCHEDULE_PATH) {
  try { return scheduleStore(path).read().jobs.filter(identifiedJob); }
  catch (error) { throw new Error(`Could not read scheduled tasks (${error.code ?? "read failed"}); they were left unchanged.`, { cause: error }); }
}

// Before discarding a saved run or detaching a bot, require positive
// evidence that its job is gone. A fallback or partial list cannot give it.
export function intactJobs(path = SCHEDULE_PATH) {
  try {
    const { value, intact } = scheduleStore(path).check();
    if (intact && value.jobs.every(identifiedJob)) return value.jobs;
  } catch { /* keep the binding until the schedule can be read */ }
  return null;
}

export function jobIdsForPruning(path = SCHEDULE_PATH) {
  const jobs = intactJobs(path);
  return jobs && new Set(jobs.map(job => job.id));
}

// Read-modify-write in one step; `change` returns the new job list. The
// scheduler, the desktop and terminal sessions all change the store, so the
// step holds the store's lock: a change made meanwhile by another process is
// never written over. `change` must be synchronous and not update jobs itself.
// A change that keeps every job as it was writes nothing.
export function updateJobs(change, path = SCHEDULE_PATH) {
  const result = {};
  try { scheduleStore(path).update(jobsChange(change, result)); }
  catch (error) { throw scheduleWriteError(error); }
  return result.jobs;
}

// updateJobs for the desktop's main process: waiting for the lock a run or
// the scheduler holds never holds up the window (#915).
export async function updateJobsAsync(change, path = SCHEDULE_PATH) {
  const result = {};
  try { await scheduleStore(path).updateAsync(jobsChange(change, result)); }
  catch (error) { throw scheduleWriteError(error); }
  return result.jobs;
}

// The store change for updateJobs; result.jobs gets the new list.
function jobsChange(change, result) {
  return (stored) => {
    const jobs = stored.jobs.filter(identifiedJob);
    result.jobs = change(jobs);
    if (sameJobs(jobs, result.jobs)) return undefined;
    // Both profile edits and the schedule controls can resume a bot.
    // Neither should revive work from before its pause.
    const profiles = new Map(jobs.filter(isBotJob).map(job => [job.id, job]));
    for (const job of result.jobs) {
      const before = profiles.get(job.id);
      if (!before || !isBotJob(job) || before === job || !job.enabled) continue;
      if (!before.enabled || (jobRunMode(before) !== "auto" && jobRunMode(job) === "auto")) job.automatic_resume = randomUUID();
    }
    return { ...stored, jobs: result.jobs };
  };
}

// A damaged file that could not be set aside is never written over.
function scheduleWriteError(error) {
  return error.code === "ESTORE" ? new Error("The scheduled tasks file could not be read or set aside; it was left unchanged.", { cause: error }) : error;
}

// The writers below come in two forms: the plain one for the scheduler, the
// terminal and tools, and *Async for the desktop's main process (#915). Each
// builds a plan, { change, result }: change is updateJobs's, and result()
// gives what the writer returns once the change ran, or throws when the job
// was not there.
function writeJobs(plan, path) {
  updateJobs(plan.change, path);
  return plan.result();
}

async function writeJobsAsync(plan, path) {
  await updateJobsAsync(plan.change, path);
  return plan.result();
}

// result() for a change that sets `found.job`: the job, or "No scheduled task".
const foundJob = (found, id) => () => {
  if (!found.job) throw new Error(`No scheduled task with id ${id}.`);
  return found.job;
};

// Keep interruption and damage independent. An older damaged copy may
// already have been dismissed when a watch needs to be set up again.
export function scheduleFileNotice(path = SCHEDULE_PATH) {
  const store = scheduleStore(path);
  const ref = store.read().schedule_interrupted;
  const newest = store.keptCopies().at(-1);
  const damage = newest ? { kept: newest.name, at: newest.at } : null;
  return validRef(ref) ? { kept: ref, interrupted: true, ...(damage && { damage }) } : damage;
}

const sameJobs = (before, after) => before.length === after.length && before.every((job, index) => job === after[index]);

// A job's name as stored: one line of at most MAX_NAME_CHARS. Throws
// emptyMessage when nothing is left. Scheduled tasks and bots (updateBot,
// src/bots.js) both name their jobs through this.
export function checkJobName(value, emptyMessage = "name is required.") {
  const name = typeof value === "string" ? oneLine(value, MAX_NAME_CHARS) : "";
  if (!name) throw new Error(emptyMessage);
  return name;
}

// A job's instruction as stored, trimmed: 1 to max characters before
// trimming. field names it in the error ("prompt", or a bot's "mission").
export function checkJobPrompt(value, { field = "prompt", max = MAX_PROMPT_CHARS } = {}) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${field} must be 1-${max} characters.`);
  return value.trim();
}

// Earlier versions could mark an unattended task as restricted. Keep the
// field, including through edits, so it cannot gain new permissions.
export function checkJobApprovalMode(value) {
  if (!JOB_APPROVAL_MODES.includes(value)) throw new Error(`approval mode must be ${JOB_APPROVAL_MODES.join(" or ")}.`);
  return value;
}

// The job's own mode, or null when it has none (saved before 27.1).
export const jobApprovalMode = (job) => (!isDirectKind(job?.kind) && JOB_APPROVAL_MODES.includes(job?.approval_mode) ? job.approval_mode : null);

// Direct jobs run no model. A job saved before this field existed has
// always run autonomously. An unknown origin must not grant permissions.
export function jobRunMode(job) {
  if (isDirectKind(job?.kind) || (isEventTask(job) && job.event?.action !== "run")) return null;
  if (isEventTask(job)) return jobApprovalMode(job) ?? "ask";
  return job?.approval_mode === undefined ? "auto" : jobApprovalMode(job) ?? "ask";
}

export const jobModeFromChat = (chatMode) => (chatMode === "auto" ? "auto" : "ask");

// What the approval for a new job from a chat (schedule_task, bot_create)
// shows: its name, when it runs, the mode its runs will work in (the chat's,
// jobModeFromChat) and its instruction. The user's view only; the model
// never reads it. A definition's approvalDetail (src/agent/tool-dispatch.js).
export function newJobApproval({ name, schedule, instruction, specialty, timing = [], mode }, context = {}) {
  mode ??= jobModeFromChat(context.approvalMode?.());
  const when = typeof schedule === "string" && schedule.trim() ? oneLine(schedule, 120) : "only when it is run";
  return { approval_text: [`Name: ${oneLine(String(name ?? ""), MAX_NAME_CHARS)}`,
    ...(specialty ? [`Specialty shared with all bots: ${specialty}`] : []), `When: ${when}`, ...timing,
    `Unattended runs: ${modeName(mode)}. ${UNATTENDED_MODE_NOTES[mode]}`, "", String(instruction ?? "").slice(0, MAX_PROMPT_CHARS)].join("\n") };
}

// The timing facts used in both the task editor and a chat review.
export function taskTiming(job, now, suspended) {
  return { enabled: job.enabled, nextRunAt: suspended ? null : job.next_run_at, lastRunAt: job.last_run_at,
    ...(bounded(job) && { lastDay: job.last_day, ended: job.disabled_reason === "ended" }),
    ...(!suspended && isRunNow(job) && { runNow: true, pauseAfterRun: Boolean(job.pause_after_run) }),
    ...(oneOffRan(job, now) && { completedOneOff: true }) };
}

function taskPreview(schedule, job, lastDay, now, review) {
  if (job && (job.kind !== undefined || isBriefFollowUp(job))) throw new Error("Last day is for repeating tasks only.");
  const item = job ? { ...taskTiming(job, now, machinePolicy().disableScheduledRuns),
    id: job.id, schedule: job.schedule, createdAt: job.created_at } : null;
  const plan = previewSlot(schedule, item, now, lastDay);
  if (review !== undefined && review !== plan.review) throw new Error("The schedule changed. Review a fresh preview before saving.");
  return plan;
}

// A task asked for in a chat whose user chose to work in a system folder
// stays there without asking again (src/saved-folder.js). A bot's chat may be
// in one nobody chose: its bot's.
const chosenSystemFolder = (folder) => folder === workspaceDirectory() && hasChosenDirectory() &&
  botKnowledge().id === null && systemFolderKind(folder) !== null;

// kind "bot" jobs are persistent task bots (src/bots.js): `prompt` is the
// bot's mission, and their schedule is optional (null: runs on demand).
// An "event" checks for matches before it can run the approved response.
// Any other kind is a direct job kind a feature declares (jobKinds in
// src/features/index.js): the scheduler runs it with no model. Its options,
// validated by that feature, are passed and stored under the kind's own name
// (fields[kind]), and `prompt` describes them.
function createJob(fields, now = Date.now()) {
  const { name, schedule, prompt, workspace = workspaceDirectory(), kind, approvalMode } = fields;
  const title = checkJobName(name);
  const instruction = checkJobPrompt(prompt);
  const specialty = kind === "bot" && fields.specialty !== undefined ? checkSpecialty(fields.specialty) : "";
  const contributions = kind === "bot" && fields.contributions !== undefined ? checkContributions(fields.contributions) : undefined;
  if (kind !== undefined && (typeof kind !== "string" || !JOB_KIND.test(kind) || JOB_FIELDS.has(kind))) throw new Error(`Unknown job kind ${kind}.`);
  const options = isDirectKind(kind) || isEventTask(fields) ? fields[kind] : undefined;
  if (isDirectKind(kind) && (!options || typeof options !== "object" || Array.isArray(options))) throw new Error(`Jobs of kind ${kind} need their options.`);
  if (isDirectKind(kind) && approvalMode !== undefined) throw new Error(`Jobs of kind ${kind} run without a model and have no approval mode.`);
  const hasSources = fields.briefSource !== undefined || fields.requiredSources !== undefined;
  const scoped = fields.scope !== undefined || hasSources;
  const followUp = isBriefFollowUp(fields) && !hasSources && kind === undefined;
  if (scoped && !followUp && (fields.scope !== BRIEF_SCOPE || isDirectKind(kind) || isEventTask(fields))) throw new Error("Invalid scheduled task scope.");
  if (isEventTask(fields)) {
    const event = checkEventOptions(options);
    if (schedule !== `every ${event.minutes}m` || (event.action === "run") !== (approvalMode !== undefined)) {
      throw new Error("Invalid event trigger.");
    }
  }
  const brief = scoped && !followUp ? briefFields(fields.briefSource, fields.requiredSources) : null;
  const mode = approvalMode === undefined ? undefined : checkJobApprovalMode(approvalMode);
  const parsed = kind === "bot" && isOnDemand(schedule) ? null : parseSchedule(schedule);
  if (fields.lastDay !== undefined) {
    if (kind || followUp) throw new Error("Last day is for repeating tasks only.");
    checkLastDay(fields.lastDay, parsed);
  }
  if (fields.notificationMode !== undefined && (kind !== undefined || parsed.kind === "once")) {
    throw new Error("Notification choices apply to recurring tasks.");
  }
  if (fields.waitForSignIn !== undefined) checkWaitChoice(fields.waitForSignIn, fields);
  const next = parsed ? nextRunAfter(parsed, now) : null;
  if (parsed && !next) throw new Error("That schedule never runs in the future.");
  const enabled = fields.enabled !== false;
  return withBriefScope({
    id: randomUUID().slice(0, 8), name: title, ...(kind ? { kind } : {}), ...(options ? { [kind]: options } : {}),
    ...(isEventTask(fields) && { watch_revision: randomUUID() }),
    ...(specialty && { specialty }), ...(contributions && { contributions }),
    ...(brief && { scope: brief.scope, briefSource: brief.briefSource, requiredSources: brief.requiredSources }),
    ...(followUp && { scope: fields.scope }),
    ...(fields.notificationMode !== undefined && { notification_mode: checkNotificationMode(fields.notificationMode) }),
    ...(fields.waitForSignIn && { wait_for_sign_in: true }),
    schedule: parsed ? parsed.spec : null, ...(fields.lastDay && { last_day: fields.lastDay }),
    prompt: instruction, workspace, ...(chosenSystemFolder(workspace) && { system_folder_ok: workspace }), ...(mode ? { approval_mode: mode } : {}),
    // Desktop control is gone (27.1); the field stays false so 6.4 reads the job as it wrote them.
    allow_computer: false, enabled, created_at: new Date(now).toISOString(),
    ...(!enabled && kind !== "bot" && { disabled_reason: "paused" }),
    next_run_at: enabled && next ? new Date(isReplyWatch(fields) ? Math.min(next, options.deadline) : next).toISOString() : null,
    last_run_at: null, last_status: null, runs: 0,
  });
}

// Whether a run waits when a site needs the user to sign in (#1609,
// src/waiting-runs.js). Older releases keep the field and run as before.
function checkWaitChoice(value, job) {
  if (typeof value !== "boolean") throw new Error("Invalid choice for waiting for a sign-in.");
  if (value && !canWaitForSignIn(job)) throw new Error("This kind of task can’t wait for a sign-in.");
}

// A job kind: "bot", "event" or a feature's direct job kind. Its options
// are stored under its name, so it is never one of a job's own fields.
const JOB_KIND = /^[a-z][a-z0-9-]{0,31}$/;
const JOB_FIELDS = new Set(["id", "name", "kind", "schedule", "prompt", "specialty", "contributions", "scope", "workspace", "enabled", "runs", "continuity"]);
const isDirectKind = (kind) => kind !== undefined && kind !== "bot" && kind !== "event";

// No schedule: a bot that runs only when asked.
export function isOnDemand(schedule) {
  if (schedule === undefined || schedule === null) return true;
  return typeof schedule === "string" && ["", "manual", "on demand", "on-demand"].includes(schedule.trim().toLowerCase());
}

// Creating a profile and promoting a task must check the same limit under
// the schedule lock, including when two windows save at once.
function checkBotLimit(jobs, max = MAX_BOTS) {
  if (jobs.filter(isBotJob).length >= max) throw new Error(`At most ${max} bots.`);
}

// Finished one-offs keep their ids and reports without reserving a slot.
// Count under the schedule lock, including paused tasks and bot profiles.
function checkJobLimit(jobs, added, now = Date.now()) {
  if (jobs.length + added <= MAX_JOBS) return;
  const reserved = jobs.filter(job => !oneOffRan(job, now)).length;
  if (reserved + added > MAX_JOBS) throw new Error(`At most ${MAX_JOBS} scheduled tasks.`);
}

function addJobPlan(fields, check) {
  const job = createJob(fields);
  // Validate a starter task before creating the folder. Store both records
  // in one change so a failed schedule never leaves a half-created bot.
  const first = isBotJob(job) && fields.firstTask;
  const task = first ? createJob({ name: first.name, schedule: first.schedule, prompt: first.prompt,
    approvalMode: first.approvalMode, scope: first.scope, briefSource: first.briefSource, requiredSources: first.requiredSources,
    notificationMode: first.notificationMode, waitForSignIn: first.waitForSignIn, lastDay: first.lastDay, workspace: job.workspace, enabled: first.enabled }) : null;
  let existing;
  // An absent field keeps legacy behavior. Null withholds outreach even
  // while a manual run or a separately requested schedule enables the bot.
  if (fields.workMode === "manual" || fields.workMode === "messages") {
    const messages = fields.workMode === "messages";
    if (!isBotJob(job) || job.enabled !== messages || job.approval_mode !== "ask" || job.schedule || task) throw new Error("Invalid on-demand bot.");
    job.outreach_since = messages ? job.created_at : null;
  }
  if (fields.starter === MORNING_BRIEFING) {
    if (job.enabled || job.schedule || task?.enabled !== false || task.scope !== BRIEF_SCOPE) throw new Error("Invalid paused briefing.");
    job.starter = task.starter = MORNING_BRIEFING;
  }
  return {
    change: (jobs) => {
      const limited = task ?? job;
      if (bounded(limited)) {
        const plan = taskPreview(limited.schedule, null, limited.last_day, Date.now(), (first || fields).timingReview);
        limited.next_run_at = new Date(plan.first).toISOString();
      }
      check?.(jobs);
      // Reopening or retrying a starter must never replace the user's
      // edits, even if two windows confirmed before either saw the bot.
      if (job.starter) {
        existing = jobs.find(item => isBotJob(item) && item.starter === job.starter);
        if (existing) return jobs;
      }
      checkJobLimit(jobs, task ? 2 : 1);
      if (job.id === task?.id || jobs.some(item => item.id === job.id || item.id === task?.id)) throw new Error("Could not assign a unique task id. Try again.");
      if (isBotJob(job)) {
        checkBotLimit(jobs);
        if (fields.instructionSource) recordInstructions(job, null, fields.instructionSource);
        if (fields.computer !== undefined) Object.assign(job, withComputer(job, fields.computer));
        if (task) return [...jobs, job, { ...task, ownerBotId: job.id, workspace: job.workspace }];
      }
      if (fields.botId != null) {
        const owner = jobs.find(item => isBotJob(item) && item.id === fields.botId);
        if (!owner || !isBotId(owner.id) || (job.kind !== undefined && !isWatch(job))) throw new Error("Choose an existing bot for this task.");
        job.ownerBotId = owner.id;
        job.workspace = owner.workspace;
      }
      return [...jobs, job];
    },
    result: () => existing ? { ...existing, reopened: true } : job,
  };
}

export function addJob(fields, path = SCHEDULE_PATH) {
  return writeJobs(addJobPlan(fields), path);
}

export async function addJobAsync(fields, path = SCHEDULE_PATH, check) {
  return writeJobsAsync(addJobPlan(fields, check), path);
}

export function findJob(id, path = SCHEDULE_PATH) {
  return readJobs(path).find((job) => job.id === id) ?? null;
}

// Check the same working folder at launch and when claiming an event.
// Under the schedule lock use the owner's profile from that very update.
export function jobWorkspaceMissing(job, jobs) {
  try {
    const owner = job.ownerBotId ? (jobs ?? readJobs()).find(entry => entry.id === job.ownerBotId) : job;
    if (job.ownerBotId && (!isBotJob(owner) || job.workspace !== owner.workspace)) return true;
    const folder = isBotJob(owner) && botComputer(owner).folder;
    if (folder || (ownerOf(job) && job.workspace && isManagedFolder(job.workspace))) {
      checkBotFolder(folder || job.workspace);
      return false;
    }
    return Boolean(job.workspace) && !isExistingDirectory(job.workspace);
  } catch { return true; }
}

function removeJobPlan(id, check) {
  const found = { job: null };
  // Remove the profile and its tasks atomically. The scheduler then stops
  // their processes and clears their run records, just as for one task.
  const change = jobs => {
    const removed = jobs.find(job => job.id === id);
    if (!removed) return jobs;
    check?.(jobs, removed);
    const tasks = isBotJob(removed) ? jobs.filter(job => job.ownerBotId === id) : [];
    found.job = tasks.length ? { ...removed, removedTasks: tasks } : removed;
    return jobs.filter(job => job !== removed && !tasks.includes(job));
  };
  return { change, result: foundJob(found, id) };
}

export function removeJob(id, path = SCHEDULE_PATH, check) {
  return writeJobs(removeJobPlan(id, check), path);
}

export async function removeJobAsync(id, path = SCHEDULE_PATH, check) {
  return writeJobsAsync(removeJobPlan(id, check), path);
}

// Whether the job is off because its one-off run is behind it: the scheduler
// turned it off as that run started (markStarted in src/scheduler.js). A task
// the user paused may have an earlier Run now or a run of a previous schedule.
export function oneOffRan(job, now = Date.now()) {
  if (isBotJob(job) || !job.last_run_at || job.disabled_reason === "paused") return false;
  // Run now temporarily enables a stopped task. A completed one-off
  // stays completed through that extra run unless it gets a new schedule.
  if (job.enabled && !(job.disabled_reason === "completed" && job.pause_after_run && isRunNow(job))) return false;
  try {
    const schedule = parseSchedule(job.schedule);
    if (schedule.kind !== "once") return false;
    // A recorded completion survives time zone changes. For older jobs an
    // earlier Run now is not evidence that this slot was consumed.
    if (job.disabled_reason === "completed") return true;
    return schedule.at <= now && Date.parse(job.last_run_at) >= schedule.at;
  } catch { return false; }
}

// Changes a scheduled task in place: its id, run count and run history stay.
// changes: { name?, schedule?, lastDay?, prompt?, approvalMode? }, checked as on
// creation; approvalMode comes from the Bots page only, never from a tool. A
// direct job kind takes only name and schedule (what it runs is its
// options). Only a real schedule change moves the next run, so renaming a
// task does not push it out and a queued Run now survives; the same schedule
// spelled another way is not a change, and stays as it was written
// (sameSchedule). Bots are changed through updateBot (src/bots.js).
export function updateJob(id, changes = {}, path = SCHEDULE_PATH, now) {
  return writeJobs(updateJobPlan(id, changes, now), path);
}

export async function updateJobAsync(id, changes = {}, path = SCHEDULE_PATH, now) {
  return writeJobsAsync(updateJobPlan(id, changes, now), path);
}

function updateJobPlan(id, changes, at) {
  const found = { job: null };
  const change = (jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    if (isBotJob(job)) throw new Error(`${id} is a bot; change it with bot_update.`);
    if (isEventTask(job)) throw new Error("Create a new trigger to change the event or response.");
    if (isReplyWatch(job)) throw new Error("Create a new watch to change the thread, timing or alert.");
    // The task that will run must still be the one the user approved,
    // even if another writer got the schedule lock first.
    if (changes.reviewedJob && ["id", "created_at", "ownerBotId", "workspace", "name", "prompt", "schedule",
      "scope", "briefSource", "approval_mode"].some(key => changes.reviewedJob[key] !== job[key])) {
      throw new Error("The task changed. Review a fresh preview before saving.");
    }
    const now = at ?? Date.now();
    const next = { ...job };
    if (changes.name !== undefined) next.name = checkJobName(changes.name);
    if (changes.prompt !== undefined && !isDirectKind(job.kind)) next.prompt = checkJobPrompt(changes.prompt);
    if (job.scope === BRIEF_SCOPE && (changes.briefSource !== undefined || changes.requiredSources !== undefined)) {
      const brief = briefFields(changes.briefSource === undefined ? job.briefSource : changes.briefSource,
        changes.requiredSources === undefined ? job.requiredSources : changes.requiredSources);
      if (job.starter === MORNING_BRIEFING && brief.requiredSources !== MAIL_AND_CALENDAR) {
        throw new Error("Morning briefing checks both mail and calendar.");
      }
      next.briefSource = brief.briefSource;
      next.requiredSources = brief.requiredSources;
    }
    if (changes.approvalMode !== undefined && !isDirectKind(job.kind)) next.approval_mode = checkJobApprovalMode(changes.approvalMode);
    if (changes.schedule !== undefined || changes.lastDay !== undefined) {
      const parsed = parseSchedule(changes.schedule === undefined ? job.schedule : changes.schedule);
      const lastDay = changes.lastDay === undefined ? job.last_day : changes.lastDay;
      const plan = bounded(job) || changes.lastDay !== undefined
        ? taskPreview(parsed.spec, job, lastDay, now, changes.timingReview) : null;
      if (plan?.restarting && !changes.timingReview) throw new Error("Review a fresh schedule preview before restarting this task.");
      if (lastDay === null) delete next.last_day;
      else if (lastDay !== undefined) next.last_day = lastDay;
      if (!sameSchedule(parsed.spec, job.schedule) || plan?.restarting) {
        const slot = plan?.first ?? scheduleSlot(parsed, now, job.last_run_at);
        if (!slot) throw new Error("That schedule never runs in the future.");
        next.schedule = parsed.spec;
        // A one-off that has had its run was turned off by the scheduler, not
        // paused by the user: a new schedule puts it back on (#675).
        const completed = oneOffRan(job, now);
        if (completed) checkJobLimit(jobs, 1, now);
        if (completed || plan?.restarting) {
          next.enabled = true;
          delete next.disabled_reason;
          delete next.pause_after_run;
        }
        // A queued run (Run now) is kept; otherwise the next run follows the
        // new schedule. A paused task stays paused.
        if (!isRunNow(job)) {
          next.next_run_at = next.enabled ? new Date(slot).toISOString() : null;
          delete next.waiting_for_network;
        }
      }
    }
    if (changes.notificationMode !== undefined) {
      if (!recurringTask(next)) throw new Error("Notification choices apply to recurring tasks.");
      next.notification_mode = checkNotificationMode(changes.notificationMode);
    }
    if (changes.waitForSignIn !== undefined) {
      checkWaitChoice(changes.waitForSignIn, job);
      if (changes.waitForSignIn) next.wait_for_sign_in = true;
      else delete next.wait_for_sign_in;
    }
    // A different source needs its own setup review. Editing an expired
    // one-off must not reactivate a paused starter behind that review.
    if (job.starter === MORNING_BRIEFING && (job.briefSource !== next.briefSource || !job.enabled)) {
      next.enabled = false;
      next.next_run_at = null;
      next.disabled_reason = "paused";
      delete next.run_now_at;
      delete next.pause_after_run;
    }
    if (!recurringTask(next)) delete next.notification_mode;
    if (job.notification_mode !== next.notification_mode && next.continuity?.digest) {
      const { digest, ...history } = next.continuity;
      next.continuity = history;
    }
    // A renamed task keeps its observations. Never reuse checkpoints after
    // an instruction, account source or task type changes, even if reverted.
    if (job.prompt !== next.prompt || job.briefSource !== next.briefSource ||
        requiredBriefSources(job) !== requiredBriefSources(next) || recurringTask(next) !== recurringTask(job)) {
      delete next.continuity;
      next.history_generation = randomUUID();
    }
    found.job = withBriefScope(next);
    return found.job;
  });
  return { change, result: foundJob(found, id) };
}

// Turns a scheduled task into a bot (src/bots.js): the same job record with
// kind "bot", so its id, run count, run records and saved runs carry over.
// Direct jobs run without a model and cannot become bots.
export function convertJobToBot(id, { maxBots = MAX_BOTS } = {}, path = SCHEDULE_PATH) {
  return writeJobs(convertJobPlan(id, maxBots), path);
}

export async function convertJobToBotAsync(id, { maxBots = MAX_BOTS } = {}, path = SCHEDULE_PATH) {
  return writeJobsAsync(convertJobPlan(id, maxBots), path);
}

function convertJobPlan(id, maxBots) {
  const found = { job: null };
  const change = (jobs) => {
    checkBotLimit(jobs, maxBots);
    return jobs.map((job) => {
      if (job.id !== id) return job;
      if (isBotJob(job)) throw new Error(`${job.name} is already a bot.`);
      if (job.ownerBotId) throw new Error("This task already belongs to a bot.");
      if (bounded(job)) throw new Error("Remove Last day before turning this task into a bot.");
      if (isEventTask(job)) throw new Error("An event trigger cannot become a bot.");
      if (job.kind !== undefined) throw new Error("Only a task Gizmo carries out with a model can become a bot; this one runs checks directly.");
      if (job.last_status === "running") throw new Error(`${job.name} is running; make it a bot once the run has finished.`);
      if (oneOffRan(job)) checkJobLimit(jobs, 1);
      found.job = { ...job, kind: "bot" };
      delete found.job.continuity;
      delete found.job.history_generation;
      delete found.job.notification_mode;
      delete found.job.wait_for_sign_in;
      return found.job;
    });
  };
  return { change, result: foundJob(found, id) };
}

// The slot a job waits for when it is turned on at `now`, or null for an
// on-demand bot. An interval keeps counting from the last run. A one-off
// whose time is still ahead runs at it whatever ran before: that run was an
// earlier schedule's (the job was given this time since) or a Run now.
export function resumeSlot(job, now = Date.now()) {
  if (isReplyWatch(job)) {
    const watch = job[job.kind];
    if (watch.closed) throw new Error("This watch has ended.");
    return Math.min(nextRunAfter(job.schedule, now), Math.max(now, watch.deadline));
  }
  if (!job.schedule) return null;
  const schedule = parseSchedule(job.schedule);
  if (schedule.kind === "once" && schedule.at <= now) {
    throw new Error(`That time has passed. Choose a new time or use ${RUN_ONCE_LABEL}.`);
  }
  return scheduleSlot(schedule, now, job.last_run_at, true);
}

export function setJobEnabled(id, enabled, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobs(enabledPlan(id, enabled, now), path);
}

export async function setJobEnabledAsync(id, enabled, path = SCHEDULE_PATH, now = Date.now()) {
  if (enabled && path === SCHEDULE_PATH) {
    const job = findJob(id, path);
    if (isEventTask(job)) return (await import("./event-triggers.js")).resumeEventTask(job);
  }
  return writeJobsAsync(enabledPlan(id, enabled, now), path);
}

// Only the desktop's reviewed setup can start a paused briefing. Recheck
// the actual saved source and time after any wait for the schedule lock.
export function enableMorningBriefing(id, check) {
  return writeJobsAsync(enabledPlan(id, true, Date.now(), check), SCHEDULE_PATH);
}

function enabledPlan(id, enabled, now, check) {
  const found = { job: null };
  const change = (jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    if (job.disabled_reason === "ended") {
      if (enabled) throw new Error("This schedule has ended. Edit Last day and review the new times to start it again.");
      found.job = endIfPast({ ...job, enabled: false }, now);
      return found.job;
    }
    if (check) check(job, jobs);
    else if (enabled && job.starter === MORNING_BRIEFING && !job.enabled) throw new Error("Review Morning briefing setup in Tasks first.");
    const { pause_after_run: _queuedRun, disabled_reason: _reason, recovered_paused: _recovered, ...rest } = job;
    // Cancelling a completed task's extra Run now leaves it completed.
    const completed = oneOffRan(job, now);
    // A second Resume must not postpone a due slot or cancel Run now.
    // If this was a single run of a paused task, leave it on afterwards.
    if (enabled && job.enabled && job.next_run_at) {
      found.job = job.pause_after_run ? rest : job;
    } else {
      if (enabled && isEventTask(job)) throw new Error("Resume the trigger from Tasks to check its source first.");
      const next = enabled ? resumeSlot(job, now) : null;
      // The new slot must not inherit a manual exemption or network wait
      // from a run the user canceled, even if the clock repeats its instant.
      delete rest.run_now_at;
      delete rest.waiting_for_network;
      found.job = endIfPast({ ...rest, enabled, next_run_at: next ? new Date(next).toISOString() : null,
        ...(isWatch(job) && { watch_revision: randomUUID() }),
        ...(!enabled && !isBotJob(job) && { disabled_reason: completed ? "completed" : "paused" }) }, now);
    }
    if (enabled && completed) checkJobLimit(jobs, 1, now);
    return found.job;
  });
  return { change, result: foundJob(found, id) };
}

// next: the control that repeats what scheduling being off just stopped.
export const schedulingPaused = next => `Scheduled tasks are turned off. Enable “Run scheduled tasks” in Settings → Bots and automation, then choose ${next}.`;
export const SCHEDULING_PAUSED = schedulingPaused(RUN_ONCE_LABEL);

function checkRunNow() {
  if (machinePolicy().disableScheduledRuns) throw new Error(SCHEDULE_BLOCKED);
  if (!readTunables().tunables.schedulerEnabled) throw new Error(SCHEDULING_PAUSED);
}

// Run now: queues one run, which the scheduler starts on its next check. The
// scheduler only starts enabled jobs, so a paused job is enabled for this one
// run and marked to pause again as it starts (markStarted in scheduler.js);
// it does not go back on its schedule. run_now_at names the slot the user
// asked for: the user is watching, so that run does not wait for the network
// (#777) and fails at once with the usual error instead. It counts only for
// that slot, so a copy an earlier release kept on the job means nothing.
export function queueJobRun(id, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobs(queueRunPlan(id, now), path);
}

export async function queueJobRunAsync(id, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobsAsync(queueRunPlan(id, now), path);
}

function queueRunPlan(id, now) {
  checkRunNow();
  const found = { job: null };
  const change = (jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    // Scheduling may have been turned off or the task started while we
    // waited for the schedule lock. Neither should leave a run queued.
    checkRunNow();
    if (job.last_status === "running") throw new Error(`${job.name} is already running.`);
    if (job.starter === MORNING_BRIEFING && !job.enabled) throw new Error("Review Morning briefing setup in Tasks first.");
    if (isReplyWatch(job)) throw new Error("Reply watches check automatically until their deadline.");
    if (isEventTask(job)) throw new Error("This task runs only when its event occurs.");
    if (isWaiting(id)) throw new Error(`${job.name} waits for you to sign in. Choose Continue or Cancel run in Needs review first.`);
    const slot = new Date(now).toISOString();
    found.job = { ...job, enabled: true, next_run_at: slot, run_now_at: slot, ...(job.enabled ? {} : { pause_after_run: true }) };
    delete found.job.recovered_paused;
    if (!job.enabled && !isBotJob(job) && job.disabled_reason !== "ended") found.job.disabled_reason = oneOffRan(job, now) ? "completed" : "paused";
    return found.job;
  });
  return { change, result: foundJob(found, id) };
}

// Whether the job's due slot is one the user queued with Run now.
export function isRunNow(job) {
  return Boolean(job?.next_run_at) && job.run_now_at === job.next_run_at;
}

// Whether the job's due slot is waiting for the network (the scheduler marks
// it, markWaitingForNetwork in scheduler.js), for the Bots and Schedule pages.
export function isWaitingForNetwork(job) {
  return Boolean(job?.next_run_at) && job.waiting_for_network === job.next_run_at && job.last_status !== "running";
}

export function describeJob(job) {
  const next = job.enabled && isWaitingForNetwork(job) ? "waiting for the network"
    : job.enabled && job.next_run_at ? new Date(job.next_run_at).toLocaleString() : job.enabled ? "not scheduled"
    : job.disabled_reason === "ended" ? "Ended" : oneOffRan(job) || (isReplyWatch(job) && job[job.kind]?.closed) ? "none" : "paused";
  const last = job.last_run_at ? `${new Date(job.last_run_at).toLocaleString()} (${job.last_status})` : "never";
  const timing = isEventTask(job) ? `${eventLabel(job.event)} · checks ${job.schedule}`
    : bounded(job) ? `${job.schedule} through ${job.last_day} (${Intl.DateTimeFormat().resolvedOptions().timeZone})` : job.schedule ?? "on demand";
  return `${job.id}  ${job.name}${isBotJob(job) ? " (bot)" : job.ownerBotId ? ` (bot ${job.ownerBotId})` : ""}\n  ${timing} · next: ${next} · last: ${last}\n  ${job.workspace}`;
}

// An explicit last day (including its removal) or a change of timing on
// a bounded task always gets a fresh review, even in an automatic chat.
const scheduleReviews = new WeakMap();

function timingProposal(args, editing, owner) {
  if (args.last_day === undefined && (!editing || args.schedule === undefined)) return null;
  const job = editing ? findJob(args.id) : null;
  if (editing && (!job || (owner && job.ownerBotId !== owner))) throw new Error("Choose a task from list_scheduled_tasks.");
  if (args.last_day === undefined && !bounded(job)) return null;
  const schedule = args.schedule === undefined ? job?.schedule : args.schedule;
  const lastDay = args.last_day === "none" && bounded(job) ? null
    : args.last_day === undefined ? job.last_day : checkLastDay(args.last_day, parseSchedule(schedule));
  const plan = taskPreview(schedule, job, lastDay, Date.now());
  return { job, plan, schedule, lastDay };
}

export function assessTaskTiming(args, editing) {
  scheduleReviews.delete(args);
  try {
    if (!timingProposal(args, editing, botKnowledge().id)) return null;
    return { policy: { reasons: ["Review the automatic start times and last day."] } };
  } catch (error) { return { invalid: true, blocked: { error: error.message, not_executed: true } }; }
}

function reviewTaskTiming(args, context, editing) {
  scheduleReviews.delete(args);
  const owner = context.state?.botId ?? botKnowledge().id;
  const proposal = timingProposal(args, editing, owner);
  if (!proposal) return editing ? null : newJobApproval({ name: args.name, schedule: args.schedule, instruction: args.prompt }, context);
  const { job, plan, schedule, lastDay } = proposal;
  const mode = job ? jobRunMode(job) : jobModeFromChat(context.approvalMode?.());
  const timing = [`Local time zone: ${plan.zone}`,
    lastDay ? `Last day: ${lastDay}. No automatic starts after this local day, including missed runs.`
      : plan.schedule.kind === "once" ? "Remove Last day and run once." : "Remove Last day. Automatic runs will have no end date.",
    plan.restarting ? "This turns the ended schedule back on." : plan.ended ? "This schedule stays ended."
      : plan.paused ? "Stays paused. Times assume you resume now." : "Next runs:",
    ...plan.runs.map(({ at }, index) => (plan.manual && !index ? "Background run queued · " : at < Date.now() ? "Due since " : "") + new Date(at).toLocaleString())];
  scheduleReviews.set(args, { owner, editing, mode, job, input: JSON.stringify(args), lastDay, timingReview: plan.review });
  return newJobApproval({ name: args.name ?? job?.name, schedule, timing, mode, instruction: args.prompt ?? job?.prompt }, context);
}

function reviewedTiming(args, owner, job, mode) {
  const reviewed = scheduleReviews.get(args);
  scheduleReviews.delete(args);
  if (!reviewed && args.last_day === undefined && !(bounded(job) && args.schedule !== undefined)) return {};
  if (!reviewed || reviewed.owner !== (owner ?? null) || reviewed.editing !== Boolean(job) ||
      reviewed.mode !== mode || reviewed.input !== JSON.stringify(args)) {
    throw new Error("Review a fresh schedule preview in this bot’s chat first.");
  }
  return { lastDay: reviewed.lastDay, timingReview: reviewed.timingReview, reviewedJob: reviewed.job };
}

function timingResult(job) {
  if (!bounded(job)) return {};
  const plan = taskPreview(job.schedule, job, job.last_day, Date.now());
  return { last_day: job.last_day, time_zone: plan.zone, ended: plan.ended,
    next_runs: plan.paused ? [] : plan.runs.map(run => new Date(run.at).toISOString()) };
}

// context.approvalMode(): the creating chat's mode (the dispatch context);
// the task runs in it (jobModeFromChat), never in a freer one.
export function scheduleTaskTool(args = {}, context = {}) {
  try {
    const approvalMode = jobModeFromChat(context.approvalMode?.());
    const job = addJob({ name: args.name, schedule: args.schedule, prompt: args.prompt, botId: context.state?.botId,
      approvalMode, ...reviewedTiming(args, context.state?.botId, null, approvalMode) });
    return { action: "task_scheduled", id: job.id, name: job.name, schedule: job.schedule, next_run_at: job.next_run_at,
      ...timingResult(job), ...(job.ownerBotId ? { bot_id: job.ownerBotId } : {}),
      note: "Gizmo runs scheduled tasks while open. Check Settings, General for background startup options. Each run saves a report and sends a notification." };
  } catch (error) { return { error: error.message }; }
}

export function updateScheduledTaskTool(args = {}, owner = null) {
  try {
    const job = findJob(args.id);
    if (!job || (owner && job.ownerBotId !== owner)) return { error: `No scheduled task with id ${args.id}. Use list_scheduled_tasks.` };
    if (isBotJob(job)) return { error: `${args.id} is a bot; change it with bot_update.` };
    const updated = updateJob(args.id, { name: args.name, schedule: args.schedule, prompt: args.prompt,
      ...reviewedTiming(args, owner, job, jobRunMode(job)) });
    return { action: "task_updated", id: updated.id, name: updated.name, schedule: updated.schedule,
      next_run_at: updated.enabled ? updated.next_run_at : null, enabled: updated.enabled, ...timingResult(updated) };
  } catch (error) { return { error: error.message }; }
}

// What list_scheduled_tasks adds for a direct job kind (its listed hook,
// src/features/index.js), declared by src/features/index.js.
const listedFields = new Map();
export function declareJobKinds(kinds = {}) {
  for (const [kind, definition] of Object.entries(kinds ?? {})) {
    if (typeof definition?.listed === "function") listedFields.set(kind, definition.listed);
  }
}

function listedFieldsOf(job) {
  if (isEventTask(job)) return { event: eventLabel(job.event), response: job.event.action, last_checked: job.event.checked,
    ...(job.event.source === "linear" && { issue: job.event.issue, status: job.event.status }) };
  try {
    const fields = listedFields.get(job.kind)?.(job);
    return fields && typeof fields === "object" ? fields : {};
  } catch { return {}; }
}

export function listScheduledTasksTool(_args, { state } = {}) {
  let stored;
  try { stored = readJobs(); } catch (error) { return { error: error.message }; }
  const jobs = stored.filter(job => !isBotJob(job) && (!state?.botId || job.ownerBotId === state.botId)).map((job) => {
    const { id, name, schedule, prompt, enabled, next_run_at, last_run_at, last_status, workspace, kind } = job;
    return { id, name, ...(job.ownerBotId ? { bot_id: job.ownerBotId } : {}), ...(kind ? { kind } : {}), schedule, prompt: String(prompt ?? "").slice(0, 300), enabled, next_run_at, last_run_at, last_status, workspace,
      ...timingResult(job), ...listedFieldsOf(job) };
  });
  return { count: jobs.length, jobs };
}

// Whether this bot (null: Gizmo, who manages every task) may delete the task.
export function checkCancellation(id, target, owner = null) {
  if (!target || (owner && target.ownerBotId !== owner)) throw new Error(`No scheduled task with id ${id}. Use list_scheduled_tasks.`);
  if (isBotJob(target)) throw new Error(`${id} is a bot; delete it with bot_delete.`);
}

// remove: how the job is removed. The tool is registered with the
// scheduler's removal, which also stops a run in progress (features/bots.js);
// this module only knows the store.
// checkSharing: whether the task still publishes only what the user was told.
export function cancelScheduledTaskTool(args = {}, remove, owner = null, checkSharing) {
  try {
    const check = (_, target) => { checkCancellation(args.id, target, owner); checkSharing?.(); };
    const job = remove ? remove(args.id, check) : removeJob(args.id, undefined, check);
    return { action: "task_cancelled", id: job.id, name: job.name };
  }
  catch (error) { return { error: error.message }; }
}

// Subagents never add, change or delete scheduled tasks (subagents: false,
// src/features/index.js).
export const SCHEDULE_TOOL_DEFINITIONS = [
  toolDefinition("schedule_task",
    "Give the current bot an independent task to run once or repeatedly. Each bot can own several tasks. Confirm the schedule first. The bot runs without anyone watching, so give it complete instructions including what to report.",
    {
      name: param.string("Short name shown in notifications and lists."),
      last_day: param.string("Optional inclusive local YYYY-MM-DD for repeating tasks. No automatic starts later, even for missed runs."),
      schedule: param.string("Local time. Cron \"minute hour day month weekday\" (\"0 8 * * 1-5\" = weekdays 8:00), \"every 30m\"/\"every 2h\"/\"every 1d\", or \"at 2026-09-26 09:00\" for once."),
      prompt: param.string("Complete instruction for the scheduled run."),
    }, ["name", "schedule", "prompt"]),
  toolDefinition("update_scheduled_task",
    "Change a scheduled task in place (id from list_scheduled_tasks): only the fields given. Keeps its history; confirm with the user first.",
    {
      id: param.string("Task id."),
      name: { type: "string" },
      schedule: param.string("As in schedule_task."),
      last_day: param.string("Inclusive local YYYY-MM-DD or none to remove. Changing an ended task’s date restarts it after review."),
      prompt: param.string("Replaces the whole instruction."),
    }, ["id"]),
  toolDefinition("list_scheduled_tasks",
    "List this bot’s scheduled tasks with their schedules, next and last runs. Gizmo can see all tasks.",
    {}, null),
  toolDefinition("cancel_scheduled_task",
    "Delete a scheduled task by id (from list_scheduled_tasks).",
    { id: param.string("Task id.") }, ["id"]),
];

for (const definition of SCHEDULE_TOOL_DEFINITIONS) {
  if (["schedule_task", "update_scheduled_task"].includes(definition.function.name)) {
    definition.approvalDetail = (args = {}, context = {}) => reviewTaskTiming(args, context, definition.function.name === "update_scheduled_task");
  }
  if (["schedule_task", "update_scheduled_task", "cancel_scheduled_task"].includes(definition.function.name)) definition.subagents = false;
}
