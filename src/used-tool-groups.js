// The on-demand tool groups a scheduled task's last successful runs used, so
// that the next run starts with them instead of spending a step on loading.
// Kept on the task as used_tool_groups, which older versions ignore:
//   { task: digest of what the runs were asked, runs: [["graph"], ...] }
import { createHash } from "node:crypto";

const RUNS_KEPT = 3;
const MAX_GROUPS = 8;
const ID = /^[a-z][a-z0-9-]{0,31}$/;

// What earlier runs needed says nothing about a changed instruction. The
// digest also notices an edit made by an older version.
const digest = job => createHash("sha256").update(JSON.stringify([job.prompt, job.briefSource ?? null])).digest("hex").slice(0, 16);

function earlierRuns(job) {
  const saved = job?.used_tool_groups;
  if (!saved || saved.task !== digest(job) || !Array.isArray(saved.runs)) return [];
  return saved.runs.filter(Array.isArray).slice(-RUNS_KEPT)
    .map(run => [...new Set(run.filter(id => typeof id === "string" && ID.test(id)))].slice(0, MAX_GROUPS));
}

// The groups that more than half of the remembered runs used. One unusual
// run neither adds a group for good nor drops one.
export function usedToolGroups(job) {
  const runs = earlierRuns(job);
  return [...new Set(runs.flat())].filter(id => runs.filter(run => run.includes(id)).length * 2 > runs.length);
}

// The field to save after a successful run of this version of the task.
export function rememberToolGroups(job, groups) {
  return { task: digest(job), runs: [...earlierRuns(job), groups.slice(0, MAX_GROUPS)].slice(-RUNS_KEPT) };
}
