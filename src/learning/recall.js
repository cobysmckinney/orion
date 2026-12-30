import { botKnowledge } from "../bot-knowledge.js";
import { AUTOMATIC_HEADING, missionDeliveries } from "../automatic-work.js";
import { ownerOf } from "../bot-tasks.js";
import { automaticStamp, executionSummary, listRunStems } from "../run-records.js";
import { intactJobs } from "../schedule.js";

// One directory snapshot per search. Older run records only name the
// scheduled job. With no trustworthy owner, skip them rather than showing
// another bot's run in the main conversation.
export function recallFilter() {
  const { id } = botKnowledge();
  let owners;
  return session => {
    if (session.botChat) return session.botChat === id;
    if (!session.scheduled) return id === null;
    if (session.scheduledBot !== undefined) return session.scheduledBot === id;
    owners ??= new Map((intactJobs() ?? []).map(job => [job.id, ownerOf(job)]));
    return owners.get(session.scheduled) === id;
  };
}

const startedAutomatically = ({ messages }) => {
  const first = messages?.find(message => message.role === "user")?.content;
  return typeof first === "string" && first.startsWith(AUTOMATIC_HEADING);
};

// Whether a bot's chat may have the session of one of its mission's runs. A
// run the user asked for is always allowed. An automatic one needs a permission
// that still holds. A session names its automatic run itself. One saved before
// that is looked up in the run records, which name no session for a run that
// was cut off: nothing permits it then (#1549).
function missionSessions(id) {
  const delivery = missionDeliveries(intactJobs()?.find(job => job.id === id));
  const recorded = new Map(listRunStems(id).map(stem => [executionSummary(id, stem)?.session, automaticStamp(id, stem)]));
  return session => {
    if (session.automaticRun !== undefined) return delivery(session.automaticRun) === "owed";
    if (recorded.has(session.id)) return delivery(recorded.get(session.id)) === "owed";
    return !startedAutomatically(session);
  };
}

// What the model may recall. The user's own lists keep every session.
export function modelRecallFilter() {
  const owned = recallFilter();
  const { id } = botKnowledge();
  let permitted;
  return session => owned(session) && (!id || session.scheduled !== id || (permitted ??= missionSessions(id))(session));
}
