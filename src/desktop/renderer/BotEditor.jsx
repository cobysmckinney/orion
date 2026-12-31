import React, { useId, useLayoutEffect, useMemo, useState } from 'react';
import { Button, Select, Field, Toggle, useMinute, usePreferences } from './ui.jsx';
import { EditorDialog, EditorForm, useFields } from './EditorForm.jsx';
import { BOT_PALETTE, colorHex, SHAPES } from './bot-appearance.js';
import { taskCountText } from './bots-view.js';
import { BotAvatar, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor, AvatarPicker } from './AvatarPicker.jsx';
import { InstructionHistory } from './InstructionHistory.jsx';
import { WhenFields } from './ScheduleParts.jsx';
import { LastSkippedStep } from './RunReport.jsx';
import { BriefSources, useBriefAccounts } from './SchedulePreview.jsx';
import { previewTimes } from './schedule-preview-view.js';
import { MorningPreview, StarterChoice } from './MorningBriefing.jsx';
import { briefFields, FOLLOW_UP_SCOPE, isBriefFollowUp, isDailyBrief, MAIL_ONLY, requiredBriefSources } from '../../daily-brief.js';
import { WAIT_HOURS } from '../../sign-in-wait.js';
import { sharingLoss } from '../../shared-result-limits.js';
import { NOTIFICATION_MODES } from '../../task-notifications.js';
import { MAX_NAME_CHARS, MAX_PROMPT_CHARS } from '../../schedule-spec.js';
import { templateSpecialty, MAX_SPECIALTY_CHARS, CONTRIBUTION_FIELDS } from '../../bot-profile.js';
import { DEFAULT_WHEN, describeSchedule, isHealthJob, scheduleFrom, taskSpecialistDraft } from './schedule-view.js';
import { BOT_STARTERS, chooseTemplate, DEFAULT_MISSION, editorForm, includeCalendar, onceTime, specialtyPreview, suggestedBriefAccount } from './bot-editor.js';

const api = window.orion;

// Templates are instruction drafts. Switching presets must keep the
// identity the user chose and restore any edits when they switch back.
function Starters({ form, selected, onChoose }) {
  return <div className="bot-starters" role="group" aria-label="Instruction template">
    {BOT_STARTERS.map(starter =>
      <Button key={starter.label} small icon={starter.starter?.icon ?? 'sliders'} aria-pressed={selected === starter.label}
        onClick={() => onChoose(chooseTemplate(form, selected, starter))}>{starter.label}</Button>)}
  </div>;
}

// This choice belongs to one bot. It never changes what all bots may do
// while Gizmo is idle, so say when that setting still holds the bot back.
function idleLimit(mode, { automaticFollowUps, automaticActions }) {
  if (mode !== 'messages' && mode !== 'automatic') return '';
  if (automaticFollowUps !== true) return ' All bots are quiet until you allow suggestions in Settings → Bots and automation.';
  return mode === 'automatic' && automaticActions !== true ? ' Private work is off for all bots in Settings → Bots and automation.' : '';
}

function WorkPreference({ input, mode }) {
  const preferences = usePreferences();
  const hint = mode === 'automatic' ? 'Auto · Can message you first and do private work. Choose folders to watch in Settings → Bots and automation. Your rules still apply.'
    : mode === 'messages' ? 'Ask · Can message you first about new work. Automatic actions stay off.'
      : 'Ask · No automatic follow-ups or actions. You can change this in Activity.';
  return <Field label="When can this bot work?" hint={hint + idleLimit(mode, preferences)}>
    <Select id="bot-work" {...input('workMode')}>
      <option value="manual">Only when I ask</option>
      <option value="messages">Also allow follow-up messages</option>
      <option value="automatic">Allow follow-ups and automatic actions</option>
    </Select>
  </Field>;
}

function FaceChoice({ look, onChange }) {
  const color = Object.entries(BOT_PALETTE).find(([, value]) => colorHex(value) === colorHex(look.color))?.[0] ?? 'Custom color';
  const shape = SHAPES[look.shape.base ?? look.shape]?.name ?? 'Custom shape';
  return <div className="setup-face hstack">
    <span role="img" aria-label={`${color} · ${shape}`}><BotAvatar size={50} look={look} /></span>
    <Button small className="change-appearance" onClick={onChange}>Change appearance</Button>
  </div>;
}

// A profile edit never rewrites a task or reschedules the original mission,
// even when another process changed it.
export function BotEditor({ entry, draft, specialist, duplicate, profiles, limits, onBrief, onOpen, onSave, onCancel, onDuplicate, onRemove, onInstructionsChanged }) {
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
  const creating = !entry || duplicate;
  const morning = !entry && !specialist && Boolean(form.starter);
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
      <label htmlFor={instructionId}>{specialist ? 'Workflow instructions' : morning || duplicate ? 'Instructions' : 'Instructions (optional)'}</label>
      {!creating && <Button className="show-instructions" variant="text" small icon="history" onClick={() => setHistoryOpen(true)}>
        Instruction history
      </Button>}
    </span>
    <textarea id={instructionId} rows={specialist ? 8 : creating ? 3 : 5} {...input('instructions')} required={Boolean(morning || specialist)} maxLength={limits?.mission ?? MAX_PROMPT_CHARS}
      placeholder={creating ? 'e.g. Compare supplier quotes and flag price changes.' : DEFAULT_MISSION} />
  </div>;
  const templates = <div className="profile-templates vstack">
    <span>Instruction template</span>
    <Starters form={form} selected={template} onChoose={next => { setSuggestFor(null); setForm(next); }} />
  </div>;
  const submit = async () => {
    setSaved(null);
    // A new visit starts fresh while Create is pending. Only restore a
    // refused submission if another editor hasn't since claimed the slot.
    const pending = {};
    if (draft) draft.current = pending;
    try {
      setSuggestFor(null);
      await onSave({ ...form, suggestSpecialty });
      setRestored(null);
      if (!creating) setSaved(form);
    } catch (error) {
      if (draft?.current === pending) draft.current = { form };
      throw error;
    }
  };
  return <>
    <EditorForm className="bot-editor" onSubmit={submit}
      onChange={event => { if (event.target.name === 'specialty' || event.target.tagName === 'TEXTAREA') setSuggestFor(null); }}
      submitDisabled={!form.name.trim() || ((morning || specialist) && !form.instructions.trim())}
      onCancel={cancel} cancelLabel={saved === form ? 'Done' : 'Cancel'} submitLabel={morning ? 'Create paused briefing' : duplicate ? 'Create quiet bot' : creating ? 'Create bot' : 'Save changes'}
      actions={!creating && <>
        <Button variant="text" className="duplicate" icon="copy" iconSize={16} onClick={onDuplicate}>Use as a template</Button>
        <Button variant="text" icon="trash" className="delete-profile" onClick={onRemove}>Delete bot</Button>
      </>}>
      {restored && <div className="page-note spread">
        <span role="status">Draft restored</span>
        <Button small variant="text" onClick={() => { setForm(initial); setRestored(null); }}>Start over</Button>
      </div>}
      {duplicate && <div className="template-note">
        <p><strong>On demand · Ask</strong> · Automatic follow-ups and actions start off. You can turn them on separately in this bot’s Activity.</p>
        <p>Review the instructions for private details. The new bot gets its own folder and browser profile. Messages, files, notebook, skills, memory, trackers, schedules and personal permissions stay with the original.</p>
      </div>}
      <div className="bot-form">
        <div className="bot-fields">
          {creating ? <>
            {!entry && !specialist && <StarterChoice form={form} setForm={setForm} profiles={profiles} onOpen={onOpen} />}
            {nameField}
            {!morning && !duplicate && !specialist && templates}
            {instructionsField}
            {specialist && <p className="page-note">Check the steps and remove anything private. This bot starts with its own memory and skills and no schedule. Rules for all bots still apply.</p>}
            {morning ? <MorningPreview form={form} input={input} /> : <>
              {!duplicate && template === 'Briefing' && <p className="page-note">This template adds instructions only. You can add a schedule later in Tasks.</p>}
              {!duplicate && <WorkPreference input={input} mode={form.workMode} />}
              {specialtyField}
            </>}
            <FaceChoice look={form.look} onChange={() => setExpanded(true)} />
          </> : <>
            <section className="bot-appearance">
              <h3>Appearance</h3>
              <AvatarPicker name={form.name} look={form.look} onChange={look => change({ look })} onExpand={() => setExpanded(true)} />
            </section>
            <div className="bot-identity-fields">{nameField}{specialtyField}</div>
            {templates}
            {instructionsField}
            {onBrief && ['Inbox', 'Briefing'].includes(template) && <div>
              <p className="page-note">These instructions guide chat. Create a read-only task to verify which sources were checked.</p>
              <Button className="profile-brief" small icon="clock" onClick={() => onBrief(template === 'Briefing')}>Check my inbox</Button>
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
  const seen = () => ({ taskIds: tasks.map(task => task.id), resultIds: (bot.sharedResults ?? []).map(result => result.id) });
  const [review, setReview] = useState(seen);
  useLayoutEffect(() => {
    if (!review) setReview(seen());
  }, [review, tasks]);
  const remove = async () => {
    if (!onDelete) return;
    const clearBrowser = Boolean(clear && bot.hasPrivateBrowser);
    try { await onDelete({ tasks: review.taskIds.length, ...review, clearBrowser }); }
    catch (error) { setClear(false); setReview(null); throw error; }
  };
  const label = `Delete ${bot.qualifiedName ?? bot.name}?`;
  return <EditorDialog label={label} className="task-dialog" onCancel={onCancel}>
    <EditorForm className="delete-bot" onCancel={onCancel} submitVariant="danger" submitLabel="Delete bot" savingLabel="Deleting…"
      onSubmit={remove} submitDisabled={!onDelete} cancelLabel={onDelete ? 'Cancel' : 'Close'}>
      <div className="profile-header"><h2><BotAvatar id={bot.id} size={36} />{label}</h2></div>
      <p className="row-text">This stops work in progress and deletes {tasks.length ? `${taskCountText(bot)}, ` : ''}the notebook, skills, memory, trackers and reports.</p>
      {bot.sharedResults && <p className="row-text">{sharingLoss(bot.sharedResults)}</p>}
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

// Why this kind of task can't wait for a sign-in (src/waiting-store.js), or null.
function noSignInWait({ mission, health, brief, followUp }) {
  if (mission) return 'Not available for a bot’s own instructions. Create a task for the bot to use this.';
  if (health) return 'Not available for health checks. They run without a browser.';
  if (brief || followUp) return 'Not available for inbox checks and their follow-ups. They read your accounts without a browser.';
  return null;
}

function signInWaitText(scheduler) {
  const elsewhere = scheduler?.running && !scheduler.here && ['terminal', 'background'].includes(scheduler.role);
  return `The run pauses for up to ${WAIT_HOURS} hours. Sign in to the site in the bot’s browser, then choose Continue in Needs review. ` +
    'New runs of this task are skipped meanwhile. ' +
    (elsewhere ? 'Your tasks run outside the Gizmo app right now, without its browser, so runs won’t wait until the app runs them.'
      : 'Works only while the Gizmo app runs your tasks.');
}

// An existing bot's original mission can still run on a schedule. Only
// that schedule uses the profile's instructions and can return to manual.
// host: the Bots page's view, for the preview's scheduler and background lines.
export function TaskEditor({ owner, entry, initial, host = null, onSave, onCancel, onSpecialist }) {
  const { lookFor } = useBotProfiles();
  const mission = entry?.type === 'bot';
  const item = entry?.item;
  const health = isHealthJob(item);
  const brief = initial?.brief || isDailyBrief(item);
  const followUp = initial?.followUp || isBriefFollowUp(item);
  const { values: form, setValues, input, change } = useFields(() => entry ? { ...editorForm(entry, lookFor), lastDay: item.lastDay ?? '', notificationMode: item.notificationMode ?? 'always', waitForSignIn: item.waitForSignIn === true }
    : { ...DEFAULT_WHEN, lastDay: '', notificationMode: 'always', waitForSignIn: false,
        name: initial?.name ?? '', instructions: initial?.instructions ?? '', approvalMode: 'auto', briefSource: initial?.briefSource,
        ...(brief && { kind: initial.kind ?? 'daily', at: initial.at ?? '', requiredSources: requiredBriefSources(initial), approvalMode: 'ask' }),
        ...(followUp && { kind: 'once', at: initial.at, approvalMode: 'ask' }) });
  const suggestSource = Boolean(brief && !form.briefSource);
  const accounts = useBriefAccounts(suggestSource);
  const choosingAccount = suggestSource && accounts.microsoft === undefined;
  const briefSource = form.briefSource ?? suggestedBriefAccount(accounts.microsoft, accounts.google, owner.id);
  const requiredSources = requiredBriefSources(form);
  const mailOnly = requiredSources === MAIL_ONLY;
  const [saved] = useState(form);
  const changed = Object.keys(form).some(key => form[key] !== saved[key]);
  // Setting up an inbox check can outlast the time suggested for it.
  const [suggestedAt, setSuggestedAt] = useState(brief && !entry ? initial.at : null);
  const minute = useMinute();
  const suggested = form.kind === 'once' && Boolean(form.at) && form.at === suggestedAt;
  const moveSuggestion = at => { change('at', at); setSuggestedAt(at); };
  // Move it once when it runs out, so the preview announces one new time.
  // Stored during the render: the preview never sees the expired time, which
  // would replace it with an error and close what the user has open there.
  const nextAt = suggested ? onceTime(form.at, suggestedAt) : form.at;
  if (nextAt !== form.at) moveSuggestion(nextAt);
  const schedule = scheduleFrom({ ...form, at: nextAt });
  const specialist = !mission && !brief && !followUp && taskSpecialistDraft(item, form);
  const recurring = !mission && !health && form.kind !== 'once';
  const cannotWait = noSignInWait({ mission, health, brief, followUp });
  const allowLastDay = recurring && !followUp;
  const lastDay = allowLastDay && form.lastDay || null;
  const [refresh, setRefresh] = useState(0);
  const times = useMemo(() => previewTimes(schedule, item, Date.now(), lastDay), [schedule, item, lastDay, minute, refresh]);
  const needsReview = Boolean(lastDay || item?.lastDay);
  const submit = () => {
    if (form.instructions.length > MAX_PROMPT_CHARS) throw new Error(`Shorten the instructions to ${MAX_PROMPT_CHARS} characters.`);
    if (needsReview && !times.review) throw new Error(times.error || 'Check the schedule and Last day.');
    if (needsReview) setRefresh(count => count + 1);
    // An existing task keeps a time that has passed until someone changes it.
    const at = form.kind === 'once' && (!entry || form.at !== saved.at || saved.kind !== 'once') ? onceTime(form.at, suggestedAt) : form.at;
    if (at !== form.at) moveSuggestion(at);
    return onSave({ name: form.name.trim(), prompt: form.instructions.trim(), schedule: scheduleFrom({ ...form, at }),
      approvalMode: health ? undefined : form.approvalMode,
      ...(needsReview && { lastDay, timingReview: times.review }),
      ...(recurring && { notificationMode: form.notificationMode }),
      ...(!cannotWait && { waitForSignIn: form.waitForSignIn }),
      ...(followUp && { scope: FOLLOW_UP_SCOPE, approvalMode: 'ask' }),
      ...(brief && !mission && briefFields(briefSource, requiredSources)) });
  };
  const fixedTime = form.time && ['daily', 'weekdays', 'weekly'].includes(form.kind);
  const scheduleLabel = brief ? `Schedule ${mailOnly ? 'inbox check' : 'brief'}${fixedTime ? ' · ' + describeSchedule(schedule) : ''}` : 'Schedule task';
  const timing = <WhenFields form={form} input={input} allowManual={mission} allowLastDay={allowLastDay} schedule={schedule} item={item}
    preview={{ times, owner, approvalMode: form.approvalMode, direct: health, host, instructions: form.instructions, brief, mailOnly, followUp }} />;
  return <EditorForm className="bot-editor" onSubmit={submit} onCancel={onCancel} submitDisabled={choosingAccount || (needsReview && !times.review)}
    submitLabel={entry ? 'Save changes' : scheduleLabel}>
    <div className="bot-section-head profile-header">
      <h2><BotAvatar id={owner.id} size={34} />{owner.name}</h2>
      <span className="row-sub">{mission ? 'Run bot instructions' : entry ? 'Edit task' : brief ? 'Check my inbox' : 'New task'}</span>
    </div>
    <div className="bot-fields">
      {brief && <>
        <Toggle id="brief-calendar" label="Include calendar" checked={!mailOnly} disabled={mission || Boolean(item?.starter)}
          onChange={include => setValues(previous => includeCalendar(previous, include))}
          description={mailOnly ? 'Mail only · Replies, deadlines and overdue promises.' : 'Daily brief · Mail, meetings and preparation.'} />
        <BriefSources owner={owner} item={item} host={host} source={briefSource} requiredSources={requiredSources}
          onChange={mission ? null : value => change('briefSource', value)} />
        {item?.starter && item.enabled && briefSource !== item.briefSource &&
          <p className="page-note">Changing accounts pauses this brief. Check saved access in Tasks to turn it on again.</p>}
        {timing}
        {suggested && suggestedAt !== initial.at && <p className="page-note">The suggested time passed, so it moved to the time above.</p>}
      </>}
      {mission ? <p className="row-text">{item.mission}</p> : <>
        {initial?.workflow && <p className="page-note">Check the instructions, then choose when to run. No files or permissions carry over.</p>}
        {followUp && <p className="page-note">Read-only follow-up · Review the item, instructions and local time before saving. The source stays unchanged.</p>}
        {initial && !initial.brief && !initial.workflow && !followUp && <p className="page-note">Only your original request is copied. Chat history, attachments, invited bots and approvals stay behind.</p>}
        {initial?.needsContext && <label className="page-warning">
          <input type="checkbox" required /> {initial.attached ? 'The original files won’t be attached. ' : 'This may refer to earlier context. '}
          I’ve included everything this task needs in the instructions.
        </label>}
        <Field label="Task name">
          <input {...input('name')} maxLength={MAX_NAME_CHARS} required pattern=".*\S.*" autoFocus={!brief}
            autoComplete="off" placeholder="Morning briefing" />
        </Field>
        {!health && <Field label="Instructions" hint={brief ? 'Edits keep the selected sources and read-only checks.' : undefined}>
          <textarea rows={4} {...input('instructions')}
            maxLength={MAX_PROMPT_CHARS} required placeholder="What should the bot do each time? What should it report?" />
        </Field>}
      </>}
      {item && <LastSkippedStep owner={owner} task={item} changed={changed} />}
      {!brief && timing}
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
      <Toggle id="task-wait-sign-in" label="Wait when a site needs me to sign in" checked={!cannotWait && form.waitForSignIn} disabled={Boolean(cannotWait)}
        onChange={wait => change('waitForSignIn', wait)} description={cannotWait || signInWaitText(host?.scheduler)} />
      {item?.historyRevision && (form.instructions.trim() !== item.prompt || briefSource !== (item.briefSource ?? briefSource) ||
        (brief && requiredSources !== requiredBriefSources(item)) || !recurring) &&
        <p className="page-note">Choosing Save changes resets the comparison history. Run reports stay available.</p>}
      {specialist && <>
        <Button id="task-specialist" aria-describedby="task-specialist-note" onClick={() => onSpecialist(specialist)}>Create a specialist from these instructions</Button>
        <p className="page-note" id="task-specialist-note">This copies only the name and instructions into an unscheduled draft. The original task, its alerts and history stay unchanged.</p>
      </>}
    </div>
  </EditorForm>;
}
