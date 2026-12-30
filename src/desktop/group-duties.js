// Explicit, reusable splits belong to the lead. They are separate from
// old agreements and never create a seat, permission or scheduled task.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { botKnowledge, withBotKnowledge } from "../bot-knowledge.js";
import { dutySeats, invitedDuties, MAX_DUTY } from "../bot-duties.js";
import { profileRevision } from "./board-directory.js";
import { checklistText, repeatProcedure, requestsProcedure } from "../group-workflow.js";
import { checkedScope, procedureReview, repeatedChecks, sameOwners, validDigest, validProcedure } from "./group-procedures.js";
import { groupRoster } from "../bot-groups.js";
import { botRosterHandles, MAIN_BOT_IDENTITY, MAX_INVITES } from "../bot-mentions.js";
import { inferredSpecialty } from "../bot-specialty.js";
import { listBots } from "../bots.js";
import { fileRevision } from "../file-writes.js";
import { libraryStore } from "../learning/library-store.js";
import { skillTextProblems } from "../learning/safety.js";
import { readLearningConfig } from "../learning/state.js";
import { isSuccess } from "../outcomes.js";
import { intactJobs } from "../schedule.js";
import { CHECKS } from "./ipc/contract.js";
import { createPreferences } from "./preferences.js";

const MAX_PLANS = 40;
const validId = value => CHECKS.string(value, { pattern: "REPLY_ID" });
const validName = name => CHECKS.string(name, { nonBlank: true, max: 64 }) &&
  !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) && !skillTextProblems(name).length;

function validDuties(plan) {
  return CHECKS.botDuties(plan, { max: MAX_INVITES, length: MAX_DUTY }) &&
    plan.duties.every(row => !skillTextProblems(row.duty).length);
}

function validSource(source) {
  return validId(source?.replyId) && typeof source.sentAt === "string" && source.sentAt.length === 24 &&
    Number.isFinite(Date.parse(source.sentAt)) && (source.earlier === undefined || validId(source.earlier)) &&
    (source.key === undefined || validDigest(source.key));
}

function parse(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.plans) || data.plans.length > MAX_PLANS ||
      !data.plans.every(plan => validId(plan?.id) && validName(plan.name) &&
        validDigest(plan.roster) && validDuties({ duties: plan.duties, independent: plan.independent }) &&
        (plan.procedure === undefined || validProcedure(plan.procedure) && validSource(plan.source)) &&
        (plan.source === undefined || validSource(plan.source)) && (plan.disputed === undefined || plan.disputed === true)) ||
      (data.suppress !== undefined && typeof data.suppress !== "boolean") ||
      (data.dismissed !== undefined && (!Array.isArray(data.dismissed) || data.dismissed.length > 80 || !data.dismissed.every(validDigest))) ||
      new Set(data.plans.map(plan => plan.id)).size !== data.plans.length) throw new Error("Invalid group duties.");
  return data;
}

function store() {
  return libraryStore({ name: "group-duties", kind: "record", path: join(botKnowledge().learning, "group-duties.json"),
    empty: () => ({ plans: [] }), parse, format: JSON.stringify });
}

// Changes to a group or a bot's role require a fresh review. Only the
// opaque revision is saved, never instructions, notebooks or reports.
function rosterRevision(leader, duties, bots, roster, groups) {
  const ids = new Set([leader]);
  const selected = [];
  for (const id of new Set(duties.map(row => row.groupId))) {
    const group = groups.find(item => item.id === id);
    if (!group || group.unavailable || duties.some(row => row.groupId === id &&
        (row.botId === leader || !group.botIds.includes(row.botId)))) return null;
    for (const member of group.botIds) ids.add(member);
    selected.push([id, group.name, group.botIds]);
  }
  const profiles = [];
  for (const id of ids) {
    const profile = roster.find(bot => bot.id === id);
    const bot = bots.find(item => item.id === id);
    const revision = profileRevision(profile, bot);
    if (!revision) return null;
    profiles.push(revision);
  }
  return fileRevision(JSON.stringify([selected, profiles]));
}

function directory() {
  const bots = listBots(intactJobs() ?? []);
  const roster = botRosterHandles(bots, inferredSpecialty);
  return [bots, roster, groupRoster(createPreferences().read().botGroups, roster)];
}

function current(plan, profiles = directory()) {
  const lead = botKnowledge().id ?? MAIN_BOT_IDENTITY.id;
  return !plan.disputed && !suspended.has(plan.id) && plan.roster === rosterRevision(lead, plan.duties, ...profiles);
}

function reusable(plan) {
  if (readLearningConfig().mode === "off") return false;
  const saved = store().read().plans.find(item => item.id === plan.savedId);
  return saved?.roster === plan.roster && !saved.disputed && !suspended.has(saved.id) && saved.independent === plan.independent && isDeepStrictEqual(saved.duties, plan.duties);
}

export function resolveDuties(plan, mentions, lead, bots, roster, groups) {
  // Skipping duties leaves this board unscripted. After a successful
  // group job the user can still draft a procedure from public fields.
  const asLead = run => withBotKnowledge(lead.id === MAIN_BOT_IDENTITY.id ? null : lead.id, run);
  const candidate = plan ?? draftFromGroup(mentions, roster);
  if (!candidate) return {};
  if (plan === undefined) {
    const draft = { ...candidate, roster: rosterRevision(lead.id, candidate.duties, bots, roster, groups) };
    return draft.roster ? { procedureCandidate: draft, checkedScope, canReview: () => asLead(() => current(draft) && readLearningConfig().mode !== "off") } : {};
  }
  if (!validDuties(plan) || invitedDuties(plan, mentions.invited) !== plan) {
    throw new Error("Check each duty and invite its group before sending.");
  }
  const assignments = { ...plan, roster: rosterRevision(lead.id, plan.duties, bots, roster, groups) };
  const permitted = () => !plan.savedId || reusable(assignments);
  if (!assignments.roster || !asLead(permitted)) throw new Error("These group duties changed. Review them before sending.");
  const selected = plan.savedId && asLead(() => store().read().plans.find(item => item.id === plan.savedId));
  const dutiesCurrent = () => asLead(() => permitted() && current(assignments));
  return { assignments, dutiesCurrent, ...(selected?.procedure && { procedure: selected.procedure }),
    procedureCandidate: assignments, checkedScope, canReview: () => dutiesCurrent() && readLearningConfig().mode !== "off" };
}

function draftFromGroup(mentions, roster) {
  if (mentions.inviteAll) return null;
  const seats = dutySeats(mentions.invited);
  if (!seats.length || seats.length > MAX_INVITES) return null;
  return { duties: seats.map(({ groupId, botId }) => {
    const profile = roster.find(bot => bot.id === botId);
    const scope = profile?.contributions?.inputs || profile?.contributions?.checks || profile?.specialty;
    return { groupId, botId, duty: scope && !skillTextProblems(scope).length
      ? "Check " + scope + " and report evidence and gaps." : "Supply current evidence for this part and flag gaps." };
  }) };
}

function owners(plan, roster) {
  return plan.duties.map(row => ({ ...row, handle: roster.find(bot => bot.id === row.botId)?.handle ?? null }));
}

// Only the lead gets preferences, and only for an explicit repeat
// request. This returns advice, never a guest or an approval.
export function preferredProcedure(text, lead, candidates) {
  if (!requestsProcedure(text)) return null;
  const owner = lead.id === MAIN_BOT_IDENTITY.id ? null : lead.id;
  const asLead = fn => withBotKnowledge(owner, fn);
  return asLead(() => {
    if (readLearningConfig().mode === "off") return null;
    const plan = repeatProcedure(text, store().read().plans);
    if (!plan || !current(plan) || !plan.duties.every(duty => candidates.some(item => item.id === duty.botId))) return null;
    const roles = owners(plan, candidates).map(({ handle, duty }) => ["@" + handle, duty]);
    const active = () => asLead(() => readLearningConfig().mode !== "off" && current(plan) &&
      store().read().plans.some(item => item.id === plan.id && isDeepStrictEqual(item, plan)));
    return { id: plan.id, roles, procedure: plan.procedure, independent: plan.independent, active };
  });
}

export function groupDuties() {
  const profiles = directory();
  const enabled = readLearningConfig().mode !== "off";
  return store().read().plans.map(plan => ({
    id: plan.id, name: plan.name, duties: plan.duties, owners: owners(plan, profiles[1]),
    ...(plan.independent && { independent: true }), usable: enabled && current(plan, profiles),
    ...(plan.source && { source: plan.source.sentAt }), ...(plan.disputed && { disputed: true }),
    ...(plan.procedure && { procedure: plan.procedure }),
  }));
}

export async function forgetGroupDuties(id) {
  await store().updateAsync(data => {
    const plans = data.plans.filter(item => item.id !== id);
    if (plans.length === data.plans.length) throw new Error("These duties changed. Refresh the list and try again.");
    return { ...dismiss(data, data.plans.find(item => item.id === id).source?.key), plans };
  });
  return groupDuties();
}

// A successful board retains its offered split only in memory. Saving
// requires the original live reply and a second check under the file lock.
export function reviewDuties({ agent, reply, state }, workflow = false) {
  const handoff = agent.botHandoff;
  const plan = workflow ? handoff?.procedurePlan : handoff?.assignments;
  if (!plan || handoff.replyId !== reply.id || handoff.retryAfter || !isSuccess(reply.outcome) || reply.feedback ||
      agent.busy || state.knowledgeHolds?.length || readLearningConfig().mode === "off" ||
      !current(plan) || plan.savedId && !reusable(plan)) return null;
  return plan.duties.map(row => ({
    ...row, handle: handoff.members.find(member => member.id === row.botId).handle,
  }));
}

export async function keepDuties(fields, source, recheck, reply) {
  const { name } = fields;
  if (!source || Object.keys(fields).length !== 1 || !validName(name)) throw new Error("Check the name and reopen the completed group reply.");
  const { duties, roster } = source;
  await store().updateAsync(data => {
    recheck();
    if (data.plans.length >= MAX_PLANS) throw new Error("Forget a saved set of duties before adding another.");
    if (data.plans.some(plan => plan.name.toLowerCase() === name.trim().toLowerCase())) throw new Error("Choose a different name for these duties.");
    const plan = { id: randomUUID(), name: name.trim(), duties, roster, ...(source.independent && { independent: true }),
      ...(reply && { source: { replyId: reply.id, sentAt: reply.sentAt } }) };
    return { ...data, plans: [plan, ...data.plans] };
  });
  return { saved: true, duties: true, name: name.trim() };
}

// A dispute takes effect immediately, even while the writer is waiting
// for another process. Keep the affected revision disabled if saving fails.
const suspended = new Set();

export async function disputeGroupWork({ replyId, planId }) {
  const affected = plan => !plan.disputed && (plan.id === planId ||
    replyId && (plan.source?.replyId === replyId || plan.source?.earlier === replyId));
  const ids = store().read().plans.filter(affected).map(plan => plan.id);
  if (!ids.length) return;
  for (const id of ids) suspended.add(id);
  await store().updateAsync(data => ({
    ...data, plans: data.plans.map(plan => affected(plan) ? { ...plan, disputed: true } : plan),
  }));
  for (const id of ids) suspended.delete(id);
}

function dismiss(data, key) {
  if (!key) return data;
  return { ...data, dismissed: [...new Set([key, ...(data.dismissed ?? [])])].slice(0, 80) };
}

export function reviewProcedure(context, fields) {
  const owners = reviewDuties(context, true);
  if (!owners) return null;
  return procedureReview(context, fields, context.agent.botHandoff.procedurePlan, owners, store().read());
}

function checkEdit(fields, original) {
  if (!fields || Object.keys(fields).some(key => !["name", "duties", "independent", "procedure"].includes(key)) ||
      !validName(fields.name) || !validProcedure(fields.procedure) ||
      !validDuties({ duties: fields.duties, independent: fields.independent }) ||
      !sameOwners(original, fields.duties)) throw new Error("Check the workflow fields and owners. Remove private details or unsafe instructions.");
  return { name: fields.name.trim(), duties: fields.duties, procedure: fields.procedure, ...(fields.independent && { independent: true }) };
}

export async function decideProcedure(decision, fields, context, recheck) {
  const { agent, reply, state } = context;
  const source = agent.botHandoff.procedurePlan;
  const dismissing = decision === "dismiss-procedure" || decision === "suppress-procedures";
  const edit = dismissing ? null : checkEdit(fields, source.duties);
  const id = randomUUID();
  await store().updateAsync(data => {
    recheck();
    const earlier = repeatedChecks(state, reply, data);
    if (dismissing) {
      if (!earlier || Object.keys(fields).length) throw new Error("Refresh this suggestion.");
      return decision === "suppress-procedures" ? { ...data, suppress: true } : dismiss(data, reply.checkedHandoff);
    }
    if (data.plans.length >= MAX_PLANS) throw new Error("Forget a saved plan before adding another.");
    if (data.plans.some(item => item.name.toLowerCase() === edit.name.toLowerCase())) throw new Error("Choose a different name.");
    const provenance = { replyId: reply.id, sentAt: reply.sentAt, ...(reply.checkedHandoff && { key: reply.checkedHandoff }),
      ...(earlier && { earlier: earlier.id }) };
    const plan = { ...edit, id, roster: source.roster, source: provenance };
    return { ...data, plans: [plan, ...data.plans] };
  });
  return dismissing ? { dismissed: true } : { saved: true, procedure: true, name: edit.name, id };
}

export function workflowSettings() {
  return { plans: groupDuties(), suppressed: !!store().read().suppress };
}

export async function manageProcedure(action, fields) {
  if (action === "task") {
    const plan = groupDuties().find(plan => plan.id === fields.id && plan.usable && plan.procedure);
    if (!plan || Object.keys(fields).length !== 1) throw new Error("Review this workflow again before scheduling.");
    return { name: plan.name, instructions: checklistText(plan.procedure) +
      "\n\nUse current inputs and check the evidence again. Report gaps. No invitations, actions or approvals carry over." };
  }
  await store().updateAsync(data => {
    if (action === "resume" && !Object.keys(fields).length) return { ...data, suppress: false };
    const index = data.plans.findIndex(item => item.id === fields.id);
    const plan = data.plans[index];
    if (action !== "edit" || !plan?.procedure || !current(plan) || readLearningConfig().mode === "off" ||
        Object.keys(fields).length !== 2) throw new Error("The group workflow changed. Review it again.");
    const edit = checkEdit(fields.edit, plan.duties);
    if (data.plans.some(item => item.id !== plan.id && item.name.toLowerCase() === edit.name.toLowerCase())) {
      throw new Error("Choose a different name.");
    }
    // A new id invalidates every pending use and stale Undo button.
    const { independent, ...prior } = plan;
    return { ...data, plans: data.plans.with(index, { ...prior, ...edit, id: randomUUID() }) };
  });
  return workflowSettings();
}
