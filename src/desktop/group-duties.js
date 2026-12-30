// Explicit, reusable splits belong to the lead. They are separate from
// old agreements and never create a seat, permission or scheduled task.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { botKnowledge, withBotKnowledge } from "../bot-knowledge.js";
import { invitedDuties, MAX_DUTY } from "../bot-duties.js";
import { botFolderUnavailable } from "../bot-computer.js";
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

function parse(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.plans) || data.plans.length > MAX_PLANS ||
      !data.plans.every(plan => validId(plan?.id) && validName(plan.name) &&
        typeof plan.roster === "string" && /^[a-f0-9]{64}$/.test(plan.roster) && validDuties({ duties: plan.duties })) ||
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
    if (!profile || bot && botFolderUnavailable(bot)) return null;
    profiles.push([id, profile.handle, profile.name, profile.specialty, bot?.prompt]);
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
  return plan.roster === rosterRevision(lead, plan.duties, ...profiles);
}

function reusable(plan) {
  if (readLearningConfig().mode === "off") return false;
  const saved = store().read().plans.find(item => item.id === plan.savedId);
  return saved?.roster === plan.roster && isDeepStrictEqual(saved.duties, plan.duties);
}

export function resolveDuties(plan, mentions, lead, bots, roster, groups) {
  if (plan === undefined) return {};
  if (!validDuties(plan) || invitedDuties(plan, mentions.invited) !== plan) {
    throw new Error("Check each duty and invite its group before sending.");
  }
  const assignments = { ...plan, roster: rosterRevision(lead.id, plan.duties, bots, roster, groups) };
  const asLead = run => withBotKnowledge(lead.id === MAIN_BOT_IDENTITY.id ? null : lead.id, run);
  const permitted = () => !plan.savedId || reusable(assignments);
  if (!assignments.roster || !asLead(permitted)) throw new Error("These group duties changed. Review them before sending.");
  return { assignments, dutiesCurrent: () => asLead(() => permitted() && current(assignments)) };
}

export function groupDuties() {
  const profiles = directory();
  const enabled = readLearningConfig().mode !== "off";
  return store().read().plans.map(plan => ({
    id: plan.id, name: plan.name, duties: plan.duties, usable: enabled && current(plan, profiles),
  }));
}

export async function forgetGroupDuties(id) {
  await store().updateAsync(data => {
    const plans = data.plans.filter(item => item.id !== id);
    if (plans.length === data.plans.length) throw new Error("These duties changed. Refresh the list and try again.");
    return { ...data, plans };
  });
  return groupDuties();
}

// A successful board retains its offered split only in memory. Saving
// requires the original live reply and a second check under the file lock.
export function reviewDuties({ agent, reply, state }) {
  const handoff = agent.botHandoff;
  if (!handoff?.assignments || handoff.replyId !== reply.id || handoff.retryAfter || !isSuccess(reply.outcome) || reply.feedback ||
      agent.busy || state.knowledgeHolds?.length || readLearningConfig().mode === "off" ||
      !current(handoff.assignments) || handoff.assignments.savedId && !reusable(handoff.assignments)) return null;
  return handoff.assignments.duties.map(row => ({
    ...row, handle: handoff.members.find(member => member.id === row.botId).handle,
  }));
}

export async function keepDuties(fields, source, recheck) {
  const { name } = fields;
  if (!source || Object.keys(fields).length !== 1 || !validName(name)) throw new Error("Check the name and reopen the completed group reply.");
  const { duties, roster } = source;
  await store().updateAsync(data => {
    recheck();
    if (data.plans.length >= MAX_PLANS) throw new Error("Forget a saved set of duties before adding another.");
    if (data.plans.some(plan => plan.name.toLowerCase() === name.trim().toLowerCase())) throw new Error("Choose a different name for these duties.");
    const plan = { id: randomUUID(), name: name.trim(), duties, roster };
    return { ...data, plans: [plan, ...data.plans] };
  });
  return { saved: true, duties: true, name: name.trim() };
}
