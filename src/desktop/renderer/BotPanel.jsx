import React, { memo, useCallback, useLayoutEffect, useState } from 'react';
import { BotAvatar } from './BotAvatar.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { FOLDER_SETTINGS } from './bots-view.js';
import { useChatActions } from './chat-actions.js';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { CloseButton, Icon, IconButton } from './Icons.jsx';
import { ModelPicker } from './ModelPicker.jsx';
import { OpenWork } from './OpenWork.jsx';
import { showsModelPicker } from './model-picker-view.js';
import { ScheduleSwitch } from './ScheduleParts.jsx';
import { TaskThread } from './TaskThread.jsx';
import { taskTitle } from './task-thread.js';
import { describeSchedule } from './schedule-view.js';
import { eventLabel } from '../../event-task.js';
import { Button, Destination, FormError, Toggle, usePreferences } from './ui.jsx';

// Details belong to one visit to a chat. Answer links and notifications
// open a specific result here, without changing the bot or the draft.
export function useBotPanel({ available, chatId, owner, showChatRequest }) {
  const [request, setRequest] = useState(null);
  const panel = available && request?.chatId === chatId && request?.owner === owner ? request : null;
  useLayoutEffect(() => { if (request && !panel) setRequest(null); }, [request, panel]);
  useLayoutEffect(() => { setRequest(null); }, [showChatRequest]);
  const toggle = useCallback(() => setRequest(value => value ? null : { chatId, owner }), [chatId, owner]);
  const close = useCallback(() => setRequest(null), []);
  const showResult = useCallback(result => {
    // Let the native dialog return focus to the exact source link.
    if (result.opener?.isConnected) result.opener.focus({ preventScroll: true });
    setRequest(result);
  }, []);
  const showActivity = useCallback(() => setRequest(value => value && { chatId: value.chatId, owner: value.owner }), []);
  return { open: Boolean(panel), toggle: available ? toggle : null, close,
    thread: panel?.taskId ? panel : null, showResult, showActivity };
}

function FollowUpSetting({ bot, scheduler, onPreferences, onClose, allow, saving }) {
  const actions = useChatActions();
  const { automaticFollowUps, mutedFollowUps = [], automaticActions, mutedActions = [] } = usePreferences();
  const paused = bot.runsDisabled || scheduler?.runsDisabled ? 'Paused by your administrator.'
    : bot.enabled === false && (!bot.quiet || bot.schedule) ? bot.starter ? 'Follow-ups are off. The briefing has its own schedule.' : 'This bot is paused.'
    : automaticFollowUps !== true ? 'Quiet for all bots in Settings → Behavior.'
    : scheduler?.enabled === false ? 'Paused while scheduled tasks are off.' : '';
  const follows = !paused && !bot.quiet && !mutedFollowUps.includes(bot.id);
  const reviewActions = bot.quiet === false && !bot.schedule && !bot.scope && bot.approvalMode === 'ask';
  const canAct = follows && automaticActions === true && (reviewActions || bot.approvalMode !== 'ask');
  return <div className="bot-panel-group bot-follow-ups">
    <Toggle id="bot-follow-ups" label="Automatic follow-ups"
      description={paused || (bot.quiet ? 'Let this bot message you first about new work. Automatic actions stay off.' : 'Let this bot decide when to message you first.')}
      disabled={Boolean(paused) || saving} checked={follows}
      onChange={enabled => bot.quiet ? allow('allow-follow-ups') :
        onPreferences({ mutedFollowUps: enabled ? mutedFollowUps.filter(id => id !== bot.id) : [...mutedFollowUps, bot.id] })} />
    <Toggle id="bot-automatic-actions" label="Automatic actions"
      description={!follows ? 'Requires automatic follow-ups.' : automaticActions !== true ? 'Off for all bots in Settings → Behavior.'
        : reviewActions ? 'Switch this bot from Ask to Auto to let it save drafts' + (bot.computer?.ownFolder ? ' and do private work within its folder choices.' : '.')
        : bot.approvalMode === 'ask' ? 'This bot’s permissions only allow messages.'
        : bot.computer?.ownFolder && !bot.schedule ? 'Let this bot decide whether to work on new documents within its folder choices. File triggers take priority. For repeatable work, choose New event trigger.'
        : 'Save private drafts and checklists in Files.'}
      disabled={!canAct || saving} checked={canAct && !reviewActions && !mutedActions.includes(bot.id)}
      onChange={enabled => reviewActions ? allow('allow-actions') :
        onPreferences({ mutedActions: enabled ? mutedActions.filter(id => id !== bot.id) : [...mutedActions, bot.id] })} />
    <button className="bot-panel-more" type="button" onClick={() => { onClose(); actions.navigate('settings', 'behavior', 'automatic-work'); }}>
      Review idle work and folders
    </button>
  </div>;
}

function BotActivity({ chatId, bot, onClose, onManage, onRead, onSchedule, onOpenPanel, all, setAll, scheduler, onPreferences }) {
  const actions = useChatActions();
  const tasks = (bot.schedule || bot.runStarts?.length ? [bot, ...bot.tasks] : bot.tasks)
    .filter(item => !item.watch?.closed || item.runStarts?.length);
  const { run, saving, error } = useSubmission((id, action) => onSchedule(bot, id, action));
  return <>
    <FollowUpSetting bot={bot} onClose={onClose} scheduler={scheduler} onPreferences={onPreferences} saving={saving} allow={action => run(bot.id, action)} />
    {!bot.schedule && !bot.quiet && !bot.starter && bot.enabled === false && !bot.runsDisabled && !scheduler?.runsDisabled && <>
      <Button small aria-describedby="enable-work-note" disabled={saving} onClick={() => run(bot.id, 'resume-on-demand')}>Enable automatic work</Button>
      <p id="enable-work-note" className="caption">Allow follow-ups and actions for this bot under your current settings. This adds no schedule.</p>
    </>}
    <OpenWork key={chatId} chatId={chatId} bot={bot} onClose={onClose} onManage={onManage} />
    <div className="bot-panel-heading spread"><h3>Scheduled tasks</h3>
      <IconButton label="New scheduled task" icon="plus" size={18} onClick={() => actions.taskDraft(bot.id, { blank: true })} />
    </div>
    <div className="bot-panel-group">
      {tasks.length === 0 && <Destination icon="clock" label="Set up a schedule" onClick={() => onManage('tasks')} />}
      {tasks.slice(0, all ? tasks.length : 5).map(item => <div key={item.id} className="bot-schedule hstack">
        <button type="button" className="hstack" data-thread={item.id} onClick={() => onRead(item.id)}>
          <Icon name={item.event ? 'bell' : 'clock'} size={18} />
          <span className="vstack"><span className="truncate" title={item.name}>{taskTitle(bot, item)}</span>
            <small className="caption">{item.event ? eventLabel(item.event) : item.watch?.closed ? 'Closed' : item.schedule ? describeSchedule(item.schedule) : 'On demand'}
              {item.newResults > 0 && <span className="thread-new"> · New</span>}</small></span>
        </button>
        {item.starter && !item.enabled
          ? <button type="button" className="settings-link" onClick={() => onManage('tasks')}>Set up</button>
          : <ScheduleSwitch item={item} disabled={saving} onAction={run} />}
      </div>)}
      {tasks.length > 5 && <button type="button" className="bot-panel-more" aria-expanded={all}
        onClick={() => setAll(!all)}>{all ? 'Show fewer' : 'Show all ' + tasks.length}</button>}
      {!bot.runsDisabled && <>
        <Destination icon="clock" label="Watch mail" detail="One conversation or an inbox filter"
          onClick={() => actions.taskDraft(bot.id, { watch: true })} />
        <Destination icon="bell" label="New event trigger" detail="Watch a folder, app or another task"
          onClick={() => actions.taskDraft(bot.id, { event: true })} />
      </>}
    </div>
    <FormError>{error}</FormError>
    <h3>Files and websites</h3>
    <div className="bot-panel-group">
      <Destination icon="folder" label={FOLDER_SETTINGS} detail={bot.computer?.ownFolder ? 'Separate working folder' : 'Shared workspace'}
        onClick={() => onManage('computer')} />
      <Destination icon="globe" label="Open browser" detail={bot.computer?.ownBrowser ? 'Separate profile' : 'Shared profile'}
        onClick={() => onOpenPanel('browser')} />
    </div>
    <h3>History</h3>
    <div className="bot-panel-group">
      {bot.missionStarts?.length > 0 && <Destination icon="clock" label="Run reports" thread={bot.id}
        detail="Past runs, including any not posted in chat" onClick={() => onRead(bot.id)} />}
      <Destination icon="history" label="Conversations" onClick={() => actions.navigate('bot-history')} />
      <Destination icon="pulse" label="Action history" onClick={() => actions.navigate('action-history')} />
    </div>
  </>;
}

function BotLibrary({ bot, onManage, onOpenPanel }) {
  const actions = useChatActions();
  return <>
    <h3>Knowledge</h3>
    <div className="bot-panel-group">
      <Destination icon="memory" label="Memory" detail="Standing instructions and relevant facts" onClick={() => onManage('memory')} />
      <Destination icon="table" label="Trackers" onClick={() => onManage('trackers')} />
      <Destination icon="layers" label="Skills" onClick={() => onManage('skills')} />
    </div>
    <h3>Workspace</h3>
    <div className="bot-panel-group">
      <Destination icon="folder" label="Files" onClick={() => onOpenPanel('files')} />
      <Destination icon="apps" label="Accounts" detail="Manage shared connections" onClick={() => actions.navigate('settings', 'connections')} />
    </div>
  </>;
}

// The roster already contains this bot's schedules. Opening the panel
// never reads another bot's notebook or marks a report as seen.
export const BotPanel = memo(function BotPanel({ bot, notices, onClose, onOpenPanel, onTask, onSchedule,
  chatId, providers, selection, busy, unknownWindow, source, onActivity, scheduler, onPreferences }) {
  const actions = useChatActions();
  const [tab, setTab] = useState('Activity');
  const [all, setAll] = useState(false);
  const [selectedTask, select] = useState(null);
  const thread = source ?? selectedTask;
  const manage = section => onTask(bot.id, section);
  const name = bot.qualifiedName ?? bot.name;
  // A specialist's chat and its model can arrive before the profile.
  const ready = Boolean(bot.tasks);
  // Show the destination even if it was already beside the chat. Let the
  // address field or a newer user action keep focus if it has taken it.
  const openPanel = kind => {
    onClose();
    onOpenPanel(kind);
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active === document.body || active?.id === 'bot-panel-toggle') document.getElementById('panel-' + kind)?.focus();
    });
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
  if (thread && ready) return <EditorDialog className="bot-panel" label={label} onCancel={onClose} dismissOnBackdrop>
    {notices}
    <TaskThread key={thread.taskId + (thread.started ?? '')} bot={bot} thread={thread}
      onClose={onClose} onBack={back} onTask={onTask} />
  </EditorDialog>;
  return <EditorDialog className="bot-panel" label={label} onCancel={onClose} dismissOnBackdrop>
    <div className="bot-panel-actions spread">
      <IconButton icon="settings" size={20} label={'Settings for ' + name} disabled={!ready} onClick={() => manage('profile')} />
      <button className="bot-portrait" type="button" disabled={!ready} onClick={() => manage('appearance')} title="Change appearance" aria-label={'Change appearance for ' + name}>
        <BotAvatar id={bot.id} size={52} state="idle" />
      </button>
      <CloseButton label="Close bot details" onClick={onClose} />
    </div>
    {notices}
    <h2>{name}</h2>
    {showsModelPicker(providers) && <ModelPicker chatId={chatId} view={providers} selection={selection} busy={busy} unknownWindow={unknownWindow}
      onUse={(providerId, model) => { onClose(); actions.useModel(providerId, model, chatId); }}
      onError={actions.report} onManage={() => actions.navigate('settings', 'models')} />}
    {!ready ? <p role="status" className="bot-panel-status caption">{bot.profileStatus}</p> : <>
      <div className="bot-panel-tabs inline-row" role="group" aria-label="Bot details">
        {['Activity', 'Library'].map(value => <button key={value} type="button" aria-pressed={tab === value} onClick={() => setTab(value)}>{value}</button>)}
      </div>
      {tab === 'Activity'
        ? <BotActivity chatId={chatId} bot={bot} onClose={onClose} onManage={manage} onRead={taskId => select({ taskId })} onSchedule={onSchedule}
            onOpenPanel={openPanel} all={all} setAll={setAll} scheduler={scheduler} onPreferences={onPreferences} />
        : <BotLibrary bot={bot} onManage={manage} onOpenPanel={openPanel} />}
    </>}
  </EditorDialog>;
});
