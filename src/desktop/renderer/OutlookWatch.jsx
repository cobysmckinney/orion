import React, { useState } from 'react';
import { localWatchTime, WATCH_MINUTES, watchDeadline, watchTiming } from '../../outlook-watch.js';
import { resumeHint } from './schedule-view.js';
import { MAIN_BOT } from './bot-appearance.js';
import { EditorDialog, EditorForm } from './EditorForm.jsx';
import { Field, Button, SearchField, SettingsLink, useLoader, useMinute, Select } from './ui.jsx';
import { Markdown } from './Markdown.jsx';
import { briefMailbox } from './briefing.js';
import { formatDate } from './date-format.js';

const when = ms => Number.isFinite(ms) && Math.abs(ms) <= 8.64e15
  ? formatDate(ms, { dateStyle: 'medium', timeStyle: 'short' }) : 'Unavailable';
const intervalName = minutes => minutes < 60 ? minutes + ' minutes' : minutes === 60 ? '1 hour' : minutes / 60 + ' hours';

function tomorrow() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return localWatchTime(date);
}

function WatchProblem({ message }) {
  const [before, after] = message.split('Settings → Accounts');
  return <p role="alert">{before}{after === undefined && ' '}<SettingsLink tab="connections" />{after}</p>;
}

function MailboxStatus({ threads, label }) {
  if (threads.data?.needsSignIn) return <p role="alert">
    Sign in to Microsoft 365 and save the connection on this computer to check for replies. <SettingsLink tab="connections" />
  </p>;
  if (!threads.error) return <p role="status">Checking {label}…</p>;
  return <>
    <WatchProblem message={threads.error} />
    <Button className="watch-retry" small onClick={() => { threads.setData(null); threads.reload(); }}>Try again</Button>
  </>;
}

export function ReplyWatch({ owner, onSave, onCancel, context, scheduler }) {
  const origin = briefMailbox(context);
  const [provider, setProvider] = useState(origin.provider);
  const label = provider === 'gmail' ? 'Gmail' : 'Outlook';
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [choice, setChoice] = useState(null);
  const [mode, setMode] = useState('reply');
  const [minutes, setMinutes] = useState(30);
  const [until, setUntil] = useState(tomorrow);
  const now = useMinute();
  const api = window.orion;
  const hint = !query && provider === origin.provider ? origin.hint : '';
  const botId = owner.id === MAIN_BOT ? null : owner.id;
  const threads = useLoader(() => provider === 'gmail' ? api.gmail.threads(query, hint, botId) : api.outlook.threads(query, hint),
    null, JSON.stringify([provider, query, hint, botId]));
  const mailboxStatus = threads.data?.needsSignIn || (!threads.data && !query) || (provider === 'gmail' && threads.error);
  const chosen = choice ?? threads.data?.suggested ?? '';
  const selected = !threads.error && threads.data?.rows.find(row => row.choice === chosen);
  const deadline = watchDeadline(until);
  let timing, problem;
  try { timing = watchTiming(minutes, deadline, now); } catch (error) { problem = error.message; }
  function find() {
    setChoice('');
    if (search.trim() === query) threads.reload();
    else setQuery(search.trim());
  }
  function switchMailbox(next) {
    if (provider === next) return;
    setSearch('');
    setQuery('');
    setChoice(null);
    setProvider(next);
  }
  async function save() {
    if (!selected || search.trim() !== query) throw new Error('Choose a conversation to watch.');
    if (problem) throw new Error(problem);
    const args = [chosen, botId, mode, minutes, deadline];
    const view = await (provider === 'gmail' ? api.gmail.watch(...args) : api.outlook.watch(...args));
    onSave(view);
  }
  return <EditorDialog className="task-dialog" label="Watch for a reply" initialFocus=".watch-mailbox [aria-pressed=true]" onCancel={onCancel}>
    <EditorForm className="bot-editor" onSubmit={save} onCancel={onCancel} submitLabel={scheduler?.enabled === false ? 'Save watch' : 'Start watching'}
      savingLabel="Checking thread…" submitDisabled={!selected || search.trim() !== query || !!problem}>
      <h2>Watch for a reply</h2>
      {context && <div className="row-text watch-context"><Markdown text={context} /></div>}
      <div className="segmented watch-mailbox" role="group" aria-label="Mailbox">
        <button type="button" aria-pressed={provider === 'outlook'} onClick={() => switchMailbox('outlook')}>Outlook</button>
        <button type="button" aria-pressed={provider === 'gmail'} onClick={() => switchMailbox('gmail')}>Gmail</button>
      </div>
      {mailboxStatus ? <MailboxStatus threads={threads} label={label} /> : <div className="bot-fields watch-fields">
        <p className="subtext">{owner.name} · {threads.data?.account || label}</p>
        <div className="watch-search">
          <SearchField label={`Find a subject in ${label}`} placeholder="Find a subject"
            value={search} maxLength={120} onChange={setSearch}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); find(); } }} />
          <Button onClick={find}>Search</Button>
        </div>
        {threads.data?.warning && <p className="page-warning" role="status">{threads.data.warning}</p>}
        {threads.error ? <WatchProblem message={threads.error} /> : !threads.data ? <p role="status">Checking {label}…</p> :
          !threads.data.rows.length ? !threads.data.warning && <p role="status">No conversations found. Try another subject.</p> :
          <Field label="Conversation" hint={selected && `${selected.title.length > 40 ? selected.title + ' · ' : ''}${selected.from} · ${when(Date.parse(selected.received))}`}>
            <Select required value={chosen} onChange={event => setChoice(event.target.value)}>
              <option value="">Choose a thread…</option>
              {threads.data.rows.map(row => <option key={row.choice} value={row.choice}>
                {row.choice === chosen ? row.title : `${row.title} · ${row.from} · ${when(Date.parse(row.received))}`}
              </option>)}
            </Select>
          </Field>}
        {selected && <>
          {chosen === threads.data.suggested && <p className="page-note" role="status">This conversation matches the link in your brief. Check the account and subject before saving.</p>}
          <div className="when-fields">
            <Field label="Notify me"><Select value={mode} onChange={event => setMode(event.target.value)}>
              <option value="reply">Reply received</option><option value="deadline">Still waiting at deadline</option>
              <option value="both">Reply or deadline</option>
            </Select></Field>
            <Field label="Check every"><Select value={minutes} onChange={event => setMinutes(Number(event.target.value))}>
              {WATCH_MINUTES.map(value => <option key={value} value={value}>{intervalName(value)}</option>)}
            </Select></Field>
          </div>
          <Field label="Deadline (local time)"><input type="datetime-local" required value={until} onChange={event => setUntil(event.target.value)} /></Field>
          <div className="schedule-preview" aria-live="polite">
            {timing ? <strong>Next check {when(timing.next)} · Up to {timing.checks} {timing.checks === 1 ? 'check' : 'checks'}</strong> : problem}
            {scheduler?.enabled === false && <p className="page-warning">Scheduled tasks are off. <SettingsLink tab="behavior" anchor="scheduling" /></p>}
          </div>
        </>}
        <p className="page-note">Gizmo checks headers until a reply or the deadline, without a model or mail changes. Checks need this computer awake. A failed check pauses the watch for review.</p>
      </div>}
    </EditorForm>
  </EditorDialog>;
}

export function WatchDetails({ watch, checks }) {
  return <div className="row-text">
    <p>{watch.account} · {watch.mode === 'both' ? 'Reply or deadline' : watch.mode === 'reply' ? 'Reply received' : 'Still waiting at deadline'}</p>
    <p>Last checked {when(watch.checked)} · Deadline {when(watch.deadline)}</p>
    {!watch.closed && <p className="subtext">{resumeHint({ watch })}</p>}
    {checks > 0 && <p className="subtext">{checks} scheduled {checks === 1 ? 'check' : 'checks'}</p>}
    {watch.gap && <p className="page-warning">{watch.gap}</p>}
    {watch.link && <Button small onClick={() => window.orion.openExternal(watch.link)}>Open {watch.provider ?? 'Outlook'} thread</Button>}
  </div>;
}
