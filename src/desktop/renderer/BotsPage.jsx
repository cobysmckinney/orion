import React, { useEffect, useRef, useState, memo } from 'react';
import { BotNotebook } from './BotNotebook.jsx';
import { briefingTask } from './bot-editor.js';
import { Button, Empty } from './ui.jsx';
import { BotAvatar, BotBadge, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor } from './AvatarPicker.jsx';
import { BotEditor, Computer, DeleteBotDialog, TaskEditor } from './BotEditor.jsx';
import { MemoryPage } from './MemoryPage.jsx';
import { SkillsPage } from './SkillsPage.jsx';
import { EditorDialog } from './EditorForm.jsx';
import { SchedulerLine, ScheduleFileNotice } from './ScheduleParts.jsx';
import { ScheduleRow } from './ScheduleRow.jsx';
import { OutlookWatch } from './OutlookWatch.jsx';
import { DEFAULT_WHEN, isHealthJob } from './schedule-view.js';
import { orion, botChatAfterSave, libraryOwnerProps } from './bots-view.js';

const api = window.orion;

function BotDetails({ bot, section, profile, notebook, skills, memory, onComputer, onEditTask, children }) {
  const [tab, setTab] = useState(section);
  const [visited, setVisited] = useState([section]);
  const primary = bot.id === orion.id;
  const sections = ['Profile', 'Tasks', ...(primary ? [] : ['Notebook']), 'Skills', 'Memory', 'Computer'];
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
      {sections.map(label => <button key={label} type="button" aria-pressed={tab === label.toLowerCase()}
        onClick={() => select(label.toLowerCase())}>{label}</button>)}
    </div>
    {/* Keep each editor and any pending save with this bot across tabs. */}
    <div hidden={tab !== 'profile'}>{profile}</div>
    <div hidden={tab !== 'notebook'}>{notebook}</div>
    {/* Fetch each library only on its first visit, then keep its drafts and pending saves. */}
    {visited.includes('skills') && <div hidden={tab !== 'skills'}>{skills}</div>}
    {visited.includes('memory') && <div hidden={tab !== 'memory'}>{memory}</div>}
    <div hidden={tab !== 'computer'}><Computer bot={bot} onSave={onComputer} /></div>
    {tab === 'tasks' && <>
      {children}
      {!primary && !bot.schedule && <Button variant="text" className="schedule-instructions" icon="clock" iconSize={15}
        onClick={() => onEditTask({ type: 'bot', id: bot.id, item: bot }, bot)}> Schedule the bot’s own instructions</Button>}
    </>}
  </>;
}

// The directory and the sidebar share their data. A save updates both at once.
export const BotsPage = memo(function BotsPage({ bots, tasks, focus, onEdit,
  onCancel, onError, onChat, onOpenSession, refresh, onLibraryChanged, onCompose }) {
  const { saveLook, lookFor } = useBotProfiles();
  const { section, nonce, taskId } = focus ?? {};
  const { entries, profiles } = bots;
  const target = taskId ? entries.find(row => row.id === taskId)?.owner?.id : focus?.target;
  const [draft, setDraft] = useState(() => focus?.taskDraft ? { number: 0, initial: focus.taskDraft.blank ? null : focus.taskDraft, watch: focus.taskDraft.watch } : null);
  const [removing, setRemoving] = useState(null);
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
  const review = removing && profiles.find(bot => bot.id === removing);
  const startBrief = () => {
    const { name, prompt } = briefingTask({ label: 'Briefing', time: DEFAULT_WHEN.time });
    setDraft({ initial: { brief: true, name, instructions: prompt } });
  };
  const save = async ({ name, instructions, approvalMode, look, computer }) => {
    const fields = { name, mission: instructions, approvalMode };
    const creating = target === 'new' || section === 'duplicate';
    const next = creating ? await api.bots.create({ ...fields, schedule: null, computer, firstTask: null }) : await api.bots.action(target, 'profile', fields);
    bots.setData(next);
    if (!creating) {
      // Keep the other tabs' drafts in place. The profile and its look
      // have separate stores, so the second write can still fail.
      if (!await saveLook(target, look, focus)) throw new Error('Name and instructions saved. Try saving the appearance again.');
      return;
    }
    // Once created, never offer to retry creation for a failed look.
    const id = botChatAfterSave('new', next);
    if (id) saveLook(id, look);
    if (current.current === focus) {
      if (id) onChat(id);
      else onCancel();
    }
  };
  const saveAppearance = async look => {
    if (!await saveLook(target, look, focus)) throw new Error('Could not save the appearance. Try again.');
    if (section === 'appearance' && current.current === focus) onCancel();
  };
  const saveTask = async (fields, convert) => {
    const { entry: edited, owner = profile } = draft;
    if (!edited) {
      tasks.setData(await api.createScheduledTask({ ...fields, botId: owner.id === orion.id ? null : owner.id }));
    } else if (edited.type === 'bot') {
      bots.setData(await api.bots.action(edited.id, 'timing', fields.schedule));
    } else {
      tasks.setData(await api.scheduleAction(edited.id, 'edit', isHealthJob(edited.item) ? { name: fields.name, schedule: fields.schedule } : fields));
      if (convert) {
        const next = await api.scheduleAction(edited.id, 'make-bot');
        tasks.setData(next);
        await bots.reload();
        if (current.current === focus) onChat(botChatAfterSave(edited, next));
      }
    }
    setDraft(active => active?.number === draft.number ? null : active);
  };
  const act = async (id, action, payload) => {
    try {
      bots.setData(await api.bots.action(id, action, payload));
      if (action === 'computer') await tasks.reload();
    } catch (problem) {
      if (action.includes('notebook')) bots.reload();
      else onError(problem);
      throw problem;
    }
  };
  const removeBot = async options => {
    try { bots.setData(await api.bots.action(removing, 'remove', options)); }
    catch (error) {
      await Promise.all([bots.reload(), tasks.reload()]);
      throw error;
    }
    saveLook(removing, null);
    tasks.reload();
    setRemoving(null);
    if (current.current === focus) onChat(orion.id);
  };
  const quietAct = (id, action, payload) => act(id, action, payload).catch(() => {});
  const taskAct = async (id, action) => {
    try {
      tasks.setData(await api.scheduleAction(id, action));
      if (action === 'remove') bots.reload();
    } catch (problem) { onError(problem); }
  };
  const limits = bots.data?.limits;
  const scheduled = entries.filter(row => row.owner === profile && (row.type === 'task' || row.item.schedule));
  const taskList = () => {
    if (!scheduled.length && unavailable) return null;
    if (!scheduled.length) return <Empty title="No scheduled tasks">Add a one-time or repeating task for this bot.</Empty>;
    return <div className="rows">{scheduled.map(row => <ScheduleRow key={row.id} entry={row}
      focused={taskId === row.id ? nonce : 0} onEdit={() => editTask(row, row.owner)}
      onAction={row.type === 'bot' ? quietAct : taskAct} onOpenSession={onOpenSession} />)}</div>;
  };
  const editor = () => {
    if (!profile && target !== 'new') return bots.error ? null : <Empty title={bots.data ? 'This bot is no longer available.' : 'Loading…'} />;
    const main = target === orion.id;
    const form = main || section === 'appearance'
      ? <AvatarEditor initial={lookFor(target)} name={profile.name} onSave={saveAppearance} onCancel={onCancel} />
      : <BotEditor entry={entry} draft={focus.draft} profiles={profiles} duplicate={section === 'duplicate'} limits={limits} onBrief={profile?.runsDisabled ? null : startBrief} onSave={save} onCancel={onCancel}
          onDuplicate={() => onEdit(target, 'duplicate')} onRemove={() => setRemoving(target)} />;
    if (target === 'new' || ['duplicate', 'appearance'].includes(section)) return form;
    const library = libraryOwnerProps(profile.id, onLibraryChanged);
    return <BotDetails key={profile.id} bot={profile} section={section} profile={form} onComputer={act} onEditTask={editTask}
      skills={<SkillsPage embedded {...library} refresh={refresh} onError={onError} onCompose={onCompose} />}
      memory={<MemoryPage embedded {...library} refresh={refresh} onError={onError} onOpenSession={onOpenSession} />}
      notebook={!main && <BotNotebook bot={profile} limit={limits?.notebook} onAction={act} />}>
      {!profile.runsDisabled && <div className="task-shortcuts">
        <Button small icon="clock" onClick={() => setDraft({ watch: true })}>Watch for a reply</Button>
        <Button small onClick={startBrief}>Set up a daily brief</Button>
      </div>}
      {taskList()}
      {data && <SchedulerLine scheduler={data.scheduler} background={data.background}
        count={scheduled.filter(row => row.item.enabled).length} />}
    </BotDetails>;
  };
  return <main className="page bots-page" aria-label="Bot settings">
    {data && <ScheduleFileNotice notice={data.scheduler?.fileNotice} />}
    {editor()}
    {review && <DeleteBotDialog bot={review} onDelete={removeBot} onCancel={() => setRemoving(null)} />}
    {draft?.watch && profile && <OutlookWatch owner={profile} scheduler={data?.scheduler} context={draft.initial?.context} onCancel={closeTask}
      onSave={view => { tasks.setData(view); closeTask(); }} />}
    {draft && !draft.watch && profile && <EditorDialog key={draft.number} className="task-dialog" label={draft.entry ? 'Edit task' : 'New task'} onCancel={closeTask}>
      <TaskEditor owner={profile} {...draft} host={data} onSave={saveTask} onCancel={closeTask} />
    </EditorDialog>}
  </main>;
});
