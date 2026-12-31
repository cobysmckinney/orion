import { Worker } from 'node:worker_threads';
import { ownerOf, isBotJob } from '../bot-tasks.js';
import { readJobs } from '../schedule.js';
import { lookAtFolders } from '../saved-folder.js';

// One desktop reader owns the disposable cache. A failed reader rejects
// outstanding requests and a refresh builds a fresh index from the files.
let reader;
let serial = 0;
const pending = new Map();

function startReader() {
  // The parent can be launched with --input-type or a preload relative to
  // another working directory. This worker always starts from its own file.
  const worker = new Worker(new URL('./run-summary-worker.js', import.meta.url), { execArgv: [] });
  const failed = () => {
    if (reader !== worker) return;
    reader = null;
    for (const job of pending.values()) job.reject(new Error('Could not load run reports. Try refreshing.'));
    pending.clear();
  };
  worker.once('error', failed);
  worker.once('exit', failed);
  worker.on('message', ({ request, results }) => {
    pending.get(request)?.resolve(results);
    pending.delete(request);
    if (!pending.size) worker.unref();
  });
  worker.unref();
  return worker;
}

export function loadRunSummaries(jobs, review = false) {
  if (!jobs.length) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    const request = ++serial;
    reader ??= startReader();
    // No prompts, notebook contents, names or watch configuration.
    reader.postMessage({ request, review, jobs: jobs.map(({ id, kind, ownerBotId, last_session, schedule, missionThread }) =>
      ({ id, kind, ownerBotId, last_session, schedule: Boolean(schedule), missionThread })) });
    pending.set(request, { resolve, reject });
    reader.ref();
  });
}

// Schedule and Bots re-read their directory to build the view. Do not
// attach a stale session or report after promotion, removal or reassignment.
export async function reportView(view, bots = false) {
  let jobs;
  try { jobs = readJobs().filter(job => bots ? ownerOf(job) : !isBotJob(job)); }
  catch { return view(new Map()); } // The page reports a damaged schedule.
  let results;
  try { [results] = await Promise.all([loadRunSummaries(jobs), lookAtFolders(jobs)]); }
  catch {
    // Creating or editing the task may already have succeeded. Show the
    // current tasks; a refresh retries only the report read.
    return { ...view(new Map()), error: 'Could not load run reports. Try refreshing.' };
  }
  return view(results);
}
