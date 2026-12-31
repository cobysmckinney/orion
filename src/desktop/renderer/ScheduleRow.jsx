// Tasks are shown inside their owner's settings.
import React from 'react';
import { ExpandableRow } from './ui.jsx';
import { jobErrorText, isHealthJob, healthSummaryText, healthTagClass, healthChangeLines, healthOptionsText, newResultsText,
  describeSchedule, resumeHint } from './schedule-view.js';
import { RunControls, ScheduleFooter, useRunTime } from './ScheduleParts.jsx';
import { botStatus } from './bots-view.js';
import { WatchDetails } from './OutlookWatch.jsx';
import { eventLabel } from '../../event-task.js';
import { EventDetails } from './EventTrigger.jsx';
import { ScheduleHistory } from './ScheduleHistory.jsx';
import { SystemFolderNotice } from './SystemFolderNotice.jsx';
import { NOTIFICATION_MODES } from '../../task-notifications.js';
import { isDailyBrief, MAIL_ONLY, requiredBriefSources } from '../../daily-brief.js';

// Expanding the task or editing its schedule never opens a report.
export function ScheduleRow({ entry, focused, onAction, onFolder, onEdit, onOpenSession }) {
  const { type, item } = entry;
  const bot = type === 'bot' ? item : null;
  const job = bot ? null : item;
  const meta = useRunTime(item);
  const status = botStatus(item);
  const fresh = newResultsText(item);
  const failure = bot ? status?.error : jobErrorText(job);
  const health = isHealthJob(job);
  const changes = healthChangeLines(job);
  return <ExpandableRow focused={focused} data-task-id={item.id} meta={meta}
    footer={job?.systemFolder && <SystemFolderNotice item={job} onAction={onFolder}>This task works in</SystemFolderNotice>}
    controls={<div className="row-controls">
      {!job?.watch?.closed && <RunControls item={item} onAction={onAction} onEdit={job?.watch || job?.event ? null : onEdit} />}
    </div>}
    title={<><span>{bot ? 'Run bot instructions' : item.name}</span>
      {job?.watch?.closed ? <span className="tag">{job.watch.closed}</span> : status && <span className={status.className}>{status.label}</span>}
      {fresh && <span className="tag tag-sage">{fresh}</span>}
      {health && <span className={healthTagClass(job)}>Health check</span>}</>}
    sub={<><div className="row-sub">
      {job?.event ? eventLabel(job.event) + (job.event.action === 'run' ? ' · Run a task' : ' · Ping me') : describeSchedule(item.schedule)}
      {job?.lastDay && ` · Last day ${job.lastDay}`}
      {!item.enabled && job?.event && ' · Skips missed items by default'}
      {!item.enabled && job?.watch && !job.watch.closed && ' · Keeps replies and deadline'}
      {isDailyBrief(item) && (requiredBriefSources(item) === MAIL_ONLY ? ' · Mail only' : ' · Mail and calendar')}
      {job?.notificationMode && ` · Alerts · ${NOTIFICATION_MODES[job.notificationMode]}`}
      {health && healthSummaryText(job) && ` · Last: ${healthSummaryText(job)}`}
    </div>{job?.recoveredPaused && <div className="row-error" role="status">Paused after an older version changed your schedule. Review before resuming.</div>}
    {!item.enabled && item.schedule && !job?.event && !job?.watch && !item.completedOneOff && !item.ended &&
      <div className="row-sub">{resumeHint(item)}</div>}
    {failure && <div className="row-error">{failure}</div>}</>}>
    {job?.event ? <EventDetails job={job} /> : job?.watch ? <WatchDetails watch={job.watch} checks={job.runs} /> :
      <p className="row-text">{bot ? bot.mission : health ? healthOptionsText(job) : job.prompt}</p>}
    {changes.length > 0 && <ul className="row-text">{changes.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    {job?.notificationMode && <ScheduleHistory job={job} />}
    <ScheduleFooter bot={bot} job={job} onAction={onAction} onOpenSession={onOpenSession} />
  </ExpandableRow>;
}
