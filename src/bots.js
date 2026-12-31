// Each specialist has a profile, a conversation and a notebook. A profile's
// original mission remains runnable on demand or on its old schedule.
// Additional tasks keep their own instructions, timing and run records.
// The scheduler runs them in the same queue as every other job.
//
// A specialist's standing instructions and earlier notes are shared across
// its tasks in ~/.edith/bots/<id>.md. Progress belongs to each task. Gizmo's
// own notebook is edited only through Memory. The previous version is kept for one-step undo, and
// every version (the last NOTEBOOK_VERSIONS_KEPT) in ~/.edith/bots/<id>.history
// with who wrote it, for its diffs and Restore.
//
// Each bot also has a chat (botChatBrief below): the user talks to the bot
// about its work, corrects it, or has it do the task while they watch. Each
// schedule keeps its own reports. Only manual-only missions post to chat.
import { readFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { removeTree, removeTreeSync } from "./core/remove-tree.js";
import { knowledgeRoot, withBotKnowledge } from "./bot-knowledge.js";
import { learningGuard, learningMode, queueSuggestion, readLearningConfig, readNotebookLearning } from "./learning/state.js";
import { eventLabel, isEventTask } from "./event-task.js";
import { pruneFileChanges } from "./file-undo-store.js";
import { checkBotQueues } from "./task-queue.js";
import { openWorkStore } from "./open-work.js";
import { addsTaskProgress } from "./task-notes.js";
import { withMovedHistory } from "./task-continuity.js";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { workspaceDirectory } from "./workspace.js";
import { scheduleSlot } from "./schedule-spec.js";
import { isBriefFollowUp, isDailyBrief, MORNING_BRIEFING, withBriefScope } from "./daily-brief.js";
import { applyComputerChoice, checkComputerSettings, computerLocations } from "./bot-computer.js";
import { processAlive } from "./process-owner.js";
import { systemFolderLabel } from "./start-folder.js";
import { BOTS_DIR } from "./constants.js";
import { readJobs, updateJobs, updateJobsAsync, addJob, addJobAsync, findJob, queueJobRun, queueJobRunAsync, parseSchedule, isOnDemand, isBotJob, isRunNow, nextRunAfter, resumeSlot, sameSchedule, convertJobToBot, convertJobToBotAsync, checkJobName, checkJobPrompt, checkJobApprovalMode } from "./schedule.js";
import { automaticStamp, isRunStart, listRunStems, readRun as readRunRecord, runStartedOf, runStem, summarizeRun } from "./run-records.js";
import { missionDeliveries } from "./automatic-work.js";
import { removeScheduledJob, removeScheduledJobAsync } from "./scheduler.js";
import { containsSecret, redactText } from "./learning/redact.js";
import { forgetTeamBot } from "./learning/teamwork.js";
import { lineDiff } from "./learning/skill-file.js";
import { recordDiagnostic } from "./diagnostics.js";
import { defineStore, writeWholeFile } from "./core/store.js";
import { withStoreLock, withStoreLockAsync } from "./store-file.js";
import { clipLine } from "./plain-text.js";
import { NOT_SHARED, reportExcerpt, REPORT_NOTICE, UNSAVED_REPORT_NOTICE, REPORT_PAGE_CHARS } from "./run-report-text.js";
import { executionLine } from "./run-outcome.js";
import { skippedApproval, skippedExplanation } from "./run-review-facts.js";
import { isBotId } from "./bot-tasks.js";
import { MAIN_BOT_IDENTITY } from "./bot-mentions.js";
import { isReplyId } from "./reply-records.js";
import { checkSpecialty, checkContributions } from "./bot-profile.js";
import { instructionsToRestore, recordInstructions } from "./bot-instructions.js";
export { isBotId, BOT_ID_PATTERN } from "./bot-tasks.js";
import { refusedStepsLine } from "./approval-wording.js";

export const MAX_NOTEBOOK_CHARS = 8_000;
export const MAX_MISSION_CHARS = 8_000;
const RECENT_RUNS_IN_PROMPT = 3;
const RUN_SUMMARY_CHARS = 240;

// The bot this process is running unattended, if any (one job per process),
// and when that run started (its run record's name): the notebook it writes
// is recorded as that run's.
let activeBotRun = null;
let activeRunStarted = null;
// Pin the revision shown to the run and the permission it started with.
let activeRunRevision = null;
let activeRunMode;
export function setActiveBotRun(id, { started = null, policy } = {}) {
  activeBotRun = id ?? null;
  activeRunStarted = activeBotRun && isRunStart(started) ? started : null;
  activeRunRevision = null;
  activeRunMode = activeBotRun ? learningGuard({ initial: readLearningConfig().mode, tool: "bot_notebook", policy }) : null;
}
export function getActiveBotRun() { return activeBotRun; }
export function activeBotRunStarted() { return activeRunStarted; }

function checkId(id) {
  if (!isBotId(id)) throw new Error("Invalid bot id.");
  return id;
}

const pendingChatPath = (id) => join(BOTS_DIR, `${checkId(id)}.chat.json`);
// The main bot has a user-edited notebook but no specialist profile, run
// queue or tool id. Older readers ignore this non-job file name.
const notebookOwner = id => id === MAIN_BOT_IDENTITY.id ? id : checkId(id);
const notebookPath = (id) => join(BOTS_DIR, `${notebookOwner(id)}.md`);
const previousNotebookPath = (id) => join(BOTS_DIR, `${notebookOwner(id)}.previous.md`);
const reportedPath = (id) => join(BOTS_DIR, `${checkId(id)}.reported`);
const historyDirectory = (id) => join(BOTS_DIR, `${notebookOwner(id)}.history`);

// A bot's files on the store layer (src/core/store.js, #778). A damaged file
// is set aside as <file>.unreadable-<time> and reported, never read as
// something else or written over:
//   the notebook (<id>.md) and its previous version (<id>.previous.md, which
//   may be empty: the notebook was empty before the last change) are config
//   stores, so each save keeps a .bak that a damaged file is restored from.
//   Notebooks never hold control characters (validateNotebook), so a file
//   with them is damaged; a notebook is never written empty.
//   The reported-through marker (<id>.reported) and the chat queue
//   (<id>.chat.json) are records, read as empty once set aside.
// Nothing lists the bots folder, so the copies never show up as a bot's file.
const NOTEBOOK_GARBAGE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
function checkNotebookText(text) {
  if (NOTEBOOK_GARBAGE.test(text)) throw new Error("The notebook file holds control characters.");
  return text;
}
const notebookStore = (path, allowEmpty = false) => defineStore({ name: "bot-notebook", path, parse: checkNotebookText, format: (text) => text,
  empty: () => null, allowEmpty });
const previousNotebookStore = (id) => notebookStore(previousNotebookPath(id), true);
const reportedStore = (id) => defineStore({ name: "bot-reported", path: reportedPath(id), kind: "record", parse: checkNotebookText,
  format: (text) => text, empty: () => null });

function parsePendingChat(text) {
  const stored = JSON.parse(text);
  if (!Array.isArray(stored?.exchanges)) throw new Error("Not a bot's queued chat.");
  return stored;
}
const pendingChatStore = (id) => defineStore({ name: "bot-chat-queue", path: pendingChatPath(id), kind: "record", parse: parsePendingChat,
  format: (value) => JSON.stringify(value), empty: () => ({ exchanges: [] }) });

export function listBots(jobs = readJobs()) {
  return jobs.filter(isBotJob);
}

export function tasksOf(id, jobs = readJobs()) {
  return isBotId(id) ? jobs.filter(job => job.ownerBotId === id) : [];
}

export function findBot(id) {
  const job = findJob(checkId(id));
  return isBotJob(job) ? job : null;
}

function requireBot(id) {
  const bot = findBot(id);
  if (!bot) throw new Error(`No bot with id ${id}.`);
  return bot;
}

// approvalMode: "auto" or "ask" for its unattended runs (src/schedule.js),
// or undefined for none (its runs then work on their own; jobRunMode).
export function createBot(fields) {
  return addJob(newBotJob(fields, "tool"));
}

// The *Async writers here are for the desktop's main process: waiting for
// the schedule file's lock never holds up the window (#915).
export async function createBotAsync(fields) {
  return addJobAsync(newBotJob(fields, "profile"));
}

function newBotJob({ name, mission, specialty, contributions, schedule, workspace = workspaceDirectory(), approvalMode, computer, firstTask,
  enabled, starter, workMode }, instructionSource) {
  return { kind: "bot", name, schedule, prompt: mission, specialty, contributions, workspace, approvalMode, computer, firstTask,
    enabled, starter, workMode, instructionSource };
}

// A scheduled task becomes a bot ("Make this a bot"): the same job, so its
// id, runs and their records carry over, and so does its approval mode.
// Its chat is owed its newest run's report, as a new bot's is. Returns the
// bot.
export function botFromScheduledTask(id) {
  checkId(id);
  return convertJobToBot(id);
}

export async function botFromScheduledTaskAsync(id) {
  checkId(id);
  return convertJobToBotAsync(id);
}

// changes: { name?, mission?, specialty?, schedule?, enabled?, approvalMode? }. A
// schedule of null/"" makes the bot on-demand. approvalMode comes from the
// Bots page only: bot_update never changes it.
export function updateBot(id, changes = {}, now = Date.now()) {
  const edit = botEdit(id, changes, now, "tool");
  updateJobs(edit.change);
  return edit.updated();
}

export async function updateBotAsync(id, changes = {}, now = Date.now()) {
  const edit = botEdit(id, changes, now, "profile");
  await updateJobsAsync(edit.change);
  return edit.updated();
}

export async function restoreInstructionsAsync(id, review, now = Date.now()) {
  const edit = botEdit(id, {}, now, review.undo ? "undo" : "restore", review);
  await updateJobsAsync(edit.change);
  return edit.updated();
}

// Only Activity can grant a new draft permission to approach the user.
// A scheduled mission or Run now is never permission to take other actions.
export async function allowBotWork(id, actions) {
  checkId(id);
  await updateJobsAsync(jobs => {
    const bot = jobs.find(job => isBotJob(job) && job.id === id);
    if (!bot || bot.outreach_since === undefined || bot.starter || bot.approval_mode !== "ask" ||
        (actions ? !bot.outreach_since || !bot.enabled : bot.outreach_since !== null)) {
      throw new Error("Review this bot’s automatic follow-ups first.");
    }
    if (bot.last_status === "running" || bot.pause_after_run || isRunNow(bot) || (bot.schedule && !bot.enabled)) {
      throw new Error("Wait for the run to finish or resume the paused schedule first.");
    }
    if (actions && (bot.schedule || isDailyBrief(bot) || isBriefFollowUp(bot))) {
      throw new Error("Automatic actions cannot change permissions for this scheduled or read-only mission.");
    }
    const next = { ...bot, enabled: true, approval_mode: actions ? "auto" : "ask",
      outreach_since: new Date().toISOString() };
    return jobs.map(job => job === bot ? next : job);
  });
}

// updateBot's change of the job list; updated() is the bot as saved.
function botEdit(id, changes, now, by, review) {
  checkId(id);
  let updated = null;
  const change = (jobs) => jobs.map((job) => {
    if (job.id !== id || !isBotJob(job)) return job;
    // Enabling automatic work in Activity must not start a schedule that
    // someone added after the panel opened. Check under the schedule lock.
    if (changes.onDemandOnly && job.schedule) throw new Error("This bot now has a schedule. Review it in Scheduled tasks.");
    // A quiet bot or a paused briefing has its own review for this.
    if (changes.onDemandOnly && (job.outreach_since === null || job.starter)) throw new Error("Review this bot’s automatic follow-ups first.");
    const next = { ...job };
    if (changes.name !== undefined) next.name = checkJobName(changes.name, "name must not be empty.");
    const mission = review ? instructionsToRestore(job, review) : changes.mission;
    if (mission !== undefined) next.prompt = checkJobPrompt(mission, { field: "mission", max: MAX_MISSION_CHARS });
    // An existing bot can receive a new assignment. Preserve its original
    // identity and leave the date alone when a form just resaves the text.
    if (next.prompt !== job.prompt) {
      next.mission_updated_at = new Date(now).toISOString();
      recordInstructions(next, job, by, review?.version);
      delete next.specialty_ai;
      delete next.specialty_rejection;
      delete next.continuity;
      next.history_generation = randomUUID();
    }
    if (changes.specialty !== undefined) {
      const specialty = checkSpecialty(changes.specialty);
      if (specialty) next.specialty = specialty;
      else delete next.specialty;
    }
    if (changes.contributions !== undefined) {
      const shared = checkContributions(changes.contributions);
      if (shared) next.contributions = shared;
      else delete next.contributions;
    }
    if (changes.enabled !== undefined) next.enabled = changes.enabled === true;
    if (changes.approvalMode !== undefined) next.approval_mode = checkJobApprovalMode(changes.approvalMode);
    if (changes.schedule !== undefined) {
      const parsed = isOnDemand(changes.schedule) ? null : parseSchedule(changes.schedule);
      // The same schedule spelled another way stays as it was written.
      if (!sameSchedule(parsed?.spec ?? null, job.schedule)) {
        if (parsed && !nextRunAfter(parsed, now)) throw new Error("That schedule never runs in the future.");
        next.schedule = parsed?.spec ?? null;
      }
    }
    // Pausing or resuming by hand replaces "pause again after this run".
    if (changes.enabled !== undefined) delete next.pause_after_run;
    // The edit form always sends the schedule, in its own spelling; only a
    // real change moves the next run (renaming an "every 1d" bot must not
    // push it a day out).
    const scheduleChanged = changes.schedule !== undefined && next.schedule !== job.schedule;
    // The reviewed, read-only task is the starter's schedule. Resuming
    // the parent instead would run a second, unrestricted assignment.
    if (job.starter === MORNING_BRIEFING && ((!job.enabled && next.enabled) || (scheduleChanged && next.schedule))) {
      throw new Error("Review Morning briefing setup in Tasks first.");
    }
    // Removing the timing must not suddenly deliver the old schedule's
    // backlog to chat. Keep its history available under Activity.
    if (scheduleChanged && !next.schedule) next.missionThread = true;
    const enabledChanged = changes.enabled !== undefined && next.enabled !== job.enabled;
    if (scheduleChanged || enabledChanged) {
      // A queued run (Run now) survives a schedule edit; otherwise the next
      // slot follows the (new) schedule. An unchanged schedule is resumed as
      // a scheduled task's is (resumeSlot): an interval keeps counting from
      // the last run.
      const queued = isRunNow(job);
      const slot = !next.enabled || !next.schedule ? null : scheduleChanged ? scheduleSlot(next.schedule, now, next.last_run_at) : resumeSlot(next, now);
      next.next_run_at = queued && next.enabled ? job.next_run_at : slot ? new Date(slot).toISOString() : null;
    }
    updated = withBriefScope(next);
    return updated;
  });
  function savedBot() {
    if (!updated) throw new Error(`No bot with id ${id}.`);
    return updated;
  }
  return { change, updated: savedBot };
}

function reviewedTaskIds(bot, jobs) {
  const ids = tasksOf(bot.id, jobs).map(task => task.id);
  if (bot.schedule) ids.push(bot.id);
  return ids;
}

// Going back to a system folder needs the user's word for that folder
// (settings.systemFolder), once. Returns the folder to remember as chosen.
function chosenSystemFolder(bot, choice, confirmed) {
  const { original } = computerLocations(bot);
  if (choice.ownFolder || original === bot.workspace || original === bot.system_folder_ok) return null;
  const label = systemFolderLabel(original);
  if (label && confirmed !== original) throw new Error(`${original} is ${label}. Confirm that this bot should work there, or use your home folder.`);
  return label && original;
}

// A download can take much longer than a schedule write. Capture the
// review before waiting, then repeat the checks inside the lock. Older
// internal callers without a preview are bound to the initial snapshot.
export async function changeBotComputer(id, settings, checkIdle, waitForDownloads) {
  checkId(id);
  const choice = checkComputerSettings(settings);
  const wait = settings.waitForDownloads ?? true;
  const ids = settings.taskIds;
  if (typeof wait !== "boolean" || (ids !== undefined && (!Array.isArray(ids) || !ids.every(isBotId) || new Set(ids).size !== ids.length))) {
    throw new Error("Invalid folder and browser profile review.");
  }
  let expected = ids && new Set(ids);
  let revision = settings.revision;
  function check(jobs) {
    const bot = jobs.find(item => item.id === id && isBotJob(item));
    if (!bot) throw new Error("This bot is no longer available.");
    const current = reviewedTaskIds(bot, jobs);
    expected ??= new Set(current);
    if (expected.size !== current.length || current.some(task => !expected.has(task))) {
      throw new Error("The task list changed. Review the updated tasks before saving.");
    }
    const locations = computerLocations(bot);
    if (revision === undefined) revision = locations.revision;
    if (revision !== locations.revision) throw new Error("The folder or browser profile changed. Review the new settings before saving.");
    if ([bot, ...tasksOf(id, jobs)].some(job => job.last_status === "running" || processAlive(job.child_pid, job.child_started))) {
      throw new Error("Wait for this bot's scheduled work to finish first.");
    }
    return bot;
  }
  check(readJobs());
  if (wait) await waitForDownloads?.();
  let profile;
  await updateJobsAsync(jobs => {
    const bot = check(jobs);
    checkIdle?.(wait);
    const chosen = chosenSystemFolder(bot, choice, settings.systemFolder);
    const { computer, workspace } = applyComputerChoice(bot, choice);
    profile = { ...withMovedHistory(bot, workspace), computer, ...(chosen && { system_folder_ok: chosen }) };
    return jobs.map(job => job === bot ? profile : job.ownerBotId === id ? withMovedHistory(job, workspace) : job);
  });
  return profile;
}

// Queues a run: the scheduler starts it on its next check (within a minute).
export function queueBotRun(id, now = Date.now()) {
  requireBot(id);
  // A paused bot runs this once and stays paused (queueJobRun).
  return queueJobRun(id, undefined, now);
}

export async function queueBotRunAsync(id, now = Date.now()) {
  requireBot(id);
  return queueJobRunAsync(id, undefined, now);
}

// Bind a confirmation to the bot and tasks the user saw. The same check
// runs under the schedule lock, including for an approval in a message.
// Run progress alone never invalidates the review. checkSharing: the same for
// the shared results the user saw (sharingCheck, src/shared-results.js).
export function botRemovalCheck(bot, review, profile, checkSharing) {
  let expected;
  return (jobs = readJobs(), removed) => {
    const bots = listBots(jobs);
    const current = bots.find(other => other.id === bot.id);
    if (!current || (removed && current !== removed)) throw new Error("That bot no longer exists.");
    if (current.name !== bot.name) throw new Error("The bot was renamed. Review it before deleting.");
    checkBotQueues(bot.id);
    const ids = reviewedTaskIds(current, jobs);
    expected ??= new Set(review?.taskIds ?? ids);
    if ((review && ids.length !== review.tasks) || ids.length !== expected.size || ids.some(id => !expected.has(id))) {
      throw new Error("The task list changed. Review this bot’s tasks before deleting it.");
    }
    checkSharing?.();
    if (profile && current.computer?.key !== profile) throw new Error("This bot’s browser changed. Review it before deleting.");
    if (profile && bots.some(other => other !== current && other.computer?.key === profile)) throw new Error("Another bot uses this browser profile.");
    return ids.length;
  };
}

// Delete the bot's library, notebooks and run records. Saved conversations
// stay in the session store with their original owner. Stop active runs
// before removing files (removeScheduledJob).
export function deleteBot(id, check) {
  const bot = requireBot(id);
  const root = knowledgeRoot(id);
  const removed = removeScheduledJob(id, check ?? botRemovalCheck(bot));
  pruneFileChanges({ botId: id });
  for (const store of botStores(id)) withStoreLock(store.path(), store.remove);
  removeTreeSync(historyDirectory(id));
  withStoreLock(root, () => removeTreeSync(root));
  try { forgetTeamBot(id); }
  catch { recordDiagnostic("teamwork_cleanup_failed", {}); }
  return removed;
}

export async function deleteBotAsync(id, check) {
  const bot = requireBot(id);
  const root = knowledgeRoot(id);
  const removed = await removeScheduledJobAsync(id, check ?? botRemovalCheck(bot));
  pruneFileChanges({ botId: id });
  for (const store of botStores(id)) await withStoreLockAsync(store.path(), store.remove);
  // Wait for any pending save. The job is gone, so later saves are
  // refused and we can remove large libraries without holding the lock.
  await withStoreLockAsync(root, () => {});
  await removeTree(historyDirectory(id));
  await removeTree(root);
  try { await forgetTeamBot(id, true); }
  catch { recordDiagnostic("teamwork_cleanup_failed", {}); }
  return removed;
}

// Once the job is gone, let writers already holding their locks finish
// before removing what they saved. Later writers check the job under lock.
function botStores(id) {
  return [notebookStore(notebookPath(id)), previousNotebookStore(id), pendingChatStore(id), reportedStore(id), openWorkStore(id)];
}

export function readNotebook(id) {
  return (notebookStore(notebookPath(id)).read() ?? "").trim();
}

// A number that stands for the notebook exactly as it is stored now: its
// text and the moment it was written (0: there is none). A notice about a
// notebook change carries the number of the notebook it produced, so its Undo
// can tell whether that notebook is still the current one. Rewriting the same
// text later gives another number: that is a different change to undo.
export function notebookVersion(id) {
  return notebookStamp(id, readNotebook(id));
}

function notebookStat(id) {
  try { return statSync(notebookPath(id)); } catch { return null; }
}

// The desktop can look for changed notes without opening every notebook.
export function notebookUpdatedAt(id) {
  return Math.floor(notebookStat(id)?.mtimeMs ?? 0);
}

function notebookStamp(id, text, info = notebookStat(id)) {
  if (!text) return 0;
  return createHash("sha256").update(`${info?.mtimeMs ?? 0}\n${text}`).digest().readUIntBE(0, 6) || 1;
}

export function notebookInfo(id) {
  const text = readNotebook(id), file = notebookStat(id);
  return { text, revision: notebookStamp(id, text, file), updated: file?.mtime.toISOString() ?? null, hasPrevious: readPreviousNotebook(id) !== null };
}

export function validateNotebook(text) {
  if (typeof text !== "string") throw new Error("notebook must be text.");
  const trimmed = text.trim();
  if (trimmed.length > MAX_NOTEBOOK_CHARS) throw new Error(`The notebook is limited to ${MAX_NOTEBOOK_CHARS} characters; condense it (merge duplicates, drop stale details).`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) throw new Error("The notebook contains control characters.");
  if (containsSecret(trimmed)) throw new Error("The notebook looks like it contains a password, token or key. Remove it; never store secrets in a notebook.");
  return trimmed;
}

// The stored previous version: its text ("" when the notebook was empty
// before the last change), or null when no change has been kept yet.
function readPreviousNotebook(id) {
  return previousNotebookStore(id).read()?.trim() ?? null;
}

// ---------------------------------------------------------------------------
// Notebook history: ~/.edith/bots/<id>.history/<n>.md holds version n of the
// notebook, the text it had after its nth recorded change, under a one-line
// header saying who wrote it. Numbers only grow; the newest
// NOTEBOOK_VERSIONS_KEPT are kept. A notebook written before history existed
// is recorded as version 1 ("earlier") the first time it changes.
// ---------------------------------------------------------------------------

export const NOTEBOOK_VERSIONS_KEPT = 30;
// Who wrote a version: an unattended run (with its start time), a turn of
// the bot's chat, the chat review, the user on the Bots page, Undo last
// change, Restore of an earlier version (with its number), or "earlier".
const NOTEBOOK_AUTHORS = Object.freeze(["run", "chat", "review", "user", "undo", "restore", "earlier"]);
const VERSION_FILE = /^([1-9][0-9]{0,8})\.md$/;
// Written as edith-notebook; a later release writes orion-notebook, read alike.
const VERSION_HEADER = /^<!-- (?:gizmo|orion|wingman|edith)-notebook (\{.*\}) -->\n/;

function checkAuthor(author) {
  const by = NOTEBOOK_AUTHORS.includes(author?.by) ? author.by : "chat";
  const entry = { by };
  if ((by === "chat" || by === "review") && isReplyId(author?.replyId)) entry.replyId = author.replyId;
  if (by === "run" && isRunStart(author?.run)) entry.run = author.run;
  if (by === "restore" && Number.isSafeInteger(author?.from) && author.from > 0) entry.from = author.from;
  return entry;
}

// The stored version numbers, oldest first.
function versionNumbers(id) {
  try { return readdirSync(historyDirectory(id)).map((name) => VERSION_FILE.exec(name)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b); }
  catch { return []; }
}

// One stored version: { version, at, by, run?, from?, replyId?, text }, or null.
function readVersion(id, version) {
  let stored;
  try { stored = readFileSync(join(historyDirectory(id), `${version}.md`), "utf8"); } catch { return null; }
  const header = VERSION_HEADER.exec(stored);
  let meta = {};
  try { meta = header ? JSON.parse(header[1]) : {}; } catch { /* the text is still the version */ }
  const author = checkAuthor(meta);
  const at = typeof meta.at === "string" && !Number.isNaN(Date.parse(meta.at)) ? meta.at : null;
  return { version, at, ...author, text: (header ? stored.slice(header[0].length) : stored).trim() };
}

// History is best effort. Never attribute different text to an older
// turn if its replacement was saved without a matching history entry.
export function notebookAuthor(id, text) {
  const version = versionNumbers(id).at(-1);
  const latest = version && readVersion(id, version);
  return latest?.text === text ? checkAuthor(latest) : null;
}

function writeVersion(id, version, author, text, at) {
  const path = join(historyDirectory(id), `${version}.md`);
  writeWholeFile(path, `<!-- edith-notebook ${JSON.stringify({ at, ...author })} -->\n${text}\n`);
}

function pruneVersions(id, numbers) {
  for (const version of numbers.slice(0, Math.max(0, numbers.length - NOTEBOOK_VERSIONS_KEPT))) {
    rmSync(join(historyDirectory(id), `${version}.md`), { force: true });
  }
}

// Records the notebook a change produced. before: the text it replaced, and
// beforeWritten: when that text was written (notebookWrittenAt, read before
// the change replaced the file). It dates version 1 when the replaced
// notebook is from before history was kept.
// History is a record beside the notebook: failing to write it never undoes
// or fails the change itself (no notebook text reaches diagnostics).
function recordNotebookVersion(id, before, after, author, beforeWritten = null, now = Date.now()) {
  try {
    const numbers = versionNumbers(id);
    if (!numbers.length && before) {
      writeVersion(id, 1, { by: "earlier" }, before, beforeWritten ?? new Date(now).toISOString());
      numbers.push(1);
    }
    const version = (numbers.at(-1) ?? 0) + 1;
    writeVersion(id, version, checkAuthor(author), after, new Date(now).toISOString());
    pruneVersions(id, [...numbers, version]);
    return version;
  } catch (error) {
    recordDiagnostic("bot_notebook_history_failed", { phase: "bots", error });
    return null;
  }
}

// A line diff of two notebooks; an empty one has no lines at all.
function notebookDiff(before, after) {
  if (!before || !after) return (before || after).split(/\r?\n/).map((line) => `${before ? "-" : "+"} ${line}`).join("\n");
  return lineDiff(before, after);
}

// The kept versions, newest first: { version, at, by, run?, from?, chars,
// diff } where diff is a line diff from the version before it (null for the
// oldest kept one, whose predecessor is gone, and for "earlier"). The text
// itself is in `text`.
export function notebookHistory(id) {
  if (id !== MAIN_BOT_IDENTITY.id) requireBot(id);
  const versions = versionNumbers(id).map((version) => readVersion(id, version)).filter(Boolean);
  return versions.map((entry, index) => {
    const before = index > 0 && versions[index - 1].version === entry.version - 1 ? versions[index - 1].text
      : entry.version === 1 && entry.by !== "earlier" ? "" : null;
    return { ...entry, chars: entry.text.length, diff: before === null ? null : notebookDiff(before, entry.text) };
  }).reverse();
}

// Which version each run wrote: { [run start time]: version } (the newest
// version a run wrote, when it wrote several).
function notebookVersionsByRun(id) {
  const byRun = {};
  for (const version of versionNumbers(id)) {
    const entry = readVersion(id, version);
    if (entry?.by === "run" && entry.run) byRun[entry.run] = version;
  }
  return byRun;
}

// Read, choose the replacement, and keep the text it replaces under the
// notebook's lock. A run, a review and the Bots page can all write at once.
// The desktop waits for that lock asynchronously. The previous copy has
// its own lock for older writers, which never hold the notebook lock too.
function changeNotebook(id, choose, { desktop = false, expect = null, waitMs, when } = {}) {
  const store = notebookStore(notebookPath(id));
  let result;
  let recordChange;
  function change(stored) {
    if (id !== MAIN_BOT_IDENTITY.id || !desktop || expect === null) requireBot(id);
    if (when && !when()) { result = { skipped: true }; return; }
    const current = (stored ?? "").trim();
    // Check the version that was on screen after taking the lock. A run
    // can finish between the user opening the editor and hitting Save.
    if (expect !== null && expect !== notebookStamp(id, current)) {
      throw new Error("The notebook has changed since then. Review the latest notes before trying again.");
    }
    const { text, author, expected = null } = choose(current);
    const notebook = validateNotebook(text);
    // A run merges against the text it saw. A review, including one
    // approved later, belongs to a particular revision (0 if empty).
    const observed = typeof expected === "number" ? notebookStamp(id, current) : current;
    if (expected !== null && observed !== expected && (author?.by === "review" || current !== notebook)) {
      if (author?.by === "run" && id === activeBotRun) activeRunRevision = notebookStamp(id, current);
      result = { changed: false, conflict: current };
      return;
    }
    result = { changed: current !== notebook, chars: notebook.length, text: notebook };
    if (!result.changed) return;
    const written = notebookStat(id)?.mtime.toISOString() ?? null;
    // Even an empty notebook is a real Undo target.
    previousNotebookStore(id).replace(current ? `${current}\n` : "", { waitMs: desktop ? 0 : waitMs });
    recordChange = () => {
      const version = recordNotebookVersion(id, current, notebook, author, written);
      if (version) result.version = version;
      if (author?.by === "review") result.noticeVersion = notebookStamp(id, notebook);
      if (author?.by === "run" && id === activeBotRun) activeRunRevision = notebookStamp(id, notebook);
    };
    if (notebook) return `${notebook}\n`;
    // An empty notebook is no file, and its copies go with it.
    store.remove();
    recordChange();
  }
  const options = { waitMs, afterWrite: () => recordChange() };
  if (desktop) return store.updateAsync(change, options).then(() => result);
  store.update(change, options);
  return result;
}

function writeResult({ text, ...result }) {
  return result;
}

// Replaces the notebook, keeping the version it replaces for undo and the
// new one in the history. author: { by, run?, replyId? } (NOTEBOOK_AUTHORS).
export function writeNotebook(id, text, author = { by: "chat" }, expected = null, when) {
  // Review and approval can run on the desktop thread. If a writer is
  // busy, leave the chat or the suggestion pending for a later attempt.
  const waitMs = author?.by === "review" ? 0 : undefined;
  return writeResult(changeNotebook(id, () => ({ text, author, expected }), { waitMs, when }));
}

export async function writeNotebookAsync(id, text, author = { by: "chat" }, expect = null) {
  return writeResult(await changeNotebook(id, () => ({ text, author }), { desktop: true, expect }));
}

// An idle review and a model-initiated notebook save follow the same rule.
// Check under the relevant lock, including a downgrade from Auto to Suggest.
export function inferNotebook(id, text, expected, mode, author = { by: "review" }) {
  if (mode() === "off") return { skipped: true };
  const notebook = validateNotebook(text);
  if (!notebook) throw new Error("Clearing a notebook requires an explicit edit.");
  if (mode() === "auto") {
    const result = writeNotebook(id, notebook, author, expected, () => mode() === "auto");
    if (!result.skipped) return result;
  }
  if (mode() === "off") return { skipped: true };
  let refused;
  const { status, id: suggestionId } = withBotKnowledge(id, () => queueSuggestion({ kind: "notebook", botId: id, notebook,
    expectedNotebookRevision: expected, ...(author.replyId && { replyId: author.replyId }) }, { when: () => {
    if (mode() === "off") refused = { skipped: true };
    else {
      const current = notebookInfo(id);
      if (current.revision !== expected) {
        if (author.by === "run" && id === activeBotRun) activeRunRevision = current.revision;
        refused = { changed: false, conflict: current.text };
      }
      else if (current.text === notebook) refused = { changed: false, chars: notebook.length };
    }
    return !refused;
  } }));
  return refused ?? (status === "deferred" ? { full: true } : { suggestionId });
}

export function writeRunNotebook(id, text, readMode = () => "auto") {
  if (id !== activeBotRun) throw new Error("A bot run may only update its own notebook.");
  const mode = () => learningMode(activeRunMode(), readMode());
  if (addsTaskProgress(text, readNotebook(id))) return { progress: true };
  return inferNotebook(id, text, activeRunRevision ?? notebookVersion(id), mode, { by: "run", run: activeRunStarted });
}

// Puts back version n of the history as a new change of its own.
function versionToRestore(id, version) {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error("Invalid notebook version.");
  const entry = readVersion(id, version);
  if (!entry) throw new Error(`Version ${version} of the notebook is no longer kept.`);
  return { text: entry.text, author: { by: "restore", from: version } };
}

export function restoreNotebookVersion(id, version) {
  return changeNotebook(id, () => versionToRestore(id, version)).text;
}

export async function restoreNotebookVersionAsync(id, version, expect = null) {
  return (await changeNotebook(id, () => versionToRestore(id, version), { desktop: true, expect })).text;
}

function previousToRestore(id) {
  const previous = readPreviousNotebook(id);
  if (previous === null) throw new Error("There is no earlier notebook version.");
  return { text: previous, author: { by: "undo" } };
}

export function restorePreviousNotebook(id, { expect = null } = {}) {
  return changeNotebook(id, () => previousToRestore(id), { expect }).text;
}

export async function restorePreviousNotebookAsync(id, { expect = null } = {}) {
  return (await changeNotebook(id, () => previousToRestore(id), { desktop: true, expect })).text;
}

// An id that cannot be a job has no runs (read as none, as before).
const runsOf = (id) => (isBotId(id) ? id : null);

// One run as the Bots and Schedule pages show it (src/run-records.js reads
// the record), or null when it cannot be read.
export function readRunSummary(id, stem, reportLimit, options) {
  const run = readRunRecord(id, stem, options);
  const summary = run && summarizeRun(id, stem, run, reportLimit);
  // Keep the permission stamp out of model, roster and history views.
  if (options === DELIVERY_READ && run?.automatic !== undefined) summary.automatic = run.automatic;
  return summary;
}

// Combine the bot's own runs with its tasks. Run records stay with their
// jobs so an individual task still has its own history and retention limit.
function runNames(id, jobs, history, options) {
  const stems = key => history ? history.get(key)?.names ?? [] : listRunStems(key, options);
  const names = stems(runsOf(id)).map(stem => ({ stem }));
  const tasks = tasksOf(id, jobs);
  if (!tasks.length) return names;
  for (const job of tasks) {
    for (const stem of stems(job.id)) names.push({ stem, taskId: job.id, taskName: job.name });
  }
  return names.sort((a, b) => b.stem.localeCompare(a.stem));
}

function runFor(id, { stem, taskId, taskName }, written, { forReport, reportLimit, history } = {}) {
  const run = history ? history.get(taskId ?? id)?.recent.get(stem)
    : readRunSummary(taskId ?? id, stem, reportLimit, forReport ? DELIVERY_READ : undefined);
  if (!run && !forReport) return null;
  const result = run ? { ...run } : { outcome: "Unknown", report: "", errors: [] };
  if (forReport) result.started = runStartedOf(stem);
  if (taskId) Object.assign(result, { taskId, taskName });
  result.notebookVersion = written[result.started] ?? null;
  return result;
}

// delivery: the decision for each permission stamp (missionDeliveries). A
// mission report the chat may not have is marked notInChat.
export function recentRuns(id, limit = 10, jobs, reportLimit, history, delivery) {
  let owner;
  try {
    jobs ??= readJobs();
    const job = jobs.find(item => item.id === id);
    owner = isBotJob(job) ? id : job?.ownerBotId;
  } catch { /* runs without it */ }
  const names = runNames(id, jobs ?? [], history).slice(0, limit);
  const written = names.length && owner ? notebookVersionsByRun(owner) : {};
  const kept = ({ stem, taskId }) => Boolean(delivery) && !taskId &&
    delivery(history ? history.get(id)?.automatic?.get(stem) : automaticStamp(id, stem)) !== "owed";
  return names.map(name => {
    const run = runFor(id, name, written, { reportLimit, history });
    return run && kept(name) ? { ...run, notInChat: true } : run;
  }).filter(Boolean);
}

// Recent runs for the model, in chat or in a run that reports there. It
// must not repeat a report that its chat may not have, but it can say where
// the user finds it.
export function chatRuns(bot, limit, reportLimit, jobs) {
  return recentRuns(bot.id, limit, jobs, reportLimit, undefined, missionDeliveries(bot))
    .map(({ notInChat, ...run }) => notInChat ? { ...run, report: NOT_SHARED, truncated: false } : run);
}

function recentRunLines(task) {
  // Chat can show every report. A run only carries its own job's reports.
  const runs = chatRuns(task, RECENT_RUNS_IN_PROMPT, undefined, []);
  if (!runs.length) return "(none yet)";
  return runs.map((run) => {
    const when = run.started ? new Date(run.started).toLocaleString() : "unknown time";
    return `- ${when} · ${run.outcome}${run.report ? ` · ${clipLine(run.report, RUN_SUMMARY_CHARS)}` : ""}`;
  }).join("\n");
}

// ---------------------------------------------------------------------------
// The older, merged delivery marker. The desktop now uses it only for a
// manual mission, passing just that profile as the set of jobs. Scheduled
// tasks use the per-task markers beside their own run records instead.
// ~/.edith/bots/<id>.reported holds the newest run given to the chat.
// ---------------------------------------------------------------------------

export const MAX_REPORTS_AT_ONCE = 5;
const RUN_REPORT_CHARS = 2_000;
// The delivery marker covers all this bot's tasks. If one task's folder
// or report is busy, let the chat retry the batch before it acknowledges
// a later run. A damaged record still gets its usual Unknown outcome.
const DELIVERY_READ = {
  onReadError(error) {
    if (["EBUSY", "EACCES", "EPERM", "EMFILE", "ENFILE", "EAGAIN"].includes(error.code)) throw error;
  },
};

function reportedThrough(id) {
  const value = (reportedStore(id).read() ?? "").trim();
  return isRunStart(value) ? value : null;
}

// The newest mission report for an older bot opening for the first time,
// plus the reports of its new tasks. One scheduler runs one job at a time,
// so the existing reported-through time covers the merged timeline.
// delivery: the decision for each permission stamp (missionDeliveries).
// Decide it here, before counting or limiting, so that the unread count is
// always the number of reports the chat would be given.
// through: the newest run already in the chat, from the marker or the chat.
function unreportedNames(id, { jobs = readJobs(), history, options, delivery = () => "owed", through = reportedThrough(id) } = {}) {
  const names = runNames(checkId(id), jobs, history, options).filter(({ stem }) => runStartedOf(stem) !== null);
  const stateOf = ({ stem, taskId }) => taskId ? "owed" : delivery(history ? history.get(id)?.automatic?.get(stem)
    : readRunSummary(id, stem, 0, options)?.automatic);
  if (through) {
    const unread = names.filter(name => name.stem > runStem(through)).map(name => ({ name, state: stateOf(name) }));
    // The marker covers every earlier run. Give nothing newer than a
    // blocked report, or the chat could never be given that one.
    const blocked = unread.findLastIndex(({ state }) => state === "blocked");
    return unread.slice(blocked + 1).filter(({ state }) => state === "owed").map(({ name }) => name);
  }
  const newestMission = names.find(name => !name.taskId && stateOf(name) !== "withheld");
  return names.filter(name => name.taskId || (name === newestMission && stateOf(name) === "owed"));
}

export function unreportedRunCount(id, jobs, history, delivery) {
  return unreportedNames(id, { jobs, history, options: DELIVERY_READ, delivery }).length;
}

// The reports the chat is owed: { runs, earlier }. runs: the newest ones,
// oldest first, at most MAX_REPORTS_AT_ONCE; earlier: how many older ones are
// left out (they stay in the bot's run history).
// posted: the run the chat's saved conversation has last. It can be newer
// than the marker. Start after it whatever the decision for it is now.
// confirm: that run, while the marker has yet to reach it.
export function unreportedRuns(id, jobs, { delivery, posted } = {}) {
  const marker = reportedThrough(id);
  const confirm = isRunStart(posted) && (!marker || posted > marker) ? posted : undefined;
  const names = unreportedNames(id, { jobs, options: DELIVERY_READ, delivery, through: confirm ?? marker });
  const saved = confirm && { confirm };
  if (!names.length) return { runs: [], earlier: 0, ...saved };
  const written = notebookVersionsByRun(id);
  const runs = names.slice(0, MAX_REPORTS_AT_ONCE).reverse()
    .map(name => runFor(id, name, written, { forReport: true }));
  return { runs, earlier: Math.max(0, names.length - MAX_REPORTS_AT_ONCE), ...saved };
}

// The chat was given the report of the run that started at `started`, and
// with it every earlier one.
export function markRunsReported(id, started) {
  reportedStore(id).update(reportedChange(id, started));
}

// The same for the desktop's main process, which places the reports (#915).
export async function markRunsReportedAsync(id, started) {
  await reportedStore(id).updateAsync(reportedChange(id, started));
}

// The marker only moves forward; the change runs under the marker's lock.
function reportedChange(id, started) {
  if (!isRunStart(started)) throw new Error("Invalid run.");
  return (stored) => {
    requireBot(id);
    const through = (stored ?? "").trim();
    return isRunStart(through) && started <= through ? undefined : `${started}\n`;
  };
}

// A run's report as it is placed in the bot's chat: { note, text }. text is
// the message the user reads; note tells the model what that message is.
// An on-demand mission can post directly in its bot's chat. Keep the same
// historical explanation there as in the reader for a scheduled report.
export function runReportPost(run = {}) {
  const outcome = String(run.outcome ?? "Finished").replace(/\s+/g, " ").trim().slice(0, 40) || "Finished";
  const when = isRunStart(run.started) ? new Date(run.started).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
  const report = String(run.report ?? "").trim();
  const warning = run.recorded === false ? UNSAVED_REPORT_NOTICE : REPORT_NOTICE;
  const notice = run.truncated || report.length > RUN_REPORT_CHARS ? `**${warning}**\n\n` : "";
  const body = notice + reportExcerpt(report, RUN_REPORT_CHARS - notice.length).report;
  const task = run.taskName ? ` · ${clipLine(String(run.taskName), 200).replace(/[\\*`_\[\]<>~]/g, "\\$&")}` : "";
  const refused = run.botName
    ? skippedExplanation(clipLine(run.botName, 100), skippedApproval(run)).replace(/[\\*`_\[\]<>~]/g, "\\$&")
    : refusedStepsLine(run.approval);
  const activity = executionLine(run).replace(/[\\*`_\[\]<>~]/g, "\\$&");
  const footer = (activity ? `\n\n_${activity}_` : "") + (refused ? `\n\n_${refused}_` : "") + (Number.isSafeInteger(run.notebookVersion) && run.notebookVersion > 0
    ? `\n\n_Notebook changed (version ${run.notebookVersion}). Open Memory → Standing instructions → Versions to see what changed._` : "");
  return {
    note: `Your unattended run${when ? ` that started ${when}` : ""} ended: ${outcome}. Gizmo placed the report it left in this chat, ` +
      "as your next message, for the user to read. Nothing was asked; do not reply to this note.",
    text: `**Unattended run: ${outcome}**${task}${when ? ` · ${when}` : ""}\n\n${body || "The run left no report."}${footer}`,
  };
}

// ---------------------------------------------------------------------------
// The bounded, redacted input to an idle review (~/.edith/bots/<id>.chat.json).
// Only the reviewer reads it. An unattended run starts from saved instructions
// and never treats this working queue as permission to change the notebook.
// ---------------------------------------------------------------------------

export const MAX_PENDING_EXCHANGES = 12;
const EXCHANGE_CHARS = 1_500;

const exchangeText = (value) => redactText(String(value ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")).trim();
const replyText = (value) => {
  const text = exchangeText(value);
  return text.length > EXCHANGE_CHARS ? `${text.slice(0, EXCHANGE_CHARS - 1)}…` : text;
};

// Stands in for words the queue may not keep. A review must know that the user
// said something after a rule, even when it cannot know what.
export const WITHHELD = "(The user withdrew, restricted or said something here that was not kept. It may change anything said before it.)";
const PART_LEFT_OUT = "(Part of this message was left out here. It may change anything said before it.)\n";

// A long message takes two entries, its start and its end, so one paste
// cannot push out the messages before it. Whatever was left out is marked.
// replyId: the saved reply that a lesson from this message is shown under.
function messageEntries({ user, reply, replyId, context, withheld }) {
  if (withheld) return [{ user: WITHHELD, reply: "", context: true }];
  const text = exchangeText(user);
  const extra = { ...(isReplyId(replyId) && { replyId }), ...(context && { context: true }) };
  if (!text) return [];
  if (text.length <= EXCHANGE_CHARS) return [{ user: text, reply: replyText(reply), ...extra }];
  const all = text.length <= 2 * EXCHANGE_CHARS;
  const end = all ? text.slice(EXCHANGE_CHARS) : PART_LEFT_OUT + text.slice(PART_LEFT_OUT.length - EXCHANGE_CHARS);
  return [{ user: text.slice(0, EXCHANGE_CHARS), reply: "", ...extra }, { user: end, reply: replyText(reply), ...extra }];
}
// A review that cannot see everything may suggest a lesson, never save it.
const incomplete = (entry) => entry.user === WITHHELD || entry.user.startsWith(PART_LEFT_OUT);

// A message that waits for a review of its own, not context for another.
export const awaitsReview = (entry) => !entry.reviewed && !entry.context;

const validExchange = (entry) => entry && typeof entry === "object" && typeof entry.user === "string" && entry.user &&
  typeof entry.reply === "string" && typeof entry.at === "string" && !Number.isNaN(Date.parse(entry.at));

// The stored queue: a missing file is empty, and so is a damaged one once
// the store layer has set it aside. A file that cannot be read at all throws,
// so a change never replaces the queue with an empty one.
const queuedExchanges = (stored) => newestExchanges(stored.exchanges.filter(validExchange));

// The newest messages the queue has room for. A WITHHELD entry holds no
// words, so it takes no message's place (#1561). Context gives way before a
// message that awaits review, which keeps a sign that the user said more.
function newestExchanges(exchanges) {
  let excess = exchanges.filter(entry => entry.user !== WITHHELD).length - MAX_PENDING_EXCHANGES;
  if (excess <= 0) return exchanges;
  const kept = [];
  let sign = null;
  for (const entry of exchanges) {
    if (entry.user === WITHHELD) {
      // One sign is enough. Keep the new one: a turn still at work may
      // replace the other with its own words.
      if (!sign || kept.at(-1) !== sign) kept.push(entry);
    } else if (excess > 0 && !awaitsReview(entry)) {
      excess--;
      if (!kept.some(awaitsReview)) continue;
      while (kept.at(-1).user === WITHHELD) kept.pop();
      sign = { at: entry.at, user: WITHHELD, reply: "", context: true, mode: "suggest" };
      kept.push(sign);
    } else kept.push(entry);
  }
  let room = MAX_PENDING_EXCHANGES;
  const oldest = kept.findLastIndex(entry => entry.user !== WITHHELD && --room === 0);
  return oldest > 0 ? kept.slice(oldest) : kept;
}
function readPendingChat(id) {
  try { return queuedExchanges(pendingChatStore(id).read()); }
  catch (error) { throw new Error(`Could not read the bot's queued chat (${error.code ?? "read failed"}); it was left unchanged.`, { cause: error }); }
}

// The queued exchanges, oldest first: [{ at, user, reply, replyId?, context? }]. A queue that
// cannot be read is shown to reviews as empty and left as it is.
export function pendingChat(id) {
  try { return readPendingChat(id); } catch { return []; }
}

// The bot's chat (any window or terminal) and its reviews change the
// queue, so a change is a read-change-write under its lock. An emptied queue
// stays as a file with no exchanges (removing it outside the lock could drop
// one queued meanwhile); 6.4 reads that as empty too.
function changePendingChat(id, change, waitMs) {
  let exchanges;
  pendingChatStore(id).update((stored) => {
    const current = queuedExchanges(stored);
    exchanges = change(current);
    // A late review or run must not recreate a deleted bot's empty queue.
    if (exchanges === current || (!current.length && !exchanges.length)) return undefined;
    return { ...stored, exchanges };
  }, { waitMs });
  return exchanges;
}

// Queues the messages of one turn together under the same lock, so a review
// sees all of them in order. An entry with context: true was handled already.
// It is kept only behind a message that waits for review, to show what the
// user said after it. With learning off no words are kept. replaces: when the
// entry that openChatTurn put in for these messages was added. waitMs: how
// long to wait for another process that is changing the queue.
export function recordChatExchanges(id, entries, mode = readNotebookLearning().mode, now = Date.now(), { replaces, waitMs } = {}) {
  requireBot(id);
  const additions = entries.flatMap(messageEntries);
  if (!additions.length && !replaces) return pendingChat(id);
  return changePendingChat(id, (current) => {
    requireBot(id);
    const exchanges = current.some(entry => entry.at === replaces) ? current.filter(entry => entry.at !== replaces) : current;
    // The idle timer may run in a different mode, even after a restart.
    mode = learningMode(mode, readNotebookLearning().mode);
    // Reviews clear through a timestamp. Assign it under the queue lock so
    // two windows writing in the same millisecond get distinct cutoffs.
    const previous = exchanges.at(-1);
    const start = previous ? Math.max(now, Date.parse(previous.at) + 1) : now;
    const queue = [...exchanges];
    const said = mode === "off" && additions.length ? messageEntries({ withheld: true }) : additions;
    for (const [index, entry] of said.entries()) {
      if (entry.context && !queue.some(awaitsReview) || entry.user === WITHHELD && queue.at(-1).user === WITHHELD) continue;
      queue.push({ at: new Date(start + index).toISOString(), ...entry, mode: incomplete(entry) ? "suggest" : mode });
    }
    return queue.length === exchanges.length ? exchanges : newestExchanges(queue);
  }, waitMs);
}

// A turn is starting. Until it finishes, or if it never does (a quit, a
// crash, /new), a waiting rule already shows that the user said more. Returns
// when the entry was added, or null if none was needed. This runs on the
// desktop's main thread before the model is asked, so its wait for another
// process's lock is short (reading and writing the file come on top). The turn
// still queues its words at the end.
const TURN_START_WAIT_MS = 100;
export function openChatTurn(id) {
  const before = pendingChat(id).at(-1)?.at;
  const last = recordChatExchanges(id, [{ withheld: true }], undefined, undefined, { waitMs: TURN_START_WAIT_MS }).at(-1);
  return last && last.at !== before ? last.at : null;
}

// Queues one exchange of the bot's chat. Returns the queue.
export function recordChatExchange(id, { mode, ...entry }, now) {
  return recordChatExchanges(id, [entry], mode, now);
}

// Two reviews may both be settling the same exchanges. If one
// emptied the queue a new exchange can have an earlier timestamp after
// a clock adjustment. Check the last exchange seen under the queue lock.
function changeChatThrough(id, through, change) {
  const timestamp = typeof through === "string";
  const limit = Date.parse(timestamp ? through : through?.at);
  if (Number.isNaN(limit)) return;
  changePendingChat(id, exchanges => {
    if (!timestamp && !exchanges.some(entry => entry.at === through.at &&
        entry.user === through.user && entry.reply === through.reply)) return exchanges;
    return change(exchanges, limit);
  });
}

// Drops the exchanges up to and including `through` (an exchange or its
// timestamp). Later ones queued meanwhile stay.
export function clearPendingChat(id, through, when) {
  changeChatThrough(id, through, (exchanges, limit) =>
    when && !when() ? exchanges : exchanges.filter(entry => Date.parse(entry.at) > limit));
}

// Marks the exchanges up to and including `through` as reviewed without
// dropping them. Do not propose refused notes again on a later review.
export function markChatReviewed(id, through) {
  changeChatThrough(id, through, (exchanges, limit) => exchanges.map(entry => Date.parse(entry.at) <= limit ? { ...entry, reviewed: true } : entry));
}

export function chatExchangeLines(exchanges) {
  return exchanges.map((entry) => `[${new Date(entry.at).toLocaleString()}] USER${entry.context ? " (context only)" : ""}: ${entry.user}` +
    (entry.reply ? `\n  BOT: ${clipLine(entry.reply, EXCHANGE_CHARS)}` : "")).join("\n");
}

function botBrowserLine(bot) {
  return bot.computer?.ownBrowser
    ? "You and your scheduled tasks use this bot’s separate browser sign-ins."
    : "You and your tasks use Gizmo’s shared browser sign-ins. Signing out affects every bot using that profile.";
}

// The first message of an unattended bot run.
export function botRunPrompt(bot, now = new Date(), task = bot) {
  const { text: notebook, revision } = notebookInfo(bot.id);
  if (bot.id === activeBotRun) activeRunRevision = revision;
  const mode = bot.id === activeBotRun ? activeRunMode() : readLearningConfig().mode;
  const scheduledTask = task.id !== bot.id;
  const readOnly = isDailyBrief(task) || isBriefFollowUp(task);
  return [
    `BOT RUN: "${bot.name}" (bot id ${bot.id}), run ${(task.runs ?? 0) + 1}, started by Gizmo's scheduler at ${now.toLocaleString()}.`,
    "Nobody is watching. Do not ask questions or wait for replies. Operations requiring approval are denied. Report blocked steps and any sign-in the user needs to complete.",
    botBrowserLine(bot),
    "",
    ...(scheduledTask ? [
      "BOT INSTRUCTIONS (apply relevant preferences and constraints without starting any other work)",
      bot.prompt, "",
      `SCHEDULED TASK: "${task.name}" (task id ${task.id}). This is the only task to carry out now.`,
      task.prompt,
    ] : ["MISSION (set by the user; it overrides anything in the notebook)", bot.prompt]),
    "",
    "NOTEBOOK (standing instructions and earlier notes, within the assignment and existing permissions)",
    notebook || (readOnly ? "(empty)" : "(empty: this is the first run, or no instructions have been saved yet.)"),
    "",
    // A task with its own checkpoints gets bounded context from the
    // scheduler. Replaying older reports here would defeat its reset.
    ...(task.continuity || task.history_generation ? [] :
      ["RECENT RUNS (newest first)", recentRunLines(task), ""]),
    "HOW TO WORK",
    "1. Follow applicable notebook preferences and exclusions. Check older notes against what you observe. Keep progress and processed items with this job in task_notes.",
    `2. Do the ${scheduledTask ? "scheduled task only" : "mission"}. Check results before reporting. Never report a step you did not observe succeed.`,
    readOnly || mode === "off" ? "3. Leave the notebook and memory unchanged. Gizmo saves your report." :
    `3. Only for a lasting correction to the notebook, call bot_notebook with id "${bot.id}" and the complete updated text to ` +
      `${mode === "suggest" ? "propose a change" : "update it"}. Preserve existing rules and lessons for other tasks. Keep reusable procedures in skills. ` +
      `Use short headings and bullets, under ${MAX_NOTEBOOK_CHARS} characters. Never record job progress, one-time instructions, passwords, tokens or other secrets.`,
    "4. Finish with a short report of what you found or did, leading with anything that needs the user's attention.",
  ].join("\n");
}

// The message that starts teaching a bot in its own chat (the chat already
// knows which bot it is: botChatBrief).
export function botTeachPrompt() {
  return "Carry out your mission now with me watching. Ask me whenever something is unclear or a choice is mine, and " +
    "save the lasting corrections I ask you to remember as standing instructions in your notebook.";
}

// ---------------------------------------------------------------------------
// A bot's chat: the conversation the user has with one bot. The chat's agent
// is bound to the bot (features/bots.js) and every turn carries this brief,
// so it answers as the bot: from its mission, notebook and run reports.
// ---------------------------------------------------------------------------

const localTime = (iso) => (iso ? new Date(iso).toLocaleString() : null);

function botStateLine(bot, hasTasks) {
  const timing = bot.schedule ?? (hasTasks ? "manual" : "none (runs only when asked)");
  const parts = [hasTasks ? `Mission schedule: ${timing}` : `Schedule: ${timing}`];
  if (!bot.enabled) parts.push("paused");
  if (bot.last_status === "running") parts.push("an unattended run is in progress right now");
  else if (bot.enabled && bot.next_run_at) parts.push(`next run ${localTime(bot.next_run_at)}`);
  parts.push(bot.last_run_at ? `last run ${localTime(bot.last_run_at)}${bot.last_status && bot.last_status !== "running" ? ` (${bot.last_status})` : ""}` : "never run");
  parts.push(`${bot.runs ?? 0} unattended ${bot.runs === 1 ? "run" : "runs"} so far`);
  return parts.join(" · ");
}

// The first page of the newest report, earlier ones as one line each.
function chatRunLines(bot) {
  const runs = chatRuns(bot, RECENT_RUNS_IN_PROMPT, REPORT_PAGE_CHARS);
  if (!runs.length) return "(no unattended runs yet)";
  return runs.map((run, index) => {
    const head = `- ${run.started ? localTime(run.started) : "unknown time"}${run.taskName ? ` · ${run.taskName}` : ""} · ${run.outcome}`;
    if (!run.report) return head;
    if (index) return `${head} · ${clipLine(run.report, RUN_SUMMARY_CHARS)}`;
    return `${head}\n${run.truncated ? REPORT_NOTICE + "\n" : ""}${run.report}`;
  }).join("\n");
}

// What a turn in the bot's chat is told (GIZMO TURN CONTEXT).
export function botChatBrief(bot, notebook = readNotebook(bot.id)) {
  const tasks = tasksOf(bot.id);
  return [
    `This conversation is the user's chat with their bot "${bot.name}" (bot id ${bot.id}). You are that bot: speak in the first person ` +
      "about its work. Its unattended runs are your runs and its notebook is your memory of the task.",
    botBrowserLine(bot),
    botStateLine(bot, tasks.length > 0),
    ...(tasks.length ? [`YOUR SCHEDULED TASKS (${tasks.length}, use list_scheduled_tasks for details)`,
      ...tasks.slice(0, 12).map(task => {
        const when = isEventTask(task) ? eventLabel(task.event) : task.schedule;
        const state = task.disabled_reason === "ended" ? ", ended" : task.enabled ? "" : ", paused";
        return `- ${task.id} ${clipLine(task.name, 80)} (${when}${task.last_day ? " through " + task.last_day : ""}${state})`;
      })] : []),
    "",
    "MISSION (set by the user)",
    bot.prompt,
    "",
    "NOTEBOOK (standing instructions and earlier notes, within the current request and permissions)",
    notebook || "(empty: nothing learned yet)",
    "",
    "RECENT UNATTENDED RUNS (newest first, with their reports)",
    chatRunLines(bot),
    "",
    "IN THIS CHAT",
    "- Scheduled reports stay with each task in Activity. When asked about a scheduled result, use read_scheduled_result to check and link the run. For a scheduled mission use your bot id.",
    "- Answer from the run reports and the notebook. If no run covers the question, say so. Never invent a result.",
    "- Unattended runs start from saved instructions and the notebook. Pending chat and suggestions are private to review.",
    `- When asked to remember a standing instruction, use bot_notebook with id "${bot.id}" and the complete updated notebook. ` +
      "Preserve existing rules. Never make a past exchange a standing rule by default. Leave inferred lessons to the background review. Use memory_save for relevant facts, especially scoped or " +
      "dated ones. Reusable steps belong in skills and progress in task history. Change the job or its schedule with bot_update only when asked.",
    "- Use watch_event for new files, inbox mail, Linear status changes or task results. Use schedule_task for timed work and update_scheduled_task to keep its history.",
    "- Asked to do the task now: do the mission here, with the user watching. Unlike an unattended run you may ask questions and request " +
      "approvals. Use bot_run only when the user wants an unattended run in the background.",
    "- Anything else the user asks: help as usual with every tool you have.",
  ].join("\n");
}
