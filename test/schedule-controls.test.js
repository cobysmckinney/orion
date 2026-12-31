// Render the actual controls against the demo bridge without a live account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { markup } from './fixtures/renderer-components.js';
import { briefFollowUp, briefParts } from '../src/desktop/renderer/briefing.js';
import { inboxDraft } from '../src/desktop/renderer/bot-editor.js';
import { localWatchTime, watchDeadline } from '../src/outlook-watch.js';

const { Briefing } = await import('../src/desktop/renderer/Briefing.jsx');
const { ReplyWatch, WatchDetails } = await import('../src/desktop/renderer/OutlookWatch.jsx');
const { mailWatchChange, MailWatchChooser, MailWatchPreview } = await import('../src/desktop/renderer/MailWatch.jsx');
const { EventTrigger } = await import('../src/desktop/renderer/EventTrigger.jsx');
const { TaskEditor } = await import('../src/desktop/renderer/BotEditor.jsx');
const { EventDetails } = await import('../src/desktop/renderer/EventTrigger.jsx');
const { SettingsPanel } = await import('../src/desktop/renderer/SettingsPanel.jsx');
const { ScheduleRow } = await import('../src/desktop/renderer/ScheduleRow.jsx');
const { ScheduleHistory } = await import('../src/desktop/renderer/ScheduleHistory.jsx');
const { ScheduleFooter, ScheduleFileNotice, ScheduleSwitch } = await import('../src/desktop/renderer/ScheduleParts.jsx');
const owner = { id: 'main', name: 'Gizmo' };
const text = ['## Decide today', '- Reply to [Gmail](https://mail.google.com/mail/#all/abc) · Checked 2027-03-10 09:15',
  '## Meeting prep', '- None', '## Waiting on others', '- None', '## Could not check', '- Another account was unavailable.'].join('\n');
const item = briefParts(text).find(part => part.item);
const host = { scheduler: { running: true, enabled: true, role: 'desktop' } };

test('the scheduler and trigger explain waiting files before and after pausing', () => {
  for (const enabled of [true, false]) {
    const settings = markup(SettingsPanel, { target: { tab: 'behavior' }, loads: { config: {}, appearance: {} },
      values: { schedulerEnabled: enabled, learningMode: 'off' } });
    // Help says what resuming does (test/settings-text.test.js checks the link).
    assert.match(settings, /What pausing and resuming do/);
    const manual = readFileSync(new URL('../docs/bots-and-schedules.md', import.meta.url), 'utf8');
    assert.match(manual, /\*\*Resume from now\*\* skips overdue runs.*\*\*Review missed items\*\*/);
    assert.match(manual, /Reply watches keep their deadlines/);
    assert.match(manual, /When you resume follow-ups.*skips files already present at its first folder check/);
    const details = (action, source = 'file', gap) => markup(EventDetails, { job: { enabled, event: { source, action, waiting: 1, gap } } });
    assert.match(details('run'), /Waiting at last check<\/dt><dd>1 file/);
    assert.match(details('run'), /nonempty file.*two checks.*working folder.*automatic checks skip matching files/);
    assert.match(details('notify'), /Name-only alert.*first check.*empty file/);
    const waiting = markup(EventDetails, { job: { event: { source: 'file', action: 'run', retrying: true } } });
    assert.match(waiting, /working folder is unavailable.*waiting files/);
    assert.doesNotMatch(waiting, /inbox was unavailable/i);
    const linear = event => markup(EventDetails, { job: { event: { source: 'linear', action: 'notify', ...event } } });
    assert.match(linear({ retrying: true }), /Linear could not be reached\. Gizmo will try again at the next check/);
    assert.match(linear({ gap: 'Three checks failed.', outage: true }), /Three checks failed.*Review missed items/);
    assert.match(details('run'), /skips waiting files.*Review missed items to include up to 20 files/);
    assert.match(details('notify'), /skips waiting files.*Review missed items/);
    for (const source of ['gmail', 'outlook', 'task', 'linear']) {
      assert.match(details('run', source), /skips waiting items.*Review missed items/);
      assert.doesNotMatch(details('run', source, 'Incomplete'), /Review missed items/);
    }
    assert.match(markup(WatchDetails, { watch: { deadline: Date.now() } }), /replies received during the pause.*original deadline/);
    const switchFor = (schedule, event) => markup(ScheduleSwitch, { item: { enabled, schedule, event, name: 'Intake' } });
    const trigger = switchFor('every 5m', { source: 'file' });
    assert.match(trigger, /aria-label="Trigger for Intake"/);
    assert.match(trigger, /aria-description="Resume from now skips waiting files/);
    assert.match(switchFor('every 1h'), /aria-description="Resume sets the next run/);
    assert.match(switchFor('at 2027-03-07 15:00'), /aria-description="A missed one-time task stays paused/);
  }
});

test('an interruption and a damaged file both have a distinct, dismissible explanation', () => {
  const notice = { kept: 'notice-id', interrupted: true, damage: { kept: 'schedule.json.unreadable-backup' } };
  const view = markup(ScheduleFileNotice, { notice });
  assert.match(view, /recreate/);
  assert.match(view, /damaged file/);
  assert.equal(view.match(/>Dismiss</g).length, 2);
});

test('a saved report or check cannot be presented as a job that never ran', () => {
  const job = { name: 'Orders', runs: 0, workspace: 'warehouse' };
  const facts = details => markup(ScheduleFooter, { job: { ...job, ...details } });
  const report = { started: '2026-03-14T09:00:00.000Z', outcome: 'Blocked', report: 'Needs review.' };
  const saved = facts({ recentRuns: [report], historyRevision: 'verified' });
  assert.match(saved, /Last report/);
  assert.match(saved, /Blocked/);
  assert.doesNotMatch(saved, /Not run yet|Times run/);
  assert.doesNotMatch(facts({ historyRevision: 'verified' }), /Not run yet|Times run/);
  assert.match(facts({}), /Not run yet/);
  assert.match(facts({ lastRunAt: report.started, lastStatus: 'Finished', runs: 4 }), /Times run<\/dt><dd>4/);
});

test('only actionable brief items offer local actions and read-only task drafts', () => {
  const rendered = markup(Briefing, { text });
  for (const label of ['Draft a reply', 'Watch for a reply', 'Hide until changed', 'Later today', 'Tomorrow', 'Choose snooze date', 'Check again later']) {
    assert.ok(rendered.includes(label), label);
  }
  assert.doesNotMatch(rendered, />Dismiss<|>Resolve<|>Follow up/);
  assert.match(rendered, /mail and calendar stay unchanged/);
  assert.match(rendered, /read-only task draft/);
  assert.equal(rendered.match(/class="brief-item"/g).length, 1);
  assert.doesNotMatch(markup(Briefing, { text, active: true }), /class="brief-item"/);
  const editor = markup(TaskEditor, { initial: briefFollowUp(item), owner, host });
  assert.match(editor, /Read-only follow-up/);
  assert.match(editor, /<option value="once" selected="">Once/);
  assert.match(editor, /type="datetime-local"/);
  assert.doesNotMatch(editor, /Create a specialist|Make this task a bot|Briefing account|Notifications/);
});

test('a recurring task editor offers all four notification choices and a separately expandable history', () => {
  const job = { id: 'abc12345', name: 'Check supplies', prompt: 'Check the report.', schedule: 'every 15m', notificationMode: 'digest' };
  const editor = markup(TaskEditor, { entry: { type: 'task', item: job }, owner, host });
  for (const mode of ['Always', 'Changes only', 'Attention only', 'Daily digest']) assert.ok(editor.includes(mode), mode);
  assert.match(editor, /<option value="digest" selected="">Daily digest/);
  assert.match(editor, /first run of a new local day/);
  assert.doesNotMatch(editor, /first run after 24 hours/);
  assert.match(editor, /type="date"[^>]*aria-label="Last day"/);
  assert.match(editor, /<button [^>]*type="button"[^>]*>Create a specialist from these instructions<\/button>/);
  assert.match(editor, /<button type="submit"[^>]*>Save changes<\/button>/);
  assert.doesNotMatch(editor, /Make this task a bot|Save as a bot|bot-learns/);
  assert.match(markup(ScheduleHistory, { job }), /<summary>Task history<\/summary>/);
});

test('an ended task offers its history, Edit and one background run instead of a Resume switch', () => {
  const job = { id: 'abc12345', name: 'Delivery', prompt: 'Check.', enabled: false,
    schedule: '0 9 * * 1-5', lastDay: '2027-03-12', ended: true, nextRunAt: null };
  const entry = { type: 'job', item: job };
  const editor = markup(TaskEditor, { entry, owner, host });
  assert.match(editor, /type="date"[^>]*value="2027-03-12"/);
  assert.match(editor, /Ended\. Change Last day/);
  assert.doesNotMatch(editor, /Next [123] times|Make this task a bot/);
  const row = markup(ScheduleRow, { entry, onEdit() {} });
  assert.match(row, />Ended</);
  assert.match(row, /aria-label="Run once in background · Delivery"/);
  assert.match(row, /aria-label="Edit Delivery"/);
  assert.doesNotMatch(row, /Resume schedule|Schedule for Delivery|Resume sets the next run/);
  const once = { ...entry, item: { ...job, schedule: 'at 2027-03-12 09:00', lastDay: undefined, ended: false } };
  assert.doesNotMatch(markup(TaskEditor, { entry: once, owner, host }), /aria-label="Last day"/);
});

test('a new task, a specialist’s mission or task, and a scoped or direct check never offer a copy', () => {
  const task = { name: 'Check', prompt: 'Read prices.', schedule: 'every 2h' };
  for (const entry of [null, { type: 'bot', item: { ...task, mission: task.prompt } },
    ...[{ botId: 'fab12345' }, { kind: 'health' }, { scope: 'daily-brief-read-only' },
      { scope: 'brief-follow-up-read-only' }, { lastStatus: 'running' }].map(extra => ({ type: 'task', item: { ...task, ...extra } }))]) {
    assert.doesNotMatch(markup(TaskEditor, { entry, owner, host }), /Create a specialist|Make this task a bot/);
  }
});

test('inbox starters preview the selected sources, saved coverage and editable instructions separately', () => {
  const mail = inboxDraft();
  const once = markup(TaskEditor, { initial: mail, owner, host });
  assert.match(once, /Check my inbox.*Include calendar.*Mail only.*Run once or repeat/s);
  assert.match(once, /<option value="once" selected="">Once/);
  assert.match(once, /Inbox check details.*Read only.*verifies mail only/s);
  assert.doesNotMatch(once, /and Calendar|Meeting prep|Notifications/);
  const daily = markup(TaskEditor, { initial: inboxDraft(true), owner, host });
  assert.match(daily, /Daily brief.*Outlook and Calendar.*Gmail and Calendar.*Run once or repeat/s);
  assert.match(daily, /<option value="daily" selected="">Every day/);
  assert.match(daily, /Daily brief details.*mail and calendar separately.*Meeting prep.*Notifications/s);
  const job = { id: 'abc12345', schedule: 'every 2h', scope: 'daily-brief-read-only', name: 'Custom',
    briefSource: 'google', requiredSources: ['mail'], prompt: 'Custom inbox procedure' };
  const saved = markup(TaskEditor, { entry: { type: 'task', item: job }, owner, host });
  assert.match(saved, /Mail only.*<option value="google" selected="">.*Custom inbox procedure/s);
  const report = text.replace('## Meeting prep\n- None\n', '');
  assert.match(markup(Briefing, { text: report, entry: job }), /Watch for a reply/);
  assert.equal(briefParts(report), null, 'unmarked reports keep the original section requirements');
});

test('Watch mail asks which kind first and keeps folder and task triggers in their own editor', () => {
  const chooser = markup(MailWatchChooser, { owner });
  assert.match(chooser, /aria-label="Watch mail".*This conversation.*New messages matching a filter/s);
  assert.doesNotMatch(chooser, /watch-mailbox|watch-fields|<form|<select|type="submit"/);
  const events = mailOnly => markup(EventTrigger, { owner: { ...owner, tasks: [] }, mailOnly, api: {} });
  const mail = events(true);
  assert.match(mail, /New messages matching a filter.*value="outlook".*value="gmail"/s);
  assert.doesNotMatch(mail, /value="file"|value="task"|Choose folder/);
  assert.match(mail, /<button type="submit"[^>]*disabled=""/);
  const other = events(false);
  assert.match(other, /New event trigger.*value="file".*value="task".*Choose folder/s);
  assert.doesNotMatch(other, /value="outlook"|value="gmail"/);
});

test('previews distinguish a bounded conversation from repeated alerts or tasks on new matches', () => {
  const preview = props => markup(MailWatchPreview, { account: 'team@example.org', minutes: 60, ...props });
  for (const [mode, notice] of [['reply', 'Alert on a reply'], ['deadline', 'Alert if still waiting'], ['both', 'Alert once']]) {
    const reply = preview({ mode, deadline: 'Friday at noon' });
    assert.match(reply, /team@example.org.*Every hour.*first reply or Friday at noon.*No model runs.*deadline stays fixed.*during the pause/s);
    assert.ok(reply.includes(notice), notice);
    assert.doesNotMatch(reply, /after each match|paused are skipped/);
  }
  const alert = preview({ minutes: 5 });
  assert.match(alert, /Every 5 minutes.*after each match.*No model runs.*paused are skipped.*between checks.*50 messages before filtering.*20 new matches/s);
  const task = preview({ run: true });
  assert.match(task, /Only new matches start a model task.*matching headers and message IDs/s);
  assert.doesNotMatch(task, /No model runs|deadline stays fixed/);
});

test('a changed mail watch announces one short line, never the whole preview (#1573)', () => {
  const watch = { account: 'team@example.org', minutes: 5, mode: 'reply', deadline: 'Friday', run: undefined };
  const change = fields => mailWatchChange(watch, { ...watch, ...fields });
  assert.equal(change({}), '');
  assert.equal(change({ minutes: 15 }), 'Checks every 15 minutes.');
  assert.equal(change({ minutes: 60 }), 'Checks every hour.');
  assert.equal(change({ mode: 'both' }), 'Alert once, whichever happens first.');
  assert.equal(change({ deadline: 'Monday' }), 'Ends by Monday.');
  assert.equal(change({ account: 'other@example.org' }), 'Watches other@example.org.');
  assert.equal(change({ run: true }), 'Starts a task on new matches.');
  const preview = markup(MailWatchPreview, { ...watch });
  assert.doesNotMatch(preview, /aria-live/);
  assert.match(preview, /<p class="sr-only" role="status"><\/p>/, 'nothing is announced when it opens');
});

test('the brief chooses the Gmail tab but cannot start a watch before a validated choice arrives', () => {
  const picker = markup(ReplyWatch, { owner, context: item.item, scheduler: host.scheduler });
  assert.match(picker, /aria-pressed="true">Gmail/);
  assert.match(picker, /aria-pressed="false">Outlook/);
  assert.match(picker, /<button type="submit"[^>]*disabled=""/);
  const watch = { provider: 'Gmail', deadline: Date.now(), checked: Date.now(), account: 'test@example.invalid', link: 'https://mail.google.com/mail/#all/abc' };
  assert.match(markup(WatchDetails, { watch }), /Open Gmail thread/);
  const job = { id: 'abc12345', watch, schedule: 'every 5m' };
  assert.match(markup(ScheduleFooter, { job }), /Cancel watch/);
  assert.match(markup(ScheduleFooter, { job: { ...job, watch: { ...watch, closed: 'Reply received' } } }), /Delete watch/);
});

test('local deadlines reject dates and times silently normalized by the system clock', t => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  for (const value of ['2027-03-14T02:15', '2027-02-30T09:00', 'invalid', '']) assert.ok(Number.isNaN(watchDeadline(value)));
  const valid = '2027-03-14T03:15';
  assert.equal(localWatchTime(new Date(watchDeadline(valid))), valid);
});
