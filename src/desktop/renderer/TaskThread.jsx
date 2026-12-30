import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { refusedStepsLine } from '../../approval-wording.js';
import { isSuccess } from '../../outcomes.js';
import { runStem } from '../../run-report-text.js';
import { Briefing } from './Briefing.jsx';
import { CloseButton, Icon, IconButton } from './Icons.jsx';
import { RunReport } from './RunReport.jsx';
import { describeSchedule } from './schedule-view.js';
import { eventLabel } from '../../event-task.js';
import { resultTime, taskForBot, taskTitle, threadRuns } from './task-thread.js';
import { FormError } from './ui.jsx';

function ResultBody({ run, onRead, children }) {
  // A missing or still-loading report must stay unread. A retry counts
  // once the report actually renders.
  useEffect(() => { onRead?.(); }, [onRead]);
  const refused = refusedStepsLine(run.approval);
  return <>
    {run.outcome && !isSuccess(run.outcome) && <strong className="result-outcome">{run.outcome}</strong>}
    {children}
    {refused && <p className="caption">{refused}</p>}
    {run.errors?.map((error, index) => <p key={index} className="result-error">{error}</p>)}
  </>;
}

function Result({ bot, task, run, onRead }) {
  // Recent, complete summaries can be read straight from the roster.
  // Older and long reports go through the owner-checked, paged reader.
  if (typeof run.report === 'string' && !run.truncated) {
    return <ResultBody run={run} onRead={onRead}><Briefing entry={run} owner={bot.id} text={run.report || 'No written report.'} /></ResultBody>;
  }
  const stem = runStem(run.started);
  return <RunReport id={`${bot.id}/${task.id}/${stem}`} entry={run} owner={bot.id}>
    {(record, body) => <ResultBody run={record} onRead={onRead}>{body}</ResultBody>}
  </RunReport>;
}

function SourceResult({ bot, task, runs, initial, onRead }) {
  // Pin the identity, not the index: a new run can finish while reading.
  const [started, setStarted] = useState(initial);
  const index = runs.findIndex(run => run.started === started);
  const copy = useRef(null);
  useLayoutEffect(() => {
    const panel = copy.current?.closest('.bot-panel');
    if (panel?.scrollTop > 0) {
      panel.scrollTop = 0;
      copy.current.focus({ preventScroll: true });
    }
  }, [started]);
  if (index === -1) return <p className="subtext">This result is no longer available.</p>;
  return <>
    <div className="result-copy" key={started} ref={copy} tabIndex={-1} aria-live="polite">
      <h2>{taskTitle(bot, task)}</h2>
      <time dateTime={started} className="caption">{resultTime(started)}</time>
      <div className="thread-body"><Result bot={bot} task={task} run={runs[index]} onRead={index === 0 ? onRead : null} /></div>
    </div>
    <div className="result-pager spread">
      <button type="button" className="hstack" disabled={index + 1 >= runs.length} onClick={() => setStarted(runs[index + 1].started)}>
        <Icon name="chevron" size={15} />Older</button>
      <span className="caption">{runs.length - index} of {runs.length}</span>
      <button type="button" className="hstack" disabled={!index} onClick={() => setStarted(runs[index - 1].started)}>
        Newer<Icon name="chevron" size={15} /></button>
    </div>
  </>;
}

function Results({ bot, task, started, onSchedule }) {
  const [limit, setLimit] = useState(3);
  const [error, setError] = useState('');
  const runs = useMemo(() => threadRuns(task), [task]);
  const newest = runs[0]?.started;
  const acknowledged = useRef(null);
  function readNewest() {
    if (!newest || !task.newResults || acknowledged.current === newest) return;
    acknowledged.current = newest;
    onSchedule(bot, task.id, 'seen', newest).catch(problem => setError(problem.message));
  }
  if (started) return <>
    <FormError>{error}</FormError>
    <SourceResult bot={bot} task={task} runs={runs} initial={started} onRead={readNewest} />
  </>;
  return <>
    <div className="thread-heading">
      <h2>{taskTitle(bot, task)}</h2>
      <span className="caption hstack"><Icon name={task.event ? 'bell' : 'clock'} size={15} />
        {task.event ? eventLabel(task.event) : task.schedule ? describeSchedule(task.schedule) : 'On demand'}
        {task.lastDay && ` · Last day ${task.lastDay}`}
        {task.watch?.closed ? ' · Closed' : task.ended ? ' · Ended' : task.completedOneOff ? ' · Completed' : !task.enabled && ' · Paused'}</span>
    </div>
    <FormError>{error}</FormError>
    {!runs.length && <p className="subtext">{task.lastError || 'No results yet.'}</p>}
    <ol className="thread-results" aria-label="Task results">
      {runs.slice(0, limit).map(run => <li key={run.started}>
        <time dateTime={run.started} className="caption">{resultTime(run.started)}</time>
        <div className="thread-body"><Result bot={bot} task={task} run={run} onRead={run.started === newest ? readNewest : null} /></div>
      </li>)}
    </ol>
    {limit < runs.length && <button type="button" className="bot-panel-more" onClick={() => setLimit(count => count + 5)}>Show older results</button>}
  </>;
}

export function TaskThread({ bot, thread, onBack, onClose, onTask, onSchedule }) {
  const task = taskForBot(bot, thread.taskId);
  const head = useRef(null);
  useLayoutEffect(() => {
    head.current.closest('.bot-panel').scrollTop = 0;
    head.current.querySelector('button')?.focus({ preventScroll: true });
  }, [thread]);
  return <div className="task-thread">
    <div className="bot-panel-actions spread" ref={head}>
      {thread.started
        ? <span className="source-title hstack"><Icon name={task?.event ? 'bell' : 'clock'} size={18} />{task?.event ? 'Event trigger' : 'Scheduled task'}</span>
        : <button type="button" className="thread-back hstack" onClick={onBack}><Icon name="back" size={17} />Scheduled tasks</button>}
      <div className="hstack">
        {!thread.started && task?.schedule && <IconButton icon="settings" label="Manage scheduled task" size={18}
          onClick={() => onTask(bot.id, 'tasks', task.id)} />}
        <CloseButton label="Close task results" onClick={onClose} />
      </div>
    </div>
    {task ? <Results bot={bot} task={task} started={thread.started} onSchedule={onSchedule} />
      : <p className="subtext">This task is no longer available.</p>}
  </div>;
}
