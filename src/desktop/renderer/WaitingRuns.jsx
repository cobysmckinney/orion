// Scheduled runs that wait for the user to sign in to a site (Needs review).
// The user signs in in the bot's own browser and decides here.
import React, { useState } from 'react';
import { Button } from './ui.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { useSubmission } from './EditorForm.jsx';
import { formatDate } from './date-format.js';

const time = value => formatDate(new Date(value), { dateStyle: 'medium', timeStyle: 'short' });
const skippedText = count => count === 1 ? '1 scheduled run skipped since' : `${count} scheduled runs skipped since`;

function WaitingRun({ row, onOpenSite, onDecide, disabled }) {
  const starting = row.state === 'queued';
  return <li className="review-row" data-waiting-run={row.id}>
    <div className="review-meta">
      <strong>{row.bot}</strong><span className="caption">Since {time(row.since)}</span>
      <span className="review-status">{starting ? 'Continues shortly' : 'Waiting for sign-in'}</span>
    </div>
    <h2>{row.task}</h2>
    <p>Sign-in needed: <bdi>{row.site}</bdi></p>
    <p className="subtext">{starting ? 'The run goes on as soon as the scheduler is free.'
      : `Sign in to the site in ${row.bot}’s browser, then choose Continue. Without that, the run ends as incomplete at ${time(row.until)}.`}
      {row.skipped > 0 && ` ${skippedText(row.skipped)}.`}</p>
    <div className="page-actions">
      {!starting && <>
        <Button small icon="globe" disabled={disabled} onClick={() => onOpenSite(row)}>Open browser</Button>
        <Button small variant="primary" disabled={disabled} onClick={() => onDecide(row, 'continue')}>Continue</Button>
      </>}
      <Button small disabled={disabled} onClick={() => onDecide(row, 'cancel')}>Cancel run</Button>
    </div>
  </li>;
}

// decide(id, ticket, 'continue' | 'cancel'): the bridge's review.wait.
export function WaitingRuns({ rows, decide, onOpenSite, onChanged }) {
  const [notice, setNotice] = useState('');
  const { run, saving, error } = useSubmission(async (row, action) => {
    setNotice('');
    try {
      const { ended } = await decide(row.id, row.ticket, action);
      setNotice(action === 'cancel' ? `Cancelled ${row.task}. Its report says what was done.`
        : ended ? `${row.task} can’t go on. ${ended}` : `${row.task} goes on.`);
    } finally { await onChanged(); }
  });
  return <>
    {error && <p role="alert">{error}</p>}
    {notice && <p className="review-notice" role="status">{notice}</p>}
    {rows.length > 0 && <ul className="review-list">{rows.map(row =>
      <WaitingRun key={row.ticket} row={row} onOpenSite={onOpenSite} onDecide={run} disabled={saving} />)}</ul>}
  </>;
}
