import React, { memo, useCallback, useLayoutEffect, useState } from 'react';
import { BotAvatar } from './BotAvatar.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { COMPACT_SIDEBAR_WIDTH, SIDEBAR_WIDTH } from './browser-panel-view.js';
import { useChatActions } from './chat-actions.js';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { CloseButton, Icon, IconButton } from './Icons.jsx';
import { ScheduleSwitch } from './ScheduleParts.jsx';
import { TaskThread } from './TaskThread.jsx';
import { taskTitle } from './task-thread.js';
import { describeSchedule } from './schedule-view.js';
import { FormError, useStoredFlag } from './ui.jsx';

// A small window borrows the panel as a dialog. Resizing never opens a
// dialog or changes the user's choice for larger windows.
export function useBotPanel({ width, layout, available, chatId, owner, showChatRequest }) {
  const sidebar = layout.collapsed || layout.sidebarOverlay ? 0 : layout.compact ? COMPACT_SIDEBAR_WIDTH : SIDEBAR_WIDTH;
  const beside = width - sidebar >= 940;
  const [hidden, setHidden] = useStoredFlag('gizmo.botPanelClosed', false);
  const [peek, setPeek] = useState(false);
  const [request, setRequest] = useState(null);
  // A source link borrows the panel without changing the user's saved
  // choice. It cannot follow the user to a different chat or bot.
  const thread = request && request.chatId === chatId && request.owner === owner && layout.page === 'chat' ? request : null;
  useLayoutEffect(() => {
    if (request && (!thread || layout.panelShown)) setRequest(null);
  }, [thread, request, layout.panelShown]);
  const small = available && !beside && layout.page === 'chat';
  // A notification can ask to see even the chat already behind the dialog.
  useLayoutEffect(() => { setPeek(false); }, [small, chatId, showChatRequest]);
  useLayoutEffect(() => { setRequest(null); }, [showChatRequest]);
  const toggle = useCallback(() => {
    if (thread) {
      setRequest(null);
      if (thread.opener?.isConnected) thread.opener.focus({ preventScroll: true });
      return;
    }
    if (beside) setHidden(value => !value);
    else setPeek(value => !value);
  }, [beside, thread]);
  const open = available && (thread || (beside ? !hidden : small && peek));
  // Back from a notification leaves the borrowed panel on Activity,
  // including when details normally stay hidden or open as a dialog.
  const showActivity = useCallback(() => setRequest(value => value && { chatId: value.chatId, owner: value.owner }), []);
  return { open: Boolean(open), modal: !beside, toggle: available ? toggle : null,
    thread: thread?.taskId ? thread : null, showResult: setRequest, showActivity };
}

// Opening Browser or Files replaces these controls. The address field or
// a newer user action may already have taken focus by the next frame.
function openPanel(open, kind) {
  open();
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active === document.body || active?.id === 'bot-panel-toggle') document.getElementById('panel-' + kind)?.focus();
  });
}

function Destination({ icon, label, detail, onClick }) {
  return <button className="bot-destination hstack" type="button" onClick={onClick}>
    <Icon name={icon} size={18} />
    <span className="vstack"><span>{label}</span>{detail && <small className="caption">{detail}</small>}</span>
    <Icon name="chevron" size={15} />
  </button>;
}

function BotActivity({ bot, onManage, onRead, onSchedule, all, setAll }) {
  const actions = useChatActions();
  const tasks = (bot.schedule || bot.runStarts?.length ? [bot, ...bot.tasks] : bot.tasks)
    .filter(item => !item.watch?.closed || item.runStarts?.length);
  const { run, saving, error } = useSubmission((id, action) => onSchedule(bot, id, action));
  return <>
    <div className="bot-panel-heading spread"><h3>Scheduled tasks</h3>
      <IconButton label="New scheduled task" icon="plus" size={18} onClick={() => actions.taskDraft(bot.id, { blank: true })} />
    </div>
    <div className="bot-panel-group">
      {tasks.length === 0 && <Destination icon="clock" label="Set up a schedule" onClick={() => onManage('tasks')} />}
      {tasks.slice(0, all ? tasks.length : 5).map(item => <div key={item.id} className="bot-schedule hstack">
        <button type="button" className="hstack" data-thread={item.id} onClick={() => onRead(item.id)}>
          <Icon name="clock" size={18} />
          <span className="vstack"><span className="truncate" title={item.name}>{taskTitle(bot, item)}</span>
            <small className="caption">{item.watch?.closed ? 'Closed' : item.schedule ? describeSchedule(item.schedule) : 'On demand'}
              {item.newResults > 0 && <span className="thread-new"> · New</span>}</small></span>
        </button>
        <ScheduleSwitch item={item} disabled={saving} onAction={run} />
      </div>)}
      {tasks.length > 5 && <button type="button" className="bot-panel-more" aria-expanded={all}
        onClick={() => setAll(!all)}>{all ? 'Show fewer' : 'Show all ' + tasks.length}</button>}
    </div>
    <FormError>{error}</FormError>
    <h3>Computer</h3>
    <div className="bot-panel-group">
      <Destination icon="monitor" label="This computer" detail={bot.computer?.ownFolder ? 'Separate working folder' : 'Shared workspace'}
        onClick={() => onManage('computer')} />
      <Destination icon="globe" label="Browser" detail={bot.computer?.ownBrowser ? 'Separate profile' : 'Shared profile'}
        onClick={() => openPanel(actions.toggleBrowser, 'browser')} />
    </div>
    <h3>History</h3>
    <div className="bot-panel-group">
      <Destination icon="history" label="Conversations" onClick={() => actions.navigate('bot-history')} />
      <Destination icon="pulse" label="Action history" onClick={() => actions.navigate('action-history')} />
    </div>
  </>;
}

function BotLibrary({ bot, onManage }) {
  const actions = useChatActions();
  return <>
    <h3>Knowledge</h3>
    <div className="bot-panel-group">
      {bot.id !== MAIN_BOT && <Destination icon="library" label="Notebook" onClick={() => onManage('notebook')} />}
      <Destination icon="memory" label="Memory" onClick={() => onManage('memory')} />
      <Destination icon="layers" label="Skills" onClick={() => onManage('skills')} />
    </div>
    <h3>Workspace</h3>
    <div className="bot-panel-group">
      <Destination icon="folder" label="Files" onClick={() => openPanel(actions.toggleArtifacts, 'files')} />
      <Destination icon="apps" label="Apps & skills" onClick={() => onManage('apps')} />
    </div>
  </>;
}

// The roster already contains this bot's schedules. Opening the panel
// never reads another bot's notebook or marks a report as seen.
export const BotPanel = memo(function BotPanel({ bot, modal, notices, onClose, onTask, onSchedule, source, onActivity }) {
  const [tab, setTab] = useState('Activity');
  const [all, setAll] = useState(false);
  const [selection, select] = useState(null);
  const thread = source ?? selection;
  const manage = section => onTask(bot.id, section);
  const name = bot.qualifiedName ?? bot.name;
  const close = () => {
    onClose();
    if (!modal && !source?.opener?.isConnected) document.getElementById('bot-panel-toggle')?.focus();
  };
  function back() {
    if (source) {
      setTab('Activity');
      setAll(true);
      onActivity();
    }
    select(null);
    requestAnimationFrame(() => document.querySelector(`.bot-panel [data-thread="${thread.taskId}"]`)?.focus());
  }
  const label = name + (thread ? ' task results' : ' details');
  const contents = thread ? <>
    {notices}
    <TaskThread key={thread.taskId + (thread.started ?? '')} bot={bot} thread={thread}
      onClose={close} onBack={back} onTask={onTask} onSchedule={onSchedule} />
  </> : <>
    <div className="bot-panel-actions spread">
      <IconButton icon="settings" size={20} label={'Settings for ' + name} onClick={() => manage('profile')} />
      <CloseButton label="Close bot details" onClick={close} />
    </div>
    {notices}
    <button className="bot-portrait" type="button" onClick={() => manage('appearance')} title="Change appearance" aria-label={'Change appearance for ' + name}>
      <BotAvatar id={bot.id} size={68} state="idle" />
    </button>
    <h2>{name}</h2>
    <div className="bot-panel-tabs inline-row" role="group" aria-label="Bot details">
      {['Activity', 'Library'].map(value => <button key={value} type="button" aria-pressed={tab === value} onClick={() => setTab(value)}>{value}</button>)}
    </div>
    {tab === 'Activity'
      ? <BotActivity bot={bot} onManage={manage} onRead={taskId => select({ taskId })} onSchedule={onSchedule} all={all} setAll={setAll} />
      : <BotLibrary bot={bot} onManage={manage} />}
  </>;
  return modal
    ? <EditorDialog className="bot-panel" label={label} onCancel={close}>{contents}</EditorDialog>
    : <aside aria-label={label} className="bot-panel">{contents}</aside>;
});
