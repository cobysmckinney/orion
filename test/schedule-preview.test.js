// The task editor's schedule preview: the next times (src/schedule-preview.js)
// and what the editor says around them (schedule-preview-view.js). Pure: no
// task runs, no model, nothing written.
process.env.TZ = 'America/New_York';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { upcomingRuns, clockChangeAt, NETWORK_WAIT_MINUTES, PREVIEW_RUNS } from '../src/schedule-preview.js';
import { parseSchedule } from '../src/schedule-spec.js';
import { previewTimes, previewFacts, previewStateText, CLOCK_NOTES, CLOCK_RULES } from '../src/desktop/renderer/schedule-preview-view.js';

import { BRIEF_SOURCES, briefingReview, suggestedSources, sourceChecks, readSourceStatus, sourceStatus } from '../src/desktop/renderer/schedule-sources.js';

const local = (...parts) => new Date(...parts).getTime();
const hours = (runs) => runs.map(({ at }) => { const date = new Date(at); return `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`; });
const fact = (facts, id) => facts.find(entry => entry.id === id);

test('the next three times of each kind of schedule, on the local clock', () => {
  const now = local(2027, 0, 4, 9, 0); // a Monday, 9:00
  assert.equal(PREVIEW_RUNS, 3);
  assert.deepEqual(hours(upcomingRuns('0 8 * * 1-5', { now })), ['1/5 8:00', '1/6 8:00', '1/7 8:00']);
  assert.deepEqual(hours(upcomingRuns('every 2h', { now })), ['1/4 11:00', '1/4 13:00', '1/4 15:00']);
  assert.deepEqual(hours(upcomingRuns('at 2027-01-09 07:30', { now })), ['1/9 7:30'], 'a one-time schedule has one time');
  assert.deepEqual(upcomingRuns('at 2026-01-09 07:30', { now }), [], 'a time in the past has none');
  assert.deepEqual(hours(upcomingRuns('0 8 * * 1-5', { now, first: local(2027, 0, 4, 8, 0) })), ['1/4 8:00', '1/5 8:00', '1/6 8:00'],
    'counted from a slot the task already has');
  assert.throws(() => upcomingRuns('whenever', { now }), /cron expression/);
});

test('an overdue slot catches up once and later times count from the current clock', () => {
  const now = local(2027, 0, 4, 9, 2);
  const first = local(2027, 0, 1, 8, 0);
  const item = { schedule: 'every 5m', nextRunAt: new Date(first).toISOString(), enabled: true };
  const { runs } = previewTimes(item.schedule, item, now);
  assert.deepEqual(hours(runs), ['1/1 8:00', '1/4 9:07', '1/4 9:12']);
  assert.match(runs[0].text, /^Due since /);
  assert.match(runs[0].note, /once/);
  assert.equal(runs[1].note, '');
  assert.deepEqual(hours(upcomingRuns('0 8 * * *', { now, first })), ['1/1 8:00', '1/5 8:00', '1/6 8:00']);
  assert.deepEqual(hours(upcomingRuns('at 2027-01-01 08:00', { now, first })), ['1/1 8:00']);
  const paused = { ...item, enabled: false, lastRunAt: new Date(first).toISOString() };
  assert.deepEqual(hours(previewTimes(item.schedule, paused, now).runs), ['1/4 9:03', '1/4 9:08', '1/4 9:13']);
});

test('clock changes: a skipped time, a repeated time, an interval that moves and a time that stays', () => {
  // 2027: clocks go forward on March 14 at 2:00 and back on November 7 at 2:00.
  const skipped = upcomingRuns('30 2 * * *', { now: local(2027, 2, 13, 12, 0) });
  assert.deepEqual(hours(skipped), ['3/14 3:00', '3/15 2:30', '3/16 2:30']);
  assert.deepEqual(skipped.map(run => run.clock), ['skipped', null, null]);
  const repeated = upcomingRuns('30 1 * * *', { now: local(2027, 10, 6, 12, 0) });
  assert.equal(repeated[0].clock, 'repeated', 'runs at the first 1:30 only');
  assert.equal(new Date(repeated[0].at).getTimezoneOffset(), 240);
  const daily = upcomingRuns('0 8 * * *', { now: local(2027, 2, 13, 9, 0) });
  assert.deepEqual(hours(daily), ['3/14 8:00', '3/15 8:00', '3/16 8:00']);
  assert.deepEqual(daily.map(run => run.clock), ['changed', null, null]);
  const interval = upcomingRuns('every 1d', { now: local(2027, 2, 13, 9, 0) });
  assert.deepEqual(hours(interval), ['3/14 10:00', '3/15 10:00', '3/16 10:00'], 'real time: 9:00 becomes 10:00');
  assert.equal(interval[0].clock, 'shifted');
  // Every hour runs in both passes of the repeated hour; neither is a note.
  assert.equal(clockChangeAt(parseSchedule('0 * * * *'), local(2027, 10, 7, 1, 0), local(2027, 10, 7, 0, 0)), null);
  const hourly = previewTimes('0 * * * *', null, local(2027, 10, 7, 0, 30)).runs;
  assert.deepEqual(hours(hourly), ['11/7 1:00', '11/7 1:00', '11/7 2:00']);
  assert.equal(hourly[1].at - hourly[0].at, 3_600_000);
  assert.match(CLOCK_RULES, /fixed time runs only the first time.*\* in the hour field run in both/);
});

test('a half-hour rollback marks just the fixed times that actually repeat', t => {
  const zone = process.env.TZ;
  t.after(() => { process.env.TZ = zone; });
  process.env.TZ = 'Australia/Lord_Howe';
  const now = local(2024, 3, 7, 0);
  const fixed = upcomingRuns('45 1 * * *', { now });
  assert.equal(fixed[0].clock, 'repeated');
  assert.equal(fixed[0].at, Date.UTC(2024, 3, 6, 14, 45));
  assert.equal(fixed[1].at, local(2024, 3, 8, 1, 45));
  assert.equal(upcomingRuns('at 2024-04-07 1:45', { now })[0].clock, 'repeated');
  assert.equal(upcomingRuns('15 1 * * *', { now })[0].clock, null);
  assert.equal(upcomingRuns('45 * * * *', { now: local(2024, 3, 7, 1) })[0].clock, null);
});

test('cron previews space actual starts across catch-up, small polling delays and a skipped hour', () => {
  const now = local(2027, 0, 4, 12, 4, 45);
  const first = local(2027, 0, 4, 12, 0);
  const cron = '*/5 * * * *';
  assert.deepEqual(hours(upcomingRuns(cron, { now, first })), ['1/4 12:00', '1/4 12:10', '1/4 12:15']);
  const late = first + 15_000;
  assert.equal(upcomingRuns(cron, { now: late, first })[1].at, late + 300_000);
  const gap = upcomingRuns('1 2,3 * * *', { now: local(2027, 2, 14, 1, 58) });
  assert.deepEqual(hours(gap), ['3/14 3:00', '3/15 2:01', '3/15 3:01']);
});

test('preview identifies a pending manual run, including one on a paused task or before a future one-off', () => {
  const now = local(2027, 0, 4, 12, 4, 45);
  const first = local(2027, 0, 4, 12, 0);
  const item = { enabled: true, schedule: 'every 1h', nextRunAt: new Date(first).toISOString(), runNow: true };
  const once = previewTimes('at 2027-01-05 15:00', item, now);
  assert.deepEqual(hours(once.runs), ['1/4 12:00', '1/5 15:00']);
  assert.match(once.runs[0].text, /Background run queued/);
  assert.deepEqual(previewTimes(null, item, now).runs, [once.runs[0]], 'switching a mission to On demand keeps Run once in background visible');
  const paused = previewTimes('every 2h', { ...item, pauseAfterRun: true }, now);
  assert.equal(paused.runs.length, 1);
  assert.match(paused.runs[0].note, /stays paused/);
  assert.match(previewTimes('at 2027-01-01 15:00', item, now).error, /future/);
  assert.match(previewStateText({ item: { enabled: false, completedOneOff: true, schedule: 'at 2027-01-01 15:00' },
    spec: 'every 1h' }), /turns this completed task back on/);
});

test('the editor keeps an existing slot and explains a schedule that cannot run', () => {
  const now = local(2027, 0, 4, 9, 0);
  const item = { schedule: '00 08 * * 1-5', nextRunAt: new Date(local(2027, 0, 4, 8, 0)).toISOString(), enabled: true };
  const kept = previewTimes('0 8 * * 1-5', item, now);
  assert.equal(kept.runs[0].at, local(2027, 0, 4, 8, 0), 'the same schedule in another spelling keeps its slot');
  assert.match(kept.runs[0].iso, /^2027-01-04T13:00:00/);
  assert.match(kept.runs[0].text, /Jan/);
  assert.equal(previewTimes('0 9 * * 1-5', item, now).runs[0].at, local(2027, 0, 5, 9, 0), 'a new schedule counts from now');
  assert.deepEqual(previewTimes('at 2026-01-09 07:30', null, now), { error: 'Choose a date and time in the future.' });
  assert.match(previewTimes('every 1m', null, now).error, /at least 5 minutes/);
  assert.deepEqual(previewTimes(null, null, now), { runs: [] });
  assert.equal(previewTimes('30 2 * * *', null, local(2027, 2, 13, 12, 0)).runs[0].note, CLOCK_NOTES.skipped);
  assert.equal(previewStateText({ item: { schedule: 'every 2h', enabled: false } }).startsWith('This schedule is paused'), true);
  assert.match(previewStateText({ item: { schedule: null, enabled: false }, spec: 'every 2h' }), /schedule is paused/);
  assert.match(previewStateText({ scheduler: { runsDisabled: true } }), /administrator/);
  assert.match(previewStateText({ scheduler: { enabled: false } }), /turned off in Settings/);
  assert.equal(previewStateText({ item, scheduler: { enabled: true } }), '');
});

test('the shared timing details retain approvals, missed times and clock changes without assuming any sources', () => {
  const facts = previewFacts({ approvalMode: 'auto', scheduler: { running: true, here: true, enabled: true }, background: { enabled: true } });
  assert.deepEqual(facts.map(entry => entry.id), ['approvals', 'missed', 'clock']);
  assert.match(fact(facts, 'approvals').text, /In chat, you can answer.*Run once in background or a scheduled run.*skipped and reported/);
  assert.match(fact(facts, 'approvals').text, /Routine changes can run automatically/);
  assert.doesNotMatch(fact(facts, 'approvals').text, /paused|skipped “|Ask rule/);
  const paused = previewFacts({ item: { enabled: false, schedule: 'every 1h' } });
  assert.match(fact(paused, 'approvals').text, /Running once leaves the schedule paused/);
  assert.match(fact(facts, 'missed').text, /while Gizmo is closed/);
  assert.match(fact(facts, 'missed').text, new RegExp(`${NETWORK_WAIT_MINUTES} minutes`));
  assert.match(fact(facts, 'clock').text, /daylight saving/);
  const bounded = previewFacts({ lastDay: '2027-03-12' });
  assert.match(fact(bounded, 'missed').text, /only through Last day.*Review missed items/);
  const headless = previewFacts({ approvalMode: 'ask', scheduler: { running: true, here: false, role: 'background' }, background: { enabled: false } });
  assert.match(fact(headless, 'approvals').text, /skipped and reported.*Changes need prior permission/);
  assert.match(fact(headless, 'missed').text, /only while Gizmo is open/);
  const direct = previewFacts({ direct: true });
  assert.match(fact(direct, 'approvals').text, /without a model/);
  assert.doesNotMatch(fact(direct, 'missed').text, /network/);
  assert.match(fact(previewFacts({ scheduler: { blocked: true } }), 'missed').tone, /warning/);
});

const owner = { id: 'aaaaaaaa', name: 'Research', computer: { ownBrowser: true } };
const desktop = { running: true, here: true, enabled: true };
const headless = { ...desktop, role: 'background', here: false };
const view = (status, id, scheduler = desktop, bot = owner) => sourceStatus(id, { owner: bot, status, scheduler });
const preview = (api, ids) => readSourceStatus(api, sourceChecks(ids), owner.id, null);

function fixture(t) {
  const google = { account: 'inbox@example.invalid', granted: ['gmail'], scheduled: false, botIds: [owner.id] };
  const slack = { account: 'Team', scheduled: true };
  const microsoft = { signedIn: true, saved: true, account: { username: 'work@example.invalid', permissions: ['Calendars.Read'] } };
  const local = { limits: {}, folder: 'D:\\work' };
  const directory = { apps: [{ id: 'google', connection: google }, { id: 'slack', connection: slack }] };
  const apps = { status: t.mock.fn(async () => structuredClone(directory)), refresh: t.mock.fn(), scheduled: t.mock.fn(), botAccess: t.mock.fn(), connect: t.mock.fn() };
  const connections = { apps, status: t.mock.fn(async () => structuredClone({ microsoft })), refresh: t.mock.fn() };
  const bots = { taskSources: t.mock.fn(async () => structuredClone(local)), openFolder: t.mock.fn() };
  const api = { connections, bots, createScheduledTask: t.mock.fn(), scheduleAction: t.mock.fn() };
  t.after(() => {
    for (const call of [apps.refresh, apps.scheduled, apps.botAccess, apps.connect, connections.refresh, bots.openFolder, api.createScheduledTask, api.scheduleAction]) {
      assert.equal(call.mock.callCount(), 0, 'preview can only read status');
    }
  });
  return { api, apps, google, slack, microsoft, local, directory };
}

test('only named sources are suggested, including the mixed account starters and specialists', () => {
  assert.deepEqual(suggestedSources('Check my calendar and inbox, then prepare for today.'), []);
  assert.deepEqual(suggestedSources('Send the box to the linear team. Render the chart.'), []);
  assert.deepEqual(suggestedSources('Check Gmail and Outlook Calendar for decisions and meetings today.'), ['gmail', 'outlook-calendar']);
  assert.deepEqual(suggestedSources('Check Outlook and Google Calendar for decisions.'), ['calendar', 'outlook']);
  assert.deepEqual(suggestedSources('Open Google Sheets, Google Drive and Slack.'), ['drive', 'sheets', 'slack']);
  assert.deepEqual(suggestedSources('Read my working folder and visit the company website.'), ['browser', 'folder']);
  assert.deepEqual(suggestedSources('Read https://mail.google.com/mail/u/0/#inbox/1'), ['gmail']);
});

test('a Gmail-only connection changes from chat-only to schedulable by changing only the saved flag', async t => {
  const { api, google, apps } = fixture(t);
  const ids = suggestedSources('Summarize my Gmail inbox.');
  assert.deepEqual(ids, ['gmail']);
  const before = await preview(api, ids);
  assert.equal(view(before, 'gmail').status, 'Available now');
  assert.match(view(before, 'gmail').detail, /Chat only/);
  google.scheduled = true;
  const after = await preview(api, ids);
  assert.equal(view(after, 'gmail').status, 'Available on schedule');
  for (const status of [before, after]) assert.doesNotMatch(view(status, 'gmail').detail, /Calendar|Microsoft/);
  assert.equal(apps.status.mock.callCount(), 2);
  assert.equal(api.connections.status.mock.callCount(), 0);
  assert.deepEqual(api.bots.taskSources.mock.calls[0].arguments, [owner.id, null, false]);
  assert.deepEqual(BRIEF_SOURCES.google.map(id => view(after, id).status), ['Available on schedule', 'Needs setup']);
  assert.match(view(after, 'calendar').detail, /select Calendar/);
});

test('scope, owner, stale sign-in, scheduled switch, approval rules and admin blocks are independent', async t => {
  const { api, google, directory, local, slack } = fixture(t);
  const read = async () => view(await preview(api, ['gmail']), 'gmail');
  google.scheduled = true;
  google.botIds = ['main'];
  assert.equal((await read()).status, 'Needs setup');
  assert.doesNotMatch((await read()).detail, /@/);
  google.botIds = [];
  assert.equal((await read()).status, 'Needs setup');
  google.botIds = null;
  google.session = true;
  assert.equal((await read()).status, 'Available now');
  google.session = false;
  google.removing = true;
  assert.equal((await read()).status, 'Needs setup');
  google.removing = false;
  google.granted = ['calendar'];
  assert.match((await read()).detail, /select Gmail/);
  google.granted = ['gmail'];
  directory.apps[0].problem = 'Check the account.';
  assert.equal((await read()).status, 'Needs setup');
  delete directory.apps[0].problem;
  local.limits.app_read = 'deny';
  assert.equal((await read()).status, 'Needs setup');
  local.limits.app_read = 'ask';
  assert.equal((await read()).status, 'Available now');
  delete local.limits.app_read;
  assert.equal(view(await preview(api, ['gmail']), 'gmail', { runsDisabled: true }).status, 'Available now');
  assert.equal(view(await preview(api, ['slack']), 'slack').status, 'Available on schedule');
  slack.scheduled = false;
  assert.equal(view(await preview(api, ['slack']), 'slack').status, 'Available now');
  api.connections.apps.status.mock.mockImplementation(async () => { throw new Error('not public'); });
  assert.deepEqual(await read(), { status: 'Needs setup', detail: 'Account status unavailable.' });
});

test('Morning briefing setup is ready only when this bot can read both sources on schedule', async t => {
  const { api, google, microsoft, local, directory } = fixture(t);
  const review = async (source, scheduler = desktop) => briefingReview(source,
    { owner, scheduler, status: await preview(api, BRIEF_SOURCES[source]) });
  google.scheduled = true;
  assert.match((await review('google')).warning, /select Calendar/);
  google.granted = ['gmail', 'calendar'];
  assert.ok((await review('google')).identity);
  const blocked = async (pattern, source, scheduler) => {
    const { identity, warning } = await review(source ?? 'google', scheduler);
    assert.equal(identity, undefined, 'nothing to confirm');
    assert.match(warning, pattern);
  };
  google.botIds = ['main'];
  await blocked(/Research doesn’t have access/);
  google.botIds = [owner.id];
  directory.apps[0].problem = 'Check the account.';
  await blocked(/Check the connection/);
  delete directory.apps[0].problem;
  for (const tool of ['apps_list', 'app_read']) for (const [limit, pattern] of [['deny', /rule blocks/], ['ask', /Requires approval/]]) {
    local.limits = { [tool]: limit };
    await blocked(pattern);
  }
  local.limits = {};
  await blocked(/disabled or blocked/, 'google', { enabled: false });
  await blocked(/read access to mail/, 'microsoft');
  microsoft.account.permissions = ['Mail.Read', 'Calendars.Read'];
  assert.ok((await review('microsoft')).identity);
  local.limits = { graph_request: 'ask' };
  await blocked(/Requires approval/, 'microsoft');
  assert.match(briefingReview('other', { owner, status: { local } }).warning, /saved account/);
});

test('mixed sources check only the requested scopes and keep mail independent from a missing browser', async t => {
  const { api, apps, google, microsoft } = fixture(t);
  google.scheduled = true;
  const ids = suggestedSources('Check Gmail and Outlook Calendar, then open a website.');
  const status = await preview(api, ids);
  assert.deepEqual(ids.map(id => view(status, id, headless).status), ['Available on schedule', 'Available on schedule', 'Needs setup']);
  assert.equal(apps.status.mock.callCount(), 1);
  assert.equal(api.connections.status.mock.callCount(), 1);
  assert.match(view(status, 'outlook').detail, /read access to mail/);
  assert.match(view(status, 'browser', headless).detail, /background scheduler has no browser.*Research’s own browser profile.*separate/);
  assert.match(view(status, 'browser', { ...headless, role: 'terminal' }).detail, /terminal has no browser/);
  assert.match(view(status, 'browser', desktop, { id: 'main' }).detail, /shared browser profile/);
  assert.equal(view(status, 'browser', desktop).status, 'Available on schedule');
  assert.match(view(status, 'browser', desktop).detail, /sign-ins aren’t checked/);
  microsoft.saved = false;
  const temp = await preview(api, BRIEF_SOURCES.microsoft);
  assert.equal(view(temp, 'outlook-calendar').status, 'Available now');
  assert.equal(view(temp, 'outlook').status, 'Needs setup');
  assert.equal(apps.status.mock.callCount(), 1);
  microsoft.signedIn = false;
  assert.equal(view(await preview(api, ['outlook']), 'outlook').status, 'Needs setup');
});

test('folders use the host’s owner and task check, with no account access and no folder launch', async t => {
  const { api, apps, local } = fixture(t);
  const checks = sourceChecks(['folder']);
  const status = await readSourceStatus(api, checks, null, 'aaaa1111');
  assert.deepEqual(api.bots.taskSources.mock.calls[0].arguments, [null, 'aaaa1111', true]);
  assert.equal(view(status, 'folder').detail, local.folder);
  local.unavailable = true;
  assert.equal(view(await preview(api, ['folder']), 'folder').status, 'Needs setup');
  api.bots.taskSources.mock.mockImplementation(() => { throw new Error('stale'); });
  assert.equal(view(await preview(api, ['folder']), 'folder').status, 'Needs setup');
  assert.equal(apps.status.mock.callCount(), 0);
  assert.equal(api.connections.status.mock.callCount(), 0);
});

test('the preview keeps Run once in background in the task row', () => {
  assert.match(readFileSync(new URL('../src/desktop/renderer/main.jsx', import.meta.url), 'utf8'), /import '\.\/schedule-preview\.css';/);
  const parts = readFileSync(new URL('../src/desktop/renderer/ScheduleParts.jsx', import.meta.url), 'utf8');
  assert.match(parts, /onAction\(id, 'run'\)/, 'Run once in background is still offered');
});
