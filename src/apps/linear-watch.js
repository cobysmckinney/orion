// A single issue's current workflow state. No issue text, account secret
// or response body belongs in the saved comparison or in a failure report.
import { appService } from "./index.js";
import { checkEventRead } from "../event-files.js";
import { checkEventOptions, linearId, linearIssueKey } from "../event-task.js";
import { messageStamp } from "../reply-watch.js";

export class LinearWatchProblem extends Error {}
// Linear gave no answer, so nothing is known about the issue. The next
// check can compare it with the same saved status.
export class LinearUnavailable extends LinearWatchProblem {}
const access = "Check this bot’s saved Linear account, scheduled reads and app permissions in Settings. If you reconnected, create a new trigger.";
const incomplete = "Linear check incomplete. Check the issue and its status in Linear before resuming.";
const unavailable = "Linear could not be reached. Check your connection and try again.";
const changed = "The Linear issue or target status changed. Choose the issue and status again.";

function checkRead(id, policy) {
  checkEventRead({ name: "app_read", args: { app: "linear", action: "get_issue", ...(id && { id }) } }, policy);
}

export function linearTarget(botId, event, { service = appService, policy } = {}) {
  try {
    checkRead(event?.binding?.id ?? event?.issue, policy);
    const { ref, label } = service.linearAccount(botId, event?.binding?.ref);
    if (!ref || !label || (event && (event.binding?.ref !== ref || event.label !== label))) throw new Error();
    return { binding: { ref }, label };
  } catch { throw new LinearWatchProblem(access); }
}

export async function readLinearIssue(event, botId, choices, { service = appService, policy, signal, guard }) {
  const issue = linearIssueKey(event.issue);
  if (!issue) throw new LinearWatchProblem("Enter a Linear issue such as ENG-42.");
  const id = event.binding.id ?? issue;
  const check = () => {
    guard?.();
    checkRead(id, policy);
  };
  let result;
  try {
    result = await service.linearIssue(botId, event.binding.ref, id, { choices, signal, check });
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.temporary) throw new LinearUnavailable(unavailable);
    throw new LinearWatchProblem(incomplete);
  }
  if (result.identifier !== issue || (event.binding.id !== undefined && result.id !== id)) throw new LinearWatchProblem(changed);
  return result;
}

export async function linearSnapshot(event, botId, deps) {
  const { issue, status } = checkEventOptions(event);
  const { ref, id, stateId } = event.binding;
  // Only a newly approved chat proposal can resolve a key to an ID.
  // A missing saved ID must never let Resume adopt a different issue.
  const resolving = deps.initial && id === undefined && stateId === undefined;
  if (!resolving && (!linearId(id) || !linearId(stateId))) throw new LinearWatchProblem(changed);
  const row = await readLinearIssue(event, botId, !event.seen, deps);
  const target = row.states ? row.states.find(state => state.name.toLowerCase() === status.toLowerCase())?.id : stateId;
  const matches = row.state.id === target;
  if (!target || (!resolving && stateId !== target) ||
      matches !== (row.state.name.toLowerCase() === status.toLowerCase())) throw new LinearWatchProblem(changed);
  const stamp = messageStamp(JSON.stringify([row.id, row.state.id]));
  const item = { issue, status: row.state.name };
  return { binding: { ref, id: row.id, stateId: target }, rows: [{ stamp, ...(matches && { item }) }] };
}
