// Runs scheduled tasks. One process at a time holds ~/.edith/scheduler.lock
// and runs due jobs: the desktop app, the terminal app, or the headless
// `npm start scheduler` daemon, whichever holds the lock. Each job runs in its
// own child process (`node src/main.js run-job <id>`) in the job's workspace,
// so a failing or hung job cannot take the app down with it. The lock itself
// is src/scheduler-lock.js.
import { deleteEnv, childEnv, readEnv } from "./env-names.js";
import { spawn } from "node:child_process";
import { killProcessTree, stopChildTree } from "./process-tree.js";
import { watchFile, unwatchFile } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { forgetSharing } from "./shared-results.js";
import { machinePolicy, SCHEDULE_BLOCKED } from "./machine-policy.js";
import { hasTaskThread, ownerOf } from "./bot-tasks.js";
import { readContinueArgument, continueArgument, WAITING_OUTCOME, claimContinue, createDoneSteps, dropWait, endWait, finishContinue, joinChecks, joinFacts, markContinued, newEntry, noteSkipped, ranSince,
  gotPast, openContinue, ownerJob, skippedNote, startWaiting, unclaimContinue, waitCause, waitedFor, waitingNotice, waitingReport, waitOver } from "./waiting-runs.js";
import { isWaiting, waitingEntries } from "./waiting-store.js";
import { waitsForSignIn } from "./sign-in-wait.js";
import { browserStepsText, createBrowserSteps } from "./browser-steps.js";
import { botComputer } from "./bot-computer.js";
import { mayStartMission, missionDelivery, missionArgument, parseMissionArgument, prepareAutomaticWork } from "./automatic-work.js";
import { readJobs, intactJobs, updateJobs, findJob, removeJob, removeJobAsync, isBotJob, isRunNow, jobRunMode, jobWorkspaceMissing, endIfPast } from "./schedule.js";
import { slotAfterStart, eligibleStart } from "./schedule-spec.js";
import { writeRunRecord, recordedResultSince, removeRunRecords, runRecordStem, runStem } from "./run-records.js";
import { reportExcerpt } from "./run-report-text.js";
import { isSuccess, isCompleted, partialOutcome } from "./outcomes.js";
import { executionOutcome } from "./run-outcome.js";
import { isBriefFollowUp, isDailyBrief, requiredBriefSources } from "./daily-brief.js";
import { isReplyWatch } from "./outlook-watch.js";
import { isEventTask } from "./event-task.js";
import { folderSignals } from "./event-files.js";
import { eventReady, checkEventTask } from "./event-triggers.js";
import { observeTask, STEP_PROBLEM } from "./task-observations.js";
import { saveTaskRun, takeEndedDigests, taskContext, keepsTaskHistory } from "./task-continuity.js";
import { readTunables } from "./config.js";
import { DEFAULT_REQUEST_DEADLINE_MS } from "./settings-registry.js";
import { DEADLINE_GRACE_MS } from "./agent/request.js";
import { recordDiagnostic } from "./diagnostics.js";
import { reportIncident } from "./incidents.js";
import { describeActions, recordedActions, taskActionCounts, taskReceiptReport } from "./task-evidence.js";
import { CLIPBOARD_TOOL_NAMES } from "./clipboard.js";
import { SCHEDULE_PATH } from "./constants.js";
import { childRunning, jobChildAlive, ownedChild, trackChild } from "./scheduler-child.js";
import { LOCK_PATH, INTERRUPTED_STATUS, INTERRUPTED_NOTE, interruptedRuns, recoverInterruptedJobs, withoutChild, checkingEvent, acquireSchedulerLock, beatSchedulerLock,
  releaseSchedulerLock } from "./scheduler-lock.js";
// Their callers import them from here, as before the lock had a module.
export { acquireSchedulerLock, beatSchedulerLock, schedulerStatus } from "./scheduler-lock.js";
import { HOST_RESULT_PREFIX, startsWithMarker } from "./context.js";
import { NETWORK_WAIT_MINUTES } from "./schedule-preview.js";
import { causesText, causeText, expiredSignIns, isUserCause, runCauses, siteName } from "./run-causes.js";
import { reportSignIns, reportSite, signInsReported, signInsWork, sitesWork } from "./sign-in-notices.js";
import { rememberToolGroups, usedToolGroups } from "./used-tool-groups.js";

const MAIN_PATH = fileURLToPath(new URL("./main.js", import.meta.url));
// A run's time follows its request's time budget (REQUEST_DEADLINE_MS): the
// budget, then the grace in which a step still running is stopped
// (src/agent/request.js), then RESULT_ROOM_MS to save the run's conversation
// and write its record. Only then does the owner stop the run's process, so a
// run that uses its whole budget still reports (#769).
const RESULT_ROOM_MS = 2 * 60 * 1000;
// Never less than the fixed limit runs had before: a direct job (a health
// check of many hosts) has no request budget and may need that long.
const MIN_JOB_TIMEOUT_MS = 35 * 60 * 1000;
// How long the owner gives the run (ms), told to the run's process, which
// stops its own work RESULT_MARGIN_MS before that (runJobCli).
export const JOB_TIMEOUT_ENV = "ORION_JOB_TIMEOUT_MS";
// How long a timed-out run's process may take to close after it was stopped
// before the scheduler stops waiting for it.
const KILL_GRACE_MS = 30 * 1000;
// How long a finished run waits for work it started after its task (a
// learning review), and the time kept back to report the run's result.
const BACKGROUND_SETTLE_MS = 5 * 60 * 1000;
const RESULT_MARGIN_MS = 60 * 1000;
// How long a run stopped at its time limit may take to wind down, and to
// quit, before it reports anyway.
const STOP_WAIT_MS = 15 * 1000;
// The run may be another release than its scheduler (the launcher starts the
// active one), so this line keeps the name every release reads.
const RESULT_MARKER = "EDITH_JOB_RESULT ";
const SESSIONS_KEPT_PER_JOB = 5;
// A run whose job was removed while it ran. It is not a status a job can
// have: the job is gone.
const REMOVED_OUTCOME = "Removed";
// How long a due run that needs the model waits for the network (#777),
// checked on every tick, before it starts anyway and reports what failed.
// The task editor's preview says the same (src/schedule-preview.js).
const NETWORK_WAIT_MS = NETWORK_WAIT_MINUTES * 60 * 1000;
// A gap between ticks this many intervals long means the computer slept.
const SLEEP_GAP_INTERVALS = 4;

// How long the owner lets an unattended run take: REQUEST_DEADLINE_MS plus
// its grace plus RESULT_ROOM_MS, and at least MIN_JOB_TIMEOUT_MS. tunables: from readTunables; read here when
// omitted. A configuration that cannot be read counts as the default budget.
export function scheduledRunTimeoutMs(tunables = null) {
  let deadline = DEFAULT_REQUEST_DEADLINE_MS;
  try { deadline = (tunables ?? readTunables().tunables).requestDeadlineMs ?? deadline; } catch { /* the default budget */ }
  return Math.max(MIN_JOB_TIMEOUT_MS, deadline + Math.min(DEADLINE_GRACE_MS, deadline) + RESULT_ROOM_MS);
}


// Scheduled subprocesses have an IPC lifetime bound to their owner. A lost
// owner stops new work even when the child survives its parent's SIGKILL.
// Returns a disarm function: a job that finished disconnects deliberately,
// and must then exit with its own exit code rather than the fence's.
export function installScheduledJobFence() {
  if (!process.connected) throw new Error('Scheduled job owner IPC is unavailable.');
  const onDisconnect = () => process.exit(1);
  process.once('disconnect', onDisconnect);
  return () => process.removeListener('disconnect', onDisconnect);
}

function parseJobResult(stdout) {
  const line = stdout.split("\n").findLast((entry) => entry.startsWith(RESULT_MARKER));
  try { return line ? JSON.parse(line.slice(RESULT_MARKER.length)) : null; } catch { return null; }
}

// A timeout report need not mean the child exited. Keep its actual handle
// until exit so a later stop never acts on a recycled timed-out PID.
const stoppingChildren = new Map();

function watchTimedOutChild(job, child) {
  if (!childRunning(child)) return;
  stoppingChildren.set(job.id, child);
  child.once("exit", () => {
    if (stoppingChildren.get(job.id) !== child) return;
    stoppingChildren.delete(job.id);
    try {
      if (findJob(job.id)?.child_pid !== child.pid) return;
      updateJobs(jobs => jobs.map(entry => entry.id === job.id && entry.child_pid === child.pid && entry.last_status !== "running"
        ? withoutChild(entry) : entry));
    } catch (error) { recordDiagnostic("scheduled_job_finish_failed", { job: job.id, phase: "scheduler", error }); }
  });
  // The child's own fence can still stop it if the system kill failed.
  try { if (child.connected) child.disconnect(); } catch { /* already disconnected */ }
}

// Launches one job in a child process and resolves with its result. Under
// Electron, ELECTRON_RUN_AS_NODE makes the same executable behave as Node.
// env: more variables for the run (OWNER_NOTIFIES_ENV when the scheduler's
// owner raises the run's notification itself).
// serve(child): the owner serves the run over its IPC channel (the desktop's
// browser, src/browser/run-channel.js); only such a run is told it may ask.
// resume: the ticket of a waiting run that goes on (src/waiting-runs.js).
export function spawnJobProcess(job, { onSpawn = () => {}, timeoutMs = scheduledRunTimeoutMs(), killGraceMs = KILL_GRACE_MS, env = {}, serve = null, automatic = null, resume = null,
  stop = stopChildTree } = {}) {
  return new Promise((settle) => {
    let settled = false;
    const resolve = (result) => { if (!settled) { settled = true; settle(result); } };
    // A missing workspace still permits a source check or failure report.
    // runJobHere checks the folder again before starting an agent.
    const cwd = job.workspace && !jobWorkspaceMissing(job) ? job.workspace : homedir();
    const runEnv = deleteEnv({ ...process.env, ...env }, "BROWSER_CHANNEL");
    const offers = serve ? childEnv("BROWSER_CHANNEL", "1") : {};
    const child = spawn(process.execPath, [MAIN_PATH, "run-job", automatic ? missionArgument(job.id, automatic) : resume ? continueArgument(job.id, resume) : job.id], {
      cwd, env: { ...runEnv, ...offers, ELECTRON_RUN_AS_NODE: "1", ...childEnv("SCHEDULED_CHILD", "1"), [JOB_TIMEOUT_ENV]: String(timeoutMs) }, stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true, detached: process.platform !== "win32",
    });
    if (child.pid) {
      try { onSpawn(child.pid, child); } catch (error) { recordDiagnostic("scheduled_job_spawn_record_failed", { job: job.id, phase: "scheduler", error }); }
    }
    if (serve) {
      try { serve(child); } catch (error) { recordDiagnostic("scheduled_job_serve_failed", { job: job.id, phase: "scheduler", error }); }
    }
    let stdout = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-200_000); });
    child.stderr.on("data", () => {});
    let grace = null;
    // A run that outlives its time is stopped: its tree, then the process
    // itself if the tree kill failed. If it has still not closed after
    // killGraceMs, the run is reported as timed out anyway so the scheduler
    // goes on to its next check.
    const timer = setTimeout(() => {
      timedOut = true;
      Promise.resolve().then(() => childRunning(child) && stop(child)).catch(() => {});
      grace = setTimeout(() => {
        recordDiagnostic("scheduled_job_kill_unconfirmed", { job: job.id, phase: "scheduler" });
        watchTimedOutChild(job, child);
        resolve({ outcome: "Timed out", error: `Job process (pid ${child.pid}) did not exit after it was stopped.`, timeoutMs });
      }, killGraceMs);
    }, timeoutMs);
    child.on("error", (error) => {
      // A failed kill or IPC send also emits error. A process that started
      // still has to exit, or run through the timeout and grace period.
      if (child.pid) return;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ outcome: "Failed to start", error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(grace);
      const result = timedOut ? null : parseJobResult(stdout);
      resolve(result ?? { outcome: timedOut ? "Timed out" : "Crashed", error: `Job process exited with code ${code}.`, ...(timedOut ? { timeoutMs } : {}) });
    });
  });
}

// Whether the job is still stored. An unreadable store is not taken as
// "removed": the run is then finished and reported as usual.
function jobExists(id) {
  const jobs = intactJobs();
  return jobs === null || jobs.some(job => job.id === id);
}

// The tree stop can finish after the child has exited. Even the fallback
// must use the live handle, never a PID read from a task or saved earlier.
function stopRunChild(child, kill) {
  if (!childRunning(child)) return false;
  Promise.resolve(kill(child.pid)).then((stopped) => {
    if (!stopped && childRunning(child)) child.kill("SIGKILL");
  }).catch(() => {});
  return true;
}

export function stopJobRun(job, { kill = killProcessTree } = {}) {
  const child = ownedChild(job);
  if (!child || (job.last_status !== "running" && stoppingChildren.get(job.id) !== child)) return false;
  return stopRunChild(child, kill);
}

// Removes a job and stops its run when one is in progress, so a task or bot
// the user deleted does not go on working. The job leaves the store first:
// the scheduler and the run both check it before they record or announce
// anything (runDue, runJobHere). The records of its runs go with it, for a
// task as for a bot; the job is removed even when they cannot be deleted.
export function removeScheduledJob(id, check) {
  return afterJobRemoved(removeJob(id, undefined, check));
}

// removeScheduledJob for the desktop's main process (#915).
export async function removeScheduledJobAsync(id, check) {
  return afterJobRemoved(await removeJobAsync(id, undefined, check));
}

function afterJobRemoved(job) {
  for (const task of job.removedTasks ?? []) afterJobRemoved(task);
  stopJobRun(job);
  if (isWaiting(job.id)) dropWait(job.id).catch(error => recordDiagnostic("scheduled_run_wait_failed", { job: job.id, phase: "scheduler", error }));
  forgetSharing(job).catch(error => recordDiagnostic("shared_results_cleanup_failed", { phase: "scheduler", error }));
  try { removeRunRecords(job.id); }
  catch (error) { recordDiagnostic("scheduled_run_records_not_removed", { job: job.id, phase: "scheduler", error }); }
  return job;
}

function recordChildProcess(job, started, child, kill) {
  if (!childRunning(child)) return;
  const fields = trackChild(job.id, started, child);
  // A different Gizmo process can remove the task. Only this owner can
  // stop its child, so watch the store even during a long run.
  const checkRemoval = () => { if (!jobExists(job.id)) stopRunChild(child, kill); };
  watchFile(SCHEDULE_PATH, { persistent: false, interval: 500 }, checkRemoval);
  child.once("exit", () => unwatchFile(SCHEDULE_PATH, checkRemoval));
  const entries = updateJobs(jobs => jobs.map(entry => entry.id === job.id && entry.last_status === "running" && entry.last_run_at === started
    ? { ...entry, ...fields } : entry));
  if (!entries.some(entry => entry.id === job.id)) stopRunChild(child, kill);
}

// The next slot of a stored schedule as an ISO time, or null when it has
// none. Throws when the schedule no longer parses (a hand edit, or a spec an
// older version accepted) or its slot is not a valid time.
function nextSlotTime(job, now) {
  // An early Run now does not spend a future one-off. Intervals still
  // count from now, and a one-off already due has no future slot.
  const next = slotAfterStart(job.schedule, now, isRunNow(job));
  if (isReplyWatch(job)) return new Date(Math.min(next, job[job.kind].deadline)).toISOString();
  return next ? new Date(next).toISOString() : null;
}

// A job whose schedule cannot be read is paused with the reason, rather than
// failing on every check while it looks healthy.
function unreadableSchedule(entry, error) {
  const { pause_after_run: _queued, ...rest } = entry;
  return { ...rest, enabled: false, next_run_at: null, last_status: "Failed",
    last_error: `Its schedule can no longer be read: ${error.message} Change the schedule, then turn it back on.` };
}

function jobDue(job, jobs, signals, now) {
  if (!job.enabled || !job.next_run_at || job.last_status === "running") return false;
  if (isEventTask(job)) return eventReady(job, jobs, signals, now);
  const slot = Date.parse(job.next_run_at);
  return slot <= now && (isRunNow(job) || eligibleStart(job.last_day, slot, now));
}

// Only these checks can overlap a task. In particular, a matching event
// action can start a model, and a direct health job can take many minutes.
const alertOnly = job => isReplyWatch(job) || (isEventTask(job) && job.event?.action === "notify");

// The job once its due slot is spent, by a run or by one that was skipped.
// Next run counts from now, so a job missed while Gizmo was closed runs once
// on catch-up rather than once per missed slot. pause_after_run: a paused bot
// queued with Run now (queueBotRun) runs this once and stays paused. The
// slot's Run now and network-wait marks end with it.
function spendSlot(entry, now) {
  const { pause_after_run: pauseAfterRun, run_now_at: _runNow, waiting_for_network: _waited, disabled_reason: stoppedFor, ...rest } = entry;
  const next = entry.schedule && !pauseAfterRun ? nextSlotTime(entry, now) : null;
  // A bot with no further slot stays active and waits to be run again.
  const enabled = !pauseAfterRun && Boolean(next || isBotJob(entry));
  const paused = pauseAfterRun && stoppedFor !== "completed";
  const reason = stoppedFor === "ended" ? "ended" : paused ? "paused" : "completed";
  return { ...rest, next_run_at: next, enabled, ...(!enabled && !isBotJob(entry) && { disabled_reason: reason }) };
}

// A due run is left out while an earlier one waits for the user
// (src/waiting-runs.js). Returns the slot it was due at, or null.
function skipSlot(job, signals) {
  let skipped = null;
  updateJobs(jobs => jobs.map(entry => {
    const now = Date.now();
    if (entry.id !== job.id || entry.next_run_at !== job.next_run_at || !jobDue(entry, jobs, signals, now)) return entry;
    try {
      const next = endIfPast(spendSlot(entry, now), now);
      skipped = entry.next_run_at;
      return next;
    } catch (error) { return unreadableSchedule(entry, error); }
  }));
  return skipped;
}

// The waiting run goes on, under a start time of its own. Its task's next
// slot is not touched. Returns what markStarted does, or null when the task
// has moved on since.
function markContinuing(job, wait) {
  let claimed = null;
  updateJobs(jobs => jobs.map(entry => {
    if (entry.id !== job.id || entry.last_status === "running" || ranSince(wait, entry) || stoppingChildren.has(job.id) || jobChildAlive(entry)) return entry;
    const started = Date.now();
    claimed = { job: entry, started };
    const { last_error: _earlierError, last_run_stem: _paused, ...rest } = entry;
    return { ...withoutChild(rest), last_run_at: new Date(started).toISOString(), last_status: "running" };
  }));
  return claimed;
}

function markStarted(job, signals, automatic, policy) {
  let claimed = null;
  let unreadable = false;
  updateJobs((jobs) => jobs.map((entry) => {
    if (entry.id !== job.id || entry.watch_revision !== job.watch_revision) return entry;
    // A provider check, another job or even waiting for this file lock
    // can cross midnight. Sample the actual start under the lock.
    const now = Date.now();
    entry = endIfPast(entry, now);
    if (automatic) {
      // Never consume a queued Run now or change a timed mission, even
      // if the user edited this slot while the model was deciding.
      if (!mayStartMission(entry, job, automatic, policy)) return entry;
    } else if (alertOnly(entry) !== alertOnly(job) || entry.next_run_at !== job.next_run_at || !jobDue(entry, jobs, signals, now)) return entry;
    // A previous run may have timed out without leaving yet, including
    // under another scheduler. Leave its next slot intact until it exits.
    if (stoppingChildren.has(job.id) || jobChildAlive(entry)) return entry;
    let slot;
    try { slot = spendSlot(entry, now); }
    catch (error) { unreadable = true; return unreadableSchedule(entry, error); }
    // The user may have edited this very slot while an earlier job ran
    // or the network check was pending. Use the entry we claimed.
    claimed = { job: entry, started: now };
    const started = new Date(now).toISOString();
    // A new run starts clean: an earlier run's error note no longer applies.
    const { last_error: _earlierError, last_run_stem: previousStem, ...rest } = slot;
    return endIfPast({ ...withoutChild(rest), last_run_at: started, last_status: "running",
      ...(automatic && { automatic_run: automatic.key }),
      ...(isEventTask(entry) && { event_check: { started, last: entry.last_run_at, status: entry.last_status, stem: previousStem } }) }, now);
  }));
  if (unreadable) recordDiagnostic("scheduled_job_schedule_unreadable", { job: job.id, phase: "scheduler" });
  return claimed;
}

// Marks the job's due slot as waiting for the network (isWaitingForNetwork,
// src/schedule.js). The mark names the slot, so it ends when the run starts
// (markStarted) or the slot changes. Best effort: the wait goes on without it.
function markWaitingForNetwork(job) {
  try {
    updateJobs((jobs) => jobs.map((entry) => entry.id === job.id && entry.next_run_at === job.next_run_at
      ? { ...entry, waiting_for_network: job.next_run_at } : entry));
  } catch (error) {
    recordDiagnostic("scheduled_job_mark_failed", { job: job.id, phase: "scheduler", error });
  }
}

// kept: bounded fields a direct job's kind keeps on the job (keptFields).
function markFinished(job, result, kept = {}) {
  const stopping = stoppingChildren.get(job.id);
  const quiet = isEventTask(job) && result.quiet;
  const interrupted = isEventTask(job) && !result.runRecord && !result.quiet;
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id
    ? { ...(stopping && entry.child_pid === stopping.pid ? entry : withoutChild(entry)),
      last_status: quiet ? job.last_status : result.outcome, runs: (entry.runs ?? 0) + (quiet ? 0 : 1),
      last_session: quiet ? entry.last_session : result.sessionId ?? null,
      last_run_stem: quiet ? job.last_run_stem : runRecordStem(job.id, result.runRecord),
      ...(quiet && { last_run_at: job.last_run_at }),
      // Counted only for the instruction this run was given.
      ...(Array.isArray(result.tool_groups) && isSuccess(result.outcome) && entry.prompt === job.prompt &&
        { used_tool_groups: rememberToolGroups(entry, result.tool_groups) }),
      ...(interrupted && { enabled: false, next_run_at: null, disabled_reason: "paused", watch_revision: randomUUID() }),
      ...kept } : entry));
}

// Prompt jobs, bots and matching event actions can use an agent. Any other kind is a direct
// job: a feature declares how it runs, with no agent or model (jobKinds in
// src/features/index.js; the Windows admin pack's health checks are one).
const AGENT_JOB_KINDS = new Set([undefined, "bot", "event"]);
export const isDirectJob = (job) => Boolean(job) && !AGENT_JOB_KINDS.has(job.kind);

async function directJobKind(kind) {
  const { featureJobKind } = await import("./features/index.js");
  return featureJobKind(kind);
}

// The fields a direct job's kind keeps on the job entry from its result.
async function keptFields(job, result) {
  if (!isDirectJob(job)) return {};
  try {
    const kept = (await directJobKind(job.kind))?.keep?.(result);
    return kept && typeof kept === "object" ? kept : {};
  } catch { return {}; }
}

// Used when the scheduler itself failed around a job it had claimed.
function markFailed(job) {
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id && entry.last_status === "running"
    ? { ...withoutChild(entry), last_status: "Failed", last_error: "Gizmo's scheduler hit an internal error while running this task." } : entry));
}

function dueJobs(jobs, signals, now = Date.now()) {
  return jobs.filter(job => jobDue(job, jobs, signals, now));
}

// Include downtime and network waits. A folder signal can precede its
// next scheduled poll. Keep normal delays within the 30s poll out of the UI.
function startDelay(job, started) {
  const delayMs = Math.max(0, started - Date.parse(job.next_run_at)) || 0;
  const seconds = Math.floor(delayMs / 1000);
  if (seconds < 30) return { delayMs };
  const elapsed = [seconds >= 60 && `${Math.floor(seconds / 60)}m`, seconds % 60 && `${seconds % 60}s`].filter(Boolean).join(" ");
  return { delayMs, delayText: ` · started ${elapsed} after ${isRunNow(job) ? "it was requested" : "the scheduled time"}` };
}

// ---------------------------------------------------------------------------
// Runs that ended without reporting. A run writes its own record and sends
// its own notification as it finishes (runJobHere). One that timed out,
// crashed, could not start or was cut off with its scheduler never gets that
// far, so the scheduler records and announces it instead. The record is what
// puts a bot's run in the chat with that bot (src/bots.js).
// ---------------------------------------------------------------------------

// What the scheduler says in place of the report the run never gave.
// timeoutMs: the time the run was given, when it timed out.
function silentRunNote(outcome, error, timeoutMs = scheduledRunTimeoutMs()) {
  const check = "Check what it changed before running it again.";
  if (outcome === "Timed out") {
    return `Gizmo stopped this run after ${Math.round(timeoutMs / 60_000)} minutes, the limit for an unattended run, before it reported. ${check}`;
  }
  if (outcome === "Crashed") return `The run's process ended unexpectedly before it reported. ${check}`;
  if (outcome === "Failed to start") return `The run could not be started${error ? `: ${error}` : "."}`;
  if (outcome === INTERRUPTED_STATUS) return INTERRUPTED_NOTE;
  return `The run ended (${outcome}) without leaving a report.`;
}

// Records and announces a run that did neither. run: { started (ISO time),
// outcome, error?, timeoutMs? }. Resolves the path of the run's record or
// null when none could be written.
async function reportSilentRun(job, run, notify) {
  const note = silentRunNote(run.outcome, run.error, run.timeoutMs);
  let path = null, summary;
  try {
    const saved = await saveTaskRun({ ...job, last_run_at: run.started }, {
      started: run.started, finished: new Date().toISOString(), outcome: run.outcome, reply: note,
      ...(run.automatic && { automatic: run.automatic }),
      errors: run.error ? [String(run.error)] : [], sessionId: null, workspace: job.workspace,
      ...(!isDirectJob(job) && { causes: run.outcome === "Timed out" ? [{ cause: "timed_out" }] : [] }),
    }, null, null, writeRunRecord);
    if (!saved) return null;
    path = saved.runRecord;
    summary = saved.summary;
  } catch (error) { recordDiagnostic("scheduled_run_record_failed", { job: job.id, phase: "scheduler", error }); }
  if (notify) {
    try { await notify({ title: noticeTitle(job), message: [summary, `${run.outcome}. ${note}`].filter(Boolean).join(" ").slice(0, 480), job: noticeJob(job), result: { outcome: run.outcome, runRecord: path } }); } catch {}
  }
  return path;
}

// What a run's notification says. A notification is seen outside Gizmo (on
// the lock screen, in the notification centre), so it carries the outcome
// and only the opening of the report: its first sentences, at most
// NOTICE_REPORT_CHARS, without Markdown. The report asks runs to lead with
// what needs the user's attention, so that is what a failure shows. Subagent
// coverage, when a run used helpers, follows it.
const NOTICE_REPORT_CHARS = 200;
function noticeTitle(job) {
  const bot = isEventTask(job) && job.ownerBotId && findJob(job.ownerBotId);
  return [ "Gizmo", bot?.name, job.name ].filter(Boolean).join(" · ").slice(0, 200);
}
const noticeJob = (job) => ({ id: job.id, name: job.name, kind: job.kind ?? null,
  ...(isBotJob(job) && hasTaskThread(job) && { missionThread: true }),
  ...(job.ownerBotId ? { ownerBotId: job.ownerBotId } : {}) });

export function reportOpening(reply, limit = NOTICE_REPORT_CHARS) {
  let paragraph = "";
  for (const part of String(reply ?? "").split(/\n\s*\n/)) {
    // Stop at the first useful paragraph. An unfinished link can end
    // with the report, and a new '[' starts a new candidate label.
    paragraph = part.replace(/^\s{0,3}#{1,6}\s.*$/gm, "").replace(/^\s*[-*+]\s+/gm, "").replace(/[*_`]+/g, "")
      .replace(/\[([^\[\]]*)\]\([^)]*(?:\)|$)/g, "$1").replace(/\s+/g, " ").trim();
    if (paragraph) break;
  }
  if (paragraph.length <= limit) return paragraph;
  const cut = paragraph.slice(0, limit);
  const sentence = cut.search(/[.!?](?=\s[^.!?]*$)/);
  if (sentence > limit / 3) return cut.slice(0, sentence + 1);
  const space = cut.lastIndexOf(" ");
  return space > limit / 2 ? `${cut.slice(0, space).trimEnd()}…` : reportExcerpt(paragraph, limit).report;
}

export function runNoticeMessage(outcome, reply, coverage = null) {
  const opening = reportOpening(reply);
  const helpers = coverage ? ` · Helpers ${coverage.partial ? "partial" : "complete"}${coverage.gaps ? ` (${coverage.gaps} ${coverage.gaps === 1 ? "gap" : "gaps"})` : ""}` : "";
  // A run that went as planned speaks for itself; any other leads with how it ended.
  const lead = isSuccess(outcome) && opening ? opening : `${outcome}${opening ? `: ${opening}` : "."}`;
  return `${lead}${helpers}`.slice(0, 480);
}

// Set by a scheduler whose owner raises run notifications itself (the
// desktop app, so a click opens the run): the run then returns its
// notification in its result instead of showing it. Set as
// EDITH_OWNER_NOTIFIES too, for a run of another release (src/env-names.js).
export const OWNER_NOTIFIES_ENV = "ORION_OWNER_NOTIFIES";

// The desktop notification of a run, for startScheduler's `notify`.
export async function sendRunNotification(args) {
  return (await import("./notify.js")).notifyExecute(args);
}

// Announces a run that reported. Its own notification names a sign-in that
// expired while it ran (signIns, runJobHere). A run without one, such as a
// bot's automatic work, gets a notice for just that. Either way the user hears
// of it once until it changes (src/sign-in-notices.js).
async function announceRun(job, { message, signIns = [] }, notify, result) {
  const send = text => notify({ title: noticeTitle(job), message: String(text).slice(0, 480), ...(result && { job: noticeJob(job), result }) });
  if (!message) return void await reportSignIns(signIns, problems => send(`${causesText(problems)} Sign in under Settings, Accounts.`));
  let shown = false;
  try { shown = !(await send(message))?.error; } catch { /* the report has it all the same */ }
  if (shown) await signInsReported(signIns);
}

// The notice of a run that waits for the user: one for each site and browser
// profile until the sign-in there changes, whichever task asks for it.
async function announceWait(job, result, notify) {
  const { site, profile } = result.waiting;
  await reportSite(site, profile, () => notify({ title: noticeTitle(job), message: result.notice.message, job: noticeJob(job), result }));
}

// The in-process loop. onEvent receives { type: "started"|"finished", job, result };
// a "finished" event has removed: true when the job was removed while it ran.
// onRunStateChange mirrors runInFlight for wake locks. It also sees jobs
// that stop before a report is ready, and never fires for an idle poll.
// notify({ title, message, job, result }) announces a run that could not
// announce itself (sendRunNotification in the apps; without it such a run is
// only recorded). ownerNotifies: every run's notification goes through
// notify (the desktop app's, which a click opens); runs then show none.
// role: who runs the scheduler ("desktop", "terminal" or "background"),
// stated in the lock for schedulerStatus.
// onCheck(): refresh the time of a quiet event check without announcing a run.
// networkReady(): resolves whether the model provider can be reached (the
// apps pass providerReachable, src/provider-reachable.js; without it nothing
// is checked). A due run that needs the model waits while it
// cannot, up to networkWaitMs of waking time, without using its slot: the
// slot is taken only when the run starts (markStarted). now: the clock.
// signInNotice(job, send): tells the user, with send(message), about a problem
// with the accounts a task uses as its run starts (the apps pass
// src/sign-in-check.js's). It never holds up the run.
export function startScheduler({ onEvent = () => {}, onCheck, onRunStateChange, intervalMs = 30_000, runJob = spawnJobProcess, keepAlive = false, notify = null, ownerNotifies = false, role = null,
  networkReady = null, signInNotice = null, networkWaitMs = NETWORK_WAIT_MS, now = Date.now, killRun = killProcessTree, policy = machinePolicy() } = {}) {
  // One queue for ordinary work and one for lightweight alerts. A tick
  // can fill either free queue while the same owner is busy in the other.
  const tasks = { busy: false }, alerts = { busy: false };
  let polling = false;
  const running = () => polling || tasks.busy || alerts.busy;
  // A window may restart during an idle check, but not between claiming
  // a due slot and finishing its report.
  const active = new Set();
  function runStateChanged() {
    try { onRunStateChange?.(active.size > 0); }
    catch (error) { recordDiagnostic("scheduled_run_listener_failed", { phase: "scheduler", error }); }
  }
  // A closed window must not cost a task the slot we just claimed or
  // prevent the remaining interruption reports from being delivered.
  function announce(event) {
    // A poll with no match is invisible in the activity feed and terminal.
    if (isEventTask(event.job) && event.type === "started") return;
    try {
      if (isEventTask(event.job) && event.result?.quiet) onCheck?.();
      else onEvent(event);
    }
    catch (error) { recordDiagnostic("scheduled_run_listener_failed", { phase: "scheduler", error }); }
  }
  let stopped = false;
  let endRuns = false;
  function stopRun(run) {
    if (!run.ended) run.ended = stopRunChild(run.child, killRun);
  }
  // idle() callers, told once no check is running or taking the lock.
  const idleWaiters = new Set();
  // The lock's release after stop() (the file, then its lease): idle() waits
  // for it, so a quit from the tray ends only once the lock is free.
  let released = null;
  function releaseLock() {
    if (!released) {
      retryUnfinished();
      released = releaseSchedulerLock(LOCK_PATH, owner);
    }
    return released;
  }
  async function finishIfIdle() {
    if (running()) return;
    if (stopped) { clearInterval(timer); await releaseLock(); }
    for (const done of idleWaiters) done(true);
    idleWaiters.clear();
  }
  const owner = randomUUID();
  const signals = folderSignals();
  // Runs waiting for the network: "<job id> <slot>" -> when the wait began.
  const waitingForNetwork = new Map();
  let lastTick = null;
  // The network check of this round of due jobs: made once, and again after a run.
  let networkCheck = null;
  // Results whose store write failed; retried every tick so a job is not
  // left "running" forever by one transient write error.
  const unfinished = new Map();

  function finishJob(job, result, kept) {
    try { markFinished(job, result, kept); unfinished.delete(job.id); }
    catch (error) {
      unfinished.set(job.id, { job, result, kept });
      recordDiagnostic("scheduled_job_finish_failed", { job: job.id, phase: "scheduler", error });
    }
  }

  function retryUnfinished() {
    for (const { job, result, kept } of [...unfinished.values()]) finishJob(job, result, kept);
  }

  function checkSignIns(job) {
    // An event task starts at every check, whether or not anything matched.
    if (!signInNotice || !notify || isEventTask(job) || jobRunMode(job) === null) return;
    const send = message => {
      recordDiagnostic("scheduled_job_sign_in_needed", { job: job.id, phase: "scheduler" });
      return notify({ title: noticeTitle(job), message: message.slice(0, 480), job: noticeJob(job) });
    };
    Promise.resolve().then(() => signInNotice(job, send))
      .catch(error => recordDiagnostic("scheduled_sign_in_check_failed", { job: job.id, phase: "scheduler", error }));
  }

  // The start of a run that waited for the user. The entry is taken first, so
  // of two processes one starts it; a task that moved on gives it back.
  async function claimWaiting(job, wait) {
    if (!await claimContinue(job.id, wait.ticket)) return null;
    let claimed = null;
    try { claimed = markContinuing(job, wait); }
    finally { if (!claimed) await unclaimContinue(job.id, wait.ticket); }
    if (claimed) await markContinued(claimed.job, wait, claimed.started);
    return claimed;
  }

  // wait: the entry of a waiting run (src/waiting-runs.js) that goes on.
  async function runDue(candidate, automatic, run, wait) {
    const claimed = wait ? await claimWaiting(candidate, wait) : markStarted(candidate, signals, automatic, policy);
    if (!claimed) return;
    const { job, started } = claimed;
    const began = new Date(started).toISOString();
    signals.checking(job.id);
    const timing = automatic ? { automatic: true, automaticKey: automatic.key } : wait ? {} : startDelay(job, started);
    recordDiagnostic("scheduled_job_started", { job: job.id, duration_ms: timing.delayMs });
    if (!isEventTask(job)) run.name = job.name;
    announce({ type: "started", job, ...timing });
    if (!automatic && !wait) checkSignIns(job);
    let result;
    try {
      result = await runJob(job, {
        onSpawn: (_pid, child) => {
          run.child = child;
          if (endRuns) stopRun(run);
          recordChildProcess(job, began, child, killRun);
        },
        ...(ownerNotifies && notify ? { env: childEnv("OWNER_NOTIFIES", "1") } : {}),
        ...(automatic && { automatic: { ...automatic, started: began }, timeoutMs: 4 * 60_000 }),
        ...(wait && { resume: wait.ticket }),
      });
    }
    catch (error) { result = { outcome: "Failed to start", error: error.message }; }
    finally { run.child = null; }
    // Quitting before an event has been claimed only stopped a read.
    // Everything else is recorded as interrupted and never retried.
    if (run.ended) {
      result = isEventTask(job) && checkingEvent(findJob(job.id)) ? { outcome: "Finished", quiet: true }
        : { outcome: INTERRUPTED_STATUS, error: INTERRUPTED_NOTE };
    }
    // A process can die after writing its report but before handing the
    // outcome back. Its saved status and session also belong in the task.
    if (!result.runRecord && !result.quiet) result = recordedResultSince(job.id, began) ?? result;
    const kept = await keptFields(job, result);
    if (wait) {
      await finishContinue(job.id, wait.ticket)
        .catch(error => recordDiagnostic("scheduled_run_wait_failed", { job: job.id, phase: "scheduler", error }));
    }
    // The job was removed while it ran, and its process stopped with it
    // (removeScheduledJob): nothing is left to finish, record or announce.
    if (!jobExists(job.id)) {
      recordDiagnostic("scheduled_job_removed_while_running", { job: job.id, phase: "scheduler" });
      announce({ type: "finished", job, removed: true, result: { outcome: REMOVED_OUTCOME } });
      return;
    }
    finishJob(job, result, kept);
    // Automatic work shows no notification of its own, whoever runs it.
    if (notify && ownerNotifies && result.waiting) await announceWait(job, result, notify);
    else if (notify && (automatic || ownerNotifies)) {
      await announceRun(job, { message: automatic ? null : result.notice?.message, signIns: expiredSignIns(result.sign_ins) }, notify, result);
    }
    if (!result.runRecord && !result.quiet) {
      const runRecord = await reportSilentRun(job, { started: began, outcome: result.outcome, error: result.error,
        timeoutMs: result.timeoutMs, automatic: automatic?.key }, automatic ? null : notify);
      if (runRecord) result = { ...result, runRecord };
    }
    recordDiagnostic("scheduled_job_finished", { job: job.id, outcome: String(result.outcome).replace(/\s+/g, "_").toLowerCase(), ok: isSuccess(result.outcome) });
    if (!isCompleted(result.outcome) && !result.waiting) {
      reportIncident("scheduled_job_failed", { error: result.error || result.outcome, phase: "scheduler" });
    }
    if (automatic && missionDelivery(findJob(job.id), automatic.key, policy) === "withheld") result = { ...result, quiet: true };
    // A matching event has no start announcement, so show its delay here.
    announce({ type: "finished", job, result, ...((isEventTask(job) || automatic) && timing) });
    return true;
  }

  // The runs that wait for the user, checked on every tick. One whose time
  // ran out or whose task changed ends here, and one left behind by a
  // scheduler that died is let go: it is never started a second time.
  // Returns those still waiting, by task.
  async function settleWaits(jobs, busy) {
    const waits = new Map();
    let entries = [];
    try { entries = waitingEntries(); }
    catch (error) { recordDiagnostic("scheduled_run_wait_failed", { phase: "scheduler", error }); }
    for (const [id, entry] of entries) {
      try { if (await stillWaiting(jobs.find(job => job.id === id), id, entry, busy)) waits.set(id, entry); }
      catch (error) {
        waits.set(id, entry);
        recordDiagnostic("scheduled_run_wait_failed", { job: id, phase: "scheduler", error });
      }
    }
    return waits;
  }

  async function stillWaiting(job, id, entry, busy) {
    if (!job) { await dropWait(id); return false; }
    if (entry.state === "continuing") {
      if (busy || job.last_status === "running") return true;
      // Taken, but never marked as started on the task: nothing ran.
      if (!ranSince(entry, job) && !entry.opened) { await unclaimContinue(id, entry.ticket); return true; }
      await finishContinue(id, entry.ticket);
      return false;
    }
    const reason = waitOver(entry, job, readJobs());
    if (!reason) return true;
    const runRecord = await endWait(job, entry, reason);
    if (!runRecord) return false;
    const result = { outcome: "Partial", runRecord };
    announce({ type: "finished", job, result });
    if (notify) {
      try { await notify({ title: noticeTitle(job), message: `Partial: ${causeText(waitCause(entry))}. ${reason}`, job: noticeJob(job), result }); } catch {}
    }
    return false;
  }

  // A due run whose task still has one waiting is left out, and counted.
  async function skipDue(job, wait) {
    const slot = skipSlot(job, signals);
    if (!slot) return;
    try { await noteSkipped(job.id, wait.ticket, slot); }
    catch (error) { recordDiagnostic("scheduled_run_wait_failed", { job: job.id, phase: "scheduler", error }); }
    recordDiagnostic("scheduled_run_skipped_waiting", { job: job.id, phase: "scheduler" });
    onCheck?.();
  }

  // The runs a dead scheduler left behind (recoverInterruptedJobs): each is
  // recorded and announced once, by the scheduler that took over.
  async function reportInterruptedRuns() {
    while (interruptedRuns.length) {
      const job = interruptedRuns.shift();
      if (!jobExists(job.id)) continue;
      const began = Date.parse(job.last_run_at);
      const started = new Date(Number.isNaN(began) ? Date.now() : began).toISOString();
      const automatic = job.automatic_run;
      const runRecord = await reportSilentRun(job, { started, outcome: INTERRUPTED_STATUS, automatic }, automatic ? null : notify);
      const quiet = automatic && missionDelivery(findJob(job.id), automatic, policy) === "withheld";
      announce({ type: "finished", job, ...(automatic && { automatic: true, automaticKey: automatic }),
        result: { outcome: INTERRUPTED_STATUS, error: INTERRUPTED_NOTE, ...(runRecord && { runRecord }), ...(quiet && { quiet: true }) } });
    }
  }

  // No run is left to send the digest of a task whose last run was skipped
  // or missed. Without a way to announce it, leave it for the next owner.
  async function sendEndedDigests(jobs) {
    if (!notify) return;
    let ended = [];
    try { ended = await takeEndedDigests(jobs); }
    catch (error) { recordDiagnostic("scheduled_digest_failed", { phase: "scheduler", error }); }
    for (const { job, summary } of ended) {
      const runRecord = job.last_run_stem ? `${job.last_run_stem}.md` : null;
      try { await notify({ title: noticeTitle(job), message: summary, job: noticeJob(job), result: { outcome: job.last_status, runRecord } }); } catch {}
    }
  }

  // The computer woke: a wait for the network counts from now, so the
  // hours asleep do not use it up before the network is back.
  function resumed() {
    const time = now();
    for (const key of waitingForNetwork.keys()) waitingForNetwork.set(key, time);
  }

  // Whether a due job may start now as far as the network goes. A direct job
  // needs no model, and a Run now has the user watching: it starts at once
  // and fails with the usual network error. Otherwise it waits while the
  // provider cannot be reached, up to networkWaitMs; then it runs and reports
  // the failure itself. The wait is marked on the job (markWaitingForNetwork),
  // so the Bots and Schedule pages say so whichever process runs the scheduler.
  async function networkAllows(job) {
    if (!networkReady || jobRunMode(job) === null || isRunNow(job)) return true;
    networkCheck ??= Promise.resolve().then(() => networkReady()).then((ready) => ready !== false, () => true);
    const ready = await networkCheck;
    if (stopped) return false;
    const key = `${job.id} ${job.next_run_at}`;
    const since = waitingForNetwork.get(key);
    if (ready || (since !== undefined && now() - since >= networkWaitMs)) {
      if (since !== undefined) {
        waitingForNetwork.delete(key);
        recordDiagnostic(ready ? "scheduled_job_network_back" : "scheduled_job_network_wait_ended", { job: job.id, phase: "scheduler", duration_ms: now() - since });
      }
      return true;
    }
    if (since === undefined) {
      waitingForNetwork.set(key, now());
      markWaitingForNetwork(job);
      recordDiagnostic("scheduled_job_waiting_for_network", { job: job.id, phase: "scheduler" });
    }
    return false;
  }

  // Reserve the whole queue across awaits, including provider checks and
  // notifications. A later tick never joins, restarts or drains a busy queue.
  // continued: the waiting runs the user continued, before the due ones.
  async function runQueue(queue, jobs, automatic, continued = []) {
    if (queue.busy || (!jobs.length && !automatic && !continued.length)) return;
    queue.busy = true;
    try {
      if (automatic) return await runIsolated(automatic.bot, automatic.mission);
      if (queue === tasks) networkCheck = null;
      for (const { job, wait } of [...continued, ...jobs.map(job => ({ job }))]) {
        if (stopped) break;
        if (queue === tasks && !wait && !await networkAllows(job)) continue;
        // Pause scheduling applies even to jobs already listed as due.
        if (stopped || !readTunables().tunables.schedulerEnabled || !beatSchedulerLock(LOCK_PATH, owner)) break;
        await runIsolated(job, undefined, wait);
        if (queue === tasks) networkCheck = null;
      }
    } finally {
      queue.busy = false;
      await finishIfIdle();
    }
  }

  async function tick(request) {
    if (policy.disableScheduledRuns || (stopped && !active.size)) return;
    // Keep the lock fresh through the final run, including a long run
    // finishing after the window closed and we stopped taking new work.
    const held = beatSchedulerLock(LOCK_PATH, owner);
    if (stopped) return;
    const time = now();
    if (lastTick !== null && time - lastTick > intervalMs * SLEEP_GAP_INTERVALS) resumed();
    lastTick = time;
    if (polling || (tasks.busy && alerts.busy)) return;
    const busy = running();
    if (busy && (request || !held)) return;
    if (!readTunables().tunables.schedulerEnabled) { signals.dispose(); return; }
    polling = true;
    let dispatched;
    try {
      if (!busy && !await acquireSchedulerLock(LOCK_PATH, owner, role, intervalMs)) { signals.dispose(); return; }
      if (stopped) return;
      retryUnfinished();
      let jobs = readJobs();
      // A live run can have no child yet, or be saving its final report
      // after exit. Only look for abandoned claims between queues.
      if (!busy) {
        jobs = recoverInterruptedJobs(jobs, unfinished);
        await reportInterruptedRuns();
        if (stopped) return;
        await sendEndedDigests(jobs);
        if (stopped) return;
      }
      signals.sync(jobs);
      const waits = await settleWaits(jobs, busy);
      if (stopped) return;
      const allDue = dueJobs(jobs, signals);
      for (const job of allDue) if (waits.has(job.id)) await skipDue(job, waits.get(job.id));
      const due = allDue.filter(job => !waits.has(job.id));
      // Only the desktop app has the browser the user signed in with.
      const continued = role !== "desktop" ? [] : jobs.filter(job => waits.get(job.id)?.state === "queued").map(job => ({ job, wait: waits.get(job.id) }));
      // Waits whose slot is no longer due (run, removed, rescheduled) end.
      const slots = new Set(due.map((job) => `${job.id} ${job.next_run_at}`));
      for (const key of waitingForNetwork.keys()) if (!slots.has(key)) waitingForNetwork.delete(key);
      // The desktop can offer one action while idle. Scheduled work
      // always wins, and only the lease holder can spend the action.
      if (request && !due.length && !continued.length) {
        const current = findJob(request.bot.id);
        if (current && mayStartMission(current, request.bot, request.mission, policy) &&
            await request.reserve() && !stopped && readTunables().tunables.schedulerEnabled) {
          dispatched = runQueue(tasks, [], request);
        }
      } else {
        dispatched = Promise.all([
          runQueue(tasks, due.filter(job => !alertOnly(job)), undefined, continued),
          runQueue(alerts, due.filter(alertOnly)),
        ]).then(() => undefined);
      }
    } finally {
      polling = false;
      await finishIfIdle();
    }
    return dispatched;
  }

  // One bad job must not stop the others or leave itself marked running.
  async function runIsolated(job, automatic, wait) {
    const run = { token: Symbol(), name: "", child: null, ended: false };
    active.add(run);
    if (active.size === 1) runStateChanged();
    try { return await runDue(job, automatic, run, wait); }
    catch (error) {
      recordDiagnostic("scheduled_job_error", { job: typeof job?.id === "string" ? job.id : undefined, phase: "scheduler", error });
      try { if (!unfinished.has(job.id)) markFailed(job); }
      catch (markError) { recordDiagnostic("scheduled_job_finish_failed", { job: job.id, phase: "scheduler", error: markError }); }
    } finally {
      active.delete(run);
      if (!active.size) runStateChanged();
    }
  }

  const safeTick = () => tick().catch((error) => recordDiagnostic("scheduler_tick_failed", { phase: "scheduler", error }));
  const timer = setInterval(safeTick, intervalMs);
  const first = setTimeout(safeTick, Math.min(5_000, intervalMs));
  if (!keepAlive) { timer.unref?.(); first.unref?.(); }
  return {
    tick: () => tick(),
    startMission: (bot, mission, reserve) => tick({ bot, mission, reserve }),
    // Called when the computer wakes from sleep (the desktop's powerMonitor).
    resumed,
    // Starts nothing more; the lock is released once no check is running.
    // endRun: a run in progress is stopped too (Quit from the tray, #775):
    // its process tree is ended, and it is recorded as interrupted.
    stop({ endRun = false } = {}) {
      stopped = true;
      signals.dispose();
      if (!active.size) clearInterval(timer);
      clearTimeout(first);
      if (!running()) { releaseLock(); return; }
      if (endRun) {
        endRuns = true;
        for (const run of active) stopRun(run);
      }
    },
    // Resolves true once no check is running or taking the lock (and, after
    // stop(), the lock file and its lease are released), or false after
    // timeoutMs. A windowless desktop finishing a run waits for the run's
    // own time limit and final report (timeoutMs: null).
    idle({ timeoutMs = 10_000 } = {}) {
      if (!running()) return Promise.resolve(released).then(() => true);
      return new Promise((resolve) => {
        const done = (value) => { clearTimeout(limit); idleWaiters.delete(done); resolve(value); };
        const limit = timeoutMs === null ? null : setTimeout(() => done(false), timeoutMs);
        limit?.unref?.();
        idleWaiters.add(done);
      });
    },
    get running() { return running(); },
    get runInFlight() { return active.size > 0; },
    get runCount() { return active.size; },
    // The first announced run still going. Empty for a quiet event check.
    get activeTaskName() { return Array.from(active, run => run.name).find(Boolean) ?? ""; },
    // A quit prompt applies to individual runs. A queue can start another
    // run of even the same job while the question is open. Give the desktop
    // a snapshot without exposing the children or the mutable run records.
    get runTokens() { return Array.from(active, run => run.token); },
  };
}

// ---------------------------------------------------------------------------
// Inside the child process: run one job with a headless agent.
// ---------------------------------------------------------------------------

// A task or bot saved by 6.4 or earlier may have been allowed to control
// desktop apps (allow_computer). Gizmo no longer can; its run is told so,
// so that a step needing a desktop app is reported plainly, not worked around.
function desktopControlNote(job) {
  return job.allow_computer === true
    ? "Note: this task was set up when Gizmo could control desktop apps. It no longer can (websites still work in its browser). " +
      "If a step needs a desktop app, do not try another way: say plainly in your report that Gizmo no longer controls desktop apps, and which steps that leaves undone.\n\n"
    : "";
}

function runPrompt(job, bots) {
  if (bots) {
    const bot = isBotJob(job) ? job : bots.findBot(job.ownerBotId);
    if (!bot) throw new Error("The bot for this task no longer exists.");
    return bots.botRunPrompt(bot, new Date(), job);
  }
  return `SCHEDULED TASK "${job.name}" (id ${job.id}), started by Gizmo's scheduler at ${new Date().toLocaleString()}.\n` +
    "Nobody is watching this run. Do not ask questions or wait for replies; operations that need approval are denied. " +
    "Do the task, then finish with a short report of what you found or did, leading with anything that needs the user's attention.\n\n" +
    job.prompt;
}

// Preserve source refs in the private session, not notifications or diagnostics.
function helperCoverage(messages = []) {
  const results = [];
  const calls = new Set(messages.flatMap(message => message.role === 'assistant' ?
    (message.tool_calls ?? []).filter(call => call.function?.name === 'delegate_task').map(call => call.id) : []));
  for (const message of messages) {
    if (typeof message.content !== 'string') continue;
    let text = message.role === 'tool' && calls.has(message.tool_call_id) ? message.content : null;
    if (message.role === 'user' && startsWithMarker(message.content, `${HOST_RESULT_PREFIX}\n`) &&
        message.content.includes('Requested operation: delegate_task\n')) text = message.content.split('\nResult: ').at(-1);
    if (!text) continue;
    // agent_report: subagents (5.0); delegate_findings: helpers in older sessions.
    try { const value = JSON.parse(text); results.push(['agent_report', 'delegate_findings'].includes(value?.action) ? value : { status: 'partial', gaps: ['Subagent did not return a report.'], artifacts: [] }); }
    catch { results.push({ status: 'partial', gaps: ['Subagent result could not be parsed.'], artifacts: [] }); }
  }
  if (!results.length) return null;
  const count = (value, field) => (Array.isArray(value[field]) ? value[field].length : 0);
  return { partial: results.some(value => value.status !== 'complete'),
    gaps: results.reduce((n, value) => n + count(value, 'gaps'), 0),
    artifacts: results.reduce((n, value) => n + count(value, 'artifacts') + count(value, 'findings'), 0),
    changes: results.reduce((n, value) => n + count(value, 'changes'), 0) };
}

async function saveRunSession(agent, job, automaticRun) {
  const { saveSession, pruneScheduledSessions } = await import("./sessions.js");
  const title = `${ownerOf(job) ? "[Bot]" : "[Scheduled]"} ${job.name}`;
  // A matching title alone cannot distinguish an old run from a personal
  // conversation. Only prune marked sessions, after the new save succeeded.
  const saved = saveSession({ ...agent.sessionSnapshot(), title }, { scheduledJob: job.id, scheduledBot: ownerOf(job), automaticRun });
  try { pruneScheduledSessions(job.id, SESSIONS_KEPT_PER_JOB, saved.id); }
  catch (error) { recordDiagnostic("scheduled_session_prune_failed", { job: job.id, phase: "run-job", error }); }
  return saved.id;
}

// A run's conversation is kept as its own scheduled session (saveRunSession).
// The crash-recovery checkpoint the run wrote along the way is then a second
// copy: left behind, it would be listed in History beside the user's chats
// and take one of the places their closed conversations are kept in. It is
// removed once the run's session is saved; a run whose session could not be
// saved keeps its checkpoint, so the conversation is not lost.
async function discardRunCheckpoint(id, job) {
  if (!id) return;
  try {
    const { deleteSession } = await import("./sessions.js");
    deleteSession(id);
  } catch (error) {
    if (error.code !== "ENOENT") recordDiagnostic("scheduled_checkpoint_discard_failed", { job: job.id, phase: "run-job", error });
  }
}

// A direct job runs through its kind's feature: no agent, no model request.
// A kind no loaded feature declares (a health job on a platform without the
// Windows admin pack) fails with a clear error instead of reaching a model.
export async function runDirectJobHere(job, { notify, kind, policy = machinePolicy() } = {}) {
  if (policy.disableScheduledRuns) return { outcome: "Blocked", error: SCHEDULE_BLOCKED };
  // Direct checks can also be invoked on their own, without a schedule.
  const scheduled = jobExists(job.id);
  const definition = kind ?? await directJobKind(job.kind);
  const label = typeof definition?.label === "string" ? definition.label : "Scheduled task";
  const started = new Date().toISOString();
  const errors = [];
  let outcome = "Failed";
  let reply = "";
  let summary = null;
  let message = null;
  let extra = {};
  try {
    if (!definition) throw new Error(`tasks of kind ${job.kind} need a feature that is not available on this platform`);
    const { writeOutputFile } = await import("./output-files.js");
    if (scheduled && !jobExists(job.id)) return removedRunResult(null);
    const result = await definition.run(job, { writeOutput: writeOutputFile });
    // A successful poll with no event keeps its timestamp on the job.
    // Only a change or gap is a report for the user's chat.
    if (result.quiet && result.outcome === "Finished") return { outcome: "Finished", quiet: true };
    outcome = result.outcome;
    reply = String(result.reply ?? "");
    summary = typeof result.summary === "string" ? result.summary : null;
    message = result.notify ?? null;
    extra = result.result && typeof result.result === "object" ? result.result : {};
  } catch (error) {
    errors.push(error.message);
    message = `${label} could not run: ${error.message}`.slice(0, 480);
  }
  if (scheduled && !jobExists(job.id)) return removedRunResult(null);
  const runRecord = writeRunRecord(job, { started, finished: new Date().toISOString(), outcome, reply, errors, sessionId: null,
    evidence: definition?.evidence ?? "direct job (no model)" });
  recordDiagnostic(`${String(job.kind).replace(/[^a-z0-9]/gi, "_").slice(0, 24)}_job_finished`, { job: job.id, ok: isSuccess(outcome), phase: "run-job" });
  if (notify && message) {
    try { await notify({ title: noticeTitle(job), message }); } catch {}
  }
  return { ...extra, outcome, sessionId: null, runRecord, reply: (summary ?? reply).slice(0, 2_000), error: errors[0],
    ...(message ? { notice: { message: String(message).slice(0, 480) } } : {}) };
}

// A task whose folder is gone does not run: in another folder, relative paths
// and the "inside the workspace" approval checks would reach files the task
// was never meant to work on. The run is recorded and announced as failed.
async function failMissingWorkspace(job, { notify, eventReport }) {
  const error = `The task's folder no longer exists: ${job.workspace}. Nothing was run. Restore or reconnect the folder, ` +
    "or set the task up again from the folder it should work in.";
  const started = new Date().toISOString();
  // If the folder disappeared just after a claim, keep the matches in
  // the private report. Never include them in the desktop notification.
  const reply = eventReport ? `${error}\n\n${eventReport}` : error;
  // The record names the task's folder, not the one this process was started in.
  const saved = await saveTaskRun(job, { started, finished: started, outcome: "Failed", reply, errors: [error], sessionId: null,
    causes: [{ cause: "not_found", tool: "list_files" }], workspace: job.workspace, evidence: "not run" }, null, null, writeRunRecord);
  if (!saved) return removedRunResult(null);
  const { runRecord, summary } = saved;
  recordDiagnostic("scheduled_job_workspace_missing", { job: job.id, phase: "run-job" });
  const message = [summary, runNoticeMessage("Failed", error)].filter(Boolean).join(" ").slice(0, 480);
  if (notify) {
    try { await notify({ title: noticeTitle(job), message }); } catch {}
  }
  return { outcome: "Failed", sessionId: null, runRecord, reply: reply.slice(0, 2_000), error, notice: { message } };
}

// With LEARNING_SCHEDULED=1 a run starts a learning review as its task ends,
// and quitting cancels it. The run gives that work time to finish first: not
// past BACKGROUND_SETTLE_MS, and never so long that the owner's timeout
// (limitMs from startedAt) would end the job before its result is reported.
async function settleRunBackground(agent, job, startedAt, limitMs) {
  const budget = Math.min(BACKGROUND_SETTLE_MS, limitMs - RESULT_MARGIN_MS - (Date.now() - startedAt));
  if (budget <= 0 || typeof agent.settleBackground !== "function") return;
  try {
    if (!await agent.settleBackground(budget)) recordDiagnostic("scheduled_background_unfinished", { job: job.id, phase: "run-job" });
  } catch { /* the run's own result is unaffected */ }
}

// What a run returns when its job was removed while it ran. It leaves no run
// record (the job's records went with the job) and sends no notification
// (it would announce something the user deleted). A conversation it already
// saved stays, like the other saved runs of a removed task.
function removedRunResult(sessionId) {
  return { outcome: REMOVED_OUTCOME, sessionId, error: "The task was removed while it was running." };
}

// Resolves after ms, or never when ms is not a number.
function after(ms, value) {
  let timer = null;
  const promise = new Promise((resolve) => { if (Number.isFinite(ms)) timer = setTimeout(resolve, Math.max(0, ms), value); });
  return { promise, clear: () => clearTimeout(timer) };
}

// Runs the task, and stops it when the run's time is up (stopAfterMs), a
// little before its owner would stop the whole process (spawnJobProcess):
// the request is cancelled and given STOP_WAIT_MS to wind down, so its
// conversation can be saved and its record written. Resolves true when the
// time ran out; a failure of the task itself rejects as before.
async function submitWithinLimit(agent, prompt, stopAfterMs, waitMs, options) {
  const work = agent.submit(prompt, options);
  const expiry = after(stopAfterMs, "expired");
  try {
    if (await Promise.race([work.then(() => "done"), expiry.promise]) === "done") return false;
  } finally { expiry.clear(); }
  try { agent.cancel(false, "the run's time limit"); } catch { /* the run is reported either way */ }
  const wound = after(waitMs);
  await Promise.race([work.catch(() => {}), wound.promise]);
  wound.clear();
  return true;
}

// --- A run that waited for the user goes on (src/waiting-runs.js) ------------

const CANNOT_REOPEN = "The run’s saved conversation could not be opened.";

// Why the run may not go on from its entry now, or null.
async function cannotContinue(wait, job, policy) {
  const { changedSince } = await import("./waiting-basis.js");
  const changed = await changedSince(wait, job, readJobs(), policy).catch(() => "What the run relied on could not be checked.");
  return changed ?? (await savedConversation(wait) && Array.isArray(wait.browser) ? null : CANNOT_REOPEN);
}

async function savedConversation(wait) {
  const { loadSession } = await import("./sessions.js");
  try {
    const { conversationId, taskEvidence } = loadSession(wait.session);
    return taskEvidence ? conversationId : null;
  } catch { return null; } // deleted or unreadable
}

// Opens the conversation the run was saved with. /resume reports a problem
// as a message, so what is open afterwards decides. The provider may have
// been changed since: it is asked in the way it works now.
async function reopenRun(agent, wait) {
  const id = await savedConversation(wait);
  if (id) await agent.submit(`/resume ${wait.session} --here`, { keepToolMode: true });
  if (!id || agent.conversationId !== id) throw new Error(CANNOT_REOPEN);
}

// The browser profile a task's run works in: its bot's own, or null for the
// shared one.
function browserProfile(job) {
  try {
    const bot = ownerJob(job, readJobs());
    return bot ? botComputer(bot).profile : null;
  } catch { return null; }
}

// How a request ends that did its work up to the sign-in.
const ENDED_WELL = new Set(["Finished", "Verified", "Partial", "Blocked", "Unknown"]);
const MAX_DONE_LISTED = 20;

// What the model is told as the run goes on. The host's own record says what
// was done; steps still open are in every request (src/agent/unresolved-steps.js).
function continuePrompt(job, wait, agent) {
  const { taskEvidence: task } = agent.sessionSnapshot();
  const done = [task, ...(task.subrecords ?? [])].flatMap(recordedActions).filter(action => action.name !== "browser" && ["submitted", "verified"].includes(action.state));
  const inBrowser = browserStepsText(wait.browser);
  const settled = waitCause(wait).cause === "needs_user" ? "what it asked of them should be done" : "they should be signed in";
  return `/continue ${task.taskId} SCHEDULED TASK "${job.name}" (id ${job.id}) goes on, started by Gizmo's scheduler at ${new Date().toLocaleString()}.\n` +
    `The run stopped because ${siteName(wait)} needed the user. They have chosen Continue, so open ${wait.page ? "the page you needed" : wait.site} again: ${settled} now. ` +
    "Its earlier tabs are closed. If it still asks for the user, do not wait or try to get around it: end the run and report it.\n" +
    "What this run already did stays done, unless a step is uncertain. Do not do any of it again, also not in another way, and never send a form a second time." +
    (done.length ? ` Changes so far: ${describeActions(done, MAX_DONE_LISTED)}.` : "") +
    (inBrowser && ` ${inBrowser}`) +
    " For an uncertain step, or if you cannot tell whether an earlier step took effect, look at what it changed first. If that does not settle it, leave the step and say so.\n" +
    "Nobody is watching this run. Do not ask questions or wait for replies; operations that need approval are denied. " +
    "Do what is left of the task, then finish with one short report on the whole run, leading with anything that needs the user's attention.";
}

// A run that may not go on ends as incomplete, and says why. What the part
// before the wait left open is listed with this report, the last of the run.
async function refuseContinue(job, wait, reason, { notify, startedAt }) {
  const refused = wait.earlier?.refused;
  const facts = joinFacts(wait.earlier, { causes: [waitCause(wait)], accounts: [], errors: [], approval: refused ? { mode: jobRunMode(job), refused: 0 } : null });
  const started = new Date(startedAt).toISOString();
  const reply = [`${causesText(facts.causes)} ${reason} The run did not go on, and nothing more was done.`, skippedNote(wait)].filter(Boolean).join("\n\n");
  const runRecord = writeRunRecord(job, { started, finished: new Date().toISOString(), outcome: "Partial", reply, sessionId: wait.session,
    workspace: job.workspace, evidence: "not run", ...facts });
  const message = `Partial: ${causeText(waitCause(wait))}. ${reason}`;
  recordDiagnostic("scheduled_run_wait_ended", { job: job.id, phase: "run-job" });
  if (notify) {
    try { await notify({ title: noticeTitle(job), message }); } catch {}
  }
  return { outcome: "Partial", sessionId: wait.session, runRecord, reply, notice: { message } };
}

// The run stopped where only the user can go on. Its conversation is
// saved: keep what it needs to go on, and report it as paused. Its task's
// history does not move until the run is over.
async function pauseRun(job, stop, { started, sessionId, wait, doneSteps, browserSteps, usedTools, answer, evidence, facts, observed, policy, notify, profile }) {
  const { runBasis } = await import("./waiting-basis.js");
  const used = { tools: [...usedTools], accounts: facts.accounts };
  const entry = newEntry({ stem: runStem(started), ran: findJob(job.id)?.last_run_at ?? null, started, ...stop, profile, session: sessionId, used, basis: await runBasis(job, ownerJob(job, readJobs()), used, policy), done: doneSteps.digests(), browser: browserSteps.lines(),
    earlier: { causes: facts.causes.filter(cause => causeText(cause) !== causeText(stop)), accounts: facts.accounts, review: facts.review, coverage: facts.coverage,
      refused: facts.approval?.refused, checks: observed?.checks, problem: observed?.problem } }, wait);
  await startWaiting(job, entry);
  const reply = waitingReport(entry, answer);
  const runRecord = writeRunRecord(job, { started, finished: new Date().toISOString(), outcome: WAITING_OUTCOME, reply, sessionId, workspace: job.workspace, evidence,
    ...facts, causes: [waitCause(entry), ...entry.earlier.causes] });
  const result = { outcome: WAITING_OUTCOME, sessionId, runRecord, reply: reply.slice(0, 2_000), notice: { message: waitingNotice(job, entry) },
    waiting: { site: entry.site, profile, ticket: entry.ticket } };
  if (notify) await announceWait(job, result, notify);
  return result;
}

// The note of a run stopped at its time limit (submitWithinLimit).
const stoppedAtLimitNote = (limitMs) => `The run reached its time limit (about ${Math.round(limitMs / 60_000)} minutes, from REQUEST_DEADLINE_MS) ` +
  "and was stopped. What it did so far is saved; check it before running the task again.";

// limitMs: how long this run has before its owner stops it, counted from
// now (runJobCli: from the owner's ORION_JOB_TIMEOUT_MS); the run stops its
// own work RESULT_MARGIN_MS before that. stopWaitMs: how long a stopped run
// may take to wind down, and to quit. resume: the ticket of the waiting run
// this one goes on from (src/waiting-runs.js). hasBrowser: the desktop app
// lends this run its browser, so the run may wait for a sign-in there.
export async function runJobHere(jobId, { createAgent, notify, limitMs = scheduledRunTimeoutMs(), stopWaitMs = STOP_WAIT_MS, policy = machinePolicy(), eventSources, automatic, resume,
  hasBrowser = readEnv(process.env, "BROWSER_CHANNEL") === "1" } = {}) {
  const startedAt = Date.now();
  if (policy.disableScheduledRuns) return { outcome: "Blocked", error: SCHEDULE_BLOCKED };
  const job = findJob(jobId);
  if (!job) return { outcome: "Missing", error: `No scheduled task with id ${jobId}.` };
  let work;
  if (automatic) {
    try {
      const { createPreferences } = await import("./desktop/preferences.js");
      work = await prepareAutomaticWork(job, automatic, policy, createPreferences());
    } catch {
      return { outcome: "Blocked", error: "Automatic work stopped because its assignment, notebook, files or permissions could not be verified." };
    }
  }
  if (isDirectJob(job)) return runDirectJobHere(job, { notify });
  const wait = resume ? await openContinue(job.id, resume) : null;
  if (resume && !wait) return { outcome: "Blocked", error: "This run was no longer waiting for the user, so it did not go on." };
  const refusal = wait && await cannotContinue(wait, job, policy);
  if (refusal) return refuseContinue(job, wait, refusal, { notify, startedAt });
  const event = isEventTask(job) ? await checkEventTask(job, { ...eventSources, policy }) : null;
  if (event?.quiet) return event;
  if (event && !event.context) return runDirectJobHere(job, { notify, policy,
    kind: { label: "Event trigger", evidence: "event check (no model)", run: () => event } });
  if (jobWorkspaceMissing(job)) {
    if (event?.deferFiles) return event.deferFiles();
    return failMissingWorkspace(job, { notify, eventReport: event?.report });
  }
  const { createHeadlessUI } = await import("./headless-ui.js");
  const started = new Date(startedAt).toISOString();
  const requiredSources = isDailyBrief(job) ? requiredBriefSources(job) : null;
  const observations = keepsTaskHistory(job) ? observeTask(startedAt, requiredSources) : null;
  const brief = requiredSources ? (await import("./briefing-run.js")).createBriefingRun(job, { onItems: observations?.briefItems }) : null;
  const { observeCauses, stopsForUser } = await import("./step-causes.js");
  const steps = observeCauses();
  const mayWait = hasBrowser && waitsForSignIn(job);
  const doneSteps = mayWait || wait ? createDoneSteps(wait?.done) : null;
  const browserSteps = doneSteps && createBrowserSteps(wait?.browser);
  const usedTools = new Set(wait?.used.tools);
  const { toolGroupOf } = await import("./toolsets.js");
  const groups = new Set();
  const ui = createHeadlessUI({ job, started, onToolFinished(tool, result) {
    // Done before the wait: refusing it once more leaves nothing undone.
    if (result?.already_done) return;
    steps.observe(tool, result);
    browserSteps?.observe(tool, result);
    if (!result?.not_executed) usedTools.add(tool.name);
    const group = toolGroupOf(tool.name);
    if (group && result && !result.error && !result.not_executed) groups.add(group);
    const pageFailures = brief?.observe(tool, result);
    // A site's sign-in page is what the run waits for, not something it read.
    if (!doneSteps || !stopsForUser(tool, result)) observations?.observe(tool, result, pageFailures);
    event?.observe(tool, result);
    work?.observe(tool, result);
  } });
  // Nobody is at the computer during a run: it never gets the clipboard.
  createAgent ??= (await import("./agent.js")).createAgent;
  // A provider reply can arrive after a task was removed, reassigned or
  // edited. Never teach either bot from the superseded instructions.
  const learningEligible = () => {
    const current = findJob(job.id);
    return Boolean(current && current.created_at === job.created_at && ownerOf(current) === ownerOf(job) &&
      current.workspace === job.workspace && current.prompt === job.prompt && current.history_generation === job.history_generation);
  };
  const agent = createAgent(ui, { headless: true, scheduledJob: job.id, scheduledStarted: started, scheduledBot: ownerOf(job), scheduledPrompt: job.prompt, usedToolGroups: usedToolGroups(job), machinePolicy: policy, learningEligible,
    scheduledApprovalMode: jobRunMode(job), excludeTools: CLIPBOARD_TOOL_NAMES,
    ...((brief || isBriefFollowUp(job)) && { readOnly: true, admitTool: brief?.admit }),
    ...(automatic && { automaticRun: automatic.key }), ...work?.dependencies,
    ...(doneSteps && { doneSteps }) });
  let sessionId = null;
  let evidence = 'unavailable';
  let notes;
  let actionCounts;
  function captureActions(task) {
    if (!task) return;
    evidence = taskReceiptReport(task);
    actionCounts = taskActionCounts(task);
  }
  let coverage = null;
  const errors = [];
  let submitted = false;
  let stoppedAtLimit = false;
  // The bot being run may write its own notebook, and nothing else (features/bots.js).
  const owner = ownerOf(job);
  // Acting on an assignment must not consume a queued conversation or
  // update the notebook used by later follow-up decisions.
  const bots = owner && !work ? await import("./bots.js") : null;
  bots?.setActiveBotRun(owner, { started, policy });
  try {
    // The launcher can start at home when a drive is offline. If it has
    // reconnected, work in the saved folder just as a normal launch would.
    if (job.workspace && job.workspace !== process.cwd()) agent.setDirectory(job.workspace);
    await agent.start();
    if (wait) await reopenRun(agent, wait);
    const prompt = wait ? continuePrompt(job, wait, agent) : work?.prompt ?? (desktopControlNote(job) + runPrompt(job, bots) + taskContext(job, brief?.accountKey) +
      (brief ? `\n\n${brief.instruction}` : "") + (event?.context ?? ""));
    const remaining = limitMs - RESULT_MARGIN_MS - (Date.now() - startedAt);
    if (remaining <= 0) {
      stoppedAtLimit = true;
      throw new Error("The run reached its time limit before the task could start. Nothing was run.");
    }
    // No await between a successful revision check and submission.
    if (event?.beforeSubmit() === false) return await event.returnBatch();
    work?.verify();
    submitted = true;
    stoppedAtLimit = await submitWithinLimit(agent, prompt, remaining, stopWaitMs, wait ? { automatic: true } : undefined);
    if (stoppedAtLimit) errors.push(stoppedAtLimitNote(limitMs));
    const snapshot = agent.sessionSnapshot();
    captureActions(snapshot.taskEvidence);
    notes = snapshot.taskNotes;
    coverage = helperCoverage(snapshot.messages);
    try { sessionId = await saveRunSession(agent, job, automatic?.key); }
    catch (error) { errors.push(`Session not saved: ${error.message}`); }
  } catch (error) {
    if (!submitted && event?.deferFiles && jobWorkspaceMissing(job)) return await event.deferFiles();
    errors.push(error.message);
  } finally {
    if (submitted && !sessionId) {
      try {
        const snapshot = agent.sessionSnapshot();
        coverage ??= helperCoverage(snapshot.messages);
        captureActions(snapshot.taskEvidence);
        sessionId = await saveRunSession(agent, job, automatic?.key);
      } catch { errors.push('Interrupted session could not be saved.'); }
    }
    const checkpoint = agent.recoveryId;
    if (submitted && !stoppedAtLimit) await settleRunBackground(agent, job, startedAt, limitMs);
    // A run out of time does not wait long for its quit: its report comes first.
    try {
      const quitting = agent.quit();
      if (!stoppedAtLimit) await quitting;
      else {
        const quitWait = after(stopWaitMs);
        try { await Promise.race([quitting, quitWait.promise]); } finally { quitWait.clear(); }
      }
    } catch (error) {
      recordDiagnostic("scheduled_job_quit_failed", { job: job.id, phase: "run-job", error });
      errors.push("The run could not finish closing its resources.");
    } finally { bots?.setActiveBotRun(null); }
    if (sessionId) await discardRunCheckpoint(checkpoint, job);
  }
  if (!jobExists(job.id)) return removedRunResult(sessionId);
  if (event) await event.rememberOutputs();
  // The request's own outcome, as the terminal and the desktop chat show it
  // (src/agent/request.js); a helper's partial report is already in it. Only
  // a run that never reported one is judged from its session.
  let reported = stoppedAtLimit ? "Timed out" : ui.outcome ?? (errors.length ? "Needs attention" : coverage?.partial ? "Partial" : "Finished");
  const sources = brief?.report();
  // Filter the complete text before an excerpt can split a page reference.
  const reportText = brief?.reportText ?? (text => text);
  let answer = reportText(ui.finalReply ?? "");
  // A final reply has no tool dispatch to recheck the assignment. Keep
  // the host's receipt for any files already created, but not stale advice.
  // A run that already stopped for this reason can still hold that reply.
  if (work) {
    try { work.verify(); }
    catch {
      if (isCompleted(reported)) reported = "Needs attention";
      answer = "The assignment, notebook, files or permissions changed during automatic work. Check any files already saved before using them.";
    }
  }
  // The site the run waited for never showed a page: the run still needs it.
  const unreached = wait && !steps.stop() && !gotPast(wait, steps.sites()) ? [waitCause(wait)] : [];
  const causes = runCauses([...(stoppedAtLimit ? [{ cause: "timed_out" }] : []), ...unreached, ...steps.causes(), ...(wait?.earlier?.causes ?? [])]);
  const signIns = expiredSignIns(causes);
  // A task with a history says what its steps missed as it is saved
  // (src/task-continuity.js). Any other run counts as complete, unless an
  // expired sign-in kept it from an account.
  const missed = !observations && (signIns.length || (wait && causes.length)) ? causesText(causes) : "";
  if (missed) reported = partialOutcome(reported);
  const continued = wait && [`${waitedFor(wait)} It began at ${new Date(wait.started).toLocaleString()}.`, skippedNote(wait)].filter(Boolean).join(" ");
  // Without the whole list of its changes, a run that went on could make one twice.
  const stop = mayWait && steps.stop();
  const listed = doneSteps?.complete() && browserSteps.complete();
  const unlisted = stop && !listed ? "The run did not wait: it made more changes than Gizmo keeps count of to avoid making one twice." : "";
  const report = [missed, unlisted, continued, work?.report(), sources?.text, answer, event?.report].filter(Boolean).join("\n\n");
  const reportErrors = [...errors, ...ui.errors].map(reportText);
  // The mode the run worked in and how many steps it refused (counts only).
  const approval = submitted ? { mode: agent.approvalMode, refused: ui.refusedSteps } : null;
  const facts = joinFacts(wait?.earlier, { causes, accounts: steps.accounts(), errors: reportErrors, approval, coverage, actionCounts, provider: ui.provider, review: ui.review,
    ...(sources && { requiredSources, sourceChecks: sources.checks }) });
  const observed = joinChecks(wait?.earlier, observations?.result());
  const profile = mayWait || wait ? browserProfile(job) : null;
  if (mayWait || wait) await sitesWork(steps.sites(), profile);
  if (stop && listed && sessionId && !stoppedAtLimit && !reportErrors.length && ENDED_WELL.has(reported) && !(wait && Date.parse(wait.until) <= Date.now())) {
    return pauseRun(job, stop, { started, sessionId, wait, doneSteps, browserSteps, usedTools, answer, evidence, facts, observed, policy, notify, profile });
  }
  if (doneSteps && observed && causes.some(({ cause }) => isUserCause(cause))) {
    observed.problem ??= STEP_PROBLEM;
    delete observed.lenient;
  }
  const saved = await saveTaskRun(job, { started, finished: new Date().toISOString(), outcome: executionOutcome({ ...facts, outcome: reported }),
    reply: report, sessionId, workspace: job.workspace, evidence, ...facts, ...(automatic && { automatic: automatic.key }) },
    observed, notes, writeRunRecord, brief?.accountKey);
  if (!saved) return removedRunResult(sessionId);
  const { record: { outcome, reply }, runRecord } = saved;
  if (sessionId && !stoppedAtLimit && !reportErrors.length && !wait) await ui.saveReview(sessionId);
  // Keep a complete brief's most important item in the notification.
  const opening = runNoticeMessage(outcome, (isSuccess(outcome) && reply === report && answer) || reply || (reportErrors[0] ?? ""), coverage);
  let message = !work && saved.notify && (event ? event.notice(outcome, signIns.length ? causesText(causes) : "") : [saved.summary, opening].filter(Boolean).join(" "));
  // A digest or a long opening may not get to it.
  if (message && signIns.some(problem => !message.slice(0, 480).includes(causeText(problem)))) message = `${causesText(signIns)} ${message}`;
  message &&= message.slice(0, 480);
  await signInsWork(steps.working());
  if (notify) await announceRun(job, { message, signIns }, notify);
  return { outcome, sessionId, runRecord, reply: reply.slice(0, 2_000), error: reportErrors[0], ...(message && { notice: { message } }), ...(signIns.length && { sign_ins: signIns }),
    ...(!work && { tool_groups: [...groups] }) };
}

async function useOwnersBrowser() {
  const [{ setBrowserHost }, { createRunBrowserHost }] = await Promise.all([import("./browser/host.js"), import("./browser/run-channel.js")]);
  setBrowserHost(createRunBrowserHost());
}

// The time this run's process has left before its owner stops it: what the
// owner said (JOB_TIMEOUT_ENV) less the time since this process started.
// Run by hand, without an owner, the same limit an owner would set.
function runTimeLeft() {
  const given = Number(readEnv(process.env, "JOB_TIMEOUT_MS"));
  const limit = Number.isSafeInteger(given) && given > 0 ? given : scheduledRunTimeoutMs();
  return limit - Math.round(process.uptime() * 1000);
}

// Entry point for `node src/main.js run-job <id>`.
// The owner reads the result from stdout; the job then disconnects its IPC
// channel so nothing keeps the process alive (a listening channel would hold
// it open until the owner's timeout).
export async function runJobCli(jobId) {
  const disarm = readEnv(process.env, "SCHEDULED_CHILD") === '1' ? installScheduledJobFence() : null;
  try {
    // The scheduler's owner may raise this run's notification itself.
    const notify = readEnv(process.env, "OWNER_NOTIFIES") === "1" ? null : sendRunNotification;
    // Direct jobs (health checks) never load the agent (and so never reach a model).
    const automatic = parseMissionArgument(jobId);
    const resumed = readContinueArgument(jobId);
    const job = automatic ? null : findJob(resumed?.id ?? jobId);
    // The run's browser tool asks the desktop app that started it, or says
    // that none did (src/browser/run-channel.js).
    if (disarm && !automatic && !isDirectJob(job)) await useOwnersBrowser();
    const result = isDirectJob(job) ? await runDirectJobHere(job, { notify })
      : await runJobHere(automatic?.id ?? resumed?.id ?? jobId, { resume: resumed?.ticket, notify: automatic ? null : notify, limitMs: runTimeLeft(), automatic: automatic?.mission });
    await new Promise((resolve) => process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(result)}\n`, () => resolve()));
    return result;
  } finally {
    if (disarm) { disarm(); if (process.connected) process.disconnect(); }
  }
}
