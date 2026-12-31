// Bots and tasks saved while Gizmo worked in a system folder keep it until
// the user decides (#1627). Their settings name the folder and offer the home
// folder. Choosing to stay is kept on the bot or task as system_folder_ok
// (the folder it was given for), which other releases ignore and write back.
// Only these functions change a saved folder for that reason, and only for
// the folder the user was shown.
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isBotJob } from "./bot-tasks.js";
import { computerSettings } from "./bot-computer.js";
import { processAlive } from "./process-owner.js";
import { isEventTask } from "./event-task.js";
import { updateJobsAsync } from "./schedule.js";
import { systemFolderLabel } from "./start-folder.js";
import { withMovedHistory } from "./task-continuity.js";
import { checkDirectory } from "./workspace.js";

// ---- What the settings show ----

// A path on a network drive that is away can take many seconds to answer.
// The window's views look first, off the main thread, and only for so long;
// a folder that does not answer is judged by its text.
const ANSWER_MS = 500;
const MAX_KNOWN = 200;
const known = new Map();
const looking = new Map();

function answers(path) {
  if (!looking.has(path)) {
    looking.set(path, stat(path).then(() => true, () => false).finally(() => looking.delete(path)));
  }
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ANSWER_MS, false); });
  return Promise.race([looking.get(path), late]).finally(() => clearTimeout(timer));
}

const foldersOf = (job) => [job.workspace, job.computer?.original].filter((path) => typeof path === "string" && path);

export async function lookAtFolders(jobs) {
  const paths = [...new Set(jobs.flatMap(foldersOf))];
  const labels = await Promise.all(paths.map(async (path) => [path, systemFolderLabel(path, { touch: await answers(path) })]));
  if (known.size + labels.length > MAX_KNOWN) known.clear();
  for (const [path, label] of labels) known.set(path, label);
}

const labelOf = (path) => (known.has(path) ? known.get(path) : systemFolderLabel(path));

// Only an agent works in the folder: a watch or a health check does not.
const worksInFolder = (job) => job.kind === undefined || isBotJob(job) || (isEventTask(job) && job.event?.action === "run");

// What kind of system folder a bot or task works in, in words, or null when it
// is another folder or the user chose to stay. A bot's task works in its bot's
// folder, so the bot says it for all of them.
export function savedSystemFolder(job) {
  if (job.ownerBotId || !worksInFolder(job) || job.system_folder_ok === job.workspace) return null;
  return labelOf(job.workspace);
}

// The same for the folder a bot would go back to from its separate one.
export function originalSystemFolder(bot) {
  const original = computerSettings(bot).ownFolder ? bot.computer.original : null;
  return original && bot.system_folder_ok !== original ? labelOf(original) : null;
}

// ---- What the user decides ----

function findOwner(jobs, id, shown) {
  const job = jobs.find((item) => item.id === id);
  if (!job) throw new Error("That bot or task no longer exists.");
  if (job.ownerBotId) throw new Error("This task works in its bot’s folder. Change the bot’s folder instead.");
  if (typeof shown !== "string" || !foldersOf(job).includes(shown)) throw new Error("The folder changed. Review it again.");
  return job;
}

// A trigger is bound to the folder it was set up for. Move both.
function moved(job, folder) {
  const { system_folder_ok, ...rest } = withMovedHistory(job, folder);
  return !isEventTask(job) || job.event?.workspace !== job.workspace ? rest : { ...rest, event: { ...job.event, workspace: folder } };
}

// A run compares and saves its history in the folder it started in.
function checkNotRunning(jobs) {
  const running = jobs.find((job) => job.last_status === "running" || processAlive(job.child_pid, job.child_started));
  if (running) throw new Error(`${running.name} is running. Try again when the run ends.`);
}

// Moves a bot with its tasks, or a task, to the home folder. Everything else
// stays, except what a task's checks were last compared with
// (withMovedHistory). Refused during a run: the scheduler claims one under the
// same lock, so none can start in between. checkIdle: refuses while the bot's
// own chat works in the folder. Returns the bot or task as saved.
export async function useHomeFolder(id, shown, { checkIdle, home = homedir() } = {}) {
  const folder = checkDirectory(home);
  // Looked at before the lock: a folder on a drive that is away answers late.
  await lookAtFolders([{ workspace: shown }]);
  const system = typeof shown === "string" && labelOf(shown);
  let saved;
  await updateJobsAsync((jobs) => {
    const job = findOwner(jobs, id, shown);
    if (!system) throw new Error("This is not a system folder. Review the folder again.");
    const tasks = jobs.filter((item) => item.ownerBotId === id);
    checkNotRunning([job, ...tasks]);
    const separate = isBotJob(job) && computerSettings(job).ownFolder;
    if (job.computer && !separate) checkIdle?.();
    saved = { ...moved(job, separate ? job.workspace : folder), ...(job.computer && { computer: { ...job.computer, original: folder } }) };
    return jobs.map((item) => item === job ? saved : !separate && tasks.includes(item) ? moved(item, folder) : item);
  });
  return saved;
}

export async function keepSystemFolder(id, shown) {
  await updateJobsAsync((jobs) => {
    const job = findOwner(jobs, id, shown);
    if (job.workspace !== shown) throw new Error("The folder changed. Review it again.");
    return jobs.map((item) => item === job ? { ...item, system_folder_ok: shown } : item);
  });
}
