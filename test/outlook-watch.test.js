// Real request builder, schedule store, direct runner and report history,
// with a disposable mailbox. No credentials, model or network access.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fixtureHome, removeTree } from './helpers/fixture-home.js';
import { watchTiming } from '../src/outlook-watch.js';

fixtureHome('outlook-watch', { workspace: true });
const { CONFIG_DIR, SCHEDULE_PATH } = await import('../src/constants.js');
const { cloudNamed } = await import('../src/graph/clouds.js');
const { createGraphSession } = await import('../src/graph/session.js');
const { accountSummary } = await import('../src/graph/token-store.js');
const { sendGraphRequest } = await import('../src/graph/request.js');
const { outlookPicker, checkOutlook } = await import('../src/graph/outlook-watch.js');
const { findJob, readJobs, listScheduledTasksTool, setJobEnabled, queueJobRun, updateJob, updateJobs } = await import('../src/schedule.js');
const { createBot, recentRuns, deleteBot } = await import('../src/bots.js');
const { runDirectJobHere, startScheduler } = await import('../src/scheduler.js');
const { LOCK_PATH } = await import('../src/scheduler-lock.js');
const { listRunStems } = await import('../src/run-records.js');
const { scheduleView } = await import('../src/desktop/data.js');
const { reviewList } = await import('../src/desktop/run-review.js');
const { addApprovalRule } = await import('../src/approvals.js');
beforeEach(() => removeTree(CONFIG_DIR));

const minute = 60_000;
const subject = "O'Brien contract";
const threadId = 'private-conversation-id';
const email = address => ({ emailAddress: { address } });
const mail = (id, time, extra = {}) => ({
  id, conversationId: threadId, subject, receivedDateTime: new Date(time).toISOString(), isDraft: false,
  parentFolderId: 'inbox', from: email('other@example.org'), webLink: 'https://outlook.office.com/mail/inbox/id/' + id, ...extra,
});

function mailbox() {
  const start = Date.now();
  const account = { username: 'me@example.org', tenant: 'test', cloud: 'Global', signed_in_at: new Date(start).toISOString() };
  const box = { start, now: start, account, reads: [], alerts: [], messages: [mail('old', start - minute)], persistent: true };
  box.profile = { mail: 'alias@example.org', userPrincipalName: account.username };
  const connection = { session: {
    status: () => ({ signedIn: !!box.account, account: box.account, persistent: box.persistent }),
    accessToken: async ({ expectedAccount }) => {
      assert.deepEqual(expectedAccount, account);
      return { account, token: 'test-token', cloud: cloudNamed(), permissions: ['Mail.Read', 'User.Read'] };
    },
  } };
  const fetch = async (url, options) => {
    if (box.fail === 'offline') throw new TypeError('offline', { cause: { code: 'ENETUNREACH' } });
    const { pathname, searchParams } = new URL(url);
    box.reads.push({ pathname, searchParams, options });
    if (pathname.endsWith('/me')) return Response.json(box.profile);
    if (box.rejectedGrant && options.headers.Authorization === box.rejectedGrant) return new Response(null, { status: 401 });
    if (box.fail) return Response.json({ error: { message: 'Mailbox unavailable' } }, { status: box.fail });
    if (pathname.endsWith('/sentitems')) return Response.json({ id: 'sent' });
    if (box.page) return Response.json(box.page(searchParams));
    const page = searchParams.get('$skiptoken');
    const filtering = searchParams.get('$filter')?.startsWith('conversationId');
    if (page && box.failPage) return Response.json({}, { status: box.failPage });
    if (filtering && box.paged) return Response.json({ value: box.messages.slice(0, 1),
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next' });
    return Response.json({ value: page ? box.messages.slice(1) : box.messages });
  };
  const send = (args, options) => sendGraphRequest(args, { ...options, fetch });
  const deps = { connection, send, now: () => box.now };
  const picker = outlookPicker(deps);
  async function create({ mode = 'reply', botId = null, until = 62 } = {}) {
    const { rows } = await picker.threads(subject);
    return picker.watch(rows[0].choice, botId, mode, 5, start + until * minute);
  }
  // Read the saved watch afresh, just like the process for the next check.
  const check = (id, elapsed, snapshot = findJob(id)) => {
    box.now = start + elapsed * minute;
    return runDirectJobHere(snapshot, { kind: { run: job => checkOutlook(job, deps) },
      notify: notice => box.alerts.push(notice) });
  };
  return Object.assign(box, { picker, create, check, deps });
}

// A saved sign-in and a real session, with both HTTP endpoints kept in
// memory. A new process must renew first. A warm one can hit a Graph 401
// with its cached token and be forced to renew mid-request.
async function renewalWatch(forced, until = 62) {
  const box = mailbox();
  const { username, signed_in_at, cloud, tenant } = box.account;
  const record = { cloud, tenant, signed_in_at, account: { username }, permissions: ['Mail.Read', 'User.Read'],
    scope: 'Mail.Read User.Read', client_id: 'fixture', refresh_token: 'fixture-refresh' };
  const store = { persistent: true, version: () => box.account ? 1 : 0, readAccount: () => box.account && accountSummary(record),
    load: async () => structuredClone(record) };
  let issued = 0;
  const renewals = [];
  const fetch = async (url, options) => {
    renewals.push([new URL(url).hostname, options.method, new URLSearchParams(options.body).get('grant_type')]);
    if (box.renewalFailure) return box.renewalFailure();
    return Response.json({ access_token: 'fixture-access-' + ++issued, expires_in: 3600 });
  };
  const session = () => createGraphSession({ store, fetch, now: () => box.now });
  box.deps.connection.session = session();
  const job = await box.create({ until });
  assert.deepEqual(renewals, [['login.microsoftonline.com', 'POST', 'refresh_token']]);
  renewals.length = 0;
  box.reads.length = 0;
  if (forced) box.rejectedGrant = 'Bearer fixture-access-1';
  else box.deps.connection.session = session();
  return { box, job, renewals, session: box.deps.connection.session };
}

test('the preview counts the final partial interval and bounds the deadline in main too', () => {
  const now = Date.now();
  assert.deepEqual(watchTiming(5, now + 11 * minute, now), { next: now + 5 * minute, checks: 3 });
  assert.deepEqual(watchTiming(60, now + minute, now), { next: now + minute, checks: 1 });
  for (const invalid of [now, now - 1, now + 91 * 86400000, NaN, Infinity]) {
    assert.throws(() => watchTiming(5, invalid, now), /future deadline/);
  }
  assert.throws(() => watchTiming(6, now + minute, now), /interval/);
});

for (const decision of ['deny', 'ask']) {
  test('a new ' + decision + ' rule prevents the next check without reading the mailbox', async () => {
    const box = mailbox();
    const job = await box.create();
    const before = box.reads.length;
    addApprovalRule({ tool: 'graph_request', decision });
    const result = await box.check(job.id, 5);
    assert.equal(result.outcome, 'Partial');
    assert.match(result.reply, /permission/);
    assert.equal(findJob(job.id).enabled, false);
    await assert.rejects(box.picker.threads(), /permission/);
    assert.equal(box.reads.length, before);
  });
}

test('the picker binds one opaque selection to a mailbox and a short time window', async () => {
  const box = mailbox();
  box.messages.push(mail('second', box.start - 1), mail('draft', box.start, { isDraft: true, conversationId: 'another' }));
  const view = await box.picker.threads(subject);
  assert.equal(view.rows.length, 1);
  assert.equal(view.account, 'me@example.org');
  assert.equal(view.rows[0].title, subject);
  assert.doesNotMatch(JSON.stringify(view), /private-conversation-id|test-token|signed_in_at/);
  assert.equal(box.reads[0].searchParams.get('$filter'), "contains(subject,'O''Brien contract')");
  const save = choice => box.picker.watch(choice, null, 'reply', 5, box.now + 30 * minute);
  await assert.rejects(save(threadId), /choose a conversation/);
  box.account = { ...box.account, signed_in_at: 'another-sign-in' };
  await assert.rejects(save(view.rows[0].choice), /sign-in changed/);
  box.now += 11 * minute;
  await assert.rejects(save(view.rows[0].choice), /choose a conversation/);
  box.persistent = false;
  assert.deepEqual(await box.picker.threads(), { needsSignIn: true, rows: [] });
  assert.deepEqual(readJobs(), []);
  assert.equal(box.reads.length, 1);
});

test('the picker follows short pages for up to 50 messages, counting drafts and duplicate conversations', async () => {
  const box = mailbox();
  const next = 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=a%2Bb%3D';
  const second = Array.from({ length: 50 }, (_, index) => mail('id' + index, box.start,
    { conversationId: 'thread' + index, subject: 'Subject ' + index }));
  box.page = query => query.has('$skiptoken') ? { value: second, '@odata.nextLink': next }
    : { value: [mail('draft', box.start, { isDraft: true }), ...box.messages, mail('duplicate', box.start)], '@odata.nextLink': next };
  const { rows } = await box.picker.threads();
  assert.equal(rows.length, 48);
  assert.equal(rows[0].title, subject);
  assert.equal(rows.at(-1).title, 'Subject 46');
  assert.equal(box.reads.length, 2);
  assert.equal(box.reads[1].searchParams.get('$skiptoken'), 'a+b=');
  assert.equal(box.reads[1].searchParams.has('$top'), false);
});

test('Outlook stops on a repeated page and never follows an unrelated continuation', async () => {
  for (const [link, reads] of [
    ['https://graph.microsoft.com/v1.0/me/messages?$skiptoken=loop', 2],
    ['https://graph.microsoft.com/v1.0/me/contacts?$skiptoken=x', 1],
    ['https://elsewhere.example/v1.0/me/messages?$skiptoken=x', 1],
  ]) {
    const box = mailbox();
    box.page = () => ({ value: [], '@odata.nextLink': link });
    await assert.rejects(box.picker.threads(), /whole Outlook thread/);
    assert.equal(box.reads.length, reads);
  }
});

test('an unusable Outlook continuation cannot turn a partial check into a no-reply report', async t => {
  const longLink = 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=private-continuation'.padEnd(4001, 'a');
  for (const link of [{ invalid: true }, longLink]) {
    const box = mailbox();
    const job = await box.create({ mode: 'deadline' });
    const send = t.mock.method(box.deps, 'send');
    box.page = () => ({ value: box.messages, '@odata.nextLink': link });
    const result = await box.check(job.id, 62);
    assert.equal(result.outcome, 'Partial');
    assert.doesNotMatch(result.reply, /No incoming|reply arrived|private-continuation/);
    assert.equal(send.mock.callCount(), 1, 'the watch never tries to reuse the bad link');
    assert.equal(findJob(job.id).outlook.checked, box.start);
    assert.equal(findJob(job.id).outlook.closed, 'Check failed');
  }
});

function messagePages(...pages) {
  return query => {
    const index = Number(query.get('$skiptoken'));
    const next = 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=' + (index + 1);
    return { value: pages[index], ...(index + 1 < pages.length && { '@odata.nextLink': next }) };
  };
}

test('a duplicate ID across Outlook pages or a far-future timestamp cannot seed a watch', async () => {
  const box = mailbox();
  const { rows } = await box.picker.threads();
  const save = () => box.picker.watch(rows[0].choice, null, 'reply', 5, box.start + 60 * minute);
  box.page = messagePages(box.messages, box.messages);
  await assert.rejects(save(), /whole Outlook thread/);
  box.page = messagePages([...box.messages, mail('future', box.now + 90_001)]);
  await assert.rejects(save(), /whole Outlook thread/);
  assert.deepEqual(readJobs(), []);
});

test('a watch saved with an earlier duplicate Outlook baseline cannot claim a result', async () => {
  const box = mailbox();
  const job = await box.create();
  const reads = box.reads.length;
  updateJobs(jobs => jobs.map(entry => ({ ...entry, outlook: { ...entry.outlook,
    baseline: [...entry.outlook.baseline, ...entry.outlook.baseline] } })));
  assert.equal((await box.check(job.id, 62)).outcome, 'Partial');
  assert.equal(box.reads.length, reads);
  assert.equal(findJob(job.id).outlook.closed, 'Check failed');
});

for (const issue of ['missing baseline', 'missing baseline with reply', 'duplicate across pages', 'future receipt']) {
  test('an inconsistent Outlook thread pauses before expiry and fails at the deadline · ' + issue, async () => {
    const box = mailbox();
    box.messages.push(mail('second', box.start - 1));
    const job = await box.create({ mode: 'both' });
    const [first, second] = box.messages;
    for (const elapsed of [5, 62]) {
      if (issue === 'missing baseline') box.page = messagePages([first]);
      if (issue === 'missing baseline with reply') box.page = messagePages([first, mail('new', box.start + 1)]);
      if (issue === 'duplicate across pages') box.page = messagePages([first], [first], [second]);
      if (issue === 'future receipt') box.page = messagePages([first, second, mail('future', box.start + (elapsed + 35) * minute)]);
      const result = await box.check(job.id, elapsed);
      assert.equal(result.outcome, 'Partial');
      assert.doesNotMatch(result.reply, /No incoming|reply arrived|https:/);
      const saved = findJob(job.id);
      assert.equal(saved.enabled, false);
      assert.equal(saved.next_run_at, null);
      assert.equal(saved.outlook.checked, job.outlook.checked);
      assert.deepEqual(saved.outlook.baseline, job.outlook.baseline);
      assert.equal(saved.outlook.closed, elapsed === 5 ? null : 'Check failed');
      if (elapsed === 5) setJobEnabled(job.id, true, undefined, box.now);
    }
  });
}

test('Outlook accepts reordered pages and small clock differences without moving the deadline', async () => {
  const box = mailbox();
  box.messages.push(mail('second', box.start + 90_000));
  const job = await box.create({ mode: 'both' });
  const [first, second] = box.messages;
  box.page = messagePages([second], [first]);
  assert.equal((await box.check(job.id, 5)).quiet, true);
  assert.equal(findJob(job.id).outlook.checked, box.now);
  box.page = messagePages([second], [first, mail('too-late', job.outlook.deadline + 1)]);
  assert.match((await box.check(job.id, 62)).reply, /No incoming reply/);
  assert.equal(findJob(job.id).outlook.closed, 'Deadline reached');
});

test('an Outlook reply up to 90 seconds ahead of the poll can still match before the deadline', async () => {
  const box = mailbox();
  const job = await box.create();
  box.messages.push(mail('reply', box.start + 5 * minute + 90_000));
  assert.match((await box.check(job.id, 5)).reply, /reply arrived/);
  assert.equal(findJob(job.id).outlook.closed, 'Reply received');
});

test('ten unchanged checks make no reports, a new incoming reply alerts once across restarts', async () => {
  const box = mailbox();
  const bot = createBot({ name: 'Inbox', mission: 'Review messages' });
  const job = await box.create({ botId: bot.id });
  const stored = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8'));
  assert.equal(stored.jobs.length, 1);
  assert.equal(stored.jobs[0].tasks?.length ?? 0, 0);
  assert.equal(stored.outlookWatches.length, 1);
  assert.equal(findJob(job.id).ownerBotId, bot.id);
  assert.doesNotMatch(JSON.stringify(listScheduledTasksTool()), /test-token|private-conversation-id|signed_in_at|alias@example/);
  assert.doesNotMatch(JSON.stringify(scheduleView()), /test-token|private-conversation-id|signed_in_at|alias@example/);
  box.messages.push(mail('mine', box.start + 1, { parentFolderId: 'sent' }),
    mail('alias', box.start + 2, { from: email('ALIAS@example.org') }),
    mail('draft', box.start + 3, { isDraft: true }), mail('moved', box.start - 1000));
  for (let i = 1; i <= 10; i++) {
    assert.deepEqual(await box.check(job.id, i * 5), { outcome: 'Finished', quiet: true });
  }
  assert.equal(findJob(job.id).outlook.checked, box.start + 50 * minute);
  assert.equal(listRunStems(job.id).length, 0);
  assert.equal(box.alerts.length, 0);
  const old = findJob(job.id);
  box.paged = true;
  box.messages.push(mail('reply', box.now + 1));
  const result = await box.check(job.id, 55);
  assert.match(result.reply, /incoming reply arrived/);
  assert.match(result.reply, /https:\/\/outlook.office.com\/mail\/inbox\/id\/reply/);
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(findJob(job.id).next_run_at, null);
  assert.equal(scheduleView().jobs[0].watch.closed, 'Reply received');
  assert.equal((await box.check(job.id, 56)).quiet, true);
  assert.equal((await box.check(job.id, 57, old)).quiet, true);
  assert.equal(box.alerts.length, 1);
  assert.equal(recentRuns(bot.id).length, 1);
  assert.equal((await reviewList()).items.length, 0);
  assert.throws(() => setJobEnabled(job.id, true), /ended/);
  for (const { options, searchParams } of box.reads) {
    assert.equal(options.method, 'GET');
    assert.match(options.headers.Prefer, /ImmutableId/);
    assert.doesNotMatch(searchParams.get('$select') ?? '', /body|attachment/i);
  }
  deleteBot(bot.id);
  assert.equal(findJob(job.id), null);
});

test('a global pause during an Outlook check leaves the original deadline and reply unclaimed', async () => {
  const { saveConfig, saveConfigAsync } = await import('../src/config.js');
  const box = mailbox();
  const job = await box.create({ until: 7 });
  box.messages.push(mail('reply', box.start + minute));
  box.now += 5 * minute;
  const result = await checkOutlook(job, { ...box.deps, update: change => {
    saveConfig({ SCHEDULER_ENABLED: '0' });
    return updateJobs(change);
  } });
  assert.equal(result.quiet, true);
  assert.deepEqual(findJob(job.id), job);
  const reads = box.reads.length;
  assert.equal((await box.check(job.id, 6)).quiet, true);
  await saveConfigAsync({ SCHEDULER_ENABLED: '1' }, { reviewMissed: ({ replies }) => {
    assert.equal(replies[0].deadline, job.outlook.deadline);
    return 'now';
  } });
  assert.equal((await box.check(job.id, 7, job)).quiet, true);
  assert.equal(box.reads.length, reads);
  assert.match((await box.check(job.id, 7)).reply, /reply arrived/);
  assert.equal((await box.check(job.id, 8)).quiet, true);
  assert.equal(box.alerts.length, 1);
});

test('Outlook checks the live watch before each page, credential request and mailbox read', async () => {
  const failures = [];
  for (const step of ['before', 'opening', 'paginating', 'renewing', 'redirect']) {
    for (const change of ['pause', 'resume', 'remove']) {
      const box = mailbox();
      const created = await box.create();
      const job = findJob(created.id);
      const interrupt = () => {
        if (change === 'remove') updateJobs(jobs => jobs.filter(entry => entry.id !== job.id));
        else {
          setJobEnabled(job.id, false);
          if (change === 'resume') setJobEnabled(job.id, true);
        }
      };
      if (step === 'before') interrupt();
      let tokens = 0, fetches = 0, sends = 0;
      const { session } = box.deps.connection;
      const access = session.accessToken;
      session.accessToken = async options => {
        const result = await access(options);
        if (++tokens === 1 && step === 'opening') interrupt();
        return result;
      };
      const fetch = async () => {
        if (++fetches === 1 && ['paginating', 'renewing', 'redirect'].includes(step)) {
          interrupt();
          if (step === 'redirect') return Response.redirect('https://synthetic.invalid/download', 302);
          if (step === 'renewing') return Response.json({}, { status: 401 });
          return Response.json({ value: box.messages, '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next' });
        }
        return Response.json({ value: box.messages });
      };
      const send = (args, options) => { sends++; return sendGraphRequest(args, { ...options, fetch }); };
      const result = await checkOutlook(job, { ...box.deps, send });
      const firstPage = ['paginating', 'renewing', 'redirect'].includes(step);
      if (sends !== Number(step !== 'before') || tokens !== Number(step !== 'before') || fetches !== Number(firstPage) ||
          !result.quiet || findJob(job.id)?.outlook.checked > job.outlook.checked) {
        failures.push({ step, change, sends, tokens, fetches, quiet: result.quiet });
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('a reply watch never follows download redirects or treats them as complete mailbox reads', async () => {
  const box = mailbox();
  const { id } = await box.create();
  const job = findJob(id);
  const reads = [];
  const fetch = async url => {
    reads.push(new URL(url).host);
    return Response.redirect('https://synthetic.invalid/download', 302);
  };
  const send = (args, options) => sendGraphRequest(args, { ...options, fetch });
  const result = await checkOutlook(job, { ...box.deps, send });
  assert.deepEqual(reads, ['graph.microsoft.com']);
  assert.equal(findJob(id).outlook.checked, job.outlook.checked);
  assert.ok(result.error || result.reply);
  assert.doesNotMatch(JSON.stringify(result), /synthetic\.invalid|test-token/);
});

test('an Outlook page-two outage retries the whole thread and announces a reply only after both pages', async () => {
  const box = mailbox();
  const job = await box.create({ until: 9 });
  const before = box.reads.length;
  box.paged = true;
  box.failPage = 500;
  box.messages.unshift(mail('reply', box.start + minute));
  assert.deepEqual(await box.check(job.id, 5), { outcome: 'Finished', quiet: true });
  const waiting = findJob(job.id);
  assert.equal(waiting.enabled, true);
  assert.equal(waiting.next_run_at, job.next_run_at);
  assert.equal(waiting.outlook.checked, job.outlook.checked);
  assert.deepEqual(waiting.outlook.baseline, job.outlook.baseline);
  assert.equal(waiting.outlook.link, job.outlook.link);
  assert.equal(waiting.outlook.failures, 1);
  assert.deepEqual(box.alerts, []);
  assert.deepEqual(listRunStems(job.id), []);
  box.failPage = null;
  assert.match((await box.check(job.id, 9)).reply, /reply arrived/);
  assert.equal(findJob(job.id).outlook.closed, 'Reply received');
  assert.equal(findJob(job.id).outlook.failures, undefined);
  assert.equal((await box.check(job.id, 10, waiting)).quiet, true);
  assert.equal((await box.check(job.id, 11)).quiet, true);
  assert.deepEqual(box.reads.slice(before).map(read => read.searchParams.get('$skiptoken')), [null, 'next', null, 'next']);
  assert.equal(box.alerts.length, 1);
  assert.equal(listRunStems(job.id).length, 1);
});

test('offline and throttled Outlook polls preserve the last check until recovery or a third failure', async () => {
  const box = mailbox();
  const job = await box.create();
  for (const [elapsed, fault] of [[5, 'offline'], [10, 429], [15, null], [20, 408], [25, 503]]) {
    box.fail = fault;
    assert.equal((await box.check(job.id, elapsed)).quiet, true);
    const saved = findJob(job.id);
    assert.equal(saved.enabled, true);
    assert.equal(saved.outlook.checked, box.start + (elapsed >= 15 ? 15 : 0) * minute);
    assert.deepEqual(saved.outlook.baseline, job.outlook.baseline);
    assert.deepEqual(box.alerts, []);
  }
  const pending = findJob(job.id);
  const review = await box.check(job.id, 30);
  assert.equal(review.outcome, 'Partial');
  assert.match(review.reply, /three checks/);
  assert.doesNotMatch(review.reply, /reply arrived|No incoming|https:/);
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(findJob(job.id).outlook.closed, null);
  assert.equal(findJob(job.id).next_run_at, null);
  assert.equal((await box.check(job.id, 31, pending)).quiet, true);
  assert.equal(box.alerts.length, 1);
});

for (const forced of [false, true]) {
  const phase = forced ? 'renewal after a 401' : 'initial renewal';
  for (const [fault, answer] of [
    ['offline', () => { throw new TypeError('private transport details', { cause: { code: 'ENETUNREACH' } }); }],
    ['408', () => new Response(null, { status: 408 })],
    ['429', () => Response.json({ error: 'too_many_requests' }, { status: 429 })],
    ['503', () => new Response('private service details', { status: 503 })],
    ['temporarily_unavailable', () => Response.json({ error: 'temporarily_unavailable', error_description: 'private details' }, { status: 400 })],
    ['server_error', () => Response.json({ error: 'server_error' }, { status: 400 })],
  ]) {
    test('Outlook ' + phase + ' retries at the next poll and reports a missed reply once · ' + fault, async () => {
      const { box, job, renewals, session } = await renewalWatch(forced);
      box.renewalFailure = answer;
      box.messages.push(mail('missed', box.start + minute));
      const first = await box.check(job.id, 5);
      assert.equal(renewals.length, 1);
      assert.equal(box.reads.length, Number(forced));
      assert.equal(session.status().signedIn, true);
      assert.deepEqual(first, { outcome: 'Finished', quiet: true });
      const waiting = findJob(job.id);
      assert.equal(waiting.enabled, true);
      assert.equal(waiting.next_run_at, job.next_run_at);
      assert.equal(waiting.outlook.failures, 1);
      assert.equal(waiting.outlook.checked, job.outlook.checked);
      assert.deepEqual(waiting.outlook.baseline, job.outlook.baseline);
      assert.deepEqual(waiting.outlook.account, job.outlook.account);
      assert.deepEqual(box.alerts, []);
      assert.deepEqual(listRunStems(job.id), []);
      box.renewalFailure = null;
      assert.match((await box.check(job.id, 10)).reply, /reply arrived/);
      assert.equal(findJob(job.id).outlook.closed, 'Reply received');
      assert.equal(findJob(job.id).outlook.failures, undefined);
      assert.equal((await box.check(job.id, 11, waiting)).quiet, true);
      assert.equal((await box.check(job.id, 15)).quiet, true);
      assert.equal(renewals.length, 2);
      assert.equal(box.reads.at(-1).options.headers.Authorization, 'Bearer fixture-access-2');
      assert.equal(box.alerts.length, 1);
      assert.equal(listRunStems(job.id).length, 1);
      assert.doesNotMatch(JSON.stringify(box.alerts), /private|fixture-access|fixture-refresh/);
    });
  }

  for (const [fault, answer] of [
    ['invalid_grant', () => Response.json({ error: 'invalid_grant', error_description: 'private rejection' }, { status: 400 })],
    ['invalid_client', () => Response.json({ error: 'invalid_client' }, { status: 401 })],
    ['access_denied', () => Response.json({ error: 'access_denied', error_description: 'temporarily_unavailable' }, { status: 403 })],
    ['invalid_scope despite a 503', () => Response.json({ error: 'invalid_scope' }, { status: 503 })],
    ['401 despite a temporary error code', () => Response.json({ error: 'temporarily_unavailable' }, { status: 401 })],
    ['malformed response', () => new Response('private response')],
    ['missing token', () => Response.json({ expires_in: 3600 })],
  ]) {
    test('Outlook ' + phase + ' stops immediately for ' + fault, async () => {
      const { box, job, renewals, session } = await renewalWatch(forced);
      box.renewalFailure = answer;
      const failed = await box.check(job.id, 5);
      assert.equal(failed.outcome, 'Partial');
      assert.equal(session.status().signedIn, fault !== 'invalid_grant');
      if (fault === 'invalid_grant') assert.match(failed.reply, /sign-in changed or expired/);
      const saved = findJob(job.id);
      assert.equal(saved.enabled, false);
      assert.equal(saved.next_run_at, null);
      assert.equal(saved.outlook.failures, undefined);
      assert.equal(saved.outlook.checked, job.outlook.checked);
      assert.deepEqual(saved.outlook.baseline, job.outlook.baseline);
      assert.equal((await box.check(job.id, 10)).quiet, true);
      assert.equal(renewals.length, 1);
      assert.equal(box.reads.length, Number(forced));
      assert.equal(box.alerts.length, 1);
      assert.doesNotMatch(failed.reply + JSON.stringify(box.alerts), /private|fixture-access|fixture-refresh|No incoming/);
    });
  }

  test('only watch reads get a safe indication of temporary ' + phase + ' failure', async () => {
    const { box, session } = await renewalWatch(forced);
    box.renewalFailure = () => Response.json({ error: 'temporarily_unavailable', error_description: 'fixture detail' }, { status: 400 });
    const events = [];
    const send = options => box.deps.send({ method: 'GET', path: '/me/messages' }, { session, onRequest: event => events.push(event), ...options });
    const error = forced ? 'Not executed: Microsoft Graph did not accept the sign-in, and it could not be renewed (fixture detail). Try again later.'
      : 'fixture detail';
    assert.deepEqual(await send({}), { error, not_executed: true });
    assert.deepEqual(await send({ forReview: true }), { error, not_executed: true });
    assert.deepEqual(events.map(event => event.status), forced ? [401, 401] : []);
    events.length = 0;
    assert.deepEqual(await send({ forReview: true, forWatch: true }), {
      error: 'Microsoft 365 sign-in is temporarily unavailable.', renewal_unavailable: true, not_executed: true,
    });
    assert.deepEqual(events, []);
  });
}

test('Outlook counts renewal failures and mailbox outages together until the third failed poll', async () => {
  const { box, job, renewals } = await renewalWatch(false);
  box.renewalFailure = () => new Response(null, { status: 429 });
  assert.equal((await box.check(job.id, 5)).quiet, true);
  box.renewalFailure = null;
  box.fail = 503;
  assert.equal((await box.check(job.id, 10)).quiet, true);
  assert.equal(findJob(job.id).outlook.failures, 2);
  box.fail = 401;
  box.renewalFailure = () => new Response(null, { status: 408 });
  const failed = await box.check(job.id, 15);
  assert.equal(failed.outcome, 'Partial');
  assert.match(failed.reply, /three checks/);
  assert.equal(findJob(job.id).outlook.checked, job.outlook.checked);
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(renewals.length, 3);
  assert.equal(box.alerts.length, 1);
});

test('an Outlook renewal outage at the deadline closes as a failed check', async () => {
  const { box, job } = await renewalWatch(true, 5);
  box.renewalFailure = () => new Response(null, { status: 503 });
  const failed = await box.check(job.id, 5);
  assert.equal(failed.outcome, 'Partial');
  assert.match(failed.reply, /unavailable at the deadline/);
  assert.doesNotMatch(failed.reply, /No incoming|reply arrived/);
  assert.equal(findJob(job.id).outlook.closed, 'Check failed');
  assert.equal(findJob(job.id).next_run_at, null);
  assert.equal(box.alerts.length, 1);
});

for (const change of ['a policy change', 'sign-out']) {
  test(change + ' during a failed Outlook renewal takes precedence over retrying', async () => {
    const { box, job } = await renewalWatch(true);
    box.renewalFailure = () => {
      if (change === 'sign-out') box.account = null;
      else addApprovalRule({ tool: 'graph_request', decision: 'deny' });
      return new Response(null, { status: 503 });
    };
    const failed = await box.check(job.id, 5);
    assert.equal(failed.outcome, 'Partial');
    assert.match(failed.reply, change === 'sign-out' ? /sign-in changed or expired/ : /permission/);
    assert.equal(findJob(job.id).enabled, false);
    assert.equal(findJob(job.id).outlook.failures, undefined);
    assert.equal(box.alerts.length, 1);
  });
}

test('losing the Outlook account before saving a timed-out check takes precedence over retrying', async () => {
  const box = mailbox();
  const job = await box.create();
  const send = async () => { throw new DOMException('untrusted detail', 'TimeoutError'); };
  box.now += 5 * minute;
  assert.equal((await checkOutlook(job, { ...box.deps, send })).quiet, true);
  assert.equal(findJob(job.id).outlook.failures, 1);
  box.now += 5 * minute;
  const update = edit => {
    box.account = null;
    return updateJobs(edit);
  };
  const result = await checkOutlook(findJob(job.id), { ...box.deps, send, update });
  assert.equal(result.outcome, 'Partial');
  assert.match(result.reply, /sign-in changed or expired/);
  assert.doesNotMatch(result.reply, /untrusted detail/);
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(findJob(job.id).outlook.checked, job.outlook.checked);
});

test('an Outlook 401 pauses immediately, keeps history and resumes at the deadline', async () => {
  const box = mailbox();
  const job = await box.create({ until: 9 });
  assert.throws(() => queueJobRun(job.id), /automatically/);
  assert.throws(() => updateJob(job.id, { schedule: 'every 30m' }), /new watch/);
  box.paged = true;
  box.failPage = 401;
  box.messages.push(mail('reply', box.start + minute));
  const result = await box.check(job.id, 5);
  assert.equal(result.outcome, 'Partial');
  assert.doesNotMatch(result.reply, /No incoming|reply arrived/);
  const { items } = await reviewList();
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].watch, { id: job.id, subject });
  assert.equal(items[0].task, 'Outlook reply watch');
  assert.doesNotMatch(items[0].summary, /https:/);
  assert.equal(listRunStems(job.id).length, 1);
  const paused = findJob(job.id);
  assert.equal(paused.enabled, false);
  assert.equal(paused.outlook.checked, box.start);
  assert.match(paused.outlook.gap, /sign-in changed or expired/);
  box.failPage = false;
  assert.equal((await box.check(job.id, 6, job)).quiet, true);
  assert.equal(listRunStems(job.id).length, 1);
  const resumed = setJobEnabled(job.id, true, undefined, box.now);
  assert.equal(Date.parse(resumed.next_run_at), job.outlook.deadline);
  assert.match((await box.check(job.id, 9)).reply, /reply arrived/);
  assert.equal(findJob(job.id).outlook.gap, null);
  assert.equal(listRunStems(job.id).length, 2);
});

test('an Outlook reply or deadline watch preserves the older reply-only mode and also reports an empty deadline', async () => {
  const { watchView } = await import('../src/graph/outlook-watch.js');
  const box = mailbox();
  const job = await box.create({ mode: 'both', until: 3 });
  assert.equal(job.outlook.mode, 'reply');
  assert.equal(watchView(findJob(job.id)).watch.mode, 'both');
  assert.match((await box.check(job.id, 3)).reply, /No incoming reply/);
  assert.equal(box.alerts.length, 1);
  assert.equal(findJob(job.id).enabled, false);
});

test('the deadline alert requires a successful read and ignores replies received after the cutoff', async () => {
  const box = mailbox();
  const job = await box.create({ mode: 'deadline', until: 2 });
  assert.equal(Date.parse(job.next_run_at), job.outlook.deadline);
  box.messages.push(mail('too-late', job.outlook.deadline + 1));
  const result = await box.check(job.id, 7);
  assert.equal(result.outcome, 'Partial');
  assert.match(result.reply, /deadline passed/);
  assert.match(result.reply, /No incoming reply by the deadline/);
  assert.equal(box.alerts.length, 1);
  assert.equal(findJob(job.id).enabled, false);
});

test('a deadline-only watch closes without an alert if a reply arrives', async () => {
  const box = mailbox();
  const job = await box.create({ mode: 'deadline' });
  box.messages.push(mail('reply', box.start + minute));
  assert.equal((await box.check(job.id, 5)).outcome, 'Finished');
  assert.equal(box.alerts.length, 0);
  assert.equal(findJob(job.id).outlook.closed, 'Reply received');
});

test('a reply-only watch expires silently when no incoming mail matched', async () => {
  const box = mailbox();
  const job = await box.create({ until: 5 });
  assert.equal((await box.check(job.id, 5)).outcome, 'Finished');
  assert.equal(box.alerts.length, 0);
  assert.equal(findJob(job.id).outlook.closed, 'Deadline reached');
});

for (const problem of ['account changed', 'expired', 'unreachable', 'missing anchor', 'missing sender']) {
  test(problem + ' cannot produce a false no-reply result', async () => {
    const box = mailbox();
    const job = await box.create({ mode: 'deadline' });
    const before = box.reads.length;
    if (problem === 'account changed') box.account = { ...box.account, username: 'elsewhere@example.org' };
    if (problem === 'expired') box.account = null;
    if (problem === 'unreachable') box.fail = 503;
    if (problem === 'missing anchor') box.messages = [mail('different', box.start + minute)];
    if (problem === 'missing sender') delete box.messages[0].from;
    const result = await box.check(job.id, 62);
    assert.equal(result.outcome, 'Partial');
    assert.doesNotMatch(result.reply, /No incoming|reply arrived/);
    if (['account changed', 'expired'].includes(problem)) {
      assert.equal(box.reads.length, before);
      assert.match(result.reply, /sign-in changed/);
    }
    assert.equal(findJob(job.id).outlook.checked, box.start);
    assert.equal(findJob(job.id).outlook.closed, 'Check failed');
    assert.equal(box.alerts.length, 1);
  });
}

test('a scheduled check stays quiet until a match, including the owner notification and report paths', async () => {
  const box = mailbox();
  const job = await box.create({ until: 3 });
  const due = () => updateJobs(jobs => jobs.map(entry => ({ ...entry, next_run_at: new Date(0).toISOString() })));
  const notices = [], events = [];
  const scheduler = startScheduler({
    ownerNotifies: true, notify: notice => notices.push(notice), onEvent: event => events.push(event),
    runJob: entry => runDirectJobHere(findJob(entry.id), { kind: { run: current => checkOutlook(current, box.deps) } }),
  });
  try {
    due();
    box.now += minute;
    await scheduler.tick();
    assert.equal(events.at(-1)?.result?.quiet, true);
    assert.equal(findJob(job.id).runs, 1);
    assert.equal(Date.parse(findJob(job.id).next_run_at), job.outlook.deadline);
    assert.equal(listRunStems(job.id).length, 0);
    assert.deepEqual(notices, []);
    box.messages.push(mail('new', box.now));
    due();
    box.now += minute;
    await scheduler.tick();
    await scheduler.tick();
    assert.equal(notices.length, 1);
    assert.equal(listRunStems(job.id).length, 1);
    assert.equal(findJob(job.id).enabled, false);
    assert.equal(findJob(job.id).runs, 2);
  } finally { scheduler.stop(); await scheduler.idle(); }
});

test('a watch that could not start at its deadline pauses instead of running every tick', async () => {
  const box = mailbox();
  const job = await box.create();
  updateJobs(jobs => jobs.map(entry => ({ ...entry, next_run_at: new Date(0).toISOString(),
    outlook: { ...entry.outlook, started: box.start - minute, deadline: box.start } })));
  const scheduler = startScheduler({ runJob: async () => { throw new Error('Process unavailable'); } });
  try {
    await scheduler.tick();
    await scheduler.tick();
    assert.equal(findJob(job.id).enabled, false);
    assert.equal(findJob(job.id).runs, 1);
    assert.equal(listRunStems(job.id).length, 1);
  } finally { scheduler.stop(); await scheduler.idle(); }
});

test('reclaiming a dead scheduler cannot replay the interrupted final check of a watch', async () => {
  const box = mailbox();
  const job = await box.create();
  const due = new Date(box.start - minute).toISOString();
  updateJobs(jobs => jobs.map(entry => ({ ...entry, next_run_at: due, last_run_at: due, last_status: 'running',
    outlook: { ...entry.outlook, started: box.start - 2 * minute, deadline: Date.parse(due) } })));
  writeFileSync(LOCK_PATH, JSON.stringify({ owner: 'dead', pid: 2147483647, started: due }));
  const attempts = [], notices = [];
  const scheduler = startScheduler({ notify: notice => notices.push(notice.result.outcome),
    runJob: async entry => { attempts.push(entry.id); return { outcome: 'Crashed' }; } });
  try {
    await scheduler.tick();
    await scheduler.tick();
    assert.deepEqual(attempts, []);
    assert.deepEqual(notices, ['Interrupted']);
    const stopped = findJob(job.id);
    assert.deepEqual([stopped.last_status, stopped.enabled, stopped.next_run_at], ['Interrupted', false, null]);
    assert.equal(listRunStems(job.id).length, 1);
    assert.equal(setJobEnabled(job.id, true).enabled, true, 'the user can still choose to resume');
  } finally { scheduler.stop(); await scheduler.idle(); }
});

test('a new immutable ID delivered in the snapshot second is not missed', async () => {
  const box = mailbox();
  const job = await box.create();
  box.messages.push(mail('new', Math.floor(box.start / 1000) * 1000));
  await box.check(job.id, 5);
  assert.equal(box.alerts.length, 1);
});

test('expired sign-in, unsafe web links and changed selection never supply actions for another mailbox', async () => {
  const box = mailbox();
  box.messages[0].webLink = 'https://outlook.office.com.attacker.invalid/inbox';
  const { rows } = await box.picker.threads();
  box.messages = [mail('other', box.start - minute)];
  await assert.rejects(box.picker.watch(rows[0].choice, null, 'reply', 5, box.start + minute), /whole Outlook thread/);
  assert.deepEqual(readJobs(), []);
  box.messages[0].webLink = 'https://outlook.office.com.attacker.invalid/inbox';
  const job = await box.create();
  assert.equal(scheduleView().jobs[0].watch.link, '');
  box.fail = 401;
  const result = await box.check(job.id, 5);
  assert.match(result.reply, /sign-in changed or expired/);
  assert.doesNotMatch(result.reply, /attacker/);
  assert.equal(findJob(job.id).enabled, false);
});

test('an Outlook brief link can highlight only a unique matching conversation from the signed-in mailbox', async () => {
  const box = mailbox();
  const link = box.messages[0].webLink;
  const view = await box.picker.threads('', link);
  assert.equal(view.suggested, view.rows[0].choice);
  assert.equal((await box.picker.threads('', link + 'different')).suggested, undefined);
  box.messages.push(mail('other', box.start, { webLink: link, conversationId: 'other' }));
  assert.equal((await box.picker.threads('', link)).suggested, undefined);
  assert.ok(box.reads.every(read => read.pathname.endsWith('/me/messages') && !read.searchParams.has('$filter')));
});

test('an Outlook trigger binds the saved account and checks only fresh Inbox headers, once per matching ID', async () => {
  const { armEventTask, eventDefinition } = await import('../src/event-triggers.js');
  const { eventTarget } = await import('../src/event-sources.js');
  const { messageStamp } = await import('../src/reply-watch.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const box = mailbox();
  const target = eventTarget({ source: 'outlook' }, box.deps);
  const fields = { name: 'Contracts', source: 'outlook', action: 'notify', filter: "o'brien", sender: 'other@example.org' };
  assert.equal(box.reads.length, 0);
  box.messages.push(mail('existing', box.now));
  const job = await armEventTask(eventDefinition(target, fields), box.deps);
  const run = () => runJobHere(job.id, { eventSources: box.deps, notify: notice => box.alerts.push(notice) });
  box.now += minute;
  box.messages.push(mail('my-draft', box.now, { isDraft: true }), mail('other', box.now, { subject: 'other' }),
    mail('my-mail', box.now, { sender: email(box.account.username) }),
    mail('my-alias', box.now, { sender: email(' ALIAS@example.org ') }),
    mail('missing-from', box.now, { from: undefined, sender: email(fields.sender) }),
    mail('other-from', box.now, { from: email('someone@example.org'), sender: email(fields.sender) }),
    mail('new-arrival', box.now, { from: email('OTHER@example.org'), sender: email('delegate@example.org') }));
  const result = await run();
  assert.match(result.reply, /other@example.org.*O'Brien contract/);
  assert.equal(result.notice.message, 'A new Outlook message matched.');
  assert.deepEqual(findJob(job.id).event.seen, [messageStamp('existing'), messageStamp('new-arrival')]);
  assert.equal(findJob(job.id).enabled, true);
  assert.equal((await run()).quiet, true);
  assert.equal(box.alerts.length, 1);
  assert.doesNotMatch(JSON.stringify(box.alerts), /new-arrival|@|O'Brien|test-token/);
  assert.doesNotMatch(readFileSync(SCHEDULE_PATH, 'utf8'), /new-arrival|test-token|private-conversation-id|alias@example/);
  assert.equal(box.reads.filter(read => read.pathname === '/v1.0/me').length, 3);
  for (const { pathname, searchParams, options } of box.reads) {
    assert.equal(options.method, 'GET');
    if (pathname === '/v1.0/me') {
      assert.equal(searchParams.get('$select'), 'mail,userPrincipalName');
      continue;
    }
    assert.equal(pathname, '/v1.0/me/mailFolders/inbox/messages');
    assert.match(searchParams.get('$filter'), /^receivedDateTime ge \d{4}-/);
    assert.doesNotMatch(searchParams.get('$select'), /body|attachment/i);
    assert.match(JSON.stringify(options.headers), /ImmutableId/);
  }
  box.account = { ...box.account, signed_in_at: new Date(box.now).toISOString() };
  const calls = box.reads.length;
  assert.equal((await run()).outcome, 'Partial');
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(box.reads.length, calls);
});

test('an Outlook trigger excludes all current self addresses even without a From filter and needs a valid profile', async () => {
  const { armEventTask, checkEventTask, eventDefinition } = await import('../src/event-triggers.js');
  const { eventTarget } = await import('../src/event-sources.js');
  const box = mailbox();
  const job = await armEventTask(eventDefinition(eventTarget({ source: 'outlook' }, box.deps),
    { source: 'outlook', action: 'notify', name: 'Inbox' }), box.deps);
  box.now += minute;
  box.profile = { mail: ' New-Alias@example.org ', userPrincipalName: 'principal@example.org' };
  box.messages.push(mail('self', box.now, { from: email(box.account.username) }),
    mail('own-mail', box.now, { from: email('new-alias@example.org') }),
    mail('own-upn', box.now, { sender: email('PRINCIPAL@example.org') }),
    mail('absent', box.now, { from: null }));
  assert.equal((await checkEventTask(job, box.deps)).quiet, true);
  const saved = findJob(job.id);
  assert.deepEqual(saved.event.seen, []);
  assert.equal(saved.event.checked, box.now);
  box.now += minute;
  box.profile = { mail: null };
  box.messages.push(mail('unverified', box.now));
  assert.equal((await checkEventTask(saved, box.deps)).outcome, 'Partial');
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(findJob(job.id).event.checked, saved.event.checked);
  assert.equal(box.reads.at(-1).pathname, '/v1.0/me');
});

test('an incomplete Outlook event window cannot start a task, leak data or advance the cursor', async () => {
  const { armEventTask, eventDefinition } = await import('../src/event-triggers.js');
  const { eventTarget } = await import('../src/event-sources.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const box = mailbox();
  const job = await armEventTask(eventDefinition(eventTarget({ source: 'outlook' }, box.deps),
    { source: 'outlook', action: 'run', prompt: 'Check for contracts.', name: 'Review' }, 'auto'), box.deps);
  box.now += minute;
  box.page = () => ({ value: [mail('private-new', box.now)],
    '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=next' });
  const result = await runJobHere(job.id, { eventSources: box.deps, createAgent: () => assert.fail('unexpected model') });
  assert.equal(result.outcome, 'Partial');
  assert.equal(findJob(job.id).event.checked, job.event.checked);
  assert.equal(findJob(job.id).enabled, false);
  assert.doesNotMatch(JSON.stringify(result), /private-new|O'Brien|@example.org/);
});

test('temporary Outlook failure retries the same window while access denial pauses immediately', async () => {
  const { armEventTask, eventDefinition } = await import('../src/event-triggers.js');
  const { eventTarget } = await import('../src/event-sources.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const box = mailbox();
  const job = await armEventTask(eventDefinition(eventTarget({ source: 'outlook' }, box.deps),
    { source: 'outlook', action: 'notify', name: 'Review' }), box.deps);
  const run = () => runJobHere(job.id, { eventSources: box.deps, notify: notice => box.alerts.push(notice) });
  box.now += 5 * minute;
  box.messages.push(mail('missed', box.now));
  box.fail = 503;
  assert.equal((await run()).quiet, true);
  assert.equal(findJob(job.id).event.checked, job.event.checked);
  assert.equal(box.alerts.length, 0);
  box.now += 5 * minute;
  box.fail = null;
  assert.match((await run()).reply, /other@example.org/);
  const inboxReads = box.reads.filter(read => read.pathname.endsWith('/inbox/messages'));
  assert.equal(inboxReads.length, 3);
  assert.equal(inboxReads.at(-1).searchParams.get('$filter'), inboxReads.at(-2).searchParams.get('$filter'));
  assert.equal((await run()).quiet, true);
  box.fail = 403;
  assert.equal((await run()).outcome, 'Partial');
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(box.alerts.length, 2);
});
