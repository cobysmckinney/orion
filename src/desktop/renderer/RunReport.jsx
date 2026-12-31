import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Button, FormError, NavigationContext, useLoader } from './ui.jsx';
import { LoadError } from './LoadError.jsx';
import { Briefing } from './Briefing.jsx';
import { Markdown } from './Markdown.jsx';
import { useSubmission } from './EditorForm.jsx';
import { useChatActions } from './chat-actions.js';
import { MAIN_BOT } from './bot-appearance.js';
import { executionLine } from '../../run-outcome.js';
import { skippedApproval, skippedExplanation } from '../../run-review-facts.js';
import { causeStep, causeText, reportWithoutCauses, shownCauses } from '../../run-causes.js';
import { isSuccess } from '../../outcomes.js';
import { runStem } from '../../run-report-text.js';
import { resultTime, taskForBot, threadRuns } from './task-thread.js';

export const ReportDirectory = createContext({ profiles: [] });
export const reportId = (owner, taskId, started) => [owner, taskId, runStem(started)].join('/');

function SkippedStep({ bot, id, info, started, changed }) {
  const actions = useChatActions();
  const draft = useSubmission(() => actions.reviewRun(id));
  return <div className="review-decision skipped-step">
    {started && <h3>Last skipped step · <time dateTime={started}>{resultTime(started)}</time></h3>}
    <p>{skippedExplanation(bot, info)}</p>
    <div className="review-decision-actions">
      <Button small icon="chat" disabled={changed || draft.saving} onClick={() => draft.run()}>Review and edit in chat</Button>
      <span className="caption">{changed ? 'Save or undo your edits before opening chat.' : 'Opens a draft. Nothing is sent.'}</span>
    </div>
    <FormError>{draft.error}</FormError>
  </div>;
}

// A specialist’s recent list also includes its other tasks. Match the
// exact history, including older results found by the existing review scan.
export function LastSkippedStep({ owner, task, changed }) {
  const { lastSkips } = useContext(ReportDirectory);
  const saved = lastSkips?.[task.id];
  for (const run of threadRuns(task)) {
    const id = reportId(owner.id, task.id, run.started);
    const info = skippedApproval(run) ?? (saved?.id === id && saved);
    if (info) return <SkippedStep key={id} bot={owner.name} id={id} started={run.started} info={info} changed={changed} />;
  }
  return null;
}

// Why the run was incomplete, each with the step that settles it.
function RunCauses({ run }) {
  const navigate = useContext(NavigationContext);
  const causes = shownCauses(run);
  if (!causes.length) return null;
  return <ul className="run-causes" aria-label="Why this run was incomplete">{causes.map(cause => {
    const text = causeText(cause), step = causeStep(cause);
    return <li key={text}><span>{text}{step?.hint && <span className="caption"> · {step.hint}</span>}</span>
      {step?.tab && <Button small onClick={() => navigate?.('settings', step.tab)}>{step.label}</Button>}
    </li>;
  })}</ul>;
}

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
  const skip = skippedApproval(run);
  const actor = run.source?.bot ?? bot?.name ?? (owner === MAIN_BOT ? 'Gizmo' : owner);
  const activity = executionLine(run);
  // A page boundary can be inside Markdown or a proposed reply.
  const text = reportWithoutCauses(run) || 'No written report.';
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
    <RunCauses run={run} />
    {activity && <p className="caption">{activity}</p>}
    {skip && (children ? <p className="subtext">{skippedExplanation(actor, skip)}</p>
      : <SkippedStep id={id} bot={actor} info={skip} />)}
    {run.errors?.length > 0 && <div className="bot-run-errors"><h4>Errors</h4>
      <ul>{run.errors.map((message, index) => <li key={index}>{message}</li>)}</ul>
    </div>}
    {children ? children(run, body) : body}
  </>;
}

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

function EarlierRun({ id, started, outcome }) {
  const [open, setOpen] = useState(false);
  return <li><details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><time dateTime={started}>{resultTime(started)}</time>{outcome && ` · ${outcome}`}</summary>
    {open && <div className="review-details"><SavedReport id={id} initialPage={0}>{(_run, body) => body}</SavedReport></div>}
  </details></li>;
}

// The runs a repeated failure stands for (review-groups.js), oldest last.
// Each report is read when it is opened.
export function EarlierRuns({ runs = [] }) {
  if (!runs.length) return null;
  return <details className="earlier-runs">
    <summary>{runs.length} earlier {runs.length === 1 ? 'run' : 'runs'} with the same cause</summary>
    <ul>{runs.map(run => <EarlierRun key={run.id} {...run} />)}</ul>
  </details>;
}
