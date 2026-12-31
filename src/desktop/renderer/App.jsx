import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { CloseButton } from './Icons.jsx';
import { BotProfiles } from './BotAvatar.jsx';
import { AutomaticWorkNotice } from './AutomaticWork.jsx';
import { BotPanel, useBotPanel } from './BotPanel.jsx';
import { ReportDirectory } from './RunReport.jsx';
import { BotRemoval, botEditorTarget } from './BotsPage.jsx';
import { BotGroupEditor } from './BotGroupEditor.jsx';
import { botForShortcut, botForSummary, orion, groupedRoster, welcomeWork } from './bots-view.js';
import { Sidebar, SidebarOpenerContext } from './Sidebar.jsx';
import { ChatView } from './ChatView.jsx';
import { SectionPage, dialogPage } from './SectionPage.jsx';
import { useAppShortcuts } from './app-shortcuts.js';
import { keyboard } from './prompt-keyboard.js';
import { loadPage } from './load-page.js';
import { HeldKeys } from './HeldKeys.jsx';
import { ActivityDrawer } from './ActivityDrawer.jsx';
import { BrowserPanel } from './BrowserPanel.jsx';
import { ManagedNotice } from './ManagedNotice.jsx';
import { FilesPanel } from './ArtifactPanel.jsx';
import { conversationFiles } from './artifact-view.js';
import { EMPTY_BROWSER_VIEW, browserViewOf, bookmarksOf } from './browser-panel-view.js';
import { Splash } from './Splash.jsx';
import { ErrorBoundary } from './ErrorBoundary.jsx';
import { LoadError } from './LoadError.jsx';
import { WorkspacePrompt } from './Dialogs.jsx';
import { Tour } from './Tour.jsx';
import { FirstRun } from './FirstRun.jsx';
import { Announcer } from './Announcer.jsx';
import { FallbackBar } from './UpdateBars.jsx';
import { settingsMark } from './updates-view.js';
import { createUpdateActions, updateControls } from './update-actions.js';
import { saveRestartRestore, restoreToApply } from './restart-restore.js';
import { startupNotice } from './whats-new-view.js';
import { fullTour } from './tour-steps.js';
import { WhatsNewContext } from './Welcome.jsx';
import { Button, useLatest, useLoader, useStableCallback, MinuteClock, NavigationContext, PreferencesContext } from './ui.jsx';
import { createStore, chatActivity, awaitingUserNotice, waitingOnUser, withBrowserWaits, unknownWindows } from './chat-store.js';
import { storeReducer, useChatEvents, useSnapshots, useProblems, useOverview, useBots, useProviders } from './window-store.js';
import { useWorkspaceLayout } from './workspace-layout.js';
import { usePageRequests } from './page-requests.js';
import { ChatActionsContext, useChatHandlers } from './chat-actions.js';
import { waitingNow } from './waiting-now.js';
import { reviewRunCount } from '../../run-outcome.js';
import { uncleanExitDetail, uncleanExitHeadline } from './unclean-exit-view.js';

// The window: the sidebar, the chat or a place in the main pane, the right
// panel with the chat's browser or its files beside it, the Activity drawer
// and what lies over them. There is no tab strip (#754). What
// is where is useWorkspaceLayout's (workspace-layout.js), what a page opens on
// is usePageRequests' (page-requests.js), and what is done with chats is
// useChatHandlers' (chat-actions.js); this puts them together.
const api = window.orion;
const EMPTY_LIST = Object.freeze([]);

// Restoring a window can change its size between rendering and
// subscribing. Sample it at both points and again when the page returns.
const windowWidth = () => window.innerWidth;
function watchWidth(change) {
  window.addEventListener('resize', change);
  document.addEventListener('visibilitychange', change);
  return () => {
    window.removeEventListener('resize', change);
    document.removeEventListener('visibilitychange', change);
  };
}

// Gizmo's browser: its page tabs and bookmarks, kept current by events
// from the main process. onShow(requested) when Gizmo opened a page
// (requested: Gizmo asks for the user); the window decides where it shows.
function useBrowserPanel(onShow) {
  // A live change can arrive before either startup request finishes.
  const { data: view, setData: setView, error: viewError } = useLoader(() => api.browser.state().then(browserViewOf));
  const { data: bookmarks, setData: setBookmarks } = useLoader(() => api.browser.bookmarks().then(bookmarksOf));
  // A browser key pressed in a page ({ action, count }) and the latest find result.
  const [shortcut, setShortcut] = useState(null);
  const [findResult, setFindResult] = useState(null);
  useEffect(() => {
    const unsubscribe = api.chats.onEvent(event => {
      if (event?.type === 'browser-state') { const next = browserViewOf(event.view); if (next) setView(next); }
      else if (event?.type === 'browser-bookmarks') setBookmarks(bookmarksOf(event.bookmarks));
      else if (event?.type === 'browser-show') onShow(event.requested === true);
      else if (event?.type === 'browser-shortcut' && typeof event.action === 'string') {
        keyboard.shortcut(event.action);
        setShortcut(value => ({ action: event.action, count: (value?.count ?? 0) + 1 }));
      }
      else if (event?.type === 'browser-page-focus') keyboard.pageFocused(event.focused === true);
      else if (event?.type === 'browser-user-load' && typeof event.tab === 'string') keyboard.expectPage(event.tab);
      else if (event?.type === 'browser-find' && typeof event.tab === 'string') {
        setFindResult({ tab: event.tab, active: Number(event.active) || 0, matches: Number(event.matches) || 0 });
      }
    });
    return unsubscribe;
  }, []);
  return { view: view ?? EMPTY_BROWSER_VIEW, known: Boolean(view || viewError), bookmarks: bookmarks ?? EMPTY_LIST, shortcut, findResult };
}

// Once per launch, when the shown chat is ready and nothing waits on the
// user (first-run setup finishes first): the first time, the welcome screen
// offers the tour (offerTour) and nothing starts by itself (#755); after an
// update, the What's new card on the welcome screen (#736), which stays
// until dismissed. No tour starts by itself: the offer's Show me and the
// card's start one. A release with nothing to say is recorded as seen.
function useStartupNotice(ready, offerTour, showCard) {
  const checked = useRef(false);
  useEffect(() => {
    if (!ready || checked.current) return;
    checked.current = true;
    api.tour.status().then(view => {
      const notice = startupNotice(view);
      if (notice?.kind === 'offer') offerTour();
      else if (notice?.kind === 'card') showCard(notice.card);
      else if (notice?.kind === 'seen') api.tour.markSeen().catch(() => {});
    }).catch(() => { /* nothing this launch */ });
  }, [ready]);
}

// First-run setup (#755): the three screens take the window until setup is
// done, unless the person chose Settings instead (guided: false).
function useFirstRun({ store, handlers, navigate }) {
  const [guided, setGuided] = useState(true);
  const finish = useCallback(async () => {
    await handlers.finishSetup();
  }, []);
  const openSettings = useCallback(tab => { setGuided(false); navigate('settings', tab); }, []);
  const resumeGuided = useCallback(() => setGuided(true), []);
  return { shown: store.setupRequired && guided, finish, openSettings, resumeGuided };
}

// The last run ended without a clean quit (#774): said once, quietly.
// Details opens its debug pack in the Activity drawer; nothing is sent.
function UncleanExitBar({ notice, onDetails, onDismiss }) {
  if (!notice) return null;
  const detail = uncleanExitDetail(notice);
  return <div className="update-ready-bar wrap-row is-notice" role="status" id="unclean-exit">
    <span><strong>{uncleanExitHeadline(notice)}</strong>{detail && ` ${detail}`}</span>
    {notice.pack && <Button small onClick={onDetails}>Details</Button>}
    <CloseButton onClick={onDismiss} />
  </div>;
}

// The notice, asked for once when the window starts.
function useUncleanExitNotice(onDetails) {
  const [notice, setNotice] = useState(null);
  useEffect(() => { api.uncleanExit.notice().then(setNotice, () => { /* no notice this launch */ }); }, []);
  const dismiss = useCallback(() => { setNotice(null); api.uncleanExit.dismiss().catch(() => {}); }, []);
  const details = useCallback(() => { if (notice?.pack) onDetails(notice.pack); }, [notice, onDetails]);
  return { notice, dismiss, details };
}

// The site a scheduled run waits for. A tab already on it is shown again.
function showSite(origin, view, chatId) {
  const tab = view.tabs.find(({ url }) => URL.canParse(url) && new URL(url).origin === origin);
  return tab ? api.browser.activate(tab.id) : loadPage.open(origin, chatId);
}

// Undo brings completed work back into the conversation.
function DoneNotice({ notice, onUndo, onDismiss }) {
  if (!notice) return null;
  return <div className="toast done-toast" role="status">
    <span>{notice.byOrion ? <>Gizmo marked "{notice.title}" Done.</> : <>"{notice.title}" is Done.</>}</span>
    <Button id="done-undo" variant="text" small title="Undo Done. Closed tabs stay closed." onClick={onUndo}>Undo</Button>
    <CloseButton label="Dismiss" onClick={onDismiss} />
  </div>;
}

export function App() {
  const [store, dispatch] = useReducer(storeReducer, undefined, createStore);
  // A debug pack the Activity drawer opens on: { name, nonce }.
  const [packRequest, setPackRequest] = useState(null);
  const showPack = useCallback(name => { setPackRequest({ name, nonce: Date.now() }); dispatch({ type: 'drawer', open: true }); }, []);
  const packShown = useCallback(() => setPackRequest(null), []);
  const unclean = useUncleanExitNotice(showPack);
  const storeRef = useRef(store);
  storeRef.current = store;
  const [launched, setLaunched] = useState(false);
  const [splashGone, setSplashGone] = useState(false);
  const [tour, setTour] = useState(null);
  // The welcome screen offers the tour (first launch, until answered).
  const [tourOffered, setTourOffered] = useState(false);
  const showBrowserRef = useRef(null);
  const browser = useBrowserPanel(requested => showBrowserRef.current(requested));
  const { toast, toastKind, setToast, dismissToast, report, shownRef } = useProblems(storeRef, dispatch);
  const refresh = store.scheduleVersion + store.runsFinished;
  const { bots: sidebarBots, mainBot, reloadBots, changeSchedule, directory, timetable } = useBots(refresh);
  // The chats, each with what its browser waits on the user for (#809): a
  // chat out of view whose page needs the user is marked Needs you; the
  // panel stays with the chat in view. A working chat whose tab the user
  // took over says Paused (#848).
  const list = useMemo(() => withBrowserWaits(store.list, browser.view.waiting, browser.view.paused), [store.list, browser.view.waiting, browser.view.paused]);
  const width = useSyncExternalStore(watchWidth, windowWidth);
  const layout = useWorkspaceLayout({ store, storeRef, dispatch, report, windowWidth: width, list, bots: sidebarBots, shownRef });
  showBrowserRef.current = layout.followBrowser;
  const { page, collapsed, sidebarOverlay, solo } = layout;
  // Deleting a bot or task updates the directory directly, even when no
  // scheduler event fires. Keep its reports out of the sidebar count.
  const reviewKey = JSON.stringify([store.scheduleVersion, page === 'review',
    sidebarBots?.map(bot => bot.id), timetable.data?.jobs?.map(job => job.id)]);
  const review = useLoader(() => api.review.list(), reviewKey);
  const reports = useMemo(() => ({ profiles: directory.profiles, onSchedule: changeSchedule, lastSkips: review.data?.lastSkips }),
    [directory.profiles, changeSchedule, review.data?.lastSkips]);
  const reviewCount = useMemo(() => reviewRunCount(review.data?.items) + (review.data?.waiting?.length ?? 0), [review.data]);
  const requests = usePageRequests({ page, report, openPage: layout.openPage, closeSidebarIfNarrow: layout.closeSidebarIfNarrow,
    storeRef, scheduleVersion: store.scheduleVersion });
  const { navigate } = requests;
  const { pinnedBots } = requests.displayed.preferences;
  const { appearance } = requests.loads;
  const canPin = appearance.data && !appearance.error && sidebarBots && !directory.error;
  const [groupEditor, setGroupEditor] = useState(null);
  const savedGroups = requests.displayed.preferences.botGroups;
  const roster = useMemo(() => groupedRoster(directory.profiles, savedGroups), [directory.profiles, savedGroups]);
  const saveGroups = useStableCallback(botGroups => requests.savePreferences({ botGroups }, groupEditor));

  const selectedId = store.selectedChatId;
  const chat = selectedId ? store.chats[selectedId] : null;
  const summary = list.find(item => item.id === selectedId) ?? null;
  const shownBot = botForSummary(summary, sidebarBots, directory.error);
  const botId = summary?.botId ?? orion.id;
  const profile = shownBot ?? mainBot;
  const detail = useBotPanel({ chatId: selectedId, owner: botId, showChatRequest: store.showChatRequest,
    available: Boolean(page === 'chat' && chat && !solo) });
  const { providers, setProviders } = useProviders(report, chat?.model, refresh);
  const handlers = useChatHandlers({ store, storeRef, dispatch, report, setToast, layout, pages: requests, reloadBots, setProviders,
    showResult: detail.showResult, closeDetails: detail.close });
  const waiting = useMemo(() => waitingNow(list, sidebarBots, browser.view.waitingTabs), [list, sidebarBots, browser.view.waitingTabs]);
  const [tabRequest, setTabRequest] = useState(null);
  const openWaiting = useStableCallback(row => {
    if (!row.browser) return handlers.openWork(row.chatId);
    layout.select(row.chatId);
    layout.followBrowser(true);
    if (row.tab) setTabRequest(row);
  });
  // The site a scheduled run waits for, in the browser of the bot that ran it.
  const openSite = useStableCallback(async ({ owner, origin }) => {
    const chatId = await handlers.openBot(owner);
    if (!chatId) return;
    layout.followBrowser(true);
    setTabRequest({ chatId, origin });
  });
  const openWaitingRun = useStableCallback(async ({ jobId, ticket }) => {
    const { waiting: runs = [] } = await api.review.list();
    const row = runs.find(item => item.id === jobId && item.ticket === ticket);
    if (row) await openSite(row);
    else requests.navigate('review');
  });
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type === 'open-waiting') openWaitingRun(event).catch(report);
  }), []);
  const dialog = dialogPage(page, requests.botFocus);
  const showChat = page === 'chat' || dialog;
  const atHome = Boolean(showChat && summary && !summary.botId && chat?.hydrated && chatActivity(chat, summary).empty);
  const unfinished = useMemo(() => atHome ? welcomeWork(list, directory.profiles, selectedId, waiting, handlers.savedDraft) : null,
    [atHome, list, directory.profiles, selectedId, waiting, handlers.savedDraft]);
  useEffect(() => {
    if (!tabRequest) return;
    const { chatId, tab, origin } = tabRequest;
    if (page !== 'chat' || selectedId !== chatId) { setTabRequest(null); return; }
    if (browser.view.chatId !== chatId) return;
    setTabRequest(null);
    if (origin) { showSite(origin, browser.view, chatId).catch(report); return; }
    if (waiting.some(row => row.key === tabRequest.key) && browser.view.activeTabId !== tab) {
      api.browser.activate(tab).catch(report);
    }
  }, [tabRequest, page, selectedId, browser.view, waiting]);
  const openMain = useCallback(() => handlers.openBot(orion.id), []);
  // Models whose context window is not known, for Settings, AI model (#742); a
  // new list only when the models change.
  const windowsKey = unknownWindows(store.chats).map(item => `${item.providerId}\n${item.model}`).join('\n');
  const windowsUnknown = useMemo(() => unknownWindows(storeRef.current.chats), [windowsKey]);

  useChatEvents(dispatch, setToast);
  useSnapshots(store, dispatch);
  // Report a restored whole-window panel before ready() selects a chat.
  useEffect(() => { api.chats.inView?.(page === 'chat' && !solo)?.catch?.(() => {}); }, [page, solo]);
  const start = useCallback(async () => {
    const { activeChatId, restore: handed } = await api.ready();
    const view = await api.chats.list();
    dispatch({ type: 'events', events: [{ type: 'chats:status', ...view }], now: Date.now() });
    dispatch({ type: 'select', chatId: activeChatId });
    // Restore the open chat and its unsent message after an update.
    const restore = restoreToApply(handed);
    if (restore && view.chats?.some(item => item?.id === restore.chatId)) {
      if (restore.chatId !== activeChatId) layout.select(restore.chatId);
      if (restore.text || restore.review) handlers.restoreUnsent(restore);
    }
  }, []);
  // Keep only the committed draft, without an invitation or dictation preview.
  const prepareRestart = useCallback(() => {
    const chatId = storeRef.current.selectedChatId;
    if (!handlers.canRestart(chatId)) throw new Error('Wait for chats and files to finish loading. Send or remove a quoted reply or side question text, and resolve unsent messages and drafts in other chats, before restarting.');
    return saveRestartRestore({ ...handlers.savedDraft(chatId), chatId });
  }, []);
  useEffect(() => {
    if (!launched) return;
    return api.chats.onEvent(event => {
      if (event?.type !== 'tray-restart' || !handlers.canRestart()) return;
      api.updates.allowTrayRestart(event.request).catch(() => { /* the host checks again */ });
    });
  }, [launched, handlers.canRestart]);
  const [pendingUpdate, setPendingUpdate] = useState(null);
  const [updateActions] = useState(() => createUpdateActions(api, {
    current: () => storeRef.current.updateStatus, beforeRestart: prepareRestart, onPending: setPendingUpdate, onError: report,
    onStatus: view => dispatch({ type: 'events', events: [{ type: 'update-status', view }], now: Date.now() }),
  }));
  const update = useMemo(() => updateControls(store.updateStatus, pendingUpdate, updateActions), [store.updateStatus, pendingUpdate, updateActions]);
  useEffect(() => {
    start().catch(report).finally(() => setLaunched(true));
    // An update downloaded during an earlier run may already be ready.
    updateActions.load().catch(() => {});
  }, []);

  // The tour runs over the chat page; finishing or skipping it records the
  // installed release as seen, so it is not offered again until an update.
  const startTour = useCallback(next => { layout.openPage('chat'); setTour(next); }, []);
  // Each step says where its target lives (`area`).
  const tourStep = useCallback(step => {
    if (step.area === 'sidebar') layout.showSidebar();
    else if (step.area === 'chat') layout.closeSidebarIfNarrow();
  }, []);
  const closeTour = useCallback(() => { setTour(null); api.tour.markSeen().catch(() => { /* offered again next launch */ }); }, []);
  const offerTour = useCallback(() => setTourOffered(true), []);
  // What's new after an update (#736): dismissing it, or finishing its tour, records the release as seen.
  const [whatsNewCard, setWhatsNewCard] = useState(null);
  // After a reload the chat can already be ready in main. Its snapshot
  // tells us whether a question is still waiting for the user.
  const noticeReady = splashGone && page === 'chat' && summary?.ready && chat?.hydrated && !chat.prompt && !store.setupRequired;
  useStartupNotice(noticeReady, offerTour, setWhatsNewCard);
  const whatsNew = useMemo(() => (whatsNewCard ? {
    card: whatsNewCard,
    onDismiss: () => { setWhatsNewCard(null); api.tour.markSeen().catch(() => { /* shown again next launch */ }); },
    onTour: () => { setWhatsNewCard(null); startTour(whatsNewCard.tour); },
    onNotes: () => navigate('settings', 'updates', 'release-notes'),
  } : null), [whatsNewCard]);
  // "Show me" takes the tour; "Not now" records it as seen, as finishing it does.
  const tourOffer = useMemo(() => (tourOffered ? {
    onShow: () => { setTourOffered(false); startTour(fullTour()); },
    onDismiss: () => { setTourOffered(false); api.tour.markSeen().catch(() => { /* offered again next launch */ }); },
  } : null), [tourOffered]);
  const firstRun = useFirstRun({ store, handlers, navigate });

  const bothFailed = directory.error && timetable.error;
  const failedView = directory.error ? directory : timetable;
  // Shortcuts follow the bot roster, including when the sidebar is hidden.
  useAppShortcuts((id, index) => {
    switch (id) {
      case 'new-chat': handlers.newBot(); break;
      case 'next-chat': case 'previous-chat': case 'chat-number': {
        const target = botForShortcut(roster.ordered, shownBot?.id, id, index, pinnedBots);
        if (target) handlers.openBot(target);
        break;
      }
      case 'close-tab': layout.closeFront(); break;
      case 'focus-composer': layout.showChatInView(null); break;
      case 'stop': { const shown = storeRef.current.chats[storeRef.current.selectedChatId]; if (shown?.busy) handlers.chatActions.stop(shown.id); break; }
      case 'toggle-sidebar': layout.toggleSidebar(); break;
      case 'toggle-browser': layout.toggleBrowser(); break;
      case 'find-history': {
        if (selectedId && !store.setupRequired) {
          if (page === 'bot-history') document.getElementById('history-search')?.select();
          else navigate('bot-history');
        }
        break;
      }
      case 'find-bot': layout.findBot(); break;
      case 'settings': navigate('settings', undefined, 'search'); break;
      case 'shortcuts': requests.showHelp('shortcuts'); break;
      case 'zoom-in': case 'zoom-out': case 'zoom-reset':
        api.zoom(id.slice(5)).then(view => { requests.setTextSize(view); setToast(`Text size ${view.percent}%`); }, report); break;
      default: break;
    }
  });
  // Gizmo marked a chat Done: the notice offers Undo (#748).
  useEffect(() => { if (store.doneByOrion) handlers.showDoneByOrion(store.doneByOrion); }, [store.doneByOrion]);
  const activity = useMemo(() => {
    const own = (chat?.activity ?? []).filter(entry => chat?.reasoning || entry.role !== 'THINKING');
    return [...store.globalActivity, ...own].sort((a, b) => a.at - b.at);
  }, [chat?.activity, chat?.reasoning, store.globalActivity]);

  // The drawer is memoized: its handlers keep one identity, so a streamed
  // frame (a new store) does not re-render it.
  // Closing the drawer with its own button or Escape gives the keyboard back to
  // the header's "⋯" button, whose menu opens it (on a place, to "Back to
  // chat"), not to the page body. Escape pressed elsewhere leaves focus there.
  const closeActivity = useCallback(() => {
    const active = document.activeElement;
    const held = !active || active === document.body || Boolean(active.closest('#activity'));
    dispatch({ type: 'drawer', open: false });
    if (held) (document.getElementById('chat-menu-toggle') ?? document.getElementById('place-back'))?.focus();
  }, []);
  const openUsage = useCallback(() => navigate('usage'), []);
  const changeReasoning = useStableCallback(visible => handlers.setReasoningVisible(selectedId, visible));

  // The right panel: the chat's browser or its files, beside the chat or
  // with the whole place (solo).
  const browserSolo = solo;
  const { browserShown, filesShown, panelShown } = layout;
  // By now the panel, if it is open, has said which prompts it shows.
  useEffect(() => { if (browser.known) keyboard.started(); }, [browser.known]);
  const { toggleWide, closeBrowser, pickArtifact, switchPanel, showChatInView, openLink: openArtifactLink } = layout;
  const files = useMemo(() => conversationFiles(chat?.artifacts, chat?.outputs), [chat?.artifacts, chat?.outputs]);
  const artifactCount = files.count;
  const allFiles = useCallback(() => navigate('bot-history', 'files'), [navigate]);
  // The panel's head: one object per change, so the memoized panels keep still.
  const botName = shownBot?.name ?? (botId === orion.id ? orion.name : 'Bot');
  const bound = browser.view.chatId === selectedId ? browser.view.ownBrowser : undefined;
  const ownBrowser = bound ?? (botId === orion.id ? false : shownBot?.computer?.ownBrowser);
  const panelHead = useMemo(() => ({ botId, botName, ownBrowser, onManage: handlers.manageBot, kind: layout.panel.kind, files: artifactCount, solo: browserSolo, canSplit: layout.canSplit, wide: layout.panel.wide,
    onKind: switchPanel, onWide: toggleWide, onClose: closeBrowser, onChat: showChatInView }), [botId, botName, ownBrowser, handlers.manageBot, layout.panel.kind, layout.panel.wide, artifactCount, browserSolo, layout.canSplit]);
  // "Ask Gizmo" in the browser's suggestions: the text goes to the shown
  // chat's message box (nothing is sent), and the chat comes into view.
  const askOrion = useStableCallback(text => {
    requests.compose(text, { append: true });
    if (browserSolo) showChatInView(null);
  });
  // A modal makes the underlying chat inert. Keep notices and a route to
  // waiting requests inside it, or above a full-width native panel.
  const detailsDialog = detail.open;
  const covered = dialog || detailsDialog || Boolean(groupEditor);
  const showCounts = atHome && !covered && !browserSolo && !firstRun.shown && !handlers.removingBot;
  const { policy, overview, reloadOverview } = useOverview(refresh, directory, showCounts);
  const hiddenRequest = useMemo(() => browserSolo || covered ? awaitingUserNotice(list, selectedId, sidebarBots) : null,
    [browserSolo, covered, list, selectedId, sidebarBots]);
  // The sidebar overlay makes the workspace inert. Keep errors such as
  // a failed pin save visible and dismissible in the active view.
  const toastInSidebar = sidebarOverlay && !covered;
  const toastMessage = toast && <div className={browserSolo ? 'browser-toast-bar' : 'toast'} role={toastKind === 'error' ? 'alert' : 'status'}>
    <span>{toast}</span><CloseButton label="Dismiss" onClick={dismissToast} />
  </div>;
  const notices = (toast || hiddenRequest) && <>
    {!toastInSidebar && toastMessage}
    {hiddenRequest && <div className="browser-waiting-bar" role="alert">
      <span>{hiddenRequest.text}</span>
      <Button variant="primary" small onClick={event => {
        // Let the dialog restore its opener before the chat schedules
        // focus on the request. Opening the request never answers it.
        event.currentTarget.closest('dialog')?.close();
        if (detailsDialog) detail.close();
        if (groupEditor) setGroupEditor(null);
        showChatInView(hiddenRequest.chatId);
      }}>View request</Button>
    </div>}
  </>;
  // The sidebar's button where the window's top left is, while it is hidden.
  const waitingCount = waitingOnUser(list);
  const sidebarOpener = useMemo(() => ({ collapsed, waiting: waitingCount, onShow: layout.showSidebar }), [collapsed, waitingCount]);
  const editor = ['bots', 'skills', 'memory', 'apps'].includes(page) ? requests.botFocus : null;
  const currentEditor = useLatest(editor);
  const editing = botEditorTarget(editor, directory.entries);
  const botDeleted = id => {
    handlers.cancelBotRemoval();
    // The host closes the chat. Only leave the deleted bot's original editor,
    // whose task may already have disappeared from the directory.
    if (editing === id && editor === currentEditor.current) openMain();
  };
  if (firstRun.shown) {
    return <FirstRunWindow key={store.setupRequest} firstRun={firstRun} providers={providers} onProvidersChanged={setProviders}
      launched={launched} version={store.updateStatus?.current?.version} onSplashGone={setSplashGone} />;
  }
  const [skipTarget, skipText] = chat?.prompt ? ['#prompt', 'Skip to request']
    : summary?.background ? ['#conversation', 'Skip to conversation'] : ['#input', 'Skip to message box'];
  return <BotProfiles preferences={requests.displayed.preferences} saved={requests.loads.appearance.data} onPreferences={requests.savePreferences}>
    <ReportDirectory.Provider value={reports}>
    <NavigationContext.Provider value={navigate}><PreferencesContext.Provider value={requests.displayed.preferences}><ChatActionsContext.Provider value={handlers.chatActions}><SidebarOpenerContext.Provider value={sidebarOpener}><WhatsNewContext.Provider value={whatsNew}>
    <MinuteClock><div className={`app-shell${collapsed ? ' sidebar-collapsed' : ''}${panelShown ? ' browser-open' : ''}${browserSolo ? ' browser-solo' : ''}`}>
    {!sidebarOverlay && page === 'chat' && chat && <a className="skip-link" href={skipTarget}
      onClick={event => { event.preventDefault(); showChatInView(null); }}>{skipText}</a>}
    <Announcer list={list} selectedChatId={selectedId} />
    {/* Each part of the window fails on its own (#771): the rest, and the composer, keep working. */}
    <ErrorBoundary area="sidebar">
    <Sidebar reviewCount={waiting.length + reviewCount} list={list} selectedChatId={selectedId} page={page} bots={sidebarBots} mainBot={mainBot} main={layout.main} savedDraft={handlers.savedDraft}
      pinnedBots={pinnedBots} onPreferences={canPin ? requests.savePreferences : null} notice={toastInSidebar && toastMessage}
      roster={roster} onEditGroup={requests.loads.appearance.data && sidebarBots ? setGroupEditor : null} onSaveGroups={saveGroups}
      collapsed={collapsed} finding={layout.finding} compact={layout.compact} onCompact={layout.setCompact} overlay={sidebarOverlay} onToggle={layout.toggleSidebar}
      onNavigate={navigate} onOpenBot={handlers.openBot} onOpenWork={handlers.openWork}
      onManageBot={handlers.manageBot} onNewBot={handlers.newBot} settingsDot={settingsMark(requests.configWarnings, store.updateStatus)} update={update} />
    {handlers.removingBot && <BotRemoval key={handlers.removingBot} id={handlers.removingBot} directory={directory} tasks={timetable}
      onCancel={handlers.cancelBotRemoval} onDeleted={botDeleted} />}
    </ErrorBoundary>
    {sidebarOverlay && <button type="button" className="sidebar-scrim" onClick={layout.hideSidebar} aria-label="Dismiss sidebar" tabIndex={-1} />}
    <div className="workspace" inert={sidebarOverlay}>
      <ManagedNotice policy={policy} />
      {!covered && browserSolo && notices}
      <div className="workspace-body">
        <div className="main-pane">
          {!covered && !browserSolo && notices}
          {!browserShown && <HeldKeys />}
          {!toast && <DoneNotice notice={handlers.doneNotice} onUndo={handlers.undoDone} onDismiss={handlers.dismissDone} />}
          <FallbackBar {...update} />
          {showChat && !covered && !browserSolo && !store.setupRequired && summary?.ready && !chat?.prompt && !chat?.busy &&
            !tour && !tourOffered && !whatsNewCard && !appearance.error && appearance.data?.automaticChoiceMade === false &&
            <AutomaticWorkNotice onPreferences={requests.savePreferences} onReview={() => navigate('settings', 'behavior', 'automatic-work')} />}
          {(page === 'chat' || page === 'bots') && failedView.error &&
            <LoadError request={bothFailed ? { ...directory, reload: reloadBots } : failedView}
              label={bothFailed ? 'bots and tasks' : directory.error ? 'bots' : 'scheduled tasks'} />}
          <UncleanExitBar notice={unclean.notice} onDetails={unclean.details} onDismiss={unclean.dismiss} />
          {showChat && (chat
            ? <ErrorBoundary key={chat.id} area="chat"><ChatView key={chat.id} chat={chat} summary={summary} chats={list} bot={shownBot} profiles={directory.profiles} botGroups={roster.groups} mainBot={mainBot} overview={overview}
              unfinished={unfinished} onResumeWork={openWaiting} fileCount={files.count}
              setupRequired={store.setupRequired} onGuidedSetup={firstRun.resumeGuided} tourOffer={tourOffer} activityOpen={store.drawerOpen} browserOpen={browserShown} artifactOpen={filesShown}
              detailsOpen={detail.open} onDetails={detail.toggle} covered={covered || browserSolo || Boolean(handlers.removingBot)}
              savedDraft={handlers.composerDraft(chat.id)} savedScroll={handlers.savedScroll(chat.id)}
              composeRequest={requests.composeRequest?.chatId === chat.id ? requests.composeRequest : null} attachRequest={requests.attachRequest?.chatId === chat.id ? requests.attachRequest.nonce : 0} /></ErrorBoundary>
            : <main className="chat chat-loading workspace-empty" aria-busy={!launched}>
              {launched
                ? <><p className="page-note">Choose a bot to get started.</p>
                  <Button variant="primary" small onClick={openMain}>Open Gizmo</Button></>
                : <p className="page-note">Starting Gizmo…</p>}
            </main>)}
          <ErrorBoundary area="page" resetKey={page}>
          <SectionPage notices={dialog && notices} review={{ ...review, waiting, openWaiting, openSite }} chatId={selectedId} page={page} onBack={layout.back} refresh={refresh} onLibraryChanged={reloadOverview}
            requests={requests} handlers={handlers} onError={report} directory={directory} timetable={timetable} list={list}
            providers={providers} onProvidersChanged={setProviders} update={update} onStartTour={startTour}
            unknownWindows={windowsUnknown} />
          </ErrorBoundary>
        </div>
        {detailsDialog && <ErrorBoundary area="bot-panel" resetKey={profile.id} overlay>
          <BotPanel key={profile.id} bot={profile} notices={notices} onClose={detail.close} onOpenPanel={switchPanel}
            scheduler={timetable.data?.scheduler ?? directory.data?.scheduler} onPreferences={requests.savePreferences}
            source={detail.thread} onActivity={detail.showActivity}
            chatId={selectedId} providers={providers} selection={summary?.selection} unknownWindow={chat.unknownWindow}
            busy={chat.busy || summary?.background === true} onTask={requests.showBots} onSchedule={changeSchedule} />
        </ErrorBoundary>}
        {browserShown && <ErrorBoundary key={selectedId} area="browser"><BrowserPanel view={browser.view.chatId === selectedId ? browser.view : { ...EMPTY_BROWSER_VIEW, chatId: selectedId }} bookmarks={browser.bookmarks} head={panelHead}
          revealTab={tabRequest?.tab} shortcut={browser.shortcut} findResult={browser.findResult} onAsk={askOrion} onError={report} /></ErrorBoundary>}
        {filesShown && <ErrorBoundary key={chat ? `${chat.id}:${chat.conversation}` : 'none'} area="artifact"><FilesPanel chatId={chat?.id ?? null} conversation={chat?.conversation ?? 0}
          conversationId={summary?.conversationId} onDraft={handlers.chatActions.fileDraft}
          artifact={layout.artifact} files={files} inputs={chat?.inputs ?? EMPTY_LIST} head={panelHead} onPick={pickArtifact}
          onReveal={handlers.chatActions.revealFile} onHistory={allFiles}
          onOpenLink={openArtifactLink} onError={report} /></ErrorBoundary>}
      </div>
    </div>
    <ErrorBoundary area="activity" overlay>
    <ActivityDrawer open={store.drawerOpen} chatId={selectedId} onClose={closeActivity} onOpenUsage={openUsage} entries={activity}
      reasoning={Boolean(chat?.reasoning)} onReasoningChange={changeReasoning} refresh={refresh} packRequest={packRequest} onPackShown={packShown} onError={report} />
    </ErrorBoundary>
    <Splash ready={launched} version={store.updateStatus?.current?.version} onGone={() => setSplashGone(true)} />
    {groupEditor && <BotGroupEditor group={groupEditor} groups={roster.groups} profiles={directory.profiles}
      notices={notices} onSave={saveGroups} onClose={() => setGroupEditor(null)} />}
    {handlers.workspacePrompt && <WorkspacePrompt system={handlers.workspacePrompt.system} onCancel={handlers.cancelWorkspacePrompt}
      onResume={here => handlers.resume(handlers.workspacePrompt.sessionId, here)} />}
    {tour && page === 'chat' && <ErrorBoundary area="tour" overlay><Tour tour={tour} onStep={tourStep} onClose={closeTour} /></ErrorBoundary>}
  </div></MinuteClock></WhatsNewContext.Provider></SidebarOpenerContext.Provider></ChatActionsContext.Provider></PreferencesContext.Provider></NavigationContext.Provider>
    </ReportDirectory.Provider>
  </BotProfiles>;
}

// The window while first-run setup is shown (#755): only its screens, with no
// sidebar or chat behind them, and the splash while Gizmo starts.
function FirstRunWindow({ firstRun, providers, onProvidersChanged, launched, version, onSplashGone }) {
  return <ErrorBoundary area="setup">
    <FirstRun providers={providers} onProvidersChanged={onProvidersChanged} onFinish={firstRun.finish} onUseSettings={firstRun.openSettings} />
    <Splash ready={launched} version={version} onGone={() => onSplashGone(true)} />
  </ErrorBoundary>;
}
