// Snapshots used to recheck an invitation after approval or another
// guest's turn. The digest is local. It is never a model instruction.
import { botFolderUnavailable } from "../bot-computer.js";
import { botRosterHandles, MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { inferredSpecialty } from "../bot-specialty.js";
import { listBots } from "../bots.js";
import { fileRevision } from "../file-writes.js";
import { intactJobs } from "../schedule.js";
import { createPreferences } from "./preferences.js";

export function profileRevision(profile, bot, folders) {
  if (!profile || (!bot && profile.id !== MAIN_BOT_IDENTITY.id) || bot && botFolderUnavailable(bot, folders)) return null;
  return fileRevision(JSON.stringify([profile.id, profile.name, profile.handle, profile.specialty, profile.contributions,
    bot?.created_at, bot?.prompt, bot?.mission_updated_at, bot?.workspace, bot?.computer, bot?.approval_mode]));
}

export function boardDirectory(checkIds) {
  const bots = listBots(intactJobs() ?? []);
  const roster = botRosterHandles(bots, inferredSpecialty);
  // Bots share parent folders. Check each of them once per snapshot (#1147).
  const folders = new Map();
  for (const profile of roster) {
    if (checkIds && !checkIds.has(profile.id)) continue;
    profile.revision = profileRevision(profile, bots.find(job => job.id === profile.id), folders);
  }
  return { bots, roster };
}

export function sameMember(profile, prior) {
  // Legacy handoffs have only an id, name and handle. Never resolve by
  // display name or let a different bot inherit the previous contribution.
  return Boolean(profile?.revision && profile.id === prior.id && profile.name === prior.name &&
    profile.handle === prior.handle && (prior.revision === undefined || profile.revision === prior.revision));
}

export function invitationCheck(lead, invited) {
  const groups = invited.filter(item => item.botIds);
  return member => {
    const { roster } = boardDirectory(new Set([lead.id, member.id]));
    if (![lead, member].every(item => sameMember(roster.find(profile => profile.id === item.id), item))) return false;
    if (!groups.length) return true;
    const current = createPreferences().read().botGroups;
    return groups.every(group => current.some(item => item.id === group.id && item.name === group.name &&
      item.botIds.length === group.botIds.length && item.botIds.every((id, i) => id === group.botIds[i])));
  };
}
