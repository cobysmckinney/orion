import { ReplyChat } from './ReplyDetails.jsx';
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon, IconButton } from './Icons.jsx';
import { BotAvatar, BotOwner, SpeakingBot, useBotProfiles } from './BotAvatar.jsx';
import { botAccentStyle } from './bot-appearance.js';
import { botPresence, latestEventPing, orion } from './bots-view.js';
import { SidebarOpener } from './Sidebar.jsx';
import { Composer } from './Composer.jsx';
import { TaskQueue } from './TaskQueue.jsx';
import { PromptCard } from './ApprovalCard.jsx';
import { Greeting, Welcome } from './Welcome.jsx';
import { ChatMenu } from './ChatMenu.jsx';
import { SavedChat } from './HistoryPage.jsx';
import { Message } from './Message.jsx';
import { Turn, Spinner } from './Turn.jsx';
import { restoredRequest } from './turns.js';
import { ChatReferences, copyMessageSelection, Markdown } from './Markdown.jsx';
import { invitationPeers } from '../../bot-mentions.js';
import { KeptSides, SidePanel, SIDE_CLOSE_MS } from './SidePanel.jsx';
import { ErrorBoundary } from './ErrorBoundary.jsx';
import { BRAND } from './brand.js';
import { canSettle, chatActivity, chatStatusView, chatTitle, pendingRestore, livePhase } from './chat-store.js';
import { mayTakeFocus } from './focus-policy.js';
import { keyboard } from './prompt-keyboard.js';
import { sentMessages } from './composer-input.js';
import { Button, useChange, useLatest, usePreferences, RenameField } from './ui.jsx';
import { Confirmation, DeleteChatPrompt } from './Dialogs.jsx';
import { useChatActions } from './chat-actions.js';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';
import { findAnchor, scrollToAnchor, followsAfterScroll } from './scroll-anchor.js';

import { PlanPanel } from './PlanPanel.jsx';

// After Stop, how long to wait before offering to force quit.
const STUCK_STOP_MS = 10_000;
// How close to the bottom counts as "at the bottom" for following output.
const FOLLOW_SLACK_PX = 80;

// Shown when a stop has not finished: the agent may be stuck in a tool or
// request that ignores cancellation.
function StuckStop({ phase, busy, onForceQuit }) {
  const [stuck, setStuck] = useState(false);
  const stopping = busy && phase === 'Stopping';
  useEffect(() => {
    setStuck(false);
    if (!stopping) return undefined;
    const timer = setTimeout(() => setStuck(true), STUCK_STOP_MS);
    return () => clearTimeout(timer);
  }, [stopping]);
  if (!stuck) return null;
  return <div className="force-quit wrap-row subtext" role="alert">
    <span>Stopping is taking longer than expected.</span>
    <Button variant="danger" small onClick={onForceQuit}>Force quit Gizmo</Button>
  </div>;
}

// The conversation. Memoized on the chat's groups and turns, so a change
// elsewhere (the sidebar, the composer) does not re-render it; inside, only
// the active turn gets the changing phase.
const NO_ENTRIES = [];

// A notice in the middle of a run (a correction, an approved plan) splits
// its reply in two. Only the last part is the running one and carries the
// run's outcome, time and usage; an earlier part shows as finished work.
// Kept per group so a memoized Turn sees the same object while it is unchanged.
const earlierParts = new WeakMap();
function earlierPart(group, turn) {
  if (!earlierParts.has(group)) {
    earlierParts.set(group, { startedAt: group.entries[0].at, finishedAt: group.entries.at(-1).at, replayed: turn?.replayed === true });
  }
  return earlierParts.get(group);
}

// Show the latest messages immediately when switching bots. Fill earlier
// rows in small batches, reserving their usual offscreen height so the scroll
// anchor keeps its index. Searching or scrolling back needs the whole list.
function useFirstMessage(count, latest) {
  const [start, setStart] = useState(() => latest && count > 80 ? count - 32 : 0);
  const first = latest && count > start ? start : 0;
  useEffect(() => {
    if (!start) return;
    const timer = setTimeout(() => setStart(Math.max(0, first - 72)), 12);
    return () => clearTimeout(timer);
  }, [start, first]);
  return first;
}

// Read only the requested page, outside the live list. Neither paging nor
// searching replaces the chat, its composer, or a question waiting below.
function EarlierMessages({ chatId, sessionId }) {
  const actions = useChatActions();
  const [open, setOpen] = useState(false);
  return <section className="earlier-messages" aria-label="Earlier messages">
    <div className="wrap-row">
      {sessionId ? <Button small aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {open ? 'Hide earlier messages' : 'Read earlier messages'}</Button> : <span className="subtext">Earlier messages are hidden.</span>}
      <Button small variant="text" icon="search" onClick={() => actions.navigate('bot-history')}>Search history</Button>
    </div>
    {open && sessionId && <div className="history-body"><SavedChat chatId={chatId} row={{ sessionId }} /></div>}
  </section>;
}

// Restored rows before the first live turn are stable across streaming
// updates. Give Chromium a block to skip, and let React skip the whole
// prefix. Keep block boundaries fixed as older messages leave so retained
// rows stay mounted, including the reader's text selection.
const BLOCK_ROWS = 32;
const SavedMessages = memo(function SavedMessages({ groups, count, dropped, first, author, onLearnedAction, onRetry, onHelp }) {
  const blocks = [];
  for (let start = -(dropped % BLOCK_ROWS); start < count; start += BLOCK_ROWS) {
    const rows = [];
    for (let index = Math.max(0, start); index < Math.min(count, start + BLOCK_ROWS); index++) {
      const { entry } = groups[index];
      rows.push(index < first ? <div key={entry.id} className="earlier-message" aria-hidden="true" />
        : <Message key={entry.id} entry={entry} onLearnedAction={onLearnedAction} author={author}
            request={restoredRequest(groups, index)} onRetry={index === count - 1 ? onRetry : null} onHelp={onHelp} />);
    }
    blocks.push(<div key={dropped + start} data-message-count={rows.length}
      className="saved-messages" style={{ '--row-count': rows.length }}>{rows}</div>);
  }
  return blocks;
}, (before, after) => {
  if (before.count !== after.count || before.dropped !== after.dropped || before.first !== after.first || before.author !== after.author ||
      before.onLearnedAction !== after.onLearnedAction || before.onRetry !== after.onRetry || before.onHelp !== after.onHelp) return false;
  for (let index = 0; index < before.count; index++) {
    if (before.groups[index] !== after.groups[index]) return false;
  }
  return true;
});

// onRetry: Try again on the last message, when it is a failed request and
// the chat is idle (null otherwise). onHelp: opens a Help topic.
const Conversation = memo(function Conversation({ groups, dropped, latest, turns, currentTurn, phase, phaseSince, needsUser, reasoning, onLearnedAction, onRevealFile, onOpenArtifact, onHistory, author, onRetry, onHelp }) {
  const first = useFirstMessage(groups.length, latest);
  let count = 0;
  while (count < groups.length && !groups[count].turnId) count++;
  const lastPart = new Map();
  // A verification notice can follow the last reply. Its task is still the
  // one whose evidence the main process holds.
  let lastReply = -1;
  for (let index = count; index < groups.length; index++) {
    const group = groups[index];
    if (!group.turnId) continue;
    lastPart.set(group.turnId, index);
    lastReply = index;
  }
  // A run that has produced nothing yet still shows its live status.
  const waitingTurn = currentTurn && turns[currentTurn] && !turns[currentTurn].finishedAt &&
    !lastPart.has(currentTurn) ? turns[currentTurn] : null;
  return <div id="messages" role="group" aria-label="Messages" onCopy={copyMessageSelection}>
    {count > 0 && <SavedMessages groups={groups} count={count} dropped={dropped} first={first} author={author}
      onLearnedAction={onLearnedAction} onRetry={count === groups.length ? onRetry : null} onHelp={onHelp} />}
    {groups.slice(count).map((group, offset) => {
      const index = count + offset;
      if (index < first) return <div key={`earlier-${index}`} className="earlier-message" aria-hidden="true" />;
      if (!group.turnId) return <Message key={group.entry.id} entry={group.entry} onLearnedAction={onLearnedAction} author={author}
        request={restoredRequest(groups, index)}
        onRetry={index === groups.length - 1 ? onRetry : null} onHelp={onHelp} />;
      const turn = lastPart.get(group.turnId) !== index ? earlierPart(group, turns[group.turnId])
        : turns[group.turnId] ?? { startedAt: group.entries[0].at, finishedAt: group.entries[0].at };
      const active = group.turnId === currentTurn && !turn.finishedAt;
      return <Turn key={`${group.turnId}-${group.entries[0].id}`} entries={group.entries} turn={turn}
        onHistory={!active && turn.hasActions && index === lastReply ? onHistory : null}
        needsUser={active && needsUser} phase={active ? phase : null} phaseSince={active ? phaseSince : 0} showReasoning={reasoning} author={author} onRevealFile={onRevealFile} onOpenArtifact={onOpenArtifact} />;
    })}
    {waitingTurn && <Turn key={`${currentTurn}-waiting`} entries={NO_ENTRIES} turn={waitingTurn} needsUser={needsUser} phase={phase} phaseSince={phaseSince} showReasoning={reasoning} author={author} />}
  </div>;
});

// A follow-up sent while the task runs, until Gizmo reads it: it then joins
// the conversation as the user's message. If the task stops first, its text
// goes back to the message box. A note the user handed back with a browser
// tab while the chat was idle (next, #848) waits for their next message
// instead, and is shown as the plain text it is.
// reader: who reads it (a bot's name in the chat with that bot).
function QueuedFollowUp({ followUp, reader = BRAND }) {
  if (!followUp) return null;
  return <div className="queued-follow-up">
    <article className="message message-user message-queued" aria-label="Queued follow-up">
      {followUp.next
        ? <p className="queued-label hstack" role="status">Queued · {reader} reads this with your next message</p>
        : <p className="queued-label hstack" role="status"><Spinner />Queued · {reader} reads this before its next step</p>}
      {followUp.quote && <blockquote className="quoted-passage">{followUp.quote.text}</blockquote>}
      {followUp.next ? <div className="message-content queued-note">{followUp.text}</div> : <Markdown text={followUp.text} />}
    </article>
  </div>;
}

// The unfinished task the next message continues, over the message box, with
// a way to start a new task instead (/task new).
function ContinuingChip({ continuation, onNewTask, onResume }) {
  if (!continuation) return null;
  const { manual, outcome, objective } = continuation;
  const status = manual ? 'Earlier task' : outcome === 'Unknown' ? 'Outcome uncertain' :
    ['Paused', 'Blocked', 'Stopped', 'Needs attention'].includes(outcome) ? outcome : 'Continuing';
  return <div className="continuing-chip hstack" role="status">
    <span className="continuing-text" title={manual ? objective : 'Your next message continues this task. ' + objective}>{status} · {objective}</span>
    {!continuation.manual && continuation.outcome === 'Paused' &&
      <button type="button" className="link-button" onClick={onResume}>Resume task</button>}
    {continuation.manual
      ? <button type="button" className="link-button" onClick={onResume}>Resume previous task</button>
      : <button type="button" className="link-button" onClick={onNewTask}>Start a new task instead</button>}
  </div>;
}

function focusChatMenu() {
  document.getElementById('chat-menu-toggle')?.focus();
}

function WorkingFolder({ directory }) {
  return <span className="conversation-folder">Working folder <strong>{directory || 'Default workspace'}</strong></span>;
}

// A specialist resets its own conversation in place. Gizmo opens another
// one, so pending work and tabs can stay with the earlier conversation.
function StartPrompt({ task, chat, summary, profile, directory, specialist, changed, busy, onCancel, onConfirm }) {
  const actions = useChatActions();
  const blocked = [];
  if (changed || !summary) blocked.push('The conversation changed. Close this preview and check it again.');
  else if (task || specialist) {
    if (busy || !summary.ready || summary.answering || chat.side?.status === 'answering') blocked.push('Wait for this bot to finish first.');
    if (!task) {
      if (chat.continuation) blocked.push('Finish the earlier task or choose “Start a new task in this conversation” first.');
      if (summary.pending) blocked.push('Finish or remove the queued tasks first.');
      if (summary.browserWait || summary.browserPaused) blocked.push('Finish the pending browser decision first.');
      if (actions.hasDraft(chat.id) || summary.hasDraft && !summary.pending) blocked.push('Send or clear this bot’s draft, files and browser notes first.');
    }
  }
  const id = task ? 'task-start' : 'conversation-start';
  return <Confirmation id={id} title={task ? 'Start a new task in this conversation?' : `New conversation with ${profile.name}?`}
    onCancel={onCancel} action={<Button id={`${id}-confirm`} variant="primary" disabled={!!blocked.length} onClick={onConfirm}>
      {task ? 'Start new task' : 'New conversation'}
    </Button>}>
    {task ? 'Your next message starts a new task. Messages, your draft, queued work and open tabs stay here. Task permissions end.'
      : specialist ? 'This bot saves earlier messages in History and starts with an empty message box. Its open tabs stay here.'
        : 'Start with an empty message box and no tabs. Your draft, open tabs and any work in progress stay in this conversation. Find it in History.'}
    <WorkingFolder directory={directory} />
    {blocked.map(reason => <span className="conversation-block" key={reason}>{reason}</span>)}
  </Confirmation>;
}

// Keep the bot centered between History and the workspace controls.
// Stop stays directly available throughout a run.
function ChatHeader({ chat, title, summary, bot, profile, presence, busy, activityOpen, browserOpen, artifacts, artifactOpen, detailsOpen, onDetails,
  onNewConversation, onNewTask, onFinish, onRename, onDelete, onToggleBrowser, onToggleArtifacts, onStop, onCloseAdmin, onError }) {
  const status = chatStatusView(summary);
  const actions = useChatActions();
  const subtitle = presence.tone !== 'idle' ? presence.sub : bot ? bot.profileStatus
    : (summary?.sessionId || summary?.customTitle) && title !== profile.name ? title : '';
  const settled = summary?.settled === true;
  const [renaming, setRenaming] = useState(false);
  // Rename is opened from the "⋯" menu. Ended by Enter or Escape, the field
  // gives the keyboard back to that menu's button before it goes, or focus
  // would fall to the page; ended by a click elsewhere, focus stays there.
  const renamed = (value, byKey) => {
    if (byKey) focusChatMenu();
    setRenaming(false);
    if (value) onRename(value);
  };
  return <header className="chat-header hstack">
    <div className="chat-leading hstack">
      <SidebarOpener />
      <IconButton id="start-conversation" icon="pencil" size={18} label="New conversation"
        disabled={!summary || !!bot && (busy || summary.workspaceMismatch)}
        title={bot && busy ? 'Finish this bot’s tasks before starting a new conversation' : 'New conversation'}
        onClick={onNewConversation} />
      <IconButton id="history-toggle" icon="history" size={19} onClick={() => actions.navigate('bot-history')}
        label={`History for ${profile.name}`} title={withShortcut('History', 'find-history', { mac: IS_MAC })} />
    </div>
    <div className="chat-heading hstack">
      <button type="button" className="bot-identity" onClick={() => actions.manageBot(profile.id, 'appearance')}
        title="Change appearance" aria-label={`Change ${profile.name}’s appearance`}><BotAvatar id={profile.id} size={25} state={presence.state} /></button>
      {renaming
        ? <RenameField className="chat-rename header-rename" label="Conversation title" title={title} onDone={renamed} />
        : <div className="bot-title"><h1 id="chat-title" aria-label={profile.qualifiedName ?? profile.name} title={profile.qualifiedName ?? profile.name}>
          {onDetails ? <button type="button" id="bot-panel-toggle" className="hstack" aria-haspopup="dialog" aria-expanded={detailsOpen}
            aria-label={`${profile.qualifiedName ?? profile.name}, ${detailsOpen ? 'hide' : 'show'} bot details`}
            title={`${detailsOpen ? 'Hide' : 'Show'} bot details${subtitle ? ' · ' + subtitle : ''}`} onClick={onDetails}>
            <BotOwner bot={profile} /><Icon name="chevron" size={14} />
          </button> : <BotOwner bot={profile} />}
        </h1>
          {!status.label && subtitle && <span title={subtitle}>{subtitle}</span>}</div>}
      {status.label && <span className={`status-pill tone-${status.tone}`}>{status.label}</span>}
      {settled && <span className="status-pill tone-settled" title="Saved. Send a message to continue.">Done</span>}
      {summary?.admin === true && <span id="admin-session" className="admin-pill inline-row" title="PowerShell is running as administrator. Commands still ask before they run.">
        Admin session
        <button type="button" className="admin-close" onClick={onCloseAdmin} aria-label="Close admin session" title="Close admin session">×</button>
      </span>}
    </div>
    <div className="chat-tools hstack">
      <div className="chat-workspace hstack" role="group" aria-label="Workspace">
        <button id="browser-toggle" type="button" className="header-button" onClick={onToggleBrowser} aria-pressed={browserOpen === true}
          aria-label="Browser" title={withShortcut('Browser', 'toggle-browser', { mac: IS_MAC })}>
          <Icon name="globe" size={18} /></button>
        <button id="artifact-toggle" type="button" className="header-button artifact-toggle" onClick={onToggleArtifacts} aria-pressed={artifactOpen === true}
          aria-label={artifacts ? `Files, ${artifacts}` : 'Files'} title="Outputs in this conversation">
          <Icon name="folder" size={18} />{artifacts > 0 && <span className="artifact-count" aria-hidden="true">{artifacts}</span>}</button>
      </div>
      <ChatMenu chat={chat} bot={bot} summary={summary} busy={busy} activityOpen={activityOpen}
        onNewTask={onNewTask} onFinish={onFinish} onRename={() => setRenaming(true)} onDelete={onDelete} onError={onError} />
      <button id="stop" type="button" className="stop-button inline-row" onClick={onStop} hidden={!busy} title={withShortcut('Stop the task', 'stop', { mac: IS_MAC })}><Icon name="stop" size={14} /> Stop</button>
    </div>
  </header>;
}

// bot: set when this is the chat with one of the user's bots (bots view entry).
// Its controls act through the window's chat actions (chat-actions.js).
export const ChatView = memo(function ChatView({ chat, summary, chats, bot = null, profiles, botGroups, mainBot = orion, overview, setupRequired, onGuidedSetup, tourOffer = null, activityOpen, browserOpen, artifactOpen, savedDraft, savedScroll, detailsOpen, onDetails, covered,
  composeRequest, attachRequest, unfinished, onResumeWork, fileCount }) {
  const actions = useChatActions();
  const conversation = useRef(null);
  const input = useRef(null);
  const following = useRef(savedScroll?.following ?? true);
  const anchor = useRef(savedScroll?.anchor);
  const earlier = chat.entries[0]?.id === 'truncated';
  const groups = useMemo(() => earlier ? chat.groups.slice(1) : chat.groups, [chat.groups, earlier]);
  const shownGroups = useLatest(groups);
  // The scroll position last seen, to tell the reader scrolling up from
  // content growing below.
  const lastTop = useRef(0);
  const messageList = () => conversation.current?.querySelector('#messages') ?? null;
  const pinToBottom = () => {
    const node = conversation.current;
    if (!node) return;
    // A tall approval can grow below its focused control when the window
    // narrows. Follow the request without scrolling its keyboard focus
    // above the transcript. Do not search the message list while streaming.
    const focused = document.activeElement;
    if (focused?.closest('#prompt') && node.contains(focused)) {
      const top = focused.getBoundingClientRect().top - node.getBoundingClientRect().top;
      node.scrollTop += top - 14;
    } else node.scrollTop = node.scrollHeight;
    lastTop.current = node.scrollTop;
  };
  const [atBottom, setAtBottom] = useState(savedScroll?.following ?? true);
  const rememberScroll = node => {
    anchor.current = following.current ? null : findAnchor(node, messageList(), shownGroups.current);
    actions.saveScroll(chat.id, following.current ? { following: true } :
      { following: false, top: node.scrollTop, anchor: anchor.current });
  };
  // A restore stays in the store until the composer accepts it or keeps it
  // as unsent. An explicit request comes first, including when opening a chat.
  const [openingNonce] = useState(chat.restoreInput?.nonce);
  const [starter, setStarter] = useState(null);
  const restore = useMemo(() => chat.restoreInput?.nonce === openingNonce ? pendingRestore(chat) : chat.restoreInput,
    [chat.restoreInput, openingNonce]);
  const draft = composeRequest ?? starter ?? restore;
  const { backgroundWork, workspaceMismatch, busy, waiting, empty } = chatActivity(chat, summary);
  const title = bot?.name || chatTitle(summary);
  const activeTurn = chat.currentTurn && chat.turns[chat.currentTurn] && !chat.turns[chat.currentTurn].finishedAt;
  // Stable per chat (ChatView is keyed by chat id), so the memoized conversation keeps its props.
  const onLearnedAction = useCallback((entry, action) => actions.learnedAction?.(chat.id, entry, action), [chat.id]);
  const onOpenArtifact = useCallback(id => actions.openArtifact?.(chat.id, id), [chat.id]);
  const onRevealFile = useCallback(fileId => actions.revealFile?.(chat.id, fileId), [chat.id]);
  const onHistory = useCallback(() => actions.navigate('action-history'), [actions]);
  // Try again repeats a failed task through /continue: the ordinary request
  // path, so its retries are the only ones (no second retry budget).
  const retry = useCallback(() => actions.submit(chat.id, '/continue', []).catch(error => actions.report(error, chat.id)), [chat.id]);
  const onHelp = useCallback(topic => actions.showHelp?.(topic), []);
  // Dismiss the live request now, even while the panel slides away.
  const [closingSide, setClosingSide] = useState(null);
  const sideId = chat.side?.id ?? null;
  const closeSide = useCallback(() => {
    if (sideId === null) return;
    setClosingSide(sideId);
    actions.dismissSide(chat.id, sideId, SIDE_CLOSE_MS);
  }, [chat.id, sideId]);

  // Layout may have changed since the last scroll event. Record the actual
  // visible row when leaving, unless the full-width browser has hidden it.
  useLayoutEffect(() => () => {
    const node = conversation.current;
    if (node?.clientHeight) rememberScroll(node);
    actions.saveSelection(chat.id, input.current);
  }, []);

  // Restore the same row after a switch or a change to the start of the window.
  useLayoutEffect(() => {
    const node = conversation.current;
    if (!node) return undefined;
    if (following.current) { pinToBottom(); return undefined; }
    const release = scrollToAnchor(node, messageList(), anchor.current, shownGroups.current);
    if (!release) node.scrollTop = savedScroll?.top ?? 0;
    lastTop.current = node.scrollTop;
    if (!release) return undefined;
    // Once the view has been drawn the item is on screen and stays laid out.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(release); });
    return () => { cancelAnimationFrame(frame); release(); };
  }, [chat.dropped]);
  // Not while a page's prompt shows: a window loaded again in the middle of a
  // password would show the rest of it here (prompt-keyboard.js).
  useEffect(() => (chat.prompt ? undefined : keyboard.whenStarted((prompting, waited) => {
    if (!prompting && (!waited || mayTakeFocus(document.activeElement, { ownField: input.current }))) input.current?.focus();
  })), []);
  useEffect(() => {
    if (composeRequest) actions.consumeCompose(composeRequest);
    else if (starter) setStarter(null);
  }, [composeRequest, starter]);
  // Keep scrolling with new output only while the reader is at the bottom.
  useLayoutEffect(() => { if (following.current) pinToBottom(); }, [chat.groups, chat.prompt, chat.plan, chat.followUp]);
  // The same when the conversation or its pane changes size without new
  // output: turns laid out as they come into view, the window resized.
  useEffect(() => {
    const node = conversation.current;
    if (!node) return undefined;
    const observer = new ResizeObserver(() => { if (following.current) pinToBottom(); });
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, []);
  // A finished reply offers the message box focus; it is not taken from
  // another field the user is in (a chat being renamed, the address bar).
  useChange(chat.focusRequest, () => { if (mayTakeFocus(document.activeElement, { ownField: input.current })) input.current?.focus(); });
  useChange(chat.followRequest, () => { following.current = true; setAtBottom(true); });
  // Answering a prompt removes its card, which often had the keyboard, and
  // enables the message box again: the box gets focus back by the same rule,
  // so a follow-up can be typed without reaching for the mouse.
  useChange(waiting, locked => { if (!locked && mayTakeFocus(document.activeElement, { ownField: input.current })) input.current?.focus(); });

  const onScroll = event => {
    const node = event.currentTarget;
    const movedUp = node.scrollTop < lastTop.current - 1;
    lastTop.current = node.scrollTop;
    const bottom = followsAfterScroll({ following: following.current, movedUp, slack: FOLLOW_SLACK_PX,
      distance: node.scrollHeight - node.scrollTop - node.clientHeight });
    following.current = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
    rememberScroll(node);
  };
  const jumpToLatest = () => { following.current = true; setAtBottom(true); pinToBottom(); };
  const submit = (...args) => { following.current = true; setAtBottom(true); return actions.submit(chat.id, ...args); };
  const start = text => setStarter({ text, starter: true });
  // Up-arrow recall reads sent messages only when the key is pressed.
  const entries = useRef(chat.entries);
  entries.current = chat.entries;
  const sentHistory = useCallback(() => sentMessages(entries.current), []);
  // Problems from this chat's controls go to this chat, also when another
  // chat is shown by the time they arrive.
  const report = useCallback(error => actions.report(error, chat.id), [chat.id]);
  // Paused while the user has one of this chat's browser tabs (#848).
  const phase = livePhase(chat.phase, summary, busy);
  const phaseText = phase === 'Ready' ? '' : phase;
  // Delete in the "⋯" menu asks first.
  const [deleting, setDeleting] = useState(false);
  const [starting, setStarting] = useState(null);
  const previewStart = (task, trigger) => setStarting({ task, trigger, conversation: chat.conversation });
  const newConversation = event => {
    // Main still checks tab ownership and any pending work for a chat that
    // looks untouched in the window.
    if (!bot && actions.isBlank(chat.id)) {
      input.current?.focus();
      actions.newConversation(chat.id);
      return;
    }
    previewStart(false, event.currentTarget);
  };
  const startConfirmed = () => {
    setStarting(null);
    if (starting.task) {
      input.current?.focus();
      actions.submit(chat.id, '/task new', []).catch(report);
    } else actions.newConversation(chat.id);
  };
  const [finishing, setFinishing] = useState(null);
  const { modelDone } = usePreferences();
  const canFinish = !busy && !waiting && chat.side?.status !== 'answering' && canSettle(summary);
  const suggestion = canFinish && modelDone !== false && summary.finishSuggestion;
  const finish = () => {
    setFinishing(null);
    actions.settle(chat.id, true, finishing.suggestion);
  };
  const settled = summary?.settled === true;
  const profile = bot ?? mainBot;
  const directory = summary?.directory ?? chat.meta?.directory;
  const ping = latestEventPing(profile);
  const presence = botPresence(profile, summary);
  const { color } = useBotProfiles().lookFor(profile.id);
  const accent = useMemo(() => botAccentStyle(color), [color]);
  // A status refresh replaces the bot directory. Only changes to names
  // affect the transcript. Keep its text selection and copy buttons intact.
  const names = useMemo(() => JSON.stringify([profiles, botGroups], ['id', 'name', 'handle']), [profiles, botGroups]);
  const peers = useMemo(() => invitationPeers(profiles, botGroups, summary?.botId), [names, summary?.botId]);

  return <main className="chat" aria-label={profile.qualifiedName ?? profile.name} style={accent}>
    <ErrorBoundary area="chat-header">
    <ChatHeader chat={chat} title={title} summary={summary} bot={bot} profile={profile} presence={presence} busy={busy || Boolean(chat.prompt)}
      activityOpen={activityOpen} browserOpen={browserOpen} detailsOpen={detailsOpen} onDetails={onDetails}
      artifacts={fileCount} artifactOpen={artifactOpen} onToggleArtifacts={() => actions.toggleArtifacts?.(chat.id)}
      onNewConversation={newConversation} onNewTask={() => previewStart(true, document.getElementById('chat-menu-toggle'))}
      onFinish={() => setFinishing({ conversation: chat.conversation })}
      onRename={value => actions.rename(chat.id, value)} onDelete={() => setDeleting(true)} onToggleBrowser={actions.toggleBrowser}
      onStop={() => actions.stop(chat.id)} onCloseAdmin={() => actions.closeAdmin(chat.id)} onError={report} />
    </ErrorBoundary>
    {starting && <StartPrompt task={starting.task} chat={chat} summary={summary} profile={profile} directory={directory}
      specialist={Boolean(bot)} changed={starting.conversation !== chat.conversation} busy={busy || waiting}
      onCancel={() => { setStarting(null); (starting.trigger?.isConnected ? starting.trigger : input.current)?.focus(); }}
      onConfirm={startConfirmed} />}
    {finishing && <Confirmation id="finish-chat" title={`Finish “${title}”?`}
      onCancel={() => { setFinishing(null); (document.getElementById(finishing.suggestion ? 'suggest-finish' : 'chat-menu-toggle') ?? input.current)?.focus(); }}
      action={<Button id="finish-confirm" variant="primary" disabled={!canFinish || finishing.conversation !== chat.conversation ||
        Boolean(finishing.suggestion && finishing.suggestion !== suggestion)} onClick={finish}>Finish</Button>}>
      This saves the conversation in History and closes all its browser tabs. Undo brings back the conversation only. Closed tabs can’t be reopened.
      <WorkingFolder directory={directory} />
    </Confirmation>}
    {deleting && <DeleteChatPrompt title={title} onCancel={() => { setDeleting(false); focusChatMenu(); }}
      onDelete={() => { setDeleting(false); actions.deleteChat(chat.id); }} />}
    <div className={empty ? 'chat-body landing' : 'chat-body'} data-prompt={chat.prompt ? 'open' : undefined} data-side={chat.side ? 'open' : undefined}>
    <div id="conversation" ref={conversation} onScroll={onScroll} tabIndex={-1} aria-label="Messages">
      <div className="conversation-inner">
        {bot?.systemFolder && <div className="background-banner hstack" role="status">
          <span>{bot.name}’s folder is <span className="folder-path">{bot.workspace}</span>, {bot.systemFolder}.</span>
          <Button small onClick={() => actions.manageBot(bot.id, 'computer')}>Check folder</Button>
        </div>}
        {bot?.folderUnavailable && <div className="background-banner hstack" role="alert">
          <span>{bot.name} can’t open its working folder.</span>
          <Button small onClick={() => actions.manageBot(bot.id, 'computer')}>Check folder</Button>
        </div>}
        {summary?.background && <div className="background-banner hstack" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>The bot is finishing work started before this window opened. The result will appear here. Select Stop to cancel.</span>
        </div>}
        {settled && !busy && !workspaceMismatch && <div className="done-banner hstack subtext" role="status">
          <span>This conversation is saved. Send a message to continue.</span>
        </div>}
        {setupRequired && <div className="setup-banner spread" role="alert">
          <span>Setup is not finished. Add a model provider to start.</span>
          <span className="setup-banner-actions">
            {onGuidedSetup && <Button id="setup-guided" small onClick={onGuidedSetup}>Set up step by step</Button>}
            <Button variant="primary" small onClick={() => actions.navigate('settings', 'models')}>Open Settings</Button>
          </span>
        </div>}
        {empty && <Greeting bot={bot} state={presence.state} />}
        {/* A reply that cannot be shown leaves the composer and the prompt working (#771). */}
        <ChatReferences.Provider value={peers}>
        <ErrorBoundary area="conversation">
        <SpeakingBot.Provider value={bot?.id}>
        <ReplyChat.Provider value={chat.id}>
        {earlier && <EarlierMessages key={summary?.sessionId} chatId={chat.id} sessionId={summary?.sessionId} />}
        <Conversation key={chat.hydrated} latest={atBottom}
          groups={groups} dropped={chat.dropped} turns={chat.turns} currentTurn={chat.currentTurn} phase={phase} phaseSince={chat.phaseSince} reasoning={chat.reasoning}
          needsUser={Boolean(chat.prompt || summary?.browserWait || summary?.browserPaused)} onLearnedAction={onLearnedAction} onRevealFile={onRevealFile} onOpenArtifact={onOpenArtifact} author={bot?.name}
          onHistory={busy || waiting ? null : onHistory} onRetry={busy || waiting ? null : retry} onHelp={onHelp} />
        </ReplyChat.Provider>
        </SpeakingBot.Provider>
        </ErrorBoundary>
        {suggestion && <Button id="suggest-finish" variant="text" small
          onClick={() => setFinishing({ conversation: chat.conversation, suggestion })}>Finish this conversation…</Button>}
        <QueuedFollowUp followUp={chat.followUp} reader={bot?.name} />
        </ChatReferences.Provider>
        {chat.prompt && <ErrorBoundary area="prompt"><PromptCard prompt={chat.prompt} actor={bot?.name} onAnswer={value => actions.answer(chat.id, chat.prompt.id, value)}
          draft={chat.questionDraft} onDraft={text => actions.draftAnswer(chat.id, chat.prompt.id, text)}
          onCredential={value => actions.answerCredential(chat.id, chat.prompt.id, value)} /></ErrorBoundary>}
      </div>
    </div>
    <SidePanel key={sideId ?? 'none'} chatId={chat.id} side={chat.side} usage={chat.sessionUsage} closing={closingSide !== null && closingSide === sideId} onClose={closeSide} author={bot?.name}
      onDraft={typed => actions.sideDraft(chat.id, typed)} />
    <footer className="chat-footer">
      {!atBottom && <button type="button" className="jump-latest inline-row" onClick={jumpToLatest}><Icon name="chevron" size={14} /> Jump to latest</button>}
      {!chat.side && summary?.ready && summary.conversationId && !backgroundWork && !workspaceMismatch &&
        <KeptSides key={summary.conversationId} chatId={chat.id} />}
      <TaskQueue chatId={chat.id} pending={summary?.pending} />
      <PlanPanel chatId={chat.id} control={chat.planControl} plan={chat.plan} busy={busy} waiting={waiting}
        pausing={chat.turns[chat.currentTurn]?.pausing} />
      <StuckStop phase={chat.phase} busy={busy} onForceQuit={actions.forceQuit} />
      {/* Not a live region: the window's one (Announcer.jsx) says when a reply starts, needs an answer, ends or fails (#759). */}
      <div id="status" className={activeTurn || !phaseText ? 'sr-only' : 'status-line truncate'} aria-hidden={activeTurn ? 'true' : undefined}>{phaseText}</div>
      {workspaceMismatch && <div className="continuing-chip hstack" role="status">
        <span>{summary.systemFolder ? <>This chat worked in <span className="folder-path">{summary.systemFolder.folder}</span>, {summary.systemFolder.what}.</>
          : 'Gizmo opened in a different folder.'} File paths may have changed.</span>
        {summary.systemFolder && <button type="button" className="link-button" disabled={summary.status === 'working'}
          onClick={() => actions.resumeHere(summary.sessionId, 'home')}>Use home folder</button>}
        {(!summary.systemFolder || summary.systemFolder.here) && <button type="button" className="link-button" disabled={summary.status === 'working'}
          title={summary.systemFolder?.here} onClick={() => actions.resumeHere(summary.sessionId)}>Continue here</button>}
      </div>}
      {!busy && !waiting && <ContinuingChip continuation={chat.continuation} onResume={() => actions.submit(chat.id, '/continue', []).catch(report)}
        onNewTask={event => previewStart(true, event.currentTarget)} />}
      <div className="event-ping" aria-live="polite" aria-atomic="true">
        {ping && <button type="button" className="hstack" onClick={event => actions.openResult(ping, event.currentTarget, chat.id)}>
          <Icon name="bell" size={18} />
          <span className="vstack"><strong className="truncate">{profile.name} · {ping.name}</strong>
            <span className="caption truncate">{ping.summary}</span></span>
          <span className="ping-action">Open report</span>
        </button>}
      </div>
      <div className="composer-dock">
        <Composer key={chat.id} chatId={chat.id} chats={chats} busy={busy} waiting={waiting} workspaceMismatch={workspaceMismatch}
          covered={covered} answering={Boolean(chat.prompt)} commands={chat.commands} sentHistory={sentHistory} saved={savedDraft}
          hydrated={chat.hydrated} recoveringFiles={chat.attachmentRequests.length > 0}
          failedSends={chat.failedSends} conversationId={summary?.conversationId} hasQueue={!!summary?.pending} turn={chat.currentTurn} conversation={chat.conversation}
          onFailed={payload => actions.sendFailed(chat.id, payload)} onResolve={(...args) => actions.resolveSend(chat.id, ...args)}
          onRestored={(nonce, occupied) => actions.inputRestored(chat.id, nonce, occupied)}
          onRules={() => actions.navigate('settings', 'permissions')}
          onDraft={value => actions.saveDraft(chat.id, value)} onSending={() => actions.sending(chat.id)}
          onSubmit={submit} onUpdate={(text, turn, quote) => actions.updateTask(chat.id, text, turn, quote)}
          onSide={question => actions.sideQuestion(chat.id, question)} sideOpen={sideId !== null} onCloseSide={closeSide}
          onStop={() => actions.stop(chat.id)} onError={report} draft={draft} attachRequest={attachRequest} inputRef={input}
          recipient={bot?.qualifiedName ? `@${bot.handle}` : bot?.name} botId={summary?.botId} profiles={profiles} groups={botGroups} done={settled}
          folder={{ directory: chat.meta?.directory, isDefault: chat.meta?.directory === bot?.workspace, ready: Boolean(chat.meta), onPick: () => actions.pickDirectory(chat.id),
            onClear: () => actions.clearDirectory(chat.id), onOpen: () => actions.openDirectory(chat.id) }} />
      </div>
    </footer>
    {empty && <Welcome bot={bot} mainBot={mainBot} onTasks={id => actions.manageBot(id, 'tasks')} overview={overview} unfinished={unfinished} onResumeWork={onResumeWork}
      tourOffer={setupRequired ? null : tourOffer} onStart={start}
      onNavigate={actions.navigate} onAttach={() => actions.attach(chat.id)} onOpenRun={actions.openRun} />}
    </div>
  </main>;
});
