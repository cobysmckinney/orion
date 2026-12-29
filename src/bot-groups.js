// Groups organize the sidebar and name a set of invitations. A group
// never owns a chat, notebook, workspace or task.
import { botNameKey, handleOf, MAIN_BOT_IDENTITY, MAX_INVITES } from "./bot-mentions.js";
import { isBotId, MAX_BOTS } from "./bot-tasks.js";
import { isRecord } from "./is-record.js";

const MAIN = MAIN_BOT_IDENTITY.id;
export const MAX_GROUP_NAME = 60;
export const MAX_GROUPS = MAX_BOTS + 1;
const groupId = /^group-[a-f0-9]{8}$/;

export function groupNameError(name, groups, id) {
  if (typeof name !== "string" || name.length > MAX_GROUP_NAME || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ||
      !/[\p{L}\p{N}]/u.test(name)) return "Enter a group name with a letter or number.";
  const key = botNameKey(name);
  if (groups.some(group => group.id !== id && botNameKey(group.name) === key)) return "Another group already uses that @handle.";
  return "";
}

// Reject a whole edit before saving. When reading an old or damaged file,
// skip malformed groups rather than turning part of one into an invitation.
export function botGroups(value, { strict = false } = {}) {
  const invalid = () => { throw new Error("Invalid bot groups."); };
  if (!Array.isArray(value)) return strict ? invalid() : [];
  const groups = [], assigned = new Set();
  for (const group of value) {
    const { id, name, botIds } = group ?? {};
    if (groups.length >= MAX_GROUPS || !isRecord(group) || typeof id !== "string" || !groupId.test(id) ||
        groups.some(item => item.id === id) || groupNameError(name, groups, id) ||
        !Array.isArray(botIds) || botIds.length > MAX_INVITES || new Set(botIds).size !== botIds.length ||
        ![...botIds].every(bot => (bot === MAIN || isBotId(bot)) && !assigned.has(bot)) ||
        (strict && Object.keys(group).length !== 3)) {
      if (strict) invalid();
      continue;
    }
    for (const bot of botIds) assigned.add(bot);
    groups.push({ id, name: name.trim(), botIds: [...botIds] });
  }
  return groups;
}

// A group must never take a bot's existing handle, even when the bot is
// the sender or has a duplicate name. Bot suffixes are always hex ids.
export function groupHandle(name, botHandles) {
  return handleOf(name) + (botHandles.has(botNameKey(name)) ? "~group" : "");
}

// Resolve stable ids against today's roster on both sides of the bridge.
// Renames follow the bot. A replacement with the same name never joins.
// Retain the saved ids for edits, but only resolved members can be invited.
export function groupRoster(groups, profiles) {
  if (!groups?.length) return [];
  const byId = new Map(profiles.map(bot => [bot.id, bot]));
  const handles = new Set(profiles.map(bot => botNameKey(bot.name)));
  return groups.map(({ id, name, botIds }) => {
    const members = botIds.map(botId => byId.get(botId)).filter(Boolean)
      .sort((a, b) => Number(b.id === MAIN) - Number(a.id === MAIN));
    return { id, name, botIds, handle: groupHandle(name, handles), members, unavailable: botIds.length - members.length };
  });
}

// One home in the sidebar per bot. Moving a bot and removing it from its
// old group are a single preferences edit. Never persist derived profiles.
export function editGroup(groups, { id, name, botIds = [] }) {
  const next = [];
  for (const group of groups) {
    if (group.id === id) {
      if (name !== undefined) next.push({ id, name, botIds });
    } else {
      // An incomplete directory must not erase another group's assignments.
      next.push({ id: group.id, name: group.name, botIds: group.botIds.filter(bot => !botIds.includes(bot)) });
    }
  }
  if (name !== undefined && !next.some(group => group.id === id)) next.push({ id, name, botIds });
  return botGroups(next, { strict: true });
}

export function moveToGroup(groups, botId, target) {
  const source = groups.find(group => group.botIds.includes(botId));
  if (source?.id === target?.id) return null;
  if (!target) {
    return editGroup(groups, { ...source, botIds: source.botIds.filter(id => id !== botId) });
  }
  if (target.botIds.length >= MAX_INVITES) throw new Error(`A group can have up to ${MAX_INVITES} bots.`);
  return editGroup(groups, { ...target, botIds: [...target.botIds, botId] });
}
