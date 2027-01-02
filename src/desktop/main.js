import { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard, crashReporter, powerMonitor, powerSaveBlocker, net, utilityProcess, Notification, screen, session, Tray, nativeImage, nativeTheme } from 'electron';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { createAgent } from '../agent.js';
import { collectDebugPack, listDebugPacks, saveDebugPack, savedDebugPackText, setDebugStateProvider } from '../debug.js';
import { installCrashReporting, reportIncident, onIncidentSaved } from '../incidents.js';
import { keepRunningOnUncaughtErrors } from './uncaught-errors.js';
import { startScheduler, sendRunNotification, spawnJobProcess } from '../scheduler.js';
import { providerReachable } from '../provider-reachable.js';
import { signInNotice } from '../sign-in-check.js';
import * as data from './data.js';
import { machinePolicy } from '../machine-policy.js';
import { labsView, setLab } from '../labs/store.js';
import * as learning from './learning-data.js';
import { groupDuties, forgetGroupDuties, workflowSettings, manageProcedure } from './group-duties.js';
import { legacyRoles, forgetLegacyRoles } from '../learning/teamwork.js';
import { createDesktopTransfers } from './data-move.js';
import { createPstackImporter, pstackCatalog } from './pstack.js';
import { createTrackerLibrary } from './trackers.js';
import * as bots from './bots-data.js';
import { hasTaskThread, ownerOf } from '../bot-tasks.js';
import { createRunNotices } from './run-notice.js';
import { runNotificationEvent } from './run-summaries.js';
import * as subagents from './subagents-data.js';
import { createSignInStart } from './autostart.js';
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from '../attachment-limits.js';
import { stagedView } from './chats/draft-files.js';
import { listSessions, groupSessionsByConversation } from '../sessions.js';
import { createSpecialtyQueue } from './bot-specialties.js';
import { installAutomationHandlers } from './automation-handlers.js';
import { waitingEvent } from './waiting-runs.js';
import { reviewMissedItems } from './missed-items.js';
import { installReplyHandlers } from './replies.js';
import { installHistoryHandlers } from './history.js';
import { createPreferences } from './preferences.js';
import { createLaunchTimings } from './launch-timings.js';
import { saveConfigAsync, readSavedConfig, readTunables } from '../config.js';
import { BROWSER_PROFILE_DIR, CONFIG_DIR, OPEN_CHATS_PATH, PACKAGE_ROOT } from '../constants.js';
import { recordDiagnostic, RUN_ID } from '../diagnostics.js';
import { flushEventLog } from '../event-log.js';
import { flushLedger } from '../usage.js';
import { installRoot, isInstalledCopy, registerThisRelease, releaseCommitOf, runningCommits } from '../update/versions.js';
import { adoptOwnProfile } from './profile.js';
import { PREVIOUS_INSTALL } from '../legacy-names.js';
import { attachLaunch, closeLaunch, markLaunchHealthy, noteLaunchAlive, takeUncleanExit, HEALTHY_AFTER_MS } from '../update/boot-guard.js';
import { pruneCrashDumps, startCrashDumps } from '../crash-dumps.js';
import { reportUncleanExit } from './unclean-exit.js';
import { createBackgroundRegistry } from './background.js';
import { machineRuntimeDirectory, prepareElectronRuntime, pruneElectronRuntimes, relaunchCommand } from './launch.js';
import { loadModelSdk } from '../api.js';
import { desktopSettingsSnapshot, desktopSettingsChanges, changesNeedIdleChats, orderedSettingsWriter } from './settings.js';
import { withSearchKeyOwner } from '../search-key.js';
import { validateTaskCorrection, combineFollowUps, validateSideQuestion } from './task-update.js';
import { useClipboard } from '../clipboard.js';
import { useTrash } from '../trash.js';
import { pruneRetiredCuaFolders } from '../image-store.js';
import { readProviders } from '../providers.js';
import { routingView } from '../load-balancer.js';
import { createChatManager, createChatListStore } from './chats.js';
import { createDesktopUI } from './ui.js';
import { windowInFront } from './chats/model-done.js';
import { SESSION_ID_PATTERN } from './ids.js';
import { activityFields } from './activity-event.js';
import { createUpdateController, updateDownloads } from './updates.js';
import { saveRestartRestore, takeRestartRestore, restartWaitsMessage } from './restart-restore-store.js';
import { createTourStore } from './tour.js';
import { releaseNotesOf } from '../update/release.js';
import { createConnectionsController } from './connections.js';
import { createAppConnections, readGoogleClient } from './app-connections.js';
import { appService } from '../apps/index.js';
import { googleSignIn, GOOGLE_SCOPES } from '../apps/google.js';
import { createGitHubAccounts } from '../github/accounts.js';
import { createProvidersController, settingsGuards } from './providers-controller.js';
import { startFeatureBackground } from '../features/index.js';
import { trustSystemCertificates } from '../system-ca.js';
import { createBrowserManager } from './browser-view.js';
import { hardenRendererProcesses } from './page-hardening.js';
import { setBrowserHost, browserHost } from '../browser/host.js';
import { browserFolderAccess } from '../browser/folder-access.js';
import { setGizmoHost } from '../self/host.js';
import { createSettingChanges } from './setting-changes.js';
import { createConversationOrganizer } from './conversation-organizer.js';
import { createArtifactManager } from './artifact-view.js';
import { createArtifactReview, createArtifactStager } from './artifact-actions.js';
import { createComparisonActions } from './comparison-actions.js';
import { requireArtifactFile, requireOutputFile, saveArtifactCopy } from './artifact-files.js';
import { setArtifactHost } from '../artifacts/host.js';
import { ARTIFACT_KINDS, artifactKindOf, opensInOwnApp } from '../artifacts/kinds.js';
import { ARTIFACT_ID } from '../artifacts/store.js';
import { CHANNEL_PREFIX, EVENT_CHANNEL, checkArguments } from './ipc/contract.js';
import { methodForChannel } from './ipc/index.js';
import { browserRunServer } from '../browser/run-channel.js';
import { createDictationController, microphonePermissions, workerEnvironment } from './dictation.js';
import { WORKER_PATH as DICTATION_WORKER } from '../dictation/transcriber.js';
import { isExistingDirectory } from '../workspace.js';
import { leaveSystemFolder } from '../start-folder.js';
import { confirmSystemFolder } from './folder-question.js';
import { helpTopics, helpTopic, MAX_HELP_QUERY_CHARS } from '../help-topics.js';
import { createZoomStore, nextZoomLevel, scaleBounds, textSizeLevel, textSizeView, validPanelBounds } from './zoom.js';
import { applyTheme, windowBackground } from './theme.js';
import { contextMenuTemplate } from './context-menu.js';
import { createAttentionNotifier } from './attention.js';
import { startBotOutreach } from './outreach.js';
import { automaticOptions, setAutomaticFolder } from './automatic-settings.js';
import { closePromptOptions, closePromptAnswer, onCloseSetting } from './close-prompt.js';
import { createWindowStateStore } from './window-state.js';
import { APP_USER_MODEL_ID, ICON_ICO, ICON_PNG, STABLE_PNG_NAME, stableIconPath, refreshShortcuts, refreshMenuEntry, refreshLauncherCommands, refreshTerminalCommand, relaunchCommandLine, terminalCommandPaths, terminalCommandText, addGizmoCommand } from './app-identity.js';
import { readEnv } from '../env-names.js';
import { isElectronExecutable } from '../launcher-executable.js';
import { notifyExecute } from '../notify.js';
import { createQuitTeardown, createSessionEnd, trackQuitRequests } from './quit-teardown.js';
import { HOST_CHECK_MS, closeOutcome, createHostCheck, createTrayIcon, firstCloseToTray, hasScheduledWork, hasTray, quitPromptOptions,
  createResidentClaim, startsHidden, startsResident, trayExplanation, trayMenuTemplate, trayPlace } from './tray-host.js';
import { holdDaemon } from '../scheduler-daemon.js';
import { readJobs, SCHEDULING_PAUSED } from '../schedule.js';
import { checkRendererError, crashLoop, crashPageAction, createReportGate, rendererIncidentError } from './renderer-errors.js';
import { startWatchdog } from '../watchdog.js';
import { livePowerShellHosts } from '../ps-session.js';

// The start folder is the default workspace. Windows starts the sign-in entry
// in System32 (#1600): leave it first, before anything reads the workspace.
leaveSystemFolder();

// Company root certificates from the Windows store, for HTTPS on work networks
// (model APIs and updates), as a browser would trust them.
trustSystemCertificates();
import { installPowerAwareness } from '../desktop-power.js';
import { disposeScriptCheck } from '../script-check.js';

const page = new URL('./dist/index.html', import.meta.url).href;
// What the window shows after three crashes in a minute (./renderer-errors.js).
const crashPage = new URL('./crashed.html', import.meta.url).href;
// The app icon (scripts/make-icon.js draws it): Windows takes the .ico, with
// a size for each scaling; Linux and the macOS dock take the PNG. Without it
// the window and taskbar show the Electron runtime's own icon.
const appIcon = process.platform === 'win32' ? ICON_ICO : ICON_PNG;
// inBackground: the window closed while chats or a scheduled task were
// working. They finish here, then Gizmo exits. stopEverything: a quit that
// must not leave work running (Ctrl+C, the launcher, Force quit).
let window, chats, scheduler, outreach, updates, transfers, browser, artifacts, dictation, power;
let closing = false, inBackground = false, stopEverything = false, relaunchRequested = false;
// The tray host (./tray-host.js), on Windows and macOS: inTray while the
// window is hidden and Gizmo goes on in the tray. STARTED_HIDDEN: the
// sign-in entry (or a hidden restart into an update) started it so.
// RESIDENT_BY_CHOICE: the sign-in entry originally started this host.
// relaunchHidden: the restart into an update starts the new release hidden.
// trayIcon and hostCheck are set once Electron is ready. resident: the
// background scheduler's place, held while in the tray (its claim takes a
// lease first, #779).
const TRAY = hasTray();
const STARTED_HIDDEN = TRAY && startsHidden();
const RESIDENT_BY_CHOICE = TRAY && startsResident();
let openedDuringStartup = false;
let inTray = false, relaunchHidden = false, restoreMaximized = false, trayIcon = null, hostCheck = null;
// What the next window brings back after Restart (#998): set by the window's
// Restart or Try again just before the restart (restoreForNextWindow), and
// taken once from the file by this process's first ready() (restoreTaken).
let restoreForNextWindow = null, restoreTaken = false, savingRestartDraft = false;
const resident = createResidentClaim(() => holdDaemon());
// A quit asked for from outside the window: its close quits, never hides.
const quitRequests = trackQuitRequests(app);
// The release this process runs, as the boot guard's launch record names it.
const LAUNCHED_RELEASE = { install: installRoot(PACKAGE_ROOT), commit: releaseCommitOf(PACKAGE_ROOT) };
// "Gizmo closed unexpectedly" (#774): the window's notice, when the run
// before this one ended without a clean quit (./unclean-exit.js).
let uncleanNotice = null;
// How often this process tells its launch record it is alive, so the next
// launch can say when an unclean exit happened.
const ALIVE_EVERY_MS = 60_000;
const noteAlive = () => { try { noteLaunchAlive('desktop', { ...LAUNCHED_RELEASE, run: RUN_ID }); } catch { /* the record is best effort */ } };
// A clean quit: the next launch does not report this run.
const closeLaunchRecord = () => { try { closeLaunch('desktop', LAUNCHED_RELEASE); } catch { /* the record is best effort */ } };
// Teardown on quit, held back while the open window may still cancel it (#499).
// Website sign-ins set to go at quit are cleared before the process ends,
// however the quit was asked for (#1607). Not while the system signs out or
// shuts down: holding that back would cancel it, and the next start clears.
const sessionEnd = createSessionEnd();
const onQuit = createQuitTeardown({ app, decided: () => !window || window.isDestroyed() || closing || stopEverything,
  lastly: () => (sessionEnd.ending() ? null : browser?.quit()),
  onError: error => recordDiagnostic('desktop_teardown_failed', { error }) });
const specialties = createSpecialtyQueue({ changed: () => sendEvent({ type: 'schedule-changed' }) });
onQuit(specialties.close);
// A channel's handler. Its declaration (src/desktop/ipc/) checks every call
// with the same checks the preload ran before the handler sees it.
function handle(name, handler) {
  const method = methodForChannel(name);
  ipcMain.handle(`${CHANNEL_PREFIX}${name}`, (event, ...args) => {
    // The page can still be on screen while we save a draft or quit chats.
    // Resolving with undefined would tell it that a rejected send succeeded.
    if (closing || stopEverything || relaunchRequested || transfers?.pending || !window || window.isDestroyed()) throw new Error('Gizmo is closing.');
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== page) {
      throw new Error('Untrusted desktop request.');
    }
    return handler(...checkArguments(method, args));
  });
}

// Sends to the renderer only while the window and its contents are alive.
function sendEvent(event) {
  if (!window || window.isDestroyed()) return;
  const contents = window.webContents;
  // A crash can itself emit activity while the dead frame is being replaced.
  if (!contents.isDestroyed() && !contents.isCrashed()) contents.send(EVENT_CHANNEL, event);
}
// Events that belong to no chat (scheduler, incidents, debug packs).
const globalActivity = (text, level) => sendEvent({ type: 'activity', ...activityFields(text, level) });

// The installed copy's automatic sign-in entry (src/desktop/autostart.js)
// runs the install folder's launcher, so it survives updates. Its status is
// read from the system at most every STATUS_TTL_MS (the Schedule and Bots
// views show it) and again after every change.
const signInStart = createSignInStart({ root: isInstalledCopy(LAUNCHED_RELEASE.install) ? LAUNCHED_RELEASE.install : null });
const STATUS_TTL_MS = 30_000;
let signInStatus = null;
function backgroundStatus() {
  if (!signInStatus || Date.now() - signInStatus.at > STATUS_TTL_MS) {
    signInStatus = { at: Date.now(), value: signInStart.status().catch(() => ({ supported: false, enabled: false, running: false, reason: 'Could not be read.' })) };
  }
  return signInStatus.value;
}
// Both task and bot rows use the same scheduling snapshot. Read the switch
// once per view. A paused individual schedule can still run on request.
async function withBackground(view) {
  if (view.scheduler?.enabled === false && !view.scheduler.runsDisabled) {
    for (const item of view.jobs ?? view.bots ?? []) item.runNowDisabled = SCHEDULING_PAUSED;
  }
  return { ...view, ...(view.bots && { downloadsFolder: app.getPath('downloads') }), background: await backgroundStatus() };
}

// A run's notification, raised here while this window runs the scheduler, so
// that a click brings Gizmo forward on that bot's chat or that task's run
// (the 'open-run' event). Where the system cannot show it, the run's own
// kind of notification is shown instead, without the click: also on Windows
// while no Start Menu shortcut carries Gizmo's ID (nativeNotifications).
const runNotices = createRunNotices({ Notification, fallback: sendRunNotification, onClick: event => { if (bringWindowForward()) sendEvent(event); } });
async function notifyRun({ title, message, job, result }) {
  if (!nativeNotifications || !Notification.isSupported()) return sendRunNotification({ title, message });
  return runNotices.show({ title, message }, result?.waiting ? waitingEvent(job, result.waiting) : runNotificationEvent(job, result));
}

// Gizmo's own name and Electron profile (./profile.js, #763), before the
// single-instance lock, which follows the profile. A desktop of another
// release still running from this install (a 6.x finishing chats) keeps the
// old profile for this start, so the lock still finds it.
adoptOwnProfile(app, {
  otherReleaseRunning: () => [...runningCommits(LAUNCHED_RELEASE.install)].some(commit => commit !== LAUNCHED_RELEASE.commit),
  record: (outcome, error) => recordDiagnostic('desktop_profile', { outcome, ...(error ? { error } : {}) }),
});
// A second Gizmo desktop would run its own agent and scheduler against the
// same data folder; it quits and the existing window comes forward.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
// The release this process runs stays installed until it exits, also after
// its launcher has exited and while chats finish in the background (#381).
// Its launch record (src/update/boot-guard.js) now names this process, and
// says whether the run before it ended cleanly.
else {
  registerThisRelease(PACKAGE_ROOT);
  attachLaunch('desktop', LAUNCHED_RELEASE);
  noteAlive();
  setInterval(noteAlive, ALIVE_EVERY_MS).unref();
  // Native crashes of any of the app's processes leave a dump in
  // <data>/crashes, never uploaded (../crash-dumps.js). Before the app is
  // ready, so every process it starts is covered.
  startCrashDumps({ app, crashReporter, record: error => recordDiagnostic('crash_reporter_failed', { phase: 'desktop', error }) });
}
// Starting Gizmo again brings this window forward, also out of the tray.
// Another sign-in start (--hidden) leaves it as it is.
app.on('second-instance', (_event, argv) => {
  if (startsHidden(argv)) return;
  if (!bringWindowForward()) openedDuringStartup = true;
});

// Shows the window, out of the tray when it was there. False without one.
function bringWindowForward() {
  if (!window || window.isDestroyed()) return false;
  if (inTray) leaveTray();
  if (window.isMinimized()) window.restore();
  if (restoreMaximized) { restoreMaximized = false; window.maximize(); }
  window.show();
  window.focus();
  return true;
}

// The window is shown again: the tray icon goes, and the background
// scheduler's place is given up (an open window is not one).
function leaveTray() {
  inTray = false;
  app.dock?.show();
  trayIcon?.destroy();
  resident.release();
  hostCheck?.reset();
  recordDiagnostic('desktop_tray', { outcome: 'opened' });
}

// The window goes for good (a quit, or chats finishing without it), also
// while it is hidden in the tray: the tray icon goes with it, since there is
// no window left to open and its Quit could no longer act, and the
// background scheduler's place is given up. Resolves once it is free (#914).
function closeTray() {
  inTray = false;
  trayIcon?.destroy();
  hostCheck?.reset();
  return resident.release();
}

installCrashReporting();
// Less for a page to attack on the pinned, older Chromium (#827). Before
// Electron is ready, as these modules load (src/main.js).
hardenRendererProcesses(app, { record: outcome => recordDiagnostic('page_hardening', { outcome }) });
// Without this, Electron answers an uncaught error with a modal box that
// stops the main process until someone dismisses it (#342).
keepRunningOnUncaughtErrors();
// A crash's dump is written by the reporter's own process a moment later;
// the oldest beyond the ten kept go after that.
const CRASH_DUMP_SETTLE_MS = 10_000;
const pruneDumpsSoon = () => setTimeout(() => pruneCrashDumps(), CRASH_DUMP_SETTLE_MS).unref?.();
app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return;
  reportIncident('child_process_gone', { error: `${details.type} ${details.reason}`, phase: 'desktop' });
  pruneDumpsSoon();
});
// app.exit ends the process without Node's 'exit' event (app.quit raises it),
// and that event is what writes the event-log lines and usage replies still
// waiting to be written together. They are written here first.
function exitApp(code = 0) {
  dictation?.dispose();
  closeLaunchRecord();
  flushEventLog();
  flushLedger();
  app.exit(code);
}
// Signals (and the launcher's quit request) take the normal quit path, so
// before-quit stops the scheduler and the close handler quits every chat.
// Work continuing in the background is stopped too.
const quitGracefully = () => {
  stopEverything = true;
  if (!inBackground) { app.quit(); return; }
  scheduler.stop({ endRun: true });
  const exit = () => exitApp(0);
  Promise.allSettled([chats.quitAll({ timeoutMs: 5000 }), scheduler.idle({ timeoutMs: 5000 })]).then(() => browser?.quit()).then(exit);
};
process.on('SIGINT', quitGracefully);
process.on('SIGTERM', quitGracefully);
process.on('message', message => { if (message?.type === 'gizmo:quit' || message?.type === 'orion:quit' || message?.type === PREVIOUS_INSTALL.launcherQuit) quitGracefully(); });
// Node removes these once it owns the launcher's IPC channel; never pass them
// on to tool subprocesses.
delete process.env.NODE_CHANNEL_FD;
delete process.env.NODE_CHANNEL_SERIALIZATION_MODE;

// MAX_WORKING_CHATS in ~/.edith/config limits how many chats work at once.
function configuredMaxWorking() {
  try { return readSavedConfig().MAX_WORKING_CHATS; } catch { return undefined; }
}

// Windows: Gizmo's identity for the taskbar, pins and notifications, set
// before any window exists (src/desktop/app-identity.js).
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
// Whether Windows will show Electron's notifications: only once a Start Menu
// shortcut carries Gizmo's ID (set in installAppIdentity).
let nativeNotifications = process.platform !== 'win32';

// A notification was clicked: bring the window forward on that chat. With
// no window (chats finishing after it closed), open Gizmo again.
function showChat(chatId) {
  if (!window || window.isDestroyed()) {
    const node = readEnv(process.env, 'NODE');
    if (node) spawn(...relaunchCommand({ node, root: installRoot(PACKAGE_ROOT) })).unref();
    return;
  }
  bringWindowForward();
  try { chats.activate(chatId); sendEvent({ type: 'show-chat', id: chatId }); } catch { /* the chat was closed */ }
}

// Content-free launch timings (./launch-timings.js): this process started,
// the window was shown, the renderer asked for its chats, the shown chat is ready.
const markLaunch = createLaunchTimings();
markLaunch('main_started');

// The boot guard counts a start as healthy after the same renderer stays
// mounted for HEALTHY_AFTER_MS, or on a clean quit after it mounted. The
// timer identifies that mount until a crash invalidates it (#1125).
let rendererHealthTimer = null;
const markHealthy = () => { try { markLaunchHealthy('desktop', LAUNCHED_RELEASE); } catch { /* the record is best effort */ } };
function rendererDidMount() {
  if (rendererHealthTimer !== null) return;
  const timer = setTimeout(() => {
    if (rendererHealthTimer === timer) markHealthy();
  }, HEALTHY_AFTER_MS);
  rendererHealthTimer = timer;
  timer.unref?.();
}
app.on('will-quit', () => { if (rendererHealthTimer !== null) markHealthy(); });
// 'quit' comes once nothing can cancel the quit any more.
app.on('quit', closeLaunchRecord);

// One OS notification: a chat's title and how its task ended, nothing more.
const shownNotifications = new Set();
function raiseNotification({ title, body, chatId }) {
  if (!nativeNotifications || !Notification.isSupported()) { notifyExecute({ title, message: body }).catch(() => {}); return; }
  const notice = new Notification({ title, body, icon: ICON_PNG });
  // Kept referenced until it is gone, so its click still arrives.
  shownNotifications.add(notice);
  const forget = () => shownNotifications.delete(notice);
  notice.on('click', () => { forget(); showChat(chatId); });
  notice.on('close', forget);
  notice.on('failed', () => { forget(); notifyExecute({ title, message: body }).catch(() => {}); });
  notice.show();
}

// Flashes the taskbar entry and notifies when a chat finishes or needs the
// user while Gizmo is not in front (Settings, General can turn it off).
const attention = createAttentionNotifier({
  attending: () => windowInFront(window),
  flash: () => { if (window && !window.isDestroyed()) window.flashFrame(true); },
  notify: notice => { raiseNotification(notice); recordDiagnostic('desktop_notification', { outcome: 'shown' }); },
  enabled: () => readTunables().tunables.notifyChats !== false,
  windowless: () => inBackground,
});

// The window's own preferences (./preferences.js): automatic Done and
// whether usage figures show.
const preferences = createPreferences();
const writePreferences = orderedSettingsWriter(write => write());
// The bot has already been deleted. A settings failure must not report
// that the deletion failed, or remove any other bot from its group.
async function onBotDeleted(id) {
  try { await writePreferences(() => preferences.forgetBot(id)); }
  catch { globalActivity('The bot was deleted, but its group, pin and appearance settings could not be updated.', 'warning'); }
  sendEvent({ type: 'schedule-changed' });
}

// How often idle chats are checked for automatic Done (Settings, General).
const AUTO_DONE_CHECK_MS = 60 * 60 * 1000;
let autoDoneTimer = null;

// Makes the chats left idle long enough Done; never one at work, waiting
// on the user (in the chat or in its browser), kept or shown (chats.js
// autoDone). Best effort.
function runAutoDone() {
  if (closing) return;
  try { chats?.autoDone(preferences.read().autoDoneDays); }
  catch (error) { recordDiagnostic('auto_done_failed', { error }); }
}

function createChats() {
  const manager = createChatManager({
    createAgent, send: sendEvent,
    createUI: (send, close) => createDesktopUI(send, close, onBotDeleted),
    store: createChatListStore(OPEN_CHATS_PATH),
    background: createBackgroundRegistry(),
    maxWorking: configuredMaxWorking,
    async confirmClear({ unsaved, queued }) {
      const detail = [
        unsaved && "Gizmo couldn’t save the latest messages. Clearing will discard any unsaved messages.",
        queued && "Clearing will discard the browser notes waiting for your next message.",
      ].filter(Boolean).join("\n\n");
      const answer = await dialog.showMessageBox(window, { type: 'warning', message: 'Clear this chat?', detail,
        buttons: ['Cancel', 'Clear chat'], defaultId: 0, cancelId: 0 });
      return answer.response === 1;
    },
    onExitRequest: () => { if (!closing && window && !window.isDestroyed()) window.close(); },
    // Save and Delete find their conversations here (History's grouping).
    conversations: { history: () => sessionList() },
    // The Browser panel shows the tabs of the chat in view (#808): which chat
    // that is comes from here, never from the renderer's browser calls.
    onStatus: view => { power?.notifyBusyChanged(); attention.status(view); browser?.showChat(view.activeChatId); },
    // A chat made Done (settled) or closed: its browser tabs close (#810).
    onChatEnd: (chatId, options) => browser?.endChat(chatId, options),
    resetBrowser: chatId => browser?.endChat(chatId),
    waitForDownloads: (id, signal) => browser?.waitForDownloads(id, signal),
    downloading: id => browser?.downloading(id),
    // A suggestion can never bypass a pending browser decision.
    modelDone: () => preferences.read().modelDone,
    onScreen: () => windowInFront(window),
    browserHasTabs: id => Boolean(browser?.hasTabs(id)),
    browserWaiting: () => browser ? [...browser.waitingChats().map(entry => entry.chat), ...browser.pausedChats(), ...browser.downloadingChats()] : [],
    onRun(event) {
      if (event.type === 'start') outreach?.cancel();
      attention.run(event);
    },
    // A report placed in a bot's chat no longer waits: the bots view changed.
    bots: { ...bots.botChatDirectory, reported(id, started) { return bots.botChatDirectory.reported(id, started).then(() => sendEvent({ type: 'schedule-changed' })); } },
    // New chats start on the default: the provider and model last chosen.
    defaultSelection: () => {
      try { const { active } = readProviders(); return active && process.env.MODEL ? { providerId: active, model: process.env.MODEL } : null; }
      catch { return null; }
    },
  });
  // Several agents share this process: debug packs and incident notices
  // cover all chats instead of whichever agent was created last.
  setDebugStateProvider(() => manager.debugState());
  onIncidentSaved(path => globalActivity(`Debug pack saved automatically: ${path}`, 'error'));
  return manager;
}

// Numbers for the watchdog's process_health record: chats, PowerShell hosts
// and the totals of every process of the app (renderers, GPU, utilities).
function desktopHealthFacts() {
  const view = chats?.list();
  const metrics = app.getAppMetrics();
  return { open_chats: view?.chats.length, working_chats: view?.working, shell_hosts: livePowerShellHosts(),
    app_processes: metrics.length,
    app_memory_mb: metrics.reduce((sum, metric) => sum + (metric.memory?.workingSetSize ?? 0), 0) / 1024,
    app_cpu_percent: metrics.reduce((sum, metric) => sum + (metric.cpu?.percentCPUUsage ?? 0), 0) };
}

// Resolve aliases only on a request to keep or delete one conversation.
// A launch, save or selection no longer scans every saved conversation.
const sessionList = () => groupSessionsByConversation(bots.withoutBotSessions(listSessions()));
const checkSessionId = id => {
  if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) throw new Error('Invalid session ID.');
};

// What the window that restarted into this release handed over (the open
// chat and its unsent draft), once per process for a
// chat still open, or null (#998).
function restoreAfterRestart() {
  if (restoreTaken) return null;
  restoreTaken = true;
  const restore = takeRestartRestore();
  return restore && chats.list().chats.some(item => item.id === restore.chatId) ? restore : null;
}

// Chat lifecycle, input, approvals and per-chat views. Every handler takes
// the chat id first; the manager validates it (format and existence).
async function openWorkingFolder(folder) {
  if (!isExistingDirectory(folder)) throw new Error('That folder is no longer there.');
  const problem = await shell.openPath(folder);
  if (problem) throw new Error(problem);
  return true;
}

// Settings, and a change the user approved in a chat (./setting-changes.js,
// which passes guard: it refuses the write if the setting changed since).
const savePreferences = (changes, options) => writePreferences(async () => {
  if (['automaticFollowUps', 'mutedFollowUps', 'automaticActions', 'mutedActions'].some(key => changes?.[key] !== undefined)) outreach?.cancel();
  const view = await preferences.set(changes, options);
  if (changes?.autoDoneDays !== undefined) runAutoDone();
  if (changes?.theme !== undefined) showTheme(view.theme);
  return view;
});

function installChatHandlers() {
  handle('ready', () => {
    markLaunch('renderer_ready');
    rendererDidMount();
    const activeChatId = chats.start({
      onReady: () => markLaunch('active_chat_ready'),
      onSetupRequired: error => {
        let chat;
        try { chat = chats.get(chats.activeChatId); } catch { return; }
        if (chat.ui.closed || window.isDestroyed()) return;
        // Setup that belongs in Settings is not an error: the banner asks for it.
        if (!error.setupInSettings) chat.ui.message('ERROR', error.message);
        chat.ui.setState('Setup incomplete');
        sendEvent({ type: 'setup-required' });
      },
    });
    // Chats left idle become Done now and then; the first check waits
    // until the list is restored.
    if (!autoDoneTimer) {
      setTimeout(runAutoDone, 0);
      autoDoneTimer = setInterval(runAutoDone, AUTO_DONE_CHECK_MS);
      autoDoneTimer.unref?.();
    }
    return { activeChatId, restore: restoreAfterRestart() };
  });
  handle('chats:list', () => chats.list());
  handle('chats:create', (options = {}) => {
    if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !['title', 'activate'].includes(key)) ||
        (options.activate !== undefined && typeof options.activate !== 'boolean')) throw new Error('Invalid chat options.');
    return chats.create(options);
  });
  handle('chats:close', chatId => chats.close(chatId));
  handle('chats:close-idle', (chatId, sessionId) => chats.closeIdle(chatId, sessionId));
  handle('chats:rename', (chatId, title) => chats.rename(chatId, title));
  // Which providers this chat's requests use (balancing, usage limits). No keys.
  handle('chats:routing', chatId => routingView(chats.get(chatId).agent.selection));
  handle('chats:set-draft', (chatId, occupied) => chats.setDraft(chatId, occupied));
  handle('chats:settle', (chatId, settled = true, suggestion) => chats.settle(chatId, settled, { suggestion }));
  // The renderer shows the chat (true) or a page over it (false).
  handle('chats:in-view', showing => {
    if (typeof showing !== 'boolean') throw new Error('Invalid view state.');
    return chats.setInView(showing);
  });
  // Delete in the chat's menu: the renderer has asked the user first.
  handle('chats:delete', chatId => chats.deleteChat(chatId));
  // The window's own preferences; a shorter automatic Done applies at once.
  handle('preferences:get', () => preferences.read());
  handle('preferences:automatic-options', () => automaticOptions());
  handle('preferences:automatic-folder', (id, revision, scope) => writePreferences(() => {
    outreach?.cancel();
    return setAutomaticFolder(id, revision, scope);
  }));
  handle('preferences:set', changes => savePreferences(changes));
  handle('chats:activate', chatId => chats.activate(chatId));
  handle('chats:snapshot', chatId => chats.snapshot(chatId));
  handle('chats:saved-system-folder', id => { checkSessionId(id); return chats.savedSystemFolder(id); });
  handle('chats:open-session', async (id, here = false) => { checkSessionId(id); return chats.openSession(id, { here }); });
  handle('chats:new-conversation', chatId => chats.freshConversation(chatId));
  handle('chats:task-queue', chatId => chats.taskQueues.view(chatId));
  handle('chats:enqueue', (...args) => chats.taskQueues.enqueue(...args));
  handle('chats:edit-queue', (...args) => chats.taskQueues.edit(...args));
  handle('chats:submit', (...args) => chats.submitDraft(...args));
  handle('chats:cancel', chatId => chats.cancel(chatId));
  handle('chats:stop-helper', (chatId, requestId, helperId) => {
    if (chats.activeChatId !== chatId || chats.draining) return false;
    return chats.get(chatId).agent.stopHelper(requestId, helperId);
  });
  handle('chats:answer', (chatId, id, value) => chats.answer(chatId, id, value));
  handle('chats:close-admin', chatId => chats.closeAdmin(chatId));
  handle('chats:set-reasoning', (chatId, visible) => {
    if (typeof visible !== 'boolean') throw new Error('Invalid reasoning setting.');
    return chats.get(chatId).ui.setReasoningVisible(visible);
  });
  // The folder a chat works in. The path comes from a folder dialog shown
  // here, never from the renderer. Resolves the folder now in use (null: the
  // default workspace); a cancelled dialog changes nothing.
  handle('chats:pick-directory', async chatId => {
    const current = chats.get(chatId).agent.directory;
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: 'Choose a folder for this bot', buttonLabel: 'Work in this folder',
      defaultPath: current ?? undefined, properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths[0]) return chats.get(chatId).agent.directory;
    const confirmed = await confirmSystemFolder(filePaths[0], current, question => dialog.showMessageBox(window, question));
    if (!confirmed) return chats.get(chatId).agent.directory;
    await chats.whenStarted(chatId);
    return chats.setDirectory(chatId, filePaths[0]);
  });
  handle('chats:clear-directory', async chatId => { await chats.whenStarted(chatId); return chats.setDirectory(chatId, null); });
  // The folder bar's Open folder: the chat's folder (or the default workspace)
  // in the file manager. The folder is the chat's own, never one from the renderer.
  handle('chats:open-directory', chatId => openWorkingFolder(chats.get(chatId).agent.directory || process.cwd()));
  // "Show in folder" under a reply: selects a file that reply wrote. The
  // renderer names it by the id from the reply's 'turn-files' event; the path
  // comes from the chat's own record, and it is shown, never opened.
  handle('chats:reveal-file', async (chatId, fileId) => {
    if (!Number.isSafeInteger(fileId) || fileId < 1) throw new Error('Invalid file.');
    const path = chats.get(chatId).ui.recordedFile?.(fileId);
    if (!path) throw new Error('This bot has no record of that file.');
    await requireOutputFile(path);
    if (chats.get(chatId).ui.recordedFile?.(fileId) !== path) throw new Error('This conversation changed.');
    shell.showItemInFolder(path);
    return true;
  });
  // Secure credential prompt: { username, password } strings or null. The
  // value is validated here and in the chat UI and never sent back.
  handle('chats:answer-credential', (chatId, id, value) => {
    if (value !== null && (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
        typeof value.username !== 'string' || typeof value.password !== 'string' || value.username.length > 256 || value.password.length > 1024)) {
      throw new Error('Invalid credential answer.');
    }
    return chats.answerCredential(chatId, id, value === null ? null : { username: value.username, password: value.password });
  });
  handle('chats:task-state', chatId => {
    const { agent, liveTurn } = chats.get(chatId);
    const { taskEvidence, taskUpdate } = agent.sessionSnapshot();
    return { turn: agent.busy ? liveTurn ?? null : null, taskId: agent.busy ? taskEvidence?.taskId ?? null : null,
      status: taskEvidence && taskUpdate?.taskId === taskEvidence.taskId ? taskUpdate.status : 'none' };
  });
  handle('chats:control-plan', (chatId, ...args) => {
    if (chats.activeChatId !== chatId || chats.draining) throw new Error('Open the active task to change its plan.');
    return chats.get(chatId).agent.controlPlan(...args);
  });
  handle('chats:pause-task', (chatId, pauseId) => {
    if (chats.activeChatId !== chatId || chats.draining) throw new Error('Open the active task to pause it.');
    return chats.get(chatId).agent.pauseTask(pauseId);
  });
  handle('chats:task-update', async (chatId, taskId, text, quote) => {
    const { agent } = chats.get(chatId);
    const { taskEvidence, taskUpdate } = agent.sessionSnapshot();
    const correction = combineFollowUps(taskUpdate, taskId, validateTaskCorrection(taskId, text, taskEvidence?.taskId, agent.busy));
    await chats.updateTask(chatId, taskId, correction, quote);
    // Accepted only when this correction is the one on record: an earlier
    // one's status must not report a refused correction as received.
    const update = agent.sessionSnapshot().taskUpdate;
    return update?.taskId === taskId && update.text?.trim() === correction.trim() && ['received', 'applied'].includes(update.status);
  });
  // A side question (/btw): answered in the chat's side panel ('side' events)
  // while its task keeps running. Dismissing the panel stops the question.
  handle('chats:side-question', async (chatId, text) => {
    await chats.whenStarted(chatId);
    return chats.sideQuestion(chatId, validateSideQuestion(text));
  });
  handle('chats:side-dismiss', (chatId, id) => chats.dismissSide(chatId, id));
  handle('chats:side-list', async chatId => {
    await chats.whenStarted(chatId);
    return chats.listSides(chatId);
  });
  handle('chats:side-open', (chatId, threadId) => chats.openSide(chatId, threadId));
  handle('chats:side-keep', (chatId, id) => chats.keepSide(chatId, id));
  handle('chats:side-continue', (chatId, id, text) => chats.continueSide(chatId, id, validateSideQuestion(text)));
  handle('chats:side-forget', (chatId, id) => chats.forgetSide(chatId, id));
  handle('chats:usage', chatId => data.usageView(chats.get(chatId).agent.usageSnapshot().session));
  // Numbers only (src/agent/context-report.js); no conversation content.
  handle('chats:context', chatId => chats.get(chatId).agent.contextSnapshot());
}

// Attachments are stored in the main process, staged per chat; the renderer
// only ever holds their ids and display names.
function installAttachmentHandlers() {
  // Several files are staged together or not at all (src/attachments.js): a
  // call that fails leaves nothing staged that the renderer was not told of.
  handle('chats:attach-dialog', async chatId => {
    const files = await chats.pickAttachments(chatId, () => dialog.showOpenDialog(window,
      { title: 'Attach files', properties: ['openFile', 'multiSelections'] }));
    return files.map(stagedView);
  });
  handle('chats:attach-paths', async (chatId, paths) => {
    if (Array.isArray(paths) && paths.length > MAX_ATTACHMENTS) throw new Error(`At most ${MAX_ATTACHMENTS} attachments per message.`);
    if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path || path.length > 4096)) {
      throw new Error('Invalid attachment request.');
    }
    return (await chats.stageAttachments(chatId, { paths })).map(stagedView);
  });
  handle('chats:attach-data', async (chatId, name, bytes) => {
    if (typeof name !== 'string' || name.length > 200 || !(bytes instanceof Uint8Array) || bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error('Invalid attachment data.');
    }
    const [file] = await chats.stageAttachments(chatId, { name, bytes });
    return stagedView(file);
  });
  // The removed file's copy goes with it (#501).
  handle('chats:remove-attachment', (chatId, id) => chats.removeAttachment(chatId, id));
}

// Saved sessions. Saving, resuming and deleting run as commands in a chat,
// which must be idle; a session already open in another chat is focused there.
function installSessionHandlers() {
  installReplyHandlers({ handle, chats, reveal: path => shell.showItemInFolder(path) });
  installHistoryHandlers({ handle, chats, sessionList, reveal: path => shell.showItemInFolder(path),
    choose: () => dialog.showOpenDialog(window, { title: 'Choose file', properties: ['openFile'] }) });
  handle('chats:resume', (chatId, id, here = false) => chats.resumeInto(chatId, id, { here }));
}

// Model, provider, endpoint and tool mode are process-wide: they change only
// while no chat is working, then apply to every chat. Provider switches and
// settings are also allowed during first-run setup.
let saveSettings = null;
function installSettingsHandlers() {
  const { assertIdle, settingsChat } = settingsGuards(chats);
  const settingsSnapshot = () => {
    const saved = readSavedConfig();
    const chat = chats.configured ? chats.settingsChat() : null;
    return { ...desktopSettingsSnapshot(saved, process.env),
      ...(machinePolicy().disableScheduledRuns ? { runsDisabled: true } : {}),
      ...(chat?.agent.ready ? { toolMode: chat.agent.toolMode } : {}) };
  };
  handle('get-settings', settingsSnapshot);
  handle('labs:get', () => labsView());
  handle('labs:set', (id, on) => setLab(id, on));
  // Endpoint, key and tool mode belong to providers (provider-save/use-model).
  const writeSettings = orderedSettingsWriter(async ({ values, guard }) => {
    const changes = desktopSettingsChanges(values);
    // The window's own settings (chats at once, notifications,
    // closing) also change while chats work: raising the limit is how a
    // chat that was refused starts.
    if (changesNeedIdleChats(changes)) assertIdle({ requireReady: false });
    if (!Object.keys(changes).length) return settingsSnapshot();
    // Another process's lock on the settings file is waited for without holding up the window.
    if (!await saveConfigAsync(withSearchKeyOwner(changes, readSavedConfig()), { reviewMissed, guard })) return settingsSnapshot();
    if (changes.MODEL && chats.configured) await chats.command(settingsChat().id, `/model ${changes.MODEL}`);
    else if (changes.MODEL) process.env.MODEL = changes.MODEL;
    chats.afterSettingsChange();
    return settingsSnapshot();
  });
  saveSettings = (values, { guard } = {}) => writeSettings({ values, guard });
  handle('save-settings', values => saveSettings(values));
  // Providers, load balancing and the model in use (./providers-controller.js).
  const providers = createProvidersController({ chats });
  handle('providers', () => providers.view());
  handle('provider-save', fields => providers.save(fields));
  handle('provider-delete', id => providers.remove(id));
  handle('provider-enable', id => providers.enable(id));
  handle('provider-window', (id, model, tokens) => providers.setWindow(id, model, tokens));
  handle('provider-models', id => providers.models(id));
  handle('provider-check', fields => providers.check(fields));
  handle('provider-balance', enabled => providers.setBalancing(enabled));
  handle('provider-quota-fallback', (id, backupId) => providers.setQuotaFallback(id, backupId));
  handle('provider-refresh-catalogs', () => providers.refreshCatalogs());
  handle('use-model', (id, model, chatId) => providers.useModel(id, model, chatId));
}

// Save the chats and the window's draft before closing. The close handler
// starts the active release once this process has released the chats (#998).
function restartIntoUpdate(scheduler) {
  // Reject the request while the window can still clear its pending
  // restart and keep the draft. This also covers a hidden tray restart
  // and a confirmed import, whose caller clears the pending import on error.
  if (closing || stopEverything || relaunchRequested || confirmingQuit || window.isDestroyed()) throw new Error('Gizmo is closing.');
  if (transfers.busy && !transfers.pending) throw new Error('Finish the transfer before restarting.');
  if (!chats.prepareQuit()) throw new Error(CHAT_SAVE_FAILED + ' Try restarting again.');
  relaunchRequested = true;
  // The update is ready and the restart accepted. Don't let a pending
  // schedule check start a run while we save the window's draft.
  scheduler.stop();
  const restore = restoreForNextWindow;
  const close = () => {
    savingRestartDraft = false;
    if (window && !window.isDestroyed()) window.close();
  };
  if (!restore) { close(); return; }
  savingRestartDraft = true;
  saveRestartRestore(restore).catch(() => { /* the window's own copy may still bring it back */ }).finally(close);
}

// Restart and Try again from the window. A chat still working (or waiting
// for the user) would go on in this process beside the new release, which
// then could not open the window's storage or the browser's sign-ins this
// one holds (#998): the restart waits for the user to let it finish or stop it.
// restore: what the next window brings back (the open chat and draft or null).
function restartFromWindow(scheduler, restore, start) {
  const wait = restartWaitsMessage(chats.runningTasks().length, scheduler.runInFlight);
  if (wait) throw new Error(wait);
  restoreForNextWindow = restore;
  try { return start(); } finally { restoreForNextWindow = null; }
}

// Whether closing this window starts the new release (startNewWindow).
const relaunchPending = () => relaunchRequested && !stopEverything && Boolean(readEnv(process.env, 'NODE'));

// After this window's chats were saved and released: the new window may
// start (it takes the single-instance lock and reads the saved chat list).
// From the tray (relaunchHidden), the new one starts hidden in the tray too,
// and takes over the background scheduler's place this one gives up.
function startNewWindow() {
  if (!relaunchPending()) return;
  const node = readEnv(process.env, 'NODE');
  relaunchRequested = false;
  // What the window stored (Local Storage: its layout, notices, the restore's
  // own copy) is on disk before the new release opens the same profile.
  try { session.defaultSession.flushStorageData(); } catch { /* best effort */ }
  app.releaseSingleInstanceLock();
  resident.release();
  spawn(...relaunchCommand({ node, root: installRoot(PACKAGE_ROOT), hidden: relaunchHidden, residentByChoice: RESIDENT_BY_CHOICE })).unref();
}

// Settings, Updates: background checks and downloads, the release channel,
// and restarting into a downloaded release.
function installUpdateHandlers(scheduler) {
  // curl.exe on Windows; without it, Chromium's network stack (certificates, proxy).
  const downloads = updateDownloads({ transport: { fetchImpl: (url, init) => net.fetch(String(url), init), followsRedirects: true } });
  updates = createUpdateController({ restart: () => restartIntoUpdate(scheduler), downloads,
    onChange: view => sendEvent({ type: 'update-status', view }),
    prepareRuntime: (manifestPath, options) => prepareElectronRuntime(manifestPath, { ...options, downloads }),
    pruneRuntimes: manifestPaths => pruneElectronRuntimes(manifestPaths),
    // Where a new runtime goes when Gizmo is installed under Program Files.
    machineRuntime: machineRuntimeDirectory() });
  handle('update-status', () => updates.view());
  handle('update-check', () => updates.checkNow());
  handle('update-channel', channel => updates.setChannel(channel));
  handle('update-restart', restore => restartFromWindow(scheduler, restore, () => updates.restart()));
  handle('update-allow-tray-restart', request => hostCheck?.allowRestart(request));
  // The active release did not start (src/update/boot-guard.js): start it again, or close the notice.
  handle('update-retry', restore => restartFromWindow(scheduler, restore, () => updates.retryRelease()));
  handle('update-dismiss-fallback', () => updates.dismissFallbackNotice());
  handle('update-install', () => updates.install());
  // Turns on the Gizmo Update task (src/update/system-task.js): Windows asks once.
  handle('update-automatic', () => updates.turnOnAutomatic());
  // The feature tour: which release's tour was seen; marking records the installed one.
  const tour = createTourStore(join(CONFIG_DIR, 'desktop-tour.json'), updates.view().current.version, releaseNotesOf(PACKAGE_ROOT));
  handle('tour-status', () => tour.view());
  handle('tour-seen', () => tour.markSeen());
}

// Settings, Accounts: the Microsoft 365 sign-in. Options are checked in
// the controller; the renderer only ever receives its plain view.
function installConnectionHandlers() {
  const connections = createConnectionsController();
  handle('connections', () => connections.view());
  handle('connection-sign-in', options => connections.signIn(options));
  handle('connection-cancel', () => connections.cancelSignIn());
  handle('connection-sign-out', () => connections.signOut());
  handle('connection-refresh', () => connections.refresh());
  // Settings, Accounts, GitHub: the user's own gh, never a token (src/github/accounts.js).
  const github = createGitHubAccounts();
  onQuit(github.dispose);
  handle('github-accounts', () => github.view());
  handle('github-sign-in', () => github.signIn());
  handle('github-cancel', () => github.cancelSignIn());
  handle('github-switch', (host, login) => github.switchAccount(host, login));
  handle('github-sign-out', (host, login) => github.signOut(host, login));
  const apps = createAppConnections({
    service: appService, googleScopes: GOOGLE_SCOPES, googleSignIn, openExternal: url => shell.openExternal(url),
    async chooseClient() {
      const choice = await dialog.showOpenDialog(window, {
        title: 'Choose a Google desktop client JSON file', filters: [{ name: 'Google desktop client', extensions: ['json'] }],
        properties: ['openFile'],
      });
      return choice.canceled || choice.filePaths.length !== 1 ? null : readGoogleClient(choice.filePaths[0]);
    },
  });
  onQuit(apps.dispose);
  appService.removeRetired().catch(error => recordDiagnostic('retired_app_cleanup_failed', { error }));
  handle('apps-status', apps.view);
  handle('apps-connect', apps.token);
  handle('apps-google', apps.google);
  handle('apps-cancel', apps.cancel);
  handle('apps-refresh', apps.refresh);
  handle('apps-disconnect', apps.disconnect);
  handle('apps-scheduled', apps.allowScheduled);
  handle('apps-bot-access', apps.botAccess);
}

// Where a native page (a browser tab, an artifact) is drawn: an area inside
// the window's own content, or null to hide it. A panel measures in page
// pixels, which the text size (zoom) scales.
function panelBounds(input, panel) {
  if (input === null) return null;
  if (!validPanelBounds(input, 50)) throw new Error(`Invalid ${panel} bounds.`);
  const value = scaleBounds(input, window.webContents.getZoomFactor());
  const [contentWidth, contentHeight] = window.getContentSize();
  // Rounding at a zoom level may reach one pixel past the edge.
  if (value.x + value.width > contentWidth + 1 || value.y + value.height > contentHeight + 1) throw new Error(`Invalid ${panel} bounds.`);
  return { ...value, width: Math.min(value.width, contentWidth - value.x), height: Math.min(value.height, contentHeight - value.y) };
}

// Artifacts: the documents a chat created, shown in the Artifacts panel
// (src/desktop/artifact-view.js). The renderer names one by chat and id; its
// path stays here. Printing HTML to PDF for create_artifact runs here too.
function installArtifactHandlers() {
  const record = (chatId, id) => {
    const chat = chats.get(chatId);
    const found = typeof id === 'string' && ARTIFACT_ID.test(id) ? chat.agent?.featureAction('artifactRecord', id) : null;
    // A record names a file of its own kind, and nothing else is ever opened.
    return found && artifactKindOf(found.path) === found.kind
      ? { ...found, conversationId: chat.agent.conversationId, botId: chat.botId ?? null } : null;
  };
  const required = async (chatId, id) => {
    const found = record(chatId, id);
    if (!found) throw new Error('That artifact is no longer listed in Files.');
    await requireArtifactFile(found.path);
    return found;
  };
  artifacts = createArtifactManager({ send: sendEvent, lookup: record });
  artifacts.attachWindow(window);
  setArtifactHost({ printPdf: artifacts.printPdf, confirmPreview: artifacts.confirmPreview });
  onQuit(() => { setArtifactHost(null); artifacts.dispose(); });
  handle('artifacts:show', (chatId, id) => { chats.get(chatId); return artifacts.user.show(chatId, id); });
  handle('artifacts:reload', () => artifacts.user.reload());
  const preview = { chats, displayed: artifacts.displayed, lookup: record };
  handle('artifacts:review', createArtifactReview(preview));
  const stageArtifact = createArtifactStager({ ...preview,
    choose: () => dialog.showOpenDialog(window, { title: 'Compare with another file', properties: ['openFile'] }) });
  handle('artifacts:stage', (chatId, ...args) => chats.get(chatId).draftFiles.copy(() => stageArtifact(chatId, ...args)));
  const comparisons = createComparisonActions({ ...preview,
    choose: () => dialog.showSaveDialog(window, { title: 'Save for later comparison',
      defaultPath: join(app.getPath('documents'), 'Research comparison.html'),
      filters: [{ name: 'HTML report', extensions: ['html'] }] }),
    confirm: async options => (await dialog.showMessageBox(window, options)).response === 1 });
  handle('artifacts:save-comparison', comparisons.save);
  handle('artifacts:refresh-comparison', comparisons.refresh);
  handle('artifacts:clear', () => artifacts.user.clear());
  handle('artifacts:bounds', value => artifacts.user.setBounds(panelBounds(value, 'artifact')));
  // A copy where the user chooses: the save dialog is shown here.
  handle('artifacts:save-as', async (chatId, id) => {
    const found = await required(chatId, id);
    if (window.isDestroyed()) return null;
    const kind = ARTIFACT_KINDS[found.kind];
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: `Save a copy of ${found.title}`, defaultPath: join(app.getPath('documents'), basename(found.path)),
      filters: [{ name: kind.label, extensions: kind.extensions.map(extension => extension.slice(1)) }],
    });
    if (canceled || !filePath) return null;
    return saveArtifactCopy(found.path, filePath);
  });
  // The file in its own app (PowerPoint, Excel, the PDF reader). Never an
  // HTML page: the user's browser would run it with network access (#398).
  handle('artifacts:open', async (chatId, id) => {
    const found = await required(chatId, id);
    if (!opensInOwnApp(found.kind)) throw new Error('This page is shown only in the Files panel. Use Show in its folder or Save a copy instead.');
    const problem = await shell.openPath(found.path);
    if (problem) throw new Error(problem);
    return true;
  });
  handle('artifacts:reveal', async (chatId, id) => { shell.showItemInFolder((await required(chatId, id)).path); return true; });
}

// Dictation (the composer's microphone): the model download in Settings and
// transcribing recordings. The speech model runs in a utility process, so
// its native code and memory stay out of this one. Main re-checks the audio.
function forkDictationWorker() {
  const child = utilityProcess.fork(DICTATION_WORKER, [], { serviceName: 'Gizmo dictation', stdio: 'ignore', env: workerEnvironment() });
  return { send: message => child.postMessage(message), onMessage: handler => child.on('message', handler),
    onExit: handler => child.on('exit', handler), kill: () => child.kill() };
}
function installDictationHandlers() {
  const downloads = updateDownloads({ transport: { fetchImpl: (url, init) => net.fetch(String(url), init), followsRedirects: true } });
  dictation = createDictationController({ downloads, fork: forkDictationWorker });
  handle('dictation-status', () => dictation.view());
  handle('dictation-download', () => dictation.download());
  handle('dictation-cancel', () => dictation.cancel());
  handle('dictation-remove', () => dictation.remove());
  handle('dictation-prepare', () => dictation.prepare());
  handle('dictation-transcribe', (samples, options) => dictation.transcribe(samples, options));
  handle('dictation-cancel-transcription', id => dictation.cancelTranscription(id));
  app.on('will-quit', () => dictation.dispose());
}

// Gizmo's own browser: the Browser panel (the user's side) and the browser
// tool's host (the agent's side). Its pages never reach these handlers: only
// the main window's own page passes `handle`.
function installBrowserHandlers() {
  browser = createBrowserManager({ profilePath: BROWSER_PROFILE_DIR, send: sendEvent, chats,
    onTabsChanged: () => chats.browserTabsChanged(),
    computerForChat: chatId => bots.computerFor(chats.get(chatId).botId),
    onHandoff: ({ chatId, kind }) => attention.browser({ chatId, kind, title: chats.get(chatId).title }),
    // A chat at work keeps its tabs loaded (#810).
    chatWorking: chatId => chats.busy(chatId),
    // A tab handed back with a note nothing waited for (#848): the note is
    // the user's message in the tab's own chat. Never logged.
    onHandBackNote: ({ chat, note }) => chats.handBackNote(chat, note),
    onClearChoicesLost: () => globalActivity('Gizmo could not read which browsers clear their website sign-ins when it quits, so that is now on for every browser that had been used. '
      + 'Choose the bot’s name at the top of Browser to turn it off.', 'warning') });
  browser.attachWindow(window);
  browser.showChat(chats.list().activeChatId);
  setBrowserHost({ run: browser.run, describe: browser.describe, pageSite: browser.pageSite, endRun: browser.endRun });
  onQuit(() => { setBrowserHost(null); browser.dispose(); });
  // handle() validates the wire arguments in main, including defaults and
  // id formats. Adapt only the calls whose browser API takes a different shape.
  const { user } = browser;
  for (const action of [
    'state', 'open', 'navigate', 'back', 'forward', 'reload', 'stop', 'close',
    'activate', 'zoom', 'reopen', 'handoff', 'timeline', 'bookmarks',
  ]) handle(`browser:${action}`, user[action]);
  handle('browser:reload-fresh', user.reloadFresh);
  handle('browser:history-menu', user.historyMenu);
  handle('browser:tab-menu', user.tabMenu);
  handle('browser:bounds', value => user.setBounds(panelBounds(value, 'browser')));
  handle('browser:focus-page', user.focusPage);
  handle('browser:find', (id, text, forward, next) => user.find(id, text, { forward, next }));
  handle('browser:find-stop', user.stopFind);
  handle('browser:dialog', (id, dialogId, accept, text) => user.answerDialog(id, dialogId, accept, text ?? undefined));
  handle('browser:certificate', user.chooseCertificate);
  handle('browser:sign-in', user.signIn);
  handle('browser:sign-in-hosts', user.signInHosts);
  handle('browser:sign-in-host-add', user.addSignInHost);
  handle('browser:sign-in-host-remove', user.removeSignInHost);
  handle('browser:take-over', user.takeOver);
  handle('browser:start-teaching', user.startTeaching);
  handle('browser:confirm-teaching-step', user.confirmTeachingStep);
  handle('browser:teaching-action', user.teachingAction);
  handle('browser:preview-teaching', user.previewTeaching);
  handle('browser:save-teaching', user.saveTeaching);
  handle('browser:try-teaching', user.tryTeaching);
  handle('browser:hand-back', user.handBack);
  handle('browser:history', (query, limit, chatId) => user.history({ query, limit, chatId }));
  handle('browser:history-clear', user.clearHistory);
  handle('browser:clear-data', user.clearData);
  handle('browser:clear-on-quit', user.clearOnQuit);
  handle('browser:set-clear-on-quit', user.setClearOnQuit);
  handle('browser:show-download', user.showDownload);
  handle('browser:cancel-download', user.cancelDownload);
  handle('browser:bookmark-add', user.addBookmark);
  handle('browser:bookmark-remove', user.removeBookmark);
  handle('browser:bookmark-open', user.openBookmark);
  handle('browser:bookmark-update', (id, { title, note, folder }) => user.updateBookmark(id, { title, note, folder }));
  handle('browser:bookmark-import', user.importBookmarks);
}

// Memory, schedule, skills, permissions, folders and diagnostics: shared
// by every chat.
function installDataHandlers(scheduler) {
  // Packs go to ~/.edith/debug like automatic ones; the path is reported
  // in Activity instead of interrupting with a save dialog.
  handle('debug', async () => {
    const path = saveDebugPack(await collectDebugPack());
    globalActivity(`Debug pack saved: ${path}`);
    return path;
  });
  // Only Gizmo's own folders can be opened, by name.
  const openFolder = async (name, botId = null) => {
    const folder = data.desktopFolder(name, botId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const problem = await shell.openPath(folder);
    if (problem) throw new Error(problem);
    return true;
  };
  handle('open-folder', openFolder);
  // Links in replies open in the system browser; only web and mail links.
  handle('open-external', async url => {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('Invalid link.'); }
    if (typeof url !== 'string' || url.length > 2048 || !['http:', 'https:', 'mailto:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('Only web and mail links can be opened.');
    }
    await shell.openExternal(parsed.href);
    return true;
  });
  // Help: the manual's topics (with a search), and one topic by a name from
  // that list. Only the program's own docs folder is read (src/help-topics.js).
  handle('help:topics', (query = '') => {
    if (typeof query !== 'string' || query.length > MAX_HELP_QUERY_CHARS) throw new Error('Invalid help search.');
    return helpTopics(query);
  });
  handle('help:topic', id => helpTopic(id));
  handle('overview', () => data.overviewView());
  handle('library-counts', () => data.libraryCounts());
  handle('usage-report', period => data.usageReportView(period));
  const csvFilters = [{ name: 'CSV', extensions: ['csv'] }];
  const trackers = createTrackerLibrary({
    chooseCsv: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Review a CSV for a tracker', filters: csvFilters, properties: ['openFile'],
      });
      return canceled ? null : filePaths[0];
    },
    chooseExport: async ({ name, count }) => {
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        title: `Export all ${count} rows of “${name}” to a new CSV`, filters: csvFilters, defaultPath: 'Tracker.csv',
      });
      return canceled ? null : filePath;
    },
  });
  handle('trackers:list', data.forBot(trackers.list));
  handle('trackers:read', data.forBot(trackers.read));
  handle('trackers:choose', data.forBot(trackers.choose));
  handle('trackers:create', data.forBot(trackers.create));
  handle('trackers:change', data.forBot(trackers.change));
  handle('trackers:export', data.forBot(trackers.exportCsv));
  handle('memories', data.forBot(data.memoriesView));
  handle('memory-related', data.forBot(data.relatedMemories));
  handle('memory-save', data.forBot(data.saveMemoryFromDesktop));
  handle('memory-recall', data.forBot(data.recallFromDesktop));
  handle('memory-delete', data.forBot((name, revision) => data.deleteMemoryFromDesktop(name, undefined, revision)));
  handle('memory-conflicts', data.forBot(data.memoryConflictsView));
  handle('memory-sources', data.forBot(data.memorySourceStates));
  handle('memory-source-reveal', data.forBot(async name => { shell.showItemInFolder(await data.memorySourceFile(name)); return true; }));
  handle('memory-confirm', data.forBot(data.confirmMemoryFromDesktop));
  handle('memory-keep-both', data.forBot(data.keepMemoriesFromDesktop));
  handle('memory-undo', data.forBot(data.undoLearnedMemoryFromDesktop));
  async function chooseEventFolder() {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: 'Choose a folder to watch', properties: ['openDirectory'],
    });
    return canceled ? null : filePaths[0];
  }
  installAutomationHandlers({ handle, chats, specialties, onBotDeleted, clearBotProfile: id => browser.clearBotProfile(id), openWorkingFolder, chooseEventFolder, reviewMissed, withBackground,
    runWaiting: () => { scheduler.tick().catch(error => recordDiagnostic('scheduled_run_wait_failed', { phase: 'desktop', error })); } });
  handle('skills', data.forBot(data.skillsView));
  handle('optional-skills', data.forBot(data.optionalSkills));
  handle('optional-skill-set', data.forBot(data.changeOptionalSkill));
  const pstack = createPstackImporter();
  handle('pstack-catalog', () => pstackCatalog());
  handle('pstack-preview', data.forBot(pstack.preview));
  handle('pstack-install', data.forBot(pstack.install));
  // Learning loop: suggestions, history, undo/restore, mode. See learning-data.js.
  handle('learning', data.forBot(learning.learningView));
  handle('group-duties', data.forBot(groupDuties));
  handle('forget-group-duties', data.forBot(forgetGroupDuties));
  handle('group-workflows', data.forBot(workflowSettings));
  handle('manage-procedure', data.forBot(manageProcedure));
  handle('legacy-roles', legacyRoles);
  handle('forget-legacy-roles', forgetLegacyRoles);
  handle('learning-history', data.forBot(learning.historyView));
  handle('learning-undo', data.forBot(learning.undoFromDesktop));
  handle('learning-restore', data.forBot(learning.restoreVersionFromDesktop));
  handle('learning-archive', data.forBot(learning.archiveFromDesktop));
  handle('learning-unarchive', data.forBot(learning.unarchiveFromDesktop));
  handle('learning-suggestion', data.forBot(learning.suggestionFromDesktop));
  handle('learning-source', data.forBot(learning.sourceFromDesktop));
  handle('learning-edit', data.forBot(learning.editFromDesktop));
  handle('permissions', () => data.permissionsView());
  handle('permission-add', rule => data.addPermissionFromDesktop(rule));
  handle('permission-remove', (index, id) => data.removePermissionFromDesktop(index, id));
  handle('permission-revoke', (scope, bot, id) => data.removeScopedPermission(scope, bot, id));
  handle('permission-move', (index, direction, id) => data.movePermissionFromDesktop(index, direction, id));
  handle('diagnostics', () => data.diagnosticsView());
  handle('browser-folder-access', () => browserFolderAccess(BROWSER_PROFILE_DIR));
  // An error the window caught: names and bundle positions only, checked
  // again here, saved as a renderer_error incident (./renderer-errors.js).
  const rendererReports = createReportGate();
  handle('renderer-error', report => {
    const checked = checkRendererError(report);
    if (!checked) throw new Error('Invalid error report.');
    if (!rendererReports()) return false;
    reportIncident('renderer_error', { error: rendererIncidentError(checked), phase: 'desktop' });
    return true;
  });
  // A listed pack, by name: its plain-text summary or its file's text.
  handle('debug-pack', (name, view) => savedDebugPackText(name, view));
  // "Gizmo closed unexpectedly" (./unclean-exit.js): the notice, until
  // it is closed. Details opens its pack through debug-pack.
  handle('unclean-exit', () => uncleanNotice);
  handle('unclean-exit-dismiss', () => {
    if (uncleanNotice) recordDiagnostic('previous_run_notice', { outcome: 'dismissed' });
    uncleanNotice = null;
    return true;
  });
  // Settings, Custom tools: a plain view of ~/.edith/tools.
  handle('custom-tools', () => data.customToolsSettingsView());
  transfers = createDesktopTransfers({
    choose: async kind => {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, kind === 'export'
        ? { title: 'Choose where to save the export', buttonLabel: 'Export here', properties: ['openDirectory', 'createDirectory'] }
        : { title: 'Choose a Gizmo export', properties: ['openDirectory'] });
      return canceled ? null : filePaths[0];
    },
    confirm: async options => (await dialog.showMessageBox(window, options)).response === 1,
    checkReady: () => {
      if (closing || relaunchRequested || stopEverything || window.isDestroyed()) throw new Error('Gizmo is closing.');
      if (!readEnv(process.env, 'NODE')) throw new Error('This copy cannot restart itself. Use the terminal command below.');
      if (chats.anyWorking() || scheduler.runInFlight) throw new Error('Finish or stop ongoing work before importing.');
    },
    restart: () => restartFromWindow(scheduler, null, () => restartIntoUpdate(scheduler)),
  });
  handle('data-export', transfers.save);
  handle('data-import-preview', transfers.preview);
  handle('data-import', transfers.apply);
  // Subagent overrides apply from each chat's next model round.
  // A personal subagent's access can depend on a custom tool it lists.
  handle('subagents', async () => subagents.subagentsView(undefined, await data.loadedCustomToolDefinitions()));
  handle('subagents-save', async settings => subagents.saveSubagentsFromDesktop(settings, undefined, await data.loadedCustomToolDefinitions()));
  handle('subagent-create', async fields => subagents.createSubagentFromDesktop(fields, undefined, await data.loadedCustomToolDefinitions()));
  handle('subagent-delete', async name => subagents.deleteSubagentFromDesktop(name, undefined, await data.loadedCustomToolDefinitions()));
}

// Text size (Ctrl+= / Ctrl+- / Ctrl+0, and Settings, General, Appearance):
// the window's zoom level, remembered in desktop-zoom.json (the same file
// and format 6.4 reads), set as the window's first zoom factor and applied
// again whenever the page loads.
const textZoom = createZoomStore(join(CONFIG_DIR, 'desktop-zoom.json'));
const showZoom = level => { window.webContents.setZoomLevel(level); return textSizeView(level); };
const saveTextSize = size => showZoom(textZoom.save(textSizeLevel(size)));
function installZoomHandlers() {
  window.webContents.on('did-finish-load', () => { if (!window.isDestroyed()) window.webContents.setZoomLevel(textZoom.level()); });
  handle('zoom', direction => {
    if (!['in', 'out', 'reset'].includes(direction)) throw new Error('Invalid text size change.');
    return showZoom(textZoom.save(nextZoomLevel(window.webContents.getZoomLevel(), direction)));
  });
  handle('text-size:get', () => textSizeView(textZoom.level()));
  handle('text-size:set', size => saveTextSize(size));
}

// What the tools about Gizmo itself ask of the app (src/self/host.js, #1540).
function installGizmoHost() {
  setGizmoHost({
    update: () => updates.view(),
    openSettings(chatId, { tab, anchor }) {
      const reason = chats.interruption(chatId);
      if (reason) return { opened: false, reason };
      sendEvent({ type: 'open-settings', id: chatId, tab, anchor });
      return { opened: true };
    },
    settings: createSettingChanges({ preferences, readConfig: readSavedConfig, textZoom, savePreferences, saveSettings, saveTextSize,
      changed: () => sendEvent({ type: 'settings-changed' }) }),
    conversations: createConversationOrganizer({ chats, show: id => sendEvent({ type: 'show-chat', id }) }),
  });
  onQuit(() => setGizmoHost(null));
}

// The theme chosen in Settings (System, Light or Dark), and the window's
// background to match it.
function showTheme(theme) {
  applyTheme(nativeTheme, theme);
  if (window && !window.isDestroyed()) window.setBackgroundColor(windowBackground(nativeTheme));
}

// Right-click in the app's own page (Gizmo's browser pages are other
// contents and keep their rules): copy, paste, spelling suggestions and Copy
// link address (src/desktop/context-menu.js). Nothing in it navigates.
function installContextMenu() {
  window.webContents.on('context-menu', (_event, params) => {
    const template = contextMenuTemplate(params, {
      replaceMisspelling: word => window.webContents.replaceMisspelling(word),
      addToDictionary: word => window.webContents.session.addWordToSpellCheckerDictionary(word),
      copyText: text => clipboard.writeText(text),
    });
    if (template.length) Menu.buildFromTemplate(template).popup({ window });
  });
}

// Linux: the menu entry scripts/install-orion.sh made shows Gizmo's name
// and icon (an entry from before the rename said EDITH). Best effort.
function refreshLinuxMenuEntry() {
  const applications = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'applications');
  const icon = stableIconPath({ configDir: CONFIG_DIR, source: ICON_PNG, name: STABLE_PNG_NAME });
  if (refreshMenuEntry({ path: join(applications, 'edith.desktop'), launcherRoot: installRoot(PACKAGE_ROOT), icon })) {
    recordDiagnostic('desktop_identity', { outcome: 'menu_entry_updated' });
  }
}

// Add the terminal command only where a previous installer put one.
function refreshCommands(launcherRoot, executable) {
  const paths = terminalCommandPaths({ home: homedir() });
  if (executable) {
    for (const path of Object.values(paths)) {
      if (path && refreshTerminalCommand({ path, launcherRoot, executable })) recordDiagnostic('desktop_identity', { outcome: 'terminal_command_updated' });
    }
  }
  const text = executable ? terminalCommandText({ executable, launcherRoot }) : null;
  if (addGizmoCommand({ paths, launcherRoot, text })) recordDiagnostic('desktop_identity', { outcome: 'terminal_command_added' });
}

// Keep the existing Windows notification ID, taskbar pins and launchers.
function installAppIdentity() {
  const launcherRoot = installRoot(PACKAGE_ROOT);
  if (process.platform === 'linux') refreshLinuxMenuEntry();
  if (process.platform !== 'win32') return refreshCommands(launcherRoot);
  const icon = stableIconPath({ configDir: CONFIG_DIR });
  const node = readEnv(process.env, 'NODE');
  try {
    window.setAppDetails({ appId: APP_USER_MODEL_ID, ...(icon ? { appIconPath: icon, appIconIndex: 0 } : {}),
      ...(node ? { relaunchCommand: relaunchCommandLine({ node, root: launcherRoot }), relaunchDisplayName: 'Gizmo' } : {}) });
  } catch (error) { recordDiagnostic('desktop_identity_failed', { phase: 'app_details', error }); }
  const roaming = process.env.APPDATA ? join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null;
  const common = process.env.ProgramData ? join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null;
  const pinned = process.env.APPDATA ? join(process.env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar') : null;
  // The runtime this desktop runs on, which runs the launcher from now on.
  const launcher = isElectronExecutable(process.execPath) ? process.execPath : null;
  try {
    const startMenu = roaming ? [roaming] : [];
    const folders = [app.getPath('desktop'), ...startMenu];
    const { registered, updated } = refreshShortcuts({ shell, folders, startMenuFolders: startMenu,
      otherFolders: common ? [common] : [], pinFolders: pinned ? [pinned] : [], launcherRoot, icon, launcher });
    nativeNotifications = registered;
    // The .cmd launchers the installer wrote where it could not make a shortcut.
    const launchers = launcher ? refreshLauncherCommands({ folders, launcherRoot, executable: launcher }) : 0;
    recordDiagnostic('desktop_identity', { outcome: registered ? 'registered' : 'unregistered', count: updated + launchers });
  } catch (error) { recordDiagnostic('desktop_identity_failed', { phase: 'shortcuts', error }); }
  if (launcher) refreshCommands(launcherRoot, launcher);
}

// An explicit Quit can interrupt a scheduled run even if no chat is working.
// The hidden window cannot parent a dialog when the tray menu is open.
let confirmingQuit = false;
const CHAT_SAVE_FAILED = 'Gizmo couldn’t save all your open chats.';
async function askAboutQuit(options) {
  if (confirmingQuit) return {};
  confirmingQuit = true;
  try {
    return await (inTray ? dialog.showMessageBox(options) : dialog.showMessageBox(window, options));
  } finally { confirmingQuit = false; }
}

// Only runs still active need permission to stop. A replacement can
// leave the count unchanged while a native question is on screen.
function newScheduledRunSince(shown) {
  return scheduler.runTokens.some(token => !shown.includes(token));
}

function stayOpenForNewTask() {
  dialog.showErrorBox('Gizmo stayed open', 'A new task started. Review the work in progress before quitting again.');
  return false;
}

async function confirmQuit() {
  const scheduled = scheduler.runTokens;
  const options = quitPromptOptions(chats.runningTasks().length, scheduled.length);
  if ((await askAboutQuit(options)).response !== 0) return false;
  if (newScheduledRunSince(scheduled)) return stayOpenForNewTask();
  return true;
}

// Only a person quitting can choose to lose unsaved work. Keep the
// scheduler, recovery ownership and window intact throughout retries.
async function retryFinalSave() {
  const running = new Set(chats.runningTasks().map(task => task.id));
  const scheduled = scheduler.runTokens;
  for (;;) {
    const { response } = await askAboutQuit({
      type: 'warning', title: 'Gizmo', message: CHAT_SAVE_FAILED,
      detail: 'Retry saving, or cancel to keep working. If you quit without saving, you may lose recent messages and changes to your chat list.',
      buttons: ['Retry', 'Cancel', 'Quit without saving'], defaultId: 0, cancelId: 1, noLink: true,
    });
    if (response !== 0 && response !== 2) return false;
    if (closing || stopEverything || relaunchRequested || transfers.pending || transfers.busy || window.isDestroyed()) return false;
    // The previous choice to stop work cannot apply to a newly started task.
    if (newScheduledRunSince(scheduled) || chats.runningTasks().some(task => !running.has(task.id))) return stayOpenForNewTask();
    if (response === 2 || chats.prepareQuit()) return true;
  }
}

// Closing the window normally lets a scheduled run finish. The saved
// preference is about chats, so it alone must never stop a scheduled run.
// Resolves "background", "stop" or null (cancelled).
async function closeChoice() {
  if (stopEverything) return 'stop';
  if (confirmingQuit) return null;
  if (relaunchRequested) return 'background';
  if (quitRequests.asked() && scheduler.runInFlight) return await confirmQuit() ? 'stop' : null;
  if (!chats.anyTaskRunning()) return 'background';
  let saved = 'ask';
  try { saved = onCloseSetting(readSavedConfig()); } catch { /* ask */ }
  if (saved !== 'ask' && !(saved === 'stop' && scheduler.runInFlight)) return saved;
  // A quit from the Dock while in the tray: the question needs the window.
  if (inTray) bringWindowForward();
  if (window.isMinimized()) window.restore();
  const scheduled = scheduler.runTokens;
  const place = TRAY && !quitRequests.asked() ? trayPlace() : null;
  const options = closePromptOptions(chats.runningTasks(), { trayPlace: place, runInFlight: scheduled.length });
  const { choice, remember } = closePromptAnswer(await askAboutQuit(options));
  // A scheduled run could have started while the chat question was open.
  if (choice === 'stop' && newScheduledRunSince(scheduled) && !await confirmQuit()) return null;
  // Saved without holding up the window on another process's lock (#915).
  if (remember) saveConfigAsync({ ON_CLOSE: remember }).catch(() => { /* asks again next time */ });
  recordDiagnostic('desktop_close_choice', { outcome: choice ?? 'cancel', mode: remember ? 'remembered' : 'once' });
  return choice;
}

// The page that placed the Browser and Artifacts panels is gone, and its
// replacement starts with them closed: take their native views out (#500).
function hideNativePanels() {
  try { browser?.user.setBounds(null); } catch { /* not created yet */ }
  try { artifacts?.user.setBounds(null); artifacts?.user.clear(); } catch { /* not created yet */ }
}

// Whether a scheduled task or bot will run by itself. An unreadable schedule
// runs nothing, so it keeps nothing in the tray.
function scheduledWorkExists() {
  try { return hasScheduledWork(readJobs()); } catch { return false; }
}

// Hides the window in the tray (closing it while Gizmo has work, or a
// hidden start). Its chats, the scheduler, the browser and the updater go on
// here. Meanwhile this process holds the background scheduler's place
// (src/scheduler-daemon.js, #769's atomic claim), so the Node scheduler an
// older sign-in entry starts exits at once; the scheduler lock decides who
// runs tasks either way. explain: the window was closed, and the first such
// close says where Gizmo went.
function enterTray({ explain = false } = {}) {
  inTray = true;
  hostCheck?.reset();
  // Hiding the window leaves the composer mounted. End live dictation as
  // closing it would, without interrupting a requested model download.
  if (explain) sendEvent({ type: 'dictation-stop' });
  if (window && !window.isDestroyed()) window.hide();
  app.dock?.hide();
  trayIcon?.show();
  resident.take();
  if (explain && firstCloseToTray()) trayIcon?.explain(trayExplanation());
  recordDiagnostic('desktop_tray', { outcome: explain ? 'closed' : 'started' });
}

// "Pause scheduling" in the tray menu is Settings' Scheduled tasks switch.
const schedulingPaused = () => readTunables().tunables.schedulerEnabled === false;

// The tray can resume with the main window hidden. Do not attach a
// native question to an invisible parent or send source data over IPC.
function reviewMissed(preview) {
  return reviewMissedItems(preview, options => inTray ? dialog.showMessageBox(options) : dialog.showMessageBox(window, options));
}

// The tray icon, its menu and the hidden host's check (./tray-host.js).
function installTrayHost(scheduler) {
  trayIcon = createTrayIcon({ electron: { Tray, Menu, nativeImage }, iconPath: appIcon, open: bringWindowForward,
    notify: ({ title, body }) => raiseNotification({ title, body, chatId: null }),
    menu: () => trayMenuTemplate({ paused: schedulingPaused(), runsDisabled: machinePolicy().disableScheduledRuns,
      open: bringWindowForward, togglePause: () => { togglePause().catch(() => {}); }, quit: () => { quitFromTray().catch(() => {}); } }) });
  async function togglePause() {
    try {
      const resume = schedulingPaused();
      await saveConfigAsync({ SCHEDULER_ENABLED: resume ? '1' : '0' }, { reviewMissed });
      if (!resume) trayIcon.explain({ title: 'Scheduling paused',
        content: 'Running tasks can finish. Resume skips missed runs and events unless you include them. Reply watches keep their deadlines.' });
    } catch (error) {
      recordDiagnostic('desktop_tray_failed', { phase: 'desktop', error });
      trayIcon.explain({ title: 'Scheduling could not be changed', content: 'Check your triggers in Tasks and try again.' });
    }
    trayIcon.refresh();
    sendEvent({ type: 'schedule-changed' });
  }
  // Quit stops every chat and a run in progress. Cancel leaves the host,
  // scheduler and tray claim intact.
  async function quitFromTray({ ask = true } = {}) {
    if (closing || stopEverything || confirmingQuit || relaunchRequested) return;
    if (ask && (scheduler.runInFlight || chats.anyTaskRunning()) && !await confirmQuit()) return;
    if (closing || stopEverything || relaunchRequested) return;
    if (!chats.prepareQuit()) {
      if (!ask) { hostCheck.reset(); return; }
      if (!await retryFinalSave()) return;
    }
    stopEverything = true;
    recordDiagnostic('desktop_tray', { outcome: ask ? 'quit' : 'idle_quit' });
    scheduler.stop({ endRun: true });
    await scheduler.idle({ timeoutMs: 10_000 });
    await resident.release();
    if (window && !window.isDestroyed()) window.close();
  }
  // Hidden with nothing working: restart into a staged update through the
  // same path as Restart to update (the launcher and its boot guard start
  // the active release), hidden; or quit when nothing keeps Gizmo here.
  // Never while the window is shown.
  hostCheck = createHostCheck({
    hidden: () => inTray && !closing && !stopEverything && !confirmingQuit,
    chatsWorking: () => chats.anyWorking(),
    runInFlight: () => scheduler.running,
    updateReady: () => Boolean(updates?.view().ready),
    scheduledWork: scheduledWorkExists,
    residentByChoice: () => RESIDENT_BY_CHOICE,
    requestRestart: request => sendEvent({ type: 'tray-restart', request }),
    restart: () => {
      relaunchHidden = true;
      recordDiagnostic('desktop_tray', { outcome: 'idle_restart' });
      try { updates.restart(); } catch (error) { relaunchHidden = false; hostCheck.reset(); recordDiagnostic('desktop_tray_failed', { phase: 'update', error }); }
    },
    quit: () => { quitFromTray({ ask: false }).catch(() => {}); },
  });
  const checking = setInterval(() => hostCheck.check(), HOST_CHECK_MS);
  checking.unref?.();
  onQuit(() => { clearInterval(checking); trayIcon.destroy(); resident.release(); });
  if (STARTED_HIDDEN && !openedDuringStartup) enterTray();
}

app.whenReady().then(async () => {
  if (!primaryInstance) return;
  // A manual launch can ask for the window while the settings are read.
  // Only a sign-in we actually skip gives back its startup attempt.
  if (STARTED_HIDDEN && await signInStart.shouldSkipSignIn() && !openedDuringStartup) {
    closeLaunch('desktop', { ...LAUNCHED_RELEASE, skipped: true });
    return exitApp(0);
  }
  // Written once, before anything makes this install look used (setup, a
  // conversation): whether a new install shows usage figures (./preferences.js).
  await preferences.ensure().catch(error => recordDiagnostic('store_write_failed', { store: 'desktop-preferences', error }));
  // The clipboard tools use Electron's clipboard, which only this process has.
  useClipboard(clipboard);
  // So does the Recycle Bin or Trash that delete_path moves things to.
  useTrash(shell);
  Menu.setApplicationMenu(null);
  app.dock?.setIcon(appIcon);
  // The theme and text size chosen in Settings, General, from the first frame
  // (the splash too).
  try { applyTheme(nativeTheme, preferences.read().theme); } catch { /* follows the system */ }
  nativeTheme.on('updated', () => { if (window && !window.isDestroyed()) window.setBackgroundColor(windowBackground(nativeTheme)); });
  // The size and place it had when it last closed, if still on a display.
  const windowState = createWindowStateStore(join(CONFIG_DIR, 'desktop-window.json'));
  const { maximized, ...placement } = windowState.load(screen.getAllDisplays());
  window = new BrowserWindow({
    ...placement, minWidth: 480, minHeight: 480, title: 'Gizmo',
    backgroundColor: windowBackground(nativeTheme), show: false, icon: appIcon,
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false, zoomFactor: 1.2 ** textZoom.level() },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // A crashed renderer leaves a dead window: reload it, and 'ready' plus each
  // chat's replay buffer restore the view in the new page. The third crash
  // in a minute shows the crash page instead, so a crash loop cannot spin;
  // its Reload starts counting again.
  const recentCrashes = [];
  const reloadPage = () => {
    hideNativePanels();
    window.loadURL(page).catch(error => reportIncident('renderer_reload_failed', { error, phase: 'desktop' }));
  };
  window.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return;
    clearTimeout(rendererHealthTimer);
    rendererHealthTimer = null;
    const saved = reportIncident('renderer_gone', { error: details.reason, phase: 'desktop' });
    pruneDumpsSoon();
    if (closing || window.isDestroyed()) return;
    if (!crashLoop(recentCrashes)) { reloadPage(); return; }
    hideNativePanels();
    recordDiagnostic('renderer_crash_loop', { phase: 'desktop', count: recentCrashes.length });
    // The newest pack, also when this crash's was not saved (one a minute).
    let pack = saved;
    try { pack ??= listDebugPacks()[0]?.path ?? null; } catch { /* none to name */ }
    window.loadURL(`${crashPage}${pack ? `?pack=${encodeURIComponent(pack)}` : ''}`)
      .catch(error => reportIncident('renderer_reload_failed', { error, phase: 'desktop' }));
  });
  // Nothing navigates the window, apart from the crash page's two links.
  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    const action = crashPageAction(url, window.webContents.getURL(), crashPage);
    if (action) recordDiagnostic('renderer_crash_page', { outcome: action });
    if (action === 'reload') { recentCrashes.length = 0; reloadPage(); }
    else if (action === 'quit') {
      if (scheduler?.runInFlight) app.quit(); // Let the user cancel before stopping this run.
      else quitGracefully();
    }
  });
  // Only the microphone, for dictation; every other permission is refused.
  const permissions = microphonePermissions({ contents: () => window?.webContents, page,
    allowed: () => !inTray && !closing && Boolean(dictation?.installed()) });
  window.webContents.session.setPermissionRequestHandler(permissions.request);
  window.webContents.session.setPermissionCheckHandler(permissions.check);
  window.on('focus', () => { window.flashFrame(false); attention.focused(); chats?.windowShown(); });
  // Only the visible chat can accept a suggestion to finish.
  for (const name of ['show', 'restore']) window.on(name, () => chats?.windowShown());
  // A sign-in start can quit from the tray without ever restoring the
  // saved placement. Don't replace it with the hidden window's bounds.
  window.once('show', () => {
    windowState.track(window);
    window.on('close', () => windowState.saveNow(window));
  });
  // Windows is ending the session: nothing can finish in the background.
  // Windows may end the process before it quits: a shutdown or sign-out is
  // not an unexpected close, so the launch record says closed now.
  // Website sign-ins set to go at quit are cleared as far as Windows gives
  // time, and before the browser is next used in any case (#1607).
  window.on('session-end', () => { stopEverything = true; sessionEnd.begin(); closeLaunchRecord(); browser?.quit(); });
  // The same on Linux and macOS, where the system announces a shutdown.
  powerMonitor.on('shutdown', () => { sessionEnd.begin(); closeLaunchRecord(); });
  // The page starts loading now (#537). Everything it can ask for is
  // registered below in this same tick, before any request of it arrives;
  // the load is awaited at the end.
  const loaded = window.loadURL(page);
  loaded.catch(() => {}); // Reported where it is awaited, or by the start's own failure.
  // The run before this one, when it ended without a clean quit: taken from
  // the launch record once, now that it can be reported. Whether chats were
  // open then is read before the chat manager opens them again.
  const uncleanExit = takeUncleanExit('desktop', LAUNCHED_RELEASE);
  const hadOpenChats = Boolean(uncleanExit) && (() => { try { return (createChatListStore(OPEN_CHATS_PATH).load()?.chats.length ?? 0) > 0; } catch { return false; } })();
  chats = createChats();
  if (uncleanExit) uncleanNotice = reportUncleanExit(uncleanExit, { restored: hadOpenChats });
  // A run this app starts may use its browser (src/browser/run-channel.js).
  const runJob = (job, options) => spawnJobProcess(job, { ...options,
    serve: options.automatic ? null : browserRunServer(browserHost, bots.computerFor(ownerOf(job))) });
  function scheduleEvent({ type, job, result, removed, automatic, automaticKey, delayText = '' }) {
    if (type === 'started') outreach?.cancel();
    const label = automatic ? "Automatic work" : "Scheduled task";
    globalActivity((type === 'started' ? `${label} started: ${job.name}` : `${label} ${job.name}: ${result.outcome}`) + delayText);
    sendEvent({ type: 'schedule-changed' });
    // Scheduled output lives with its task. Never inject it into an idle
    // or busy chat, including when the scheduler failed to save the file.
    if (type === 'finished' && !removed && !result.quiet && !hasTaskThread(job)) {
      chats.botRunFinished(job.id, {
        outcome: result.outcome, report: result.reply || result.error, recorded: Boolean(result.runRecord),
        ...(automatic && { automatic: automaticKey ?? null }) });
    }
  }
  // A run that needs the model waits for the network after sleep (#777).
  scheduler = startScheduler({ notify: notifyRun, ownerNotifies: true, role: 'desktop', runJob,
    onCheck: () => sendEvent({ type: 'schedule-changed' }),
    networkReady: providerReachable, signInNotice, onEvent: scheduleEvent, onRunStateChange: () => power?.notifyBusyChanged() });
  onQuit(() => scheduler.stop());
  outreach = startBotOutreach({
    runMission: scheduler.startMission,
    chats, preferences, available: () => !closing && !inBackground && !scheduler.runInFlight,
    notify(notice) {
      // Keep the context in the conversation and quiet overnight.
      const hour = new Date().getHours();
      if (hour >= 8 && hour < 21 && !windowInFront(window) && readTunables().tunables.notifyChats !== false) raiseNotification(notice);
    },
  });
  onQuit(() => outreach.close());
  // Waking from sleep: a run waiting for the network counts its wait from now.
  const schedulerResumed = () => scheduler.resumed();
  powerMonitor.on('resume', schedulerResumed);
  onQuit(() => powerMonitor.removeListener('resume', schedulerResumed));
  // On Linux the standalone scheduler takes over when the window closes.
  // Windows and macOS keep scheduled work in this process in the tray.
  const handOverScheduler = () => { try { signInStart.startNow(); } catch (error) { recordDiagnostic('background_scheduler_start_failed', { phase: 'desktop', error }); } };
  signInStart.repair().then(changed => {
    if (!changed) return;
    signInStatus = null;
    sendEvent({ type: 'schedule-changed' });
  }).catch(error => recordDiagnostic('sign_in_registration_failed', { phase: 'desktop', error }));
  if (TRAY) installTrayHost(scheduler);
  // Cover chat work and scheduled tasks, including work hosted in the tray.
  // An idle check for due tasks does not need a wake lock.
  power = installPowerAwareness({ powerMonitor, powerSaveBlocker,
    isBusy: () => scheduler.runInFlight || chats.anyWorking(),
    onLockChange: (locked) => globalActivity(locked
      ? 'Screen locked. Gizmo can keep working in the background.'
      : 'Screen unlocked.') });
  onQuit(() => power.dispose());
  // Stalls and process health of this process (../watchdog.js). A computer
  // waking from sleep makes every timer late: that is not a stall.
  const sleeps = [];
  for (const name of ['suspend', 'resume']) powerMonitor.on(name, () => { sleeps.push(Date.now()); if (sleeps.length > 4) sleeps.shift(); });
  const watchdog = startWatchdog({ phase: 'desktop', slept: (from, to) => sleeps.some(at => at >= from && at <= to), facts: desktopHealthFacts });
  onQuit(() => watchdog.stop());
  // The shared PowerShell parse worker (check_script, run_shell syntax checks).
  app.on('will-quit', () => disposeScriptCheck());
  installChatHandlers();
  installAttachmentHandlers();
  installSessionHandlers();
  installSettingsHandlers();
  installUpdateHandlers(scheduler);
  installConnectionHandlers();
  installDataHandlers(scheduler);
  installBrowserHandlers();
  installArtifactHandlers();
  installDictationHandlers();
  installZoomHandlers();
  installGizmoHost();
  installContextMenu();
  // Offered when a stop does not finish: release the scheduler lock and every
  // chat's checkpoint (agent.quit does that first, synchronously), then exit
  // without waiting on the stuck work.
  handle('force-quit', async () => {
    if (scheduler.runInFlight && !await confirmQuit()) return false;
    if (closing || stopEverything || relaunchRequested || confirmingQuit) return false;
    if (!chats.prepareQuit() && !await retryFinalSave()) return false;
    scheduler.stop({ endRun: true });
    closing = true;
    stopEverything = true;
    const exit = () => exitApp(0);
    Promise.allSettled([chats.quitAll({ timeoutMs: 1500 }), transfers.whenIdle(), scheduler.idle({ timeoutMs: 1500 })]).then(() => browser?.quit()).then(exit);
    return true;
  });
  // A scheduled run and any chats the user kept working (closeChoice)
  // finish without a window, then Gizmo exits. On Windows and macOS the
  // window is hidden in the tray instead while Gizmo has work (closeOutcome).
  // Opening Gizmo again shows them as finishing in the background.
  // relaunching: Restart to update starts the new release, whose window runs
  // the scheduler; the background scheduler is not started besides it (#914).
  // Restart waits for work (restartFromWindow), so this is only work
  // that started as the window closed. The new release starts
  // once it has finished, never beside this process while it still holds the
  // window's storage and the browser's profile (#998).
  const continueInBackground = ({ relaunching, trayClosed }) => {
    inBackground = true;
    scheduler.stop();
    if (!relaunching) handOverScheduler();
    // A restart holds the place for its new window until it can start.
    if (!relaunching) app.releaseSingleInstanceLock();
    // drain can finish synchronously with no busy chats. Keep the owner
    // and its browser alive until the current run has reported and released
    // the lock, even if it takes longer than a normal shutdown timeout.
    const drained = Promise.withResolvers();
    const count = chats.drain({ onDone: drained.resolve });
    Promise.all([drained.promise, scheduler.idle({ timeoutMs: null }), trayClosed]).then(async () => {
      await browser.quit();
      if (relaunching) {
        artifacts.dispose();
        startNewWindow();
      }
      app.quit();
    });
    recordDiagnostic('desktop_background', { count });
    // Pages nobody can see any more: the user's close, Gizmo's go quiet.
    browser.continueWithoutWindow();
    window.destroy();
  };
  let choosing = false, closingAfterTransfer = false;
  window.on('close', event => {
    // Only the shutdown path may destroy the window. A repeated close
    // must not interrupt saving chats, releasing locks or a transfer.
    event.preventDefault();
    if (closing || (savingRestartDraft && !stopEverything)) return;
    // Wait for file copies and cleanup even on Quit. A confirmed import
    // deliberately closes the window from inside apply(), before it returns.
    if (transfers.busy && !transfers.pending) {
      if (closingAfterTransfer) return;
      closingAfterTransfer = true;
      sendEvent({ type: 'transfer-closing' });
      transfers.whenIdle().then(() => {
        closingAfterTransfer = false;
        if (!closing && !window.isDestroyed()) window.close();
      });
      return;
    }
    // A quit (Ctrl+C, the launcher) does not wait for an open question.
    if (stopEverything) { closeWindow('stop'); return; }
    if (choosing) return;
    choosing = true;
    closeChoice().then(choice => {
      if (!choice) quitRequests.reset();
      if (choice && !closing && !window.isDestroyed()) return closeWindow(choice);
    }).catch(error => {
      quitRequests.reset();
      recordDiagnostic('desktop_close_failed', { error });
      globalActivity('Gizmo could not ask how to close. The window stayed open.', 'error');
    }).finally(() => { choosing = false; });
  });
  // choice: "background" keeps chats with a task working without the
  // window (in the tray where there is one); "stop" stops them and quits.
  const closeWindow = async choice => {
    // Only a task goes on without the window; an open picker or setup prompt does not.
    const outcome = closeOutcome({ tray: TRAY && !quitRequests.asked(), choice: stopEverything ? 'stop' : choice, relaunching: relaunchRequested,
      tasksRunning: chats.anyTaskRunning(), runInFlight: scheduler.runInFlight, scheduledWork: scheduledWorkExists() });
    if (outcome === 'tray') {
      try { chats.windowLeft(); } catch { /* best effort */ }
      enterTray({ explain: true });
      return;
    }
    if (!stopEverything && !chats.prepareQuit()) {
      if (relaunchRequested || transfers.pending) {
        relaunchRequested = relaunchHidden = false;
        hostCheck?.reset();
        if (transfers.pending) await transfers.finish(false).catch(() => {});
        if (!inTray) dialog.showErrorBox('Gizmo stayed open', CHAT_SAVE_FAILED + ' Try restarting again.');
        quitRequests.reset();
        return;
      }
      if (!await retryFinalSave()) { quitRequests.reset(); return; }
    }
    closing = true;
    clearInterval(autoDoneTimer);
    if (choice === 'stop') stopEverything = true;
    const relaunching = relaunchPending();
    // Closed while hidden in the tray (a quit from outside the window): the
    // icon and the background scheduler's place go now (#914).
    const trayClosed = closeTray();
    updates.dispose();
    // The composer is going away, even if chats continue in this process.
    dictation.dispose();
    if (outcome === 'background') {
      if (transfers.pending) transfers.finish(false).catch(error => dialog.showErrorBox('Import cancelled', error.message));
      continueInBackground({ relaunching, trayClosed });
      return;
    }
    // Restart to update starts the new release only once this one has let go
    // of what the two would share: its chats, the scheduler lock, the
    // background scheduler's place and the browser profile (#914). The
    // browser's hidden window goes first, so closing this one ends Gizmo.
    const finish = async chatsClosed => {
      let launch = false;
      try {
        const idle = (relaunching || stopEverything) && await scheduler.idle({ timeoutMs: 10_000 });
        await trayClosed;
        await browser.quit();
        artifacts.dispose();
        const ready = idle && chatsClosed === true && !stopEverything;
        launch = relaunching && ready;
        if (transfers.pending) {
          flushLedger();
          const result = await transfers.finish(ready, app.getAppMetrics().map(item => item.pid));
          if (result) await dialog.showMessageBox(window, result);
        }
        if (relaunching && !ready && !stopEverything) throw new Error('Gizmo could not finish closing your chats or scheduled work. Open Gizmo again to continue.');
      } catch (error) {
        if (error.incomplete) launch = false;
        if (transfers.pending || relaunching) dialog.showErrorBox('Gizmo could not finish restarting', error.message);
      } finally {
        if (launch) startNewWindow();
        if (!window.isDestroyed()) window.destroy();
      }
    };
    scheduler.stop({ endRun: stopEverything });
    if (!relaunching) handOverScheduler();
    chats.quitAll({ timeoutMs: 15_000 }).then(finish, finish).catch(() => {});
  };
  app.on('window-all-closed', () => { if (!inBackground) app.quit(); });
  window.once('ready-to-show', () => {
    if (closing || window.isDestroyed()) return;
    // Started in the tray: shown, as it was, when the user opens it.
    if (inTray) { restoreMaximized = maximized; return; }
    if (maximized) window.maximize();
    window.show();
    markLaunch('window_shown');
  });
  // Destroying a window before its first load finishes can reject that
  // load. Let the close path finish, including any work it is keeping.
  try { await loaded; } catch (error) { if (!closing) throw error; }
  if (closing || window.isDestroyed()) return;
  // Shortcuts and taskbar identity: file reads that need not hold up the page.
  installAppIdentity();
  // Leave the first renderer and chat requests a clear path through main.
  // An earlier request can still load the same SDK immediately on demand.
  const warmSdk = setTimeout(() => { loadModelSdk().catch(() => {}); }, 1000);
  warmSdk.unref?.();
  onQuit(() => clearTimeout(warmSdk));
  updates.start();
  // Periodic work of features, such as keeping the Microsoft 365 sign-in fresh.
  onQuit(startFeatureBackground());
  // Screenshot folders 6.4's computer tool may have left in the temporary folder.
  setTimeout(() => { try { pruneRetiredCuaFolders(); } catch { /* the next start tries again */ } }, 5_000).unref?.();

}).catch(error => {
  dialog.showErrorBox('Gizmo could not start', error.message);
  exitApp(1);
});
