// How release 6.4 reads and changes the bots and tasks in schedule.json, copied
// unchanged from its src/schedule.js, src/bots.js and src/scheduler.js
// (0a05503). What this release saves must stay readable by it and survive its
// writes (#826). Only what these functions need from the rest of 6.4 is stood
// in for below; the schedule format has not changed since.
import { readFileSync } from "node:fs";
import { SCHEDULE_PATH } from "../../src/constants.js";
import { checkJobName, checkJobPrompt, isBotJob, isOnDemand, nextRunAfter, parseSchedule, sameSchedule } from "../../src/schedule.js";
import { replaceStoreFile, withStoreLock } from "../../src/store-file.js";

const MAX_MISSION_CHARS = 8_000;
const requireBot = () => {};
const recordDiagnostic = () => {};
const unreadableSchedule = (entry) => entry;

// --- 6.4, unchanged ---------------------------------------------------------
const withoutChild = ({ child_pid, child_started, ...job }) => job;

function nextSlotTime(schedule, now) {
  const next = nextRunAfter(schedule, now, now);
  return next ? new Date(next).toISOString() : null;
}

export function readJobs(path = SCHEDULE_PATH) {
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error(`Could not read scheduled tasks (${error.code ?? "read failed"}); they were left unchanged.`, { cause: error });
  }
  let data;
  try { data = JSON.parse(text); }
  catch (error) { throw new Error(`Scheduled tasks file ${path} is not valid JSON; fix or remove it. It was left unchanged.`, { cause: error }); }
  if (!data || !Array.isArray(data.jobs)) throw new Error(`Scheduled tasks file ${path} has an unexpected format; fix or remove it. It was left unchanged.`);
  return data.jobs.filter((job) => job && typeof job.id === "string");
}

function writeJobs(jobs, path = SCHEDULE_PATH) {
  replaceStoreFile(path, `${JSON.stringify({ jobs }, null, 2)}\n`);
}

export function updateJobs(change, path = SCHEDULE_PATH) {
  return withStoreLock(path, () => {
    const current = readJobs(path);
    const jobs = change(current);
    if (!sameJobs(current, jobs)) writeJobs(jobs, path);
    return jobs;
  });
}

const sameJobs = (before, after) => before.length === after.length && before.every((job, index) => job === after[index]);

export function resumeSlot(job, now = Date.now()) {
  if (!job.schedule) return null;
  const schedule = parseSchedule(job.schedule);
  const lastRun = schedule.kind !== "once" && job.last_run_at ? Date.parse(job.last_run_at) : null;
  return nextRunAfter(schedule, now, lastRun);
}

export function queueJobRun(id, path = SCHEDULE_PATH, now = Date.now()) {
  let queued = null;
  updateJobs((jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    queued = { ...job, enabled: true, next_run_at: new Date(now).toISOString(), ...(job.enabled ? {} : { pause_after_run: true }) };
    return queued;
  }), path);
  if (!queued) throw new Error(`No scheduled task with id ${id}.`);
  return queued;
}

export function updateBot(id, changes = {}, now = Date.now()) {
  requireBot(id);
  let updated = null;
  updateJobs((jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    const next = { ...job };
    if (changes.name !== undefined) next.name = checkJobName(changes.name, "name must not be empty.");
    if (changes.mission !== undefined) next.prompt = checkJobPrompt(changes.mission, { field: "mission", max: MAX_MISSION_CHARS });
    if (changes.allowComputer !== undefined) next.allow_computer = changes.allowComputer === true;
    if (changes.enabled !== undefined) next.enabled = changes.enabled === true;
    if (changes.schedule !== undefined) {
      const spec = isOnDemand(changes.schedule) ? null : parseSchedule(changes.schedule).spec;
      // The same schedule spelled another way stays as it was written.
      if (!sameSchedule(spec, job.schedule)) next.schedule = spec;
    }
    // Pausing or resuming by hand replaces "pause again after this run".
    if (changes.enabled !== undefined) delete next.pause_after_run;
    // The edit form always sends the schedule, in its own spelling; only a
    // real change moves the next run (renaming an "every 1d" bot must not
    // push it a day out).
    const scheduleChanged = changes.schedule !== undefined && next.schedule !== job.schedule;
    const enabledChanged = changes.enabled !== undefined && next.enabled !== job.enabled;
    if (scheduleChanged || enabledChanged) {
      // A queued run (Run now) survives a schedule edit; otherwise the next
      // slot follows the (new) schedule. An unchanged schedule is resumed as
      // a scheduled task's is (resumeSlot): an interval keeps counting from
      // the last run.
      const queued = job.next_run_at && Date.parse(job.next_run_at) <= now && job.last_status !== "running";
      const slot = !next.enabled || !next.schedule ? null : scheduleChanged ? nextRunAfter(next.schedule, now) : resumeSlot(next, now);
      next.next_run_at = queued && next.enabled ? job.next_run_at : slot ? new Date(slot).toISOString() : null;
    }
    updated = next;
    return next;
  }));
  return updated;
}

function markStarted(job, now) {
  let claimed = false;
  let unreadable = false;
  updateJobs((jobs) => jobs.map((entry) => {
    if (entry.id !== job.id) return entry;
    if (!entry.enabled || entry.next_run_at !== job.next_run_at || Date.parse(entry.next_run_at) > now) return entry;
    // A new run starts clean: an earlier run's error note no longer applies.
    // pause_after_run: a paused bot queued with Run now (queueBotRun) runs
    // this once and stays paused.
    const { last_error: _earlierError, pause_after_run: pauseAfterRun, ...rest } = entry;
    // Next run counts from now, so a job missed while Wingman was closed runs
    // once on catch-up rather than once per missed slot.
    let next;
    try { next = entry.schedule && !pauseAfterRun ? nextSlotTime(entry.schedule, now) : null; }
    catch (error) { unreadable = true; return unreadableSchedule(entry, error); }
    claimed = true;
    // A bot with no further slot stays active and waits to be run again.
    return { ...rest, last_run_at: new Date(now).toISOString(), last_status: "running",
      next_run_at: next, enabled: pauseAfterRun ? false : next || isBotJob(entry) ? entry.enabled : false };
  }));
  if (unreadable) recordDiagnostic("scheduled_job_schedule_unreadable", { job: job.id, phase: "scheduler" });
  return claimed;
}

function markFinished(job, result, kept = {}) {
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id
    ? { ...withoutChild(entry), last_status: result.outcome, runs: (entry.runs ?? 0) + 1, last_session: result.sessionId ?? null,
      ...kept } : entry));
}

export { markStarted, markFinished };
