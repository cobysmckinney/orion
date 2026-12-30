// The scheduler already keeps one ordered, retained history per job.
// Address a run by its start time, never its current position or title.
import { missionDeliveries } from "./automatic-work.js";
import { botKnowledge } from "./bot-knowledge.js";
import { hasTaskThread, isBotId, isBotJob, ownerOf } from "./bot-tasks.js";
import { MAIN_BOT_IDENTITY } from "./bot-mentions.js";
import { findJob } from "./schedule.js";
import { isRunStart, listRunStems, readRunAsync, runStem } from "./run-records.js";
import { NOT_SHARED, reportPage, RUNS_KEPT_PER_JOB } from "./run-report-text.js";

function ownedJob(id, owner) {
  const job = isBotId(id) && findJob(id);
  if (!job || !hasTaskThread(job) || ownerOf(job) !== owner) throw new Error("No such task for this bot. Check list_scheduled_tasks.");
  return job;
}

export async function readScheduledResult({ id, previous = 0, started, page = 0 } = {}) {
  try {
    // Same owner as session recall, including in a scheduled process.
    const owner = botKnowledge().id;
    ownedJob(id, owner);
    if (!Number.isSafeInteger(previous) || previous < 0 || previous >= RUNS_KEPT_PER_JOB ||
        (started !== undefined && (previous !== 0 || !isRunStart(started)))) {
      return { error: "Choose one run by previous or its exact started time." };
    }
    const names = listRunStems(id).slice(0, RUNS_KEPT_PER_JOB);
    const stem = started === undefined ? names[previous] : runStem(started);
    if (!stem || !names.includes(stem)) return { error: "No saved result for that run.", available: names.length };
    const run = await readRunAsync(id, stem);
    if (!run) return { error: "This task result could not be read." };
    // A task can be promoted to a specialist or removed during the read.
    const job = ownedJob(id, owner);
    // An automatic run from before the bot had a schedule keeps its limits.
    const shared = missionDeliveries(job)(run.automatic) === "owed";
    const part = shared ? reportPage(run.report, page) : { report: NOT_SHARED };
    const errors = shared ? run.errors : [];
    return {
      taskId: id, owner: owner ?? MAIN_BOT_IDENTITY.id, task: isBotJob(job) ? "Run bot instructions" : job.name,
      started: run.started, outcome: run.outcome, available: names.length,
      ...(run.approval?.refused && { refused: run.approval.refused }),
      // A long list of errors can crowd the source id out of a saved
      // tool reply. Keep a sample here and every error in Activity.
      ...(errors.length && { errors: errors.slice(0, 3) }),
      ...(errors.length > 3 && { errorCount: errors.length }),
      ...(part.truncated && { page, pages: part.pageCount }), report: part.report,
    };
  } catch (error) { return { error: error.message }; }
}
