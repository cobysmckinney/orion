import React, { useLayoutEffect, useRef } from 'react';
import { Icon, IconButton } from './Icons.jsx';
import { MenuItem, onMenuKeys, useCopied, useMenu, usePreferences } from './ui.jsx';
import { DEFAULT_MISSION } from './bot-editor.js';
import { runNowUnavailable, runOnceHint } from './schedule-view.js';
import { RUN_ONCE_LABEL } from '../../approval-wording.js';
import { useChatActions } from './chat-actions.js';
import { canSettle } from './chat-store.js';
import { copyText } from './clipboard.js';
import { conversationMarkdown, hasConversationMessages } from './copy-markdown.js';

// Bot management lives in the sidebar and bot details. Only mount the
// actions while open so streaming a reply doesn't scan the chat for Copy.
export function ChatMenu(props) {
  const { open, setOpen, root, trigger, act } = useMenu();
  return <div className="chat-menu-root" ref={root}>
    <IconButton ref={trigger} id="chat-menu-toggle" icon="more" size={18} label="Conversation actions"
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)} />
    {open && <ConversationActions {...props} act={act} />}
  </div>;
}

export function ConversationActions({ chat, bot, summary, busy, activityOpen, onNewTask, onFinish, onRename, onDelete, onError, act }) {
  const actions = useChatActions();
  const { showUsage } = usePreferences();
  const [copied, setCopied] = useCopied();
  const menu = useRef(null);
  // The first enabled action varies. Focus it once, even if a reply arrives.
  useLayoutEffect(() => { menu.current.querySelector('button:not(:disabled)').focus(); }, []);
  const canCopy = hasConversationMessages(chat.groups);
  const copy = () => {
    const value = conversationMarkdown(chat.groups, { author: bot?.name });
    copyText(value).then(() => setCopied('Copied'), onError);
  };
  // A specialist keeps its conversation. Gizmo can also have unsaved
  // messages or a named conversation that hasn't received a reply yet.
  const canManage = !bot && (canCopy || summary?.sessionId || summary?.customTitle);
  const kept = summary?.kept === true;
  const keepAction = kept ? 'Stop keeping in History' : 'Keep in History';
  const instructions = bot?.mission?.trim();
  const canRun = instructions && instructions !== DEFAULT_MISSION && !bot.runsDisabled && !bot.starter;
  const unavailable = canRun && runNowUnavailable(bot);
  return <div ref={menu} className="header-menu" role="menu" aria-label="Conversation actions" onKeyDown={onMenuKeys}>
    {(!bot || canCopy || summary?.sessionId || chat.continuation) && <MenuItem id="new-chat-task" disabled={!summary || summary.ready === false || busy || summary.workspaceMismatch ||
      summary.answering || chat.side?.status === 'answering'} onClick={act(onNewTask)}>
      <Icon name="chat" size={16} /><span>Start a new task in this conversation…<small>Keep messages, draft and tabs</small></span>
    </MenuItem>}
    {canCopy && <MenuItem id="copy-conversation" onClick={copy}>
      <Icon name={copied ? 'check' : 'copy'} size={16} />
      <span>{copied ? 'Copied' : chat.entries?.[0]?.id === 'truncated' ? 'Copy recent messages' : 'Copy messages'}</span></MenuItem>}
    {canManage && <>
      {!busy && chat.side?.status !== 'answering' && canSettle(summary) && <MenuItem id="settle-chat" onClick={act(onFinish)}>
        <Icon name="check" size={16} /><span>Finish…<small>Save in History and close tabs</small></span></MenuItem>}
      {summary?.sessionId && <MenuItem id="keep-conversation" role="menuitemcheckbox" aria-checked={kept}
        aria-label={keepAction} aria-describedby="keep-conversation-hint"
        disabled={busy || summary.workspaceMismatch} onClick={act(() => actions.keep(chat.id, !kept))}>
        <Icon name="bookmarks" size={16} /><span>{keepAction}<small id="keep-conversation-hint">
          {kept ? 'Automatic cleanup can remove this conversation when History reaches either limit.'
            : 'Protect this conversation from automatic cleanup.'}
        </small></span>
      </MenuItem>}
      <MenuItem id="rename-chat" onClick={act(onRename)}>
        <Icon name="pencil" size={16} /><span>Rename conversation</span></MenuItem>
    </>}
    <MenuItem id="activity-toggle" aria-controls="activity" aria-expanded={activityOpen} onClick={act(() => actions.toggleActivity())}>
      <Icon name="pulse" size={16} /><span>Run details{showUsage && chat.sessionUsage && <small>{chat.sessionUsage} in this session</small>}</span></MenuItem>
    {canRun && <MenuItem disabled={Boolean(unavailable)} title={unavailable || runOnceHint(bot)}
      onClick={act(() => actions.runBot(bot.id))}><Icon name="play" size={16} /><span>{RUN_ONCE_LABEL}
        <small>Run this bot’s instructions without prompts</small></span></MenuItem>}
    {(bot || canManage) && <span className="header-menu-sep" role="separator" />}
    {bot && <MenuItem className="header-menu-item bot-bar-close" disabled={busy || !!summary?.pending} onClick={act(() => actions.closeChat(chat.id))}>
      <Icon name="chat" size={16} /><span>End session<small>Keep messages and reports</small></span></MenuItem>}
    {canManage && <MenuItem id="delete-chat" className="header-menu-item danger" disabled={busy || !!summary?.pending} onClick={act(onDelete)}>
      <Icon name="trash" size={16} /><span>Delete conversation…</span></MenuItem>}
  </div>;
}
