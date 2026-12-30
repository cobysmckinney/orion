// The desktop and watch_event bind a source once. Changing the active
// chat, reconnecting a mailbox or replacing a folder can't redirect it.
import { isBotId, isBotJob, ownerOf } from "./bot-tasks.js";
import { botComputer } from "./bot-computer.js";
import { machinePolicy, SCHEDULE_BLOCKED } from "./machine-policy.js";
import { workspaceDirectory } from "./workspace.js";
import { readJobs } from "./schedule.js";
import { headerText, messageStamp } from "./reply-watch.js";
import { gmailInbox } from "./apps/gmail-watch.js";
import { linearSnapshot, linearTarget } from "./apps/linear-watch.js";
import { outlookInbox } from "./graph/outlook-watch.js";
import { checkFolder, checkEventRead, eventFolder, folderSnapshot } from "./event-files.js";
import { EVENT_SOURCES, isEventTask, mailSource, MAX_INBOX_MESSAGES } from "./event-task.js";
import { listRunStems, executionSummary, runStartedOf, RUNS_KEPT_PER_JOB } from "./run-records.js";
import { needsReview } from "./run-outcome.js";
import { knownOutcome } from "./outcomes.js";

const inbox = (source, expected, botId, deps) => source === "gmail" ? gmailInbox(expected, { ...deps, botId }) : outlookInbox(expected, deps);
const accountName = account => headerText(account.address ?? account.username);

// Only these controlled messages may appear verbatim in a paused report.
export class BotComputerChanged extends Error {}

function ownerProfile(id, jobs) {
  if (id === null) return null;
  const bot = isBotId(id) && jobs.find(job => job.id === id && isBotJob(job));
  if (!bot) throw new Error("That bot is no longer available.");
  return bot;
}

function sourceTask(id, botId, jobs, policy) {
  const job = isBotId(id) && jobs.find(entry => entry.id === id);
  // Never chain triggers, follow a job to a different bot or enroll an
  // on-demand chat. Only reports that belong to this bot can start work.
  if (!job || isEventTask(job) || isBotJob(job) || ownerOf(job) !== botId) {
    throw new Error("Choose a scheduled task belonging to this bot.");
  }
  checkEventRead({ name: "read_scheduled_result", args: { id } }, policy);
  return job;
}

export function eventTarget({ source, botId = null, folder, taskId }, deps = {}) {
  const policy = deps.policy ?? machinePolicy();
  if (policy.disableScheduledRuns) throw new Error(SCHEDULE_BLOCKED);
  if (typeof source !== "string" || !Object.hasOwn(EVENT_SOURCES, source) ||
      (source !== "file" && folder != null) || (source !== "task" && taskId != null)) throw new Error("Invalid event source.");
  const jobs = readJobs();
  const bot = ownerProfile(botId, jobs);
  const workspace = bot?.workspace ?? workspaceDirectory();
  const target = { source, botId, ownerCreated: bot?.created_at, workspace, owner: bot?.name ?? "Gizmo",
    browser: bot ? botComputer(bot).profile : null };
  if (source === "file") {
    const binding = eventFolder(folder ?? workspace, policy);
    return { ...target, binding, label: binding.path };
  }
  if (source === "task") {
    const task = sourceTask(taskId, botId, jobs, policy);
    return { ...target, binding: { id: task.id, created: task.created_at }, label: task.name };
  }
  if (source === "linear") return { ...target, ...linearTarget(botId, null, deps) };
  const { account } = inbox(source, null, botId, deps);
  return { ...target, binding: account, label: accountName(account) };
}

// Also called under the schedule lock, after any asynchronous reads. Keep
// the source, working folder and owner the user reviewed bound together.
export function verifyTarget(event, botId, jobs, deps = {}) {
  const policy = deps.policy ?? machinePolicy();
  if (policy.disableScheduledRuns) throw new Error(SCHEDULE_BLOCKED);
  const bot = ownerProfile(botId, jobs);
  if (bot && (bot.created_at !== event.ownerCreated || bot.workspace !== event.workspace)) {
    throw new BotComputerChanged("The bot’s working folder changed. Create the trigger again.");
  }
  if (event.action === "run" && (bot ? botComputer(bot).profile : null) !== event.browser) {
    throw new BotComputerChanged("The bot’s browser profile changed. Review the sign-in and create the trigger again.");
  }
  const { source, binding } = event;
  if (source === "linear") return linearTarget(botId, event, deps);
  if (source === "file") return checkFolder(binding, policy);
  if (source === "task") {
    const task = sourceTask(binding?.id, botId, jobs, policy);
    if (task.created_at !== binding.created) throw new Error("The original task is no longer available.");
    return task;
  }
  if (!mailSource(source) || !binding || !accountName(binding)) throw new Error("Choose a mailbox.");
  inbox(source, binding, botId, deps).check();
}

// Compare identifiers locally, including an overlap to cover second-
// precision timestamps and mail that appeared while the last read ran.
const OVERLAP = 120_000;
async function mailSnapshot(event, botId, at, deps) {
  const since = Math.max(0, event.checked - OVERLAP);
  const messages = await inbox(event.source, event.binding, botId, deps).read(since);
  if (!Array.isArray(messages) || messages.length > MAX_INBOX_MESSAGES) throw new Error("Incomplete inbox check.");
  const rows = [];
  const unique = new Set();
  for (const mail of messages) {
    if (typeof mail.id !== "string" || !/^[\w+=/.-]{1,1024}$/.test(mail.id) || unique.has(mail.id) ||
        !Number.isSafeInteger(mail.at) || mail.at > at + OVERLAP || !mail.from || typeof mail.subject !== "string") {
      throw new Error("Invalid message header.");
    }
    unique.add(mail.id);
    if (mail.at < Math.floor(event.started / 1000) * 1000 || mail.at < since ||
        (event.sender && mail.from !== event.sender) ||
        !mail.subject.toLowerCase().includes(event.filter.toLowerCase())) continue;
    rows.push({ stamp: messageStamp(mail.id), item: { messageId: mail.id, from: headerText(mail.from),
      subject: headerText(mail.subject), received: new Date(mail.at).toISOString() } });
  }
  return { rows };
}

function taskSnapshot(event, botId, deps) {
  const task = verifyTarget(event, botId, readJobs(), deps);
  const names = listRunStems(task.id, { onReadError: error => { throw error; } }).slice(0, RUNS_KEPT_PER_JOB);
  const rows = names.map(stem => {
    const stamp = messageStamp(stem);
    if (!event.seen || event.seen.includes(stamp)) return { stamp };
    const run = executionSummary(task.id, stem);
    if (!run) throw new Error("Unreadable task result.");
    const matches = needsReview(run) === (event.condition === "review");
    const item = matches && { taskId: task.id, started: runStartedOf(stem), outcome: knownOutcome(run.outcome) };
    return { stamp, item };
  });
  if (rows.length === RUNS_KEPT_PER_JOB && rows.every(row => !event.seen?.includes(row.stamp)) && event.seen) {
    throw new Error("Earlier results may have expired.");
  }
  return { rows, version: task.last_run_at ?? null };
}

export async function eventSnapshot(event, botId, at, deps) {
  if (event.source === "file") return folderSnapshot(event, deps.policy, { describe: deps.describeFile });
  if (event.source === "task") return taskSnapshot(event, botId, deps);
  if (event.source === "linear") return linearSnapshot(event, botId, deps);
  return mailSnapshot(event, botId, at, deps);
}
