import React, { memo, useCallback, useLayoutEffect, useState } from 'react';
import { BotAvatar } from './BotAvatar.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { COMPACT_SIDEBAR_WIDTH, SIDEBAR_WIDTH } from './browser-panel-view.js';
import { useChatActions } from './chat-actions.js';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { CloseButton, Icon, IconButton } from './Icons.jsx';
import { ScheduleSwitch } from './ScheduleParts.jsx';
import { describeSchedule } from './schedule-view.js';
import { FormError, useStoredFlag } from './ui.jsx';

// A small window borrows the panel as a dialog. Resizing never opens a
// dialog or changes the user's choice for larger windows.
export function useBotPanel({ width, layout, available, chatId, showChatRequest }) {
  const sidebar = layout.collapsed || layout.sidebarOverlay ? 0 : layout.compact ? COMPACT_SIDEBAR_WIDTH : SIDEBAR_WIDTH;
  const beside = width - sidebar >= 940;
  const [hidden, setHidden] = useStoredFlag('gizmo.botPanelClosed', false);
  const [peek, setPeek] = useState(false);
  const small = available && !beside && layout.page === 'chat';
  // A notification can ask to see even the chat already behind the dialog.
  useLayoutEffect(() => { setPeek(false); }, [small, chatId, showChatRequest]);
  const toggle = useCallback(() => {
    if (beside) setHidden(value => !value);
    else setPeek(value => !value);
  }, [beside]);
  return { open: beside ? available && !hidden : small && peek, modal: !beside, toggle: available ? toggle : null };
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

function BotActivity({ bot, onManage, onTask, onSchedule }) {
  const actions = useChatActions();
  const [all, setAll] = useState(false);
  const tasks = (bot.schedule ? [bot, ...bot.tasks] : bot.tasks).filter(item => !item.watch?.closed);
  const { run, saving, error } = useSubmission((id, action) => onSchedule(bot, id, action));
  return <>
    <div className="bot-panel-heading spread"><h3>Scheduled tasks</h3>
      <IconButton label="New scheduled task" icon="plus" size={18} onClick={() => actions.taskDraft(bot.id, { blank: true })} />
    </div>
    <div className="bot-panel-group">
      {tasks.length === 0 && <Destination icon="clock" label="Set up a schedule" onClick={() => onManage('tasks')} />}
      {tasks.slice(0, all ? tasks.length : 5).map(item => <div key={item.id} className="bot-schedule hstack">
        <button type="button" className="hstack" onClick={() => onTask(bot.id, 'tasks', item.id)}>
          <Icon name="clock" size={18} />
          <span className="vstack"><span className="truncate" title={item.name}>{item === bot ? 'Run bot instructions' : item.name}</span>
            <small className="caption">{item.schedule ? describeSchedule(item.schedule) : 'On demand'}</small></span>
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
export const BotPanel = memo(function BotPanel({ bot, modal, notices, onClose, onTask, onSchedule }) {
  const [tab, setTab] = useState('Activity');
  const manage = section => onTask(bot.id, section);
  const name = bot.qualifiedName ?? bot.name;
  const close = () => {
    onClose();
    if (!modal) document.getElementById('bot-panel-toggle')?.focus();
  };
  const label = name + ' details';
  const contents = <>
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
      ? <BotActivity bot={bot} onManage={manage} onTask={onTask} onSchedule={onSchedule} />
      : <BotLibrary bot={bot} onManage={manage} />}
  </>;
  return modal
    ? <EditorDialog className="bot-panel" label={label} onCancel={close}>{contents}</EditorDialog>
    : <aside aria-label={label} className="bot-panel">{contents}</aside>;
});
