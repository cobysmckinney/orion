// The draft starts with the user's split or editable public descriptions
// of actual contributors. Never turn guest prose into future instructions.
import { PROCEDURE_FIELDS, procedureDraft, checklistText } from "../group-workflow.js";
import { skillTextProblems } from "../learning/safety.js";
import { isRecord } from "../is-record.js";
import { fileRevision } from "../file-writes.js";
import { isSuccess } from "../outcomes.js";

export const validDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function validProcedure(value) {
  return isRecord(value) && Object.keys(value).length === PROCEDURE_FIELDS.length &&
    PROCEDURE_FIELDS.every(([key, , max]) => Object.hasOwn(value, key) && typeof value[key] === "string" &&
      value[key].length <= max && /[\p{L}\p{N}]/u.test(value[key]) &&
      !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(key === "trigger" ? value[key] : value[key].replaceAll("\n", "")) &&
      !/(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:ignore|override)\b.{0,30}\binstructions?\b)/iu.test(value[key]) &&
      !skillTextProblems(value[key]).length) && !skillTextProblems(checklistText(value)).length;
}

export function sameOwners(expected, duties) {
  return duties.length === expected.length &&
    expected.every(row => duties.some(item => item.botId === row.botId && item.groupId === row.groupId));
}

// Evidence keys can be compared within one lead's conversation. Neither
// the underlying text nor any guessed role goes in the reply receipt.
export function checkedScope(plan, checks, evidence) {
  const topic = checks.delivery ? "delivered-cost" : [...new Set(
    [...evidence.values()].flatMap(item => [...item.findings.keys()]),
  )].sort();
  return fileRevision(JSON.stringify([plan.roster, plan.duties, !!plan.independent, topic]));
}

export function repeatedChecks(state, reply, data) {
  if (!reply.checkedHandoff || data.suppress || data.dismissed?.includes(reply.checkedHandoff) ||
      data.plans.some(plan => plan.source?.key === reply.checkedHandoff)) return null;
  return state.replyRecords.findLast(item => item.taskId !== reply.taskId && item.checkedHandoff === reply.checkedHandoff &&
    item.id !== reply.id && !item.feedback && isSuccess(item.outcome) && !item.corrects && !item.updates.length);
}

export function procedureReview({ reply, state }, fields, source, owners, data) {
  const previous = repeatedChecks(state, reply, data);
  return {
    name: fields.name, procedure: procedureDraft(fields, source.delivery), owners, independent: Boolean(source.independent),
    source: reply.sentAt, checked: Boolean(reply.checkedHandoff),
    ...(previous && { earlier: previous.sentAt }),
  };
}
