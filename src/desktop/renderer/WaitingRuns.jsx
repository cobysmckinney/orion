// Scheduled runs that wait for the user to sign in to a site, or to do what
// it asks (Needs review). The user does it in the bot's own browser and
// decides here.
import React, { useLayoutEffect, useRef, useState } from 'react';
import { Button } from './ui.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { useSubmission } from './EditorForm.jsx';
import { focusIsLost } from './focus-policy.js';
import { formatDate } from './date-format.js';

const time = value => formatDate(new Date(value), { dateStyle: 'medium', timeStyle: 'short' });
const skippedText = count => count === 1 ? '1 scheduled run skipped since' : `${count} scheduled runs skipped since`;

function WaitingRun({ row, onOpenSite, onDecide, disabled }) {
  const starting = row.state === 'queued';
  // Several runs may wait: a button's name says which one it is for.
  const label = action => `${action}: ${row.task}`;
  return <li className="review-row" data-waiting-run={row.id}>
    <div className="review-meta">
      <strong>{row.bot}</strong><span className="caption">Since {time(row.since)}</span>
      <span className="review-status">{starting ? 'Continues shortly' : row.signIn ? 'Waiting for sign-in' : 'Waiting for you'}</span>
    </div>
    <h2>{row.task}</h2>
    <p>{row.signIn ? 'Sign-in needed' : 'Needs you'}: {row.proxy && 'the proxy '}<bdi>{row.site}</bdi></p>
    <p className="subtext">{starting ? 'The run goes on as soon as the scheduler is free.'
      : `${row.signIn ? `Sign in to the ${row.proxy ? 'proxy' : 'site'}` : 'Do what the site asks'} in ${row.bot}’s browser, then choose Continue. Without that, the run ends as incomplete at ${time(row.until)}.`}
      {row.clearsOnQuit && ' This browser clears its sign-ins when Gizmo quits. If you quit before the run goes on, sign in again.'}
      {row.skipped > 0 && ` ${skippedText(row.skipped)}.`}</p>
    <div className="page-actions">
      {!starting && <>
        <Button small icon="globe" aria-label={label('Open browser')} disabled={disabled} onClick={() => onOpenSite(row)}>Open browser</Button>
        <Button small variant="primary" aria-label={label('Continue')} disabled={disabled} onClick={() => onDecide(row, 'continue')}>Continue</Button>
      </>}
      <Button small aria-label={label('Cancel run')} disabled={disabled} onClick={() => onDecide(row, 'cancel')}>Cancel run</Button>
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
  // The button that was used goes with its row: what came of it gets the focus.
  const said = useRef(null);
  useLayoutEffect(() => { if ((notice || error) && focusIsLost()) said.current.focus(); }, [notice, error, saving]);
  return <>
    {error && <p ref={said} tabIndex={-1} role="alert">{error}</p>}
    {notice && <p ref={said} tabIndex={-1} className="review-notice" role="status">{notice}</p>}
    {rows.length > 0 && <ul className="review-list">{rows.map(row =>
      <WaitingRun key={row.ticket} row={row} onOpenSite={onOpenSite} onDecide={run} disabled={saving} />)}</ul>}
  </>;
}
