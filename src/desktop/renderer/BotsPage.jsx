import React, { useEffect, useRef, useState, memo } from 'react';
import { inboxDraft, saveBotProfile } from './bot-editor.js';
import { MORNING_BRIEFING } from '../../daily-brief.js';
import { MorningSetup } from './MorningBriefing.jsx';
import { Button, Empty } from './ui.jsx';
import { BotAvatar, BotBadge, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor } from './AvatarPicker.jsx';
import { BotEditor, DeleteBotDialog, TaskEditor } from './BotEditor.jsx';
import { FolderSettings } from './FolderSettings.jsx';
import { StartingTools } from './StartingTools.jsx';
import { SystemFolderNotice } from './SystemFolderNotice.jsx';
import { MemoryPage } from './MemoryPage.jsx';
import { SharedResults, useSharedResultsLab } from './SharedResults.jsx';
import { Trackers } from './Trackers.jsx';
import { SkillsPage } from './SkillsPage.jsx';
import { EditorDialog } from './EditorForm.jsx';
import { SchedulerLine, ScheduleFileNotice } from './ScheduleParts.jsx';
import { ScheduleRow } from './ScheduleRow.jsx';
import { ReplyWatch } from './OutlookWatch.jsx';
import { MailWatchChooser } from './MailWatch.jsx';
import { EventTrigger } from './EventTrigger.jsx';
import { isHealthJob } from './schedule-view.js';
import { orion, botChatAfterSave, FOLDER_SETTINGS, libraryOwnerProps } from './bots-view.js';

const api = window.orion;

function BotDetails({ bot, section, profile, skills, memory, trackers, refresh, onComputer, onFolder, onEditTask, onShared, children }) {
  const [chosen, setTab] = useState(section);
  const sharing = useSharedResultsLab(api, refresh);
  const [visited, setVisited] = useState([section]);
  const primary = bot.id === orion.id;
  const sections = { profile: 'Profile', tasks: 'Tasks', memory: 'Memory', skills: 'Skills', trackers: 'Trackers',
    ...(sharing && { shared: 'Shared results' }), ...(!primary && { tools: 'Starting tools' }), computer: FOLDER_SETTINGS };
  // A Lab turned off meanwhile takes its tab with it.
  const tab = sections[chosen] ? chosen : 'profile';
  function select(next) {
    setTab(next);
    if (!visited.includes(next)) setVisited([...visited, next]);
  }
  return <>
    <div className="bot-section-head profile-header">
      <h2><BotAvatar id={bot.id} size={40} />{bot.name}<BotBadge bot={bot} /></h2>
      {tab === 'tasks'
        ? <Button id="new-task" variant="primary" icon="plus" iconSize={16} onClick={() => onEditTask(null, bot)}> New task</Button>
        : null}
    </div>
    <div className="segmented bot-sections" role="group" aria-label="Manage bot">
      {Object.entries(sections).map(([id, label]) => <button key={id} type="button" aria-pressed={tab === id}
        onClick={() => select(id)}>{label}</button>)}
    </div>
    <SystemFolderNotice item={bot} onAction={onFolder}>
      {bot.tasks.length ? 'This bot and its tasks work in' : 'This bot works in'}
    </SystemFolderNotice>
    {/* Keep each editor and any pending save with this bot across tabs. */}
    <div hidden={tab !== 'profile'}>{profile}</div>
    {/* Fetch each library only on its first visit, then keep its drafts and pending saves. */}
    {visited.includes('skills') && <div hidden={tab !== 'skills'}>{skills}</div>}
    {visited.includes('memory') && <div hidden={tab !== 'memory'}>{memory}</div>}
    {visited.includes('trackers') && <div hidden={tab !== 'trackers'}>{trackers}</div>}
    {sharing && visited.includes('shared') && <div hidden={tab !== 'shared'}><SharedResults api={api} bot={bot} botId={primary ? null : bot.id} refresh={refresh} onChanged={onShared} /></div>}
    {visited.includes('tools') && <div hidden={tab !== 'tools'}><StartingTools api={api} bot={bot} refresh={refresh} /></div>}
    <div hidden={tab !== 'computer'}><FolderSettings api={api} bot={bot} active={tab === 'computer'} onSave={onComputer} onFolder={onFolder} /></div>
    {tab === 'tasks' && <>
      {children}
      {!primary && !bot.schedule && !bot.starter && <Button variant="text" className="schedule-instructions" icon="clock" iconSize={15}
        onClick={() => onEditTask({ type: 'bot', id: bot.id, item: bot }, bot)}> Schedule the bot’s own instructions</Button>}
    </>}
  </>;
}

// The sidebar and the profile editor review the same live task list.
export function BotRemoval({ id, directory, tasks, onCancel, onDeleted }) {
  // The schedule can drop the bot before cleanup finishes. Keep its review
  // for any error, but only a bot still in the directory can be retried.
  const [submitted, setSubmitted] = useState(null);
  const current = directory.bots?.find(item => item.id === id);
  const bot = current ?? submitted?.bot;
  useEffect(() => { if (!bot) onCancel(); }, [bot, onCancel]);
  // The native dialog can't return focus to a hidden Options button or a deleted row.
  useEffect(() => () => {
    if (document.activeElement !== document.body) return;
    const row = document.querySelector(`#bots-list [data-bot-id="${CSS.escape(id)}"] .chat-open`);
    (row ?? document.querySelector('#bots-list .selected .chat-open') ??
      document.getElementById('sidebar-search') ?? document.getElementById('new-bot'))?.focus();
  }, [id]);
  if (!bot) return null;
  const removeBot = async options => {
    // Keep the editor that initiated deletion. A task that identified
    // this bot may already be gone by the time a cleanup error is closed.
    setSubmitted({ bot, onDeleted });
    try { directory.setData(await api.bots.action(id, 'remove', options)); }
    catch (error) {
      await Promise.all([directory.reload(), tasks.reload()]);
      throw error;
    }
    // The host retires the pin, appearance and group membership together.
    tasks.reload();
    onDeleted(id);
  };
  return <DeleteBotDialog bot={bot} onDelete={current ? removeBot : null} onCancel={current ? onCancel : () => submitted.onDeleted(id)} />;
}

export function botEditorTarget(focus, entries) {
  return focus?.taskId ? entries.find(row => row.id === focus.taskId)?.owner?.id : focus?.target;
}

// The directory and the sidebar share their data. A save updates both at once.
export const BotsPage = memo(function BotsPage({ bots, tasks, focus, onEdit, onSpecialist,
  onCancel, onError, onChat, onOpenSession, refresh, onLibraryChanged, onCompose }) {
  const { saveLook, lookFor } = useBotProfiles();
  const { section, nonce, taskId } = focus ?? {};
  const { entries, profiles } = bots;
  const target = botEditorTarget(focus, entries);
  const [draft, setDraft] = useState(() => focus?.taskDraft ? { number: 0, initial: focus.taskDraft.blank ? null : focus.taskDraft,
    watch: focus.taskDraft.watch && (focus.taskDraft.context ? 'reply' : 'choose'), event: focus.taskDraft.event } : null);
  const editorNumber = useRef(0);
  const closeTask = () => setDraft(null);
  const editTask = (entry, owner) => {
    if (!owner) { onError(new Error('This bot is no longer available.')); return; }
    setDraft({ entry, owner, number: ++editorNumber.current });
  };
  useEffect(() => { bots.reload(); tasks.reload(); }, []);
  const current = useRef(null);
  useEffect(() => {
    current.current = focus;
    return () => { current.current = null; };
  }, [focus]);
  const data = bots.data ?? tasks.data;
  const unavailable = (bots.error && !bots.data) || (tasks.error && !tasks.data);
  const entry = entries.find(item => item.id === target);
  const profile = profiles.find(bot => bot.id === target);
  const startBrief = daily => setDraft({ initial: inboxDraft(daily) });
  const save = async form => {
    const { look, starter } = form;
    const creating = target === 'new' || section === 'duplicate';
    const next = await saveBotProfile(api, target, section, form);
    bots.setData(next);
    if (!creating) {
      // Keep the other tabs' drafts in place. The profile and its look
      // have separate stores, so the second write can still fail.
      if (!await saveLook(target, look, focus)) throw new Error('Name and instructions saved. Try saving the appearance again.');
      return;
    }
    // Once created, never offer to retry creation for a failed look.
    const id = botChatAfterSave('new', next);
    if (id && !next.reopened) saveLook(id, look);
    if (starter) await tasks.reload();
    if (current.current === focus) {
      if (id && starter) onEdit(id, 'tasks');
      else if (id) onChat(id);
      else onCancel();
    }
  };
  const saveAppearance = async look => {
    if (!await saveLook(target, look, focus)) throw new Error('Could not save the appearance. Try again.');
    if (section === 'appearance' && current.current === focus) onCancel();
  };
  const saveTask = async fields => {
    const { entry: edited, owner = profile } = draft;
    if (!edited) {
      tasks.setData(await api.createScheduledTask({ ...fields, botId: owner.id === orion.id ? null : owner.id }));
    } else if (edited.type === 'bot') {
      bots.setData(await api.bots.action(edited.id, 'timing', fields.schedule));
    } else {
      tasks.setData(await api.scheduleAction(edited.id, 'edit', isHealthJob(edited.item) ? { name: fields.name, schedule: fields.schedule } : fields));
    }
    setDraft(active => active?.number === draft.number ? null : active);
  };
  const act = async (id, action, payload) => {
    try {
      bots.setData(await api.bots.action(id, action, payload));
      if (action === 'computer') await tasks.reload();
    } catch (problem) {
      if (action === 'computer') await Promise.all([bots.reload(), tasks.reload()]);
      else onError(problem);
      throw problem;
    }
  };
  const quietAct = (id, action, payload) => act(id, action, payload).catch(() => {});
  const taskAct = async (id, action, payload) => {
    try {
      tasks.setData(await api.scheduleAction(id, action, payload));
      if (action === 'remove') bots.reload();
    } catch (problem) {
      onError(problem);
      // What the removal was reviewed against is out of date.
      if (action === 'remove') tasks.reload();
    }
  };
  // The bot's tasks show the same folder. After a refusal, show it as it is now.
  const botFolder = (id, action, folder) => act(id, action, folder).catch(() => bots.reload()).then(tasks.reload);
  const taskFolder = (id, action, folder) => taskAct(id, action, folder).then(tasks.reload);
  const limits = bots.data?.limits;
  const scheduled = entries.filter(row => row.owner === profile && (row.type === 'task' || row.item.schedule));
  const taskList = () => {
    if (!scheduled.length && unavailable) return null;
    if (!scheduled.length) return <Empty title="No scheduled tasks">Add a one-time or repeating task for this bot.</Empty>;
    return <div className="rows">{scheduled.map(row => <ScheduleRow key={row.id} entry={row}
      focused={taskId === row.id ? nonce : 0} onEdit={() => editTask(row, row.owner)}
      onAction={row.type === 'bot' ? quietAct : taskAct} onFolder={taskFolder} onOpenSession={onOpenSession} />)}</div>;
  };
  const editor = () => {
    if (!profile && target !== 'new') return bots.error ? null : <Empty title={bots.data ? 'This bot is no longer available.' : 'Loading…'} />;
    const main = target === orion.id;
    const briefing = profile?.tasks.find(task => task.starter === MORNING_BRIEFING);
    const form = main || section === 'appearance'
      ? <AvatarEditor initial={lookFor(target)} name={profile.name} onSave={saveAppearance} onCancel={onCancel} />
      : <BotEditor entry={entry} draft={focus.draft} specialist={focus.specialist} profiles={profiles} duplicate={section === 'duplicate'} limits={limits} onBrief={profile?.runsDisabled || briefing ? null : startBrief} onOpen={onEdit} onSave={save} onCancel={onCancel}
          onDuplicate={() => onEdit(target, 'duplicate')} onRemove={() => onEdit(target, 'delete')} onInstructionsChanged={bots.reload} />;
    if (target === 'new' || ['duplicate', 'appearance'].includes(section)) return form;
    const library = libraryOwnerProps(profile.id, onLibraryChanged);
    return <BotDetails key={profile.id} bot={profile} section={section} profile={form} refresh={refresh} onComputer={act} onFolder={botFolder} onEditTask={editTask} onShared={() => { bots.reload(); tasks.reload(); }}
      skills={<SkillsPage embedded owner={profile} {...library} refresh={refresh} onError={onError} onCompose={onCompose} />}
      memory={<MemoryPage embedded {...library} directory={bots} refresh={refresh} onError={onError} onOpenSession={onOpenSession} />}
      trackers={<Trackers api={api} botId={library.botId} refresh={refresh} />}>
      {profile.starter === MORNING_BRIEFING && tasks.data &&
        <MorningSetup key={briefing?.id + ':' + briefing?.briefSource} bot={profile} task={briefing} scheduler={data?.scheduler}
          onRetry={() => act(profile.id, 'briefing-skill')}
          onStart={async review => {
            try { tasks.setData(await api.scheduleAction(briefing.id, 'start-briefing', review)); }
            catch (error) { await Promise.all([tasks.reload(), bots.reload()]); throw error; }
          }} />}
      {!profile.runsDisabled && <div className="task-shortcuts">
        <Button small icon="clock" onClick={() => setDraft({ watch: 'choose' })}>Watch mail</Button>
        <Button small icon="bell" onClick={() => setDraft({ event: true })}>New event trigger</Button>
        {!briefing && <Button small onClick={() => startBrief(false)}>Check my inbox</Button>}
      </div>}
      {taskList()}
      {data && <SchedulerLine scheduler={data.scheduler} background={data.background}
        count={scheduled.filter(row => row.item.enabled).length} />}
    </BotDetails>;
  };
  return <main className="page bots-page" aria-label="Bot settings">
    {data && <ScheduleFileNotice notice={data.scheduler?.fileNotice} />}
    {editor()}
    {draft?.watch === 'choose' && profile && <MailWatchChooser owner={profile} onChoose={watch => setDraft({ watch })} onCancel={closeTask} />}
    {draft?.watch === 'reply' && profile && <ReplyWatch owner={profile} scheduler={data?.scheduler} context={draft.initial?.context} onCancel={closeTask}
      onSave={view => { tasks.setData(view); closeTask(); }} />}
    {(draft?.event || draft?.watch === 'filter') && profile && <EventTrigger api={api} owner={profile} mailOnly={draft.watch === 'filter'}
      scheduler={data?.scheduler} onCancel={closeTask}
      onSave={view => { tasks.setData(view); closeTask(); }} />}
    {draft && !draft.watch && !draft.event && profile && <EditorDialog key={draft.number} className="task-dialog"
      label={draft.entry ? 'Edit task' : draft.initial?.brief ? 'Check my inbox' : 'New task'} onCancel={closeTask}>
      <TaskEditor owner={profile} {...draft} host={data} onSave={saveTask} onCancel={closeTask} onSpecialist={onSpecialist} />
    </EditorDialog>}
  </main>;
});
