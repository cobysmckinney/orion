// Concurrent desktop chats. Each chat owns one agent (its own conversation,
// recovery record, cancellation, usage and approvals) and one UI bridge whose
// events reach the renderer tagged with the chat's id and a per-chat sequence
// number. Independent of Electron so it can be tested with mock agents.
// The IPC protocol built on this is described in PROTOCOL.md.
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { createDesktopUI } from "./ui.js";
import { loadSession as loadSavedSession, prepareResume, sessionTitle, savedSessionInfo, updateSavedConversation, sessionExists, deleteSession as deleteSavedSession } from "../sessions.js";
import { sameFile } from "../paths.js";
import { isHomeFolder, systemFolderLabel } from "../start-folder.js";
import { restoredMessages, showHistory } from "../agent/history-view.js";
import { postedArtifact, postedLabel } from "../agent/host-posts.js";
import { clearFileChanges } from "../file-undo.js";
import { recordDiagnostic } from "../diagnostics.js";
import { parseSetting } from "../settings-registry.js";
import { CHAT_ID_PATTERN, SESSION_ID_PATTERN, BOT_ID_PATTERN } from "./ids.js";
import { CHAT_LIMIT } from "./chat-capacity.js";
import { createReplayBuffer, REPLAY_LIMITS } from "./chats/replay-buffer.js";
import { createChatListStore, validSelection, MAX_OPEN_CHATS, MAX_SAVED_CHATS, MAX_TITLE_CHARS, NEW_CHAT_TITLE } from "./chats/chat-list-store.js";
import { createBotReports } from "./chats/bot-reports.js";
import { checkReplyQuote } from "./chats/reply-quote.js";
import { draftBoard, handoffSummary } from "./chats/bot-handoffs.js";
import { createBackgroundHandoff, BACKGROUND_NOTES } from "./chats/background-handoff.js";
import { createTaskQueues } from "./chats/task-queue.js";
import { hasPendingTasks } from "../task-queue.js";
import { createModelDone } from "./chats/model-done.js";
import { bounded, quitChat } from "./chats/shared.js";
import { isFailure } from "../outcomes.js";
import { FOLLOW_UP } from "../ui-roles.js";
import { createDraftFiles } from "./chats/draft-files.js";
import { stageDesktopAttachments } from "./attachment-staging.js";
import { acceptsAttachments, MAX_TASK_TEXT_CHARS, parseInput, parseResume, TASK_BUSY } from "../message-input.js";
import { combineFollowUps } from "./task-update.js";

// The pieces that live in ./chats/ are exported from here too.
export { CHAT_ID_PATTERN, createReplayBuffer, createChatListStore, validSelection };
const BOT_CHAT_SETTLE = "This conversation stays with its bot. Switch bots to return to it later.";
const BOT_CHAT_DELETE = "This conversation stays with its bot. Open the bot settings to remove it.";
const DAY_MS = 24 * 60 * 60 * 1000;
export const BACKGROUND_PHASE = "Finishing in the background";
const STARTING = "This bot is still starting.";
const BACKGROUND_BUSY = "The bot is finishing its task in the background. Wait for it to finish or choose Stop.";
const WORKSPACE_PENDING = "Choose Continue here to use this chat in the current workspace.";
const foreignWorkspace = saved => !saved.workspace || !sameFile(saved.workspace, process.cwd());
// The system folder a saved chat worked in because Gizmo was started there
// (#1627): { folder, what, here? }, or null. One the user picked for the chat
// is their choice. here: the default folder now, when it is not the home folder.
function systemWorkspace(saved) {
  const what = saved.directory ? null : systemFolderLabel(saved.workspace);
  return what && { folder: saved.workspace, what, ...(!isHomeFolder(process.cwd()) && { here: process.cwd() }) };
}
// The most hand-back notes an idle chat keeps for the user's next message,
// and the longest one (MAX_HAND_BACK_NOTE_CHARS of src/desktop/browser-view.js,
// which this module does not import: it stays independent of Electron).
const MAX_HELD_NOTES = 5;
export const MAX_HELD_NOTE_CHARS = 500;

// MAX_WORKING_CHATS as the settings registry reads it: the default when
// missing or invalid, at most HARD_MAX_WORKING.
export function normalizeMaxWorking(value) {
  return parseSetting("MAX_WORKING_CHATS", value);
}

function newChatId() {
  return `chat-${randomBytes(6).toString("hex")}`;
}

function cleanTitle(value) {
  if (typeof value !== "string") throw new Error("Enter a title.");
  const title = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!title || title.length > MAX_TITLE_CHARS) throw new Error(`Enter a title of 1 to ${MAX_TITLE_CHARS} characters.`);
  return title;
}

async function waitUntil(condition, ms, interval = 25) {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, interval));
  return condition();
}

// options:
//   createAgent(ui, dependencies)  required (src/agent.js createAgent)
//   send(event)                    delivers an event to the renderer
//   createUI(send, onClose)        defaults to createDesktopUI
//   store                          { load(), save(data) } for the open-chat list
//   maxWorking                     number, or a function read at each submit
//                                  and after a settings change
//   agentDependencies              merged into every agent's dependencies
//   copyAttachments(input, signal) worker for a batch, before staging its result
//   confirmClear({ unsaved, queued })  asks before discarding unsaved messages or browser notes
//   onExitRequest()                /exit in any chat: close the app, or ask first;
//                                  the chat stays as it is until quitAll or drain
//   onStatus(summary)              after every chats:status event
//   onRun(event)                   a chat's task started or ended (src/desktop/attention.js):
//                                  { type: "start", chatId } or { type: "finished", chatId,
//                                  title, outcome, background, reason, covered? }; titles and
//                                  outcomes only, never conversation text
//   background                     src/desktop/background.js registry: chats
//                                  that keep working after the window closes
//   backgroundPollMs               how often background records are read
//   bots                           the user's bots (src/bots.js, src/desktop/bots-data.js):
//                                  ids() -> Set of bot ids, null while the schedule cannot be read
//                                  find(id) -> { id, name } | null
//                                  defaultFolder(id) -> the bot's working folder | null
//                                  session(id, after) -> latest session saved after the last clear | null
//                                  reports(id) -> { runs, earlier }: run reports the bot's chat is owed
//                                  post(run) -> { note, text }: a report as it is placed in the chat
//                                  reported(id, started): the chat was given that run's report
//   onChatEnd(chatId, { closed })  a chat was made Done (settled) or closed: what it
//                                  kept open for itself (its browser tabs) closes
//   resetBrowser(chatId)           a bot changed browser settings or its download folder
//   waitForDownloads(id, signal)   wait for this chat's downloads without blocking work
//   downloading(chatId)            recheck for new downloads before a switch
//   modelDone()                    whether Gizmo may suggest Finish
//                                  (Settings, General; ./chats/model-done.js)
//   onScreen()                     whether the window is in front of the user
//   browserWaiting()               ids of the chats whose browser waits on the user
//   browserHasTabs(id)             whether this chat has any tabs, even unloaded
//                                  (a hand-off, a page dialog, a certificate, or
//                                  a tab the user has taken over)
//   loadSession(id)                reads a saved session (src/sessions.js loadSession)
//   conversations                  saved conversations, grouped as History groups them
//                                  ({ id, ids }): history() those History lists
//
// Only the shown chat starts at launch. Every other chat shows its saved
// title and starts (agent.start(), then /resume of its conversation) when it
// is first shown, sent to, opened as a bot's chat or handed a task another
// process finished. Until then its summary says ready: false.
export function createChatManager(options) {
  const {
    createAgent, send, createUI = createDesktopUI, store = null, agentDependencies = {},
    onExitRequest = () => {}, confirmClear = () => false,
    onStatus = () => {}, onRun = () => {}, replayLimits = REPLAY_LIMITS, now = Date.now, defaultSelection = () => null,
    background = null, backgroundPollMs = 1500, bots = null, loadSession = loadSavedSession, conversations = { history: () => [] },
    onChatEnd = () => {}, resetBrowser = () => {}, modelDone = () => true, onScreen = () => true, browserWaiting = () => [], browserHasTabs = () => false,
    waitForDownloads = () => {}, downloading = () => false,
  } = options;
  const routeSession = loadSession === loadSavedSession ? prepareResume : loadSession;
  const chats = new Map();
  // An empty chat has no session file. End session must not bring back an
  // older task, even if the most recently cleared one has since been deleted.
  const clearedThrough = new Map();
  let activeChatId = null, configured = false, quitting = false, restored = false, lastStatusKey = "";
  // Restoring a saved session takes time. A later selection, even of the
  // current bot, should win while that work finishes in the background.
  let openingToShow = null;
  // A selection can sit behind History or a whole-window Browser or Files
  // panel. It counts as read only when the window is also in front.
  let chatInView = true, windowVisible = true;
  const chatOnScreen = () => windowVisible && chatInView && onScreen() === true;
  const visibleChatId = () => chatOnScreen() ? activeChatId : null;

  function acknowledgeVisibleChat() {
    const chat = chats.get(activeChatId);
    if (!chat?.unseen || !chatOnScreen()) return false;
    chat.unseen = false;
    return true;
  }

  // The limit is read (from ~/.edith/config, in the desktop) when a message is
  // sent and after a settings change; status events reuse that value instead
  // of reading the file for every one.
  let knownMaxWorking = null;
  const readMaxWorking = () => (knownMaxWorking = normalizeMaxWorking(typeof options.maxWorking === "function" ? options.maxWorking() : options.maxWorking));
  const maxWorking = () => knownMaxWorking ?? readMaxWorking();
  const isWorking = (chat) => Boolean(chat.agent?.busy || chat.submitting);
  const hasQueue = chat => Boolean(chat.pending?.count || chat.queueWrites || chat.claiming || chat.queuedRun);
  const hasHeldWork = (chat) => hasQueue(chat) || chat.copying > 0 || chat.staged.size > 0 || chat.heldNotes.length > 0 || chat.postingNote;
  const hasDraft = (chat) => chat.composerDraft || hasHeldWork(chat);
  const hasTabs = chat => { try { return browserHasTabs(chat.id); } catch { return true; } };
  const workingCount = () => [...chats.values()].filter(isWorking).length;
  // The chat's own listeners must not break the chat.
  const reportRun = (event) => { try { onRun(event); } catch { /* a notice is best effort */ } };
  // Content-free: an action name and counts of open and working chats.
  const recordChat = (action) => recordDiagnostic("desktop_chat", { action, count: chats.size, items: workingCount() });
  const othersWorking = (chat) => [...chats.values()].some((other) => other !== chat && isWorking(other));
  // A chat ended: its listeners must not break the settle or close.
  const endChat = (chat, closed) => { try { onChatEnd(chat.id, { closed }); } catch { /* best effort */ } };

  function get(chatId) {
    if (typeof chatId !== "string" || !CHAT_ID_PATTERN.test(chatId)) throw new Error("Invalid chat.");
    const chat = chats.get(chatId);
    if (!chat || chat.closing) throw new Error("That conversation is closed.");
    return chat;
  }

  // Opening a chat or waiting for its agent can outlive the window that
  // asked. Do not accept new work once the open-chat list has been saved.
  function getForInput(chatId) {
    if (quitting) throw new Error("Gizmo is closing.");
    return get(chatId);
  }

  // The window alone has the unsent text, files being picked and failed
  // sends. Only changes of occupancy cross IPC, never the draft itself.
  function setDraft(chatId, occupied) {
    if (typeof occupied !== "boolean") throw new Error("Invalid draft state.");
    const chat = get(chatId);
    if (chat.composerDraft !== occupied) {
      chat.composerDraft = occupied;
      emitStatus();
    }
    return occupied;
  }

  function statusOf(chat) {
    if (chat.background) return "working";
    if (chat.ui.prompting) return "awaiting_approval";
    if (isWorking(chat) || chat.starting) return "working";
    if (chat.startError) return "error";
    // Any outcome that failed or did not end properly (src/outcomes.js).
    if (chat.unseen) return chat.lastOutcome && isFailure(chat.lastOutcome) ? "error" : "done";
    return "idle";
  }

  function titleOf(chat) {
    if (chat.customTitle) return chat.title;
    // A conversation the user named (in History, or in another chat) keeps that name.
    if (chat.agent?.conversation.length && chat.agent.conversationTitle) return (chat.title = chat.agent.conversationTitle);
    const derived = chat.agent ? sessionTitle(chat.agent.conversation) : "";
    if (derived && derived !== "(no user message yet)") chat.title = derived;
    return chat.title;
  }

  function summary(chat) {
    return {
      ...handoffSummary(chat),
      id: chat.id, title: titleOf(chat), customTitle: chat.customTitle, status: statusOf(chat),
      phase: chat.background ? BACKGROUND_PHASE : chat.phase, background: Boolean(chat.background), promptKind: chat.promptKind, outcome: chat.lastOutcome, unseen: chat.unseen,
      ...(chat.pending && { pending: chat.pending }),
      ...(hasDraft(chat) && { hasDraft: true }),
      ...(hasTabs(chat) && { hasTabs: true }),
      ...(chat.sideRequest && { answering: true }),
      directory: directoryOf(chat),
      ...(chat.doneSignal && !modelDoneBlocked(chat) && { finishSuggestion: chat.doneSignal }),
      active: chat.id === activeChatId, createdAt: chat.createdAt, lastActivity: chat.lastActivity,
      ...(chat.ui.prompting && { promptSince: chat.promptSince }),
      // A chat not opened yet (only the shown chat starts at launch) is not
      // ready; it names the session it will reopen, and starts when shown.
      sessionId: chat.agent?.conversation.length ? chat.agent.recoveryId : chat.restoreSessionId ?? null, ready: Boolean(chat.agent?.ready),
      ...(chat.workspaceMismatch && { workspaceMismatch: true, ...(chat.systemWorkspace && { systemFolder: chat.systemWorkspace }) }),
      // Also matches a manual save when the current recovery record was never written.
      conversationId: chat.agent?.conversation.length ? chat.agent.conversationId : null,
      // Keep in History; a chat not opened yet says what its saved conversation says.
      kept: chat.agent?.conversation.length ? Boolean(chat.agent.kept)
        : Boolean(chat.restoreSessionId && savedSessionInfo(chat.restoreSessionId)?.kept === true),
      // settled is Done; settledAuto: it became Done by itself (autoDone);
      // settledByModel: an older version marked it Done.
      admin: chat.admin === true, settled: chat.settled, settledAt: chat.settledAt, settledAuto: chat.settledAuto === true,
      settledByModel: chat.settledByModel === true,
      selection: chat.agent?.selection ?? chat.pendingSelection ?? null,
      botId: chat.botId,
    };
  }

  function list() {
    const items = [...chats.values()].filter((chat) => !chat.closing).map(summary);
    return {
      chats: items, activeChatId, maxWorking: maxWorking(),
      working: items.filter((item) => item.status === "working" || item.status === "awaiting_approval").length,
      awaitingApproval: items.filter((item) => item.status === "awaiting_approval").length,
    };
  }

  function emitStatus(force = false) {
    const view = list();
    const key = JSON.stringify(view.chats.map(({ lastActivity, ...rest }) => rest)) + view.activeChatId + view.maxWorking;
    if (!force && key === lastStatusKey) return view;
    lastStatusKey = key;
    send({ type: "chats:status", ...view });
    onStatus(view);
    return view;
  }

  // A reopened bot may be listed before /resume has loaded its folder.
  // A choice from the open list wins, including an explicit clear (null).
  function directoryOf(chat) {
    if (chat.savedDirectory !== undefined) return chat.savedDirectory;
    if (chat.restoreSessionId && !chat.agent?.conversation.length) return savedSessionInfo(chat.restoreSessionId)?.directory ?? null;
    return chat.agent?.directory ?? null;
  }

  // The saved session a chat reopens from after a restart: the one its agent
  // names (its most recent successful save or checkpoint), or for a
  // chat not opened yet the one it is still to restore. A chat whose first
  // task has just started already has its recovery record's name.
  function reopenSessionOf(chat) {
    if (!chat.agent?.conversation.length && !chat.agent?.busy) return chat.restoreSessionId ?? null;
    return chat.agent.reopenSessionId ?? chat.agent.recoveryId;
  }

  // Nothing is written until the saved list has been read (restoreList, on
  // the renderer's first `ready`): a window closed before that knows no
  // chats, and saving would replace the user's list with an empty one.
  function persistList() {
    if (!store || quitting || !restored) return false;
    try {
      const entries = [...chats.values()].filter((chat) => !chat.closing).map((chat) => ({
        id: chat.id, title: titleOf(chat), customTitle: chat.customTitle,
        sessionId: reopenSessionOf(chat),
        settled: chat.settled, settledAt: chat.settledAt, ...(chat.settledAuto ? { settledAuto: true } : {}),
        // Fields 6.4 ignores (#826): it lists the chat as Done (Settled).
        ...(chat.settledByModel ? { settledByModel: true } : {}),
        // The sidebar orders chats by the first and shows the age of the second.
        createdAt: chat.createdAt, lastActivity: chat.lastActivity,
        selection: chat.agent?.selection ?? chat.pendingSelection ?? null,
        ...(chat.botId ? { botId: chat.botId } : {}),
        directory: directoryOf(chat) ?? undefined,
      }));
      store.save({ activeChatId, chats: entries, clearedThrough: clearedThrough.size ? Object.fromEntries(clearedThrough) : undefined });
      for (const entry of entries) {
        if (!entry.botId) continue;
        const chat = chats.get(entry.id);
        chat.listedSessionId = entry.sessionId;
        if (entry.sessionId) reports.confirmReports(chat);
      }
      return true;
    } catch { return false; } // Chats keep working; handoffs retry before acknowledging.
  }

  // Tracks what the sidebar shows from the chat's own event stream.
  function observe(chat, event) {
    switch (event.type) {
      case "state": chat.phase = event.phase; break;
      case "prompt":
        chat.promptKind = event.kind;
        chat.promptSince = now();
        modelDoneRule.cancel(chat);
        // Nobody can answer once the window is gone.
        if (handoffs.drainingChat(chat.id)) queueMicrotask(() => handoffs.stopInBackground(chat, "needs_answer"));
        break;
      case "dismiss-prompt": if (!chat.ui.prompting) chat.promptKind = null; break;
      case "admin-session": chat.admin = event.active === true; break;
      case "artifact":
      case "turn-files":
      case "conversation-files":
        chat.hasFiles = true;
        return;
      case "side":
        if (event.phase === "start") chat.sideAnswer = chat.sideRequest = event.id;
        // Opening a kept answer ends the question it replaced, which sends no event.
        else if (event.phase === "open") { chat.sideAnswer = event.id; chat.sideRequest = null; }
        else if (event.phase !== "delta" && chat.sideRequest === event.id) chat.sideRequest = null;
        else return;
        break;
      // A new or resumed conversation drops queued notes. On /new, leave
      // the old title with the saved conversation and keep a specialist's name.
      case "reset":
        chat.attachmentController.abort();
        chat.attachmentController = new AbortController();
        modelDoneRule.cancel(chat);
        chat.sideAnswer = chat.sideRequest = null;
        chat.hasFiles = false;
        chat.heldNotes = [];
        chat.pending = null;
        if (!chat.agent.conversation.length) {
          chat.lastOutcome = null;
          chat.unseen = false;
          chat.restoreSessionId = null;
          if (chat.botId) {
            // Two saves in a millisecond can advance savedAt past the clock.
            const last = chat.listedSessionId && savedSessionInfo(chat.listedSessionId);
            clearedThrough.set(chat.botId, Math.max(now(), Date.parse(last?.savedAt) || 0));
          } else { chat.title = NEW_CHAT_TITLE; chat.customTitle = false; }
        }
        return;
      case "message":
        if (event.entry?.role === "YOU" && chat.agent.conversation.length === 1) emitStatus();
        return;
      // Saved now, so a chat whose first task is cut short (Gizmo killed,
      // a power cut) still opens again with what the task did (#774).
      case "run-start":
        chat.finishedQueueTurn = false;
        chat.unseen = false;
        chat.lastOutcome = null;
        chat.lastActivity = now();
        modelDoneRule.cancel(chat);
        persistList();
        reportRun({ type: "start", chatId: chat.id });
        break;
      case "finished":
        chat.lastOutcome = event.outcome;
        chat.finishedQueueTurn = true;
        // Automatic continuations do not come through run().
        if (!chat.submitting) queueMicrotask(() => taskQueues.finished(chat));
        chat.unseen = chat.id !== visibleChatId();
        // No suggestion for a chat finishing after the window has closed.
        modelDoneRule.finished(chat, event.done === true && !handoffs.drainingChat(chat.id));
        chat.lastActivity = now();
        persistList();
        // A task finishing without a window is reported once it is saved (finishInBackground).
        if (!handoffs.drainingChat(chat.id)) {
          reportRun({ type: "finished", chatId: chat.id, title: titleOf(chat), outcome: event.outcome, background: false, reason: null, covered: !chatInView });
        }
        break;
      default: return;
    }
    emitStatus();
  }

  function forward(chat, event) {
    const tagged = { ...event, chatId: chat.id, seq: ++chat.seq };
    // The renderer names turns by the sequence of their run-start. A
    // follow-up crossing a queue transition must not reach the new task.
    if (event.type === "run-start") chat.liveTurn = "turn-" + tagged.seq;
    if (event.type === "finished" || event.type === "reset") chat.liveTurn = null;
    chat.replay.push(tagged);
    send(tagged);
    observe(chat, event);
  }

  function syncSettings(source) {
    for (const chat of chats.values()) if (chat !== source && chat.agent?.ready) chat.agent.syncSettings?.();
  }

  // The open chat bound to a bot, if any (one chat per bot).
  function botChat(botId) {
    return [...chats.values()].find((chat) => chat.botId === botId && !chat.closing) ?? null;
  }

  // Binds a chat's agent to a bot, or unbinds it (null): see features/bots.js.
  function bindBot(chat, botId) {
    chat.botId = botId;
    try { chat.agent.featureAction?.("bindBotChat", botId); } catch { /* an agent without the bots feature */ }
  }

  // A conversation can own a draft or ongoing work before it has a first
  // message. Never infer that it is free from its message count alone.
  function occupied(chat) {
    return chat.closing || chat.opening || chat.background || chat.admin || chat.unseen ||
      isWorking(chat) || chat.ui.prompting || chat.sideRequest || hasDraft(chat);
  }

  function matchingBlank(source, { includeSource = true } = {}) {
    const directory = directoryOf(source);
    const waiting = new Set(browserWaiting());
    function matches(chat) {
      if (chat.botId || chat.settled || chat.restoreSessionId || chat.workspaceMismatch || chat.startError ||
          chat.customTitle || chat.title !== NEW_CHAT_TITLE || chat.lastOutcome || chat.sideAnswer || chat.hasFiles ||
          chat.agent.conversation.length || chat.agent.kept || occupied(chat) || waiting.has(chat.id) || hasTabs(chat)) return false;
      const folder = directoryOf(chat);
      if (folder !== directory && !(folder && directory && sameFile(folder, directory))) return false;
      return !chat.agent.ready || !chat.agent.sessionSnapshot?.().openTask;
    }
    // The blank on screen wins, including during its initial startup.
    return includeSource && matches(source) ? source : [...chats.values()].find(chat => chat !== source && matches(chat));
  }

  // A Done chat that may be closed to make room: idle, not shown, and not
  // finishing elsewhere. Its conversation stays in History.
  const closable = chat => chat.settled && chat.id !== activeChatId && !chat.starting && !occupied(chat) &&
    !hasTabs(chat) && !browserWaiting().includes(chat.id);

  // Every specialist has its own slot. Only new general work counts
  // toward the old limit or needs to close the oldest finished item.
  function makeRoom(botId, restoring) {
    const open = [...chats.values()].filter(chat => !chat.closing);
    if (open.length < MAX_SAVED_CHATS && (restoring || botId || open.filter(chat => !chat.botId).length < MAX_OPEN_CHATS)) return;
    const oldest = [...chats.values()].filter(closable).sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0))[0];
    if (!oldest) throw new Error(CHAT_LIMIT);
    close(oldest.id).catch(() => { /* its conversation is in History already */ });
  }

  function createChat({ id = newChatId(), restoring = false, title = NEW_CHAT_TITLE, customTitle = false, restoreSessionId = null, settled = false, settledAt = null, settledAuto = false, settledByModel = false, selection = null,
    backgroundOwner = null, botId = null, directory, createdAt = null, lastActivity = null } = {}) {
    makeRoom(botId, restoring);
    if (!CHAT_ID_PATTERN.test(id) || chats.has(id)) throw new Error("Invalid chat.");
    const chat = {
      id, title, customTitle, restoreSessionId, settled, settledAt: settled ? settledAt ?? now() : null, settledAuto: settled && settledAuto === true,
      settledByModel: settled && settledByModel === true, doneSignal: null, composerDraft: false,
      pendingSelection: selection, selectionWarning: null, seq: 0, phase: "Starting", promptKind: null,
      lastOutcome: null, unseen: false, submitting: false, starting: false, startError: null, startPromise: null, admin: false,
      // A chat restored from the open-chat list keeps its times; a list saved
      // before they were kept gives none.
      closing: null, opening: null, createdAt: createdAt ?? now(), lastActivity: lastActivity ?? now(), replay: createReplayBuffer(replayLimits),
      staged: new Map(), copying: 0, attachmentController: new AbortController(),
      agent: null, background: backgroundOwner ? { pid: backgroundOwner } : null, backgroundNote: null, botId: null,
      // A bot's chat: runs that ended without a run record and are still to
      // be reported here, and the runs already reported in this chat.
      unrecordedRuns: [], reportedRuns: new Set(),
      // Notes the user handed back with a browser tab while the chat was
      // idle, sent with their next message (handBackNote). In memory only.
      heldNotes: [], postingNote: false,
      // From the open-chat list (a path or null); undefined once applied.
      savedDirectory: directory, workspaceMismatch: false, systemWorkspace: null,
    };
    // /exit asks the app to close. The chat goes on until that is decided:
    // the close may be cancelled (another chat is working), and the agents
    // quit in quitAll or the drain once it is not.
    const requestExit = () => { if (!chat.closing && !quitting) onExitRequest(); };
    chat.draftFiles = createDraftFiles(chat, event => {
      if (!quitting && !chat.closing) forward(chat, event);
    });
    chat.ui = createUI((event) => forward(chat, event), requestExit);
    chat.agent = createAgent(chat.ui, {
      ...agentDependencies, processHooks: false, requestExit,
      // The chat's own id: what the agent keeps per chat (its browser tabs)
      // follows the chat, through /new and /resume.
      chatId: id,
      persistFirstMessage: true,
      disputeGroupWork: bots?.disputeGroupWork,
      onReopenSessionChanged: () => handoffs.reopenSessionChanged(chat), onSessionsDeleted: forgetDeletedPreviews,
      otherWorkActive: () => othersWorking(chat), onSettingsChanged: () => syncSettings(chat),
      // mark_done (src/agent/mark-done.js): never in a bot's chat, nor with
      // the setting off.
      chatDone: { offered: () => !chat.botId && modelDoneOn() },
    });
    if (botId && !botChat(botId)) bindBot(chat, botId);
    chats.set(id, chat);
    recordChat("create");
    return chat;
  }

  // A chat finishing in another process is opened once that process is done.
  async function restoreConversation(chat) {
    if (chat.background) { chat.ui.message("SYSTEM", BACKGROUND_BUSY); return; }
    const id = chat.restoreSessionId;
    let saved;
    if (id) {
      try { saved = routeSession(id); }
      catch { chat.ui.message("SYSTEM", "Gizmo couldn’t restore the previous messages. You can still send this bot a message."); }
    }
    if (saved) {
      // Reopening is not consent to change workspace. The agent asks on
      // the first send if the chat has no working folder of its own.
      await chat.agent.submit(`/resume ${id}`, { resume: saved, reopen: true, keepToolMode: Boolean(chat.agent.selection) });
      if (chat.agent.conversation.length) {
        // A bot opened without a list entry has only its saved folder.
        if (chat.savedDirectory === undefined) chat.savedDirectory = saved.directory;
      } else if (foreignWorkspace(saved)) {
        // A failed checkpoint must not turn a read-only chat into an
        // empty, writable one. Reload for display only, then allow retry.
        let preview;
        try { preview = loadSession(id); } catch { /* /resume reported the failure */ }
        if (preview?.messages.length) {
          chat.workspaceMismatch = true;
          chat.systemWorkspace = systemWorkspace(saved);
          chat.ui.enterConversation();
          showHistory(chat.ui, restoredMessages(preview), { bridge: preview.toolMode === "bridge", preview: true, replies: preview.replyRecords });
        }
      }
    }
    // Another chat can save the open list while /resume is pending. Keep
    // the id until the conversation is available, including on refusal.
    if (!saved || chat.agent.conversation.length) chat.restoreSessionId = null;
    finishRestore(chat);
  }

  function finishRestore(chat) {
    if (chat.selectionWarning) chat.ui.activity(chat.selectionWarning, "warning");
    if (chat.backgroundNote) chat.ui.message("SYSTEM", BACKGROUND_NOTES[chat.backgroundNote]);
    if (chat.workspaceMismatch) return;
    chat.selectionWarning = null;
    chat.backgroundNote = null;
    applySavedDirectory(chat);
    taskQueues.restore(chat);
  }

  // The open-chat list is saved on every change, so its folder is the chat's
  // latest choice: it wins over the one its last checkpoint recorded.
  function applySavedDirectory(chat) {
    const saved = chat.savedDirectory === undefined ? (chat.agent.directory || chat.botFolder) : (chat.savedDirectory ?? chat.botFolder ?? null);
    chat.savedDirectory = undefined;
    if (saved === undefined || saved === (chat.agent.directory ?? null)) return;
    try { chat.agent.setDirectory?.(saved); }
    catch {
      // /resume may already have applied a different, older folder. Never
      // leave tools working there after announcing the fallback.
      chat.agent.setDirectory?.(chat.botFolder ?? null);
      const fallback = chat.botFolder ? "the bot’s working folder" : "the default workspace";
      chat.ui.message("SYSTEM", `The working folder is unavailable. Gizmo is using ${fallback}.`);
    }
  }

  // Starts a chat's agent once. The first start may run first-time setup
  // (its prompts are this chat's prompts); others wait for configuration.
  function ensureStarted(chat) {
    if (chat.startPromise) return chat.startPromise;
    chat.starting = true; chat.startError = null;
    chat.ui.initialize();
    emitStatus();
    chat.startPromise = (async () => {
      if (chat.botId && bots?.defaultFolder) {
        chat.botFolder = bots.defaultFolder(chat.botId) ?? undefined;
        if (chat.botFolder) chat.agent.setDirectory(chat.botFolder);
      }
      await chat.agent.start();
      if (!chat.agent.ready) throw new Error("Setup incomplete.");
      configured = true;
      const restoring = chat.restoreSessionId && !chat.background;
      // Compare the save against the provider and model chosen for this chat.
      applySelection(chat);
      await restoreConversation(chat);
      nameConversation(chat);
      if (restoring && chat.agent.conversation.length) persistList();
      recordChat("start");
    })().catch((error) => {
      chat.startPromise = null;
      chat.startError = error.message;
      throw error;
    }).finally(() => { chat.starting = false; reports.deliverRunReports(chat); emitStatus(); });
    return chat.startPromise;
  }

  // A chat's name is its conversation's name: History lists the conversation
  // under it once the chat closes, and after a restart. Renaming the chat
  // names the conversation (rename); this fills in a conversation that has no
  // name yet: one begun after the chat was named, or saved by a version that
  // did not save names. A conversation resumed with a name of its own keeps
  // it. A bot's chat is named after the bot and is not in History.
  function nameConversation(chat, { rename = false } = {}) {
    if (!chat.customTitle || chat.botId || !chat.agent?.ready || !chat.agent.conversation.length) return;
    if (rename ? chat.agent.conversationTitle === chat.title : chat.agent.conversationTitle || isWorking(chat)) return;
    // A running task saves the name with its next checkpoint.
    try { chat.agent.updateConversation?.({ title: chat.title }); } catch { /* History shows its first message */ }
  }

  // Gives a started chat its provider and model: the one it had, else the
  // current default. A provider deleted since falls back to the default.
  function applySelection(chat) {
    const saved = chat.pendingSelection;
    chat.pendingSelection = null;
    for (const selection of [saved, defaultSelection()]) {
      if (!selection) continue;
      try { chat.agent.useChatModel?.(selection); return; }
      catch (error) { if (selection === saved) chat.selectionWarning = `The saved model is unavailable (${error.message}). Using the default.`; }
    }
  }

  // This chat's provider and model; other chats keep theirs and may keep
  // working.
  function setModel(chatId, selection) {
    const chat = get(chatId);
    const valid = validSelection(selection);
    if (!valid) throw new Error("Choose a provider and model.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    if (!chat.agent.ready) { chat.pendingSelection = valid; persistList(); emitStatus(true); return summary(chat); }
    chat.agent.useChatModel(valid);
    chat.selectionWarning = null;
    persistList();
    emitStatus(true);
    return summary(chat);
  }

  // A chat that has not started (or failed to) starts now, once Gizmo is
  // configured: the first chat's start runs first-time setup.
  function startWhenNeeded(chat) {
    if (chat.startPromise) return chat.startPromise.catch(() => {});
    if (!configured || chat.closing || quitting) return Promise.resolve();
    return ensureStarted(chat).catch(() => {});
  }

  // A schedule being repaired is not evidence that a specialist went
  // away. Keep its binding and sign-ins separate until we can tell.
  function knownBots() {
    const ids = bots?.ids?.();
    return id => ids === null || (ids?.has(id) ?? Boolean(bots?.find(id)));
  }

  function restoreList() {
    if (restored) return;
    restored = true;
    const saved = store?.load();
    const exists = knownBots();
    for (const [id, time] of Object.entries(saved?.clearedThrough ?? {})) if (exists(id)) clearedThrough.set(id, time);
    // Chats a closed window's process finished, or is still finishing.
    const records = background?.others() ?? [];
    const finishing = new Map(records.flatMap((record) => record.chats.map((entry) => [entry.id, { ...entry, pid: record.pid, alive: record.alive }])));
    for (const entry of saved?.chats ?? []) {
      const handoff = finishing.get(entry.id);
      const ended = handoff && !(handoff.alive && !handoff.done);
      if (handoff?.alive) handoffs.consume(handoff.pid);
      try {
        // The saved list's id is the chat's recovery record, which a task
        // keeps; the record's id covers a chat saved without one, and a task
        // that ended names the session it was saved as (handoffSession).
        const chat = createChat({ id: entry.id, restoring: true, title: entry.title, customTitle: entry.customTitle,
          restoreSessionId: ended ? handoffs.handoffSession(handoff, entry.sessionId) : entry.sessionId ?? handoff?.sessionId ?? null,
          settled: entry.settled, settledAt: entry.settledAt, settledAuto: entry.settledAuto, settledByModel: entry.settledByModel, selection: entry.selection, backgroundOwner: handoff?.alive && !handoff.done ? handoff.pid : null,
          directory: entry.directory, createdAt: entry.createdAt, lastActivity: entry.lastActivity,
          // A bot deleted since leaves an ordinary chat with its conversation.
          botId: entry.botId && exists(entry.botId) ? entry.botId : null });
        if (chat.botId) chat.listedSessionId = entry.sessionId;
        // What the task left arrives in the chat now, as it does in a window
        // that was open when the task ended (checkBackground).
        if (handoff && !chat.background) { handoffs.noteHandoff(chat, handoff); chat.lastActivity = now(); }
      } catch { /* Skip an entry that cannot be restored. */ }
    }
    activeChatId = chats.has(saved?.activeChatId) ? saved.activeChatId : chats.keys().next().value ?? null;
    // A missing bot folder is local to that bot. Start Gizmo normally
    // without mistaking it for a failed provider setup or changing the bot.
    const active = chats.get(activeChatId);
    if (active?.botId) {
      try { bots.defaultFolder?.(active.botId); }
      catch (error) {
        active.startError = error.message;
        activeChatId = [...chats.values()].find(chat => !chat.botId && !chat.settled)?.id ?? null;
      }
    }
    if (!activeChatId) activeChatId = createChat().id;
    // The handoffs above were noted before the active chat was known.
    acknowledgeVisibleChat();
    handoffs.commitHandoffs(records);
    handoffs.watchBackground();
  }

  // Renderer start (and restart after a reload or finished setup). Returns
  // the active chat id at once and starts that chat only: the others start
  // when they are needed (startWhenNeeded). onSetupRequired runs when setup
  // fails; onReady once the active chat is ready.
  function start({ onSetupRequired = () => {}, onReady = () => {} } = {}) {
    restoreList();
    const active = chats.get(activeChatId);
    ensureStarted(active).then(() => { onReady(); }, (error) => {
      if (!quitting) onSetupRequired(error);
    });
    emitStatus(true);
    return activeChatId;
  }

  function create({ title, activate = true, directory } = {}) {
    const chat = createChat({ directory, ...(title !== undefined && { title: cleanTitle(title), customTitle: true }) });
    if (activate) showChat(chat);
    else startWhenNeeded(chat);
    persistList();
    emitStatus();
    return summary(chat);
  }

  // A typed /new and the specialist's New conversation both replace the
  // current conversation in place. Neither can abandon a task or decision.
  function checkReplacement(chat) {
    if (chat.sideRequest || chat.postingNote || chat.copying > 0) throw new Error(TASK_BUSY);
    if (browserWaiting().includes(chat.id)) throw new Error("Finish the pending browser decision first.");
    if (chat.botId && chat.agent.sessionSnapshot?.().openTask) {
      throw new Error("Finish this bot’s task or choose Start a new task in this conversation first.");
    }
  }

  // typed: the only composer text is the /resume being sent.
  function saveBeforeSwitch(chat, typed = false) {
    if (chat.closing || chat.opening || chat.starting || chat.background || isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    checkReplacement(chat);
    if (typed ? hasHeldWork(chat) : hasDraft(chat)) throw new Error("Finish the queue and send or clear staged messages before switching conversations.");
    if (chat.agent.conversation.length && !chat.agent.persistConversation({ unsavedOnly: true })) throw new Error("Save the current conversation before switching.");
  }

  async function freshConversation(chatId) {
    const chat = getForInput(chatId);
    if (activeChatId !== chat.id || !configured) throw new Error("Open this conversation first.");
    if (!chat.botId) {
      const blank = matchingBlank(chat);
      if (!blank) return create({ directory: directoryOf(chat) });
      if (blank !== chat) activate(blank.id);
      return summary(blank);
    }
    saveBeforeSwitch(chat);
    const owner = chat.botId;
    const previous = chat.agent.conversationId;
    // Start immediately after checking this chat, with no startup wait in
    // between for a new draft or browser note to slip through.
    await submit(chat.id, "/new").done;
    if (getForInput(chat.id) !== chat || chat.agent.conversationId === previous || chat.botId !== owner) throw new Error("The bot could not start a new conversation.");
    chat.lastOutcome = null;
    bindBot(chat, owner);
    persistList();
    emitStatus(true);
    return summary(chat);
  }

  function snapshot(chatId) {
    const chat = get(chatId);
    return { chatId: chat.id, seq: chat.seq, ...chat.replay.view(), ...chat.draftFiles.snapshot() };
  }

  function activate(chatId) {
    const chat = get(chatId);
    showChat(chat);
    persistList();
    emitStatus();
    return { chatId: chat.id };
  }

  // The chat's name is also its conversation's: a started chat saves it with
  // the conversation (nameConversation); a chat not opened yet renames the
  // saved session it will reopen, so History shows the name at once.
  function rename(chatId, title) {
    const chat = get(chatId);
    chat.title = cleanTitle(title);
    chat.customTitle = true;
    if (chat.agent.ready && !chat.workspaceMismatch) nameConversation(chat, { rename: true });
    else if (chat.restoreSessionId && !chat.botId && !chat.background) {
      try { updateSavedConversation([chat.restoreSessionId], { title: chat.title }); } catch { /* applied when the chat starts */ }
    }
    persistList();
    emitStatus();
    return summary(chat);
  }

  // Keep: History's budget never removes the chat's conversation. A chat not
  // opened since launch keeps the saved session it will reopen. Returns the summary.
  function keep(chatId, kept) {
    const chat = get(chatId);
    if (typeof kept !== "boolean") throw new Error("Invalid keep request.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (isUnopened(chat)) {
      if (updateSavedConversation([chat.restoreSessionId], { kept }).held) throw new Error("Another Gizmo window has this conversation open.");
    } else {
      if (!chat.agent.ready || !chat.agent.conversation.length) throw new Error("There’s no conversation to keep yet.");
      chat.agent.updateConversation({ kept });
    }
    persistList();
    emitStatus(true);
    return summary(chat);
  }

  function assertCanSubmit(chat, clearing) {
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (chat.workspaceMismatch) throw new Error(WORKSPACE_PENDING);
    if (!configured || !chat.agent.ready) throw new Error(chat.startError && configured ? `The bot could not start. ${chat.startError}` : "Finish setup before sending a message.");
    if (chat.starting || chat.opening) throw new Error("The bot is still opening this conversation.");
    if (chat.botId && bots?.defaultFolder && bots.defaultFolder(chat.botId) !== (chat.botFolder ?? null)) {
      throw new Error("This bot’s computer changed. Restart Gizmo before sending a message.");
    }
    if (isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    // Clearing this conversation starts no work, even at the task limit.
    if (clearing) {
      checkReplacement(chat);
      if (hasQueue(chat)) throw new Error("Finish or remove queued tasks before clearing this conversation.");
      return;
    }
    const limit = readMaxWorking();
    if (workingCount() >= limit) {
      recordChat("limit_reached");
      throw new Error(`${limit === 1 ? "One task is" : `${limit} tasks are`} already running. Finish or stop a task, or change Concurrent tasks in Settings, Bots and automation.`);
    }
  }

  // Resolves once a chat that is still starting has started and restored its
  // conversation (or failed), so a message typed into a brand-new chat is not
  // refused. The agent is ready before its conversation is restored, so a
  // chat still starting is waited for too. A chat not opened since launch
  // starts here.
  function whenStarted(chatId) {
    const chat = get(chatId);
    return configured && (!chat.agent.ready || chat.starting) ? startWhenNeeded(chat) : Promise.resolve();
  }

  // A native picker can outlive the chat that opened it. Only copy the
  // selection if that chat can still own it, and only if every file fits.
  async function pickAttachments(chatId, choose) {
    const chat = get(chatId);
    if (quitting) return [];
    const { signal } = chat.attachmentController;
    return copyForDraft(chat, async () => {
      const { canceled, filePaths } = await choose();
      if (canceled || signal.aborted || quitting || chat.closing || chats.get(chatId) !== chat) return [];
      return copyAttachments(chat, { paths: filePaths });
    });
  }

  // The draft is occupied while the picker is open or files are copied.
  // History and New conversation learn of both ends from the status.
  async function copyForDraft(chat, load) {
    const copied = chat.draftFiles.copy(load);
    emitStatus();
    try { return await copied; }
    finally { if (!quitting && !chat.closing) emitStatus(); }
  }

  function copyAttachments(chat, input) {
    return stageDesktopAttachments(chat.staged, input, { signal: chat.attachmentController.signal, copy: options.copyAttachments });
  }

  async function stageAttachments(chatId, input) {
    const chat = getForInput(chatId);
    return copyForDraft(chat, () => copyAttachments(chat, input));
  }

  function removeAttachment(chatId, id) {
    return getForInput(chatId).draftFiles.remove(id);
  }

  // A normal clear needs no prompt. An unsaved message or an unsent browser
  // note would be lost, so let the user keep the chat or explicitly discard it.
  async function clearConversation(chat) {
    assertCanSubmit(chat, true);
    const unsaved = chat.agent.conversation.length > 0 && !chat.agent.persistConversation({ unsavedOnly: true });
    const queued = chat.heldNotes.length > 0;
    if (unsaved || queued) {
      const seq = chat.seq;
      if (!await confirmClear({ unsaved, queued })) return { cleared: false };
      // A report or another note may have arrived while the dialog was open.
      if (chat.seq !== seq) throw new Error("The chat changed. Check the latest messages before clearing it.");
    }
    const previous = chat.agent.conversationId;
    await submit(chat.id, "/new").done;
    return { cleared: chat.agent.conversationId !== previous };
  }

  // A command can reject its arguments after looking up a workflow. Keep
  // the staged files until a turn accepts them, without waiting for a reply.
  async function submitDraft(chatId, text, attachmentIds = [], invitees, handoff, quote, assignments) {
    const chat = getForInput(chatId);
    const claim = chat.draftFiles.reserve(attachmentIds);
    try { return await sendDraft(chat, text, claim, invitees, handoff, quote, assignments); }
    finally { claim?.release(); }
  }

  async function sendDraft(chat, text, claim, invitees, handoff, quote, assignments) {
    const chatId = chat.id;
    await whenStarted(chatId);
    if (getForInput(chatId) !== chat) throw new Error("That conversation is closed.");
    if (typeof text !== "string" || text.length > 100_000) throw new Error("Enter a message under 100,000 characters.");
    checkReplyQuote(chat.agent, quote);
    if (quote && (!text.trim() || parseInput(text.trim()).isCommand)) {
      throw new Error("Write a message with the quote, or remove it to send a command.");
    }
    const board = draftBoard(chats, bots, chat, text, invitees, handoff, Boolean(claim), assignments);
    if (!claim && !quote) {
      if (!text.trim()) throw new Error("Enter a message.");
      const { command, argument } = parseInput(text.trim());
      if (command === "/new") {
        if (argument) throw new Error("Use New conversation without extra text.");
        return clearConversation(chat);
      }
      if (command === "/resume") {
        const { sessionId, here } = parseResume(argument);
        // Preserve the current bot, work and files exactly as History does.
        // The window counts the command itself as a draft until it is sent.
        if (chat.agent.conversation.length || hasHeldWork(chat) || chat.customTitle) {
          await openSession(sessionId, { here, typedIn: chat });
        } else await resumeInto(chatId, sessionId, { here, typedIn: chat });
        return;
      }
      submit(chatId, text, [], null, board);
      return;
    }
    if (!acceptsAttachments(text)) throw new Error("This command does not use attachments. The files are still in your draft.");
    const taken = Promise.withResolvers();
    const { done } = submit(chatId, text, claim?.files ?? [], () => {
      claim?.accept();
      taken.resolve(true);
    }, board, false, quote);
    done.then(() => taken.resolve(false), taken.reject);
    if (!await taken.promise) throw new Error(quote ? "The request did not start. Your quote and draft are still here." :
      "The request did not start. The files are still attached.");
  }

  // Runs input in a chat. Validation errors throw at once; the returned
  // promise (done) settles when the request ends.
  function submit(chatId, text, attachments = [], onAttachmentsTaken, board = null, independent = false, quote) {
    const chat = getForInput(chatId);
    if (!independent && (chat.claiming || chat.queuedRun)) throw new Error("A queued task is starting or finishing. Wait a moment, then try again.");
    assertCanSubmit(chat, !independent && text === "/new");
    const { message, notes } = independent ? { message: text, notes: "" } : withHeldNotes(chat, text);
    const includedNotes = chat.heldNotes.length;
    const onMessageAccepted = () => {
      if (notes) {
        chat.heldNotes.splice(0, includedNotes);
        chat.ui.followUp({ status: "applied", text: notes, next: true });
        if (chat.heldNotes.length) showHeldNotes(chat);
      }
      onAttachmentsTaken?.();
    };
    // Writing in a settled chat picks its work back up; a new message
    // cancels a previous suggestion to finish.
    if (chat.settled) { chat.settled = false; chat.settledAt = null; chat.settledAuto = false; chat.settledByModel = false; }
    modelDoneRule.cancel(chat);
    // Return only the typed draft on cancellation. The Continue button can
    // be used over an existing draft, and browser notes stay in their queue.
    const draft = independent || text === "/continue" ? "" : text;
    return { done: run(chat, () => chat.agent.submit(message, { draft, attachments, onMessageAccepted, plainText: independent || Boolean(notes), ...(independent && { independent }), ...(board && { board }), ...(quote && { quote }) })) };
  }

  // A user-initiated trial runs like an independent queued task. It still
  // goes through normal submission and approvals. Leave the user's notes,
  // staged files and any unfinished work alone.
  function startIndependentTask(chatId, text) {
    const chat = getForInput(chatId);
    if (hasQueue(chat) || chat.agent.sessionSnapshot().openTask) {
      throw new Error("Finish this bot’s open or queued tasks before trying the skill.");
    }
    submit(chatId, text, [], null, null, true);
  }

  // --- Hand-back notes (#848) ------------------------------------------------
  // A note the user handed back with one of this chat's browser tabs while
  // no operation of Gizmo's waited there for it (src/desktop/browser-view.js
  // onHandBackNote) is the user's own message in this chat. A running task
  // reads it before its next step, as a follow-up. An idle chat shows it
  // queued and sends it with the user's next message: it does not start a
  // turn by itself. Its text is never logged. Returns where it went:
  // "follow-up" or "next-message".
  async function handBackNote(chatId, note) {
    const chat = getForInput(chatId);
    if (chat.workspaceMismatch) throw new Error(WORKSPACE_PENDING);
    const text = typeof note === "string" ? note.trim() : "";
    if (!text || text.length > MAX_HELD_NOTE_CHARS) throw new Error("Invalid note.");
    if (chat.postingNote) throw new Error("Another browser note is still being delivered.");
    if (chat.heldNotes.length >= MAX_HELD_NOTES) {
      throw Object.assign(new Error("The browser note queue is full. Send the queued notes in chat first, or hand back without a note."),
        { code: "NOTE_QUEUE_FULL" });
    }
    // A new note cancels the suggestion to finish, just like a new message.
    modelDoneRule.cancel(chat);
    chat.lastActivity = now();
    persistList();
    emitStatus(true);
    if (!chat.background && chat.agent?.busy) {
      chat.postingNote = true;
      try {
        if (await followUpToTask(chat, text)) return "follow-up";
        getForInput(chatId); // The chat or window may have closed during delivery.
      } finally { chat.postingNote = false; }
    }
    chat.heldNotes.push(text);
    showHeldNotes(chat);
    emitStatus();
    return "next-message";
  }

  function showHeldNotes(chat) {
    chat.ui.followUp({ status: "queued", text: chat.heldNotes.join("\n\n"), next: true });
  }

  // The note (with any held before it) as a follow-up to the chat's running
  // task, as the composer sends one (chats:task-update). False when no task
  // runs or it was not taken.
  async function followUpToTask(chat, text) {
    const { taskEvidence, taskUpdate } = chat.agent.sessionSnapshot();
    const taskId = taskEvidence?.taskId;
    if (typeof taskId !== "string" || !taskId) return false;
    let correction;
    try { correction = combineFollowUps(taskUpdate, taskId, [...chat.heldNotes, text].join("\n\n")); } catch { return false; }
    await chat.agent.submit(`/update ${taskId} ${correction}`);
    const update = chat.agent.sessionSnapshot().taskUpdate;
    if (update?.taskId !== taskId || update.text?.trim() !== correction.trim() || !["received", "applied"].includes(update.status)) return false;
    chat.heldNotes = [];
    return true;
  }

  // The user's message with the notes held for it in front, each a paragraph
  // of its own. A slash command leaves them held for the next message.
  function withHeldNotes(chat, text) {
    if (typeof text !== "string" || text.trimStart().startsWith("/")) return { message: text };
    const notes = chat.heldNotes.join("\n\n");
    const message = !notes ? text : text.trim() ? `${notes}\n\n${text}` : notes;
    if (message.trim().length > MAX_TASK_TEXT_CHARS) {
      throw new Error("A message, including any queued browser notes, can be at most 50,000 characters. Shorten it and try again.");
    }
    return { message, notes };
  }

  // The chat to show when the active one is closed: the most recently used
  // chat in Chats (not a Done one), or null.
  function nextActiveChat(leaving) {
    const others = [...chats.values()].filter((chat) => chat !== leaving && !chat.closing);
    const recent = (list) => list.sort((a, b) => b.lastActivity - a.lastActivity)[0]?.id ?? null;
    const open = others.filter((chat) => !chat.settled);
    // An ordinary chat before a bot's chat: bots are opened from their own rows.
    return recent(open.filter((chat) => !chat.botId)) ?? recent(open);
  }

  // This also runs for automatic selection when the previous chat closes.
  function showChat(chat) {
    openingToShow = null;
    activeChatId = chat.id;
    acknowledgeVisibleChat();
    startWhenNeeded(chat);
  }

  // After Done the window shows a new chat: an empty one already in Chats,
  // else a new one. (Done is called settle in code and stored data.)
  function showNewChat(leaving) {
    try {
      const empty = matchingBlank(leaving, { includeSource: false });
      if (empty) showChat(empty);
      else create({ directory: directoryOf(leaving) });
    } catch { showChat(chats.get(nextActiveChat(leaving) ?? leaving.id)); }
  }

  // A chat not opened since launch has its conversation saved already.
  const isUnopened = chat => (!chat.agent.ready || chat.workspaceMismatch) && Boolean(chat.restoreSessionId);
  const isKept = chat => Boolean(chat.agent.kept || (isUnopened(chat) && savedSessionInfo(chat.restoreSessionId)?.kept));

  // Why this chat cannot be Done now, or "".
  function settleProblem(chat, { automatic = false, keptAfter = isKept(chat) } = {}) {
    if (chat.botId) return BOT_CHAT_SETTLE;
    if (hasQueue(chat)) return "Finish or remove queued tasks before marking this conversation Done.";
    if (chat.background) return BACKGROUND_BUSY;
    if (isWorking(chat) || chat.ui.prompting || chat.starting || chat.opening || chat.sideRequest) return "Finish or stop the task before marking it Done.";
    if (hasDraft(chat)) return "Send or clear the draft and browser notes before finishing.";
    if (!automatic && browserWaiting().includes(chat.id)) return "Finish the pending browser decision first.";
    if (keptAfter) return "Stop keeping this conversation in History before finishing.";
    if (!chat.agent?.conversation.length && !isUnopened(chat)) return "There’s no conversation to mark Done yet.";
    return "";
  }

  // The same for a model that proposes it (#1542): nobody has seen an unseen
  // result, and the chat in view is the user's place. keptAfter: whether the
  // conversation is still kept once the rest of the proposal is applied.
  function finishProblem(chatId, options) {
    const chat = get(chatId);
    if (chat.unseen) return "It has a result the user has not seen.";
    if (chat.id === activeChatId) return "The user has it open.";
    return settleProblem(chat, options);
  }

  // Done (settle) marks a chat's work complete: its conversation is saved
  // to History, the chat leaves Chats for History, and when it was the
  // shown chat Gizmo shows a new chat. Undoing it (settled false) or
  // sending a message in it brings it back to Chats.
  // A suggested Finish is still the user's own choice. Only the separate
  // idle cleanup rule marks new records automatic.
  function settle(chatId, settled = true, { automatic = false, suggestion } = {}) {
    if (typeof settled !== "boolean") throw new Error("Invalid settle request.");
    const chat = get(chatId);
    if (suggestion !== undefined) {
      if (chat.id !== activeChatId || !chatInView || !windowVisible) throw new Error("Open this conversation first.");
      if (!settled || !modelDoneRule.accepts(chat, suggestion)) throw new Error("This suggestion is no longer available. Check the conversation first.");
    }
    if (chat.settled === settled) return { settled, activeChatId };
    if (settled) {
      const problem = settleProblem(chat, { automatic });
      if (problem) throw new Error(problem);
      if (!isUnopened(chat) && !chat.agent.persistConversation({ unsavedOnly: true })) {
        throw new Error("Gizmo couldn’t save this conversation. It’s still open.");
      }
    }
    chat.settled = settled;
    chat.settledAt = settled ? now() : null;
    chat.settledAuto = settled && automatic === true;
    chat.settledByModel = false;
    chat.doneSignal = null;
    chat.unseen = false;
    // Done: the tabs it opened close, and are not opened again if it is reopened.
    if (settled) endChat(chat, false);
    if (settled && activeChatId === chat.id) showNewChat(chat);
    recordChat(settled ? (chat.settledAuto ? "auto_done" : "settle") : "unsettle");
    persistList();
    emitStatus();
    return { settled, activeChatId };
  }

  // Whether a chat may become Done by itself: idle since before cutoff, with
  // a conversation, and none of: at work, waiting on the user (in the chat or
  // in its browser: browserWaits), a result not yet seen, kept, a bot's,
  // shown, or finishing in another process.
  function idleEnough(chat, cutoff, browserWaits) {
    if (chat.closing || chat.opening || chat.settled || chat.botId || chat.background || chat.id === activeChatId) return false;
    if (browserWaits.has(chat.id) || hasDraft(chat)) return false;
    if (isWorking(chat) || chat.ui.prompting || chat.starting || chat.sideRequest || chat.unseen) return false;
    if (!(chat.lastActivity < cutoff)) return false;
    if (chat.agent.conversation.length) return !chat.agent.kept;
    // A chat not opened since launch: its saved conversation says whether it is kept.
    if (chat.agent.ready || !chat.restoreSessionId) return false;
    return savedSessionInfo(chat.restoreSessionId)?.kept !== true;
  }

  // Finish is a suggestion on the latest eligible reply, never a timer.
  const modelDoneOn = () => { try { return modelDone() === true; } catch { return false; } };
  function modelDoneBlocked(chat) {
    if (chat.closing || chat.opening || chat.settled || chat.botId || chat.background) return "gone";
    if (isWorking(chat) || chat.starting || chat.ui.prompting || chat.sideRequest) return "busy";
    if (chat.unseen) return "unread";
    // Notes and files for the next message still need this chat.
    if (hasDraft(chat)) return "queued";
    if (!chat.agent?.ready || !chat.agent.conversation.length || chat.agent.kept) return "pinned";
    return "";
  }
  const modelDoneRule = createModelDone({ enabled: modelDoneOn, browserWaiting, blocked: modelDoneBlocked });

  // Visibility only guards a stale Finish confirmation. Changing pages,
  // chats or window state must never settle a conversation or end its tabs.
  function windowShown() {
    windowVisible = true;
    if (acknowledgeVisibleChat()) emitStatus();
  }
  function windowLeft() { windowVisible = false; }
  function setInView(showing) {
    if (typeof showing !== "boolean") throw new Error("Invalid view state.");
    chatInView = showing;
    if (showing && acknowledgeVisibleChat()) emitStatus();
    return showing;
  }

  // Why showing another page for this chat's task would interrupt the person,
  // or null (#1540). The task itself may be working: it is the one asking.
  // Another program may be in front; the page is there when they come back.
  function interruption(chatId) {
    const chat = chats.get(chatId);
    if (!chat || chatId !== activeChatId || !chatInView || !windowVisible) return "The user is looking at something else in Gizmo.";
    if (hasDraft(chat)) return "The user has an unsent message here.";
    if (chat.ui.prompting) return "A question here is waiting for the user.";
    if (browserWaiting().includes(chatId)) return "The browser beside this conversation is waiting for the user, in their hands or downloading.";
    return null;
  }

  // Makes chats left idle `days` days Done (Settings, General; 0: never).
  // Uses the same browser waits as Finish, including tabs the user
  // has taken over. A caller can supply the waiting ids directly.
  // Returns the ids of the chats it made Done.
  function autoDone(days, { browserWaiting: waiting } = {}) {
    if (quitting || !Number.isFinite(days) || days <= 0 || !restored) return [];
    const cutoff = now() - days * DAY_MS;
    const browserWaits = new Set(waiting ?? browserWaiting());
    const done = [];
    for (const chat of [...chats.values()].filter((item) => idleEnough(item, cutoff, browserWaits))) {
      try { settle(chat.id, true, { automatic: true }); done.push(chat.id); } catch { /* left in Chats; tried again later */ }
    }
    return done;
  }

  async function run(chat, work) {
    chat.submitting = true;
    chat.lastActivity = now();
    emitStatus();
    try { return await work(); }
    catch (error) { chat.ui.message("ERROR", error.message); return undefined; }
    finally {
      chat.submitting = false;
      chat.lastActivity = now();
      // A bot deleted in this run (bot_delete) leaves its open chat an ordinary one.
      if (bots) try { forgetMissingBots(); } catch { /* the Bots page tries again */ }
      // Run reports that arrived while the chat worked.
      reports.deliverRunReports(chat);
      nameConversation(chat);
      persistList();
      emitStatus();
      taskQueues.finished(chat);
    }
  }

  // Runs a slash command for the main process (save, resume, delete, model).
  // housekeeping: a button that does not act on the chat's task (Save,
  // deleting a conversation in History), so a task paused on a usage limit
  // still continues by itself.
  async function command(chatId, text, { housekeeping = false, resume } = {}) {
    await whenStarted(chatId);
    const chat = getForInput(chatId);
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!configured || !chat.agent.ready) throw new Error("Finish setup first.");
    if (isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    const keepToolMode = chat.workspaceMismatch && Boolean(chat.agent.selection);
    return run(chat, () => chat.agent.submit(text, { ...(housekeeping && { housekeeping }), ...(resume && { resume }), ...(keepToolMode && { keepToolMode }) }));
  }

  // A follow-up for the chat's running task (/update), alongside the run.
  // The agent decides whether a task is running: one that continued by
  // itself after a usage-limit pause (src/agent/quota-pause.js) was not
  // started through run(), so `submitting` is false while it works.
  function updateTask(chatId, taskId, text, quote) {
    const chat = getForInput(chatId);
    if (!chat.agent.busy) throw new Error("No in-flight task update is available.");
    checkReplyQuote(chat.agent, quote);
    return chat.agent.submit(`/update ${taskId} ${text}`, { quote });
  }

  // A side question (/btw): answered beside the conversation, whether or not
  // the chat is working. It changes neither the chat's status nor its task.
  function sideChat(chatId) {
    const chat = getForInput(chatId);
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (chat.workspaceMismatch) throw new Error(WORKSPACE_PENDING);
    if (!configured || !chat.agent.ready || chat.starting) throw new Error(STARTING);
    return chat;
  }

  function sideQuestion(chatId, question) {
    const chat = sideChat(chatId);
    // Wait only for acceptance. The composer owns the unsent question,
    // including when a workspace prompt is cancelled before /btw runs.
    return chat.agent.submit(`/btw ${question}`, { draft: "", housekeeping: true }).then(accepted => {
      if (accepted !== true) throw new Error("The side question did not start. Try again.");
      return true;
    });
  }

  // The side answer's panel was closed: stop that question if it still runs.
  function dismissSide(chatId, id) {
    const chat = get(chatId);
    if (!Number.isSafeInteger(id)) throw new Error("Invalid side question.");
    const stopped = chat.agent.cancelSideQuestion?.(id) === true;
    if (chat.sideAnswer === id) chat.sideAnswer = null;
    if (chat.sideRequest === id) { chat.sideRequest = null; emitStatus(); }
    return stopped;
  }

  function cancel(chatId, source = "Stop button") {
    const chat = get(chatId);
    if (chat.background) {
      background.requestStop(chat.background.pid, chat.id);
      chat.ui.activity("Asked the background task to stop. The conversation will open when it stops.");
      return true;
    }
    chat.ui.cancelModal();
    chat.agent.cancel(false, source);
    return true;
  }

  // The folder the chat works in: an existing folder's full path, or null for
  // the default workspace (src/agent/directory.js). The chat must be idle.
  // Returns the folder now in use, or null.
  function setDirectory(chatId, directory) {
    const chat = getForInput(chatId);
    if (directory !== null && typeof directory !== "string") throw new Error("Invalid folder.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (chat.workspaceMismatch) throw new Error(WORKSPACE_PENDING);
    if (!configured || !chat.agent.ready || chat.starting) throw new Error(STARTING);
    if (isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    if (hasQueue(chat)) throw new Error("Finish or remove queued tasks before changing the working folder.");
    const applied = chat.agent.setDirectory(directory ?? chat.botFolder ?? null);
    chat.savedDirectory = undefined;
    recordChat(applied ? "set_directory" : "clear_directory");
    persistList();
    emitStatus();
    return applied;
  }

  // Ends the chat's elevated (Administrator) session, if it has one.
  async function closeAdmin(chatId) {
    const chat = get(chatId);
    const result = await chat.agent.closeAdminSession?.();
    return result?.closed === true;
  }

  function answer(chatId, requestId, value) {
    const chat = get(chatId);
    if (!Number.isSafeInteger(requestId) || (value !== null && (typeof value !== "string" || value.length > 100_000))) return false;
    const answered = chat.ui.answer(requestId, value);
    emitStatus();
    return answered;
  }

  // The secure credential prompt's answer. Only this chat's pending
  // 'credential' prompt accepts it; the value stays in the main process.
  function answerCredential(chatId, requestId, value) {
    const chat = get(chatId);
    if (!Number.isSafeInteger(requestId)) return false;
    const answered = chat.ui.answerCredential?.(requestId, value) ?? false;
    emitStatus();
    return answered;
  }

  // End session promises to keep the specialist's messages and reports.
  // Even a single status without this chat drops its draft in the window,
  // so finish the save before marking it closing or changing the selection.
  function saveSpecialistSession(chat) {
    if (chat.starting || chat.opening || isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    if (hasDraft(chat)) throw new Error("Send or clear the attached files and browser notes before ending this session.");
    // A run without a record has no other copy of its report.
    if (chat.unrecordedRuns.length) reports.deliverRunReports(chat);
    if (!chat.unrecordedRuns.length) {
      if (!chat.agent.conversation.length) return chat.restoreSessionId ?? null;
      try {
        const saved = chat.agent.persistConversation();
        if (saved) return saved;
      } catch { /* Keep the session open just as for a missing checkpoint. */ }
    }
    throw new Error("Gizmo couldn’t save this conversation. The session is still open. Try again.");
  }

  // History never cancels work. Validate and checkpoint synchronously before
  // the first status that removes the chat (and the window's draft with it).
  function closeIdle(chatId, sessionId) {
    const chat = getForInput(chatId);
    if (hasDraft(chat)) throw new Error("Send or clear this draft and review queued tasks before closing.");
    if (occupied(chat) || chat.starting || browserWaiting().includes(chat.id)) {
      throw new Error("Open this conversation and finish or review its pending work before closing.");
    }
    if ((summary(chat).sessionId ?? "") !== sessionId) throw new Error("The conversation changed. Review it again before closing.");
    let saved = chat.restoreSessionId ?? null;
    if (!chat.botId && chat.agent.conversation.length) {
      saved = chat.agent.persistConversation({ unsavedOnly: true });
      if (!saved) throw new Error("Gizmo couldn’t save this conversation. It’s still open.");
    }
    return close(chatId, { saved });
  }

  // Stops the chat's work (bounded), keeps its conversation findable in the
  // saved sessions, and closes it. The window always shows a chat, so only
  // closing the very last one opens a new, empty chat.
  // discard: the conversation is about to be deleted (deleteChat), so it is
  // not saved first.
  // removingBot: explicit bot removal stops work before saving its history.
  // saved: closeIdle has already saved this session.
  function close(chatId, { timeoutMs = 5000, discard = false, removingBot = false, saved } = {}) {
    const chat = getForInput(chatId);
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (hasQueue(chat)) throw new Error("Finish or remove queued tasks before closing this conversation.");
    const endingSession = chat.botId && !removingBot;
    let sessionId = endingSession ? saveSpecialistSession(chat) : saved ?? null;
    // Marked before quitting: agent.quit() closes the UI synchronously, and
    // that must not read as /exit.
    chat.closing = true;
    chat.attachmentController.abort();
    // The next chat is chosen now: stopping a working chat can take seconds,
    // and until then the window would fall back to the oldest chat.
    if (activeChatId === chat.id) {
      const next = nextActiveChat(chat);
      if (next) showChat(chats.get(next));
    }
    chat.closing = (async () => {
      await null;
      if (isWorking(chat) || chat.ui.prompting) {
        chat.ui.cancelModal();
        chat.agent.cancel(false, "Conversation closed");
        await waitUntil(() => !chat.agent.busy, timeoutMs);
      }
      if (!endingSession && !discard && saved === undefined) {
        // Unopened chats and read-only previews still hold the original save.
        sessionId = !chat.startPromise || chat.workspaceMismatch ? chat.restoreSessionId ?? null
          : chat.agent.ready && !chat.agent.busy ? chat.agent.persistConversation?.() ?? null : null;
      }
      await bounded(quitChat(chat), timeoutMs);
      chats.delete(chat.id);
      endChat(chat, true);
      recordChat("close");
      if (activeChatId === chat.id) {
        // A chat opened while this one was closing.
        if (quitting) activeChatId = null;
        else {
          const next = nextActiveChat(chat);
          if (next) showChat(chats.get(next));
          else create();
        }
      }
      // Once the close is saved, opening the bot selects its latest session.
      const listed = persistList();
      if (listed && chat.botId && sessionId) reports.confirmReports(chat);
      emitStatus();
      return { closed: true, sessionId, activeChatId };
    })();
    emitStatus();
    return chat.closing;
  }

  // The open chat already showing a saved session (its recovery record or
  // the same conversation), if any. saved: the loaded session.
  // A chat not opened yet matches by the session it will reopen.
  function chatWithSession(sessionId, saved) {
    return [...chats.values()].find((chat) => {
      if (chat.closing) return false;
      // Identical imported conversation ids do not join two bot libraries.
      if (saved && (saved.botChat ?? null) !== (chat.botId ?? null)) return false;
      // A chat openSession is still starting holds nothing yet; it matches
      // by the session it was created for.
      if (chat.opening) return chat.opening.sessionId === sessionId || Boolean(saved?.conversationId && chat.opening.conversationId === saved.conversationId);
      if (!chat.agent.conversation.length) {
        return Boolean(chat.restoreSessionId) && (chat.restoreSessionId === sessionId ||
          (Boolean(saved?.conversationId) && restoringConversationId(chat) === saved.conversationId));
      }
      return chat.agent.recoveryId === sessionId || (saved?.conversationId && chat.agent.conversationId === saved.conversationId);
    }) ?? null;
  }

  // The conversation id of the session a chat will reopen, from the session
  // listing (src/sessions.js savedSessionInfo); remembered per session id.
  function restoringConversationId(chat) {
    if (chat.restoringConversation?.id !== chat.restoreSessionId) {
      chat.restoringConversation = { id: chat.restoreSessionId, conversationId: savedSessionInfo(chat.restoreSessionId)?.conversationId ?? null };
    }
    return chat.restoringConversation.conversationId;
  }

  function checkSessionRequest(sessionId, here) {
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) throw new Error("Invalid session ID.");
    if (typeof here !== "boolean" && here !== "home") throw new Error("Invalid resume option.");
  }

  // The system folder a saved chat worked in, for the question before it
  // continues elsewhere; null for any other folder.
  function savedSystemFolder(sessionId) {
    checkSessionRequest(sessionId, false);
    return systemWorkspace(loadForResume(sessionId));
  }

  // A preview is only a view onto a save. If that save was deleted, drop
  // its messages and let the user start fresh in the same chat.
  function forgetDeletedPreviews(ids) {
    let changed = false;
    for (const chat of chats.values()) {
      if (!chat.workspaceMismatch || chat.closing || !ids.includes(chat.restoreSessionId)) continue;
      chat.workspaceMismatch = false;
      chat.restoreSessionId = null;
      chat.backgroundNote = null;
      if (!chat.botId) { chat.customTitle = false; chat.title = NEW_CHAT_TITLE; }
      if (chat.settled) settle(chat.id, false);
      chat.savedDirectory = chat.botFolder ?? null;
      chat.ui.reset();
      chat.agent.syncSettings?.();
      finishRestore(chat);
      reports.deliverRunReports(chat);
      changed = true;
    }
    if (changed) { persistList(); emitStatus(); }
    return changed;
  }

  function loadForResume(sessionId) {
    try { return routeSession(sessionId); }
    catch (error) {
      // Another Gizmo process may have deleted the save since startup.
      if (error.code === "ENOENT" && forgetDeletedPreviews([sessionId])) throw new Error("This saved conversation no longer exists.");
      throw error;
    }
  }

  // Where a saved session opens, for History's Open (openSession) and a
  // chat's Resume (resumeInto) alike: { open } the chat already showing it
  // (other than `current`, the chat resuming); else, without `here`, a
  // session from another workspace is refused; else { bot } the bot whose
  // chat a conversation with that bot continues in, or null.
  function resumeRoute(sessionId, saved, { here, current = null }) {
    const open = chatWithSession(sessionId, saved);
    if (open && (open !== current || open.opening)) return { open };
    const foreign = foreignWorkspace(saved);
    if (!here && foreign) {
      throw new Error("This session belongs to a different workspace. Choose Resume here to continue it in the current workspace.");
    }
    return { open: null, bot: foreign ? null : sessionBot(saved) };
  }

  // Open and Resume must both wait for the same success or failure. A
  // second request may arrive before /resume has loaded the conversation.
  async function showSession(chat, saved, here) {
    if (chat.opening) {
      openingToShow = chat.id;
      return chat.opening.done;
    }
    activate(chat.id);
    // A preview can also belong to a chat that is only now starting. Only
    // explicit consent for this exact save may turn it into a live chat.
    if (here && chat.restoreSessionId === saved.id) {
      await whenStarted(chat.id);
      if (chat.opening) return chat.opening.done;
      if (chat.workspaceMismatch) return startResume(chat, saved.id, saved, { here });
    }
    return summary(chat);
  }

  // Opens a saved conversation in a new chat, or focuses the chat that
  // already has it open. show false leaves a new chat in the background: the
  // caller shows it, once it knows the user is still there (#1542).
  async function openSession(sessionId, { here = false, expectedBot, typedIn, show = true } = {}) {
    checkSessionRequest(sessionId, here);
    if (quitting) throw new Error("Gizmo is closing.");
    if (!configured) throw new Error("Finish setup first.");
    const saved = loadForResume(sessionId);
    if (expectedBot && (saved.botChat !== expectedBot || !sessionBot(saved))) throw new Error("This conversation no longer belongs to the selected bot.");
    const route = resumeRoute(sessionId, saved, { here });
    if (expectedBot && (route.open ? route.open.botId !== expectedBot : !route.bot)) throw new Error("Open this conversation with its original bot.");
    if (route.open) return showSession(route.open, saved, here);
    // A specialist keeps its identity. Save its current conversation
    // before switching, and never let an open task be displaced.
    if (route.bot) {
      const specialist = botChat(saved.botChat);
      if (!specialist) return openBot(saved.botChat, { sessionId });
      await whenStarted(specialist.id);
      if (specialist.opening?.sessionId === sessionId) return showSession(specialist, saved, here);
      if (saved.conversationId && specialist.agent.conversationId === saved.conversationId) return showSession(specialist, saved, here);
      saveBeforeSwitch(specialist, specialist === typedIn);
      const pending = startResume(specialist, sessionId, saved, { here });
      openingToShow = specialist.id;
      return pending;
    }
    return startResume(createChat(), sessionId, saved, { here, created: true, show });
  }

  function startResume(chat, sessionId, saved, { here, created = false, show = true }) {
    if (chat.opening) throw new Error("The chat is still opening another conversation.");
    // Recorded before anything is awaited: until /resume has filled the
    // chat's conversation nothing else says which session it is for, and a
    // second request would open the conversation in a second chat.
    if (show) openingToShow = created ? chat.id : null;
    chat.opening = { sessionId, conversationId: saved.conversationId ?? null, done: resumeInChat(chat, sessionId, here, created, saved) };
    return chat.opening.done;
  }

  // Only a chat created for this request is closed when the resume fails.
  async function resumeInChat(chat, sessionId, here, created, resume) {
    try {
      await ensureStarted(chat);
      const previous = chat.agent.conversation;
      await command(chat.id, `/resume ${sessionId}${here ? " --here" : ""}`, { resume });
      getForInput(chat.id);
      taskQueues.restore(chat);
      if (chat.agent.conversation === previous || (created && !chat.agent.conversation.length)) {
        throw new Error(created ? "The session was not resumed." : "The session was not resumed. See the conversation for details.");
      }
      if (chat.workspaceMismatch) {
        chat.workspaceMismatch = false;
        chat.restoreSessionId = null;
        finishRestore(chat);
        reports.deliverRunReports(chat);
      }
      // Gizmo's default is the home folder unless it was started elsewhere.
      if (here === "home" && systemWorkspace(resume)?.here) chat.agent.setDirectory(homedir());
    } catch (error) {
      if (openingToShow === chat.id) openingToShow = null;
      if (created && !chat.closing && !quitting) await close(chat.id).catch(() => {});
      throw error;
    } finally { chat.opening = null; }
    if (openingToShow === chat.id && !chat.closing) showChat(chat);
    persistList();
    emitStatus();
    return summary(chat);
  }

  // Resumes a saved session into a chat, replacing its conversation; a
  // session open in another chat activates that chat instead. Resolves
  // { chatId }: the chat that shows it.
  async function resumeInto(chatId, sessionId, { here = false, typedIn } = {}) {
    const chat = getForInput(chatId);
    // A specialist always keeps its own role, messages and working folder.
    if (chat.botId || chat.workspaceMismatch) return { chatId: (await openSession(sessionId, { here, typedIn })).id };
    checkSessionRequest(sessionId, here);
    if (!configured) throw new Error("Finish setup first.");
    const saved = loadForResume(sessionId);
    const route = resumeRoute(sessionId, saved, { here, current: chat });
    if (route.open) return { chatId: (await showSession(route.open, saved, here)).id };
    // A conversation with a bot continues in that bot's chat, not this one.
    if (route.bot) { const botChat = await openSession(sessionId); return { chatId: botChat.id }; }
    if (hasQueue(chat)) throw new Error("Finish or remove the pending tasks before replacing this conversation.");
    await startResume(chat, sessionId, saved, { here });
    return { chatId };
  }

  // Deleting a conversation removes every record of it: the manual save and
  // the recovery record that continued it. Runs as a command in the (idle) chat.
  async function deleteConversation(chatId, sessionId) {
    checkSessionRequest(sessionId, false);
    const group = conversations.history().find((item) => item.ids.includes(sessionId));
    if (hasPendingTasks(group?.conversationId || sessionId)) throw new Error("Reopen the conversation and review its queued tasks first.");
    const ids = group?.ids ?? [sessionId];
    await command(chatId, `/sessions delete ${ids.join(" ")}`, { housekeeping: true });
    if (conversations.history().some((item) => item.ids.some((existing) => ids.includes(existing)))) {
      throw new Error("The conversation was not deleted. See the conversation for details.");
    }
    return true;
  }

  // History's entry for a chat's conversation: the one listing its session,
  // else the one of the same conversation. With recovery off the session a
  // chat names may never have been written while a /save of it was.
  function historyEntryOf(sessionId, conversationId) {
    const history = conversations.history();
    return history.find((item) => item.ids.includes(sessionId)) ?? (conversationId
      ? history.find((item) => (item.conversationId ?? savedSessionInfo(item.id)?.conversationId) === conversationId) ?? null : null);
  }

  // Delete in the chat's menu: closes the chat without saving it and deletes
  // every saved record of its conversation, as History's Delete does. The
  // renderer asks first. Not for a bot's chat (it stays with the bot) or
  // while the chat works.
  async function deleteChat(chatId) {
    const chat = get(chatId);
    if (chat.botId) throw new Error(BOT_CHAT_DELETE);
    if (hasQueue(chat)) throw new Error("Finish or remove the pending tasks before deleting this conversation.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (isWorking(chat) || chat.ui.prompting || chat.starting || chat.opening) throw new Error("Finish or stop the task before deleting this conversation.");
    const sessionId = reopenSessionOf(chat);
    const conversationId = chat.agent?.conversationId;
    if (activeChatId === chat.id) showNewChat(chat);
    const listed = sessionId ? historyEntryOf(sessionId, chat.agent?.conversation.length ? chat.agent.conversationId : null) : null;
    const ids = sessionId ? [...new Set([...(listed?.ids ?? []), sessionId])] : [];
    const closed = await close(chatId, { discard: true });
    // The chat quit, which let go of its recovery record.
    const failed = [];
    for (const id of ids) {
      try { if (sessionExists(id)) deleteSavedSession(id); } catch { failed.push(id); }
    }
    // An unsaved conversation has no session deletion to drop its backups.
    if (!listed && conversationId) await clearFileChanges({ botId: null, conversationId });
    recordChat("delete");
    if (failed.length) throw new Error("The conversation closed but could not be deleted. Try again after any other Gizmo windows using it have closed.");
    return { deleted: true, activeChatId: closed.activeChatId };
  }

  // --- Bot chats --------------------------------------------------------------
  // Each bot has one chat: the conversation the user has with that bot. Its
  // agent is bound to the bot, and closing it keeps the conversation for the
  // next time the bot is opened.

  // The existing bot a saved session was a conversation with, or null.
  function sessionBot(saved) {
    return typeof saved?.botChat === "string" && BOT_ID_PATTERN.test(saved.botChat) ? bots?.find(saved.botChat) ?? null : null;
  }

  function getBotChat(botId, sessionId) {
    if (typeof botId !== "string" || !BOT_ID_PATTERN.test(botId)) throw new Error("Invalid bot.");
    if (!configured) throw new Error("Finish setup first.");
    const bot = bots?.find(botId);
    if (!bot) throw new Error("That bot no longer exists.");
    let chat = botChat(botId);
    if (!chat) chat = createChat({ botId, customTitle: true,
      restoreSessionId: sessionId ?? bots.session?.(botId, clearedThrough.get(botId)) ?? null });
    // A bot's chat restored at launch starts when it is opened; its owed run
    // reports are placed once it has (ensureStarted).
    chat.title = String(bot.name).slice(0, MAX_TITLE_CHARS);
    return chat;
  }

  // Shows the chat with a bot: the open one, else a new chat bound to the bot
  // that restores its last conversation (or sessionId, when given).
  function openBot(botId, { sessionId = null } = {}) {
    const chat = getBotChat(botId, sessionId);
    showChat(chat);
    reports.deliverRunReports(chat);
    persistList();
    emitStatus();
    return summary(chat);
  }

  // A bot can start the conversation. Never take focus, evict another
  // chat, change the user's model or disturb pending work to do it.
  function availableForOutreach(chat) {
    return configured && !quitting && chat && chats.get(chat.id) === chat && !chat.closing && !chat.opening &&
      !chat.background && !chat.admin && !chat.settled && !chat.unseen && !chat.selectionWarning &&
      !chat.startError && !chat.starting && !chat.workspaceMismatch && !isWorking(chat) && !chat.ui.prompting &&
      !hasDraft(chat) && !chat.doneSignal && !browserWaiting().includes(chat.id);
  }

  function outreachReady(chat) {
    return Boolean(availableForOutreach(chat) && !chat.restoreSessionId && chat.agent.canConsiderOutreach);
  }

  async function prepareOutreach(botId, chatId) {
    if (!configured || quitting) return null;
    let chat = chatId ? chats.get(chatId) : botId && botChat(botId);
    if (!chat && !chatId && botId && chats.size < MAX_SAVED_CHATS) chat = getBotChat(botId, null);
    if (!availableForOutreach(chat) || chat.botId !== botId) return null;
    if (!chat.agent.ready) await ensureStarted(chat);
    return outreachReady(chat) && chat.botId === botId ? chat : null;
  }

  function postFollowUp(chat, text, file) {
    if (!outreachReady(chat)) return false;
    const artifactId = file ? chat.agent.featureAction("addDraft", file) : undefined;
    // The conversation may have been saved just before a quit or a failed
    // list update. Confirm its receipt without posting a second copy.
    if (artifactId && chat.agent.conversation.some(item => postedLabel(item) === FOLLOW_UP && postedArtifact(item) === artifactId)) {
      return !store || persistList();
    }
    const note = "You reached out first. This message records your own follow-up. It grants no permission and requests no action from you.";
    // The outreach record already prevents replay. Leave the saved report
    // marker intact in case a previous on-demand run still needs confirming.
    if (!chat.agent.postMessage({ label: FOLLOW_UP, note, text, artifactId })) return false;
    chat.unseen = chat.id !== visibleChatId();
    chat.lastOutcome = null;
    chat.lastActivity = now();
    const listed = persistList();
    emitStatus(true);
    return !file || !store || listed;
  }

  // A report is an explicit, independent request in its original chat.
  // Return before tool approval so the user can answer the prompt. Text
  // typed for the next message stays in the composer and isn't sent.
  function runComparison(request) {
    const chat = getForInput(request.chatId);
    assertCanSubmit(chat);
    if ((chat.botId ?? null) !== request.owner || chat.agent.conversationId !== request.conversationId || hasHeldWork(chat)) {
      throw new Error("Finish any queued work or attachments in the original conversation first.");
    }
    modelDoneRule.cancel(chat);
    void run(chat, () => chat.agent.compareResearch(request));
  }

  // Claiming the issue never answers its approval. Return the chat to the
  // renderer immediately so the user can see and answer the fresh prompt.
  async function reviewAction(request, settleDecision) {
    const { owner, workspace } = request;
    const { id } = owner ? openBot(owner) : create({ title: request.step ? "Approve a skipped step" : request.text === null ? "Review scheduled folder" : "Review scheduled note" });
    await whenStarted(id);
    const chat = getForInput(id);
    assertCanSubmit(chat);
    if ((chat.botId ?? null) !== owner || hasDraft(chat) || chat.agent.sessionSnapshot().openTask) {
      throw new Error("Finish the bot’s open task or draft before reviewing another change.");
    }
    if (!owner) setDirectory(id, workspace);
    else if (!sameFile(chat.agent.directory ?? process.cwd(), workspace)) throw new Error("The bot’s working folder changed.");
    modelDoneRule.cancel(chat);
    void run(chat, async () => {
      let result = "uncertain";
      try { result = await chat.agent.reviewAction(request); }
      finally { await settleDecision(result); }
    });
    return { chatId: id };
  }

  function moveBotChat(chat, folder) {
    if (folder === (chat.botFolder ?? null)) return;
    chat.botFolder = folder ?? undefined;
    if (chat.agent.ready && !chat.workspaceMismatch) setDirectory(chat.id, folder);
    else { chat.savedDirectory = folder; persistList(); }
  }

  // Use home folder (src/saved-folder.js) moves the bot's chat too, but only
  // if it still works in the bot's folder. Its tabs and downloads go on.
  function folderChange(botId) {
    const { checkIdle } = computerChange(botId);
    return {
      checkIdle: () => { checkIdle(false); },
      folderChanged(folder) {
        const chat = botChat(botId);
        if (!chat) return;
        const own = directoryOf(chat);
        if (own && own !== chat.botFolder) chat.botFolder = folder ?? undefined;
        else moveBotChat(chat, folder);
        emitStatus(true);
      },
    };
  }

  // A computer change leaves the conversation, unsent draft and notebook
  // in place. End the old tabs before the next request can use a new profile.
  function computerChange(botId) {
    function checkIdle(wait) {
      const chat = botChat(botId);
      if (quitting) throw new Error("Gizmo is closing.");
      if (chat && hasQueue(chat)) throw new Error("Finish or remove this bot’s queued tasks before changing its folder or browser profile.");
      if (chat && busy(chat.id)) throw new Error("Finish or stop this bot's current work first.");
      if (chat && wait && downloading(chat.id)) throw new Error("Another download started. Review the change and try again.");
      return chat;
    }
    return {
      waitForDownloads(signal) {
        const chat = checkIdle(false);
        if (chat) return waitForDownloads(chat.id, signal);
      },
      checkIdle,
      computerChanged(folder) {
        const chat = botChat(botId);
        if (!chat) return;
        resetBrowser(chat.id);
        moveBotChat(chat, folder);
        if (chat.startError && chat.id === activeChatId) startWhenNeeded(chat);
        emitStatus(true);
      },
    };
  }

  // Closes a bot's chat, if it is open (the bot is being deleted).
  function closeBot(botId) {
    const chat = botChat(botId);
    return chat ? close(chat.id, { removingBot: true }) : Promise.resolve(null);
  }

  // Chats whose bot was deleted become ordinary chats with their conversation.
  function forgetMissingBots() {
    const bound = [...chats.values()].filter(chat => chat.botId && !chat.closing);
    if (!bound.length) return 0;
    const exists = knownBots();
    const orphaned = bound.filter(chat => !exists(chat.botId));
    for (const chat of orphaned) {
      endChat(chat, true);
      // Never keep showing or advancing the removed bot's pending requests.
      chat.pending = null;
      chat.botFolder = undefined;
      bindBot(chat, null);
    }
    if (orphaned.length) { persistList(); emitStatus(true); }
    return orphaned.length;
  }

  // Whether a chat has a task running, is waiting for the user or is still
  // finishing in another process: what it has open is in use (its browser
  // tabs are not unloaded). False for a chat that is not open.
  function busy(chatId) {
    const chat = typeof chatId === "string" ? chats.get(chatId) : null;
    return Boolean(chat && (chat.background || chat.starting || isWorking(chat) || chat.ui.prompting));
  }

  function anyWorking() {
    return [...chats.values()].some((chat) => isWorking(chat) || chat.ui.prompting);
  }

  // A task that goes on without its window: a request in flight, or input
  // just sent that has not started one yet. A chat that only waits on a
  // prompt (a /settings or /model picker, first-run
  // setup) has none: nobody could answer it, and it has nothing to finish.
  const hasTask = (chat) => Boolean(chat.agent?.busy || (chat.submitting && !chat.ui.prompting));

  // Whether closing the window now leaves work to finish in the background.
  function anyTaskRunning() {
    return [...chats.values()].some((chat) => !chat.background && !chat.closing && hasTask(chat));
  }

  // The chats anyTaskRunning counts, for the question asked on close:
  // [{ id, title, waiting }], waiting when the task waits on the user.
  function runningTasks() {
    return [...chats.values()].filter((chat) => !chat.background && !chat.closing && hasTask(chat))
      .map((chat) => ({ id: chat.id, title: titleOf(chat), waiting: Boolean(chat.ui.prompting) }));
  }

  // Global settings (model, provider, endpoint, tool mode) change only while
  // no chat is working; they then apply to every chat.
  function assertNoneWorking() {
    if (anyWorking()) throw new Error("Finish or stop all active tasks first.");
  }

  // The providers that working chats' requests use: the ones they chose
  // (ids; a chat finishing in another process counts) and whether any uses
  // the process-wide default (no provider of its own). except: a chat id
  // left out.
  function providersInUse({ except = null } = {}) {
    const ids = new Set();
    let usesDefault = false;
    for (const chat of chats.values()) {
      if (chat.id === except) continue;
      const working = isWorking(chat) || chat.ui.prompting;
      if (!working && !chat.background) continue;
      const providerId = (chat.agent?.selection ?? chat.pendingSelection)?.providerId;
      if (providerId) ids.add(providerId);
      else if (working) usesDefault = true;
    }
    return { ids, usesDefault };
  }

  // The chat that applies a global settings change: the active chat when it
  // has started, else any started chat, else the active chat (first-run
  // setup), else null before the renderer is ready.
  function settingsChat() {
    const active = chats.get(activeChatId);
    if (active?.agent.ready) return active;
    return [...chats.values()].find((chat) => chat.agent.ready) ?? active ?? null;
  }

  function afterSettingsChange() {
    syncSettings(null);
    readMaxWorking();
    emitStatus(true);
  }

  // Before agents quit: with recovery off nothing was written while a chat
  // worked, so each idle conversation is saved now and the list written next
  // names a session that exists. With recovery on, its record is current.
  function keepIdleConversations() {
    let saved = true;
    for (const chat of chats.values()) {
      if (chat.closing || chat.background || !chat.agent?.ready) continue;
      if (chat.agent.busy || !chat.agent.conversation.length) continue;
      try { if (!chat.agent.persistConversation?.({ unsavedOnly: true })) saved = false; }
      catch { saved = false; }
    }
    return saved;
  }

  // A refused close must leave the chats and their recovery records live.
  // Only commit to quitting once both saves succeed, or when the caller
  // must quit anyway. From then on, neither quitAll nor a background
  // handoff may repeat the writes: another window may own the records.
  let savedBeforeQuit = true;
  function prepareQuit({ allowDiscard = false } = {}) {
    if (quitting) return savedBeforeQuit;
    const saved = keepIdleConversations();
    // Don't replace a good list with a reference to a missing checkpoint.
    const listed = !restored || !store || ((saved || allowDiscard) && persistList());
    savedBeforeQuit = saved && listed;
    if (!savedBeforeQuit && !allowDiscard) {
      recordChat("quit_save_failed");
      return false;
    }
    // Only a confirmed close hides the shown chat.
    try { windowLeft(); } catch { /* best effort */ }
    quitting = true;
    // File copies stop only now. A refused close keeps them running.
    for (const chat of chats.values()) chat.attachmentController.abort();
    handoffs.stopWatching();
    return savedBeforeQuit;
  }

  // A forced quit must still release every chat. A failed save or partial
  // cleanup cannot authorize an import or a restart.
  async function quitAll({ timeoutMs = 15_000 } = {}) {
    prepareQuit({ allowDiscard: true });
    const results = await bounded(Promise.allSettled([...chats.values()].map(quitChat)), timeoutMs);
    if (savedBeforeQuit && results?.every(result => result.status === "fulfilled")) return true;
    recordChat("quit_incomplete");
  }

  function debugState() {
    return { max_working: maxWorking(), chats: [...chats.values()].map((chat) => ({ status: statusOf(chat), ...chat.agent.debugState?.() })) };
  }

  const taskQueues = createTaskQueues({
    chats, get: getForInput, active: () => activeChatId, working: isWorking, update: emitStatus,
    closing: chat => quitting || handoffs.drainingChat(chat.id),
    canStart: () => workingCount() < readMaxWorking(),
    start: (chat, text, attachments, accepted) => submit(chat.id, text, attachments, accepted, null, true),
  });

  const reports = createBotReports({
    chats, bots, botChat, isWorking, isQuitting: () => quitting, activeChatId: visibleChatId, now, emitStatus,
    // A report saved in the already listed conversation is reachable even
    // if saving the new title or activity time fails.
    persistList: (chat) => !store || persistList() ||
      Boolean(chat.listedSessionId && chat.listedSessionId === reopenSessionOf(chat)),
  });
  const handoffs = createBackgroundHandoff({
    chats, background, pollMs: backgroundPollMs, now, loadSession, isWorking, hasTask, titleOf, reportRun, recordChat,
    persistList, emitStatus, ensureStarted, run, restoreConversation,
    isConfigured: () => configured, activeChatId: visibleChatId,
    prepareQuit: () => prepareQuit({ allowDiscard: true }),
  });

  return {
    get activeChatId() { return activeChatId; },
    get configured() { return configured; },
    get(chatId) { return get(chatId); },
    // History needs only this owner's live work. A normal list also reads
    // pin metadata for every chat waiting to restore, including other bots.
    historyChats: botId => [...chats.values()].filter(chat => !chat.closing && chat.botId === botId),
    browserTabsChanged() { if (!quitting) emitStatus(); },
    outreachReady, prepareOutreach, postFollowUp,
    pickAttachments, stageAttachments, copyForDraft: (chatId, load) => copyForDraft(get(chatId), load), removeAttachment, submitDraft, setDraft, taskQueues, freshConversation, closeIdle, reviewAction, startIndependentTask, runComparison,
    listSides: chatId => sideChat(chatId).agent.listSides(),
    openSide: (chatId, threadId) => sideChat(chatId).agent.openSide(threadId),
    keepSide: (chatId, id) => sideChat(chatId).agent.keepSide(id),
    continueSide: (chatId, id, text) => sideChat(chatId).agent.continueSide(id, text),
    forgetSide: (chatId, id) => sideChat(chatId).agent.forgetSide(id),
    list, busy, start, create, snapshot, whenStarted, activate, rename, keep, submit, handBackNote, settle, finishProblem, autoDone, windowShown, windowLeft, setInView, interruption, deleteChat, setModel, command, updateTask, sideQuestion, dismissSide, cancel, answer, answerCredential, close, closeAdmin, setDirectory,
    openSession, savedSystemFolder, resumeInto, deleteConversation, chatWithSession, openBot, closeBot, computerChange, folderChange, forgetMissingBots,
    botRunFinished: reports.botRunFinished, deliverBotReports: reports.deliverBotReports, anyWorking, anyTaskRunning, assertNoneWorking, providersInUse, settingsChat, afterSettingsChange, quitAll, debugState,
    prepareQuit, drain: handoffs.drain, runningTasks,
    get draining() { return handoffs.draining; },
  };
}
