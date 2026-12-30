// The task editor's preview of a schedule before it is saved: the next
// times on this computer's clock and what each run will be like. It runs
// nothing and calls no model (schedule-preview-view.js); Run now stays in
// the task's row.
import React, { useEffect, useMemo, useState } from 'react';
import { SettingsLink, Select } from './ui.jsx';
import { briefingAccount, googleBriefingAccount } from './bot-editor.js';
import { previewFacts, previewStateText } from './schedule-preview-view.js';

const api = window.orion;

// The signed-in Microsoft 365 account, read once from the Accounts view
// (a read: it neither signs in nor renews). undefined while loading, null
// if the account status is unavailable.
function useMicrosoftAccount(skip) {
  const [microsoft, setMicrosoft] = useState(api?.connections?.status ? undefined : null);
  useEffect(() => {
    if (skip || !api?.connections?.status) return undefined;
    let current = true;
    api.connections.status().then(view => { if (current) setMicrosoft(view?.microsoft ?? null); }, () => { if (current) setMicrosoft(null); });
    return () => { current = false; };
  }, [skip]);
  return microsoft;
}

export function BriefSources({ source = 'microsoft', onChange, compact = false }) {
  const google = source === 'google';
  const microsoft = useMicrosoftAccount(source !== 'microsoft');
  const [connection, setConnection] = useState();
  useEffect(() => {
    if (!google) return;
    let current = true;
    setConnection(undefined);
    Promise.resolve(api.connections?.apps?.status()).then(view => {
      if (current) setConnection(view?.apps?.find(app => app.id === 'google')?.connection ?? null);
    }, () => { if (current) setConnection(null); });
    return () => { current = false; };
  }, [google]);
  const { name, warning } = google ? googleBriefingAccount(connection) : source === 'microsoft'
    ? briefingAccount(microsoft) : { name: 'Unsupported source', warning: 'Check your saved account' };
  return <dl className="schedule-preview-facts brief-sources">
    <div><dt>Required sources</dt><dd>
      <Select aria-label="Briefing account" value={source} disabled={!onChange} onChange={event => onChange(event.target.value)}>
        {source !== 'microsoft' && !google && <option value={source} disabled>Unsupported source</option>}
        <option value="microsoft">Microsoft 365 · Outlook and Calendar</option>
        <option value="google">Google Workspace · Gmail and Calendar</option>
      </Select>
    </dd></div>
    <div className={warning ? 'is-warning' : undefined}>
      <dt>Account</dt>
      <dd aria-live="polite">{name}{warning && <> · {warning} in {compact ? <SettingsLink tab="connections" /> : 'Settings → Accounts'}. Missing sources make the brief partial.</>}</dd>
    </div>
  </dl>;
}

// spec: the schedule the form says now; item: the task being edited, or
// null; owner: its bot; host: the Bots page's view ({ scheduler, background }).
export function SchedulePreview({ spec, times, item = null, owner = null, approvalMode = 'auto', direct = false, host = null, showAccount = false, brief = false, followUp = false, compact = false }) {
  const microsoft = useMicrosoftAccount(direct || brief || followUp);
  const facts = useMemo(() => previewFacts({ owner, item, approvalMode, scheduler: host?.scheduler, background: host?.background, microsoft, direct, lastDay: times.lastDay }),
    [owner, item, approvalMode, host, microsoft, direct, times.lastDay]);
  if (times.error) return <p className="page-warning" role="status">{times.error}</p>;
  const state = previewStateText({ item, scheduler: host?.scheduler, spec, times });
  const cutoff = times.review && <p className="subtext" role="status">
    {times.lastDay ? <>No automatic starts after <strong>{times.lastDay}</strong>, even for missed runs.</>
      : times.once ? 'Last day removed. Runs once.' : 'Last day removed. Automatic runs will have no end date.'}
    <br />Local time · {times.zone}
  </p>;
  if (!times.runs.length) return times.ended ? <section className="schedule-preview"><h3>{state}</h3>{cutoff}</section> : null;
  const [first] = times.runs;
  if (brief || followUp) return <section className="schedule-preview brief-preview" aria-label={followUp ? 'Follow-up details' : 'Daily brief details'}>
    <h3 aria-live="polite">Next local run · <time dateTime={first.iso}>{first.text}</time></h3>
    {first.note && <span className="schedule-preview-clock">{first.note}</span>}
    {cutoff}
    {state && <p className="schedule-preview-state">{state}</p>}
    <p className="subtext">Read only. Gizmo saves a report and leaves mail, events and files unchanged.</p>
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
    <details open={facts.some(fact => fact.tone === 'warning')}>
      <summary>Account, approvals and timing{showAccount && microsoft?.signedIn && microsoft.account?.username ? ` · ${microsoft.account.username}` : ''}</summary>
      <dl className="schedule-preview-facts">
        {facts.map(fact => <div key={fact.id} className={fact.tone === 'warning' ? 'is-warning' : undefined} data-fact={fact.id}>
          <dt>{fact.label}</dt><dd>{fact.text}</dd>
        </div>)}
      </dl>
    </details>
  </section>;
}
