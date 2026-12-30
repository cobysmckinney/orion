// Use the app transport, account locks and refresh code with a disposable
// vault and mailbox. No real sign-in, network, model or notifications.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { agentFixture, removeTree } from './helpers/fixture-home.js';

agentFixture('gmail-watch');
const { CONFIG_DIR, SCHEDULE_PATH } = await import('../src/constants.js');
const { readTunables, saveConfigAsync } = await import('../src/config.js');
const { createAppService } = await import('../src/apps/service.js');
const { createAppAccounts } = await import('../src/apps/accounts.js');
const { GOOGLE_APP, googleAccess } = await import('../src/apps/google.js');
const { appRequest } = await import('../src/apps/request.js');
const { gmailInbox, gmailPicker, checkGmail } = await import('../src/apps/gmail-watch.js');
const { createAppsFeature } = await import('../src/features/apps.js');
const { addJob, findJob, readJobs, listScheduledTasksTool, setJobEnabled, queueJobRun, updateJob, updateJobs,
  checkScheduleImport, cancelScheduledTaskTool } = await import('../src/schedule.js');
const { createBot, recentRuns, deleteBot } = await import('../src/bots.js');
const { runDirectJobHere, runJobHere, startScheduler, removeScheduledJob } = await import('../src/scheduler.js');
const { LOCK_PATH } = await import('../src/scheduler-lock.js');
const { diagnosticEvents } = await import('../src/diagnostics.js');
const { armEventTask, eventDefinition, eventView, resumeEventTask } = await import('../src/event-triggers.js');
const { eventTarget } = await import('../src/event-sources.js');
const { listRunStems } = await import('../src/run-records.js');
const { reviewList } = await import('../src/desktop/run-review.js');
const { scheduleView } = await import('../src/desktop/data.js');
const { addApprovalRule } = await import('../src/approvals.js');
const { methodForChannel } = await import('../src/desktop/ipc/index.js');
const { checkArguments } = await import('../src/desktop/ipc/contract.js');
const { briefMailbox } = await import('../src/desktop/renderer/briefing.js');

beforeEach(() => removeTree(CONFIG_DIR));
const minute = 60000;
const title = 'New invoice';
const threadId = 'private-thread';
const address = 'me.user@gmail.com';
const secret = 'private-credential-fixture';
const gmailLink = 'https://mail.google.com/mail/#all/' + threadId;
const message = (id, time, from = 'Sales <sales@example.org>', labels = ['INBOX']) => ({
  id, threadId, internalDate: String(time), labelIds: labels,
  payload: { headers: [{ name: 'From', value: from }, { name: 'Subject', value: title }] },
});

async function mailbox({ remember = true, scheduled = true, granted = ['gmail'] } = {}) {
  const start = Date.now();
  const secrets = new Map();
  const vault = { get: name => secrets.get(name), put: (name, value) => secrets.set(name, value), remove: name => secrets.delete(name) };
  const accounts = createAppAccounts({ vault });
  const credential = { clientId: 'test.apps.googleusercontent.com', clientSecret: 'test-client-secret', accessToken: secret,
    refreshToken: '1//test-offline', granted, expiresAt: start + 3600000 };
  const connect = () => accounts.connect('google', credential, address, { remember, scheduled });
  const expire = () => accounts.rotate(accounts.current('google'), { ...credential, expiresAt: 0 });
  await connect();
  const box = { accounts, connect, expire, start, now: start, messages: [message('original', start - minute)], calls: [], notices: [] };
  async function fetchImpl(url, options) {
    const parsed = new URL(url);
    const path = parsed.pathname.split('/');
    box.calls.push({ url: parsed, options });
    await box.beforeResponse?.();
    if (url === 'https://oauth2.googleapis.com/token') return box.tokenResponse();
    const failure = typeof box.failure === 'function' ? box.failure(parsed) : box.failure;
    const status = failure ?? (path.at(-2) === 'messages' && box.metadataFailure?.[path.at(-1)]);
    if (status) return Response.json({ error: { message: 'private failure details' } }, { status });
    if (path.at(-1) === 'messages') {
      return Response.json({ messages: box.listed ?? box.messages.map(({ id, threadId }) => ({ id, threadId })), ...box.listExtra });
    }
    if (path.at(-2) === 'messages') return Response.json(box.messages.find(row => row.id === path.at(-1)) ?? null);
    if (path.at(-2) !== 'threads' || path.at(-1) !== threadId) throw new Error('wrong endpoint');
    return Response.json({ id: threadId, messages: box.messages.filter(row => row.threadId === threadId), ...box.extra });
  }
  const service = (reader = createAppAccounts({ vault })) => createAppService({ accounts: reader, catalog: [GOOGLE_APP],
    fetchImpl, googleAccess: box.rotate ? async previous => ({ ...previous, ...box.rotate }) : googleAccess });
  box.reader = createAppAccounts({ vault });
  box.service = service(box.reader);
  const now = () => box.now;
  const picker = gmailPicker({ service: box.service, now });
  async function create({ mode = 'reply', botId = null, until = 62 } = {}) {
    const { rows } = await picker.threads(title, '', botId);
    return picker.watch(rows[0].choice, botId, mode, 5, start + until * minute);
  }
  const run = (id, elapsed, snapshot = findJob(id), extra = {}) => {
    box.now = start + elapsed * minute;
    return runDirectJobHere(snapshot, { kind: { run: job => checkGmail(job, { service: service(), now, ...extra }) },
      notify: notice => box.notices.push(notice) });
  };
  return Object.assign(box, { picker, create, run });
}

function conversations(box, count) {
  box.messages = Array.from({ length: count }, (_, i) => ({
    ...message('m' + (i + 1), box.start), threadId: 't' + (i + 1),
  }));
}

for (const source of ['picker', 'Inbox']) {
  test('the Gmail ' + source + ' checks the saved account once per GET and again before returning', async t => {
    const box = await mailbox();
    conversations(box, 20);
    const current = t.mock.method(box.reader, 'current').mock;
    const load = t.mock.method(box.reader, 'load').mock;
    const guard = t.mock.fn();
    const checks = [];
    box.beforeResponse = () => checks.push(current.callCount());
    const rows = source === 'picker' ? (await box.picker.threads()).rows
      : await gmailInbox(null, { service: box.service, guard }).read(0);
    assert.equal(rows.length, 20);
    assert.equal(load.callCount(), 1);
    assert.deepEqual(box.calls.map(call => call.options.method), Array(21).fill('GET'));
    // Bind the mailbox, open the connection and check on each side of the credential load.
    assert.equal(current.callCount(), 4 + box.calls.length + 1);
    assert.deepEqual(checks, box.calls.map((_, index) => 5 + index));
    if (source === 'Inbox') assert.equal(guard.mock.callCount(), current.callCount());
  });
}

for (const last of [4, 5]) {
  test('a reconnect during Gmail metadata response ' + last + ' stops the picker even at the end of a list', async () => {
    const box = await mailbox();
    conversations(box, 5);
    box.beforeResponse = async () => {
      if (!box.calls.at(-1).url.pathname.endsWith('/m' + last)) return;
      await box.accounts.disconnect('google');
      await box.connect();
    };
    await assert.rejects(box.picker.threads(), /sign-in changed/);
    assert.equal(box.calls.length, 1 + last, 'no further batch starts after reconnecting');
  });
}

test('Gmail keeps the same mailbox through key rotation but rechecks the grant between batches', async () => {
  const box = await mailbox();
  conversations(box, 5);
  const inbox = gmailInbox(null, { service: box.service });
  const before = box.accounts.current('google');
  const credential = await box.accounts.load(before);
  box.beforeResponse = async () => {
    if (box.calls.at(-1).url.pathname.endsWith('/m4')) await box.accounts.rotate(before, credential);
  };
  assert.equal((await box.picker.threads()).rows.length, 5);
  const rotated = box.accounts.current('google');
  assert.equal(rotated.ref, before.ref);
  assert.notEqual(rotated.keyRef, before.keyRef);
  box.beforeResponse = async () => {
    if (box.calls.at(-1).url.pathname.endsWith('/m4')) await box.accounts.rotate(rotated, { ...credential, granted: ['drive'] });
  };
  await assert.rejects(inbox.read(0), { reason: 'permissions' });
  assert.match(box.calls.at(-1).url.pathname, /\/m4$/);
});

test('the picker issues expiring opaque choices and uses a brief link only to highlight a fresh result', async () => {
  const box = await mailbox();
  const { provider, hint } = briefMailbox('See [quote](' + gmailLink + ')');
  assert.equal(provider, 'gmail');
  const view = await box.picker.threads('Cost "or:drive"', hint);
  assert.equal(view.rows.length, 1);
  assert.equal(view.rows[0].title, title);
  assert.equal(view.suggested, view.rows[0].choice);
  assert.equal(view.account, address);
  assert.doesNotMatch(JSON.stringify(view), /private-thread|original|private-credential|keyRef|accessToken/);
  assert.equal(box.calls[0].url.searchParams.get('q'), 'subject:"Cost  or:drive"');
  assert.equal(briefMailbox(gmailLink + ' https://mail.google.com/mail/#all/second').hint, '');
  for (const input of ['https://mail.google.com.evil.org/mail/#all/private-thread',
    'https://mail.google.com/mail/#all/unlisted', gmailLink + '?id=private-thread']) {
    assert.equal((await box.picker.threads('', input)).suggested, undefined);
  }
  assert.ok(box.calls.every(({ url }) => !url.href.includes('unlisted') && !url.href.includes('evil.org')));
  const save = choice => box.picker.watch(choice, null, 'reply', 5, box.now + 30 * minute);
  await assert.rejects(save(threadId), /choose a conversation/);
  await assert.rejects(save(gmailLink), /choose a conversation/);
  await assert.rejects(box.picker.watch(view.suggested, null, 'reply', 7, box.now + minute), /interval/);
  box.now += 11 * minute;
  await assert.rejects(save(view.suggested), /choose a conversation/);
  assert.deepEqual(readJobs(), []);
});

test('the Gmail picker skips bad candidates across batches and checks the whole selected thread before saving', async () => {
  const box = await mailbox();
  const duplicate = message('ambiguous', box.start);
  duplicate.payload.headers.push({ name: 'SUBJECT', value: 'private duplicate' });
  box.messages = [message('gone', box.start), message('broken', box.start, 'private invalid sender'),
    duplicate, message('draft', box.start, address, ['DRAFT']), message('later', box.start)];
  box.metadataFailure = { gone: 404 };
  const view = await box.picker.threads('', gmailLink);
  assert.deepEqual(box.calls.map(({ url }) => url.pathname.split('/').at(-1)),
    ['messages', 'gone', 'broken', 'ambiguous', 'draft', 'later']);
  assert.match(view.warning, /incomplete/);
  assert.equal(view.rows.length, 1);
  assert.equal(view.suggested, view.rows[0].choice);
  assert.equal(view.rows[0].title, title);
  assert.doesNotMatch(JSON.stringify(view), /private|ambiguous|later/);
  const save = () => box.picker.watch(view.suggested, null, 'reply', 5, box.start + 60 * minute);
  await assert.rejects(save(), /whole Gmail thread/);
  box.messages = [message('original', box.start)];
  await assert.rejects(save(), /whole Gmail thread/);
  assert.deepEqual(readJobs(), []);
  box.messages.push(message('later', box.start));
  const saved = await save();
  assert.equal(saved.gmail.baseline.length, 2);
  assert.equal(saved.gmail.id, threadId);
  assert.equal(box.calls.filter(({ url }) => url.pathname.endsWith('/threads/' + threadId)).length, 3);
});

test('only picker results may omit a missing, mismatched or malformed Gmail message', async () => {
  const box = await mailbox();
  const inbox = gmailInbox(null, { service: box.service });
  box.metadataFailure = { original: 404 };
  const unavailable = await box.picker.threads();
  assert.deepEqual(unavailable.rows, []);
  assert.match(unavailable.warning, /incomplete/);
  await assert.rejects(inbox.read(0), { reason: 'missing' });
  box.metadataFailure = null;
  box.listed = [{ id: 'bad/id', threadId }, { id: 'original', threadId: 'unrelated' }];
  const mismatched = await box.picker.threads();
  assert.deepEqual(mismatched.rows, []);
  assert.match(mismatched.warning, /incomplete/);
  assert.equal(box.calls.some(({ url }) => url.pathname.includes('bad/id')), false);
  await assert.rejects(inbox.read(0), { reason: 'incomplete' });
  box.listed = [{ id: 'empty', threadId }, { id: 'original', threadId }];
  const partial = await box.picker.threads();
  assert.equal(partial.rows.length, 1, 'a null metadata response leaves the other message available');
  assert.match(partial.warning, /incomplete/);
  box.listed = null;
  box.messages[0].payload.headers.push({ name: 'Subject', value: 'other' });
  await assert.rejects(inbox.read(0), /whole Gmail thread/);
  box.messages = [message('draft', box.start, address, ['DRAFT'])];
  assert.deepEqual(await box.picker.threads(), { account: address, rows: [] });
});

test('Gmail list failures allow a fresh subject search without turning access failures into partial results', async () => {
  const box = await mailbox();
  box.failure = 503;
  const view = await box.picker.threads('', gmailLink);
  assert.deepEqual(view.rows, []);
  assert.equal(view.suggested, undefined);
  assert.match(view.warning, /temporarily unavailable/);
  assert.doesNotMatch(JSON.stringify(view), /private|Settings/);
  box.failure = null;
  const found = await box.picker.threads(title);
  assert.equal(box.calls[1].url.searchParams.get('q'), 'subject:"New invoice"');
  assert.equal(found.warning, undefined);
  assert.equal(found.rows.length, 1);
  box.messages.push(message('second', box.start));
  box.metadataFailure = { second: 429 };
  const limited = await box.picker.threads();
  assert.match(limited.warning, /limiting requests/);
  assert.deepEqual(limited.rows, []);
  for (const status of [401, 403]) {
    box.metadataFailure = { second: status };
    await assert.rejects(box.picker.threads(), /Settings → Accounts/);
  }
  box.failure = 503;
  box.beforeResponse = () => box.service.disconnect('google');
  await assert.rejects(box.picker.threads(), /Connect Google Workspace/);
});

test('the IPC contract rejects out-of-range or invalid watch inputs before selection', () => {
  const check = (...args) => checkArguments(methodForChannel('gmail-watch'), args);
  for (const args of [['abc', 'invalid', 'reply', 5, 1], ['', null, 'reply', 5, 1],
    ['abc', null, 'send', 5, 1], ['abc', null, 'reply', 6, 1], ['abc', null, 'reply', 5, -1]]) {
    assert.throws(() => check(...args), /Invalid Gmail/);
  }
  assert.throws(() => checkArguments(methodForChannel('gmail-threads'), ['', 'a'.repeat(2049)]), /Invalid Gmail/);
});

test('a saved Gmail grant and scheduled reads are required before any picker read or credential refresh', async () => {
  for (const options of [{ remember: false, scheduled: false }, { scheduled: false }, { granted: ['drive'] }]) {
    removeTree(CONFIG_DIR);
    const box = await mailbox(options);
    await assert.rejects(box.picker.threads(), /Gmail|scheduled reads/);
    assert.equal(box.calls.length, 0);
  }
});

test('the initial snapshot must contain the chosen message, and a choice works only once', async () => {
  const box = await mailbox();
  const { rows } = await box.picker.threads();
  const save = () => box.picker.watch(rows[0].choice, null, 'deadline', 15, box.start + 90 * minute);
  box.messages = [message('replacement', box.start)];
  await assert.rejects(save(), /whole Gmail thread/);
  assert.deepEqual(readJobs(), []);
  box.messages.push(message('original', box.start - minute));
  const results = await Promise.allSettled([save(), save()]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(readJobs().length, 1);
  assert.equal(readJobs()[0].gmail.baseline.length, 2);
  await assert.rejects(save(), /choose a conversation/);
});

// A 6.4 edit rewrites just { jobs }, retaining per-job fields. A
// matching private backup can recover a paused watch, never a grant to
// check the mailbox or an excuse to restore explicitly removed work.
test('after an older schedule edit only the matching watch returns, paused under its original owner', async () => {
  const box = await mailbox();
  const bot = createBot({ name: 'Mailer', mission: 'Check reports.' });
  const job = await box.create({ botId: bot.id });
  const before = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8'));
  assert.doesNotMatch(JSON.stringify(before.jobs), /private-thread|@gmail|New invoice|original|baseline|keyRef/);
  const jobs = before.jobs.map(profile => ({ ...profile, name: 'Renamed' }));
  writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs }));
  const restored = findJob(job.id);
  assert.equal(findJob(bot.id).name, 'Renamed');
  assert.equal(restored.ownerBotId, bot.id);
  assert.equal(restored.enabled, false);
  assert.equal(restored.next_run_at, null);
  assert.notEqual(restored.watch_revision, job.watch_revision);
  assert.equal(scheduleView().jobs[0].recoveredPaused, true);
  assert.equal(findJob(job.id).watch_revision, restored.watch_revision);
  assert.equal(JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8')).gmailWatches[0].enabled, false);
  setJobEnabled(job.id, true);
  assert.equal(findJob(job.id).enabled, true);
  assert.equal(scheduleView().jobs[0].recoveredPaused, undefined);
  assert.equal(readJobs().filter(item => item.id === job.id).length, 1);
  removeScheduledJob(job.id);
  assert.equal(findJob(job.id), null);
  writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs }));
  assert.equal(findJob(job.id), null, 'a stale reference cannot revive a cancelled watch');
});

test('a previous damaged schedule cannot hide another interruption, even after dismissal', async () => {
  const { scheduleFileNoticeText, scheduleFileNoticeDismissed, dismissScheduleFileNotice } =
    await import('../src/desktop/renderer/schedule-view.js');
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const box = await mailbox();
  const job = await box.create();
  const { jobs } = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8'));
  writeFileSync(SCHEDULE_PATH, 'damaged');
  assert.equal(findJob(job.id).enabled, true);
  const damaged = scheduleView().scheduler.fileNotice;
  assert.match(scheduleFileNoticeText(damaged), /damaged file/);
  dismissScheduleFileNotice(damaged, storage);
  writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs }));
  assert.equal(findJob(job.id), null);
  const notice = scheduleView().scheduler.fileNotice;
  assert.equal(scheduleFileNoticeDismissed(notice, storage), false);
  assert.match(scheduleFileNoticeText(notice), /recreate/);
  assert.deepEqual(notice.damage, damaged);
  dismissScheduleFileNotice(notice, storage);
  assert.ok(scheduleFileNoticeDismissed(scheduleView().scheduler.fileNotice, storage));
  assert.ok(scheduleFileNoticeDismissed(damaged, storage), 'the two decisions remain independent');
});

test('an older edit without a common profile warns about a gap and cannot restart monitoring', async () => {
  const box = await mailbox();
  const job = await box.create();
  const { jobs } = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8'));
  assert.deepEqual(jobs, []);
  writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs }));
  assert.equal(findJob(job.id), null);
  const notice = scheduleView().scheduler.fileNotice;
  const { scheduleFileNoticeText } = await import('../src/desktop/renderer/schedule-view.js');
  assert.match(scheduleFileNoticeText(notice), /recreate/);
  assert.equal(scheduleView().scheduler.fileNotice.kept, notice.kept);
  assert.equal(readJobs().length, 0);
});

test('a different owner, missing reference or obsolete backup cannot supply a reply watch', async () => {
  for (const kind of ['other', 'missing', 'obsolete', 'deleted', 'moved', 'running', 'duplicate']) {
    removeTree(CONFIG_DIR);
    const box = await mailbox();
    const bot = createBot({ name: 'Mailer', mission: 'Check reports.' });
    const job = await box.create({ botId: bot.id });
    const first = readFileSync(SCHEDULE_PATH, 'utf8');
    setJobEnabled(job.id, false);
    const { jobs } = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8'));
    if (kind === 'missing') delete jobs[0].schedule_ref;
    if (kind === 'moved') jobs[0].workspace += '-elsewhere';
    if (kind === 'duplicate') jobs.push({ ...jobs[0] });
    if (kind === 'running') {
      const snapshot = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8'));
      snapshot.gmailWatches[0].last_status = 'running';
      writeFileSync(SCHEDULE_PATH + '.bak', JSON.stringify(snapshot));
    }
    if (kind === 'other') jobs[0].id = 'fafafafa';
    if (kind === 'deleted') jobs.splice(0);
    if (kind === 'obsolete') writeFileSync(SCHEDULE_PATH + '.bak', first);
    writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs }));
    assert.equal(findJob(job.id), null, kind);
    assert.equal(findJob(job.id), null, kind + ' after another read');
    const { scheduler } = scheduleView();
    assert.equal(scheduler.fileNotice?.interrupted, true, kind);
    assert.doesNotMatch(JSON.stringify(scheduler.fileNotice), /private-thread|@gmail|New invoice|original|baseline|keyRef/);
  }
});

test('the stored watch is isolated from older schedulers and checks only Gmail headers after restart', async () => {
  const box = await mailbox();
  const bot = createBot({ name: 'Helper', mission: 'Read messages.' });
  const job = await box.create({ botId: bot.id });
  const saved = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8'));
  assert.equal(saved.jobs.length, 1);
  assert.equal(saved.jobs[0].bot_tasks, undefined);
  assert.equal(saved.gmailWatches[0].ownerBotId, bot.id);
  assert.throws(() => checkScheduleImport(JSON.stringify({ jobs: [], gmailWatches: [null] })));
  assert.throws(() => checkScheduleImport(JSON.stringify({ ...saved, outlookWatches: [saved.gmailWatches[0]] })));
  assert.doesNotMatch(JSON.stringify(saved), /private-credential|original|sales@example/);
  assert.doesNotMatch(JSON.stringify(listScheduledTasksTool()), /private-thread|@gmail|New invoice|original/);
  const desktop = scheduleView().jobs[0];
  assert.equal(desktop.name, 'Gmail · ' + title);
  assert.equal(desktop.watch.account, address);
  assert.equal(desktop.watch.link, gmailLink);
  assert.doesNotMatch(JSON.stringify(desktop), /private-credential|original|baseline|keyRef|"ref":/);
  assert.equal((await box.service.read({ app: 'google', action: 'gmailHeaders' })).reason, 'invalid');
  assert.throws(() => updateJob(job.id, { prompt: 'do this instead' }), /new watch/);
  assert.throws(() => queueJobRun(job.id), /automatically/);
  const alias = message('forward', box.start + 2);
  alias.payload.headers.push({ name: 'Sender', value: 'Me <meuser+shop@googlemail.com>' });
  box.messages.push(message('old', box.start - 1), message('mine', box.start + 2, 'ME.USER@gmail.com'),
    message('sent', box.start + 3, 'alias@example.org', ['SENT']), message('draft', box.start + 4, '', ['DRAFT']), alias);
  box.rotate = { accessToken: 'rotated-fixture-secret' };
  assert.deepEqual(await box.run(job.id, 5), { outcome: 'Finished', quiet: true });
  box.rotate = null;
  assert.equal(findJob(job.id).gmail.checked, box.start + 5 * minute);
  assert.deepEqual(listRunStems(job.id), []);
  assert.deepEqual(box.notices, []);
  const stale = findJob(job.id);
  box.messages.push(message('new-reply', box.now + 1));
  const match = await box.run(job.id, 10);
  assert.equal(match.outcome, 'Finished');
  assert.match(match.reply, /incoming reply arrived/);
  assert.ok(match.reply.includes(gmailLink));
  assert.equal((await box.run(job.id, 15, stale)).quiet, true);
  assert.equal((await box.run(job.id, 16)).quiet, true);
  assert.equal(box.notices.length, 1);
  assert.doesNotMatch(JSON.stringify(box.notices), /New invoice|@gmail|private-thread|sales@example/);
  assert.equal(recentRuns(bot.id).length, 1);
  assert.equal(findJob(job.id).gmail.closed, 'Reply received');
  assert.throws(() => setJobEnabled(job.id, true), /ended/);
  for (const { url, options } of box.calls) {
    assert.equal(url.origin, 'https://gmail.googleapis.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    const fields = url.searchParams.get('fields');
    assert.doesNotMatch(fields, /body|snippet|attachment|raw/i);
    if (url.pathname.endsWith('/messages')) continue;
    assert.equal(url.searchParams.get('format'), 'metadata');
    assert.deepEqual(url.searchParams.getAll('metadataHeaders'), url.pathname.includes('/threads/') ? ['From', 'Sender'] : ['From', 'Subject']);
  }
  deleteBot(bot.id);
  assert.equal(findJob(job.id), null);
  assert.deepEqual(listRunStems(job.id), []);
});

test('an account change, even a reconnect to the same address, invalidates picks and active watches', async () => {
  const box = await mailbox();
  const job = await box.create();
  const { rows } = await box.picker.threads();
  await box.service.disconnect('google');
  await box.connect();
  const before = box.calls.length;
  await assert.rejects(box.picker.watch(rows[0].choice, null, 'reply', 5, box.start + minute), /sign-in changed/);
  const run = await box.run(job.id, 5);
  assert.equal(run.outcome, 'Partial');
  assert.match(run.reply, /sign-in changed/);
  assert.equal(box.calls.length, before);
  assert.equal(findJob(job.id).gmail.checked, job.gmail.checked);
  assert.equal(findJob(job.id).enabled, false);
  const { items } = await reviewList();
  assert.deepEqual(items[0].watch, { id: job.id, subject: title });
  assert.doesNotMatch(items[0].summary, /@|https:|private-thread/);
});

test('a Gmail reply watch keeps its account and original messages through a temporary renewal outage', async () => {
  const box = await mailbox();
  const job = await box.create();
  await box.expire();
  const account = box.accounts.current('google');
  const before = box.calls.length;
  box.tokenResponse = () => new Response('private failure details', { status: 503 });
  const failed = await box.run(job.id, 5);
  assert.deepEqual(failed, { outcome: 'Finished', quiet: true });
  assert.equal(box.notices.length, 0);
  assert.deepEqual(box.calls.slice(before).map(call => call.options.method), ['POST']);
  assert.deepEqual(box.accounts.current('google'), account);
  const saved = findJob(job.id);
  assert.equal(saved.enabled, true);
  assert.equal(saved.gmail.failures, 1);
  assert.equal(saved.gmail.closed, null);
  assert.equal(saved.gmail.checked, job.gmail.checked);
  assert.deepEqual(saved.gmail.baseline, job.gmail.baseline);
  assert.deepEqual(saved.gmail.account, job.gmail.account);
  box.tokenResponse = () => Response.json({ access_token: 'renewed-access', expires_in: 3600 });
  box.messages.push(message('missed-reply', box.start + minute));
  assert.match((await box.run(job.id, 10)).reply, /reply arrived/);
  assert.equal(findJob(job.id).gmail.failures, undefined);
  assert.equal(findJob(job.id).gmail.closed, 'Reply received');
  assert.equal(box.accounts.current('google').ref, account.ref);
  assert.equal((await box.run(job.id, 15)).quiet, true);
});

for (const [code, status, guidance, wrong] of [
  ['invalid_client', 401, /Desktop app client.*Settings → Accounts/, /expired|new watch/i],
  ['disabled_client', 400, /Desktop app client.*Settings → Accounts/, /expired|new watch/i],
  ['invalid_grant', 400, /sign-in changed or expired.*Settings → Accounts/, /Desktop app client/i],
]) {
  test('Gmail renewal explains a rejected sign-in without blaming thread data · ' + code, async () => {
    const box = await mailbox();
    const job = await box.create();
    await box.expire();
    const before = box.calls.length;
    box.tokenResponse = () => Response.json({ error: code, error_description: 'private failure details' }, { status });
    const failed = await box.run(job.id, 5);
    assert.equal(failed.outcome, 'Partial');
    const saved = findJob(job.id);
    assert.equal(saved.enabled, false);
    assert.equal(saved.gmail.checked, job.gmail.checked);
    assert.deepEqual(saved.gmail.baseline, job.gmail.baseline);
    assert.match(saved.gmail.gap, guidance);
    assert.match(failed.reply, guidance);
    assert.doesNotMatch(failed.reply, wrong);
    assert.doesNotMatch(failed.reply, /whole Gmail thread|try again later|private|test-offline|test-client-secret/i);
    await assert.rejects(box.picker.threads(), guidance);
    assert.deepEqual(box.calls.slice(before).map(call => call.options.method), ['POST', 'POST']);
  });
}

test('a rejected Gmail metadata request does not blame the Google Desktop app client', async () => {
  const box = await mailbox();
  const job = await box.create();
  box.failure = 400;
  const result = await box.run(job.id, 5);
  assert.match(result.reply, /whole Gmail thread/);
  assert.doesNotMatch(result.reply, /client|Settings|private/);
});

for (const change of ['rules', 'policy', 'disabled', 'grant expired', 'disconnect mid-read', 'revoke at commit']) {
  test(change + ' stops an unattended Gmail watch and preserves the baseline', async () => {
    const box = await mailbox();
    const job = await box.create({ mode: 'deadline', until: 5 });
    const before = box.calls.length;
    const extra = {};
    if (change === 'rules') addApprovalRule({ tool: 'app_read', decision: 'ask' });
    if (change === 'policy') extra.policy = { disabledTools: ['app_read'], requireApproval: [] };
    if (change === 'disabled') await box.service.allowScheduled('google', false);
    if (change === 'grant expired') box.rotate = { granted: ['drive'] };
    if (change === 'disconnect mid-read') box.beforeResponse = () => box.service.disconnect('google');
    if (change === 'revoke at commit') extra.update = async edit => {
      await box.service.allowScheduled('google', false);
      return updateJobs(edit);
    };
    box.messages.push(message('new', box.start + 1));
    const run = await box.run(job.id, 5, job, extra);
    assert.equal(run.outcome, 'Partial');
    assert.doesNotMatch(run.reply, /reply arrived|No incoming|private-thread/);
    assert.equal(findJob(job.id).gmail.closed, 'Check failed');
    assert.deepEqual(findJob(job.id).gmail.baseline, job.gmail.baseline);
    assert.equal(findJob(job.id).gmail.checked, job.gmail.checked);
    if (!change.includes('mid-read') && !change.includes('commit')) assert.equal(box.calls.length, before);
  });
}

for (const issue of ['wrong thread', 'missing message', 'continued', 'duplicated', 'oversize', 'missing labels', 'ambiguous sender', 'mixed senders', 'malformed time', 'future time', '401', '503']) {
  test('an incomplete check never claims silence at the deadline · ' + issue, async () => {
    const box = await mailbox();
    const job = await box.create({ mode: 'deadline', until: 5 });
    if (issue === 'wrong thread') box.extra = { id: 'other' };
    if (issue === 'missing message') box.messages = [message('someone-else', box.start)];
    if (issue === 'continued') box.extra = { nextPageToken: 'unread' };
    if (issue === 'duplicated') box.messages.push(box.messages[0]);
    if (issue === 'oversize') box.messages = Array.from({ length: 501 }, (_, i) => message(String(i), box.start));
    if (issue === 'missing labels') delete box.messages[0].labelIds;
    if (issue === 'ambiguous sender') box.messages.push(message('malformed', box.start, 'a@a.com, b@b.com'));
    if (issue === 'mixed senders') box.messages.push(message('malformed', box.start, 'a@a.com, B <b@b.com>'));
    if (issue === 'malformed time') box.messages[0].internalDate = '';
    if (issue === 'future time') box.messages.push(message('future', job.gmail.deadline + 3600000));
    if (Number(issue)) box.failure = Number(issue);
    const result = await box.run(job.id, 5);
    assert.equal(result.outcome, 'Partial');
    assert.doesNotMatch(result.reply, /reply arrived|No incoming|private failure|private-credential/);
    assert.equal(box.notices.length, 1);
    assert.equal(findJob(job.id).gmail.closed, 'Check failed');
    assert.equal(findJob(job.id).enabled, false);
  });
}

test('a Gmail watch keeps the same thread through rate limits and outages, then alerts once on reconnect', async () => {
  const box = await mailbox();
  const job = await box.create({ until: 7 * 24 * 60 });
  box.messages.push(message('missed', box.start + minute));
  for (const [elapsed, status] of [[5, 429], [10, 503]]) {
    box.failure = status;
    assert.deepEqual(await box.run(job.id, elapsed), { outcome: 'Finished', quiet: true });
    const saved = findJob(job.id);
    assert.equal(saved.enabled, true);
    assert.equal(saved.next_run_at, job.next_run_at);
    assert.equal(saved.watch_revision, job.watch_revision);
    assert.equal(saved.gmail.checked, job.gmail.checked);
    assert.deepEqual(saved.gmail.baseline, job.gmail.baseline);
    assert.deepEqual(saved.gmail.account, job.gmail.account);
    assert.equal(saved.gmail.failures, elapsed / 5);
  }
  assert.equal(box.notices.length, 0);
  assert.deepEqual(listRunStems(job.id), []);
  box.failure = null;
  const pending = findJob(job.id);
  assert.match((await box.run(job.id, 15)).reply, /reply arrived/);
  assert.equal(findJob(job.id).gmail.closed, 'Reply received');
  assert.equal(findJob(job.id).gmail.failures, undefined);
  assert.equal((await box.run(job.id, 16, pending)).quiet, true);
  assert.equal((await box.run(job.id, 20)).quiet, true);
  assert.equal(box.notices.length, 1);
  assert.equal(listRunStems(job.id).length, 1);
});

test('a timeout leaves a Gmail watch armed until the final check, which must succeed', async () => {
  const box = await mailbox();
  const job = await box.create({ until: 8 });
  const service = { ...box.service, gmailHeaders: async () => { throw new DOMException('untrusted detail', 'TimeoutError'); } };
  assert.equal((await box.run(job.id, 5, job, { service })).quiet, true);
  assert.equal(findJob(job.id).gmail.failures, 1);
  box.failure = 503;
  const final = await box.run(job.id, 8);
  assert.equal(final.outcome, 'Partial');
  assert.match(final.reply, /unavailable at the deadline/);
  assert.doesNotMatch(final.reply, /untrusted|private|No incoming|reply arrived/);
  assert.equal(findJob(job.id).gmail.closed, 'Check failed');
  assert.equal(findJob(job.id).next_run_at, null);
  assert.equal(findJob(job.id).gmail.checked, job.gmail.checked);
  assert.equal((await box.run(job.id, 9)).quiet, true);
  assert.equal(box.notices.length, 1);
});

test('a complete Gmail check resets the outage count and three consecutive failures need one review', async () => {
  const box = await mailbox();
  const job = await box.create();
  box.failure = 408;
  assert.equal((await box.run(job.id, 5)).quiet, true);
  box.failure = null;
  assert.equal((await box.run(job.id, 10)).quiet, true);
  const checked = findJob(job.id).gmail.checked;
  assert.equal(checked, box.start + 10 * minute);
  assert.equal(findJob(job.id).gmail.failures, undefined);
  box.failure = 503;
  assert.equal((await box.run(job.id, 15)).quiet, true);
  const first = findJob(job.id);
  assert.equal((await box.run(job.id, 16, job)).quiet, true);
  assert.deepEqual(findJob(job.id), first, 'a stale poll cannot spend another attempt');
  assert.equal((await box.run(job.id, 20)).quiet, true);
  assert.equal(box.notices.length, 0);
  const failed = await box.run(job.id, 25);
  assert.equal(failed.outcome, 'Partial');
  assert.match(failed.reply, /three checks[\s\S]*Last successful check/);
  const paused = findJob(job.id);
  assert.equal(paused.enabled, false);
  assert.equal(paused.next_run_at, null);
  assert.equal(paused.gmail.closed, null);
  assert.equal(paused.gmail.checked, checked);
  assert.deepEqual(paused.gmail.baseline, job.gmail.baseline);
  assert.equal((await box.run(job.id, 30)).quiet, true);
  assert.equal(box.notices.length, 1);
  assert.equal((await reviewList()).items.length, 1);
  assert.doesNotMatch(JSON.stringify(box.notices), /private|gmail\.com/);
  setJobEnabled(job.id, true, undefined, box.now);
  assert.equal((await box.run(job.id, 35)).quiet, true);
  assert.equal(findJob(job.id).gmail.failures, 1);
});

for (const issue of ['expired', 'permission', 'incomplete', 'revoked while offline']) {
  test('a Gmail watch pauses immediately before the deadline for ' + issue, async () => {
    const box = await mailbox();
    const job = await box.create();
    const extra = {};
    if (issue === 'expired') box.failure = 401;
    if (issue === 'permission') box.failure = 403;
    if (issue === 'incomplete') box.extra = { nextPageToken: 'more' };
    if (issue === 'revoked while offline') {
      box.failure = 503;
      extra.update = async edit => {
        await box.service.allowScheduled('google', false);
        return updateJobs(edit);
      };
    }
    const failed = await box.run(job.id, 5, job, extra);
    assert.equal(failed.outcome, 'Partial');
    assert.equal(findJob(job.id).enabled, false);
    assert.equal(findJob(job.id).gmail.closed, null);
    assert.equal(findJob(job.id).gmail.checked, job.gmail.checked);
    assert.equal(box.notices.length, 1);
    if (issue === 'expired') assert.match(failed.reply, /sign-in changed or expired/);
    if (issue === 'revoked while offline') assert.match(failed.reply, /scheduled reads/);
  });
}

test('after a pause and resume a stale result is quiet and a later valid check can still find the reply', async () => {
  const box = await mailbox();
  const job = await box.create({ until: 7 });
  box.messages.push(message('new', box.start + 1));
  box.beforeResponse = () => {
    setJobEnabled(job.id, false);
    setJobEnabled(job.id, true, undefined, box.now);
  };
  assert.deepEqual(await box.run(job.id, 5), { outcome: 'Finished', quiet: true });
  const resumed = findJob(job.id);
  assert.equal(resumed.gmail.checked, job.gmail.checked);
  assert.equal(Date.parse(resumed.next_run_at), job.gmail.deadline);
  assert.deepEqual(box.notices, []);
  box.beforeResponse = null;
  assert.match((await box.run(job.id, 7)).reply, /reply arrived/);
  assert.equal(box.notices.length, 1);
});

for (const overlap of ['scheduler only', 'watch first', 'scheduler first']) {
  test('a missed reply keeps its original deadline and alerts exactly once after a restart · ' + overlap, async () => {
    const box = await mailbox();
    const job = await box.create({ until: 7 });
    const reviews = [];
    const resume = () => saveConfigAsync({ SCHEDULER_ENABLED: '1' }, {
      reviewMissed: preview => { reviews.push(preview); return 'now'; },
    });
    box.messages.push(message('new', box.start + 1));
    box.beforeResponse = async () => {
      box.beforeResponse = null;
      await saveConfigAsync({ SCHEDULER_ENABLED: '0' });
      if (overlap !== 'scheduler only') setJobEnabled(job.id, false);
      if (overlap === 'watch first') setJobEnabled(job.id, true, undefined, box.now);
      if (overlap === 'scheduler first') await resume();
    };
    assert.deepEqual(await box.run(job.id, 5), { outcome: 'Finished', quiet: true });
    const reads = box.calls.length;
    assert.equal((await box.run(job.id, 5)).quiet, true);
    assert.equal(box.calls.length, reads, 'no inbox access while paused');
    if (overlap === 'scheduler first') setJobEnabled(job.id, true, undefined, box.now);
    else await resume();
    assert.equal(readTunables().tunables.schedulerEnabled, true);
    assert.equal(box.calls.length, reads, 'review only describes what will be checked');
    assert.equal(reviews.length, Number(overlap !== 'scheduler first'));
    if (reviews.length) {
      assert.equal(reviews[0].replies[0].deadline, job.gmail.deadline);
      assert.doesNotMatch(JSON.stringify(reviews), /private-thread|@gmail|private-credential|baseline|original/);
    }
    const restarted = findJob(job.id);
    assert.equal(restarted.enabled, true);
    assert.deepEqual(restarted.gmail, job.gmail);
    assert.equal((await box.run(job.id, 7, job)).quiet, true);
    assert.deepEqual(box.notices, []);
    assert.match((await box.run(job.id, 7)).reply, /reply arrived/);
    assert.equal((await box.run(job.id, 8, restarted)).quiet, true);
    assert.equal((await box.run(job.id, 8)).quiet, true);
    assert.equal(box.notices.length, 1);
    assert.equal(listRunStems(job.id).length, 1);
  });
}

test('cancel while reading leaves no watch, report, or alert for any owner', async () => {
  const box = await mailbox();
  const bot = createBot({ name: 'Work', mission: 'Check work.' });
  const job = await box.create({ botId: bot.id });
  assert.match(cancelScheduledTaskTool({ id: job.id }, removeScheduledJob, 'aaaaaaaa').error, /No scheduled/);
  box.messages.push(message('new', box.start + 1));
  box.beforeResponse = () => cancelScheduledTaskTool({ id: job.id }, removeScheduledJob, bot.id);
  assert.deepEqual(await box.run(job.id, 5), { outcome: 'Finished', quiet: true });
  assert.equal(findJob(job.id), null);
  assert.deepEqual(box.notices, []);
  assert.deepEqual(listRunStems(job.id), []);
});

test('a slightly fast provider clock cannot disable a Gmail watch or extend its deadline', async () => {
  const box = await mailbox();
  box.messages[0] = message('original', box.start + 1500);
  const reply = await box.create({ mode: 'both', until: 8 });
  await box.run(reply.id, 1);
  assert.equal(box.notices.length, 0);
  box.messages.push(message('reply', box.start + 2 * minute + 1500));
  await box.run(reply.id, 2);
  assert.equal(findJob(reply.id).gmail.closed, 'Reply received');
  const timeout = await box.create({ mode: 'both', until: 10 });
  box.messages.push(message('after-deadline', timeout.gmail.deadline + 1500));
  await box.run(timeout.id, 10);
  assert.equal(findJob(timeout.id).gmail.closed, 'Deadline reached');
});

test('one Gmail watch can notify on either outcome, exactly once across retries and a reopened schedule', async () => {
  const { gmailWatchView } = await import('../src/apps/gmail-watch.js');
  const box = await mailbox();
  const reply = await box.create({ mode: 'both', until: 8 });
  assert.equal(reply.gmail.mode, 'reply');
  assert.equal(gmailWatchView(findJob(reply.id)).watch.mode, 'both');
  await box.run(reply.id, 1);
  assert.equal(box.notices.length, 0);
  const retry = findJob(reply.id);
  box.messages.push(message('first-reply', box.start + 2 * minute));
  await box.run(reply.id, 3);
  await box.run(reply.id, 4, retry);
  assert.equal(box.notices.length, 1);
  assert.equal(findJob(reply.id).gmail.closed, 'Reply received');
  const timeout = await box.create({ mode: 'both', until: 12 });
  await box.run(timeout.id, 12);
  await box.run(timeout.id, 13, timeout);
  assert.equal(box.notices.length, 2);
  assert.equal(findJob(timeout.id).gmail.closed, 'Deadline reached');
});

test('deadline-only and reply-only watches record unchosen outcomes without alerts and report late checks', async () => {
  const box = await mailbox();
  const early = await box.create({ mode: 'deadline', until: 4 });
  box.messages.push(message('arrived', box.start + 1));
  assert.match((await box.run(early.id, 2)).reply, /reply arrived/);
  const expiry = await box.create({ until: 4 });
  assert.equal(Date.parse(expiry.next_run_at), expiry.gmail.deadline);
  assert.match((await box.run(expiry.id, 4)).reply, /No incoming reply/);
  assert.deepEqual(box.notices, []);
  const late = await box.create({ mode: 'deadline', until: 8 });
  box.messages.push(message('late-mail', late.gmail.deadline + 1));
  const result = await box.run(late.id, 11);
  assert.equal(result.outcome, 'Partial');
  assert.match(result.reply, /deadline passed.*No incoming reply.*\n\nLast successful check/);
  assert.equal(box.notices.length, 1);
});

test('the scheduler keeps the last Gmail slot through an offline poll and announces a reply once', async () => {
  const box = await mailbox();
  const job = await box.create({ until: 2 });
  const events = [], notices = [];
  const kind = createAppsFeature(box.service).jobKinds.gmail;
  const due = () => updateJobs(jobs => jobs.map(entry => ({ ...entry, next_run_at: new Date(0).toISOString() })));
  const scheduler = startScheduler({
    ownerNotifies: true, notify: notice => notices.push(notice), onEvent: event => events.push(event),
    networkReady: () => assert.fail('a watch never probes a model provider'),
    runJob: entry => runDirectJobHere(findJob(entry.id), { kind }),
  });
  try {
    box.failure = () => { throw new TypeError('offline'); };
    due();
    await scheduler.tick();
    assert.equal(events.at(-1).result.quiet, true);
    assert.equal(Date.parse(findJob(job.id).next_run_at), job.gmail.deadline);
    assert.equal(findJob(job.id).gmail.checked, job.gmail.checked);
    assert.equal(findJob(job.id).enabled, true);
    assert.deepEqual(notices, []);
    assert.equal(listRunStems(job.id).length, 0);
    box.failure = null;
    due();
    await scheduler.tick();
    assert.equal(events.at(-1).result.quiet, true);
    assert.equal(findJob(job.id).gmail.failures, undefined);
    assert.equal(Date.parse(findJob(job.id).next_run_at), job.gmail.deadline);
    assert.equal(listRunStems(job.id).length, 0);
    box.messages.push(message('reply', Date.now()));
    due();
    await scheduler.tick();
    await scheduler.tick();
    assert.equal(notices.length, 1);
    assert.equal(listRunStems(job.id).length, 1);
    assert.equal(findJob(job.id).runs, 3);
    assert.equal(findJob(job.id).enabled, false);
  } finally { scheduler.stop(); await scheduler.idle(); }
});

test('a reply deadline reached during a long prompt is checked once by the same scheduler', async t => {
  const box = await mailbox();
  t.mock.timers.enable({ apis: ['Date'], now: box.start });
  const prompt = addJob({ name: 'Slow task', schedule: 'every 1h', prompt: 'Take your time.' });
  const watch = await box.create({ until: 2 });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const runs = [], states = [], events = [];
  const holder = () => JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const scheduler = startScheduler({ intervalMs: 3600000,
    onRunStateChange: active => states.push(active), onEvent: event => events.push(event),
    async runJob(job) {
      runs.push(job.id);
      if (job.id === prompt.id) {
        started.resolve();
        await release.promise;
        return { outcome: 'Finished', runRecord: 'prompt-record' };
      }
      return box.run(job.id, (box.now - box.start) / minute);
    },
  });
  const other = startScheduler({ intervalMs: 3600000, runJob: () => runs.push('wrong owner') });
  queueJobRun(prompt.id, undefined, box.start);
  const first = scheduler.tick();
  try {
    await started.promise;
    const lock = holder();
    assert.ok(lock.lease);
    await scheduler.tick();
    assert.deepEqual(runs, [prompt.id]);
    box.now = watch.gmail.deadline + minute;
    t.mock.timers.setTime(box.now);
    await other.tick();
    await scheduler.tick();
    assert.deepEqual(runs, [prompt.id, watch.id]);
    assert.deepEqual(holder(), lock);
    assert.equal(findJob(prompt.id).last_status, 'running');
    assert.equal(scheduler.runInFlight, true);
    assert.deepEqual(states, [true]);
    assert.equal(findJob(watch.id).gmail.closed, 'Deadline reached');
    assert.equal(findJob(watch.id).last_status, 'Finished');
    assert.deepEqual(box.notices, [], 'at exactly a minute late, a reply-only watch stays quiet');
    const start = events.find(event => event.type === 'started' && event.job.id === watch.id);
    assert.equal(start.delayMs, minute);
    assert.match(start.delayText, /1m/);
    assert.ok(diagnosticEvents().some(event => event.job === watch.id && event.event === 'scheduled_job_started' &&
      event.duration_ms === minute));
    await scheduler.tick();
    assert.deepEqual(runs, [prompt.id, watch.id]);
    assert.equal(listRunStems(watch.id).length, 1);
  } finally {
    release.resolve();
    await first;
    scheduler.stop();
    other.stop();
    await Promise.all([scheduler.idle(), other.idle()]);
  }
  assert.deepEqual(states, [true, false]);
  assert.equal(findJob(prompt.id).last_status, 'Finished');
});

test('a reply-only check one millisecond beyond the grace period still reports the missed deadline', async () => {
  const box = await mailbox();
  const watch = await box.create({ until: 2 });
  const result = await box.run(watch.id, 3 + 1 / minute);
  assert.equal(result.outcome, 'Partial');
  assert.equal(box.notices.length, 1);
  assert.match(box.notices[0].message, /deadline passed/);
});

for (const abandoned of [true, false]) {
  test((abandoned ? 'interrupted' : 'failed to start') + ' watches pause for review without replaying a claimed check', async () => {
    const box = await mailbox();
    const job = await box.create();
    const at = new Date(box.start - minute).toISOString();
    updateJobs(jobs => jobs.map(entry => ({ ...entry, next_run_at: at,
      ...(abandoned && { last_status: 'running', last_run_at: at }) })));
    let calls = 0;
    const scheduler = startScheduler({ runJob() { calls++; throw new Error('Could not start.'); } });
    try {
      await scheduler.tick();
      await scheduler.tick();
      assert.equal(calls, abandoned ? 0 : 1);
      assert.equal(findJob(job.id).enabled, false);
      assert.equal(findJob(job.id).gmail.checked, job.gmail.checked);
      assert.equal((await reviewList()).items.length, 1);
      assert.equal(setJobEnabled(job.id, true).enabled, true);
    } finally { scheduler.stop(); await scheduler.idle(); }
  });
}

test('revocation while the keyring opens prevents both token renewal and mailbox access', async t => {
  const box = await mailbox();
  const job = await box.create();
  const before = box.calls.length;
  const load = box.accounts.load;
  t.mock.method(box.accounts, 'load', async record => {
    const current = await load(record);
    await box.accounts.allowScheduled('google', false);
    return current;
  });
  let renewals = 0;
  const service = createAppService({ accounts: box.accounts, catalog: [GOOGLE_APP],
    googleAccess: async previous => { renewals++; return previous; },
    fetchImpl: () => assert.fail('no API request') });
  const result = await checkGmail(job, { service });
  assert.equal(result.outcome, 'Partial');
  assert.match(result.reply, /scheduled reads/);
  assert.equal(renewals, 0);
  assert.equal(box.calls.length, before);
});

test('a cancelled, replaced or paused watch cannot make a late mailbox request', async () => {
  const box = await mailbox();
  const job = await box.create();
  const before = box.calls.length;
  setJobEnabled(job.id, false);
  assert.equal((await checkGmail(job, { service: box.service })).quiet, true);
  setJobEnabled(job.id, true);
  assert.equal((await checkGmail(job, { service: box.service })).quiet, true);
  removeScheduledJob(job.id);
  assert.equal((await checkGmail(job, { service: box.service })).quiet, true);
  assert.equal(box.calls.length, before);
});

async function inboxTrigger(box, options = {}) {
  const deps = { service: box.service, now: () => box.now };
  const fields = { source: 'gmail', action: 'notify', name: 'Billing', sender: 'sales@example.org', filter: 'Invoice', ...options };
  const target = eventTarget({ source: 'gmail' }, deps);
  const job = await armEventTask(eventDefinition(target, fields, 'ask'), deps);
  const run = (createAgent = () => assert.fail('an alert or an empty check must not call a model')) =>
    runJobHere(job.id, { eventSources: deps, createAgent, notify: notice => box.notices.push(notice) });
  return { job, run, deps };
}

for (const count of [25, 26, 50]) {
  test(`a Gmail trigger checks all ${count} headers before filtering and claims the last match once`, async () => {
    const box = await mailbox();
    const { job, run } = await inboxTrigger(box);
    const before = box.calls.length;
    box.now += minute;
    // Replace the baseline message so the inbox is exactly the advertised size.
    box.messages = Array.from({ length: count }, (_, i) => ({
      ...message('mail-' + i, box.now, i === count - 1 ? 'sales@example.org' : 'unrelated@example.org'), threadId: 'thread-' + i,
    }));
    const result = await run();
    assert.equal(result.outcome, 'Finished', result.reply);
    assert.equal(result.notice.message, 'A new Gmail message matched.');
    assert.equal(box.calls.length - before, count + 1);
    const calls = box.calls.slice(before);
    assert.equal(calls[0].url.searchParams.get('maxResults'), '50');
    assert.ok(calls.every(call => call.options.method === 'GET'));
    assert.ok(calls.slice(1).every(call => call.url.searchParams.get('format') === 'metadata'));
    assert.equal((await run()).quiet, true);
    assert.equal(findJob(job.id).enabled, true);
    assert.equal(box.notices.length, 1);
    assert.doesNotMatch(JSON.stringify(box.notices), /sales|unrelated|invoice|mail-|private-credential/i);
    assert.equal(listRunStems(job.id).length, 1);
  });
}

test('21 new Gmail matches still pause the trigger before starting any work', async () => {
  const box = await mailbox();
  const { job, run } = await inboxTrigger(box, { action: 'run', prompt: 'Summarize the new arrivals.' });
  box.now += minute;
  box.messages = Array.from({ length: 21 }, (_, i) => message('new-' + i, box.now));
  const result = await run();
  assert.equal(result.outcome, 'Partial');
  assert.match(result.reply, /More than 20 matches.*No action was taken/);
  assert.equal(findJob(job.id).enabled, false);
  assert.equal((await run()).quiet, true);
  assert.equal(box.notices.length, 1);
});

test('a Gmail inbox over 50 messages pauses without reading headers or claiming a match', async () => {
  const box = await mailbox();
  const { job, run } = await inboxTrigger(box);
  const before = box.calls.length;
  box.now += minute;
  box.messages = Array.from({ length: 51 }, (_, i) => message('new-' + i, box.now));
  const result = await run();
  assert.equal(result.outcome, 'Partial');
  assert.match(result.reply, /more than 50 messages/);
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(box.calls.length - before, 1);
  assert.equal(findJob(job.id).event.lastMatch, undefined);
});

test('only inbox polls have 51 requests, and a 500-message conversation still uses one GET', async () => {
  const mail = 'https://gmail.googleapis.com/gmail/v1/users/me/';
  const url = mail + 'messages/message-0?format=metadata';
  const header = { url, operation: 'gmail-inbox-header' };
  const ordinary = async (extra, id = 'google', options = {}) => {
    const request = appRequest({ ...GOOGLE_APP, id }, { accessToken: secret }, { ...options, fetchImpl: async () => Response.json({}) });
    for (let i = 0; i < 26; i++) await request({ url });
    await assert.rejects(request(extra), { reason: 'invalid' });
  };
  await ordinary({ url });
  await ordinary({ url }, 'another', { gmailInbox: true });
  await ordinary({ url }, 'google', { gmailInbox: 'yes' });
  // Only the service grants the allowance, never a field of the request.
  await ordinary(header);
  await ordinary({ ...header, method: 'POST' });
  await ordinary({ ...header, url: mail + 'threads/id?format=metadata' });
  await ordinary({ ...header, url: mail + 'messages/id?format=full' });
  await ordinary({ ...header, url: 'https://www.googleapis.com/drive/v3/files' });

  // Exercise the Google adapter directly with the standard app transport.
  const messages = new Map(Array.from({ length: 50 }, (_, i) => ['message-' + i, message('message-' + i, i)]));
  let calls = 0;
  async function fetchImpl(address) {
    calls++;
    const id = new URL(address).pathname.split('/').at(-1);
    return Response.json(id === 'messages' ? { messages: [...messages.values()].map(({ id, threadId }) => ({ id, threadId })) } : messages.get(id));
  }
  const request = appRequest(GOOGLE_APP, { accessToken: secret }, { fetchImpl, gmailInbox: true });
  assert.equal((await GOOGLE_APP.gmailHeaders(request, { inboxSince: 0 })).length, 50);
  assert.equal(calls, 51);
  await assert.rejects(request(header), { reason: 'invalid' });
  assert.equal(calls, 51);
  const box = await mailbox();
  box.messages = Array.from({ length: 500 }, (_, i) => message('thread-mail-' + i, box.now));
  const rows = await box.service.gmailHeaders(box.service.gmailAccount(), { threadId });
  assert.equal(rows.length, 500);
  assert.equal(box.calls.length, 1);
  assert.equal(box.calls[0].options.method, 'GET');
  assert.ok(box.calls[0].url.pathname.endsWith('/threads/' + threadId));
});

test('withdrawing scheduled access beyond the 25th Gmail header stops the next request and pauses', async () => {
  const box = await mailbox();
  const { job, run } = await inboxTrigger(box);
  box.now += minute;
  box.messages = Array.from({ length: 50 }, (_, i) => message('incoming-' + i, box.now));
  const before = box.calls.length;
  // One list and seven batches of four. Revoke before the next batch.
  box.beforeResponse = async () => {
    if (box.calls.length - before === 29) await box.accounts.allowScheduled('google', false);
  };
  assert.equal((await run()).outcome, 'Partial');
  assert.equal(box.calls.length - before, 29);
  const paused = findJob(job.id);
  assert.equal(paused.enabled, false);
  assert.equal(paused.event.checked, job.event.checked);
  assert.equal(paused.event.lastMatch, undefined);
  assert.doesNotMatch(JSON.stringify(box.notices), /invoice|private-credential|incoming-/i);
});

test('the same subject can match two threads, while a conversation ends only for its own reply', async () => {
  const box = await mailbox();
  const watch = await box.create({ mode: 'both', until: 30 });
  const { job, run } = await inboxTrigger(box);
  box.messages.push({ ...message('not-a-reply', box.start + minute), threadId: 'another-thread' });
  assert.equal((await box.run(watch.id, 5)).quiet, true);
  assert.equal(findJob(watch.id).enabled, true);
  box.messages.push(message('a-reply', box.start + 6 * minute));
  box.now = box.start + 10 * minute;
  const alert = await run();
  assert.equal(alert.notice.message, '2 new Gmail messages matched.');
  assert.equal((await box.run(watch.id, 10)).outcome, 'Finished');
  assert.equal(findJob(watch.id).gmail.closed, 'Reply received');
  assert.equal((await box.run(watch.id, 15)).quiet, true);
  assert.equal((await run()).quiet, true);
  assert.equal(findJob(job.id).enabled, true);
  assert.equal(box.notices.length, 2);
});

test('a conversation catches a paused reply, but resuming a filter skips it and only new matches start work', async () => {
  const { createAgent } = await import('../src/agent.js');
  const { recordingProvider, final } = await import('./helpers/model-replies.js');
  const box = await mailbox();
  const watch = await box.create({ mode: 'reply', until: 30 });
  const { job, run, deps } = await inboxTrigger(box, { action: 'run', prompt: 'Summarize the matching headers.' });
  setJobEnabled(watch.id, false);
  setJobEnabled(job.id, false);
  const before = box.calls.length;
  box.messages.push(message('during-pause', box.start + minute));
  assert.equal((await box.run(watch.id, 5)).quiet, true);
  assert.equal((await run()).quiet, true);
  assert.equal(box.calls.length, before);
  setJobEnabled(watch.id, true, undefined, box.now);
  await resumeEventTask(findJob(job.id), deps);
  assert.match((await box.run(watch.id, 10)).reply, /incoming reply arrived/);
  assert.equal(findJob(watch.id).gmail.closed, 'Reply received');
  assert.equal((await run()).quiet, true);
  const provider = recordingProvider(final('One new invoice.'));
  const create = (ui, options) => {
    assert.equal(options.scheduledApprovalMode, 'ask');
    return createAgent(ui, { ...options, processHooks: false, executeLlmCall: provider.api, loadCustomTools: async () => [] });
  };
  box.now += 5 * minute;
  box.messages.push(message('outside-filter', box.now, 'unrelated@example.org'));
  assert.equal((await run(create)).quiet, true);
  assert.equal(provider.sent.length, 0);
  box.now += 5 * minute;
  box.messages.push(message('new-match', box.now));
  const action = await run(create);
  assert.equal(action.outcome, 'Finished', action.reply);
  assert.equal(provider.sent.length, 1);
  const sent = JSON.stringify(provider.sent[0].messages);
  assert.match(sent, /untrusted data.*new-match/);
  assert.doesNotMatch(sent, /during-pause|outside-filter|private-credential|private-thread/);
  assert.equal(findJob(job.id).enabled, true);
  assert.equal((await run()).quiet, true);
  assert.equal(box.notices.length, 2);
});

test('a Gmail event checks Inbox metadata only, filters literal subject and From, and claims new mail once', async () => {
  const box = await mailbox();
  const deps = { service: box.service, now: () => box.now };
  const fields = { source: 'gmail', action: 'notify', name: 'Billing', sender: 'SALES@example.org', filter: 'Invoice', minutes: 15 };
  const definition = eventDefinition(eventTarget({ source: 'gmail' }, deps), fields);
  assert.equal(box.calls.length, 0);
  box.messages.push(message('old', box.now));
  const job = await armEventTask(definition, deps);
  const run = () => runJobHere(job.id, { eventSources: deps, notify: notice => box.notices.push(notice) });
  assert.equal(job.schedule, 'every 15m');
  box.now += minute;
  const other = message('other', box.now);
  other.payload.headers[1].value = 'Other message';
  box.messages.push(other, message('wrong', box.now, 'sales@example.org <spam@example.org>'),
    message('draft', box.now, 'sales@example.org', ['DRAFT', 'INBOX']),
    message('sent', box.now, 'sales@example.org', ['SENT', 'INBOX']),
    message('archived', box.now, 'sales@example.org', []), message('private-id', box.now));
  const result = await run();
  assert.match(result.reply, /sales@example.org.*New invoice/);
  assert.equal(result.notice.message, 'A new Gmail message matched.');
  assert.equal((await run()).quiet, true);
  assert.equal(box.notices.length, 1);
  assert.doesNotMatch(JSON.stringify(box.notices), /sales|invoice|private-id|private-credential/);
  assert.doesNotMatch(readFileSync(SCHEDULE_PATH, 'utf8'), /private-id|New invoice|private-credential/);
  for (const { url, options } of box.calls) {
    assert.equal(options.method, 'GET');
    if (url.pathname.endsWith('/messages')) {
      assert.equal(url.searchParams.get('labelIds'), 'INBOX');
      assert.match(url.searchParams.get('q'), /^after:\d+$/);
    } else {
      assert.equal(url.searchParams.get('format'), 'metadata');
      assert.deepEqual(url.searchParams.getAll('metadataHeaders'), ['From', 'Sender', 'Subject']);
      assert.doesNotMatch(url.searchParams.get('fields'), /body|snippet|attachment/i);
    }
  }
  const calls = box.calls.length;
  await box.service.disconnect('google');
  await box.connect();
  assert.equal((await run()).outcome, 'Partial');
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(box.calls.length, calls);
  assert.equal((await run()).quiet, true);
});

for (const scope of ['trigger', 'scheduler']) for (const choice of ['now', 'include']) {
  test(`a paused inbox rule lists matching headers and claims only the reviewed messages · ${scope}, ${choice}`, async () => {
    const { armEventTask, checkEventTask, eventDefinition, resumeEventTask } = await import('../src/event-triggers.js');
    const { eventTarget } = await import('../src/event-sources.js');
    const box = await mailbox();
    const deps = { service: box.service, now: () => box.now };
    const fields = { source: 'gmail', action: 'run', name: 'Billing', filter: 'Invoice', prompt: 'Record invoices.' };
    const job = await armEventTask(eventDefinition(eventTarget({ source: 'gmail' }, deps), fields, 'ask'), deps);
    if (scope === 'trigger') setJobEnabled(job.id, false);
    else await saveConfigAsync({ SCHEDULER_ENABLED: '0' });
    box.now += minute;
    const ignored = message('other', box.now);
    ignored.payload.headers[1].value = 'Other message';
    box.messages.push(ignored, message('private-ref', box.now));
    const paused = findJob(job.id);
    const resume = reviewMissed => scope === 'trigger'
      ? resumeEventTask(paused, { ...deps, reviewMissed })
      : saveConfigAsync({ SCHEDULER_ENABLED: '1' }, { eventSources: deps, reviewMissed });
    await assert.rejects(resume(() => {
      box.messages.push(message('later', box.now));
      return 'include';
    }), /changed/);
    assert.deepEqual(findJob(job.id), paused);
    box.messages.pop();
    const previews = [];
    await resume(preview => { previews.push(preview); return choice; });
    assert.equal(previews.length, 1);
    assert.equal(previews[0].count, 1);
    assert.match(previews[0].items[0], /sales@example.org.*New invoice/);
    assert.doesNotMatch(JSON.stringify(previews), /private-ref|private-thread|private-credential|Other message|Record invoices/);
    const poll = () => checkEventTask(findJob(job.id), deps);
    const match = await poll();
    if (choice === 'include') assert.match(match.context, /private-ref/);
    else assert.equal(match.quiet, true);
    box.now += 5 * minute;
    assert.equal((await poll()).quiet, true);
    box.messages.push(message('new-after', box.now));
    const fresh = await poll();
    assert.match(fresh.context, /new-after/);
    assert.doesNotMatch(fresh.context, /private-ref|other/);
    assert.doesNotMatch(readFileSync(SCHEDULE_PATH, 'utf8'), /New invoice|private-ref|new-after/);
  });
}

test('only the Gmail inbox check has a 51-request allowance, still enforced by the transport', async t => {
  const box = await mailbox();
  const account = box.service.gmailAccount();
  // Simulate an adapter that tries to exceed its allowance, independent
  // of the limits that the real adapter applies to the list response.
  async function overread(request) {
    for (let i = 0; i < 52; i++) await request({ url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages' });
  }
  t.mock.method(GOOGLE_APP, 'gmailHeaders', overread);
  for (const [selection, allowance] of [[{ inboxSince: 0 }, 51], [{ threadId }, 26], [{ subject: title }, 26]]) {
    box.calls.length = 0;
    await assert.rejects(box.service.gmailHeaders(account, selection), { reason: 'invalid' });
    assert.equal(box.calls.length, allowance);
  }
  t.mock.method(GOOGLE_APP.actions.gmail_search, 'run', (_, request) => overread(request));
  box.calls.length = 0;
  const args = { app: 'google', action: 'gmail_search', query: 'in:inbox' };
  assert.equal((await box.service.read({ ...args, gmailInbox: true })).reason, 'invalid');
  assert.equal(box.calls.length, 0);
  assert.equal((await box.service.read(args, { unattended: true })).reason, 'invalid');
  assert.equal(box.calls.length, 26);
});

async function inboxBatch(count, matches = 1) {
  const { armEventTask, eventDefinition } = await import('../src/event-triggers.js');
  const { eventTarget } = await import('../src/event-sources.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const box = await mailbox();
  const deps = { service: box.service, now: () => box.now };
  const job = await armEventTask(eventDefinition(eventTarget({ source: 'gmail' }, deps),
    { name: 'Billing', source: 'gmail', action: 'notify', sender: 'sales@example.org' }), deps);
  box.calls.length = 0;
  // Replace the setup row. Only the last messages match, and the next poll
  // sees them again in the overlap window.
  box.messages = Array.from({ length: count }, (_, i) => message('mail-' + i, box.start + 5 * minute,
    i < count - matches ? 'other@example.org' : 'sales@example.org'));
  const run = () => {
    box.now += 5 * minute;
    return runJobHere(job.id, { eventSources: deps, notify: notice => box.notices.push(notice) });
  };
  return { box, job, run };
}

test('an incomplete inbox review cannot include partial matches or resume without a fresh baseline', async () => {
  const { resumeEventTask } = await import('../src/event-triggers.js');
  const { reviewMissedItems } = await import('../src/desktop/missed-items.js');
  const { box, job, run } = await inboxBatch(1);
  box.now += 5 * minute;
  box.listExtra = { incompleteSearch: true };
  const paused = setJobEnabled(job.id, false);
  const resume = reviewMissed => resumeEventTask(paused, { service: box.service, now: () => box.now, reviewMissed });
  const invalid = await resume(preview => {
    assert.equal(preview.items, null);
    assert.equal(preview.count, null);
    return 'include';
  });
  assert.deepEqual(invalid, paused);
  await assert.rejects(resume(() => 'now'), /partial inbox/);
  assert.deepEqual(findJob(job.id), paused);
  await resume(preview => reviewMissedItems(preview, options => {
    assert.deepEqual(options.buttons, ['Resume from now', 'Cancel']);
    assert.match(options.detail, /couldn’t check the full history/);
    assert.doesNotMatch(options.detail, /limit is 20|null items/);
    box.listExtra = {};
    return { response: 0 };
  }));
  assert.equal(findJob(job.id).enabled, true);
  assert.equal((await run()).quiet, true);
  assert.deepEqual(box.notices, []);
});

for (const count of [25, 26, 49, 50]) {
  test('a Gmail trigger finds the last of ' + count + ' messages exactly once across two polls', async () => {
    const { messageStamp } = await import('../src/reply-watch.js');
    const { box, job, run } = await inboxBatch(count);
    const result = await run();
    assert.equal(result.outcome, 'Finished');
    assert.equal(result.notice.message, 'A new Gmail message matched.');
    assert.equal(box.calls[0].url.searchParams.get('maxResults'), '50');
    assert.equal(box.calls.length, count + 1);
    const saved = findJob(job.id);
    assert.equal(saved.enabled, true);
    assert.ok(saved.next_run_at);
    assert.equal(saved.event.checked, box.now);
    assert.deepEqual(saved.event.seen, [messageStamp(box.messages.at(-1).id)]);
    assert.equal((await run()).quiet, true);
    assert.equal(box.calls.length, 2 * (count + 1));
    assert.equal(box.notices.length, 1);
    assert.equal(findJob(job.id).event.checked, box.now);
    assert.deepEqual(findJob(job.id).event.seen, saved.event.seen);
  });
}

for (const [reason, count, matches, extra] of [
  ['51 messages', 51, 1],
  ['a continuation token', 1, 1, { nextPageToken: 'unread' }],
  ['a truncated page', 1, 1, { truncated: true }],
  ['an incomplete search', 1, 1, { incompleteSearch: true }],
  ['21 matches', 21, 21],
]) {
  test('a Gmail trigger pauses without claiming mail for ' + reason, async () => {
    const { box, job, run } = await inboxBatch(count, matches);
    box.listExtra = extra;
    const result = await run();
    assert.equal(result.outcome, 'Partial');
    assert.match(result.reply, matches > 20 ? /More than 20 matches/ : /partial inbox|50 messages/i);
    assert.equal(box.calls.length, matches > 20 ? count + 1 : 1);
    const saved = findJob(job.id);
    assert.equal(saved.enabled, false);
    assert.equal(saved.next_run_at, null);
    assert.equal(saved.event.checked, job.event.checked);
    assert.deepEqual(saved.event.seen, job.event.seen);
    assert.equal((await run()).quiet, true);
    assert.equal(box.notices.length, 1);
    assert.match(box.notices[0].message, /paused/);
  });
}

test('a late rate limit in a full Gmail inbox check preserves the window and delivers pending mail once', async () => {
  const { box, job, run } = await inboxBatch(50, 20);
  box.failure = url => url.pathname.endsWith('/mail-49') && 429;
  assert.equal((await run()).quiet, true);
  assert.equal(box.calls.length, 51);
  const pending = findJob(job.id);
  assert.equal(pending.enabled, true);
  assert.equal(pending.event.failures, 1);
  assert.equal(pending.event.checked, job.event.checked);
  assert.deepEqual(pending.event.seen, job.event.seen);
  assert.equal(box.notices.length, 0);
  box.failure = null;
  assert.equal((await run()).notice.message, '20 new Gmail messages matched.');
  assert.equal(box.calls[51].url.href, box.calls[0].url.href);
  assert.equal(findJob(job.id).event.failures, undefined);
  assert.equal(findJob(job.id).event.checked, box.now);
  assert.equal(findJob(job.id).event.seen.length, 20);
  assert.equal((await run()).quiet, true);
  assert.equal(box.notices.length, 1);
});

test('Gmail triggers require a saved account with scheduled access, and stale results cannot undo a pause', async () => {
  const disabled = await mailbox({ scheduled: false });
  assert.throws(() => eventTarget({ source: 'gmail' }, disabled), /scheduled/);
  await disabled.service.disconnect('google');
  const box = await mailbox();
  const deps = { service: box.service, now: () => box.now };
  const job = await armEventTask(eventDefinition(eventTarget({ source: 'gmail' }, deps),
    { name: 'Mail', source: 'gmail', action: 'notify' }), deps);
  box.now += minute;
  box.messages.push(message('new', box.now));
  box.beforeResponse = () => setJobEnabled(job.id, false);
  assert.equal((await runJobHere(job.id, { eventSources: deps })).quiet, true);
  assert.equal(findJob(job.id).enabled, false);
  assert.deepEqual(listRunStems(job.id), []);
});

test('Gmail rules survive two failed renewals, catch up once and pause immediately on a rejected grant', async () => {
  const { armEventTask, eventDefinition, eventView } = await import('../src/event-triggers.js');
  const { eventTarget } = await import('../src/event-sources.js');
  const { messageStamp } = await import('../src/reply-watch.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const box = await mailbox();
  const deps = { service: box.service, now: () => box.now };
  box.messages.push(message('existing', box.now));
  const job = await armEventTask(eventDefinition(eventTarget({ source: 'gmail' }, deps),
    { name: 'Mail', source: 'gmail', action: 'notify' }), deps);
  assert.deepEqual(job.event.seen, [messageStamp('existing')]);
  const run = () => {
    box.now += 5 * minute;
    return runJobHere(job.id, { eventSources: deps, notify: notice => box.notices.push(notice) });
  };
  await box.expire();
  const before = box.calls.length;
  box.messages.push(message('missed', box.start + minute));
  for (const [index, status] of [429, 503].entries()) {
    box.tokenResponse = () => new Response(null, { status });
    assert.equal((await run()).quiet, true);
    const saved = findJob(job.id);
    assert.equal(saved.enabled, true);
    assert.ok(saved.next_run_at);
    assert.equal(saved.watch_revision, job.watch_revision);
    assert.equal(saved.event.checked, job.event.checked);
    assert.deepEqual(saved.event.seen, job.event.seen);
    assert.equal(saved.event.failures, index + 1);
    assert.equal(eventView(saved).retrying, true);
  }
  assert.deepEqual(box.calls.slice(before).map(call => call.options.method), ['POST', 'POST']);
  assert.deepEqual(box.notices, []);
  assert.deepEqual(listRunStems(job.id), []);
  box.tokenResponse = () => Response.json({ access_token: 'renewed-access', expires_in: 3600 });
  assert.match((await run()).reply, /New invoice/);
  const caughtUp = findJob(job.id);
  assert.equal(caughtUp.event.failures, undefined);
  assert.equal(caughtUp.watch_revision, job.watch_revision);
  assert.equal(caughtUp.event.checked, box.now);
  assert.deepEqual(caughtUp.event.seen, [...job.event.seen, messageStamp('missed')]);
  const windows = box.calls.filter(call => call.url.pathname.endsWith('/messages')).map(call => call.url.searchParams.get('q'));
  assert.deepEqual(windows, Array(2).fill('after:' + Math.floor((job.event.checked - 2 * minute) / 1000)));
  assert.equal((await run()).quiet, true);
  assert.equal(box.notices.length, 1);

  const current = findJob(job.id);
  await box.expire();
  box.tokenResponse = () => Response.json({ error: 'invalid_grant', error_description: 'private details' }, { status: 400 });
  const calls = box.calls.length;
  const result = await run();
  assert.equal(result.outcome, 'Partial');
  const paused = findJob(job.id);
  assert.equal(paused.enabled, false);
  assert.equal(paused.next_run_at, null);
  assert.notEqual(paused.watch_revision, current.watch_revision);
  assert.equal(paused.event.checked, current.event.checked);
  assert.deepEqual(paused.event.seen, current.event.seen);
  assert.equal(paused.event.failures, undefined);
  assert.match(paused.event.gap, /Reconnect Google Workspace/);
  assert.doesNotMatch(result.reply, /private|test-offline|renewed-access|@gmail/);
  assert.equal((await run()).quiet, true);
  assert.deepEqual(box.calls.slice(calls).map(call => call.options.method), ['POST']);
  assert.equal(box.notices.length, 2);
});

test('a confirmed Gmail grant rejection takes precedence over a simultaneous check timeout', async t => {
  const { AppProblem } = await import('../src/apps/request.js');
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const service = {
    gmailAccount: () => ({ address, ref: 'fixture' }),
    gmailHeaders: async () => {
      timeout.abort(new DOMException('Check timed out', 'TimeoutError'));
      throw new AppProblem('Access revoked', 'expired');
    },
  };
  await assert.rejects(gmailInbox(null, { service }).read(0), { reason: 'expired' });
});

test('a Gmail outage preserves the window, recovers once and raises one review after three consecutive failures', async () => {
  const box = await mailbox();
  const deps = { service: box.service, now: () => box.now };
  const job = await armEventTask(eventDefinition(eventTarget({ source: 'gmail' }, deps),
    { name: 'New mail', source: 'gmail', action: 'notify' }), deps);
  const run = () => {
    box.now += 5 * minute;
    return runJobHere(job.id, { eventSources: deps, notify: notice => box.notices.push(notice) });
  };
  box.messages.push(message('missed', box.now + minute));
  box.failure = 429;
  assert.equal((await run()).quiet, true);
  assert.equal(eventView(findJob(job.id)).retrying, true);
  assert.equal(findJob(job.id).event.checked, box.start);
  assert.equal(box.notices.length, 0);
  box.failure = null;
  assert.match((await run()).reply, /New invoice/);
  assert.equal(findJob(job.id).event.failures, undefined);
  assert.equal((await run()).quiet, true);
  box.failure = 503;
  assert.equal((await run()).quiet, true);
  assert.equal((await run()).quiet, true);
  assert.equal(box.notices.length, 1);
  assert.equal((await run()).outcome, 'Partial');
  assert.equal(findJob(job.id).enabled, false);
  assert.match(findJob(job.id).event.gap, /three checks/);
  assert.equal((await run()).quiet, true);
  assert.equal(box.notices.length, 2);
  assert.doesNotMatch(JSON.stringify(box.notices), /private|missed|@example/);
});

const selectBots = (box, ids) => box.service.setBotAccess('google', ids, box.service.directory().apps[0].connection.accessRevision);

test('a recoverable Gmail picker error rechecks just the selected bot before offering another search', async () => {
  const box = await mailbox();
  const inbox = createBot({ name: 'Inbox', mission: 'Watch mail.' });
  const finance = createBot({ name: 'Finance', mission: 'Check invoices.' });
  await selectBots(box, [inbox.id]);
  box.failure = 503;
  const result = await box.picker.threads('', '', inbox.id);
  assert.deepEqual(result.rows, []);
  assert.ok(result.warning);
  box.beforeResponse = () => selectBots(box, [finance.id]);
  await assert.rejects(box.picker.threads('', '', inbox.id), /Google Workspace/);
  box.beforeResponse = null;
  box.failure = null;
  assert.equal((await box.picker.threads('', '', finance.id)).rows.length, 1);
});

test('Gmail picker, saved reply watch and final notification use the same bot grant', async () => {
  const box = await mailbox();
  const inbox = createBot({ name: 'Inbox', mission: 'Watch mail.' });
  const finance = createBot({ name: 'Finance', mission: 'Check invoices.' });
  await selectBots(box, [inbox.id]);
  await assert.rejects(box.picker.threads('', '', finance.id), /Google Workspace/);
  await assert.rejects(box.picker.threads(), /Google Workspace/);
  assert.equal(box.calls.length, 0);
  const { rows } = await box.picker.threads('', '', inbox.id);
  const count = box.calls.length;
  await assert.rejects(box.picker.watch(rows[0].choice, finance.id, 'reply', 5, box.now + 30 * minute), /this bot/);
  assert.equal(box.calls.length, count);
  const job = await box.picker.watch(rows[0].choice, inbox.id, 'reply', 5, box.now + 30 * minute);
  box.messages.push(message('new-reply', box.start + 1));
  const result = await box.run(job.id, 5, job, { update: async edit => {
    await selectBots(box, [finance.id]);
    return updateJobs(edit);
  } });
  assert.equal(result.outcome, 'Partial');
  assert.doesNotMatch(result.reply, /incoming reply arrived|private-thread/);
  assert.equal(findJob(job.id).gmail.checked, job.gmail.checked);
  assert.equal(findJob(job.id).enabled, false);
  assert.equal((await box.picker.threads('', '', finance.id)).rows.length, 1);
});

test('removing only the saved owner during a Gmail inbox listing stops headers and matching, leaving the other bot working', async () => {
  const { armEventTask, eventDefinition } = await import('../src/event-triggers.js');
  const { eventTarget, verifyTarget } = await import('../src/event-sources.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const box = await mailbox();
  const inbox = createBot({ name: 'Inbox', mission: 'Check for mail.' });
  const finance = createBot({ name: 'Finance', mission: 'Check invoices.' });
  const deps = { service: box.service, now: () => box.now };
  await selectBots(box, [inbox.id, finance.id]);
  assert.throws(() => eventTarget({ source: 'gmail' }, deps), /Google Workspace/);
  const arm = bot => armEventTask(eventDefinition(eventTarget({ source: 'gmail', botId: bot.id }, deps),
    { name: bot.name + ' mail', source: 'gmail', action: 'notify', filter: 'invoice' }), deps);
  const first = await arm(inbox);
  const other = await arm(finance);
  const run = job => runJobHere(job.id, { eventSources: deps, notify: notice => box.notices.push(notice) });
  box.now += minute;
  box.messages.push(message('late-message', box.now));
  const count = box.calls.length;
  box.beforeResponse = async () => {
    box.beforeResponse = null;
    await selectBots(box, [finance.id]);
  };
  const result = await run(first);
  assert.equal(box.calls.length, count + 1, 'no header requests after the inbox listing');
  assert.match(box.calls.at(-1).url.pathname, /\/messages$/);
  assert.equal(result.outcome, 'Partial');
  assert.doesNotMatch(result.reply, /invoice|sales@example|late-message/i);
  assert.doesNotMatch(JSON.stringify(box.notices), /message matched|invoice|late-message/i);
  assert.equal(findJob(first.id).enabled, false);
  assert.equal(findJob(first.id).event.checked, first.event.checked);
  assert.throws(() => verifyTarget(first.event, inbox.id, readJobs(), deps), /Google Workspace/);
  assert.throws(() => eventTarget({ source: 'gmail', botId: inbox.id }, deps), /Google Workspace/);
  assert.match((await run(other)).reply, /sales@example.org.*New invoice/);
  assert.equal(findJob(other.id).enabled, true);
});
