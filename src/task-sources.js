// Source links come from a successful host read, never from matching
// model prose, a generated URL, or the current newest run of a task.
import { isBotId } from "./bot-tasks.js";
import { MAIN_BOT_IDENTITY } from "./bot-mentions.js";
import { isRunStart } from "./run-report-text.js";

export function taskSource(name, result) {
  return name === "read_scheduled_result" ? sourceDetails(result) : null;
}

export function sourceDetails(result) {
  if (!result || result.error) return null;
  const { owner, taskId, task, started } = result;
  if ((owner !== MAIN_BOT_IDENTITY.id && !isBotId(owner)) || !isBotId(taskId) ||
      typeof task !== "string" || !task.trim() || !isRunStart(started)) return null;
  return { owner, taskId, task: task.slice(0, 200), started };
}

// Include the bounded source metadata in desktop batch and replay budgets.
export function sourceChars(sources) {
  return sources?.length ? JSON.stringify(sources).length : 0;
}

// Multiple pages of one report are one source. Retain a bounded list,
// putting the most recently checked run first.
export function taskSources(sources) {
  const result = [];
  for (let i = sources.length - 1; i >= 0 && result.length < 5; i--) {
    const source = sources[i];
    if (source && !result.some(item => item.owner === source.owner && item.taskId === source.taskId && item.started === source.started)) result.push(source);
  }
  return result;
}
