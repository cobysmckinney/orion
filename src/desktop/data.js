// Data for the desktop pages (memory, schedule, skills, permissions, usage,
// diagnostics), kept apart from Electron so it can be tested directly. Every
// write validates its input here; the renderer is never trusted.
import { isRecord as record } from '../is-record.js';
import { readdirSync } from 'node:fs';
import { writeWholeFile } from '../core/store.js';
import { createWorkerQueue } from '../worker-queue.js';
import { listMemories, readMemory, memoryRevision, setMemoryRecall, saveMemoryAsync, deleteMemoryAsync, confirmMemory, memoryConflicts, keepConflictingMemories, MEMORY_TYPES } from '../memory.js';
import { memoryExpired, needsRecheck } from '../memory-validity.js';
import { fileSource, sourceStates } from '../memory-source.js';
import { isBotId } from '../bot-tasks.js';
import { isEventTask } from '../event-task.js';
import { eventView, resumeEventTask } from '../event-triggers.js';
import { BRIEF_SCOPE, MORNING_BRIEFING, briefFields, isBriefFollowUp, isDailyBrief, requiredBriefSources } from '../daily-brief.js';
import { startBriefing } from './briefing-starter.js';
import { botKnowledge, knowledgeDirectory, withBotKnowledge } from '../bot-knowledge.js';
import { recallFilter } from '../learning/recall.js';
export { relatedMemories } from '../memory.js';
import { readJobs, addJobAsync, setJobEnabledAsync, queueJobRunAsync, findJob, isBotJob, updateJobAsync, isWaitingForNetwork, scheduleFileNotice, jobApprovalMode, jobRunMode, taskTiming } from '../schedule.js';
import { botFromScheduledTaskAsync } from '../bots.js';
import { reportHistory, markResultsSeen, taskHistory } from './run-summaries.js';
import { reportView } from './run-summary-reader.js';
import { keepSystemFolder, savedSystemFolder, useHomeFolder } from '../saved-folder.js';
export { newResultCount } from './run-summaries.js';
import { schedulerStatus, removeScheduledJobAsync } from '../scheduler.js';
import { reviewedSharing, sharingFields } from './shared-results.js';
import { canWaitForSignIn, waitsForSignIn } from '../sign-in-wait.js';
import { waitingEntries } from '../waiting-store.js';
import { checkNotificationMode, notificationMode, recurringTask } from '../task-notifications.js';
import { readBundledSkills, readUserSkills, readUserSkillFiles, loadCustomTools, customToolsView, customToolDefinitions } from '../extensions.js';
import { optionalSkillsView, setOptionalSkill } from '../optional-skills/library.js';
import { skillDisplay } from '../skill-display.js';
import { readApprovalRules, addApprovalRuleAsync, removeApprovalRuleAsync, moveApprovalRuleAsync, parseRules, ruleNote } from '../approvals.js';
import { permissionScopes, revokePermission } from '../approval-scopes.js';
import { ALL_TOOL_DEFINITIONS } from '../tool-definitions.js';
import { usageReport, readUsageLedger, USAGE_PERIODS } from '../usage.js';
import { listDebugPacks } from '../debug.js';
import { eventLogSummary } from '../event-log.js';
import { readTunables } from '../config.js';
import { skillUseCounts } from '../learning/skill-store.js';
import { availableMemoryUndos, undoLearnedMemoryAsync } from '../learning/memory-undo.js';
import { listSessions } from '../sessions.js';
import { recordDiagnostic } from '../diagnostics.js';
import { machinePolicy, SCHEDULE_BLOCKED } from '../machine-policy.js';
import { featureJobKind } from '../features/index.js';
import { SCHEDULE_RUNS_DIR, DEBUG_DIR, LOG_DIR, ATTACHMENTS_DIR, SUBAGENTS_DIR, TOOLS_DIR, DOWNLOADS_DIR } from '../constants.js';
import { DATA_DIR_LABEL } from '../data-dir.js';
import { OUTPUT_DIR } from '../output-files.js';

// A string no longer than limit: the check of every text field a page sends.
export const shortText = (value, limit) => typeof value === 'string' && value.length <= limit;

export const FOLDERS = { debug: DEBUG_DIR, logs: LOG_DIR, attachments: ATTACHMENTS_DIR, runs: SCHEDULE_RUNS_DIR, subagents: SUBAGENTS_DIR, tools: TOOLS_DIR,
  // Documents web_fetch saved, and full outputs of long commands.
  downloads: DOWNLOADS_DIR, outputs: OUTPUT_DIR,
};

// Never choose the library from the active chat. The user can change
// chats, or another window can remove the bot, while an editor is open.
export function forBot(action) {
  return (botId, ...args) => {
    if (botId !== null && (!isBotId(botId) || !isBotJob(findJob(botId)))) throw new Error('That bot is unavailable.');
    return withBotKnowledge(botId, () => action(...args));
  };
}

export function desktopFolder(name, botId = null) {
  if (name === 'skills' || name === 'memory') return forBot(() => knowledgeDirectory(botKnowledge()[name]))(botId);
  if (botId !== null || !Object.hasOwn(FOLDERS, name)) throw new Error('Unknown folder.');
  return FOLDERS[name];
}

// The newest saved record of each conversation owned by this bot.
function memorySources(sessions) {
  const allowed = recallFilter();
  const sources = new Map();
  for (const entry of sessions) {
    const id = entry.conversationId || entry.id;
    if (!sources.has(id) && allowed(entry)) sources.set(id, entry);
  }
  return sources;
}

function learnedFromView(id, sessions) {
  if (!id) return null;
  const session = sessions.get(id);
  return { sessionId: session?.id ?? null, title: session ? String(session.title ?? '').slice(0, 120) : '' };
}

// Each memory with where it came from: who stated it (provenance), where it
// applies (project, application), whether a newer memory replaced it, and the
// conversation it was learned in. Skip scanning sessions when there is
// no learned memory to attribute.
export function memoriesView(sessions) {
  const records = listMemories();
  const undos = records.some(memory => memory.replaces || memory.restoreVersion)
    ? availableMemoryUndos(new Map(records.map(memory => [memory.name, memory]))) : null;
  const sources = records.some(memory => memory.learned_from) ? memorySources(sessions ?? listSessions()) : null;
  return records.map(memory => ({
    name: memory.name, description: memory.description, type: memory.type, updated: memory.updated, content: memory.content,
    provenance: memory.provenance, project: memory.project ?? null, application: memory.application ?? null,
    observedAt: memory.observed_at ?? null, status: memory.status, replaces: memory.replaces ?? null, replacedBy: memory.replaced_by ?? null,
    learnedFrom: learnedFromView(memory.learned_from, sources), revision: memoryRevision(memory),
    ...(memory.valid_through !== undefined && { validThrough: memory.valid_through, expired: memoryExpired(memory.valid_through) }),
    ...(memory.status === 'active' && (memory.replaces || memory.restoreVersion) && undos?.has(memory.name) &&
      { undoVersion: undos.get(memory.name) }),
    ...(memory.auto_recall === "off" && { excluded: true }),
    ...(memory.source_file ? { source: { file: memory.source_file, at: memory.source_at ?? null } } :
      memory.source_tool ? { source: { tool: memory.source_tool, at: memory.source_at } } : {}),
    ...(memory.confirmed_at && { confirmedAt: memory.confirmed_at }),
    ...(needsRecheck(memory) && { recheck: true }),
  })).sort((a, b) => b.updated.localeCompare(a.updated));
}

// Whether each source file still holds what the memory was read from. The
// page asks after it shows its list: a slow disk must not hold that up.
export async function memorySourceStates() {
  return Object.fromEntries(await sourceStates(listMemories()));
}

// The pairs under Possible conflicts, by name and revision. The page asks
// after it shows its list, like for the source files.
export async function memoryConflictsView() {
  const { pairs, more } = await memoryConflicts();
  return { more, pairs: pairs.map(pair => pair.map(memory => ({ name: memory.name, revision: memoryRevision(memory) }))) };
}

// The path comes from the memory's own record, never from the renderer, and
// is only shown in its folder.
export async function memorySourceFile(name) {
  const path = shortText(name, 64) && readMemory(name)?.source_file;
  const found = path && await fileSource(path);
  if (!found) throw new Error('Gizmo can’t show that file. It is no longer there, or it is not on this computer’s own disks.');
  return found.file;
}

const revisionText = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export async function confirmMemoryFromDesktop(name, revision) {
  if (!shortText(name, 64) || !revisionText(revision)) throw new Error('Invalid memory.');
  await confirmMemory(name, revision);
  return memoriesView();
}

export async function keepMemoriesFromDesktop(name, revision, otherName, otherRevision) {
  if (![name, otherName].every(value => shortText(value, 64)) || name === otherName ||
      ![revision, otherRevision].every(revisionText)) throw new Error('Invalid memories.');
  await keepConflictingMemories({ name, revision }, { name: otherName, revision: otherRevision });
  return memoriesView();
}

// Undo on a "Gizmo saved a memory" notice: version is the notice's.
export async function undoLearnedMemoryFromDesktop(name, version) {
  if (!shortText(name, 64) || !Number.isSafeInteger(version)) throw new Error('Invalid memory.');
  const result = await undoLearnedMemoryAsync(name, version);
  recordDiagnostic('learning_undo', { action: result.action });
  return result;
}

// fields.create: the page's Add form, whose name is made from what was typed.
// A name that is taken is refused here, since the page's list can be stale;
// without it the save is an edit of that memory.
// The writes below wait for another process's lock on their file without
// holding up the window (the store layer's updateAsync, #915).
export async function saveMemoryFromDesktop(fields, sessions) {
  if (!record(fields) || !['name', 'description', 'type', 'content'].every(key => shortText(fields[key], 10_000)) ||
      !['undefined', 'boolean'].includes(typeof fields.create) ||
      (fields.revision !== undefined && (typeof fields.revision !== 'string' || !/^[0-9a-f]{64}$/.test(fields.revision)))) {
    throw new Error('Invalid memory.');
  }
  if (!MEMORY_TYPES.includes(fields.type)) throw new Error('Choose a memory type.');
  const name = fields.name.trim();
  if (fields.create && listMemories().some(memory => memory.name === name)) {
    throw new Error(`A memory named ${name} already exists. Edit it, or choose another short name.`);
  }
  // What the user types or corrects on the Memory page is their own statement:
  // it may edit a memory they stated, and a later inference cannot overwrite it.
  const clearValidThrough = fields.validThrough === '';
  await saveMemoryAsync({ name, description: fields.description, type: fields.type, content: fields.content, provenance: 'user-explicit',
    ...(fields.create && { project: fields.project, application: fields.application }),
    valid_through: clearValidThrough ? undefined : fields.validThrough }, { expectedRevision: fields.create ? null : fields.revision, clearValidThrough });
  return memoriesView(sessions);
}

export async function recallFromDesktop(name, revision, enabled) {
  await setMemoryRecall(name, revision, enabled);
  return memoriesView();
}

export async function deleteMemoryFromDesktop(name, sessions, revision) {
  if (!shortText(name, 64)) throw new Error('Invalid memory name.');
  await deleteMemoryAsync(name, revision);
  return memoriesView(sessions);
}

// --- Scheduled tasks ---------------------------------------------------------

// Keep legacy task restrictions in snapshots for older clients. The current
// editor leaves this field alone, including when a task is rescheduled.
export function jobModeView(job) {
  if (job.kind && !isBotJob(job) && !(isEventTask(job) && job.event.action === 'run')) return {};
  const own = jobApprovalMode(job);
  return { approvalMode: jobRunMode(job), approvalModeOwn: Boolean(own),
    ...(job.starter === MORNING_BRIEFING && { starter: MORNING_BRIEFING }),
    ...(isBriefFollowUp(job) && { scope: job.scope }),
    ...(isDailyBrief(job) && { scope: BRIEF_SCOPE, briefSource: job.briefSource ?? 'microsoft', requiredSources: requiredBriefSources(job) }) };
}

// The schedule remains editable. While a machine policy pauses all runs,
// neither a queued slot nor a stale network wait is a promise to run.
export function jobTimingView(job, policy = machinePolicy()) {
  const paused = Boolean(policy.disableScheduledRuns);
  return { ...taskTiming(job, Date.now(), paused),
    waitingForNetwork: !paused && isWaitingForNetwork(job), ...(paused ? { runsDisabled: true } : {}) };
}

function jobView(job, history, jobs, waits, sharing) {
  const { names, recent, lastSession } = history;
  const systemFolder = savedSystemFolder(job);
  return {
    id: job.id, name: job.name, schedule: job.schedule, prompt: job.prompt, workspace: job.workspace, ...(systemFolder && { systemFolder }),
    ...(recurringTask(job) && { notificationMode: notificationMode(job),
      historyRevision: typeof job.continuity?.revision === 'string' ? job.continuity.revision.slice(0, 64) : null }),
    ...(canWaitForSignIn(job) && { waitForSignIn: waitsForSignIn(job) }),
    ...(waits.has(job.id) && { waitingForSignIn: waits.get(job.id).site }),
    ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
    ...jobTimingView(job),
    ...(job.recovered_paused === true && !job.enabled && { recoveredPaused: true }),
    lastStatus: job.last_status, lastError: typeof job.last_error === 'string' ? job.last_error : null, lastSession, runs: job.runs ?? 0,
    lastReport: (recent.get(names[0])?.report ?? '').slice(0, 1_500), recentRuns: [...recent.values()],
    ...taskHistory(history), createdAt: job.created_at ?? null,
    ...jobModeView(job), ...sharing(job.id), ...(job.kind ? directJobView(job, jobs) : {}),
  };
}

// A direct (model-free) job: its kind and what that kind's feature shows of
// it (jobKinds[kind].view, src/features/index.js).
function directJobView(job, jobs) {
  if (isEventTask(job)) return { kind: job.kind, event: eventView(job, jobs) };
  let extra = {};
  try { extra = featureJobKind(job.kind)?.view?.(job) ?? {}; } catch { /* the job still lists */ }
  return { ...(extra && typeof extra === 'object' ? extra : {}), kind: job.kind };
}

// A corrupt or locked schedule file yields an empty job list plus an `error`
// message for the renderer, rather than a rejected request.
function readJobViews(prepared) {
  try {
    const jobs = readJobs();
    const tasks = jobs.filter(job => !isBotJob(job));
    const history = reportHistory(tasks, prepared);
    const waits = waitingEntries(), sharing = sharingFields();
    return { jobs: tasks.map(job => jobView(job, history.get(job.id), jobs, waits, sharing)) };
  }
  catch (error) { return { jobs: [], error: error.message }; }
}

// A damaged schedule.json that was set aside (#778): { kept, at, folder },
// the copy's file name, when it was set aside and the data folder's name,
// or null. The Schedule and Bots pages show a quiet banner for it.
function scheduleFileView() {
  try {
    const notice = scheduleFileNotice();
    const withFolder = detail => ({ ...detail, folder: DATA_DIR_LABEL });
    if (notice?.interrupted) return notice.damage ? { ...notice, damage: withFolder(notice.damage) } : notice;
    return notice ? withFolder(notice) : null;
  } catch { return null; }
}

// Whether the scheduler runs, and where. The Bots view needs only this part.
export function schedulerView(policy = machinePolicy()) {
  if (policy.disableScheduledRuns) {
    return { running: false, here: false, enabled: false, blocked: true, runsDisabled: true,
      reason: SCHEDULE_BLOCKED, fileNotice: scheduleFileView() };
  }
  const status = schedulerStatus();
  // role: who runs the tasks (schedulerStatus); the task editor's preview
  // says whether that process has a browser (SchedulePreview).
  return { running: status.running, here: Boolean(status.self), enabled: readTunables().tunables.schedulerEnabled,
    blocked: Boolean(status.blocked), reason: status.blocked ? status.reason ?? null : null, fileNotice: scheduleFileView(),
    ...(status.role ? { role: status.role } : {}) };
}

export function scheduleView(prepared) {
  // The jobs first: reading them sets a damaged file aside, which the scheduler view then reports.
  const jobs = readJobViews(prepared);
  return { scheduler: schedulerView(), ...jobs };
}

export const scheduleViewAsync = () => reportView(scheduleView);

function desktopLastDay(fields, job = null) {
  if (fields.lastDay === undefined && !job?.last_day) return {};
  if (!(fields.lastDay === null && job?.last_day) && !shortText(fields.lastDay, 10)) throw new Error('Choose a valid Last day.');
  if (!shortText(fields.timingReview, 1024)) throw new Error('Review a fresh schedule preview before saving.');
  return { lastDay: fields.lastDay, timingReview: fields.timingReview };
}

export function desktopTask(fields) {
  if (!record(fields) || !shortText(fields.name, 200) || !shortText(fields.schedule, 200) || !shortText(fields.prompt, 8_000)) {
    throw new Error('Invalid scheduled task.');
  }
  const { name, schedule, prompt } = fields;
  const task = { name, schedule, prompt, ...desktopLastDay(fields) };
  if (fields.enabled !== undefined && typeof fields.enabled !== 'boolean') throw new Error('Invalid task state.');
  if (fields.enabled === false) task.enabled = false;
  if (fields.notificationMode !== undefined) task.notificationMode = checkNotificationMode(fields.notificationMode);
  if (fields.waitForSignIn !== undefined) task.waitForSignIn = fields.waitForSignIn;
  if (fields.scope === BRIEF_SCOPE) return { ...task, ...briefFields(fields.briefSource, fields.requiredSources) };
  const hasSources = fields.briefSource !== undefined || fields.requiredSources !== undefined;
  if (isBriefFollowUp(fields) && !hasSources) return { ...task, scope: fields.scope, approvalMode: 'ask' };
  if (fields.scope !== undefined || hasSources) throw new Error('Invalid scheduled task scope.');
  return { ...task, approvalMode: 'auto' };
}

export async function createJobFromDesktop(fields, workspace) {
  const task = desktopTask(fields);
  if (fields.botId != null && !isBotId(fields.botId)) throw new Error('Invalid bot for this task.');
  await addJobAsync({ ...task, botId: fields.botId, workspace });
  return scheduleViewAsync();
}

// action: pause | resume | remove | run | seen (the user looked at its runs) |
// edit (payload: { name, schedule, prompt }, checked as on
// creation; a direct job, which runs without a model, takes name and
// schedule only) | make-bot (the
// task becomes a bot with the same id; the view's `bot` is its id) |
// home-folder | keep-folder (payload: the system folder the user was shown).
// remove takes { resultIds }: the shared results its button named.
export async function jobActionFromDesktop(id, action, payload = null, reviewMissed) {
  const job = shortText(id, 40) && findJob(id);
  if (!job || isBotJob(job)) throw new Error('That scheduled task no longer exists.');
  if (action === 'edit') {
    const direct = Boolean(job.kind);
    if (!record(payload) || !shortText(payload.name, 200) || !shortText(payload.schedule, 200) ||
        (!direct && !shortText(payload.prompt, 8_000))) {
      throw new Error('Invalid scheduled task.');
    }
    await updateJobAsync(id, direct ? { name: payload.name, schedule: payload.schedule }
      : { name: payload.name, schedule: payload.schedule, prompt: payload.prompt,
          ...desktopLastDay(payload, job),
          notificationMode: payload.notificationMode,
          waitForSignIn: payload.waitForSignIn,
          ...(isDailyBrief(job) && { briefSource: payload.briefSource, requiredSources: payload.requiredSources }) });
    return scheduleViewAsync();
  }
  if (action === 'home-folder') { await useHomeFolder(id, payload); return scheduleViewAsync(); }
  if (action === 'keep-folder') { await keepSystemFolder(id, payload); return scheduleViewAsync(); }
  if (action === 'make-bot') { await botFromScheduledTaskAsync(id); return { ...await scheduleViewAsync(), bot: id }; }
  if (action === 'seen') { await markResultsSeen(id, payload); return scheduleViewAsync(); }
  if (action === 'pause') await setJobEnabledAsync(id, false);
  else if (action === 'resume' && isEventTask(job)) await resumeEventTask(job, { reviewMissed });
  else if (action === 'start-briefing') await startBriefing(id, payload);
  else if (action === 'resume') await setJobEnabledAsync(id, true);
  // A run in progress is stopped with the task.
  else if (action === 'remove') {
    const checkSharing = reviewedSharing(id, payload);
    await removeScheduledJobAsync(id, (_, current) => {
      // A task may have been promoted to a bot while waiting for the lock.
      if (isBotJob(current)) throw new Error('That scheduled task is now a bot. Right-click the bot in the sidebar to review its settings.');
      checkSharing();
    });
  }
  // A paused task runs once and stays paused.
  else if (action === 'run') await queueJobRunAsync(id);
  else throw new Error('Unknown scheduled task action.');
  return scheduleViewAsync();
}

export const optionalSkills = () => optionalSkillsView(readUserSkillFiles().owned);
export const changeOptionalSkill = (name, enabled) => setOptionalSkill(name, enabled, readUserSkillFiles().owned);

// title and summary are for people (#753, src/skill-display.js); the model
// reads the name, description and content.
export function skillsView() {
  const counts = skillUseCounts();
  const personal = readUserSkillFiles();
  return [...readBundledSkills(personal.owned), ...personal.skills].map(skill => ({
    name: skill.name, description: skill.description || '', ...skillDisplay(skill),
    ...(skill.optional && { optional: true }),
    builtIn: Boolean(skill.builtIn), example: skill.example || '', content: skill.content,
    // Learned (or learning-updated) skills: origin, version and usage counts,
    // and for a /learn skill the document or page it was learned from.
    learned: skill.learned ? { origin: skill.learned.origin, version: skill.learned.version, uses: skill.learned.uses,
      successes: skill.learned.successes, failures: skill.learned.failures, lastUsed: skill.learned.last_used, updated: skill.learned.updated,
      source: skill.learned.source ?? '' } : null,
    stats: !skill.learned && Object.hasOwn(counts, skill.name) ? counts[skill.name] : null,
  }));
}

// The tool names a rule can name today: the built-in and feature tools, and
// a personal tool for each file in ~/.edith/tools (named after its file; the
// module is not loaded here, so a tool that names itself otherwise is missed
// and only draws a warning).
export function knownToolNames() {
  let personal = [];
  try {
    personal = readdirSync(TOOLS_DIR, { withFileTypes: true }).filter(entry => entry.isFile() && /\.m?js$/i.test(entry.name))
      .map(entry => entry.name.replace(/\.m?js$/i, ''));
  } catch {}
  // ask_bot is added to the toolset only while a board is open.
  return [...new Set([...ALL_TOOL_DEFINITIONS.map(definition => definition.function.name), 'ask_bot', ...personal])].sort();
}

export function permissionsView() {
  return { ...readApprovalRules(), tools: knownToolNames(), scopes: permissionScopes() };
}

export async function removeScopedPermission(scope, bot, id) {
  await revokePermission(scope, bot ?? 'main', id);
  return permissionsView();
}

const RULE_FIELDS = ['tool', 'decision', 'command', 'path', 'operation'];
export function addPermissionFromDesktop(rule) {
  if (!record(rule) || Object.keys(rule).some(key => !RULE_FIELDS.includes(key)) || Object.values(rule).some(value => !shortText(value, 1_000))) {
    throw new Error('Invalid approval rule.');
  }
  const clean = Object.fromEntries(Object.entries(rule).filter(([, value]) => value.trim() !== '').map(([key, value]) => [key, value.trim()]));
  const { warnings } = parseRules({ rules: [clean] });
  if (warnings.length) throw new Error(warnings[0].replace(/^approvals\.json rule 1 ignored: /, ''));
  // The request is checked at once; the save waits for another process's
  // lock without holding up the window, and resolves the new view.
  return addApprovalRuleAsync({ ...clean, note: ruleNote('Added in Settings') }).then(() => permissionsView());
}

// index and the rule's id as listed; a list that is out of date is refused
// by removeApprovalRule. Resolves the new view.
export function removePermissionFromDesktop(index, id) {
  if (!Number.isSafeInteger(index) || typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) throw new Error('Invalid rule removal.');
  return removeApprovalRuleAsync(index, id).then(() => permissionsView());
}

// index, direction (up or down) and the rule's id as listed; a list that is
// out of date is refused by moveApprovalRule. Resolves the new view.
export function movePermissionFromDesktop(index, direction, id) {
  if (!Number.isSafeInteger(index) || !['up', 'down'].includes(direction) || typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) {
    throw new Error('Invalid rule move.');
  }
  return moveApprovalRuleAsync(index, direction, id).then(() => permissionsView());
}

function pricesConfigured() {
  const prices = readTunables().tunables.prices;
  return Number.isFinite(prices.input) && Number.isFinite(prices.output);
}

// One conversation's usage beside the totals for every period.
export function usageView(session) {
  const ledger = readUsageLedger();
  return {
    session, priced: pricesConfigured(),
    periods: Object.keys(USAGE_PERIODS).map(id => ({ id, label: USAGE_PERIODS[id].label, total: usageReport(id, { ledger }).totals })),
  };
}

// The Usage page: one period's totals, series and models.
export function usageReportView(period) {
  if (typeof period !== 'string' || !Object.hasOwn(USAGE_PERIODS, period)) throw new Error('Choose 24h, 7d, 30d or 90d.');
  return { ...usageReport(period), priced: pricesConfigured() };
}

// Settings, Custom tools: each file in ~/.edith/tools with its tool's name and
// effect, or why it did not load. Plain fields only; the modules stay here.
export async function customToolsSettingsView() {
  return { tools: customToolsView(await loadCustomTools()), folder: TOOLS_DIR };
}

// The loaded custom tools' definitions, for what Settings, Subagents says
// about a personal subagent that lists one (src/desktop/subagents-data.js).
export async function loadedCustomToolDefinitions() {
  return customToolDefinitions(await loadCustomTools());
}

export function diagnosticsView() {
  return { packs: listDebugPacks().slice(0, 12), logs: eventLogSummary(), folders: { debug: DEBUG_DIR, logs: LOG_DIR }, dataFolder: DATA_DIR_LABEL };
}

// Policy is needed on every page, even if the library is slow or unavailable.
export function overviewView(policy = machinePolicy()) {
  return policy.managed ? { policy } : {};
}

// Only Gizmo's Welcome brief shows these. Keep the parsers' caches warm
// between refreshes. A read can repair a damaged store, so let it finish.
const countLibrary = createWorkerQueue(new URL('./library-counts-worker.js', import.meta.url),
  { label: 'Library counts', timeoutMs: 30_000, cooperative: true, scoped: false });
export const libraryCounts = () => countLibrary();
