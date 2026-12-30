// The desktop can choose only a host-identified specialist folder. A preview
// checks the directory itself and the applicable rules, never its contents.
import { randomUUID } from "node:crypto";
import { accessRevision, backgroundAllowed, PREFERENCES_PATH, preferencesStore, readAutomaticAccess, subscribed } from "../automatic-access.js";
import { actionsEnabled, assignmentBlock, assignmentFolder, watchKey, watchedFolder } from "../automatic-work.js";
import { MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { isBotId } from "../bot-tasks.js";
import { findBot, listBots } from "../bots.js";
import { teamLearningAllowed } from "../learning/team-chats.js";
import { teamScope } from "../learning/teamwork.js";
import { machinePolicy } from "../machine-policy.js";
import { jobRunMode, readJobs } from "../schedule.js";
import { canDraft } from "./outreach-drafts.js";
import { fingerprint, inspectFiles, ownerKey } from "./outreach-sources.js";
import { outreachStore } from "./outreach-state.js";

function folderOption(bot, saved, policy) {
  if (!bot.computer?.ownFolder && !saved) return null;
  let binding;
  try { binding = assignmentFolder(bot, policy); } catch { /* Allow a previous choice to be withdrawn. */ }
  const key = binding && watchKey(bot, binding);
  const matches = Boolean(key && key === saved?.key);
  const scope = matches && ["names", "documents"].includes(saved.scope) ? saved.scope : "off";
  return { key, scope, path: binding?.path, changed: Boolean(saved && !matches),
    revision: fingerprint(ownerKey(bot), bot.name, bot.mission_updated_at, bot.approval_mode, key, saved?.key, saved?.scope) };
}

export function automaticOptions(policy = machinePolicy()) {
  const { folders, mutedFollowUps, mutedActions } = readAutomaticAccess();
  const drafts = canDraft(policy);
  const bots = [MAIN_BOT_IDENTITY, ...listBots().filter(bot => isBotId(bot.id))];
  const partners = bots.filter(bot => bot.enabled && bot.outreach_since !== null && jobRunMode(bot) === "auto" &&
    !mutedFollowUps?.includes(bot.id) && !mutedActions?.includes(bot.id));
  const teamwork = partners.length > 1 && teamLearningAllowed(policy) && teamScope() !== "off";
  return bots.map(bot => {
    const folder = folderOption(bot, folders?.[bot.id], policy);
    const block = assignmentBlock(bot, policy) ?? (!folder?.key ? "unavailable" : null);
    return { id: bot.id, name: bot.name, enabled: bot.enabled === true, running: bot.last_status === "running",
      restricted: jobRunMode(bot) !== "auto", drafts, teamwork: teamwork && partners.includes(bot),
      assignment: !block, assignmentBlock: block,
      ...(bot.outreach_since === null && { quiet: true }), ...(bot.starter && { starter: true }),
      ...(folder && { folder: { path: folder.path, scope: folder.scope, changed: folder.changed, revision: folder.revision } }) };
  });
}

// Capture what is already present at the time of opt-in. If the scan
// cannot finish, the next complete idle scan establishes the baseline.
async function baseline(bot, policy) {
  const access = readAutomaticAccess();
  const binding = watchedFolder(bot, policy, access);
  if (!binding) return;
  const owner = ownerKey(bot);
  const version = accessRevision(bot, access);
  const { snapshot } = await inspectFiles(bot, readJobs(), { folders: {}, checks: [] }, Date.now(), policy,
    { binding, room: false, access: version });
  if (!snapshot) return;
  await outreachStore().updateAsync(current => {
    if (accessRevision(bot) !== version || current.folders[owner]?.access === version) return;
    return { ...current, folders: { ...current.folders, [owner]: snapshot } };
  });
}

export async function setAutomaticFolder(id, revision, scope, policy = machinePolicy()) {
  if (!isBotId(id) || !["off", "names", "documents"].includes(scope)) throw new Error("Invalid folder choice.");
  let bot;
  await preferencesStore(PREFERENCES_PATH).updateAsync(saved => {
    bot = findBot(id);
    const folder = bot && folderOption(bot, saved.automaticFolders?.[id], policy);
    if (!folder || folder.revision !== revision) throw new Error("This bot or folder changed. Review it again.");
    const automaticFolders = { ...saved.automaticFolders };
    if (scope === "off") delete automaticFolders[id];
    else {
      if (!folder.key || !subscribed(bot, saved) || !backgroundAllowed(saved, policy) ||
          (scope === "documents" && (!actionsEnabled(bot, saved) || assignmentBlock(bot, policy)))) {
        throw new Error("The current settings do not allow this folder choice.");
      }
      automaticFolders[id] = { key: folder.key, scope };
    }
    return { ...saved, automaticFolders, automaticResumes: { ...saved.automaticResumes, [id]: randomUUID() } };
  });
  if (scope !== "off") {
    try { await baseline(bot, policy); } catch { /* First complete scan will skip existing files. */ }
  }
  return automaticOptions(policy);
}
