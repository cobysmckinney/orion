// The pieces of the Bots page that bots and scheduled tasks share: the
// schedule controls, the scheduler line and a run in a run list.
import React, { useState } from 'react';
import { Briefing } from './Briefing.jsx';
import { RunReport } from './RunReport.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { Button, ConfirmButton, Field, Toggle, useLoader, useMinute, whenLabel, LineDiff, SettingsLink, Select } from './ui.jsx';
import { IconButton } from './Icons.jsx';
import { MAX_INTERVAL_DAYS, MIN_INTERVAL_MINUTES, MINUTES_PER_UNIT } from '../../schedule-spec.js';
import { schedulerNotice, DAYS, runNowUnavailable, resumeHint,
  scheduleFileNoticeText, scheduleFileNoticeDismissed, dismissScheduleFileNotice } from './schedule-view.js';
import { outcomeTagClass } from './outcome-tags.js';
import { SchedulePreview } from './SchedulePreview.jsx';
import { refusedStepsLine } from '../../approval-wording.js';
import { executionLine } from '../../run-outcome.js';

const api = window.orion;

// The schedule controls of the Bots page's editor, for bots and tasks alike,
// with the preview of the times they give. preview: what else the preview
// shows ({ owner, approvalMode, direct, host }; SchedulePreview).
export function WhenFields({ form, input, allowManual, allowLastDay, schedule, item, preview = {} }) {
  const { kind, unit } = form;
  const needsTime = ['weekdays', 'daily', 'weekly'].includes(kind);
  return <>
    <div className="when-fields">
      <Field label={preview.brief ? 'Run once or repeat' : 'When to run'}>
        <Select {...input('kind')}>
          {allowManual && <option value="manual">On demand</option>}
          <option value="weekdays">Weekdays</option>
          <option value="daily">Every day</option>
          <option value="weekly">Once a week</option>
          <option value="interval">Repeat at an interval</option>
          <option value="once">Once</option>
          <option value="cron">Custom (cron)</option>
        </Select>
      </Field>
      {needsTime && <Field label="Time">
        <input type="time" {...input('time')} required />
      </Field>}
      {kind === 'weekly' && <Field label="Day">
        <Select {...input('day')}>{DAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}</Select>
      </Field>}
      {kind === 'interval' && <Field label="Every">
        <div className="model-row">
          <input type="number" min={unit === 'm' ? MIN_INTERVAL_MINUTES : 1}
            max={MAX_INTERVAL_DAYS * MINUTES_PER_UNIT.d / MINUTES_PER_UNIT[unit]} required {...input('every')} />
          <Select aria-label="Interval unit" {...input('unit')}><option value="m">minutes</option><option value="h">hours</option><option value="d">days</option></Select>
        </div>
      </Field>}
      {kind === 'once' && <Field label="Date and time">
        <input type="datetime-local" {...input('at')} required />
      </Field>}
      {kind === 'cron' && <Field label="Cron expression" hint="minute hour day month weekday, in local time">
        <input {...input('cron')} maxLength={200} placeholder="0 8 * * 1-5" required />
      </Field>}
      {allowLastDay && <Field label="Last day (optional)">
        <input type="date" {...input('lastDay')} aria-label="Last day" max="9999-12-31" />
      </Field>}
    </div>
    {(schedule || (kind === 'manual' && item?.runNow)) && (!needsTime || form.time) &&
      <SchedulePreview spec={schedule} item={item} {...preview} />}
  </>;
}

// A damaged file and an interrupted check can need separate decisions.
export function ScheduleFileNotice({ notice }) {
  if (!notice) return null;
  return <>
    <ScheduleNotice notice={notice} />
    {notice.damage && <ScheduleNotice notice={notice.damage} />}
  </>;
}

function ScheduleNotice({ notice }) {
  const [dismissed, setDismissed] = useState(null);
  const message = scheduleFileNoticeText(notice);
  if (!message || dismissed === notice.kept || scheduleFileNoticeDismissed(notice)) return null;
  const close = () => { dismissScheduleFileNotice(notice); setDismissed(notice.kept); };
  return <div className="store-notice wrap-row subtext" role="status">
    <span>{message}</span>
    <Button small onClick={close}>Dismiss</Button>
  </div>;
}

// Only schedules need a background host. A message-only bot does not.
export function SchedulerLine({ scheduler, background, count = 0 }) {
  const notice = schedulerNotice(scheduler, background);
  if (!scheduler) return null;
  if (scheduler.blocked || scheduler.runsDisabled) return <p className="page-warning" role="status">{notice.text}</p>;
  if (!scheduler.enabled) return <p className="page-note">{notice.text} <SettingsLink tab="behavior" anchor="scheduling" /></p>;
  if (!count) return null;
  return <>
    <details className="scheduler-note page-note" open={notice.tone === 'warning'}>
      <summary>{notice.text}</summary>
      <p>{notice.details} Each run saves a report. Choose notifications when editing a recurring task. {background?.supported && <SettingsLink tab="general" anchor="window" />}</p>
    </details>
  </>;
}

// What changed in a version of the notebook (written by the model, so
// LineDiff shows it as text only).
export function NotebookDiff({ diff, label }) {
  if (!diff) return <p className="page-note">No earlier version to compare with.</p>;
  return <LineDiff diff={diff} label={label} />;
}

export function useNotebookVersions({ id, notebookRevision }) {
  // Refresh in place so open comparisons stay mounted. Keep the revision
  // with the list so an older list can't restore over a newer notebook.
  return useLoader(async () => ({
    versions: await api.bots.notebookHistory(id), revision: notebookRevision,
  }), notebookRevision, id);
}

// What one run changed in the notebook: the diff of the version it wrote.
function RunNotebookChange({ bot, version }) {
  const { data, error } = useNotebookVersions(bot);
  if (error) return <p className="load-error">{error}</p>;
  if (!data || data.revision !== bot.notebookRevision) return <p className="page-note">Loading…</p>;
  const entry = data.versions.find(item => item.version === version);
  if (!entry) return <p className="page-note">That version of the notebook is no longer kept.</p>;
  return <NotebookDiff diff={entry.diff} label={`What this run changed in the notebook (version ${version})`} />;
}

export function useRunTime(item, empty = '') {
  const now = useMinute();
  if (item.event && item.enabled) {
    if (item.event.retrying) return item.event.source === 'file' ? 'Waiting for folder' : 'Inbox unavailable';
    return item.event.checked ? `Checked ${whenLabel(new Date(item.event.checked).toJSON(), now)}` : '';
  }
  if (item.enabled && item.nextRunAt) return `Next ${whenLabel(item.nextRunAt, now)}`;
  return item.lastRunAt ? `Last ${whenLabel(item.lastRunAt, now)}` : empty;
}

export function ScheduleSwitch({ item, onAction, disabled = false }) {
  const { id, enabled, runsDisabled } = item;
  if (item.ended || item.watch?.closed || (!item.schedule && enabled)) return null;
  const label = item.event ? 'trigger' : 'schedule';
  return <Toggle hideLabel label={`${item.event ? 'Trigger' : 'Schedule'} for ${item.name}`} description={resumeHint(item) || undefined}
    checked={enabled} disabled={disabled || (runsDisabled && !enabled)}
    title={(enabled ? 'Pause ' : 'Resume ') + label} onChange={on => onAction(id, on ? 'resume' : 'pause')} />;
}

// The directory and editor offer the same actions, subject to the same
// machine policy. A paused item can still run once without being resumed.
export function RunControls({ item, onAction, onEdit }) {
  const { id, runsDisabled } = item;
  const unavailable = runNowUnavailable(item);
  return <>
    {(!item.starter || item.enabled) && <ScheduleSwitch item={item} onAction={onAction} />}
    {!runsDisabled && !item.watch && !item.event && (!item.starter || item.enabled) && <Button variant="text" small icon="play" onClick={() => onAction(id, 'run')} disabled={Boolean(unavailable)}
      title={unavailable || 'Run once in the background'} aria-label={`Run now · ${item.name}`} aria-description={unavailable || undefined}> Run now</Button>}
    {onEdit && <IconButton icon="pencil" label={`Edit ${item.name}`} onClick={onEdit} />}
  </>;
}

export function ScheduleReports({ bot, job, onOpenSession }) {
  const item = bot ?? job;
  const { recentRuns } = item;
  const hasRuns = Array.isArray(recentRuns) && recentRuns.length > 0;
  // A child can save a report before the scheduler publishes its counts.
  // Earlier or transferred schedules may also lack those counters.
  const latest = hasRuns ? recentRuns[0] : null;
  const reported = hasRuns || job?.historyRevision || job?.lastReport;
  return <>
    {job && !job.watch && !job.event && <dl className="row-facts">
      {job.lastRunAt ? <><dt>Last run</dt><dd>{whenLabel(job.lastRunAt)}{job.lastStatus && `, ${job.lastStatus}`}</dd></>
        : latest?.started ? <><dt>Last report</dt><dd>{whenLabel(latest.started)}{latest.outcome && `, ${latest.outcome}`}</dd></>
          : !reported && !job.runs && <><dt>Last run</dt><dd>Not run yet</dd></>}
      {job.runs > 0 && <><dt>Times run</dt><dd>{job.runs}</dd></>}
      <dt>Workspace</dt><dd>{job.workspace}</dd>
    </dl>}
    {bot || hasRuns ? <section className="bot-section">
      <h3>Recent reports</h3>
      {hasRuns
        ? <ul className="bot-runs">{recentRuns.map((run, index) => <RunItem key={`${run.taskId ?? item.id}-${run.started ?? index}`} run={run} bot={bot} owner={bot?.id ?? job?.botId} onOpenSession={onOpenSession} />)}</ul>
        : <p className="row-text">No reports yet.</p>}
    </section> : job.lastReport && <div className="report"><Briefing text={job.lastReport} entry={job} owner={job.botId ?? MAIN_BOT} /></div>}
  </>;
}

export function ScheduleFooter({ bot, job, onAction, onOpenSession }) {
  // A mission row is only the profile's original schedule. Removing it
  // keeps the bot and all its other tasks.
  const mission = bot && { ...bot, recentRuns: bot.recentRuns?.filter(run => !run.taskId) };
  return <>
    <ScheduleReports bot={mission} job={job} onOpenSession={onOpenSession} />
    <div className="row-actions">
      {job?.lastSession && <Button small onClick={() => onOpenSession(job.lastSession)}>Open last run</Button>}
      {bot ? <ConfirmButton confirmLabel="Confirm removal" onConfirm={() => onAction(bot.id, 'timing', null)}>Remove schedule</ConfirmButton>
        : <ConfirmButton confirmLabel="Confirm delete" onConfirm={() => onAction(job.id, 'remove')}>
          {job.event ? 'Delete trigger' : job.watch ? job.watch.closed ? 'Delete watch' : 'Cancel watch' : 'Delete task'}
        </ConfirmButton>}
    </div>
  </>;
}

// bot: the bot whose run this is, for the notebook change it made (a
// scheduled task's runs have none).
export function RunItem({ run, bot = null, owner = bot?.id ?? MAIN_BOT, onOpenSession, latest = false }) {
  const [open, setOpen] = useState(false);
  const [changes, setChanges] = useState(false);
  const changed = Boolean(bot) && Number.isSafeInteger(run.notebookVersion);
  const errors = Array.isArray(run.errors) ? run.errors.filter(error => typeof error === 'string' && error) : [];
  // Steps refused for want of an approval, with the mode the run worked in.
  const refused = refusedStepsLine(run.approval);
  const activity = executionLine(run);
  return <li className="bot-run">
    <button type="button" className="bot-run-head hstack subtext" aria-expanded={open} onClick={() => setOpen(value => !value)} disabled={!run.report && !run.session && !changed && !errors.length && !refused && !activity}>
      <span className={outcomeTagClass(run.outcome)}>{run.outcome}</span>
      <span>{run.taskName && `${run.taskName} · `}{latest && 'Last report · '}{run.started ? whenLabel(run.started) : 'Unknown time'}</span>
      {changed && <span className="tag tag-sage">Notebook changed</span>}
    </button>
    {open && <div className="bot-run-body">
      {activity && <p className="caption">{activity}</p>}
      {run.report && <div className="report">{run.truncated
        ? <RunReport key={run.reportKey} id={`${owner ?? MAIN_BOT}/${run.reportKey}`} entry={run} owner={owner} />
        : <Briefing text={run.report} entry={run} owner={owner} />}</div>}
      {refused && <p className="row-text">{refused}</p>}
      {errors.length > 0 && <div className="bot-run-errors"><h4>Errors</h4><ul>{errors.map((error, index) => <li key={index}>{error}</li>)}</ul></div>}
      {changed && (changes
        ? <RunNotebookChange bot={bot} version={run.notebookVersion} />
        : <Button small onClick={() => setChanges(true)}>View notebook changes</Button>)}
      {run.session && onOpenSession
        ? <Button small onClick={() => onOpenSession(run.session)} title="Review each step and its result">Open report details</Button>
        : run.report && <p className="caption">Report only. No saved conversation is available.</p>}
    </div>}
  </li>;
}

