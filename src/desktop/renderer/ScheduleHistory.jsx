import React, { useState } from 'react';
import { BRIDGE_NAME } from '../ipc/contract.js';
import { Button, ConfirmButton, FormError, useLoader } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { formatDate } from './date-format.js';

const api = window[BRIDGE_NAME];

function Time({ at }) {
  return <time dateTime={at}>{formatDate(Date.parse(at), { dateStyle: 'medium', timeStyle: 'short' })}</time>;
}

function Details({ title, items }) {
  return items?.length > 0 && <div className="task-notes">
    <strong>{title}</strong>
    <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
  </div>;
}

function SavedChecks({ job }) {
  const { data, error, setData, reload } = useLoader(() => api.taskHistory.view(job.id), job.historyRevision, job.id);
  const reset = useSubmission(async () => setData(await api.taskHistory.reset(job.id, data.revision)), reload);
  if (error) return <><FormError>{error}</FormError><Button small onClick={reload}>Try again</Button></>;
  if (!data) return <p role="status">Reading history…</p>;
  if (!data.revision) return <p className="subtext" role="status">No checks saved. The next complete check will set a baseline.</p>;
  const { verified, successes, last } = data;
  return <div className="task-history-body">
    <header>
      <strong>{last.comparison}</strong>
      <span className="subtext">{last.outcome} · <Time at={last.at} /></span>
      {last.summary && last.summary !== last.comparison && <p>{last.summary}</p>}
    </header>
    <Details title="Changes" items={last.changes} />
    {data.digest && <details>
      <summary>Latest digest · <Time at={data.digest.at} /></summary>
      <p>{data.digest.summary}</p>
      <strong>Recent distinct results</strong>
      <ol>{data.digest.results.map((item, index) => <li key={index}>
        <Time at={item.at} /> · {item.result}
      </li>)}</ol>
    </details>}
    {verified ? <Details title={<>Last verified · <Time at={verified.at} /></>} items={verified.checks} />
      : <p className="subtext">Waiting for the first complete source check.</p>}
    <Details title="Outstanding work" items={data.outstanding} />
    <Details title="Reported observations" items={data.observations} />
    <Details title="Processed items" items={data.processed} />
    <Details title="Progress markers" items={data.markers} />
    {successes.length > 0 && <details>
      <summary>Recent successful runs ({successes.length})</summary>
      <ol>{successes.map((run, index) => <li key={index}>
        <Time at={run.at} /> · {run.comparison}
        {run.summary && <p className="subtext">{run.summary}</p>}
        <Details title="Changes" items={run.changes} />
      </li>)}</ol>
    </details>}
    <div className="task-history-reset">
      <span className="caption">Reset clears these checks and notes. Run reports and the bot’s notebook stay available.</span>
      <ConfirmButton disabled={reset.saving} confirmLabel="Confirm reset" onConfirm={reset.run}>Reset history</ConfirmButton>
    </div>
    <FormError>{reset.error}</FormError>
  </div>;
}

export function ScheduleHistory({ job }) {
  const [open, setOpen] = useState(false);
  return <details className="task-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Task history</summary>
    {open && <SavedChecks job={job} />}
  </details>;
}
