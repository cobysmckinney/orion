// A cold listing may need to parse 5,000 reports and hundreds of sessions.
// Keep both it and subsequent file identity checks off Electron's main thread.
import { parentPort } from 'node:worker_threads';
import { jobIssues, jobReports } from './run-summaries.js';

parentPort?.on('message', ({ request, jobs, review }) => {
  const read = review ? jobIssues : jobReports;
  const results = new Map(jobs.map(job => [job.id, read(job)]));
  parentPort.postMessage({ request, results });
});
