import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CloseButton, Icon, IconButton } from './Icons.jsx';
import { EarlierRuns, reportId, RunReport } from './RunReport.jsx';
import { groupInARow } from './review-groups.js';
import { describeSchedule } from './schedule-view.js';
import { eventLabel } from '../../event-task.js';
import { resultTime, taskForBot, taskTitle, threadRuns } from './task-thread.js';

function SourceResult({ bot, task, runs, initial }) {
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
      <div className="thread-body"><RunReport id={reportId(bot.id, task.id, started)} entry={runs[index]} /></div>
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

function Results({ bot, task, started }) {
  const [limit, setLimit] = useState(3);
  const runs = useMemo(() => threadRuns(task), [task]);
  const rows = useMemo(() => groupInARow(runs.map(run => ({ ...run, id: reportId(bot.id, task.id, run.started) }))), [runs, bot.id, task.id]);
  if (started) return <SourceResult bot={bot} task={task} runs={runs} initial={started} />;
  return <>
    <div className="thread-heading">
      <h2>{taskTitle(bot, task)}</h2>
      <span className="caption hstack"><Icon name={task.event ? 'bell' : 'clock'} size={15} />
        {task.event ? eventLabel(task.event) : task.schedule ? describeSchedule(task.schedule) : 'On demand'}
        {task.lastDay && ` · Last day ${task.lastDay}`}
        {task.watch?.closed ? ' · Closed' : task.ended ? ' · Ended' : task.completedOneOff ? ' · Completed' : !task.enabled && ' · Paused'}</span>
    </div>
    {!runs.length && <p className="subtext">{task.lastError || 'No results yet.'}</p>}
    <ol className="thread-results" aria-label="Task results">
      {rows.slice(0, limit).map(run => <li key={run.started}>
        <time dateTime={run.started} className="caption">{resultTime(run.started)}</time>
        <div className="thread-body"><RunReport id={run.id} entry={run} /></div>
        <EarlierRuns runs={run.repeats} />
      </li>)}
    </ol>
    {limit < rows.length && <button type="button" className="bot-panel-more" onClick={() => setLimit(count => count + 5)}>Show older results</button>}
  </>;
}

export function TaskThread({ bot, thread, onBack, onClose, onTask }) {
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
        : <button type="button" className="thread-back hstack" onClick={onBack}><Icon name="back" size={17} />{task?.missionStarts ? 'Activity' : 'Scheduled tasks'}</button>}
      <div className="hstack">
        {!thread.started && task?.schedule && <IconButton icon="settings" label="Manage scheduled task" size={18}
          onClick={() => onTask(bot.id, 'tasks', task.id)} />}
        <CloseButton label="Close task results" onClick={onClose} />
      </div>
    </div>
    {task ? <Results bot={bot} task={task} started={thread.started} />
      : <p className="subtext">This task is no longer available.</p>}
  </div>;
}
