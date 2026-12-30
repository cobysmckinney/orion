// The task editor's preview of a schedule before it is saved: the next
// times on this computer's clock and what each run will be like. It runs
// nothing and calls no model (schedule-preview-view.js); Run once stays in
// the task's row.
import React, { useMemo, useState } from 'react';
import { Button, FormError, Select, useLoader } from './ui.jsx';
import { MAIL_AND_CALENDAR } from '../../daily-brief.js';
import { MAIN_BOT } from './bot-appearance.js';
import { AccountDialog } from './ConnectionsSettings.jsx';
import { previewFacts, previewStateText } from './schedule-preview-view.js';
import { SOURCE_CHOICES, briefSourceIds, readSourceStatus, sourceApp, sourceChecks, sourceName, sourceStatus, suggestedSources } from './schedule-sources.js';

const api = window.orion;

// Saved state only, as the readout below shows it.
export const readTaskSources = (ids, botId, taskId) => readSourceStatus(api, sourceChecks(ids), botId, taskId);

function SourceReadout({ ids, owner, item, host }) {
  const [account, setAccount] = useState(null);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const recheck = () => setVersion(value => value + 1);
  const botId = owner.id === MAIN_BOT ? null : owner.id;
  const taskId = item?.id ?? null;
  const checks = sourceChecks(ids);
  const key = [botId, taskId, checks.apps, checks.microsoft, checks.folder, version].join('/');
  const { data, error: problem } = useLoader(() => readSourceStatus(api, checks, botId, taskId), null, key);
  const open = () => {
    setError('');
    api.bots.openFolder(botId, taskId).catch(error => { setError(error.message); recheck(); });
  };
  return <div className="task-sources">
    <dl className="schedule-preview-facts" aria-live="polite">
      {ids.map(id => {
        const app = sourceApp(id);
        const name = sourceName(id);
        const { status, detail } = data || problem
          ? sourceStatus(id, { owner, scheduler: host?.scheduler, status: data })
          : { status: 'Checking settings…' };
        return <div key={id} data-source={id} className={status === 'Needs setup' ? 'is-warning' : undefined}>
          <dt>{app ? <button type="button" className="settings-link" aria-label={'Review ' + name + ' in Accounts'}
            onClick={() => setAccount(app)}>{name}</button> : name}</dt>
          <dd><strong>{status}</strong>{detail && <> · {detail}</>}
            {id === 'folder' && data?.local?.folder && !data.local.unavailable &&
              <> <button type="button" className="settings-link" onClick={open}>Open working folder</button></>}
          </dd>
        </div>;
      })}
    </dl>
    <div className="spread">
      <small>Based on local settings. Each read still follows your rules.</small>
      <Button small variant="text" onClick={recheck}>Recheck</Button>
    </div>
    <FormError>{error}</FormError>
    {account && <AccountDialog appId={account} onClose={() => { setAccount(null); recheck(); }} />}
  </div>;
}

function ChooseSources({ ids, onConfirm, onCancel }) {
  const [chosen, setChosen] = useState(ids);
  return <div className="source-picker">
    <p className="subtext">Choose what to check here. To use these sources on the schedule, name them in Instructions.</p>
    {chosen.map(id => <div className="spread" key={id}>
      {sourceName(id)}
      <Button small variant="text" aria-label={'Remove ' + sourceName(id)} onClick={() => setChosen(chosen.filter(value => value !== id))}>Remove</Button>
    </div>)}
    <Select value="" aria-label="Source to preview" onChange={event => setChosen([...chosen, event.target.value])}>
      <option value="" disabled>Add a source…</option>
      {SOURCE_CHOICES.filter(source => !chosen.includes(source.id)).map(({ name, id }) => <option key={id} value={id}>{name}</option>)}
    </Select>
    <div className="wrap-row">
      <Button small onClick={() => onConfirm(chosen)}>Confirm for preview</Button>
      <Button small variant="text" onClick={onCancel}>Cancel</Button>
    </div>
  </div>;
}

function TaskSources({ instructions, ...props }) {
  const suggested = useMemo(() => suggestedSources(instructions), [instructions]);
  const [confirmed, setConfirmed] = useState(null);
  const [choosing, setChoosing] = useState(false);
  const ids = confirmed?.instructions === instructions ? confirmed.ids : suggested;
  return <section className="source-review" aria-label="Task sources">
    <div className="spread">
      <h3>{ids === suggested && ids.length ? 'Suggested sources' : 'Task sources'}</h3>
      {!choosing && <Button variant="text" small onClick={() => setChoosing(true)}>Choose sources</Button>}
    </div>
    {choosing ? <ChooseSources ids={ids} onCancel={() => setChoosing(false)}
      onConfirm={ids => { setConfirmed({ instructions, ids }); setChoosing(false); }} />
      : ids.length ? <SourceReadout ids={ids} {...props} />
        : <p className="subtext">Sources unknown. Name an account, website or working folder in the instructions, or choose sources to preview.</p>}
  </section>;
}

// Read only the same sign-in metadata as Settings. Decide on a default
// after both replies arrive, so their order can never switch a draft.
export function useBriefAccounts(enabled) {
  const { data, error } = useLoader(async () => {
    if (!enabled) return null;
    const [microsoft, apps] = await Promise.allSettled([api.connections?.status(), api.connections?.apps?.status()]);
    const google = apps.value?.apps?.find(app => app.id === 'google' && !app.problem);
    return { microsoft: microsoft.value?.microsoft ?? null, google: google?.connection ?? null };
  }, null, enabled);
  return data ?? (error ? { microsoft: null, google: null } : {});
}

export function BriefSources({ source = 'microsoft', requiredSources = MAIL_AND_CALENDAR, onChange, ...props }) {
  const ids = briefSourceIds(source, requiredSources);
  const calendar = requiredSources.includes('calendar') && ' and Calendar';
  return <section className="brief-sources" aria-label="Required sources">
    <label>Required sources
      <Select aria-label="Briefing account" value={source} disabled={!onChange} onChange={event => onChange(event.target.value)}>
        {!ids && <option value={source} disabled>Unsupported source</option>}
        <option value="microsoft">Microsoft 365 · Outlook{calendar}</option>
        <option value="google">Google Workspace · Gmail{calendar}</option>
      </Select>
    </label>
    {ids ? <SourceReadout ids={ids} {...props} /> : <p className="page-warning">Check your saved account.</p>}
    <small>Missing checks make the report partial.</small>
  </section>;
}

// spec: the schedule the form says now; item: the task being edited, or
// null; owner: its bot; host: the Bots page's view ({ scheduler, background }).
export function SchedulePreview({ spec, times, item = null, owner = null, approvalMode = 'auto', direct = false, host = null, instructions = '', brief = false, mailOnly = false, followUp = false, compact = false }) {
  const facts = useMemo(() => previewFacts({ item, approvalMode, scheduler: host?.scheduler, background: host?.background, direct, lastDay: times.lastDay }),
    [item, approvalMode, host, direct, times.lastDay]);
  if (times.error) return <p className="page-warning" role="status">{times.error}</p>;
  const state = previewStateText({ item, scheduler: host?.scheduler, spec, times });
  const cutoff = times.review && <p className="subtext" role="status">
    {times.lastDay ? <>No automatic starts after <strong>{times.lastDay}</strong>, even for missed runs.</>
      : times.once ? 'Last day removed. Runs once.' : 'Last day removed. Automatic runs will have no end date.'}
    <br />Local time · {times.zone}
  </p>;
  if (!times.runs.length) return times.ended ? <section className="schedule-preview"><h3>{state}</h3>{cutoff}</section> : null;
  const [first] = times.runs;
  if (brief || followUp) return <section className="schedule-preview brief-preview" aria-label={followUp ? 'Follow-up details' : mailOnly ? 'Inbox check details' : 'Daily brief details'}>
    <h3 aria-live="polite">Next local run · <time dateTime={first.iso}>{first.text}</time></h3>
    {first.note && <span className="schedule-preview-clock">{first.note}</span>}
    {cutoff}
    {state && <p className="schedule-preview-state">{state}</p>}
    {followUp && <TaskSources instructions={instructions} owner={owner} host={host} item={item} />}
    <p className="subtext">{followUp ? 'Read only. Gizmo saves a report and leaves mail, events and files unchanged.'
      : mailOnly ? 'Read only. The report verifies mail only, including when no messages match.'
      : 'Read only. The daily brief verifies mail and calendar separately on the same account.'}</p>
    {!compact && <details>
      <summary>More times and scheduling details</summary>
      {times.runs.length > 1 && <ol className="schedule-preview-times">
        {times.runs.slice(1).map(run => <li key={run.at}>
          <time dateTime={run.iso}>{run.text}</time>
          {run.note && <span className="schedule-preview-clock">{run.note}</span>}
        </li>)}
      </ol>}
      <dl className="schedule-preview-facts">
        {facts.filter(fact => ['missed', 'clock'].includes(fact.id)).map(fact =>
          <div key={fact.id}><dt>{fact.label}</dt><dd>{fact.text}</dd></div>)}
      </dl>
    </details>}
  </section>;
  return <section className="schedule-preview" aria-labelledby="schedule-preview-title">
    <h3 id="schedule-preview-title">Next {times.runs.length === 1 ? 'time' : `${times.runs.length} times`}</h3>
    {state && <p className="schedule-preview-state">{state}</p>}
    <ol className="schedule-preview-times" aria-live="polite">
      {times.runs.map(run => <li key={run.at}>
        <time dateTime={run.iso}>{run.text}</time>
        {run.note && <span className="schedule-preview-clock">{run.note}</span>}
      </li>)}
    </ol>
    {cutoff}
    {!direct && <TaskSources instructions={instructions} owner={owner} host={host} item={item} />}
    <details open={facts.some(fact => fact.tone === 'warning')}>
      <summary>Approvals and timing</summary>
      <dl className="schedule-preview-facts">
        {facts.map(fact => <div key={fact.id} className={fact.tone === 'warning' ? 'is-warning' : undefined} data-fact={fact.id}>
          <dt>{fact.label}</dt><dd>{fact.text}</dd>
        </div>)}
      </dl>
    </details>
  </section>;
}
