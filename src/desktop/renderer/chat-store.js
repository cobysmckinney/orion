// The renderer's chat store: pure functions that turn protocol events (see
// src/desktop/PROTOCOL.md) into per-chat view state. No DOM, no React, so it
// is unit-tested in Node. Every function returns a new object for whatever
// changed and keeps the old object for whatever did not, so memoized views
// (a finished turn, the sidebar) skip re-rendering while one turn streams.
import { TURN_ROLES, groupByTurn, settleRunningSteps, appendCapped, splitTurn, formatElapsed, replyFlow } from './turns.js';
import { appendTail, LIVE_TAIL_CHARS } from '../step-progress.js';
import { isTransientEvent } from '../chats/replay-buffer.js';
import { chatEnd, CHAT_ENDINGS } from '../chat-outcome.js';
import { earlierNotice, recentMessages, rowChars, transcriptWindow } from './transcript-window.js';
import { ID_PATTERNS } from '../ipc/contract.js';
import { isBotId } from '../../bot-tasks.js';
import { MAIN_BOT_IDENTITY } from '../../bot-mentions.js';
import { sourceDetails, taskSources } from '../../task-sources.js';
import { BRAND } from './brand.js';
import { activityEntry } from './activity-view.js';
import { MAX_ARTIFACTS, MAX_INPUT_FILES, MAX_OUTPUT_FILES, MAX_TURN_FILES, mergeFileViews } from '../../file-lists.js';
import { ARTIFACT_ID, artifactOf } from './artifact-view.js';
import { FOLLOW_UP } from '../../ui-roles.js';
import { isFailure } from '../../outcomes.js';
import { effectLines, effectView, MAX_APPROVAL_LABEL } from '../../approval-wording.js';
import { outcomeBadgeTone } from './outcome-tags.js';
import { formatDate } from './date-format.js';
import { boundedText } from './text-format.js';
import { mergeAttachments } from './composer-input.js';

const ACTIVITY_LIMIT = 200;
// Live events that arrive for a chat before its snapshot do: kept, bounded.
const QUEUE_LIMIT = 20_000;
const MAX_TITLE = 80;

// ---------------------------------------------------------------- chats --

export function createChat(id) {
  return {
    id, seq: 0, hydrated: false, queue: [],
    entries: [], entryChars: 0, dropped: 0, groups: [], turns: {}, currentTurn: null,
    // Messages outside the runs that arrived while a step of the running
    // reply was still running: they join `entries` when it ends (addOutsideRun).
    held: [],
    phase: 'Starting', phaseSince: 0, busy: false,
    prompt: null, plan: [], sessionUsage: '', commands: [], meta: null, model: '', unknownWindow: null,
    // A partial answer belongs only to the live question, never to the
    // composer, restart record or the host's replayable prompt event.
    questionDraft: null,
    activity: [], reasoning: false,
    // A follow-up sent while the task runs, until Gizmo reads it: { text }.
    followUp: null,
    // The unfinished task the next message continues: { objective, outcome }.
    continuation: null,
    // The side question (/btw) and its answer, shown in a panel over the
    // message box: { id, question, text, status, error }. Not conversation.
    side: null,
    // The documents this conversation created or showed, oldest first:
    // { id, kind, title, name, bytes, version, updatedAt }.
    artifacts: [],
    outputs: [], inputs: [],
    // Counts the conversations this chat has held (/new, /resume). Artifact
    // ids restart at a1 in each, so an id means something only with this.
    conversation: 0,
    // One-off hints for the view: { nonce, ... } changes when they repeat.
    restoreInput: null, focusRequest: 0, followRequest: 0,
    // Rejected sends and recovered files stay separate from a new draft
    // until the user explicitly chooses what to do with them.
    failedSends: [],
    // Only requests started before this renderer took its snapshot.
    attachmentRequests: [],
    // Gizmo asks to bring an artifact into view: { id, nonce }.
    artifactRequest: null,
  };
}

export function createStore() {
  return {
    chats: {},            // chatId -> chat state
    list: [],             // ChatSummary[] from chats:status, in order
    draftRevision: 0,     // unsent input can arrive after switching bots
    selectedChatId: null, // the chat this window shows
    serverActiveId: null, // the main process's activeChatId, last seen
    setupRequired: false, setupRequest: 0, scheduleVersion: 0, runsFinished: 0, updateStatus: null,
    globalActivity: [], drawerOpen: false, activitySerial: 0,
    showChatRequest: 0,   // counts 'show-chat' events: the window shows the chat page
    doneByOrion: null,  // { chatId, title, serial }: Gizmo marked that chat Done (offer Undo)
  };
}

// A snapshot and queued events build a private chat in hydrateChat. Until
// it is published, no view shares its entries or its turn index.
const BUILDING = Symbol('building history');
function withGroups(chat, entries, chars) {
  if (chat.groups === BUILDING) return { ...chat, entries };
  const view = transcriptWindow(chat, entries, chars);
  return { ...chat, ...view, groups: groupByTurn(view.entries, chat.groups) };
}

function withTurn(chat, id, turn) {
  const turns = chat.groups === BUILDING ? chat.turns : { ...chat.turns };
  turns[id] = turn;
  return turns;
}

// Index of the entry with this id, searching from the end (streams append to
// the latest entries).
function entryIndex(entries, id) {
  return entries.findLastIndex(entry => entry.id === id);
}

function appendEntry(chat, entry) {
  if (chat.groups !== BUILDING) return withGroups(chat, [...chat.entries, entry], chat.entryChars + rowChars(entry));
  // Replaying thousands of saved messages must not copy the growing list
  // for every message. hydrateChat groups the private list once at the end.
  chat.entries.push(entry);
  return chat;
}

function replacing(items, index, value) {
  const copy = items.slice();
  copy[index] = value;
  return copy;
}

function replaceEntry(chat, index, entry) {
  if (chat.groups === BUILDING) { chat.entries[index] = entry; return chat; }
  const entries = replacing(chat.entries, index, entry);
  const view = transcriptWindow(chat, entries, chat.entryChars - rowChars(chat.entries[index]) + rowChars(entry));
  // Streaming text and progress change a row, never which turn it belongs
  // to. Reuse all earlier groups, including while parallel steps update.
  const last = chat.groups.at(-1);
  const start = entries.length - (last?.entries?.length ?? 1);
  if (!last || index < start || view.entries !== entries) return { ...chat, ...view, groups: groupByTurn(view.entries, chat.groups) };
  const updated = last.entries ? { ...last, entries: replacing(last.entries, index - start, entry) } : { entry };
  return { ...chat, ...view, groups: replacing(chat.groups, chat.groups.length - 1, updated) };
}

function addActivity(chat, entry) {
  return { ...chat, activity: recentMessages(appendCapped(chat.activity, entry, ACTIVITY_LIMIT)) };
}

const stepRunning = (chat) => Boolean(chat.currentTurn) &&
  chat.entries.some((entry) => entry.role === 'STEP' && entry.status === 'running' && entry.turnId === chat.currentTurn);

// A message outside the runs (a notice, an error, the user's own). One that
// arrives between the steps of a run splits its reply in two there. While a
// step is still running it waits instead (chat.held) and follows that step:
// placed at once it would fold the running step away as finished work and
// leave the steps a subagent takes next without the row they nest under.
function addOutsideRun(chat, entry) {
  if (stepRunning(chat)) return { ...chat, held: recentMessages([...chat.held, entry]) };
  return appendEntry(chat, entry);
}

// The messages that waited for the running steps, once none is running.
function releaseHeld(chat) {
  if (!chat.held.length || stepRunning(chat)) return chat;
  return withGroups({ ...chat, held: [] }, [...chat.entries, ...chat.held]);
}

function appendToHeld(chat, id, text) {
  const index = entryIndex(chat.held, id);
  if (index === -1) return chat;
  const held = chat.held.slice();
  held[index] = { ...held[index], text: held[index].text + text };
  return { ...chat, held: recentMessages(held) };
}

function appendText(chat, id, text) {
  let next = appendToHeld(chat, id, text);
  const index = entryIndex(chat.entries, id);
  if (index !== -1) next = replaceEntry(chat, index, { ...chat.entries[index], text: chat.entries[index].text + text });
  const activityIndex = entryIndex(chat.activity, id);
  if (activityIndex !== -1) {
    const activity = next.activity.slice();
    activity[activityIndex] = { ...activity[activityIndex], text: activity[activityIndex].text + text };
    next = { ...next, activity: recentMessages(activity) };
  }
  return next;
}

// A restore is one ordered stream of ordinary messages. The entries belong
// to this reducer until publication, just as they do during hydration.
function addHistory(chat, event, now) {
  if (!Array.isArray(event.entries) || !event.entries.length) return chat;
  const building = chat.groups === BUILDING;
  let next = building ? chat : { ...chat, entries: chat.entries.slice(), turns: { ...chat.turns }, groups: BUILDING };
  for (const entry of event.entries) next = addMessage(next, { entry }, now);
  return building ? next : withGroups({ ...next, groups: chat.groups }, next.entries);
}

function addMessage(chat, event, now) {
  const source = event.entry && typeof event.entry === 'object' ? event.entry : {};
  const entry = { id: source.id, role: String(source.role ?? 'SYSTEM'), text: String(source.text ?? ''), at: now,
    // A problem "Try again" can repeat (a failed chat turn; src/agent/request.js).
    ...(source.receipt && { receipt: source.receipt }),
    ...(source.retry === true && /ERROR/.test(String(source.role)) ? { retry: true } : {}) };
  if (Array.isArray(source.sources)) {
    entry.sources = source.sources.slice(0, 5).map(sourceDetails).filter(Boolean);
  }
  if ((entry.role === 'YOU' || entry.role === 'HISTORY') && Array.isArray(source.attachmentNames)) {
    entry.attachmentNames = source.attachmentNames.filter(name => typeof name === 'string');
    if (entry.attachmentNames.length && typeof source.prompt === 'string') entry.prompt = source.prompt;
  }
  if (source.files && source.receipt) entry.files = turnFilesView(source.files);
  if (entry.role === FOLLOW_UP && typeof source.artifactId === 'string' && ARTIFACT_ID.test(source.artifactId)) {
    entry.artifactId = source.artifactId;
  }
  // The first user message belongs to this run. Later corrections and
  // messages from earlier turns must never become its scheduled request.
  if (chat.currentTurn && entry.role === 'YOU' && !Object.hasOwn(chat.turns[chat.currentTurn], 'request')) {
    chat = { ...chat, turns: withTurn(chat, chat.currentTurn, { ...chat.turns[chat.currentTurn], request: entry }) };
  }
  if (chat.currentTurn && TURN_ROLES.has(entry.role)) return appendEntry(chat, { ...entry, turnId: chat.currentTurn });
  if (/THINKING|TOOL/.test(entry.role)) return addActivity(chat, entry);
  return addOutsideRun(chat, entry);
}

// A notice from the learning loop ("Gizmo learned a new skill: X"), shown as
// its own row with View and Undo. Fields are copied as plain, bounded values.
function learnedEntry(notice, now) {
  const source = notice && typeof notice === 'object' ? notice : {};
  return { id: `learned-${Number.isSafeInteger(source.id) ? source.id : now}`, role: 'LEARNED', at: now,
    text: boundedText(source.text, 300) || 'Gizmo learned something from this task.',
    learned: { ...(Object.hasOwn(source, 'botId') ? { botId: source.botId } : {}),
      kind: boundedText(source.kind, 20), status: source.status === 'queued' ? 'queued' : 'applied',
      name: boundedText(source.name, 64), version: Number.isSafeInteger(source.version) ? source.version : null,
      // An applied memory change needs its own creation or restore version.
      undoable: source.status !== 'queued' && Boolean(source.name) && (['skill', 'notebook'].includes(source.kind) ||
        (source.kind === 'memory' && ['created', 'updated'].includes(source.action) && Number.isSafeInteger(source.version))), undone: false } };
}

function addLearned(chat, event, now) {
  const entry = learnedEntry(event.notice, now);
  if (entryIndex(chat.entries, entry.id) !== -1 || entryIndex(chat.held, entry.id) !== -1) return chat;
  return addOutsideRun(chat, entry);
}

// A document Gizmo created or showed. It joins the chat's artifacts (a new
// version replaces the one listed), gets a card in the reply being written,
// and, when it just happened, asks the view to show it.
function addArtifact(chat, event, now, replay) {
  const artifact = artifactOf(event.artifact);
  if (!artifact) return chat;
  const listed = chat.artifacts.some((item) => item.id === artifact.id);
  let next = { ...chat, artifacts: listed ? chat.artifacts.map((item) => (item.id === artifact.id ? artifact : item)) : [...chat.artifacts, artifact].slice(-MAX_ARTIFACTS) };
  // One card per version in each reply: a file shown again unchanged keeps its version.
  const entryId = `artifact-${chat.currentTurn}-${artifact.id}-v${artifact.version}`;
  if (event.card !== false && chat.currentTurn && entryIndex(chat.entries, entryId) === -1) {
    // A later reply can show a file an earlier one wrote. The card says
    // what this reply did, while the conversation still counts the output.
    const card = event.previewOnly === true ? { ...artifact, shown: true } : artifact;
    next = appendEntry(next, { id: entryId, role: 'ARTIFACT', text: '', at: now, turnId: chat.currentTurn, artifact: card });
  }
  if (event.show === true && !replay) next = { ...next, artifactRequest: { id: artifact.id, nonce: event.seq ?? now } };
  return next;
}

// The user undid a learned change from its notice: the row says so.
export function markLearnedUndone(store, chatId, entryId) {
  const chat = store.chats[chatId];
  if (!chat) return store;
  const index = entryIndex(chat.entries, entryId);
  if (index === -1 || chat.entries[index].role !== 'LEARNED') return store;
  const entry = chat.entries[index];
  return { ...store, chats: { ...store.chats, [chatId]: replaceEntry(chat, index, { ...entry, learned: { ...entry.learned, undone: true, undoable: false } }) } };
}

// { providerId, provider, model, assumedTokens } from a context-window event, or null.
function unknownWindowOf(value) {
  if (!value || typeof value.providerId !== 'string' || typeof value.model !== 'string') return null;
  return { providerId: value.providerId, provider: String(value.provider ?? ''), model: value.model,
    assumedTokens: Number.isSafeInteger(value.assumedTokens) ? value.assumedTokens : null };
}

// The models whose context window the open chats found unknown, once each,
// for Settings, AI model (#742).
export function unknownWindows(chats) {
  const found = new Map();
  for (const chat of Object.values(chats ?? {})) {
    const value = chat?.unknownWindow;
    if (value) found.set(`${value.providerId}\n${value.model}`, value);
  }
  return [...found.values()];
}

// A subagent's step names its parent step (the delegate_task call) and the
// subagent; it renders nested under that step.
function startStep(chat, event, now) {
  const step = { id: `step-${event.id}`, role: 'STEP', label: String(event.label ?? 'Tool'), status: 'running', at: now, turnId: chat.currentTurn,
    ...(Number.isSafeInteger(event.parent) ? { parent: `step-${event.parent}` } : {}),
    ...(event.speaker === MAIN_BOT_IDENTITY.id || isBotId(event.speaker) ? { speaker: event.speaker } : {}),
    // The whole path or address, when the row shows only its file name (#742).
    ...(typeof event.target === 'string' && event.target ? { target: event.target.slice(0, 2000) } : {}),
    ...(typeof event.agent === 'string' ? { agent: event.agent.slice(0, 40) } : {}) };
  return appendEntry(chat, step);
}

function attachHelper(chat, { id, requestId, helperId }) {
  if (!chat.currentTurn || !Number.isSafeInteger(id) || !Number.isSafeInteger(requestId) || requestId < 1 ||
      typeof helperId !== 'string' || !ID_PATTERNS.REPLY_ID.test(helperId)) return chat;
  const index = entryIndex(chat.entries, `step-${id}`);
  const step = chat.entries[index];
  if (step?.role !== 'STEP' || step.status !== 'running' || step.turnId !== chat.currentTurn || step.parent || step.speaker || step.helper) return chat;
  return replaceEntry(chat, index, { ...step, helper: { requestId, helperId } });
}

// Output of a running step so far: a bounded plain-text tail, shown while it
// runs. Ignored for unknown or finished steps.
function progressStep(chat, event) {
  if (!Number.isSafeInteger(event.id) || typeof event.text !== 'string' || !event.text) return chat;
  const index = entryIndex(chat.entries, `step-${event.id}`);
  const step = index === -1 ? null : chat.entries[index];
  if (!step || step.role !== 'STEP' || step.status !== 'running') return chat;
  const live = appendTail(step.live ?? '', event.text.slice(-LIVE_TAIL_CHARS * 2));
  return live === step.live ? chat : replaceEntry(chat, index, { ...step, live });
}

// The final result replaces the live output.
function finishStep(chat, event, now) {
  const id = `step-${event.id}`;
  const done = { live: undefined, status: event.stopped ? 'stopped' : event.ok ? 'done' : 'failed', summary: String(event.summary ?? ''), detail: String(event.detail ?? ''),
    duration_ms: Number.isFinite(event.duration_ms) ? event.duration_ms : undefined };
  if (event.ok && event.source) done.source = sourceDetails(event.source);
  const index = entryIndex(chat.entries, id);
  if (chat.entries[index]?.helper) done.helper = undefined;
  if (index !== -1) return releaseHeld(replaceEntry(chat, index, { ...chat.entries[index], ...done }));
  return appendEntry(chat, { id, role: 'STEP', label: String(event.label ?? 'Tool'), at: now, turnId: chat.currentTurn, ...done });
}

function startTurn(chat, event, now, replay) {
  const id = `turn-${event.seq ?? chat.seq}`;
  const turn = { id, startedAt: now, replayed: Boolean(replay) };
  if (typeof event.pauseId === 'string' && ID_PATTERNS.REPLY_ID.test(event.pauseId)) turn.pauseId = event.pauseId;
  return { ...chat, currentTurn: id, turns: withTurn(chat, id, turn) };
}

function changeReceipt(chat, receipt) {
  if (!receipt?.id) return chat;
  const turn = Object.values(chat.turns).find(item => item.receipt?.id === receipt.id);
  if (turn) return { ...chat, turns: withTurn(chat, turn.id, { ...turn, receipt }) };
  const index = chat.entries.findLastIndex(entry => entry.receipt?.id === receipt.id);
  if (index < 0) return chat;
  return withGroups(chat, chat.entries.with(index, { ...chat.entries[index], receipt }));
}

function finishTurn(chat, event, now) {
  const id = chat.currentTurn;
  let next = { ...chat, currentTurn: null, busy: false, planControl: null };
  if (!id) return next;
  // A notice can split one turn into several visible groups. Attach
  // sources once, to the completed answer, even when a read was earlier.
  const sources = taskSources(chat.entries.filter(entry => entry.turnId === id && entry.source).map(entry => entry.source));
  const { pauseId, pausing, ...completed } = chat.turns[id];
  next.turns = withTurn(chat, id, { ...completed, finishedAt: now, outcome: event.outcome ? String(event.outcome) : 'Finished',
    ...(event.receipt && { receipt: event.receipt }),
    ...(sources.length && { sources }),
    ...(event.hasActions === true && { hasActions: true }) });
  // Steps whose result never arrived (a stop) must not keep spinning.
  const settled = settleRunningSteps(chat.entries, id);
  return releaseHeld(settled === chat.entries ? next : withGroups(next, settled));
}

// A queued follow-up that will not be read (the task stopped or ended first)
// goes back to the message box, or to Unsent messages if it is occupied.
// Not when rebuilding from a snapshot: that stop happened earlier.
// A hand-back note held for the user's next message (next) is not a step
// of the task: it stays.
function releaseFollowUp(chat, nonce, replay) {
  if (!chat.followUp || chat.followUp.next) return chat;
  const next = { ...chat, followUp: null };
  return replay ? next : offerInput(next, { kind: 'update', text: chat.followUp.text, ...(chat.followUp.quote && { quote: chat.followUp.quote }), nonce, ifEmpty: true });
}

// 'queued': waiting for Gizmo to read it. 'applied': it was read and follows
// as the user's own message. 'cancelled': the task stopped first.
function applyFollowUp(chat, event, now, replay) {
  if (event.status === 'queued') {
    const turn = chat.turns[chat.currentTurn];
    const next = { ...chat, followUp: { text: String(event.text ?? ''), ...(event.quote && { quote: event.quote }), ...(event.next === true && { next: true }) } };
    if (turn?.pauseId && event.pausing === true) {
      next.turns = withTurn(chat, turn.id, { ...turn, pausing: true });
      if (!next.followUp.text) next.followUp = null;
    }
    return next;
  }
  if (event.status === 'applied') return chat.followUp ? { ...chat, followUp: null } : chat;
  if (event.status === 'cancelled') return releaseFollowUp(chat, event.seq ?? now, replay);
  return chat;
}

const SIDE_ANSWER_LIMIT = 100_000;

// A side question's answer as it streams: start, delta, done or error.
// Events for a question other than the one shown are ignored.
function applySide(chat, event) {
  if (!Number.isSafeInteger(event.id)) return chat;
  if (event.phase === 'open' && event.turns?.length) {
    const { question, answer } = event.turns.at(-1);
    return { ...chat, side: { id: event.id, question, text: answer, status: 'done', error: '', previous: event.turns.slice(0, -1) } };
  }
  if (event.phase === 'start') return { ...chat, side: { id: event.id, question: String(event.question ?? ''), text: '', status: 'answering', error: '',
    ...(event.previous && { previous: event.previous }) } };
  const side = chat.side;
  if (!side || side.id !== event.id || side.status !== 'answering') return chat;
  if (event.phase === 'delta') return { ...chat, side: { ...side, text: (side.text + String(event.text ?? '')).slice(0, SIDE_ANSWER_LIMIT) } };
  if (event.phase === 'done') return { ...chat, side: { ...side, status: 'done', ...(event.canKeep && { canKeep: true }) } };
  if (event.phase === 'error') return { ...chat, side: { ...side, status: 'error', error: String(event.text ?? '') } };
  return chat;
}

// The files a run wrote ('turn-files', just before it finishes): plain,
// bounded display data. The ids name them for "Show in folder"; the paths
// stay in the main process.
const FILE_KINDS = new Set(['created', 'changed', 'moved', 'copied', 'saved']);
function fileViews(event, limit) {
  return (Array.isArray(event?.files) ? event.files : []).slice(0, limit)
    .filter(file => file && Number.isSafeInteger(file.id) && file.id > 0 && typeof file.name === 'string' && file.name)
    .map(file => {
      const artifact = artifactOf(file.artifact);
      return { id: file.id, name: file.name.slice(0, 255), folder: typeof file.folder === 'string' ? file.folder.slice(0, 1024) : '',
        kind: FILE_KINDS.has(file.kind) ? file.kind : 'changed', ...(artifact?.fileId === file.id && { artifact }) };
    });
}
export function turnFilesView(event) {
  return { files: fileViews(event, MAX_TURN_FILES), more: Number.isSafeInteger(event?.more) && event.more > 0 ? event.more : 0 };
}

function setTurnFiles(chat, event) {
  const id = chat.currentTurn;
  if (!id) return chat;
  const view = turnFilesView(event);
  if (!view.files.length) return chat;
  const outputs = mergeFileViews(chat.outputs, view.files);
  return { ...chat, outputs, turns: withTurn(chat, id, { ...chat.turns[id], files: view }) };
}

function setTurnUsage(chat, text) {
  const id = chat.currentTurn;
  if (!id || !text) return chat;
  return { ...chat, turns: withTurn(chat, id, { ...chat.turns[id], usage: String(text) }) };
}

// A conversation was replaced (/new, /resume): keep what describes the
// agent (commands, model), drop what described the conversation (a queued
// follow-up and a side answer with it).
function resetChat(chat) {
  return { ...createChat(chat.id), seq: chat.seq, hydrated: chat.hydrated, queue: chat.queue,
    failedSends: chat.failedSends, attachmentRequests: chat.attachmentRequests,
    ...(chat.restoreInput?.quote && { restoreInput: chat.restoreInput }),
    groups: chat.groups === BUILDING ? BUILDING : [],
    commands: chat.commands, meta: chat.meta, model: chat.model, phase: chat.phase, phaseSince: chat.phaseSince,
    focusRequest: chat.focusRequest, followRequest: chat.followRequest + 1, conversation: chat.conversation + 1 };
}

// The previous renderer's text and intended recipients are unknown. Keep
// these files separate until the user explicitly restores or discards them.
function recoverAttachments(chat, files, request) {
  if (!Array.isArray(files) || !files.length) return chat;
  const existing = new Set(chat.failedSends.flatMap(item => item.attachments.map(file => file.id)));
  const attachments = mergeAttachments([], files).filter(file => !existing.has(file.id));
  if (!attachments.length) return chat;
  const batch = { id: `files-${chat.id}-${request}`, kind: 'attachments', text: '', attachments, conversation: chat.conversation };
  return { ...chat, failedSends: [...chat.failedSends, batch] };
}

// Applies one event of this chat (already known to be in order).
// `now` is the arrival time; `replay` marks events rebuilt from a snapshot,
// whose arrival time says nothing about when they happened.
export function applyChatEvent(chat, event, now = Date.now(), replay = false) {
  switch (event.type) {
    case 'initialize': return { ...chat, commands: Array.isArray(event.commands) ? event.commands : [] };
    case 'meta': return { ...chat, meta: event.meta ?? null, model: event.model || chat.model };
    // The chat's model does not report its context window (null: it does).
    case 'context-window': return { ...chat, unknownWindow: unknownWindowOf(event.unknown) };
    case 'state': {
      const phase = String(event.phase ?? '');
      return { ...chat, phase, busy: Boolean(event.busy), phaseSince: phase === chat.phase ? chat.phaseSince : now };
    }
    case 'run-start': return startTurn(chat, event, now, replay);
    case 'processing-provider': {
      const id = chat.currentTurn;
      if (!id || typeof event.provider !== 'string') return chat;
      return { ...chat, turns: withTurn(chat, id, { ...chat.turns[id], provider: event.provider.slice(0, 80) }) };
    }
    // A paused task (usage limit) continues by itself and still reads a queued follow-up.
    case 'finished': return event.outcome === 'Paused' ? finishTurn(chat, event, now) : releaseFollowUp(finishTurn(chat, event, now), event.seq ?? now, replay);
    case 'follow-up': return applyFollowUp(chat, event, now, replay);
    case 'side': return applySide(chat, event);
    case 'message': return addMessage(chat, event, now);
    case 'history': return addHistory(chat, event, now);
    case 'append': return appendText(chat, event.id, String(event.text ?? ''));
    case 'step-start': return startStep(chat, event, now);
    case 'step-helper': return attachHelper(chat, event);
    case 'step-progress': return progressStep(chat, event);
    case 'step-finish': return finishStep(chat, event, now);
    case 'plan': return { ...chat, plan: Array.isArray(event.plan) ? event.plan : [], planControl: event.control ?? null };
    case 'continuation': return { ...chat, continuation: typeof event.continuation?.objective === 'string'
      ? { objective: event.continuation.objective, outcome: String(event.continuation.outcome ?? ''), ...(event.continuation.manual === true && { manual: true }) } : null };
    case 'usage': return { ...setTurnUsage(chat, event.text), sessionUsage: String(event.sessionText ?? '') };
    case 'turn-files': return setTurnFiles(chat, event);
    case 'conversation-files': return { ...chat, outputs: fileViews(event, MAX_OUTPUT_FILES) };
    case 'incoming-files': {
      if (!Array.isArray(event.files)) return chat;
      const names = event.files.slice(-MAX_INPUT_FILES).filter(name => typeof name === 'string' && name).map(name => name.slice(0, 255));
      return { ...chat, inputs: [...chat.inputs, ...names].slice(-MAX_INPUT_FILES) };
    }
    case 'activity': return addActivity(chat, activityEntry(`activity-${chat.id}-${event.seq ?? now}`, event, now));
    case 'reasoning-visible': return { ...chat, reasoning: Boolean(event.visible) };
    case 'prompt': return { ...chat, prompt: event, questionDraft: matchingAnswer(chat, event) };
    case 'dismiss-prompt': return chat.prompt?.id === event.id ? { ...chat, prompt: null, questionDraft: null } : chat;
    case 'reset': return resetChat(chat);
    case 'reply-changed': return changeReceipt(chat, event.receipt);
    case 'learned': return addLearned(chat, event, now);
    case 'artifact': return addArtifact(chat, event, now, replay);
    case 'attachment-result': {
      if (!chat.attachmentRequests.includes(event.request)) return chat;
      const attachmentRequests = chat.attachmentRequests.filter(id => id !== event.request);
      return recoverAttachments({ ...chat, attachmentRequests }, event.attachments, event.request);
    }
    case 'restore-input': return offerInput(chat, { text: String(event.text ?? ''), nonce: event.seq ?? now, ifEmpty: true });
    case 'focus': return { ...chat, focusRequest: chat.focusRequest + 1 };
    case 'follow': return { ...chat, followRequest: chat.followRequest + 1 };
    default: return chat;
  }
}

// Applies a live event: in order, once. Events at or below the chat's seq
// were already applied (or are part of its snapshot) and are dropped.
export function receiveChatEvent(chat, event, now = Date.now()) {
  if (!chat.hydrated) {
    if (chat.queue.length >= QUEUE_LIMIT) {
      // Neither the once-only command list nor the host's pending file
      // requests belong to the conversation being replaced.
      const keep = entry => entry.type === 'initialize' || entry.type === 'attachment-result';
      if (event.type === 'reset') {
        const retained = chat.queue.filter(keep).slice(1 - QUEUE_LIMIT);
        return { ...chat, queue: [...retained, event] };
      }
      if (event.type !== 'attachment-result') return chat;
      // A full backlog must not strand a request that only this event
      // can settle. Keep the reset boundary and make room for the result.
      const index = chat.queue.findLastIndex(entry => entry.type !== 'reset' && !keep(entry));
      if (index < 0) return chat;
      return { ...chat, queue: [...chat.queue.toSpliced(index, 1), event] };
    }
    return { ...chat, queue: [...chat.queue, event] };
  }
  if (Number.isFinite(event.seq) && event.seq <= chat.seq) return chat;
  const next = applyChatEvent(chat, event, now);
  return { ...next, seq: Number.isFinite(event.seq) ? event.seq : chat.seq };
}

// Whether a trimmed snapshot begins inside a run: its steps or its end come
// before any run-start, because the run's own start was among what was dropped.
function beginsInsideRun(events) {
  for (const event of events) {
    const type = String(event?.type);
    if (type === 'run-start') return false;
    if (type === 'finished' || type.startsWith('step-')) return true;
  }
  return false;
}

const lastReset = events => events.findLast(event => event.type === 'reset')?.seq ?? 0;

// A snapshot's sequence counts even the hints and side answers it omits.
// Recover those from this window's live queue only, after the last reset.
// A trimmed snapshot may have lost the reset the queue still has.
export function hydrateChat(chat, snapshot, now = Date.now()) {
  let next = { ...createChat(chat.id), groups: BUILDING, reasoning: chat.reasoning, conversation: chat.conversation };
  const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
  if (snapshot?.truncated) {
    next = withGroups(next, [earlierNotice(now)]);
    // What is left of that run is still one turn: its steps belong to it
    // and its end settles them.
    if (beginsInsideRun(events)) next = startTurn(next, { seq: 'trimmed' }, now, true);
  }
  for (const event of events) {
    next = applyChatEvent(next, event, now, true);
  }
  const seq = Number.isFinite(snapshot?.seq) ? snapshot.seq : 0;
  const reset = Math.max(lastReset(events), lastReset(chat.queue));
  next = { ...next, hydrated: true, queue: [], failedSends: chat.failedSends, attachmentRequests: chat.attachmentRequests };
  // Install pending requests before applying events that beat the snapshot.
  // Activating a chat again must never resurrect a previously handled batch.
  if (!chat.hydrated) {
    next.attachmentRequests = Array.isArray(snapshot?.attachmentRequests) ? snapshot.attachmentRequests : [];
    next = recoverAttachments(next, snapshot?.stagedAttachments, 'snapshot');
  }
  for (const event of chat.queue) {
    const through = isTransientEvent(event) ? reset : seq;
    if (Number.isFinite(event.seq) && event.seq <= through) continue;
    next = receiveChatEvent(next, event, now);
  }
  next.seq = Math.max(seq, next.seq);
  next = withGroups({ ...next, groups: [] }, next.entries);
  // Text handed back to the message box before the snapshot came (the
  // draft a restart brings back, #736) is the window's, not the snapshot's.
  if (chat.restoreInput) {
    const fromQueue = next.restoreInput;
    next.restoreInput = chat.restoreInput;
    if (fromQueue) next = offerInput(next, fromQueue);
  }
  next.questionDraft = matchingAnswer(chat, next.prompt);
  return next;
}

// ---------------------------------------------------------------- store --

function cleanSummary(item) {
  return item && typeof item === 'object' && typeof item.id === 'string' ? item : null;
}

function applyStatus(store, view) {
  const list = (Array.isArray(view.chats) ? view.chats : []).map(cleanSummary).filter(Boolean);
  const ids = new Set(list.map((item) => item.id));
  const chats = {};
  for (const item of list) chats[item.id] = store.chats[item.id] ?? createChat(item.id);
  const serverActiveId = typeof view.activeChatId === 'string' ? view.activeChatId : store.serverActiveId;
  // The main process moved the active chat (a resume, a close): follow it.
  // Otherwise keep the chat the window picked, while it is still open.
  let selectedChatId = store.selectedChatId;
  if (serverActiveId !== store.serverActiveId || !ids.has(selectedChatId)) selectedChatId = ids.has(serverActiveId) ? serverActiveId : list[0]?.id ?? null;
  return { ...store, chats, list, serverActiveId, selectedChatId };
}

// event: an `activity` event's { text, level, at }.
function addGlobalActivity(store, event, now) {
  const serial = store.activitySerial + 1;
  return { ...store, activitySerial: serial,
    globalActivity: appendCapped(store.globalActivity, activityEntry(`global-${serial}`, event, now), ACTIVITY_LIMIT) };
}

function updateChat(store, chatId, update) {
  const chat = store.chats[chatId] ?? createChat(chatId);
  const next = update(chat);
  if (next === chat) return store;
  const draftRevision = store.draftRevision + Number(chat.restoreInput !== next.restoreInput || chat.failedSends !== next.failedSends);
  return { ...store, draftRevision, chats: { ...store.chats, [chatId]: next } };
}

// Routes one event from window.orion.chats.onEvent.
export function receiveEvent(store, event, now = Date.now()) {
  if (!event || typeof event !== 'object') return store;
  if (typeof event.chatId === 'string') {
    // An event for a chat the list does not hold creates none: the chat was
    // closed (its run still counts as finished), or its status has not come
    // yet and its snapshot will hold what it needs.
    if (!store.chats[event.chatId]) return event.type === 'finished' ? { ...store, runsFinished: store.runsFinished + 1 } : store;
    let next = updateChat(store, event.chatId, (chat) => receiveChatEvent(chat, event, now));
    if (event.type === 'finished' && next !== store) next = { ...next, runsFinished: store.runsFinished + 1 };
    // The drawer is shared: only the shown chat may open or close it.
    if (event.type === 'activity-visible' && event.chatId === store.selectedChatId) {
      next = { ...next, drawerOpen: !store.drawerOpen };
    }
    return next;
  }
  switch (event.type) {
    case 'chats:status': return applyStatus(store, event);
    case 'setup-required': return { ...store, setupRequired: true, setupRequest: store.setupRequest + 1 };
    case 'schedule-changed': return { ...store, scheduleVersion: store.scheduleVersion + 1 };
    case 'update-status': return event.view && typeof event.view === 'object' ? { ...store, updateStatus: event.view } : store;
    case 'activity': return addGlobalActivity(store, event, now);
    // A notification about this chat was clicked.
    case 'show-chat': return store.chats[event.id] ? { ...store, selectedChatId: event.id, showChatRequest: store.showChatRequest + 1 } : store;
    // Gizmo marked a chat Done once it had been seen and left (#748).
    case 'done-by-orion': return typeof event.id === 'string'
      ? { ...store, doneByOrion: { chatId: event.id, title: String(event.title ?? ''), serial: (store.doneByOrion?.serial ?? 0) + 1 } } : store;
    default: return store;
  }
}

export function receiveEvents(store, events, now = Date.now()) {
  return events.reduce((current, event) => receiveEvent(current, event, now), store);
}

export function hydrate(store, chatId, snapshot, now = Date.now()) {
  if (!store.chats[chatId]) return store;
  return updateChat(store, chatId, (chat) => hydrateChat(chat, snapshot, now));
}

export function selectChat(store, chatId) {
  if (!store.chats[chatId] || store.selectedChatId === chatId) return store;
  return { ...store, selectedChatId: chatId };
}

// Only ask_user has an ordinary free-text answer. Setup, editors and
// credential prompts keep their input inside the mounted card.
export function canDraftAnswer(prompt) {
  return prompt?.kind === 'question' && Number.isSafeInteger(prompt.id) && !prompt.secret && !prompt.sensitive;
}

function matchingAnswer(chat, prompt) {
  return canDraftAnswer(prompt) && chat.questionDraft?.id === prompt.id ? chat.questionDraft : null;
}

export function draftAnswer(store, chatId, id, text) {
  const chat = store.chats[chatId];
  if (!canDraftAnswer(chat?.prompt) || chat.prompt.id !== id || typeof text !== 'string') return store;
  if ((chat.questionDraft?.text ?? '') === text) return store;
  return updateChat(store, chatId, current => ({ ...current, questionDraft: text ? { id, text } : null }));
}

// Whether a run of this chat is writing its reply now.
export function runInProgress(chat) {
  return Boolean(chat?.currentTurn);
}

// A message from the renderer itself (a refused request), shown in a chat.
// While a run is writing its reply it goes to the chat's Activity log
// instead (the window also shows it as a toast): an entry outside the run
// would split the reply in two and fold its still-running steps as finished.
export function localError(store, chatId, text, now = Date.now()) {
  if (!chatId || !store.chats[chatId]) return addGlobalActivity(store, { text, level: 'error' }, now);
  const serial = store.activitySerial + 1;
  const id = `local-error-${serial}`;
  return updateChat({ ...store, activitySerial: serial }, chatId, (chat) => (runInProgress(chat)
    ? addActivity(chat, activityEntry(id, { text: String(text), level: 'error' }, now))
    : appendEntry(chat, { id, role: 'ERROR', text: String(text), at: now })));
}

// Whether a problem reported for a chat is also raised as a toast: when its
// conversation is not on screen (another page or chat is shown, or the side
// pane has the whole place: solo), or a run is writing its reply there
// (localError keeps it out of the conversation then).
export function errorNeedsToast(store, chatId, { page, solo = false }) {
  return !chatId || solo || page !== 'chat' || chatId !== store.selectedChatId || runInProgress(store.chats[chatId]);
}

// The side panel was closed. id: only when it still shows that question.
export function dismissSide(store, chatId, id) {
  if (!store.chats[chatId]) return store;
  return updateChat(store, chatId, (chat) => (chat.side && (id === undefined || chat.side.id === id) ? { ...chat, side: null } : chat));
}

// A request still pending when the chat reopens must respect the saved draft.
export function pendingRestore(chat) {
  return chat?.restoreInput ? { ...chat.restoreInput, ifEmpty: true } : null;
}

function keepUnsent(chat, payload, id) {
  const item = { ...payload, attachments: payload.attachments ?? [], id };
  return { ...chat, failedSends: [...chat.failedSends, item] };
}

// A live event has a sequence unique in this chat, including when the
// snapshot is still loading and there is no store revision for it yet.
function keepReturned(chat, draft, id = `restore-${chat.id}-${draft.nonce}`) {
  if (draft.quote) return keepUnsent(chat, { conversation: chat.conversation, ...draft }, id);
  return keepUnsent(chat, {
    kind: draft.kind ?? 'submit', text: draft.text, attachments: draft.attachments, conversation: chat.conversation,
  }, id);
}

// Another task can finish before the chat reopens. Explicit drafts take
// precedence, and a displaced follow-up always remains recoverable.
function offerInput(chat, draft) {
  const pending = chat.restoreInput;
  if (pending?.text && (pending.kind === 'update' || pending.quote)) return { ...keepReturned(chat, pending), restoreInput: draft };
  if ((pending?.text || pending?.review) && draft.kind === 'update') return keepReturned(chat, draft);
  return { ...chat, restoreInput: withStagedFiles(pending, draft) };
}

// While the box is unmounted, files may finish staging before or after a
// cancelled follow-up returns to the same draft.
function withStagedFiles(pending, draft, attachments = draft.attachments ?? []) {
  if (!pending?.attachments?.length && !attachments.length) return draft;
  const files = mergeAttachments(pending?.attachments ?? [], attachments);
  return { ...draft, attachments: files };
}

// Text handed back after an update, or files that finished staging after
// switching chats. A rejected send always goes through failedSend instead.
export function unsentInput(store, chatId, text, nonce, attachments = [], { mode, review } = {}) {
  if (!store.chats[chatId] || (!text && !attachments.length && !review)) return store;
  // A complete message from an older caller must never be split by the
  // if-empty text check and a separate attachment merge.
  if (text && attachments.length) return failedSend(store, chatId, {
    kind: 'submit', text, attachments, conversation: store.chats[chatId].conversation,
  });
  return updateChat(store, chatId, chat => {
    const pending = chat.restoreInput;
    if (text || review) return offerInput(chat, { text: String(text || ''), nonce, ifEmpty: true,
      ...(mode && { mode }), ...(review && { review }) });
    const draft = { ...pending, text: pending?.text ?? '', nonce, ifEmpty: true };
    return { ...chat, restoreInput: withStagedFiles(pending, draft, attachments) };
  });
}

// One record per refusal, even when several promises reject in the same
// millisecond. A chat owns its staged files until acceptance, explicit
// removal or close. A late failure must never recreate a closed chat.
export function failedSend(store, chatId, payload) {
  if (!store.chats[chatId] || (!payload.text && !payload.attachments?.length)) return store;
  return updateChat(store, chatId, chat => {
    // Let the user correct a stale quote in place. If they already started
    // another draft, the composer keeps this complete message in Unsent.
    const nonce = store.draftRevision + 1;
    if (payload.quote && !chat.restoreInput) return offerInput(chat, { ...payload, nonce, ifEmpty: true });
    return keepUnsent(chat, payload, nonce);
  });
}

// Retry and Discard can outlive the composer. Keep their pending state in
// the chat too, so coming back to it cannot submit the same message twice.
export function resolveFailedSend(store, chatId, id, state) {
  const failed = store.chats[chatId]?.failedSends;
  const index = failed?.findIndex(item => item.id === id) ?? -1;
  if (index < 0) return store;
  const failedSends = state === 'done' ? failed.filter(item => item.id !== id)
    : replacing(failed, index, { ...failed[index], pending: state });
  return updateChat(store, chatId, chat => ({ ...chat, failedSends }));
}

// Consume this exact request once. If the composer was occupied, save it
// in the same action. An unread follow-up has no live turn to retry.
export function inputRestored(store, chatId, nonce, occupied = false) {
  const chat = store.chats[chatId];
  const pending = chat?.restoreInput;
  if (!pending || pending.nonce !== nonce) return store;
  return updateChat(store, chatId, current => {
    const next = { ...current, restoreInput: null };
    return occupied ? keepReturned(next, pending, store.draftRevision + 1) : next;
  });
}

export function setReasoning(store, chatId, visible) {
  return updateChat(store, chatId, (chat) => (chat.reasoning === visible ? chat : { ...chat, reasoning: visible }));
}

export function chatsNeedingSnapshot(store) {
  return Object.values(store.chats).filter((chat) => !chat.hydrated).map((chat) => chat.id);
}

// Which snapshot to fetch now: `shown`, the selected chat, at once; else
// `next`, another one while the page is idle. A chat in `failed` (its last
// request just failed) waits, so it does not hold up the others.
export function snapshotTargets(waiting, selectedChatId, failed) {
  const ready = waiting.filter((id) => !failed.has(id));
  const shown = ready.includes(selectedChatId) ? selectedChatId : null;
  return { shown, next: shown ? null : ready[0] ?? null };
}

// ------------------------------------------------------------ view data --

const STATUS_VIEW = {
  working: { label: 'Working', tone: 'working' },
  awaiting_approval: { label: 'Needs approval', tone: 'attention' },
  idle: { label: '', tone: 'idle' },
};

// What the sidebar shows for one chat: a label, a tone for its icon, and
// whether it waits on the user.
// A chat whose browser waits on the user (withBrowserWaits) says for what.
const BROWSER_WAIT_LABEL = {
  handoff: 'Needs you in its browser',
  certificate: 'Choose a certificate in its browser',
  dialog: 'A page in its browser asks you',
};

// The window requests Welcome data only when the chat would show it.
// Work finishing in another process and a moved workspace also hide it.
export function chatActivity(chat, summary) {
  const backgroundWork = summary?.background === true;
  const workspaceMismatch = summary?.workspaceMismatch === true;
  const busy = chat.busy || backgroundWork;
  const waiting = Boolean(chat.prompt) || backgroundWork || workspaceMismatch;
  return { backgroundWork, workspaceMismatch, busy, waiting, empty: !chat.entries.length && !busy && !waiting };
}

export function chatStatusView(summary) {
  if (BROWSER_WAIT_LABEL[summary?.browserWait] && summary.status !== 'awaiting_approval') {
    return { status: 'awaiting_approval', tone: 'attention', label: BROWSER_WAIT_LABEL[summary.browserWait] };
  }
  // "done" means an unread reply. Its outcome supplies the label and
  // colour. Done itself is reserved for the user's action (#748).
  if (summary?.status === 'done' || summary?.status === 'error') {
    const { status, outcome } = summary;
    const { label } = CHAT_ENDINGS[chatEnd(outcome, status)];
    return { status, label, tone: status === 'error' ? 'error' : outcomeBadgeTone(outcome ?? 'Finished') };
  }
  const status = STATUS_VIEW[summary?.status] ? summary.status : 'idle';
  const view = { status, ...STATUS_VIEW[status] };
  if (status === 'awaiting_approval' && summary.promptKind && summary.promptKind !== 'confirm') view.label = 'Needs your answer';
  if (status === 'working' && summary.browserPaused === true) view.detail = BROWSER_PAUSED;
  else if (status === 'working' && summary.phase && !['Ready', 'Starting', 'Streaming'].includes(summary.phase)) view.detail = String(summary.phase).slice(0, 80);
  return view;
}

// What a working chat says while the user has one of its browser tabs
// (Take over, #848), in its status line and its sidebar row; the Browser
// panel says the same in its own words under the page.
export const BROWSER_PAUSED = 'Paused: you have the browser';

// The phase a chat's live status line shows: Paused while the user has one
// of its browser tabs and it works (summary.browserPaused), else its own.
export function livePhase(phase, summary, busy) {
  return busy && summary?.browserPaused === true ? BROWSER_PAUSED : phase;
}

// Whether Undo on a "… is Done" notice shows the chat it brings back: after
// the user's own Done, yes (they were in that chat); after Gizmo marked it
// Done, no: the user has moved on and stays where they are (#825 round 5).
export const undoShowsChat = notice => !notice?.byOrion;

export function chatTitle(summary) {
  const title = typeof summary?.title === 'string' ? summary.title.trim() : '';
  return (title || BRAND).slice(0, MAX_TITLE);
}

// "now", "5m", "3h", "Yesterday", or a short date.
export function relativeTime(time, now = Date.now()) {
  if (!Number.isFinite(time)) return '';
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const day = new Date(time), today = new Date(now);
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (day.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return formatDate(day, { month: 'short', day: 'numeric' });
}

// How long a finished turn took. A turn rebuilt from a snapshot has no real
// timestamps, so its steps' own durations stand in.
export function turnDuration(turn, entries) {
  if (turn.replayed) {
    const total = entries.reduce((sum, entry) => sum + (entry.role === 'STEP' && Number.isFinite(entry.duration_ms) ? entry.duration_ms : 0), 0);
    return total > 0 ? total : null;
  }
  return Number.isFinite(turn.finishedAt) ? turn.finishedAt - turn.startedAt : null;
}

// The badge beside a reply; plain Finished has none.
export function outcomeView(outcome) {
  if (!outcome || outcome === 'Finished') return null;
  return { label: String(outcome), tone: outcomeBadgeTone(outcome) };
}

// The one line a finished turn folds into: "6 steps · 41s · 1 failed".
// showUsage: its tokens and cost too (Settings, Behavior; off for new installs).
export function foldSummary(entries, turn, { showUsage = true } = {}) {
  const { work } = splitTurn(replyFlow(entries));
  // A subagent's steps are counted in its own row, not the turn's.
  const steps = work.filter((entry) => entry.role === 'STEP' && !entry.parent);
  const failed = steps.filter((step) => step.status === 'failed').length;
  const stopped = steps.filter((step) => step.status === 'stopped').length;
  const parts = [];
  if (steps.length) parts.push(`${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`);
  else if (work.some((entry) => entry.role === 'THINKING')) parts.push('Thought');
  else parts.push('Worked');
  const duration = turnDuration(turn, entries);
  if (duration !== null) parts.push(formatElapsed(duration));
  if (failed) parts.push(`${failed} failed`);
  if (stopped) parts.push(`${stopped} stopped`);
  if (turn.usage && showUsage) parts.push(turn.usage);
  // A failed step, or an outcome that failed or did not end properly.
  const attention = failed > 0 || (Boolean(turn.outcome) && isFailure(turn.outcome));
  return { text: parts.join(' · '), steps: steps.length, failed, stopped, attention };
}

// The live status line of a running turn: what Gizmo is doing right now.
export function liveLabel(entries, phase) {
  const value = String(phase ?? '').trim();
  if (value === 'Ready') return null;
  if (value === BROWSER_PAUSED) return value;
  if (value === 'Streaming') return entries.at(-1)?.role === 'THINKING' ? 'Thinking' : 'Writing';
  const running = entries.filter((entry) => entry.role === 'STEP' && entry.status === 'running' && !entry.parent);
  const agents = running.filter((entry) => String(entry.label ?? '').startsWith('Subagent ')).length;
  if (agents > 1 && agents === running.length) return `${agents} subagents working`;
  if (running.length > 1) return `Running ${running.length} steps`;
  return value || 'Working';
}

// Splits a step label from describeTool ("Reading · notes.md") into what it
// does and what it acts on.
export function stepParts(label) {
  const text = String(label ?? '');
  const split = text.indexOf(' · ');
  return split === -1 ? { action: text, target: '' } : { action: text.slice(0, split), target: text.slice(split + 3) };
}

// Long output is shown collapsed to its first lines.
const OUTPUT_PREVIEW_LINES = 12;
export function outputPreview(text, lines = OUTPUT_PREVIEW_LINES) {
  const all = String(text ?? '').replace(/\s+$/, '').split('\n');
  return { text: all.slice(0, lines).join('\n'), total: all.length, truncated: all.length > lines };
}

// ------------------------------------------------------------- approvals --

export const RISK_CATEGORIES = {
  destructive: 'Destructive', system_config: 'System configuration', process_power: 'Processes and power',
  privilege: 'Elevated privileges', remote_code: 'Remote code', credentials: 'Credentials', accounts: 'Accounts',
  git_data_loss: 'Git data loss', network_exposure: 'Network exposure', desktop_takeover: 'Desktop takeover',
  remote_loss: 'Live resources', data_transfer: 'Sends or publishes',
};
const RISK_LINE = /^⚠ Risky command: /;
const text = boundedText;

const TARGET_LINE = /^(Targets \(\d+ hosts?\): |Always asks: )/;

// run_remote target hosts for the approval card: { count, hosts, reasons,
// production } or null.
function targetsView(targets) {
  if (!targets || typeof targets !== 'object' || !Array.isArray(targets.hosts)) return null;
  const hosts = targets.hosts.slice(0, 100).filter((host) => host && typeof host.name === 'string')
    .map((host) => ({ name: text(host.name, 80), production: host.production === true, readOnly: host.read_only === true,
      ...(host.destination ? { destination: text(host.destination, 350) } : {}) }));
  const count = Number.isSafeInteger(targets.count) && targets.count >= hosts.length ? targets.count : hosts.length;
  const reasons = (Array.isArray(targets.reasons) ? targets.reasons : []).slice(0, 5).map((reason) => text(reason, 300)).filter(Boolean);
  return { count, hosts, reasons, production: hosts.filter((host) => host.production).length };
}

// The request itself, from an approval's label. Main leads the label with
// the lines the card shows from the prompt's data instead (the subagent that
// asked, the target hosts, the findings), then a blank line. Only that
// leading block is dropped. A later line that reads like one of them is part
// of the command or text being approved, written by the model, and stays in
// sight (#626).
function approvalDetails(label, { agent, risky, targets }) {
  const lines = label.split('\n');
  let start = agent && lines[0] === `Requested by the ${agent} subagent` ? 1 : 0;
  while (start < lines.length && ((targets && TARGET_LINE.test(lines[start])) || (risky && RISK_LINE.test(lines[start])))) start++;
  if (start === 0) return label;
  while (lines[start] === '') start++;
  return lines.slice(start).join('\n');
}

// Keep the classifier and the default decision independent of presentation.
// Only a matching host-generated summary can take the place of a warning.
// A pipeline, an uncertain target or another risk always keeps its own text.
function approvalWarnings(findings, effect) {
  const seen = new Set();
  return findings.filter(({ category, label, reason }) => {
    const key = JSON.stringify([category, label, reason]);
    if (seen.has(key)) return false;
    seen.add(key);
    return !(effect?.includesContents && effect.undoable === 'no' &&
      category === 'destructive' && label === 'Deletes files recursively' &&
      reason === 'a recursive delete can remove whole folder trees');
  });
}

// What an approval card shows: the tool, a description, the details without
// the leading warning lines (shown as findings instead), and the findings.
export function approvalView(prompt) {
  const findings = (Array.isArray(prompt?.risk?.findings) ? prompt.risk.findings : []).slice(0, 20)
    .filter((finding) => finding && typeof finding === 'object')
    .map((finding) => ({ category: text(finding.category, 40), categoryLabel: RISK_CATEGORIES[finding.category] ?? '',
      label: text(finding.label, 200), reason: text(finding.reason, 500) }))
    .filter((finding) => finding.label || finding.reason);
  const risky = findings.length > 0;
  // A command that runs as Administrator (run_shell_elevated): never
  // "Always allow", and Deny is the default like for risky actions.
  const elevated = prompt?.elevated === true;
  const targets = targetsView(prompt?.targets);
  // The card shows the requesting subagent as a badge.
  const agent = text(prompt?.agent, 40);
  const details = approvalDetails(text(prompt?.label, MAX_APPROVAL_LABEL), { agent, risky, targets });
  const required = prompt?.reviewRequired === true;
  const allowAlways = prompt?.allowAlways === true && !elevated && !required;
  // What, Where, Undo and Why (src/approval-wording.js): the same lines the
  // terminal shows; none when the call could not be described.
  const effect = effectView(prompt?.effect);
  // Sharing is irreversible. Keep the exact question in view and focus
  // Don't allow even when the user can opt into automatic invitations.
  const careful = risky || required || effect?.kind === 'invite_bot' || Boolean(targets?.reasons.length);
  return {
    effect, lines: effect ? effectLines(effect, prompt?.reason) : [],
    tool: text(prompt?.tool, 120), description: text(prompt?.description, 300), details, risky,
    findings: approvalWarnings(findings, effect), elevated, targets,
    agent,
    allowAlways, defaultAction: careful || elevated ? 'deny' : 'approve',
    ...(allowAlways && prompt?.allowBot === true && text(prompt.approvalOwner, 100) && text(prompt.alwaysScope, 2_000)
      ? { allowTask: prompt.allowTask === true, allowBot: true, approvalOwner: text(prompt.approvalOwner, 100) } : {}),
    // What "Always allow" saves, or why it is not offered.
    alwaysScope: allowAlways ? text(prompt?.alwaysScope, 2_000) : '',
    alwaysUnavailable: prompt?.allowAlways === true || elevated ? '' : text(prompt?.alwaysUnavailable, 500),
    title: effect ? effect.title
      : risky ? (elevated ? 'Risky action as Administrator: approve?' : 'Risky action: approve?')
        : text(prompt?.title, 200) || (elevated ? 'Run as Administrator?' : 'Allow this action?'),
  };
}

const byNewest = (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0);

// The chats' summaries with what each one's browser waits on the user for
// (browserWait), from the browser's state (browser-panel-view.js:
// [{ chat, kind }]), and whether the user has taken over one of its tabs
// (browserPaused; paused: [chatId], #848). The list itself when neither.
export function withBrowserWaits(list, waiting, paused = []) {
  const hasWaits = Array.isArray(waiting) && waiting.length > 0, hasPaused = Array.isArray(paused) && paused.length > 0;
  if (!hasWaits && !hasPaused) return list;
  const kinds = new Map(hasWaits ? waiting.map(item => [item.chat, item.kind]) : []);
  const pausedIds = new Set(hasPaused ? paused : []);
  return list.map(summary => {
    if (!kinds.has(summary.id) && !pausedIds.has(summary.id)) return summary;
    return { ...summary, ...(kinds.has(summary.id) ? { browserWait: kinds.get(summary.id) } : {}), ...(pausedIds.has(summary.id) ? { browserPaused: true } : {}) };
  });
}

// All requests for the sidebar opener, including browser handoffs.
// Unread results have their own indicator.
export const waitingOnUser = list => list.filter(item => !item.settled &&
  (item.status === 'awaiting_approval' || item.status === 'error' || item.browserWait)).length;

// A chat that waits for the user's approval or answer, said in one line for
// a place where the chats are out of sight (the browser has the whole pane):
// { chatId, text }, or null when none waits. The shown chat comes first, then
// the newest. bots: the user's bots, whose chats go by the bot's name.
export function awaitingUserNotice(list, selectedChatId, bots = null) {
  const waiting = list.filter(summary => summary.status === 'awaiting_approval').sort(byNewest);
  const summary = waiting.find(item => item.id === selectedChatId) ?? waiting[0];
  if (!summary) return null;
  const wants = summary.promptKind && summary.promptKind !== 'confirm' ? 'your answer' : 'your approval';
  if (summary.id === selectedChatId) return { chatId: summary.id, text: `Waiting for ${wants}.` };
  const bot = summary.botId && Array.isArray(bots) ? bots.find(item => item.id === summary.botId) : null;
  return { chatId: summary.id, text: `${bot?.name || chatTitle(summary)} needs ${wants}.` };
}

// A chat can be marked Done once it has a conversation and is not working
// (Done is "settle" in code and stored data).
export function canSettle(summary) {
  return Boolean(summary?.sessionId) && !summary.botId && !summary.settled && !summary.kept && !summary.pending &&
    !summary.hasDraft && !summary.workspaceMismatch && !summary.browserWait && !summary.browserPaused &&
    !['working', 'awaiting_approval'].includes(summary.status);
}
