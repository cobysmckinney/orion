import React from 'react';
import { EVENT_INTERVALS, EVENT_SOURCES, eventLabel, eventTiming, fileRuleNote, linearIssueKey, mailSource, timedSource } from '../../event-task.js';
import { MAX_NAME_CHARS, MAX_PROMPT_CHARS } from '../../schedule-spec.js';
import { MAIN_BOT } from './bot-appearance.js';
import { EditorDialog, EditorForm, useFields, useSubmission } from './EditorForm.jsx';
import { Button, Field, FormError, Select, SettingsLink, Toggle, useLoader } from './ui.jsx';
import { formatDate } from './date-format.js';
import { resumeHint } from './schedule-view.js';
import { MailWatchPreview } from './MailWatch.jsx';

// Notifications can appear on the lock screen. Keep mailbox filters out
// of the suggested title, even if the sender or subject is very specific.
function defaultName({ source, condition, suffix }, label) {
  let name = eventLabel({ source, condition });
  if (source === 'file') name = suffix.trim() ? `New ${suffix.trim()} files` : 'New files';
  if (source === 'task' && label) name = label + (condition === 'review' ? ' needs review' : ' completed');
  return name.slice(0, MAX_NAME_CHARS);
}

function ResponseFields({ values, change, input, target }) {
  const run = values.action === 'run';
  const files = values.source === 'file';
  const note = React.useId();
  return <>
    <div className="segmented event-response" role="group" aria-label="How to respond">
      <button type="button" aria-pressed={!run} aria-describedby={files && !run ? note : undefined}
        onClick={() => change('action', 'notify')}>Ping me{files && ' · Name only'}</button>
      <button type="button" aria-pressed={run} aria-describedby={files && run ? note : undefined}
        onClick={() => change('action', 'run')}>Run a task</button>
    </div>
    {files && <p className="page-note" id={note}>{fileRuleNote(values.action)}</p>}
    {run ? <>
      <Field label="Task instructions" hint={target && 'Working folder · ' + target.workspace}>
        <textarea required rows={3} maxLength={MAX_PROMPT_CHARS} placeholder="What should the bot do with each new match?" {...input('prompt')} />
      </Field>
      <Toggle label="Allow changes without asking" checked={values.allowChanges} onChange={value => change('allowChanges', value)}
        description={values.allowChanges ? 'Risky steps and administrator actions are still skipped.' : 'Steps that need approval are skipped and sent to Needs review.'} />
      <p className="page-note">Matches start one task at most every five minutes. You’ll get a report when it finishes.
        {target && (target.ownBrowser ? ' Website steps use this bot’s own browser.' : ' Website steps use Gizmo’s shared browser.')}</p>
    </> : !mailSource(values.source) && <p className="page-note">You’ll get a notification and a report in Activity. No model runs.</p>}
  </>;
}

function LinearFields({ values, change, account, selected, api }) {
  const issue = linearIssueKey(values.issue);
  const lookup = useSubmission(async () => {
    change('selection', null);
    const result = await api.events.linearStatuses(account.choice, issue);
    change('selection', { ...result, account: account.choice, status: '' });
  });
  return <>
    <p className="page-note">Linear account · {account.label}</p>
    <div className="event-folder linear-issue">
      <Field label="Linear issue">
        <input required value={values.issue} maxLength={64} placeholder="ENG-42" disabled={lookup.saving}
          onChange={event => {
            change('issue', event.target.value);
            change('selection', null);
            lookup.setError('');
          }} />
      </Field>
      <Button small disabled={!issue || lookup.saving} onClick={lookup.run}>{lookup.saving ? 'Checking…' : 'Look up statuses'}</Button>
    </div>
    <FormError>{lookup.error}</FormError>
    {selected && <Field label="Target status">
      <Select required value={selected.status} onChange={event => change('selection', { ...selected, status: event.target.value })}>
        <option value="">Choose a status…</option>
        {selected.statuses.map(status => <option key={status} value={status}>{status}</option>)}
      </Select>
    </Field>}
    <p className="page-note">The first check records the current status. Only a later move into the target status counts. Changes between checks can be missed.</p>
  </>;
}

function EventSource({ values, change, input, tasks, choice, picker, chooseSource, selected, api }) {
  const { source, taskId } = values;
  const mail = mailSource(source);
  return <>
    <div className="when-fields">
      <Field label={mail ? 'Mailbox' : 'When'}><Select value={source} onChange={event => chooseSource(event.target.value)}>
        {Object.entries(EVENT_SOURCES).filter(([key]) => mailSource(key) === mail)
          .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Select></Field>
      {timedSource(source) && <Field label="Check every">
        <Select value={values.minutes} onChange={e => change('minutes', Number(e.target.value))}>
          {EVENT_INTERVALS.map(value => <option key={value} value={value}>{value === 60 ? '1 hour' : value + ' minutes'}</option>)}
        </Select>
      </Field>}
      {source === 'task' && <Field label="Result"><Select {...input('condition')}>
        <option value="review">Needs review</option><option value="success">Succeeded</option>
      </Select></Field>}
    </div>
    {source === 'task' && (tasks.length ? <Field label="Task">
      <Select required {...input('taskId')}>
        <option value="">Choose a task…</option>
        {tasks.map(task => <option key={task.id} value={task.id}>{task.name}{!task.enabled && ' · Paused'}</option>)}
      </Select>
    </Field> : <p className="page-note">Create a scheduled task for this bot first. A trigger can’t start from another trigger.</p>)}
    {source === 'file' && <>
      <div className="event-folder">
        <span className="vstack">Folder<span className="subtext">{choice.data?.label || 'Choose a folder to watch'}</span></span>
        <Button small icon="folder" disabled={picker.saving} onClick={picker.run}>Choose folder…</Button>
      </div>
      <FormError>{picker.error}</FormError>
      <Field label="Filename ends with (optional)" hint="Only new files directly in this folder. Dotfiles and common temporary files are skipped.">
        <input {...input('suffix')} maxLength={120} placeholder="e.g. .pdf" />
      </Field>
    </>}
    {choice.error && <div className="event-source-error">
      <span role="alert">{choice.error}</span>
      {timedSource(source) && <SettingsLink tab="connections" />}
      <Button variant="text" small onClick={choice.reload}>Try again</Button>
    </div>}
    {source === 'linear' && choice.data && <LinearFields values={values} change={change} selected={selected} account={choice.data} api={api} />}
    {mail && choice.data && <>
      <p className="page-note">Inbox · {choice.data.label} · Gizmo checks headers only, starting when you save. Changing mailbox clears this draft.</p>
      <div className="when-fields event-filters">
        <Field label="From address (optional)"><input type="email" {...input('sender')} maxLength={254} placeholder="name@example.com" /></Field>
        <Field label="Subject contains (optional)"><input {...input('subject')} maxLength={120} placeholder="e.g. Invoice" /></Field>
      </div>
      {!values.sender.trim() && !values.subject.trim() && <p className="page-note">With both filters blank, every new inbox message matches.</p>}
    </>}
    {!choice.error && !choice.data && (timedSource(source) || (source === 'task' && taskId)) && <p role="status">Checking source…</p>}
  </>;
}

function newEvent(source) {
  return { source, action: 'notify', condition: 'review', minutes: 5, taskId: '',
    name: '', prompt: '', sender: '', subject: '', suffix: '', issue: '', selection: null, allowChanges: false };
}

export function EventTrigger({ api, owner, onSave, onCancel, scheduler, mailOnly = false }) {
  const form = useFields(() => newEvent(mailOnly ? 'outlook' : 'file'));
  const { values } = form;
  const { source, action, allowChanges, condition, minutes, sender, subject, suffix, prompt } = values;
  const title = mailOnly ? 'New messages matching a filter' : 'New event trigger';
  function chooseSource(next) {
    if (next === source || mailSource(next) !== mailOnly) return;
    // Filters, instructions and unattended approvals belong to one mailbox.
    if (mailOnly) form.setValues(newEvent(next));
    else form.change('source', next);
  }
  const botId = owner.id === MAIN_BOT ? null : owner.id;
  const tasks = owner.tasks.filter(task => !task.event && !task.watch?.closed && !task.completedOneOff && !task.ended);
  const taskId = source === 'task' && tasks.some(task => task.id === values.taskId) ? values.taskId : null;
  // A slow mailbox response must not become the next source's choice.
  const key = [owner.id, source, taskId].join('/');
  const choice = useLoader(() => source === 'task' && !taskId ? null : api.events.source(botId, source, taskId), 0, key);
  const picker = useSubmission(async () => {
    const selected = await api.events.source(botId, 'file', null, true);
    if (selected) choice.setData(selected);
  });
  const suggested = defaultName(values, choice.data?.label);
  const selected = source === 'linear' && values.selection?.account === choice.data?.choice &&
    values.selection?.issue === linearIssueKey(values.issue) ? values.selection : null;
  const needsStatus = source === 'linear' && !selected?.status;
  async function save() {
    if (!choice.data || choice.error || picker.saving || needsStatus) throw new Error('Choose the event source first.');
    const fields = { name: values.name.trim() || suggested, source, action,
      ...(source === 'file' && { filter: suffix }),
      ...(source === 'task' && { condition }),
      ...(timedSource(source) && { minutes }),
      ...(mailSource(source) && { sender, filter: subject }),
      ...(selected && { issue: selected.issue, status: selected.status }),
      ...(action === 'run' && { prompt, allowChanges }) };
    onSave(await api.events.create(selected?.choice ?? choice.data.choice, fields));
  }
  return <EditorDialog className="task-dialog" label={title} onCancel={onCancel}>
    <EditorForm className="bot-editor" onSubmit={save} onCancel={onCancel}
      submitLabel={scheduler?.enabled === false ? 'Save trigger' : 'Start watching'} savingLabel="Checking source…"
      submitDisabled={!choice.data || Boolean(choice.error) || needsStatus || picker.saving || (action === 'run' && !prompt.trim())}>
      <h2>{title}</h2>
      <div className="bot-fields watch-fields event-fields">
        <p className="page-note">{owner.name} will watch for new matches while Gizmo or its background scheduler is running.</p>
        <EventSource {...form} tasks={tasks} choice={choice} picker={picker} chooseSource={chooseSource} selected={selected} api={api} />
        {(!mailOnly || choice.data) && <>
          <Field label="Trigger name" hint="Shown in notifications."><input {...form.input('name')} maxLength={MAX_NAME_CHARS} placeholder={suggested} /></Field>
          <ResponseFields {...form} target={choice.data} />
          {mailOnly && <MailWatchPreview account={choice.data.label} minutes={minutes} run={action === 'run'} />}
        </>}
        {scheduler?.enabled === false && <p className="page-warning">Scheduled tasks are off. <SettingsLink tab="behavior" anchor="scheduling" /></p>}
      </div>
    </EditorForm>
  </EditorDialog>;
}

const when = value => Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15
  ? formatDate(value, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never';

export function EventDetails({ job }) {
  const { event } = job;
  return <>
    <dl className="row-facts">
      <dt>{event.source === 'task' ? 'Task' : event.source === 'file' ? 'Folder' : event.source === 'linear' ? 'Linear account' : 'Inbox'}</dt><dd>{event.label}</dd>
      {event.source === 'linear' && <>
        <dt>Linear issue</dt><dd>{event.issue}</dd>
        <dt>Target status</dt><dd>{event.status}</dd>
      </>}
      {event.sender && <><dt>From</dt><dd>{event.sender}</dd></>}
      {event.filter && <><dt>{event.source === 'file' ? 'Name ends with' : 'Subject contains'}</dt><dd>{event.filter}</dd></>}
      <dt>Checks</dt><dd>{eventTiming(event)}</dd>
      <dt>Last checked</dt><dd>{when(event.checked)}</dd>
      <dt>Last match</dt><dd>{when(event.lastMatch)}</dd>
      {event.waiting > 0 && <><dt>Waiting at last check</dt><dd>{event.waiting} {event.waiting === 1 ? 'file' : 'files'}</dd></>}
      {event.action === 'run' && <>
        <dt>Allow changes</dt><dd>{job.approvalMode === 'auto' ? 'Yes, within unattended limits' : 'Only preapproved steps'}</dd>
        <dt>Workspace</dt><dd>{job.workspace}</dd>
      </>}
    </dl>
    {event.action === 'run' && <p className="row-text">{job.prompt}</p>}
    {event.source === 'file' && <p className="page-note">{fileRuleNote(event.action)}</p>}
    {event.retrying && <p className="page-warning">{event.source === 'file'
      ? 'The watched folder or working folder is unavailable. Gizmo will check again without dropping waiting files.'
      : (event.source === 'linear' ? 'Linear could not be reached.' : 'The inbox was unavailable.') + ' Gizmo will try again at the next check.'}</p>}
    {event.gap && <p className="page-warning">{event.gap}</p>}
    <p className="page-note">Pause stops new checks. {resumeHint(job)}</p>
  </>;
}
