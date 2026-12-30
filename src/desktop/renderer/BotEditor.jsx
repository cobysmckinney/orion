import React, { useId, useLayoutEffect, useMemo, useState } from 'react';
import { Button, Select, FormError, Field, Toggle, SettingRow, SettingsGroup, useMinute } from './ui.jsx';
import { EditorDialog, EditorForm, useFields, useSubmission } from './EditorForm.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { taskCountText } from './bots-view.js';
import { BotAvatar, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor, AvatarPicker } from './AvatarPicker.jsx';
import { InstructionHistory } from './InstructionHistory.jsx';
import { WhenFields } from './ScheduleParts.jsx';
import { BriefSources } from './SchedulePreview.jsx';
import { previewTimes } from './schedule-preview-view.js';
import { briefFields, FOLLOW_UP_SCOPE, isBriefFollowUp, isDailyBrief } from '../../daily-brief.js';
import { NOTIFICATION_MODES } from '../../task-notifications.js';
import { MAX_NAME_CHARS, MAX_PROMPT_CHARS } from '../../schedule-spec.js';
import { templateSpecialty, MAX_SPECIALTY_CHARS, CONTRIBUTION_FIELDS } from '../../bot-profile.js';
import { DEFAULT_WHEN, canBecomeBot, describeSchedule, isHealthJob, scheduleFrom } from './schedule-view.js';
import { BOT_STARTERS, DEFAULT_MISSION, editorForm, specialtyPreview } from './bot-editor.js';

const api = window.orion;

// Templates are instruction drafts. Switching presets must keep the
// identity the user chose and restore any edits when they switch back.
function Starters({ form, selected, onChoose }) {
  const choose = starter => {
    if (selected === starter.label) return;
    const templates = { ...form.templates, [selected]: form.instructions };
    onChoose({ label: starter.label, instructions: templates[starter.label] ?? starter.instructions, templates });
  };
  return <div className="bot-starters" role="group" aria-label="Instruction template">
    {BOT_STARTERS.map(starter =>
      <Button key={starter.label} small icon={starter.starter?.icon ?? 'sliders'} aria-pressed={selected === starter.label}
        onClick={() => choose(starter)}>{starter.label}</Button>)}
  </div>;
}

// A profile edit never rewrites a task or reschedules the original mission,
// even when another process changed it.
export function BotEditor({ entry, draft, specialist, duplicate, profiles, limits, onBrief, onSave, onCancel, onDuplicate, onRemove, onInstructionsChanged }) {
  const { lookFor } = useBotProfiles();
  const [initial, setInitial] = useState(() => {
    const base = editorForm(entry, lookFor, duplicate, profiles);
    return specialist && !entry ? { ...base, name: specialist.name, instructions: specialist.instructions, label: 'Custom' } : base;
  });
  const [restored, setRestored] = useState(() => draft?.current?.form);
  const { values: form, setValues: setForm, input } = useFields(restored ?? initial);
  const [saved, setSaved] = useState(null);
  const [suggestFor, setSuggestFor] = useState(null);
  useLayoutEffect(() => {
    if (draft) draft.current = form === initial ? null : { form };
  }, [draft, form]);
  const [expanded, setExpanded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [addingInstructions, setAddingInstructions] = useState(false);
  const creating = !entry || duplicate;
  const template = form.label ?? BOT_STARTERS.find(item => item.instructions === initial.instructions)?.label ?? 'Custom';
  const change = fields => setForm(previous => ({ ...previous, ...fields }));
  const closePreview = () => setExpanded(false);
  const cancel = () => { if (draft) draft.current = null; onCancel(); };
  const mission = form.instructions.trim() || DEFAULT_MISSION;
  const replaceInstructions = instructions => {
    // Keep unsaved name, appearance and specialty changes in this editor.
    const replace = values => ({ ...values, instructions, label: BOT_STARTERS.find(item => item.instructions === instructions)?.label ?? 'Custom' });
    const next = replace(form);
    setInitial(form === initial || form === saved ? next : replace(saved ?? initial));
    setForm(next);
    setRestored(null);
    setSaved(null);
    setSuggestFor(null);
    onInstructionsChanged();
  };
  const profile = creating ? null : entry.item;
  const automatic = specialtyPreview(mission, profile);
  const canSuggest = !form.specialty.trim() && !templateSpecialty(mission) &&
    (profile?.mission !== mission || (!profile.specialtyPending && profile.inferredSpecialty === undefined));
  const suggestSpecialty = canSuggest && suggestFor === mission;
  const nameField = <Field label="Bot name">
    <input {...input('name')} maxLength={MAX_NAME_CHARS} required pattern=".*\S.*"
      autoFocus={creating} autoComplete="off" placeholder="Name your bot" />
  </Field>;
  const specialtyField = <div className="vstack">
    <Field label="Specialty (optional)" hint="All bots see this label. Leave out private details.">
      <input {...input('specialty')} name="specialty" maxLength={MAX_SPECIALTY_CHARS} autoComplete="off"
        placeholder={automatic} />
      <span className="sr-only" aria-live="polite">{!form.specialty.trim() && automatic}</span>
    </Field>
    {canSuggest && <Toggle id="suggest-specialty" label="Suggest a specialty on this save"
      description="Your AI provider reads the instructions to generate a public label."
      checked={suggestSpecialty} onChange={checked => setSuggestFor(checked ? mission : null)} />}
  </div>;
  const publicFields = <details className="public-contributions">
    <summary>What this bot can contribute</summary>
    <p className="caption">Shared with other bots for relevant work. The specialty describes what this bot covers. Keep names, account details and private instructions out. This grants no access.</p>
    {Object.entries(CONTRIBUTION_FIELDS).map(([key, label]) => <Field key={key} label={label}>
      <input name={key} autoComplete="off" maxLength={MAX_SPECIALTY_CHARS}
        value={form.contributions?.[key] ?? ''}
        onChange={event => change({ contributions: { ...form.contributions, [key]: event.target.value } })} />
    </Field>)}
  </details>;
  const instructionId = useId();
  const instructionsField = <div className="field">
    <span className="spread wrap-row">
      <label htmlFor={instructionId}>Instructions (optional)</label>
      {!creating && <Button className="show-instructions" variant="text" small icon="history" onClick={() => setHistoryOpen(true)}>
        Instruction history
      </Button>}
    </span>
    <textarea id={instructionId} rows={creating ? 2 : 5} {...input('instructions')} autoFocus={addingInstructions} maxLength={limits?.mission ?? MAX_PROMPT_CHARS}
      placeholder={creating ? 'e.g. Compare supplier quotes and flag price changes.' : DEFAULT_MISSION} />
  </div>;
  const picker = <AvatarPicker name={form.name} look={form.look} onChange={look => change({ look })}
    compact={creating} onExpand={() => setExpanded(true)}>
    {creating && <>
      {nameField}
      {!specialist && !duplicate && (addingInstructions || restored?.instructions ? instructionsField :
        <Button className="add-instructions" small variant="text" icon="plus" onClick={() => setAddingInstructions(true)}>Add instructions</Button>)}
      {specialtyField}
    </>}
  </AvatarPicker>;
  const submit = async () => {
    setSaved(null);
    // A new visit starts fresh while Create is pending. Only restore a
    // refused submission if another editor hasn't since claimed the slot.
    const pending = {};
    if (draft) draft.current = pending;
    const { name, specialty, contributions, look, approvalMode, computer } = form;
    try {
      setSuggestFor(null);
      await onSave({ name: name.trim(), specialty: specialty.trim(), suggestSpecialty, contributions, instructions: mission, look, approvalMode, computer });
      setRestored(null);
      if (!creating) setSaved(form);
    } catch (error) {
      if (draft?.current === pending) draft.current = { form };
      throw error;
    }
  };
  return <>
    <EditorForm className="bot-editor" onSubmit={submit} submitDisabled={!form.name.trim()}
      onChange={event => { if (event.target.name === 'specialty' || event.target.tagName === 'TEXTAREA') setSuggestFor(null); }}
      onCancel={cancel} cancelLabel={saved === form ? 'Done' : 'Cancel'} submitLabel={creating ? 'Create bot' : 'Save changes'}
      actions={!creating && <>
        <Button variant="text" className="duplicate" icon="copy" iconSize={16} onClick={onDuplicate}>Duplicate</Button>
        <Button variant="text" icon="trash" className="delete-profile" onClick={onRemove}>Delete bot</Button>
      </>}>
      {restored && <div className="page-note spread">
        <span role="status">Draft restored</span>
        <Button small variant="text" onClick={() => { setForm(initial); setRestored(null); setAddingInstructions(false); }}>Start over</Button>
      </div>}
      {duplicate && <p className="page-note">The copy starts with a fresh notebook, skills and memory. Messages, trackers and scheduled tasks stay with the original bot.</p>}
      <div className="bot-form">
        <div className="bot-fields">
          {creating ? <>
            {picker}
            {specialist && <>
              <Field label="Workflow instructions">
                <textarea rows={8} {...input('instructions')} required maxLength={limits?.mission ?? 8000} />
              </Field>
              <p className="page-note">Check the steps and remove anything private. This bot starts with its own memory and skills. Existing rules for all bots apply.</p>
            </>}
          </> : <>
            <section className="bot-appearance">
              <h3>Appearance</h3>
              {picker}
            </section>
            <div className="bot-identity-fields">{nameField}{specialtyField}</div>
            <div className="profile-templates vstack">
              <span>Instruction template</span>
              <Starters form={form} selected={template} onChoose={fields => { setSuggestFor(null); change(fields); }} />
            </div>
            {instructionsField}
            {onBrief && template === 'Briefing' && <div>
              <Button className="profile-brief" small icon="clock" onClick={onBrief}>Set up a daily brief</Button>
            </div>}
          </>}
          {publicFields}
        </div>
      </div>
      {saved === form && <p role="status" className="page-note">Profile saved.</p>}
    </EditorForm>
    {historyOpen && <InstructionHistory api={api} id={entry.item.id} dirty={mission !== ((saved ?? initial).instructions.trim() || DEFAULT_MISSION)}
      onRestored={replaceInstructions} onClose={() => setHistoryOpen(false)} />}
    {expanded && <EditorDialog className="avatar-dialog" label="Bot appearance" onCancel={closePreview}>
      <AvatarEditor name={form.name} initial={form.look} onCancel={closePreview} onSave={look => { change({ look }); closePreview(); }} />
    </EditorDialog>}
  </>;
}

export function DeleteBotDialog({ bot, onDelete, onCancel }) {
  const [clear, setClear] = useState(false);
  const tasks = bot.schedule ? [bot, ...bot.tasks] : bot.tasks;
  // Live activity can refresh the list under the user's pointer. Ask
  // the host to check the set they opened, even if the new tasks have
  // already rendered. A failed attempt reloads the list for review.
  const [taskIds, setTaskIds] = useState(() => tasks.map(task => task.id));
  useLayoutEffect(() => {
    if (!taskIds) setTaskIds(tasks.map(task => task.id));
  }, [taskIds, tasks]);
  const remove = async () => {
    if (!onDelete) return;
    const clearBrowser = Boolean(clear && bot.hasPrivateBrowser);
    try { await onDelete({ tasks: taskIds.length, taskIds, clearBrowser }); }
    catch (error) { setClear(false); setTaskIds(null); throw error; }
  };
  const label = `Delete ${bot.qualifiedName ?? bot.name}?`;
  return <EditorDialog label={label} className="task-dialog" onCancel={onCancel}>
    <EditorForm className="delete-bot" onCancel={onCancel} submitVariant="danger" submitLabel="Delete bot" savingLabel="Deleting…"
      onSubmit={remove} submitDisabled={!onDelete} cancelLabel={onDelete ? 'Cancel' : 'Close'}>
      <div className="profile-header"><h2><BotAvatar id={bot.id} size={36} />{label}</h2></div>
      <p className="row-text">This stops work in progress and deletes {tasks.length ? `${taskCountText(bot)}, ` : ''}the notebook, skills, memory, trackers and reports.</p>
      <p className="row-text">Saved messages, files and shared sign-ins stay on this computer.</p>
      {onDelete && bot.hasPrivateBrowser && <Toggle id="delete-bot-browser" label="Clear this bot’s separate browser" checked={clear} onChange={setClear}
        description="Sign out of websites and clear site data, cache and browsing history for this bot only." />}
      {tasks.length > 0 && <details>
        <summary>Review tasks</summary>
        <ul>{tasks.map(task => <li key={task.id}>{task.name} <span className="subtext">· {describeSchedule(task.schedule)}{task.ended ? ' · Ended' : !task.enabled && ' · Paused'}</span></li>)}</ul>
      </details>}
    </EditorForm>
  </EditorDialog>;
}

function ComputerOptions({ settings, onChange, disabled }) {
  return <>
    <Toggle id="bot-own-folder" label="Separate working folder" disabled={disabled} checked={settings.ownFolder}
      onChange={ownFolder => onChange({ ...settings, ownFolder })}
      description={settings.ownFolder ? 'Start work here and keep this bot’s downloads together.' : 'Use the original workspace and your usual Downloads folder.'} />
    <Toggle id="bot-own-browser" label="Separate browser profile" disabled={disabled} checked={settings.ownBrowser}
      onChange={ownBrowser => onChange({ ...settings, ownBrowser })}
      description={settings.ownBrowser ? 'Keep website sign-ins and browsing history separate. Sign in yourself in Browser.'
        : 'This bot and its tasks can use Gizmo’s shared website sign-ins and history.'} />
  </>;
}

export function Computer({ bot, onSave }) {
  const primary = bot.id === MAIN_BOT;
  const current = bot.computer ?? { ownFolder: false, ownBrowser: false };
  const [draft, setDraft] = useState(null);
  const settings = draft ?? current;
  const [saved, setSaved] = useState(false);
  const changed = current.ownFolder !== settings.ownFolder || current.ownBrowser !== settings.ownBrowser;
  const { submit: apply, saving, error, setError } = useSubmission(async () => {
    await onSave(bot.id, 'computer', settings);
    setDraft(null);
    setSaved(true);
  });
  const open = () => api.bots.openFolder(primary ? null : bot.id).catch(problem => setError(problem.message));
  return <SettingsGroup id="bot-computer" title="On this computer"
    description="Runs locally with your user account’s permissions. A separate folder organizes files and does not restrict which files the bot can access.">
    <SettingRow label="Working folder" description={bot.workspace}>
      {!bot.folderUnavailable && <Button small icon="folder" iconSize={15} onClick={open}> Open folder</Button>}
    </SettingRow>
    {primary
      ? <SettingRow label="Gizmo’s browser" description="Specialists with a shared browser profile also use these sign-ins and browsing history." />
      : <ComputerOptions settings={settings} onChange={next => { setDraft(next); setSaved(false); setError(''); }} disabled={saving} />}
    <p className="page-note">Scheduled tasks use the same computer as their bot. Bookmarks are shared across bots.</p>
    {bot.folderUnavailable && <p className="page-warning" role="status">
      This folder is unavailable. Put it back or create an empty folder for this bot. Gizmo won’t move your files or replace a link.
    </p>}
    {(changed || bot.folderUnavailable) && <div>
      <p className="page-note">Saving closes this bot’s tabs and stops its downloads. Existing files stay where they are.</p>
      <div className="row-actions">
        {changed && <Button variant="text" disabled={saving} onClick={() => { setDraft(null); setError(''); }}>Cancel</Button>}
        <Button variant="primary" disabled={saving} onClick={apply}>{changed ? 'Save computer settings' : 'Create folder'}</Button>
      </div>
    </div>}
    {saved && !changed && <p role="status" className="page-note">Computer settings saved.</p>}
    <FormError>{error}</FormError>
  </SettingsGroup>;
}

// An existing bot's original mission can still run on a schedule. Only
// that schedule uses the profile's instructions and can return to manual.
// host: the Bots page's view, for the preview's scheduler and background lines.
export function TaskEditor({ owner, entry, initial, host = null, onSave, onCancel }) {
  const { lookFor } = useBotProfiles();
  const mission = entry?.type === 'bot';
  const item = entry?.item;
  const health = isHealthJob(item);
  const brief = initial?.brief || isDailyBrief(item);
  const followUp = initial?.followUp || isBriefFollowUp(item);
  const { values: form, input, change } = useFields(() => entry ? { ...editorForm(entry, lookFor), lastDay: item.lastDay ?? '', notificationMode: item.notificationMode ?? 'always' }
    : { ...DEFAULT_WHEN, lastDay: '', notificationMode: 'always', kind: initial?.brief ? 'daily' : DEFAULT_WHEN.kind,
        name: initial?.name ?? '', instructions: initial?.instructions ?? '', approvalMode: 'auto', briefSource: initial?.briefSource,
        ...(followUp && { kind: 'once', at: initial.at, approvalMode: 'ask' }) });
  const schedule = scheduleFrom(form);
  const convert = !mission && form.learns;
  const recurring = !mission && !health && !convert && form.kind !== 'once';
  const allowLastDay = recurring && !followUp;
  const lastDay = allowLastDay && form.lastDay || null;
  const minute = useMinute();
  const [refresh, setRefresh] = useState(0);
  const times = useMemo(() => previewTimes(schedule, item, Date.now(), lastDay), [schedule, item, lastDay, minute, refresh]);
  const needsReview = Boolean(lastDay || item?.lastDay);
  const submit = () => {
    if (form.instructions.length > MAX_PROMPT_CHARS) throw new Error(`Shorten the instructions to ${MAX_PROMPT_CHARS} characters.`);
    if (needsReview && !times.review) throw new Error(times.error || 'Check the schedule and Last day.');
    if (needsReview) setRefresh(count => count + 1);
    return onSave({ name: form.name.trim(), prompt: form.instructions.trim(), schedule,
      approvalMode: health ? undefined : form.approvalMode,
      ...(needsReview && { lastDay, timingReview: times.review }),
      ...(recurring && { notificationMode: form.notificationMode }),
      ...(followUp && { scope: FOLLOW_UP_SCOPE, approvalMode: 'ask' }),
      ...(brief && !mission && briefFields(form.briefSource)) }, convert);
  };
  const fixedTime = form.time && ['daily', 'weekdays', 'weekly'].includes(form.kind);
  const scheduleLabel = brief ? `Schedule brief${fixedTime ? ' · ' + describeSchedule(schedule) : ''}` : 'Schedule task';
  return <EditorForm className="bot-editor" onSubmit={submit} onCancel={onCancel} submitDisabled={needsReview && !times.review}
    submitLabel={convert ? 'Save as a bot' : entry ? 'Save changes' : scheduleLabel}>
    <div className="bot-section-head profile-header">
      <h2><BotAvatar id={owner.id} size={34} />{owner.name}</h2>
      <span className="row-sub">{mission ? 'Run bot instructions' : entry ? 'Edit task' : 'New task'}</span>
    </div>
    <div className="bot-fields">
      {mission ? <p className="row-text">{item.mission}</p> : <>
        {initial?.workflow && <p className="page-note">Check the instructions, then choose when to run. No files or permissions carry over.</p>}
        {followUp && <p className="page-note">Read-only follow-up · Review the item, instructions and local time before saving. The source stays unchanged.</p>}
        {initial && !initial.brief && !initial.workflow && !followUp && <p className="page-note">Only your original request is copied. Chat history, attachments, invited bots and approvals stay behind.</p>}
        {initial?.needsContext && <label className="page-warning">
          <input type="checkbox" required /> {initial.attached ? 'The original files won’t be attached. ' : 'This may refer to earlier context. '}
          I’ve included everything this task needs in the instructions.
        </label>}
        <Field label="Task name">
          <input {...input('name')} maxLength={MAX_NAME_CHARS} required pattern=".*\S.*" autoFocus
            autoComplete="off" placeholder="Morning briefing" />
        </Field>
        {!health && <Field label="Instructions">
          <textarea rows={4} {...input('instructions')}
            maxLength={MAX_PROMPT_CHARS} required placeholder="What should the bot do each time? What should it report?" />
        </Field>}
      </>}
      {brief && <BriefSources owner={owner} item={item} host={host} convert={convert} source={form.briefSource} onChange={mission ? null : value => change('briefSource', value)} />}
      <WhenFields form={form} input={input} allowManual={mission} allowLastDay={allowLastDay} schedule={schedule} item={item}
        preview={{ times, owner, approvalMode: form.approvalMode, direct: health, host, instructions: form.instructions, convert, brief, followUp }} />
      {recurring && <Field label="Notifications" hint={{
        always: 'Get a notification after each run. Every run saves a report.',
        changes: 'The first verified check sets a baseline. Get alerts for changes, incomplete checks or work needing attention.',
        attention: 'Only alert for problems, requests for review or outstanding work. Reports stay available.',
        digest: 'Get a digest when the first run of a new local day finishes. See results in Task history. Problems and open work still alert right away.',
      }[form.notificationMode]}>
        <Select {...input('notificationMode')}>
          {Object.entries(NOTIFICATION_MODES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </Field>}
      {item?.historyRevision && (form.instructions.trim() !== item.prompt || form.briefSource !== item.briefSource || !recurring) &&
        <p className="page-note">Saving this change resets the comparison history. Run reports stay available.</p>}
      {!mission && !followUp && !lastDay && canBecomeBot(item) && <Toggle id="bot-learns" label="Make this task a bot" checked={Boolean(convert)}
        onChange={learns => change('learns', learns)} description="Give this task its own profile and notebook. Past runs stay available. You can’t undo this." />}
    </div>
  </EditorForm>;
}
