// What the window does with chats: open, make, rename, mark Done (settle),
// keep, delete and close them, resume and manage saved conversations, run and teach bots, switch
// models, and everything the shown chat's controls ask for. The chat view
// reads the per-chat actions from ChatActionsContext (useChatActions); the
// sidebar and pages get the window's handlers as props.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { MAIN_BOT } from './bot-appearance.js';
import { CHAT_LIMIT } from '../chat-capacity.js';
import { heldSkillCommand, reusableChat, reviewDraft, reviewDraftProblem } from './workspace-view.js';
import { parseInput } from '../../message-input.js';
import { addHistoryAttachment, prepareFileDraft } from './file-draft.js';
import { historyArtifact } from './search-view.js';
import { chatTitle, undoShowsChat } from './chat-store.js';
import { hasDraftFiles, hasUnsent } from './composer-input.js';

export const api = window.orion;

export const ChatActionsContext = createContext(null);
// The actions for the shown chat's controls (one object, one identity).
export const useChatActions = () => useContext(ChatActionsContext);

// How long the completed conversation notice offers Undo.
const DONE_NOTICE_MS = 10_000;

// storeRef: the chat store, current. layout: useWorkspaceLayout's; pages:
// usePageRequests'. Only their stable functions are used.
export function useChatHandlers({ store, storeRef, dispatch, report, setToast, layout, pages, reloadBots, setProviders, showResult, closeDetails }) {
  const { beginVisit, showChat, openPage, closeSidebarIfNarrow } = layout;
  const { navigate, compose, showBots, showMemory } = pages;
  const drafts = useRef(new Map());
  const deliveries = useRef(new Map());
  const sideDrafts = useRef(new Set()); // chats with text in a side question's follow-up box
  const [fileRevision, setFileRevision] = useState(0);
  const scrolls = useRef(new Map());
  const recovering = useRef(new Set());
  const savedDraft = useCallback(chatId => {
    const draft = drafts.current.get(chatId);
    const chat = storeRef.current.chats[chatId];
    const current = draft?.text || draft?.quote || hasDraftFiles(draft) ? draft : chat?.restoreInput ?? draft;
    // The roster can surface an unsent message without ever handing its
    // contents to another composer or the restart draft.
    const result = chat?.failedSends.length ? { ...current, failedCount: chat.failedSends.length } : current;
    return !deliveries.current.has(chatId) && !sideDrafts.current.has(chatId) ? result
      : { ...result, ...(deliveries.current.has(chatId) && { sending: true }), ...(sideDrafts.current.has(chatId) && { sideText: true }) };
  }, [store.draftRevision, fileRevision]);
  // Main needs to protect every draft, including a failed send or a
  // restored message whose composer isn't mounted. Never send its contents.
  // Main outlives this window, so an empty composer is reported once too:
  // the window before a crash or reload may have left its draft counted.
  // Wait for the snapshot, which can bring back text or files.
  const reportedDrafts = useRef(new Map()); // chat id -> { occupied, update }
  const noteDraft = chatId => {
    const occupied = hasUnsent(savedDraft(chatId));
    const known = reportedDrafts.current;
    const last = known.get(chatId);
    if (last?.occupied === occupied) return occupied ? last.update : undefined;
    if (!last && !occupied && storeRef.current.chats[chatId]?.hydrated === false) return undefined;
    const next = { occupied };
    known.set(chatId, next);
    next.update = api.chats.setDraft(chatId, occupied).catch(error => {
      if (known.get(chatId) === next) known.delete(chatId);
      if ((last || occupied) && storeRef.current.chats[chatId]) report(error, chatId);
      return false;
    });
    return occupied ? next.update : undefined;
  };
  const loading = Object.values(store.chats).filter(chat => chat.hydrated === false).length;
  useEffect(() => {
    for (const { id } of store.list) noteDraft(id);
    for (const id of reportedDrafts.current.keys()) if (!store.chats[id]) reportedDrafts.current.delete(id);
  }, [store.list, savedDraft, loading]);
  const [workspacePrompt, setWorkspacePrompt] = useState(null); // { sessionId, system }: resuming it asks first
  // Discard only after a confirmed close, including a removed specialist.
  useEffect(() => {
    for (const map of [drafts.current, scrolls.current]) {
      for (const id of map.keys()) if (!store.chats[id]) map.delete(id);
    }
  }, [store.list]);

  // Restart can bring back one composer's draft. A hidden update must
  // leave every draft alone, including drafts in other chats.
  const canRestart = useCallback(restoreId => storeRef.current.list.every(({ id }) => {
    // A reload may still be discovering staged files in a hidden chat.
    const chat = storeRef.current.chats[id];
    if (chat?.hydrated === false || chat?.attachmentRequests?.length) return false;
    const draft = savedDraft(id);
    // A quote points at a reply in this window. The restored draft can't
    // carry it, so the user sends or removes it first. Nor a side question's text.
    return id === restoreId ? !draft?.failedCount && !draft?.quote && !draft?.sideText : !hasUnsent(draft);
  }), []);
  const restoreUnsent = useCallback(({ chatId, text, mode, review }) => {
    dispatch({ type: 'restore-unsent', chatId, text, mode, review, nonce: Date.now() });
  }, []);
  const rename = useCallback((chatId, title) => { api.chats.rename(chatId, title).catch(error => report(error, chatId)); }, []);
  // "<title>" is Done, with Undo (board M2): { chatId, title,
  // byOrion } or null. byOrion: Gizmo marked it Done (#748).
  const [doneNotice, setDoneNotice] = useState(null);
  useEffect(() => {
    if (!doneNotice) return undefined;
    const timer = setTimeout(() => setDoneNotice(null), DONE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [doneNotice]);
  // Done (settled true) saves the conversation and Gizmo shows a new
  // chat, which the main process picks; false brings it back.
  const settle = useCallback((chatId, settled, suggestion) => {
    const state = storeRef.current;
    const summary = state.list.find(item => item.id === chatId);
    if (settled && (!summary || state.selectedChatId !== chatId)) return;
    if (settled && hasUnsent(savedDraft(chatId))) {
      setToast('Send or clear the draft before finishing this conversation.');
      return;
    }
    api.chats.settle(chatId, settled, suggestion)
      .then(() => setDoneNotice(settled ? { chatId, title: chatTitle(summary) } : null))
      .catch(error => report(error, chatId));
  }, []);
  // Only the user's own Done brings the item back into view on Undo,
  // and only if they haven't moved on while the change is saved.
  // Done made main show a new chat, so showing this one tells main too
  // (activate), or main would go on treating the new chat as shown (#996).
  const undoDone = useCallback(() => {
    const notice = doneNoticeRef.current;
    setDoneNotice(null);
    if (!notice) return;
    const stillHere = undoShowsChat(notice) ? beginVisit() : null;
    api.chats.settle(notice.chatId, false).then(() => { if (stillHere?.()) showChat(notice.chatId); }).catch(error => report(error, notice.chatId));
  }, []);
  const doneNoticeRef = useRef(null);
  doneNoticeRef.current = doneNotice;
  useEffect(() => {
    // Continuing a Done chat from History also undoes it.
    const notice = doneNoticeRef.current;
    if (notice && !store.list.some(chat => chat.id === notice.chatId && chat.settled)) setDoneNotice(null);
  }, [store.list]);
  const dismissDone = useCallback(() => setDoneNotice(null), []);
  // Gizmo marked a chat Done after the user had seen it and left it.
  const showDoneByOrion = useCallback(({ chatId, title }) => setDoneNotice({ chatId, title, byOrion: true }), []);
  // Delete in the chat's menu, once its dialog has been confirmed.
  const deleteChat = useCallback(chatId => {
    return api.chats.delete(chatId).catch(error => report(error, chatId));
  }, []);
  // End a specialist's session without deleting its messages.
  const closeChat = useCallback(chatId => {
    if (hasUnsent(savedDraft(chatId))) {
      setToast('Send or clear this bot’s unsent messages before ending the session.');
      return;
    }
    api.chats.close(chatId).catch(error => report(error, chatId));
  }, []);
  const closeIdle = useCallback(summary => {
    if (hasUnsent(savedDraft(summary.id))) throw new Error('Send or clear this draft before closing the conversation.');
    return api.chats.closeIdle(summary.id, summary.sessionId ?? '');
  }, []);

  const resume = useCallback(async (sessionId, here = false) => {
    const stillHere = beginVisit();
    const current = reusableChat(storeRef.current, savedDraft(storeRef.current.selectedChatId));
    try {
      const chatId = current ? (await api.chats.resume(current.id, sessionId, here)).chatId : (await api.chats.openSession(sessionId, here)).id;
      if (!stillHere()) return;
      setWorkspacePrompt(null);
      showChat(chatId, false);
    } catch (error) {
      // A session from another workspace asks before resuming here.
      if (!here && error.message.includes('different workspace')) {
        const system = await api.chats.savedSystemFolder(sessionId).catch(() => null);
        if (stillHere()) setWorkspacePrompt({ sessionId, system });
      } else report(error);
    }
  }, []);
  const openSession = useCallback(id => resume(id), []);
  const openHistoryChat = useCallback(async (chatId, row) => {
    const state = storeRef.current;
    const current = state.list.find(item => item.botId === row.owner);
    const draft = current && savedDraft(current.id);
    if (hasUnsent(draft)) {
      setToast('Send or clear this bot’s draft before switching conversations.');
      return;
    }
    const stillHere = beginVisit();
    try {
      const opened = await api.openHistoryChat(chatId, row.sessionId, row.reference);
      if (stillHere()) showChat(opened.id, false);
    } catch (error) { report(error); }
  }, []);
  const cancelWorkspacePrompt = useCallback(() => setWorkspacePrompt(null), []);

  // Setup is done (Settings, Models or the first-run screens): the chat
  // starts. Resolves what ready() does ({ activeChatId }), or null when
  // setup was done already.
  const finishSetup = async () => {
    const { setupRequired, setupRequest } = storeRef.current;
    if (!setupRequired) return null;
    // Leave setup mounted for a retry if startup fails. A new setup request
    // from the starting chat takes precedence over this one finishing.
    const started = await api.ready();
    dispatch({ type: 'setup-done', request: setupRequest });
    openPage('chat');
    return started;
  };
  // A chat's model (from its picker, or the shown chat from Settings), which
  // also becomes the default for new chats. During first-run setup there is
  // no chat yet: it sets the default and finishes setup.
  const switchModel = useCallback(async (providerId, modelId, chatId) => {
    const target = storeRef.current.setupRequired ? undefined : chatId ?? storeRef.current.selectedChatId ?? undefined;
    try { setProviders(await api.useModel(providerId, modelId, target)); await finishSetup(); } catch (error) { report(error, chatId); }
  }, []);
  // "Show reasoning in replies": shown at once; main owns the setting (#502)
  // and its reasoning-visible event confirms it, or the box goes back.
  const setReasoningVisible = useCallback((chatId, visible) => {
    dispatch({ type: 'reasoning', chatId, visible });
    api.chats.setReasoning(chatId, visible).catch(error => { dispatch({ type: 'reasoning', chatId, visible: !visible }); report(error, chatId); });
  }, []);

  // Gizmo reuses its current work. Only a specialist has a job id to
  // send to the bot service.
  const openBot = useCallback(async (botId, { blank = false } = {}) => {
    closeSidebarIfNarrow();
    const current = botId === MAIN_BOT && (blank
      ? reusableChat(storeRef.current, savedDraft(storeRef.current.selectedChatId))?.id
      : layout.currentMain());
    if (current) { showChat(current); return current; }
    const stillHere = beginVisit();
    try {
      const opened = botId === MAIN_BOT ? await api.chats.create() : await api.bots.chat(botId);
      if (!stillHere()) return null;
      showChat(opened.id, false);
      return opened.id;
    } catch (error) { report(error); return null; }
  }, []);
  const newConversation = useCallback(async chatId => {
    const state = storeRef.current;
    const current = state.list.find(item => item.id === chatId);
    if (!current || chatId !== state.selectedChatId) return;
    const draft = savedDraft(chatId);
    if (current.botId && hasUnsent(draft)) {
      setToast('Send or clear this bot’s draft before starting a new conversation.');
      return;
    }
    const stillHere = beginVisit();
    try {
      // A restore or failed send can arrive while its composer is unmounted.
      // Check every candidate before main chooses a blank or evicts a Done.
      const updates = state.list.map(item => noteDraft(item.id)).filter(Boolean);
      if (updates.length && (!(await Promise.all(updates)).every(Boolean) || !stillHere())) return;
      const opened = await api.chats.newConversation(chatId);
      if (stillHere()) showChat(opened.id, false);
    } catch (error) {
      if (error.message.includes(CHAT_LIMIT) && stillHere()) navigate('bot-history');
      else report(error, chatId);
    }
  }, []);
  const openWork = useCallback(chatId => {
    layout.showChatInView(chatId);
  }, []);
  const attachHistoryFile = useCallback(async (chatId, row, choose, visible) => {
    const stillHere = beginVisit();
    return addHistoryAttachment({ chatId, row, choose, current: () => stillHere() && visible() }, {
      api, state: () => storeRef.current, savedDraft: id => drafts.current.get(id),
      saveDraft(id, draft) {
        drafts.current.set(id, draft);
        noteDraft(id);
        setFileRevision(revision => revision + 1);
        layout.showChatInView(null);
      },
    });
  }, []);
  const continueReview = useCallback(async (item, ticket, edit) => {
    const { chats, list } = storeRef.current;
    const existing = item.owner !== MAIN_BOT && list.find(chat => chat.botId === item.owner);
    if (existing && chats[existing.id]) {
      const problem = reviewDraftProblem(chats[existing.id], existing, savedDraft(existing.id), 'reviewing a new step');
      if (problem) throw new Error(problem);
    }
    const stillHere = beginVisit();
    const { chatId } = await api.review.continue(item.id, ticket, edit);
    if (stillHere()) openWork(chatId);
  }, [savedDraft]);
  // Gizmo can start a separate conversation. A specialist has just one,
  // which may still be restoring its previous task when openBot resolves.
  const [pendingDraft, setPendingDraft] = useState(null);
  const composeForBot = useCallback(async (botId, text, { invite = false } = {}) => {
    const chatId = await openBot(botId);
    if (!chatId) return;
    if (parseInput(text).isCommand) setPendingDraft({ chatId, stillHere: beginVisit(), text, command: true });
    else compose(text, { chatId, append: true, invite });
  }, []);
  const reviewRun = useCallback(async id => {
    const stillHere = beginVisit();
    // Resolve the exact report and its current owner again. Never reuse
    // a search snippet or a conversation from a later run.
    const run = await api.review.detail(id);
    if (!stillHere()) return;
    const { owner } = run.source;
    const chatId = await openBot(owner, { blank: true });
    if (chatId) setPendingDraft({ chatId, owner, stillHere: beginVisit(), text: reviewDraft(run) });
  }, []);
  useEffect(() => {
    if (!pendingDraft) return;
    const { chatId, owner, stillHere, text, command } = pendingDraft;
    if (!stillHere()) { setPendingDraft(null); return; }
    const chat = store.chats[chatId];
    const summary = store.list.find(item => item.id === chatId);
    if (!chat?.hydrated || !summary?.ready || store.selectedChatId !== chatId) return;
    // Starting also reports 'working'. Wait for the restored continuation.
    if (summary.status === 'working' && !chat.busy && !summary.background) return;
    setPendingDraft(null);
    // A review belongs to the bot that ran the task.
    if (owner && (summary.botId ?? MAIN_BOT) !== owner) { setToast('The bot for this report changed. Open the report again.'); return; }
    const draft = savedDraft(chatId);
    const held = command && heldSkillCommand(text, chat.conversation, draft);
    if (held) { dispatch({ type: 'send-failed', chatId, payload: held }); return; }
    const problem = reviewDraftProblem(chat, summary, draft, command ? 'starting a skill' : undefined);
    if (problem) { setToast(problem); return; }
    // A report can be open in a modal on this very same chat. Uncover
    // the composer before it takes focus for the new draft.
    if (owner) closeDetails();
    compose(text, { chatId, command });
  }, [pendingDraft, store, savedDraft, layout.page, closeDetails, compose]);
  // Review deletion over the current chat or editor, keeping its drafts on Cancel.
  const [removingBot, setRemovingBot] = useState(null);
  const cancelBotRemoval = useCallback(() => setRemovingBot(null), []);
  const manageBot = useCallback((botId, section) => {
    if (section !== 'delete') return showBots(botId, section);
    if (botId === MAIN_BOT) return;
    setRemovingBot(botId);
    reloadBots();
  }, []);
  const newBot = useCallback(() => showBots('new'), []);
  const runBot = useCallback(botId => { api.bots.action(botId, 'run').then(reloadBots, report); }, []);
  // A source stays beside the conversation that asked about the result.
  // A notification brings up the task in its owner's own chat.
  const openResult = useCallback(({ taskId, owner, started }, opener, chatId = storeRef.current.selectedChatId) => {
    if (storeRef.current.drawerOpen) dispatch({ type: 'drawer', open: false });
    layout.hidePanel();
    showResult({ chatId, taskId, owner, started, opener });
  }, []);
  const openRun = useCallback(({ bot, jobId, session }) => {
    if (bot) return openBot(jobId);
    if (session) return resume(session);
    if (typeof jobId === 'string' && jobId) return showBots(null, 'tasks', jobId);
    return navigate('schedule');
  }, []);
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type !== 'open-run') return;
    if (event.thread) {
      const owner = event.botId ?? MAIN_BOT;
      openBot(owner).then(chatId => { if (chatId) openResult({ owner, taskId: event.jobId, started: event.started }, null, chatId); });
    } else openRun({ bot: event.botId, jobId: event.botId || event.jobId, session: event.sessionId });
  }), []);
  // The shown chat's controls (ChatView), through ChatActionsContext.
  const chatActions = useMemo(() => ({
    async openWorkSource(chatId, owner, id) {
      const stillHere = beginVisit();
      try {
        const items = await api.chats.openWork(chatId);
        if (!stillHere()) return;
        const source = items.find(item => item.id === id)?.source;
        if (!source) setToast('That conversation is no longer available.');
        else if (source.chatId) openWork(source.chatId);
        else if (owner === MAIN_BOT) openSession(source.sessionId);
        else openHistoryChat(chatId, { ...source, owner });
      } catch (error) { report(error, chatId); }
    },
    submit: (...args) => api.chats.submit(...args),
    // The input empties before the bridge accepts a send. Keep ownership
    // until it resolves, even if the composer is unmounted in the meantime.
    sending(chatId) {
      const pending = deliveries.current;
      pending.set(chatId, (pending.get(chatId) ?? 0) + 1);
      noteDraft(chatId);
      return () => {
        if (pending.get(chatId) > 1) pending.set(chatId, pending.get(chatId) - 1);
        else pending.delete(chatId);
        setFileRevision(revision => revision + 1);
      };
    },
    resumeHere: (sessionId, here = true) => resume(sessionId, here),
    sendFailed: (chatId, payload) => dispatch({ type: 'send-failed', chatId, payload }),
    async resolveSend(chatId, id, action, perform) {
      const item = storeRef.current.chats[chatId]?.failedSends.find(entry => entry.id === id);
      if (!item || item.pending || recovering.current.has(id)) return;
      const update = state => dispatch({ type: 'resolve-send', chatId, id, state });
      recovering.current.add(id);
      try {
        if (action === 'restore') perform();
        else {
          update(action);
          await perform();
        }
        update('done');
      } catch (error) {
        update(null);
        report(error, chatId);
      } finally { recovering.current.delete(id); }
    },
    showHelp: topic => pages.showHelp(topic),
    updateTask: async (chatId, text, turn, quote) => {
      const state = await api.chats.taskState(chatId);
      if (!turn || state.turn !== turn || !state.taskId || !(await api.chats.updateTask(chatId, state.taskId, text, quote))) {
        throw new Error('Your follow-up did not reach the task. It may have just finished.');
      }
    },
    // A side question (/btw): its answer arrives as 'side' events. Closing
    // the panel stops a question at once. Only the view waits for the animation.
    sideQuestion: (chatId, question) => api.chats.sideQuestion(chatId, question),
    dismissSide: (chatId, id, delay) => {
      setTimeout(() => dispatch({ type: 'side-dismiss', chatId, id }), delay);
      api.chats.dismissSide(chatId, id).catch(() => { /* already answered or closed */ });
    },
    stop: chatId => { api.chats.cancel(chatId).catch(error => report(error, chatId)); },
    closeAdmin: chatId => { api.chats.closeAdmin(chatId).catch(error => report(error, chatId)); },
    // The folder the chat works in; the main process shows the folder dialog.
    pickDirectory: chatId => { api.chats.pickDirectory(chatId).catch(error => report(error, chatId)); },
    openDirectory: chatId => { api.chats.openDirectory(chatId).catch(error => report(error, chatId)); },
    // "Show in folder" for a file a reply wrote (an id from its 'turn-files' event).
    revealFile: (chatId, fileId) => { api.chats.revealFile(chatId, fileId).catch(error => report(error, chatId)); },
    clearDirectory: chatId => { api.chats.clearDirectory(chatId).catch(error => report(error, chatId)); },
    settle, deleteChat, rename,
    draftAnswer: (chatId, id, text) => dispatch({ type: 'draft-answer', chatId, id, text }),
    answer: (chatId, requestId, value) => { api.chats.answer(chatId, requestId, value).catch(error => report(error, chatId)); },
    answerCredential: (chatId, requestId, value) => { api.chats.answerCredential(chatId, requestId, value).catch(error => report(error, chatId)); },
    keep: (chatId, kept) => api.chats.keep(chatId, kept).catch(error => report(error, chatId)),
    forceQuit: () => api.forceQuit().catch(report),
    attach: pages.requestAttach,
    navigate, report, useModel: switchModel, openRun, openResult, reviewRun,
    // The chat with a bot: run the bot unattended, open its page, close the chat.
    runBot, manageBot, closeChat, newBot, newConversation,
    // Read the active composer at click time, even before its occupancy
    // has made a round trip to main.
    hasDraft: chatId => hasUnsent(savedDraft(chatId)),
    isBlank: chatId => reusableChat(storeRef.current, savedDraft(chatId))?.id === chatId,
    specialistDraft: draft => showBots('new', 'profile', null, null, draft),
    taskDraft: (botId, draft) => showBots(botId ?? MAIN_BOT, 'tasks', null, draft),
    draftSkill: (botId, text) => {
      const { selectedChatId: chatId, chats, list } = storeRef.current;
      const current = list.find(item => item.id === chatId);
      if (!current || !chats[chatId] || (current.botId ?? MAIN_BOT) !== (botId ?? MAIN_BOT)) return;
      const problem = reviewDraftProblem(chats[chatId], current, savedDraft(chatId), 'drafting a skill');
      if (problem) setToast(problem);
      else compose(text, { chatId });
    },
    briefDraft: (botId, text) => {
      const owner = botId ?? MAIN_BOT;
      const { selectedChatId, list } = storeRef.current;
      const current = list.find(item => item.id === selectedChatId);
      if (current && (current.botId ?? MAIN_BOT) === owner) compose(text, { chatId: current.id, append: true });
      else composeForBot(owner, text);
    },
    toggleActivity: () => dispatch({ type: 'drawer' }),
    toggleBrowser: layout.toggleBrowser,
    // An artifact card: the document in the Files panel.
    openLibrary: (botId, kind, name) => kind === 'memory' ? showMemory(botId ?? MAIN_BOT, name) : showBots(botId ?? MAIN_BOT, 'skills', name),
    openArtifact: layout.showArtifact,
    openHistoryFile: (chatId, row) => {
      const file = historyArtifact(storeRef.current.chats[chatId], row);
      if (!file) throw new Error('This file changed. Refresh history to find it again.');
      layout.showChatInView(chatId);
      layout.showArtifact(chatId, file.id);
    },
    fileDraft: async request => {
      const prepared = await prepareFileDraft(request, {
        api, state: () => storeRef.current, savedDraft, input: () => document.getElementById('input'), compose,
      });
      if (prepared) layout.showChatInView(null);
      return prepared;
    },
    // The header's Files button (toggleArtifacts in workspace-layout.js).
    toggleArtifacts: layout.toggleArtifacts,
    saveDraft(chatId, value) {
      const previous = drafts.current.get(chatId);
      drafts.current.set(chatId, value);
      noteDraft(chatId);
      // A cancelled picker or a failed copy can finish with no composer
      // mounted. Release only its own marker so the roster and End session
      // see the current draft. A successful batch still needs its composer.
      const { staging } = value;
      if (!staging?.ready || staging === previous?.staging) return;
      staging.ready.then(added => {
        const current = drafts.current.get(chatId);
        if (added.length || current?.staging !== staging) return;
        drafts.current.set(chatId, { ...current, staging: null });
        noteDraft(chatId);
        setFileRevision(revision => revision + 1);
      });
    },
    sideDraft(chatId, typed) {
      if (typed) sideDrafts.current.add(chatId); else sideDrafts.current.delete(chatId);
      noteDraft(chatId);
    },
    saveSelection(chatId, field) {
      const draft = drafts.current.get(chatId);
      if (!draft?.text || draft.text !== field?.value) return;
      const selection = [field.selectionStart, field.selectionEnd, field.selectionDirection];
      drafts.current.set(chatId, { ...draft, selection, scrollTop: field.scrollTop });
    },
    saveScroll: (chatId, value) => scrolls.current.set(chatId, value),
    consumeCompose: pages.consumeCompose,
    inputRestored: (chatId, nonce, occupied) => dispatch({ type: 'input-restored', chatId, nonce, occupied }),
    // View or Undo on a "learned" notice in a chat.
    // A bot's notebook update (kind 'notebook', name: the bot's id) opens
    // that bot's page, and Undo puts back the notebook it replaced (refused
    // once the notebook is no longer the one this notice produced). A saved
    // or suggested memory opens the Memory page on it, and Undo forgets it.
    learnedAction: async (chatId, entry, action) => {
      const notebook = entry.learned?.kind === 'notebook';
      const memory = entry.learned?.kind === 'memory';
      const chat = storeRef.current.list.find(item => item.id === chatId);
      if (!chat) return;
      const botId = Object.hasOwn(entry.learned, 'botId') ? entry.learned.botId : chat.botId ?? null;
      const owner = botId ?? MAIN_BOT;
      if (action === 'view') {
        if (notebook) showBots(entry.learned.name, 'memory');
        else if (memory) showMemory(owner, entry.learned.name);
        else showBots(owner, 'skills');
        return;
      }
      if (action !== 'undo' || !entry.learned?.undoable) return;
      try {
        if (notebook) { await api.bots.action(entry.learned.name, 'restore-notebook', entry.learned.version); reloadBots(); }
        else if (memory) await api.undoMemory(botId, entry.learned.name, entry.learned.version);
        else await api.learning.undo(botId, entry.learned.name, entry.learned.version);
        dispatch({ type: 'learned-undone', chatId, entryId: entry.id });
      } catch (error) { report(error, chatId); }
    },
  }), []);

  return {
    chatActions, canRestart, restoreUnsent, doneNotice, undoDone, dismissDone, showDoneByOrion,
    // The roster's preview can include text awaiting restoration. Only the
    // user's actual draft occupies the message box when a chat reopens.
    savedDraft, composerDraft: chatId => drafts.current.get(chatId), savedScroll: chatId => scrolls.current.get(chatId),
    resume, openSession, openHistoryChat, attachHistoryFile, closeIdle,
    workspacePrompt, cancelWorkspacePrompt, switchModel, finishSetup, setReasoningVisible,
    openBot, composeForBot, reviewRun, continueReview, manageBot, removingBot, cancelBotRemoval, newBot, openWork, openRun,
  };
}
