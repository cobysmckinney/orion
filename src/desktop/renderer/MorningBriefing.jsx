import React, { useState } from 'react';
import { MORNING_BRIEFING } from '../../daily-brief.js';
import { MORNING_SKILL } from '../briefing-setup.js';
import { changeStarter, morningTask } from './bot-editor.js';
import { useSubmission } from './EditorForm.jsx';
import { Button, Field, FormError, Select, SettingsLink, useMinute } from './ui.jsx';
import { describeSchedule } from './schedule-view.js';
import { readTaskSources } from './SchedulePreview.jsx';
import { BRIEF_SOURCES, briefingReview } from './schedule-sources.js';
import { previewTimes } from './schedule-preview-view.js';

const sources = { microsoft: 'Microsoft 365', google: 'Google Workspace' };

export function StarterChoice({ form, setForm, profiles, onOpen }) {
  const existing = profiles.find(profile => profile.starter === MORNING_BRIEFING);
  const morning = form.starter === MORNING_BRIEFING;
  const choose = use => setForm(current => changeStarter(current, use));
  return <div className="segmented starter-choice" role="group" aria-label="Starting point">
    <button type="button" aria-pressed={!morning} onClick={() => choose(false)}>Blank bot</button>
    {existing && !morning
      ? <button type="button" onClick={() => onOpen(existing.id, 'tasks')}>Open Morning briefing</button>
      : <button type="button" aria-pressed={morning} onClick={() => choose(true)}>Morning briefing</button>}
  </div>;
}

// No status hook here. The person can compare both providers and try
// times without opening an account or loading any saved source.
export function MorningPreview({ form, input }) {
  const now = useMinute();
  const first = form.briefTime && previewTimes(morningTask(form).schedule, null, now).runs?.[0];
  return <>
    <section className="briefing-sample" aria-label="Sample result">
      <h2>Morning briefing · Sample data</h2>
      <p><strong>Decide today</strong> · Two messages need a reply about the launch date.</p>
      <p><strong>Meeting prep</strong> · Read the agenda before your 9 AM team review.</p>
    </section>
    <div className="when-fields">
      <Field label="Required account">
        <Select {...input('briefSource')}>
          {Object.entries(sources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </Select>
      </Field>
      <Field label="Weekdays · Local time"><input id="briefing-time" type="time" required {...input('briefTime')} /></Field>
    </div>
    <p className="page-note" aria-live="polite">{first && <>If enabled now, the first brief would be <time dateTime={first.iso}>{first.text}</time>. {first.note}</>}</p>
    <p><strong>Read only</strong> · {form.briefSource === 'google' ? 'Gmail and Google Calendar' : 'Outlook mail and calendar'}, including sent replies.
      {' '}Preview and creation skip account checks, sign-ins and permission requests.</p>
    <details>
      <summary>Editable skill · {MORNING_SKILL.name}</summary>
      <p className="row-text">{MORNING_SKILL.body}</p>
    </details>
    <p>Creates a paused specialist, its own skill and a paused weekday task. Review saved access in Tasks before turning the brief on.</p>
    <p className="page-note">Specialty visible to other bots · {form.specialty}</p>
  </>;
}

export function MorningSetup({ bot, task, scheduler, onRetry, onStart }) {
  const [account, setAccount] = useState(null);
  const { run, error, saving } = useSubmission(async action => {
    if (action === 'skill') return onRetry();
    if (action === 'check') {
      setAccount(null);
      const status = await readTaskSources(BRIEF_SOURCES[task.briefSource] ?? [], bot.id, task.id);
      setAccount(briefingReview(task.briefSource, { owner: bot, scheduler, status }));
    } else {
      const { schedule, briefSource, prompt } = task;
      await onStart({ botId: bot.id, schedule, briefSource, prompt, identity: account.identity });
    }
  }, () => setAccount(null));
  if (!task) return <p className="page-note">No starter task found. Use Set up a daily brief to add a new schedule.</p>;
  if (task.enabled) return <p role="status" className="page-note">Morning briefing is on · {describeSchedule(task.schedule)}. Automatic follow-ups remain off.</p>;
  return <section className="briefing-sample briefing-setup" aria-label="Morning briefing setup" aria-busy={saving}>
    <h3>Morning briefing · Paused</h3>
    <p>{describeSchedule(task.schedule)} local time · {sources[task.briefSource] ?? 'Unsupported source'} · Read only</p>
    {!bot.briefingSkill ? <>
      <p role="alert">The bot and task are saved. The morning-briefing skill is missing.</p>
      <Button small disabled={saving} onClick={() => run('skill')}>Retry skill save</Button>
    </> : <>
      <p>Skill saved. Check the account for mail and calendar access. Turning on this task leaves automatic follow-ups off.</p>
      <p aria-live="polite">{account && <>{account.name} · {account.warning || 'Ready for scheduled reads'} · </>}<SettingsLink tab="connections" /></p>
      <div className="row-actions">
        <Button small disabled={saving} onClick={() => run('check')}>{account ? 'Check again' : 'Check saved access'}</Button>
        <Button small variant="primary" disabled={!account?.identity || saving || task.runsDisabled || !scheduler?.enabled || scheduler.blocked}
          onClick={() => run('start')}>Turn on briefing</Button>
      </div>
    </>}
    <FormError>{error}</FormError>
  </section>;
}
