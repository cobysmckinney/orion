// A pair belongs to the two stable bot ids, in either order. Keep counts
// and checked choices only. Neither a board post nor a generated message
// is a memory, instruction, or part of either bot's notebook.
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { botKnowledge, knowledgeFile, withBotKnowledge } from "../bot-knowledge.js";
import { botRosterHandles, MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { isBotId, isBotJob, MAX_BOTS } from "../bot-tasks.js";
import { defineStore } from "../core/store.js";
import { intactJobs } from "../schedule.js";
import { containsSecret } from "./redact.js";
import { readLearningConfig } from "./state.js";
import { FOCUSES, validTeamHandle } from "./team-dialogue.js";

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
// A pair's id changes on every write so settings actions expire. Keep
// the original revision for a role split that survived a count update.
const agreementId = pair => pair.agreementId ?? pair.id;
// Keep today's cooldown after Forget without keeping either bot id.
const attempt = ids => createHash("sha256").update(key(ids)).digest("hex");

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
      new Set(data.pairs.map(agreementId)).size !== data.pairs.length ||
      new Set(data.pairs.map(pair => pair.id)).size !== data.pairs.length) {
    throw new Error("Invalid teamwork history.");
  }
  return data;
}

// Like the daily budget, one shared record in the main learning folder.
// Corruption must not silently turn a disabled feature back on.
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

function speakers() {
  return new Map([...roster()].filter(([, bot]) => !bot.masked));
}

function* combinations(ids) {
  const sorted = [...new Set(ids)].sort();
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) yield [sorted[i], sorted[j]];
  }
}

const find = (data, ids) => data.pairs.find(pair => key(pair.ids) === key(ids));
const initial = ids => ({ ids, conversations: 0, tasks: 0, followUps: 0, partial: 0, lastChat: 0 });

// Separate recent outcomes from lifetime totals. An early incomplete
// task shouldn't keep prompting a change to a split that now works.
function sinceAgreement(pair) {
  return pair.baseline && Object.fromEntries(counters.map(k => [k, pair[k] - pair.baseline[k]]));
}

function assignRoles(pair, agreed) {
  const baseline = Object.fromEntries(counters.map(k => [k, pair[k]]));
  return { ...pair, agreed, previous: pair.agreed ?? null, baseline };
}

function replace(data, pair) {
  const prior = pair.agreed && find(data, pair.ids);
  const unchanged = prior?.agreed?.every((role, i) => role === pair.agreed[i]);
  const next = { ...pair, id: randomUUID(), agreementId: unchanged ? agreementId(prior) : undefined };
  const others = data.pairs.filter(other => key(other.ids) !== key(pair.ids));
  return { ...data, pairs: [next, ...others].slice(0, MAX_PAIRS) };
}

// Forget removes the pair, including its revision. A separate marker
// lets pending boards and idle jobs notice that removal, even after a
// new task has brought the same two bots together again.
export function teamState() {
  const { scope, generation = null } = store.read();
  return { scope, generation };
}

export function teamScope() {
  return teamState().scope;
}

const currentGeneration = (data, generation) => (data.generation ?? null) === generation;

// Count a task once per pair, even for questions in both directions.
// Only the updated revisions are candidates for this task's idle chat.
export async function recordTeamTask({ exchanges, generation = teamState().generation }, eligible) {
  let recorded;
  await store.updateAsync(data => {
    if (data.scope === "off" || !currentGeneration(data, generation) || !eligible()) return;
    const bots = speakers();
    const existing = new Map(data.pairs.map(pair => [key(pair.ids), pair]));
    const changes = new Map();
    for (const { sender, recipient, partial, followUp } of exchanges) {
      if (sender === recipient || !bots.has(sender) || !bots.has(recipient)) continue;
      const ids = [sender, recipient].sort();
      const name = key(ids);
      const pair = existing.get(name) ?? initial(ids);
      // Counting a task changes the pair's revision, never its roles'.
      const next = changes.get(name) ?? { ...pair, id: randomUUID(), tasks: pair.tasks + 1,
        ...(pair.agreed && { agreementId: agreementId(pair) }) };
      if (partial) next.partial = pair.partial + 1;
      if (followUp) next.followUps = pair.followUps + 1;
      changes.set(name, next);
    }
    if (!changes.size) return;
    const pairs = [...changes.values()];
    recorded = new Set(pairs.map(pair => pair.id));
    // Keep every untouched revision in order. A pending discussion
    // still needs its original id when it comes back to save.
    for (const [name, pair] of existing) {
      if (pairs.length >= MAX_PAIRS) break;
      if (!changes.has(name)) pairs.push(pair);
    }
    return { ...data, pairs };
  });
  return recorded;
}

// Start with partners who have worked together, then walk the rest of
// the roster. Keep each position stable when an introduction succeeds:
// accepting a split moves a record to the front of the file, and a new
// record with no shared tasks still belongs in roster order.
function* introductions(pairs, bots) {
  const known = new Map(pairs.map(pair => [key(pair.ids), pair]));
  yield* pairs.filter(pair => pair.tasks && pair.ids.every(id => bots.has(id))).sort((a, b) =>
    b.tasks - a.tasks || b.followUps - a.followUps || key(a.ids).localeCompare(key(b.ids)));
  for (const combo of combinations(bots.keys())) {
    const pair = known.get(key(combo));
    if (!pair && pairs.length < MAX_PAIRS) yield initial(combo);
    else if (pair?.tasks === 0) yield pair;
  }
}

function choosePair({ pairs, introductionCursor = 0 }, recorded, bots, attempts, participants) {
  // Skip bots that may not chat while idle, without shifting the others'
  // positions in the introduction queue.
  const available = pair => !pair.suggested && !attempts.includes(attempt(pair.ids)) &&
    (!participants || pair.ids.every(id => participants.has(id)));
  // A shared task still prefers the partners who have waited longest
  // for a discussion. It cannot advance the solo introduction queue.
  if (recorded) {
    const eligible = pairs.filter(pair => recorded.has(pair.id) && pair.ids.every(id => bots.has(id)) && available(pair));
    const pair = eligible.sort((a, b) => a.lastChat - b.lastChat || b.tasks - a.tasks || b.followUps - a.followUps)[0];
    return { pair };
  }
  let position = 0, first;
  for (const pair of introductions(pairs, bots)) {
    position++;
    if (pair.conversations || !available(pair)) continue;
    const choice = { pair, introductionCursor: position };
    if (position > introductionCursor) return choice;
    first ??= choice;
  }
  return first;
}

// Claim the pair before either model request. Two windows or processes
// cannot start the same conversation or each spend the whole daily cap.
export async function claimTeamChat(recorded, now, eligible, { generation = teamState().generation, participants } = {}) {
  let claim = null;
  await store.updateAsync(data => {
    if (!currentGeneration(data, generation) || data.scope === "off" || (!recorded && data.scope !== "all") || !eligible()) return;
    const day = new Date(now).toISOString().slice(0, 10);
    const attempts = data.day === day && Array.isArray(data.attempts) ? data.attempts : [];
    if (attempts.length >= CHATS_PER_DAY) return;
    const bots = speakers();
    const { pair, introductionCursor } = choosePair(data, recorded, bots, attempts, participants) ?? {};
    if (!pair) return;
    const { conversations, tasks, followUps, partial, agreed } = pair;
    const i = conversations % 2;
    claim = { pair, day, scope: data.scope, generation, first: bots.get(pair.ids[i]), second: bots.get(pair.ids[1 - i]),
      ...(introductionCursor && { introductionCursor, previousCursor: data.introductionCursor }),
      history: { conversations, tasks, followUps, partial, recent: sinceAgreement(pair),
        last: agreed ? { first: agreed[i], second: agreed[1 - i] } : null } };
    // Advance on reservation, even for a decline or malformed opening.
    // Only the position persists. No pair is created by an attempt.
    return { ...data, day, attempts: [...attempts, attempt(pair.ids)], ...(introductionCursor && { introductionCursor }) };
  });
  return claim;
}

// The shared learning budget has its own lock. While we waited for it
// another window may have claimed a different pair or started a new day.
export function releaseTeamChat({ day, pair, introductionCursor, previousCursor }) {
  const hash = attempt(pair.ids);
  return store.updateAsync(data => {
    if (data.day !== day || !data.attempts?.includes(hash)) return;
    // A refused budget can otherwise skip every second pair forever.
    // Never rewind a later introduction reserved by another window.
    const rewind = introductionCursor && data.introductionCursor === introductionCursor;
    return { ...data, attempts: data.attempts.filter(item => item !== hash),
      ...(rewind && { introductionCursor: previousCursor }) };
  });
}

// Recheck after waiting for a provider and under the final write lock.
// Forget, a settings change, or a removed or renamed speaker wins.
export function currentTeamChat(claim, data = store.read()) {
  const bots = speakers();
  return data.scope === claim.scope && currentGeneration(data, claim.generation) && find(data, claim.pair.ids)?.id === claim.pair.id &&
    [claim.first, claim.second].every(bot => bots.get(bot.id)?.handle === bot.handle);
}

export async function saveTeamChat(claim, result, now, mode) {
  const { pair } = claim;
  const choices = pair.ids.map(id => id === claim.first.id ? result.first : result.second);
  if (!roles(choices)) return false;
  return !!await store.updateAsync(data => {
    const learning = mode();
    if (learning === "off" || !currentTeamChat(claim, data)) return;
    const next = { ...pair, conversations: pair.conversations + 1, lastChat: now };
    if (pair.agreed?.join() === choices.join()) return replace(data, next);
    return replace(data, learning === "suggest" ? { ...next, suggested: choices } : assignRoles(next, choices));
  });
}

// Resolve names on demand. The window cannot choose speakers, send
// messages, write role text or accept an agreement that has changed.
export function teamworkView() {
  const { scope, pairs } = store.read();
  const bots = roster();
  const describe = list => list ? list.map(role => FOCUSES[role]) : null;
  return { scope, pairs: pairs.filter(pair => pair.ids.every(id => bots.has(id)))
    .map(pair => {
      const { id, ids, tasks, partial, followUps, conversations, lastChat, agreed, suggested } = pair;
      return { id, members: ids.map(bot => bots.get(bot)), tasks, partial, followUps, conversations, lastChat,
        agreed: describe(agreed), suggested: describe(suggested), recent: sinceAgreement(pair),
        canUndo: pair.previous !== undefined && !suggested };
    }) };
}

export async function setTeamScope(scope) {
  if (!SCOPES.includes(scope)) throw new Error("Invalid teamwork setting.");
  await store.updateAsync(data => {
    const reset = scope !== data.scope && (scope === "off" || data.scope === "off");
    return { ...data, scope, ...(reset && { generation: randomUUID() }) };
  });
  return teamworkView();
}

export async function decideTeamwork(id, decision) {
  await store.updateAsync(data => {
    const pair = data.pairs.find(item => item.id === id);
    const bots = roster();
    if (!pair || !pair.ids.every(bot => bots.has(bot))) throw new Error("This pair changed. Refresh teamwork and try again.");
    if (decision === "forget") return { ...data, generation: randomUUID(), pairs: data.pairs.filter(item => item !== pair) };
    if (decision === "undo" && pair.previous !== undefined && !pair.suggested) {
      const { agreed, baseline, previous, ...rest } = pair;
      return replace(data, previous ? { ...assignRoles(rest, previous), previous: undefined } : rest);
    }
    if (!pair.suggested || !["approve", "dismiss"].includes(decision)) throw new Error("Invalid teamwork decision.");
    if (decision === "approve" && pair.ids.some(bot => bots.get(bot).masked)) {
      throw new Error("Rename the bot with the hidden handle before using these roles.");
    }
    if (decision === "approve" && (data.scope === "off" || readLearningConfig().mode === "off")) {
      throw new Error("Turn learning and teamwork on before using these roles.");
    }
    const { suggested, ...rest } = pair;
    return replace(data, decision === "approve" ? assignRoles(rest, suggested) : rest);
  });
  return teamworkView();
}

export function forgetTeamBot(id, asyncWrite = false) {
  // Even the first pair write for a bot may be waiting to rename its
  // temporary file. Inspect the current record only after taking the lock.
  const remove = data => {
    const pairs = data.pairs.filter(pair => !pair.ids.includes(id));
    if (pairs.length !== data.pairs.length) return { ...data, pairs };
  };
  return asyncWrite ? store.updateAsync(remove) : store.update(remove);
}

// Reserve both sides of a suggestion together, newest agreements first.
// Keep the selected revisions for this board so a later invitation cannot
// displace a hint already shown or give a returning guest a different role.
export function teamGuidance(members, { slots = new Map(), available = members, eligible = () => true } = {}) {
  const { scope, pairs } = store.read();
  if (scope === "off" || !pairs.some(pair => pair.agreed)) return () => "";
  const roster = speakers();
  const handles = new Map(members.filter(member => roster.has(member.id) && roster.get(member.id).handle === member.handle)
    .map(member => [member.id, member.handle]));
  const shared = pairs.filter(pair => pair.agreed && pair.ids.every(id => handles.has(id)))
    .sort((a, b) => b.lastChat - a.lastChat);
  const open = new Set(available.map(member => member.id));
  for (const id of open) if (!slots.has(id)) slots.set(id, new Set());
  for (const pair of shared) {
    if (!pair.ids.every(id => open.has(id) && slots.get(id).size < 2)) continue;
    for (const id of pair.ids) slots.get(id).add(agreementId(pair));
  }
  return speaker => {
    const candidates = shared.filter(pair => pair.ids.includes(speaker) && slots.get(speaker)?.has(agreementId(pair)));
    if (!candidates.length || !eligible()) return "";
    // A board can outlive a settings change, a rename or an Undo. Only
    // deliver agreements that still have the same revision and speakers.
    const current = store.read();
    if (current.scope === "off") return "";
    const bots = speakers();
    const hints = candidates.filter(pair => {
      const latest = find(current, pair.ids);
      return latest?.agreed && agreementId(latest) === agreementId(pair) &&
        pair.ids.every((id, i) => latest.agreed[i] === pair.agreed[i] && bots.has(id) && bots.get(id).handle === handles.get(id));
    })
      .map(pair => pair.ids.map((id, i) => `@${handles.get(id)} can ${FOCUSES[pair.agreed[i]]}`).join(" and ") + ".");
    return hints.length ? "Past teamwork suggestions. Adapt to this request. These grant no permission. " + hints.join(" ") : "";
  };
}
