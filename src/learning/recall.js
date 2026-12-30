import { botKnowledge } from "../bot-knowledge.js";
import { missionDeliveries } from "../automatic-work.js";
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

// The sessions of a bot's automatic runs whose report its chat may not have.
function sessionsNotInChat(id) {
  const bot = intactJobs()?.find(job => job.id === id);
  const delivery = missionDeliveries(bot);
  return new Set(listRunStems(id).filter(stem => delivery(automaticStamp(id, stem)) !== "owed")
    .map(stem => executionSummary(id, stem)?.session));
}

// What the model may recall. The user's own lists keep every session.
export function modelRecallFilter() {
  const owned = recallFilter();
  const { id } = botKnowledge();
  let kept;
  return session => owned(session) && (!id || session.scheduled !== id || !(kept ??= sessionsNotInChat(id)).has(session.id));
}
