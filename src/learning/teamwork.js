// Compatibility reader for the old pair history. Never use a pair to
// decide who joins, what they should do, or what a model sees. Only
// explicit forgetting and removing a bot can change an existing file.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { botKnowledge, knowledgeFile, withBotKnowledge } from "../bot-knowledge.js";
import { botRosterHandles, MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { isBotId, isBotJob, MAX_BOTS } from "../bot-tasks.js";
import { defineStore } from "../core/store.js";
import { intactJobs } from "../schedule.js";
import { containsSecret } from "./redact.js";
import { FOCUSES, validTeamHandle } from "./legacy-roles.js";

const SCOPES = ["shared", "all", "off"];
// All specialists plus Gizmo. Meeting another bot must not evict an
// older partner's agreement from a full roster.
const MAX_PAIRS = MAX_BOTS * (MAX_BOTS + 1) / 2;
const CHATS_PER_DAY = 2;
const validId = id => id === MAIN_BOT_IDENTITY.id || isBotId(id);
const two = (values, valid) => Array.isArray(values) && values.length === 2 &&
  values[0] !== values[1] && values.every(valid);
const roles = value => two(value, role => typeof role === "string" && Object.hasOwn(FOCUSES, role));
const count = value => Number.isSafeInteger(value) && value >= 0;
const counters = ["tasks", "partial", "followUps"];
const key = ids => ids.join("/");
const revision = value => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);

function validCounts(values) {
  return counters.every(k => count(values?.[k])) && values.partial <= values.tasks && values.followUps <= values.tasks;
}

function validPair(pair) {
  return revision(pair?.id) && two(pair.ids, validId) && pair.ids[0] < pair.ids[1] &&
    validCounts(pair) && count(pair.conversations) && count(pair.lastChat) && pair.lastChat <= 8.64e15 &&
    (pair.baseline === undefined || (validCounts(pair.baseline) && validCounts(sinceAgreement(pair)))) &&
    (pair.previous == null || roles(pair.previous)) &&
    (pair.agreementId === undefined || (pair.agreed !== undefined && revision(pair.agreementId))) &&
    (pair.agreed === undefined || roles(pair.agreed)) && (pair.suggested === undefined || roles(pair.suggested));
}

function parse(text) {
  const data = JSON.parse(text);
  if (!SCOPES.includes(data?.scope) || (data.generation !== undefined && !revision(data.generation)) ||
      (data.introductionCursor !== undefined && (!count(data.introductionCursor) || data.introductionCursor > MAX_PAIRS)) ||
      !Array.isArray(data.pairs) || data.pairs.length > MAX_PAIRS ||
      (data.attempts !== undefined && (!Array.isArray(data.attempts) || data.attempts.length > CHATS_PER_DAY ||
        !data.attempts.every(item => typeof item === "string" && /^[a-f0-9]{64}$/.test(item)))) ||
      !data.pairs.every(validPair) ||
      new Set(data.pairs.map(pair => key(pair.ids))).size !== data.pairs.length ||
      new Set(data.pairs.map(pair => pair.agreementId ?? pair.id)).size !== data.pairs.length ||
      new Set(data.pairs.map(pair => pair.id)).size !== data.pairs.length) {
    throw new Error("Invalid teamwork history.");
  }
  return data;
}

// Keep all compatibility fields, including daily attempts, intact for rollback.
const store = defineStore({
  name: "teamwork", kind: "record", parse, format: JSON.stringify,
  path: () => withBotKnowledge(null, () => knowledgeFile(join(botKnowledge().learning, "teamwork.json"))),
  empty: () => ({ scope: "shared", pairs: [] }),
  onDamage: () => ({ scope: "off", pairs: [] }),
});

function roster() {
  const jobs = intactJobs();
  if (!jobs) return new Map();
  const bots = jobs.filter(isBotJob).filter(bot => isBotId(bot.id) && typeof bot.name === "string");
  return new Map(botRosterHandles(bots).map(({ id, name, handle }) => {
    // Keep existing pairs accessible for review and removal after a rename.
    // A display-only substitute must never be a speaker or enter a prompt.
    const masked = containsSecret(name) || !validTeamHandle(handle);
    return [id, masked ? { id, handle: "Bot~" + id, masked: true } : { id, handle }];
  }));
}

// Validate the original counters without turning them into claims of success.
function sinceAgreement(pair) {
  return pair.baseline && Object.fromEntries(counters.map(k => [k, pair[k] - pair.baseline[k]]));
}

// Resolve names only for display. An unavailable bot can still be forgotten.
export function legacyRoles() {
  const { pairs } = store.read();
  const bots = roster();
  const describe = list => list ? list.map(role => FOCUSES[role]) : null;
  return pairs.map(({ id, ids, agreed, suggested, previous, tasks, lastChat }) => ({
    id, members: ids.map(bot => bots.get(bot) ?? { id: bot, handle: "Bot~" + bot, masked: true }),
    agreed: describe(agreed), suggested: describe(suggested), previous: describe(previous), tasks, lastChat,
  }));
}

export async function forgetLegacyRoles(id) {
  await store.updateAsync(data => {
    const pairs = data.pairs.filter(pair => pair.id !== id);
    if (pairs.length === data.pairs.length) throw new Error("This pair changed. Refresh the list and try again.");
    // An older process may still have a completed board waiting for
    // this lock. Invalidate its generation so it cannot recreate the
    // forgotten pair (#1206), even on files predating that marker.
    return { ...data, pairs, generation: randomUUID() };
  });
  return legacyRoles();
}

export function forgetTeamBot(id, asyncWrite = false) {
  // Read under the same lock as a writer running an older version.
  const remove = data => {
    const pairs = data.pairs.filter(pair => !pair.ids.includes(id));
    if (pairs.length !== data.pairs.length) return { ...data, pairs };
  };
  return asyncWrite ? store.updateAsync(remove) : store.update(remove);
}
