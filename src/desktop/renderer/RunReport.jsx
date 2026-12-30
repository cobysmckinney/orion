import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Button, FormError, useLoader } from './ui.jsx';
import { LoadError } from './LoadError.jsx';
import { Briefing } from './Briefing.jsx';
import { Markdown } from './Markdown.jsx';
import { executionLine } from '../../run-outcome.js';
import { refusedStepsLine } from '../../approval-wording.js';
import { isSuccess } from '../../outcomes.js';
import { runStem } from '../../run-report-text.js';
import { taskForBot } from './task-thread.js';

export const ReportDirectory = createContext({ profiles: [] });

// History can show another bot's report. Use the owner and job of the
// displayed record, never the active chat, list order or a search snippet.
function ResultBody({ id, run, page, setPage, children }) {
  const { profiles, onSchedule } = useContext(ReportDirectory);
  const [owner, taskId] = id.split('/');
  const bot = profiles.find(profile => profile.id === owner);
  const task = bot && taskForBot(bot, taskId);
  const newest = task?.runStarts?.[0];
  const unread = task?.newResults && newest && id === reportId(owner, taskId, newest);
  const acknowledged = useRef(null);
  const [error, setError] = useState('');
  // A missing or still-loading report must stay unread. A retry counts
  // once the body actually renders, independently of Mark reviewed.
  useEffect(() => {
    if (!unread || acknowledged.current === id) return;
    acknowledged.current = id;
    onSchedule(bot, taskId, 'seen', { owner, started: newest }).catch(problem => setError(problem.message));
  }, [id, unread, bot, taskId, owner, newest, onSchedule]);
  const refused = refusedStepsLine(run.approval);
  const activity = executionLine(run);
  // A page boundary can be inside Markdown or a proposed reply.
  const text = run.report || 'No written report.';
  const body = run.truncated ? <>
    <div className="row-actions">
      <Button small disabled={!page} onClick={() => setPage(page - 1)}>Previous page</Button>
      <span aria-live="polite">Report page {page + 1} of {run.pageCount}</span>
      <Button small disabled={page + 1 >= run.pageCount} onClick={() => setPage(page + 1)}>Next page</Button>
    </div>
    <p className="report-page">{run.report}</p>
  </> : children ? <Markdown text={text} /> : <Briefing entry={run} owner={owner} text={text} />;
  return <>
    <FormError>{error}</FormError>
    {run.outcome && !isSuccess(run.outcome) && <strong className="result-outcome">{run.outcome}</strong>}
    {activity && <p className="caption">{activity}</p>}
    {refused && <p className="caption">{refused}</p>}
    {run.errors?.length > 0 && <div className="bot-run-errors"><h4>Errors</h4>
      <ul>{run.errors.map((message, index) => <li key={index}>{message}</li>)}</ul>
    </div>}
    {children ? children(run, body) : body}
  </>;
}

export const reportId = (owner, taskId, started) => [owner, taskId, runStem(started)].join('/');

// A complete roster entry is already the saved report. Search hits,
// older records and shortened entries need an owner-checked page first.
export function RunReport({ id, entry, children, initialPage = 0 }) {
  if (typeof entry?.report === 'string' && !entry.truncated) {
    return <ResultBody key={id} id={id} run={entry}>{children}</ResultBody>;
  }
  return <SavedReport key={id} id={id} initialPage={initialPage}>{children}</SavedReport>;
}

function SavedReport({ id, initialPage, children }) {
  const [page, setPage] = useState(initialPage);
  const detail = useLoader(() => window.orion.review.detail(id, page), null, `${id}/${page}`);
  const run = detail.data;
  if (!run) return <LoadError request={detail} label="report" loading />;
  return <ResultBody id={id} run={run} page={page} setPage={setPage}>{children}</ResultBody>;
}
