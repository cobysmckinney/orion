// Data for the desktop Bots page, kept apart from Electron so it can be
// tested directly. Every write validates its input here; the renderer is
// never trusted.
import { isRecord as record } from '../is-record.js';
import { instructionHistory } from '../bot-instructions.js';
import {
  listBots, botRemovalCheck, findBot, createBotAsync, updateBotAsync, allowBotWork, changeBotComputer, queueBotRunAsync, deleteBotAsync, writeNotebookAsync, restorePreviousNotebookAsync, restoreNotebookVersionAsync, notebookHistory,
  readNotebook, notebookInfo, recentRuns, botTeachPrompt, unreportedRuns, unreportedRunCount, markRunsReportedAsync, runReportPost,
  MAX_NOTEBOOK_CHARS, MAX_MISSION_CHARS, isBotId, restoreInstructionsAsync,
} from '../bots.js';
import { missionDelivery, missionDeliveries } from '../automatic-work.js';
import { intactJobs, jobWorkspaceMissing, readJobs } from '../schedule.js';
import { taskSourceLimits } from './task-source-limits.js';
import { grantOwner } from '../grant-owner.js';
import { hasTaskThread, MAX_BOTS, ownerOf } from '../bot-tasks.js';
import { MAIN_BOT_IDENTITY, botMentions, invitationPeers, invitationProblem } from '../bot-mentions.js';
import { workAlone } from '../bot-intent.js';
import { matchSpecialists } from '../bot-specialists.js';
import { resolveDuties, preferredProcedure, disputeGroupWork } from './group-duties.js';
import { boardDirectory, invitationCheck, sameMember } from './board-directory.js';
import { groupRoster } from '../bot-groups.js';
import { createPreferences } from './preferences.js';
import { botComputer, botFolderUnavailable, checkBotFolder, computerLocations, computerSettings, checkProfileKey } from '../bot-computer.js';
import { keepSystemFolder, originalSystemFolder, savedSystemFolder, useHomeFolder } from '../saved-folder.js';
import { savedSpecialty, savedContributions } from '../bot-profile.js';
import { inferredSpecialty } from '../bot-specialty.js';
import { hasBotProfile } from './browser-profiles.js';
import { listSessions } from '../sessions.js';
import { desktopTask, schedulerView, shortText, jobModeView, jobTimingView } from './data.js';
import { reportHistory, markResultsSeen, retainedStarts, taskHistory, RECENT_REPORTS } from './run-summaries.js';
import { reportView } from './run-summary-reader.js';
import { reviewedSharing, sharingFields } from './shared-results.js';
import { MORNING_BRIEFING } from '../daily-brief.js';
import { addBriefingSkill, briefingOptions, hasBriefingSkill } from './briefing-starter.js';

export const validBotId = isBotId;
export const computerFor = id => id == null ? null : botComputer(findBot(id));

function defaultFolder(bot) {
  const { folder } = botComputer(bot);
  if (folder) return checkBotFolder(folder);
  // An older bot's workspace was only for unattended runs. Its messages
  // still use the folder the user selected, or Gizmo's default.
  return bot.computer && bot.workspace !== process.cwd() ? bot.workspace : null;
}

export function botFolder(id, taskId = null) {
  if (taskId !== null) {
    const { task, jobs } = previewTask(id, taskId);
    if (!task.workspace || jobWorkspaceMissing(task, jobs)) throw new Error('The task’s working folder is unavailable.');
    return task.workspace;
  }
  if (id === null) return process.cwd();
  const bot = findBot(id);
  return defaultFolder(bot) ?? bot.workspace;
}

// Resolve a saved task from its owner and id, never a renderer-supplied
// path. A draft for a new task uses the bot's current working folder.
function previewTask(botId, taskId) {
  // The first task for Gizmo can predate the schedule file itself.
  if (botId === null && taskId === null) return { task: { workspace: process.cwd() } };
  const jobs = intactJobs();
  if (!jobs || !grantOwner(botId ?? MAIN_BOT_IDENTITY.id, jobs)) throw new Error('Check the task’s bot.');
  if (taskId === null) return { task: jobs.find(job => job.id === botId && job.kind === 'bot'), jobs };
  const tasks = jobs.filter(job => job.id === taskId);
  if (tasks.length !== 1 || ownerOf(tasks[0]) !== botId) throw new Error('Check the task’s owner.');
  return { task: tasks[0], jobs };
}

// These are limits on whole tools. A preview cannot authorize a particular
// call or predict rules tied to a file or a browser operation.
export function taskSources(botId, taskId, includeFolder, options) {
  const { task, jobs } = previewTask(botId, taskId);
  const folder = task.workspace;
  const limits = taskSourceLimits(folder, options);
  if (!includeFolder) return { limits };
  return { limits, folder: folder || null, unavailable: !folder || jobWorkspaceMissing(task, jobs) };
}

// The saved conversation a bot's chat reopens: the newest session recorded
// from that chat (features/bots.js saves the bot's id with it), or null.
export function botChatSession(id, clearedThrough = null) {
  if (!validBotId(id)) return null;
  try {
    const latest = listSessions().find(session => session.botChat === id);
    if (!latest || (clearedThrough !== null && Date.parse(latest.savedAt) <= clearedThrough)) return null;
    return latest.id;
  } catch { return null; }
}

function boardMember({ id, name, handle, specialty, contributions, revision }, bots) {
  if (id === MAIN_BOT_IDENTITY.id) return { id, name, handle, specialty, revision };
  const profile = bots.find(bot => bot.id === id);
  let directory;
  try { directory = defaultFolder(profile) ?? profile.workspace; }
  catch { throw new Error('A mentioned bot’s folder is unavailable. Right-click the bot and choose Folder and browser profile.'); }
  return { id, name, handle, specialty, revision, ...(contributions && { contributions }), directory, mission: profile.prompt, notebook: readNotebook(id) };
}

// Keep just the identities of potential guests. After approval, a renamed
// bot or a replacement with the same handle must not inherit the invitation.
function approvedMember(target) {
  const { bots, roster } = boardDirectory();
  const match = roster.find(bot => bot.id === target.id);
  if (!sameMember(match, target)) return null;
  return boardMember(match, bots);
}

function boardFor(text, lead, roster, bots, members = [], invited = []) {
  const seated = new Set([lead.id, ...members.map(member => member.id)]);
  // Resolve handles and public roles before filtering. A missing folder must
  // not let an unavailable profile hide another match for the same topic.
  const profiles = new Map(bots.map(bot => [bot.id, bot]));
  const candidates = roster.filter(({ id, revision }) => revision && !seated.has(id));
  // Match locally only if this turn allows new guests. Never pass other
  // bots' instructions, notebooks or scheduled tasks to the deciding bot.
  return { lead, members, text: text.trim(), candidates, approvedMember,
    memberCurrent: invitationCheck(lead, invited),
    findProcedure: guests => preferredProcedure(text, lead, guests),
    specialists(signal) {
      // A tie belongs to someone already doing the work.
      const roles = [lead, ...members, ...candidates].filter(bot => profiles.has(bot.id)).map(({ id, name, specialty, contributions }) =>
        ({ id, name, specialty, contributions, prompt: specialty || contributions ? undefined : profiles.get(id).prompt }));
      return matchSpecialists(text, roles, signal);
    } };
}

// The composer authorizes only the selected ids. Resolve them from one
// current directory snapshot. Bot-initiated invitations check their own rule.
export function invitedBots(text, sender, ids, assignments) {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BOTS) throw new Error('Check the bots mentioned in your message.');
  const { bots, roster } = boardDirectory();
  const lead = roster.find(bot => bot.id === (sender ?? MAIN_BOT_IDENTITY.id));
  const groups = groupRoster(createPreferences().read().botGroups, roster);
  const peers = invitationPeers(roster, groups, lead?.id);
  const mentions = botMentions(text, peers);
  const { recipients } = mentions;
  if (!lead || invitationProblem(mentions) ||
      recipients.length !== ids.length || recipients.some(({ id }, index) => id !== ids[index])) {
    throw new Error('The bot list changed. Check your @mentions and try again.');
  }
  const duties = resolveDuties(assignments, mentions, lead, bots, roster, groups);
  const members = recipients.map(bot => boardMember(bot, bots));
  return { ...boardFor(text, lead, roster, bots, members, mentions.invited), inviteAll: mentions.inviteAll, ...duties };
}

// A follow-up is a new invitation to a subset of the last contributors.
// Resolve their public identities first. The engine gets their current
// private briefs only after checking the policy for this request.
function continuingBots(text, sender, previous) {
  const { bots, roster } = boardDirectory();
  const lead = roster.find(bot => bot.id === (sender ?? MAIN_BOT_IDENTITY.id));
  const members = previous.map(item => roster.find(bot =>
    bot.id !== lead?.id && sameMember(bot, item)));
  if (!lead || members.some(member => !member)) throw new Error('The bot list changed. Check who should continue this work.');
  // The preview fixes the whole audience, even with automatic invitations.
  return { lead, members, text: text.trim(), previous, approvedMember, memberCurrent: invitationCheck(lead, []), candidates: [] };
}

// What the chat manager (chats.js) needs for a bot's chat: the bot's name,
// the conversation its chat last had, and the run reports the chat is owed.
export const botChatDirectory = Object.freeze({
  invitedBots,
  continuingBots,
  disputeGroupWork,
  // Ordinary drafts only. Browser notes and attachment descriptions are
  // added to the lead's input later, never to the shareable message.
  // A private edit in the author's own chat still needs its board to retry.
  invitationOptions(text, sender, alone = false) {
    if (!text.trim() || text.trimStart().startsWith('/') || (!alone && workAlone(text))) return null;
    const { bots, roster } = boardDirectory();
    const lead = roster.find(bot => bot.id === (sender ?? MAIN_BOT_IDENTITY.id));
    if (!lead?.revision) return null;
    const board = boardFor(text, lead, roster, bots);
    return board.candidates.length ? board : null;
  },
  ids() {
    const jobs = intactJobs();
    return jobs && new Set(listBots(jobs).map(bot => bot.id));
  },
  find(id) {
    if (!validBotId(id)) return null;
    try { const bot = findBot(id); return bot ? { id: bot.id, name: bot.name } : null; }
    catch { return null; }
  },
  defaultFolder(id) {
    const bot = findBot(id);
    if (!bot) throw new Error('This bot is unavailable. Choose another bot in the sidebar.');
    try { return defaultFolder(bot); }
    catch { throw new Error('This bot’s folder is unavailable. Right-click the bot and choose Folder and browser profile.'); }
  },
  session: botChatSession,
  automaticDelivery(id, key) {
    const bot = validBotId(id) && findBot(id);
    return bot && !hasTaskThread(bot) ? missionDelivery(bot, key) : 'withheld';
  },
  // Only an on-demand mission can post in the conversation.
  // Never include named tasks, even when catching up after a restart.
  // posted: the newest run in the chat's saved conversation, if any.
  reports(id, posted) {
    const bot = validBotId(id) && findBot(id);
    if (!bot || hasTaskThread(bot)) return { runs: [], earlier: 0 };
    const { runs, ...rest } = unreportedRuns(id, [bot], { posted, delivery: missionDeliveries(bot) });
    return { ...rest, runs: runs.map(run => ({ ...run, botName: bot.name })) };
  },
  post: runReportPost,
  // The chat remembers delivery in memory and with its saved conversation.
  // A restored chat can retry a failed marker without repeating the report.
  async reported(id, started) {
    try {
      if (!validBotId(id) || !findBot(id)) return false;
      await markRunsReportedAsync(id, started);
      return true;
    } catch { return false; }
  },
});

// History without what belongs to a bot: the conversation of its chat and the
// sessions of its unattended runs are reached from the bot (its chat, its run
// history), for as long as the bot exists. sessions: listSessions() metadata.
export function withoutBotSessions(sessions) {
  let ids;
  try { ids = new Set(readJobs().filter(ownerOf).map(job => job.id)); } catch { return sessions; }
  if (!ids.size) return sessions;
  return sessions.filter(session => !ids.has(session.botChat) && !ids.has(session.scheduled));
}

function missionResults(bot, history) {
  if (hasTaskThread(bot)) return taskHistory(history.get(bot.id));
  // A report withheld from the chat has no unread mark. Its history in
  // Activity lists every retained run either way.
  const missionStarts = retainedStarts(history.get(bot.id).names);
  try { return { missionStarts, newResults: unreportedRunCount(bot.id, [bot], history, missionDeliveries(bot)) }; }
  catch { return { missionStarts, newResults: 0 }; }
}

// The same merged mission and task timeline for any view of one specialist.
// A directory refresh supplies the already checked histories for all bots.
export function recentBotReports(id, jobs = readJobs(), history) {
  const bot = validBotId(id) && listBots(jobs).find(item => item.id === id);
  if (!bot) return [];
  history ??= reportHistory(jobs.filter(job => ownerOf(job) === id));
  return recentRuns(id, RECENT_REPORTS, jobs, undefined, history, missionDeliveries(bot));
}

function notebookView(id) {
  const info = notebookInfo(id);
  return { notebook: info.text, notebookRevision: info.revision, notebookUpdated: info.updated, notebookHasPrevious: info.hasPrevious };
}

function botView(bot, jobs, history, folders, sharing) {
  const mission = missionResults(bot, history);
  const unreadReports = jobs.reduce((n, job) => n + (job.ownerBotId === bot.id ? history.get(job.id).newResults : 0), mission.newResults);
  const specialty = savedSpecialty(bot.specialty);
  const contributions = savedContributions(bot.contributions);
  const suggestion = inferredSpecialty(bot);
  const folderUnavailable = botFolderUnavailable(bot, folders);
  const systemFolder = savedSystemFolder(bot);
  let locations;
  try {
    const originalSystem = originalSystemFolder(bot);
    locations = { ...computerLocations(bot, folderUnavailable), ...(originalSystem && { originalSystem }) };
  }
  catch { /* A bad folder must not hide the rest of the directory. */ }
  return {
    id: bot.id, name: bot.name, mission: bot.prompt, schedule: bot.schedule ?? null, workspace: bot.workspace, ...(systemFolder && { systemFolder }),
    ...(bot.starter === MORNING_BRIEFING && { briefingSkill: hasBriefingSkill(bot.id) }),
    ...(bot.outreach_since !== undefined && { quiet: bot.outreach_since === null }),
    ...(specialty && { specialty }), ...(contributions && { contributions }),
    ...(suggestion !== undefined && { inferredSpecialty: suggestion }),
    ...jobTimingView(bot), computer: computerSettings(bot), locations, ...(folderUnavailable && { folderUnavailable }),
    lastStatus: bot.last_status, lastError: typeof bot.last_error === 'string' ? bot.last_error : null,
    lastSession: history.get(bot.id).lastSession, runs: bot.runs ?? 0, createdAt: bot.created_at ?? null, ...jobModeView(bot),
    ...sharing(bot.id), ...(hasBotProfile(bot.computer?.key) ? { hasPrivateBrowser: true } : {}),
    ...notebookView(bot.id),
    recentRuns: recentBotReports(bot.id, jobs, history), teachPrompt: botTeachPrompt(),
    ...mission, unreadReports,
  };
}

// A corrupt or locked schedule file yields an empty list plus an `error`.
export function botsView(prepared) {
  const limits = { notebook: MAX_NOTEBOOK_CHARS, mission: MAX_MISSION_CHARS };
  // The bots first: reading them sets a damaged schedule file aside, which the scheduler view then reports.
  let bots;
  try {
    const jobs = readJobs();
    const history = reportHistory(jobs.filter(ownerOf), prepared);
    const folders = new Map(), sharing = sharingFields();
    bots = { bots: listBots(jobs).map(bot => botView(bot, jobs, history, folders, sharing)), mainNotebook: notebookView(MAIN_BOT_IDENTITY.id) };
  }
  catch (error) { bots = { bots: [], error: error.message }; }
  return { scheduler: schedulerView(), ...bots, limits, workspace: process.cwd() };
}

export const botsViewAsync = () => reportView(botsView, true);

function checkFields(fields) {
  if (!record(fields) || !shortText(fields.name, 200) || !shortText(fields.mission, MAX_MISSION_CHARS) ||
      (fields.suggestSpecialty !== undefined && typeof fields.suggestSpecialty !== 'boolean') ||
      !(fields.schedule === null || shortText(fields.schedule, 200))) {
    throw new Error('Invalid bot.');
  }
}

function creationOptions(fields, firstTask) {
  if (fields.quiet !== undefined && typeof fields.quiet !== 'boolean') throw new Error('Invalid work preference.');
  if (fields.quiet && fields.workMode !== undefined) throw new Error('Choose one work preference.');
  const workMode = fields.quiet ? 'manual' : fields.workMode;
  if (workMode === undefined) {
    // Existing callers and saved scheduled work keep their mode.
    return fields.starter === undefined ? { approvalMode: 'auto', computer: fields.computer } : briefingOptions(fields, firstTask);
  }
  if (!['manual', 'messages', 'automatic'].includes(workMode)) throw new Error('Invalid work preference.');
  if (fields.starter !== undefined || firstTask || fields.schedule !== null) throw new Error('Start a quiet or on-demand bot without a schedule or starter task.');
  return { workMode, approvalMode: workMode === 'automatic' ? 'auto' : 'ask', enabled: workMode !== 'manual',
    computer: { ownFolder: true, ownBrowser: true } };
}

// The schedule file is changed with the *Async writers: waiting for its
// lock (a run, the scheduler) never holds up the window (#915).
export async function createBotFromDesktop(fields, workspace) {
  checkFields(fields);
  const firstTask = fields.firstTask == null ? null : desktopTask(fields.firstTask);
  if (firstTask && (fields.firstTask.botId != null || fields.schedule !== null)) throw new Error('Invalid starter task.');
  const bot = await createBotAsync({ name: fields.name, mission: fields.mission, specialty: fields.specialty, contributions: fields.contributions, schedule: fields.schedule, workspace,
    firstTask, ...creationOptions(fields, firstTask) });
  if (bot.starter === MORNING_BRIEFING) {
    try { await addBriefingSkill(bot); }
    catch { /* Show the saved profile with a retry in Tasks, including after a restart. */ }
  }
  return { ...await botsViewAsync(), created: bot.id, ...(bot.reopened && { reopened: true }) };
}

// A task can arrive (or be replaced) while a profile is closing. Check
// before each destructive step, including inside the schedule write lock.
// Only the host ever knows which browser profile to clear.
function validRemoval(review) {
  if (review == null) return true;
  if (!record(review) || typeof review.clearBrowser !== 'boolean' || !Number.isSafeInteger(review.tasks)) return false;
  const ids = review.taskIds;
  return ids === undefined || (Array.isArray(ids) && ids.length === review.tasks && ids.every(validBotId));
}

async function removeBot(bot, review, closeBot, clearBotProfile) {
  if (!validRemoval(review)) throw new Error('Invalid bot removal.');
  const profile = review?.clearBrowser ? checkProfileKey(bot.computer?.key) : null;
  if (profile && !clearBotProfile) throw new Error('The bot’s browser is unavailable.');
  const check = botRemovalCheck(bot, review, profile, reviewedSharing(bot.id, review));
  check();
  await closeBot?.(bot.id);
  if (profile) {
    check();
    await clearBotProfile(profile);
  }
  try { await deleteBotAsync(bot.id, check); }
  catch (error) {
    if (!profile) throw error;
    throw new Error('The separate browser was cleared. ' + error.message, { cause: error });
  }
}

// The editor sends the revision it opened. Older callers send just the
// text or version number. The notebook store checks the revision under lock.
function notebookRevision(payload) {
  if (!record(payload)) return null;
  if (!Number.isSafeInteger(payload.revision) || payload.revision < 0) throw new Error('Invalid notebook revision.');
  return payload.revision;
}

export async function botActionFromDesktop(id, action, payload, { checkIdle, waitForDownloads, computerChanged, folderChanged, closeBot, clearBotProfile } = {}) {
  const mainNotes = id === MAIN_BOT_IDENTITY.id && ['notebook', 'restore-notebook', 'restore-notebook-version'].includes(action);
  const bot = mainNotes ? MAIN_BOT_IDENTITY : validBotId(id) && findBot(id);
  if (!bot) throw new Error('That bot no longer exists.');
  if (action === 'run') await queueBotRunAsync(id);
  else if (action === 'allow-follow-ups' || action === 'allow-actions') await allowBotWork(id, action === 'allow-actions');
  else if (action === 'briefing-skill') await addBriefingSkill(bot);
  else if (action === 'seen') await markResultsSeen(id, payload);
  else if (action === 'pause') await updateBotAsync(id, { enabled: false });
  else if (action === 'resume') await updateBotAsync(id, { enabled: true });
  else if (action === 'resume-on-demand') await updateBotAsync(id, { enabled: true, onDemandOnly: true });
  else if (action === 'remove') {
    await removeBot(bot, payload, closeBot, clearBotProfile);
  } else if (action === 'computer') {
    const updated = await changeBotComputer(id, payload, checkIdle, waitForDownloads);
    computerChanged?.(defaultFolder(updated));
  } else if (action === 'home-folder') {
    const updated = await useHomeFolder(id, payload, { checkIdle });
    folderChanged?.(defaultFolder(updated));
  } else if (action === 'keep-folder') {
    await keepSystemFolder(id, payload);
  } else if (action === 'timing') {
    if (payload !== null && !shortText(payload, 200)) throw new Error('Invalid schedule.');
    await updateBotAsync(id, { schedule: payload });
  } else if (action === 'profile') {
    checkFields({ ...payload, schedule: null });
    await updateBotAsync(id, { name: payload.name, mission: payload.mission, specialty: payload.specialty, contributions: payload.contributions });
  } else if (action === 'edit') {
    checkFields(payload);
    await updateBotAsync(id, { name: payload.name, mission: payload.mission, specialty: payload.specialty, contributions: payload.contributions, schedule: payload.schedule });
  } else if (action === 'notebook') {
    const text = record(payload) ? payload.text : payload;
    if (!shortText(text, MAX_NOTEBOOK_CHARS + 1_000)) throw new Error('Invalid notebook.');
    await writeNotebookAsync(id, text, { by: 'user' }, notebookRevision(payload));
  } else if (action === 'restore-notebook') {
    if (payload !== null && payload !== undefined && !Number.isSafeInteger(payload)) throw new Error('Invalid notebook version.');
    await restorePreviousNotebookAsync(id, { expect: payload ?? null });
  } else if (action === 'restore-notebook-version') {
    const version = record(payload) ? payload.version : payload;
    if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid notebook version.');
    await restoreNotebookVersionAsync(id, version, notebookRevision(payload));
  } else throw new Error('Unknown bot action.');
  return botsViewAsync();
}

// History is loaded for one comparison only, never sent with the roster.
export function instructionHistoryView(id) {
  const bot = validBotId(id) && findBot(id);
  if (!bot) throw new Error('That bot no longer exists.');
  return instructionHistory(bot);
}

export async function restoreInstructionsFromDesktop(id, version, revision, undo) {
  if (!validBotId(id) || !Number.isSafeInteger(version) || version < 1 ||
      typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) || typeof undo !== 'boolean') {
    throw new Error('Invalid instruction revision.');
  }
  if (!findBot(id)) throw new Error('That bot no longer exists.');
  return instructionHistory(await restoreInstructionsAsync(id, { version, revision, undo }));
}

// The notebook history of one bot, newest first (notebookHistory in
// src/bots.js): who wrote each version and when, its text, and the line diff
// from the version before it.
export function notebookHistoryView(id) {
  if (id !== null && (!validBotId(id) || !findBot(id))) throw new Error('That bot no longer exists.');
  return notebookHistory(id === null ? MAIN_BOT_IDENTITY.id : id).map(({ version, at, by, run, from, chars, diff, text }) =>
    ({ version, at, by, run: run ?? null, from: from ?? null, chars, diff, text }));
}
