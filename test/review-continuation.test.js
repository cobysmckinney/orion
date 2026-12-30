// Real schedule/session/engine boundaries. No model, account or external service.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { agentFixture, baseConfig, removeTree } from './helpers/fixture-home.js';
import { recordingUi } from './helpers/agent-ui.js';

const { root, workspace, quitAfter } = agentFixture('review-continuation');
const { CONFIG_DIR, CONFIG_PATH, APPROVALS_PATH, SCHEDULE_RUNS_DIR } = await import('../src/constants.js');
const { createAgent } = await import('../src/agent.js');
const { addJob, findJob, setJobEnabled, updateJobs } = await import('../src/schedule.js');
const { runJobHere, startScheduler } = await import('../src/scheduler.js');
const { lastRun, runStem, writeRunRecord } = await import('../src/run-records.js');
const { deleteSession } = await import('../src/sessions.js');
const { reviewList, reviewDetail, continueReview, setReviewed } = await import('../src/desktop/run-review.js');
const { callsWith, final, scripted } = await import('./helpers/model-replies.js');
const { claimProposal } = await import('../src/review-proposals.js');
const { createHeadlessUI } = await import('../src/headless-ui.js');
const { executionFacts, executionOutcome } = await import('../src/run-outcome.js');
const { createBot } = await import('../src/bots.js');
const { jobActionFromDesktop, scheduleView } = await import('../src/desktop/data.js');

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig);
});

const deps = { processHooks: false, loadCustomTools: async () => [] };
let serial = 0;
async function scheduled({ name = 'make_directory', args, bot, path = 'proposal-' + ++serial, mode = 'ask' } = {}) {
  const job = addJob({ name: 'Review fixture', schedule: 'every 1h', botId: bot?.id, workspace,
    prompt: 'PRIVATE fixture instruction', approvalMode: mode });
  const result = await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...deps, ...options, executeLlmCall:
      scripted(callsWith(name, args ?? { path }), final('Review this result.')) }),
  });
  assert.ok(result.sessionId, JSON.stringify(result));
  const run = lastRun(job.id);
  const stem = runStem(run.started);
  const id = [bot?.id ?? 'main', job.id, stem].join('/');
  const detail = await reviewDetail(id);
  const record = join(SCHEDULE_RUNS_DIR, job.id, '.review-actions');
  return { job, stem, id, detail, path, run, record, ticket: detail.continuation?.ticket };
}

async function chat(answer, extra = {}) {
  const prompts = [];
  const ui = recordingUi({ also: ['toolFinished', 'endRun'] });
  ui.confirmTool = async (tool, options) => {
    prompts.push({ tool, options });
    return typeof answer === 'function' ? answer(tool) : answer;
  };
  let requests = 0;
  const agent = quitAfter(createAgent(ui, { ...deps, ...extra, executeLlmCall: async () => {
    requests++; throw new Error('A reviewed action must not send a model request.');
  } }));
  await agent.start();
  return { agent, ui, prompts, get requests() { return requests; },
    async reviewAction(request, settle) {
      const state = await agent.reviewAction(request);
      await settle(state);
      return state;
    } };
}

test('review creates only the checked missing folder through a fresh, mandatory engine approval', async () => {
  const { job, id, detail, record, run, path, ticket } = await scheduled({ path: 'New Reports' });
  assert.equal(run.review.skipped, 1);
  assert.deepEqual(run.review.lastSkipped, { kind: 'make_directory', reason: 'restricted' });
  assert.deepEqual(run.review.steps, [{ kind: 'make_directory', status: 'skipped' }]);
  assert.equal(detail.actions[0].approvalStatus, 'skipped');
  assert.equal(detail.continuation?.state, 'ready', JSON.stringify({ detail, run }));
  assert.equal(detail.continuation.folder, path);
  assert.equal(detail.continuation.parent, workspace);
  assert.equal(existsSync(path), false);
  const list = await reviewList();
  assert.equal(list.items[0].continuation, 'ready');
  assert.equal(list.items[0].id, id);
  assert.doesNotMatch(JSON.stringify(list), new RegExp(ticket + '|PRIVATE|' + path));
  assert.doesNotMatch(readFileSync(record, 'utf8'), new RegExp('PRIVATE|' + path + '|' + job.id + '|make_directory'));
  const host = await chat(true);
  assert.equal(await continueReview(id, ticket, host), 'completed', JSON.stringify(host.ui.events));
  assert.ok(existsSync(path));
  assert.equal(host.prompts.length, 1);
  assert.equal(host.prompts[0].options.allowAlways, false);
  assert.equal(host.prompts[0].tool.reviewRequired, true);
  assert.equal(host.prompts[0].options.approvalReason, 'review');
  assert.equal(host.prompts[0].options.skippedReason, 'restricted');
  assert.equal(host.requests, 0);
  assert.equal(host.agent.sessionSnapshot().taskEvidence.actions[0].state, 'submitted');
  assert.equal((await reviewDetail(id)).continuation.state, 'completed');
  await assert.rejects(continueReview(id, ticket, host));
  assert.equal(host.prompts.length, 1);
});

test('edits stay in the original folder, require fresh approval and do not revive the original action', async () => {
  const { id, ticket, path } = await scheduled();
  const host = await chat(true);
  for (const name of ['../secret', 'target.exe/child', '.hidden', 'nul', 'C:\\elsewhere', 'target ', '..']) {
    await assert.rejects(continueReview(id, ticket, host, { name }));
  }
  await assert.rejects(continueReview(id, ticket, host, { name: 'changed', text: 'Change tool' }));
  assert.equal(host.prompts.length, 0);
  assert.equal(await continueReview(id, ticket, host, { name: 'New folder' }), 'completed');
  assert.ok(existsSync('New folder'));
  assert.equal(existsSync(path), false);
  assert.equal(host.prompts.length, 1);
  assert.equal(host.prompts[0].tool.args.path, join(workspace, 'New folder'));
  await assert.rejects(continueReview(id, ticket, host));
});

test('review a new plain note from the saved host result, edit, approve once and verify its contents', async () => {
  const args = { path: 'Report.txt', old_str: '', new_str: 'Check the stock figures again next week.' };
  const { id, ticket, detail, record } = await scheduled({ name: 'edit_file', args });
  assert.equal(detail.continuation?.state, 'ready', JSON.stringify(detail));
  assert.equal(detail.continuation.filename, 'Report.txt');
  assert.equal(detail.continuation.text, args.new_str);
  assert.doesNotMatch(readFileSync(record, 'utf8'), /figures|Report\.txt/i, 'the ticket store is not a second copy');
  const host = await chat(true);
  for (const edit of [{ name: 'note.cmd', text: 'Run it' }, { name: 'note.txt', text: 'password = secret' },
    { name: 'note.txt' }, { name: 'note.txt', text: 'test', overwrite: true }]) {
    await assert.rejects(continueReview(id, ticket, host, edit));
  }
  assert.equal(host.prompts.length, 0);
  const edit = { name: 'Follow up.txt', text: 'Check the revised stock figures next month.' };
  assert.equal(await continueReview(id, ticket, host, edit), 'completed', JSON.stringify(host.ui.events));
  assert.equal(host.prompts.length, 1);
  assert.equal(host.prompts[0].tool.args.new_str, edit.text);
  assert.equal(host.prompts[0].tool.reviewRequired, true);
  assert.equal(readFileSync(edit.name, 'utf8'), edit.text);
  assert.equal(existsSync(args.path), false);
  assert.equal(host.requests, 0);
  assert.equal(host.agent.sessionSnapshot().replyRecords.at(-1).actions[0].state, 'verified');
  assert.equal(host.agent.sessionSnapshot().taskEvidence.actions[0].state, 'verified');
  assert.equal((await reviewDetail(id)).continuation.state, 'completed');
  await assert.rejects(continueReview(id, ticket, host, edit));
});

test('creating a text note cannot replace another file even if it appears during confirmation', async () => {
  const args = { path: 'collision.txt', old_str: '', new_str: 'This is a note.' };
  const { id, ticket } = await scheduled({ name: 'edit_file', args });
  const host = await chat(() => { writeFileSync(args.path, 'Newer file'); return true; });
  assert.equal(await continueReview(id, ticket, host), 'blocked');
  assert.equal(readFileSync(args.path, 'utf8'), 'Newer file');
});

test('a stored request cannot promote sensitive notes, executable files or replacements into eligible actions', async () => {
  for (const [path, new_str, old_str = ''] of [['private.txt', 'Customer info at me@example.test'],
    ['draft.cmd', 'harmless'], ['guide.txt', 'ordinary text', 'an edit'], ['credentials.txt', 'password = fake-fixture-only']]) {
    const { detail, ticket } = await scheduled({ name: 'edit_file', args: { path, old_str, new_str } });
    assert.equal(ticket, undefined);
    assert.doesNotMatch(JSON.stringify(detail.continuation ?? {}), /fake-fixture-only|me@example/);
    assert.equal(existsSync(path), false);
  }
});

test('a declined review remains spent across dismiss, undo and opening a fresh chat', async () => {
  const { id, ticket, path } = await scheduled();
  const first = await chat(false);
  assert.equal(await continueReview(id, ticket, first), 'denied');
  assert.equal(first.agent.sessionSnapshot().taskEvidence.actions[0].approvalStatus, 'denied');
  assert.equal(first.prompts.length, 1);
  await first.agent.quit();
  await setReviewed(id, true);
  assert.deepEqual((await reviewList()).items, []);
  await setReviewed(id, false);
  const other = await chat(true);
  assert.deepEqual((await reviewDetail(id)).continuation, { state: 'denied' });
  await assert.rejects(continueReview(id, ticket, other));
  assert.equal(other.prompts.length, 0);
  assert.equal(existsSync(path), false);
});

test('a recurring task cannot revive a declined destination until its instructions change', async () => {
  const { job, id, ticket, path, record } = await scheduled();
  const host = await chat(false);
  assert.equal(await continueReview(id, ticket, host, { name: 'Edited request' }), 'denied');
  assert.doesNotMatch(readFileSync(record, 'utf8'), new RegExp('PRIVATE|Edited request|' + path));
  const again = async target => {
    await runJobHere(job.id, { createAgent: (ui, options) => createAgent(ui, { ...deps, ...options,
      executeLlmCall: scripted(callsWith('make_directory', { path: target }), final()) }) });
    const run = lastRun(job.id);
    return reviewDetail(['main', job.id, runStem(run.started)].join('/'));
  };
  for (const name of [path, 'Edited request']) {
    const next = await again(name);
    assert.equal(next.actions[0].approvalStatus, 'denied');
    assert.equal(next.continuation, undefined);
    assert.equal(existsSync(name), false);
  }
  assert.equal((await again('Another target')).continuation.state, 'ready');
  updateJobs(jobs => jobs.map(item => item.id === job.id ? { ...item, prompt: 'Create the requested folder after review' } : item));
  assert.equal((await again(path)).continuation.state, 'ready');
});

test('a racing review cannot prompt twice and a dismissal while the card is open cancels dispatch', async () => {
  const { id, ticket, path } = await scheduled();
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const host = await chat(() => { entered.resolve(); return finish.promise; });
  const work = continueReview(id, ticket, host);
  await entered.promise;
  try {
    assert.equal((await reviewDetail(id)).continuation.state, 'checking');
    await assert.rejects(continueReview(id, ticket, host));
    await setReviewed(id, true);
    await setReviewed(id, false);
  } finally { finish.resolve(true); }
  assert.equal(await work, 'blocked');
  assert.equal(host.prompts.length, 1);
  assert.equal(existsSync(path), false);
  assert.equal((await reviewDetail(id)).continuation.state, 'blocked');
  await assert.rejects(continueReview(id, ticket, host));
});

test('dismissal invalidates the old button and only a fresh preview can start review', async () => {
  const { id, ticket, path } = await scheduled();
  await setReviewed(id, true);
  const host = await chat(true);
  await assert.rejects(continueReview(id, ticket, host));
  await setReviewed(id, false);
  const next = (await reviewDetail(id)).continuation;
  assert.notEqual(next.ticket, ticket);
  await assert.rejects(continueReview(id, ticket, host));
  assert.equal(existsSync(path), false);
  assert.equal(await continueReview(id, next.ticket, host), 'completed');
});

for (const change of ['new deny', 'task changed', 'job running', 'destination exists', 'replaced parent', 'session deleted', 'newer report']) {
  test('review rechecks at dispatch after the prompt • ' + change, async () => {
    const dir = 'check-' + ++serial;
    mkdirSync(dir);
    const { id, job, path, ticket, run } = await scheduled({ path: join(dir, 'leaf') });
    assert.ok(ticket);
    const host = await chat(() => {
      if (change === 'new deny') writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: 'make_directory', decision: 'deny' }] }));
      if (change === 'task changed') updateJobs(jobs => jobs.map(row => ({ ...row, prompt: 'Different instruction' })));
      if (change === 'job running') updateJobs(jobs => jobs.map(row => ({ ...row, last_status: 'running' })));
      if (change === 'destination exists') writeFileSync(path, 'preexisting');
      if (change === 'replaced parent') { renameSync(dir, dir + '-old'); mkdirSync(dir); }
      if (change === 'session deleted') deleteSession(run.session);
      if (change === 'newer report') {
        const later = new Date().toISOString();
        writeRunRecord(job, { started: later, finished: later, outcome: 'Finished', reply: 'Later' });
      }
      return true;
    });
    assert.equal(await continueReview(id, ticket, host), 'blocked', JSON.stringify(host.ui.events));
    assert.equal(host.prompts.length, 1);
    if (change === 'destination exists') assert.equal(readFileSync(path, 'utf8'), 'preexisting');
    else assert.equal(existsSync(path), false);
    assert.equal((await reviewDetail(id)).continuation.state, 'blocked');
  });
}

test('expiry and future run dates are checked using the host clock, including while the card is open', async t => {
  const { id, ticket, path, run } = await scheduled();
  const started = Date.parse(run.started);
  const actual = Date.now;
  let now;
  t.mock.method(Date, 'now', () => now ?? actual());
  now = started - 1;
  assert.deepEqual((await reviewDetail(id)).continuation, { state: 'stale' });
  now = undefined;
  const host = await chat(() => { now = started + 86400000; return true; });
  assert.equal(await continueReview(id, ticket, host), 'blocked');
  assert.equal(existsSync(path), false);
  now = undefined;
  const second = await scheduled();
  now = Date.parse(second.run.started) + 86400000;
  assert.deepEqual((await reviewDetail(second.id)).continuation, { state: 'expired' });
  await assert.rejects(continueReview(second.id, second.ticket, host));
});

test('a valid ticket is tied to its job, owner, receipt, normal interactive host and one dispatch', async () => {
  const one = await scheduled();
  const two = await scheduled();
  const host = await chat(true);
  await assert.rejects(continueReview(one.id, two.ticket, host));
  await assert.rejects(continueReview(one.id.replace('main/', 'baadbeef/'), one.ticket, host));
  await assert.rejects(host.agent.reviewAction({ target: one.path, stillValid: () => true }));
  const { request, settle } = await claimProposal(one.job, one.stem, one.ticket);
  await assert.rejects(host.agent.reviewAction({ ...request, target: two.path }));
  await assert.rejects((await chat(true, { headless: true })).agent.reviewAction(request));
  await assert.rejects(host.agent.reviewAction(request));
  await settle('uncertain');
  assert.equal((await reviewDetail(one.id)).continuation.state, 'uncertain');
  assert.equal(host.prompts.length, 0);
  assert.equal(existsSync(one.path) || existsSync(two.path), false);
});

test('a corrupt or missing ticket never enables a continuation from a report or a backup', async () => {
  const { record, id, ticket, path } = await scheduled();
  writeFileSync(record + '.bak', readFileSync(record));
  writeFileSync(record, '{');
  const host = await chat(true);
  assert.equal((await reviewDetail(id)).continuation, undefined);
  await assert.rejects(continueReview(id, ticket, host));
  assert.equal(host.prompts.length, 0);
  assert.equal(existsSync(path), false);
});

test('no proposal for a linked, hidden, multi-level, missing-parent or external destination', async () => {
  const elsewhere = join(root, 'other');
  mkdirSync(elsewhere);
  const link = join(workspace, 'relinked');
  symlinkSync(elsewhere, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const path of [join(elsewhere, 'outside'), join(link, 'through-link'), '.hidden', 'missing-parent/leaf', 'name\u202ewithdirection']) {
    const { detail, record } = await scheduled({ path });
    assert.equal(detail.continuation, undefined, path);
    assert.equal(existsSync(record), false);
  }
});

test('a policy block stays distinct from an unattended skip and generates no ticket', async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: 'make_directory', decision: 'deny' }] }));
  const { run, detail, record } = await scheduled();
  assert.equal(run.approval.refused, 0);
  assert.equal(run.review.blocked, 1);
  assert.equal(detail.actions[0].approvalStatus, 'blocked');
  assert.equal(detail.continuation, undefined);
  assert.equal(existsSync(record), false);
  assert.equal(executionOutcome({ outcome: 'Finished', review: run.review }), 'Partial');
  assert.deepEqual((await reviewList()).items[0].review, { skipped: 0, blocked: 1, denied: 0, uncertain: 0 });
});

test('report facts are bounded and use fixed labels, even without matching session receipts', () => {
  const ui = createHeadlessUI();
  for (let i = 0; i < 25; i++) ui.toolFinished({ name: 'PRIVATE_tool', args: { secret: 'PRIVATE' } },
    { error: 'PRIVATE', denied: true, not_executed: true, approval_status: 'skipped' });
  ui.toolFinished({ name: 'edit_file' }, { not_executed: true, denied: true, approval_status: 'denied' });
  ui.toolFinished({ name: 'graph_request' }, { denied: true, not_executed: true, approval_status: 'blocked' });
  ui.toolFinished({ name: 'delete_path' }, { timed_out: true });
  ui.toolFinished({ name: 'read_file' }, { timed_out: true });
  assert.equal(ui.refusedSteps, 25);
  assert.equal(ui.review.uncertain, 1);
  assert.equal(ui.review.denied, 1);
  assert.equal(ui.review.blocked, 1);
  assert.equal(ui.review.steps.length, 20);
  assert.doesNotMatch(JSON.stringify(ui.review), /PRIVATE|secret/);
  assert.deepEqual(executionFacts({ review: { ...ui.review, args: 'PRIVATE', steps: [
    { kind: 'PRIVATE', status: 'skipped' }, { kind: 'browser', status: 'denied', body: 'PRIVATE' },
    { kind: 'browser', status: 'denied' }, { kind: 'constructor', status: 'skipped' },
  ] } }).review.steps, [{ kind: 'browser', status: 'denied' }]);
});

test('the last skipped step survives the twenty-step limit and never comes from tool output', () => {
  const ui = createHeadlessUI();
  const skipped = { not_executed: true, denied: true, approval_status: 'skipped', error: 'PRIVATE', reason: 'managed' };
  for (let i = 0; i < 20; i++) {
    const tool = { name: 'edit_file' };
    ui.skippedApproval(tool, 'restricted');
    ui.toolFinished(tool, skipped);
  }
  const folder = { name: 'make_directory', args: { path: 'PRIVATE' } };
  ui.skippedApproval(folder, 'rule');
  ui.toolFinished(folder, skipped);
  ui.toolFinished({ name: 'move_path' }, { ...skipped, approval_status: 'blocked' });
  ui.toolFinished({ name: 'run_shell' }, { ...skipped, approval_status: 'denied' });
  assert.equal(ui.review.skipped, 21);
  assert.equal(ui.review.steps.length, 20);
  assert.ok(ui.review.steps.every(step => step.kind === 'edit_file'));
  assert.deepEqual(ui.review.lastSkipped, { kind: 'make_directory', reason: 'rule' });
  assert.doesNotMatch(JSON.stringify(ui.review), /PRIVATE|managed/);
  const facts = lastSkipped => executionFacts({ review: { ...ui.review, lastSkipped } }).review.lastSkipped;
  assert.deepEqual(facts({ ...ui.review.lastSkipped, args: 'PRIVATE' }), ui.review.lastSkipped);
  for (const value of [{ kind: 'PRIVATE', reason: 'rule' }, { kind: 'constructor', reason: 'rule' },
    { kind: 'make_directory', reason: 'PRIVATE' }, { kind: 'make_directory', reason: '__proto__' }, null]) {
    assert.equal(facts(value), undefined);
  }
  ui.toolFinished({ name: 'browser' }, skipped);
  assert.equal(ui.review.lastSkipped, undefined, 'a later skip without a decision must not inherit an earlier reason');
});

test('a late-finishing helper cannot replace a more recent approval decision', () => {
  const ui = createHeadlessUI();
  const skipped = { denied: true, not_executed: true, approval_status: 'skipped' };
  const first = { name: 'edit_file' }, later = { name: 'make_directory' };
  ui.skippedApproval(first, 'restricted');
  ui.skippedApproval(later, 'rule');
  ui.toolFinished(later, skipped);
  ui.toolFinished(first, skipped);
  assert.equal(ui.review.skipped, 2);
  assert.deepEqual(ui.review.lastSkipped, { kind: 'make_directory', reason: 'rule' });
});

test('a real twenty-first skip is saved with its own reason even when no step slot remains', async () => {
  const { finishReply } = await import('../src/api.js');
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: 'make_directory', decision: 'ask' }] }));
  const job = addJob({ name: 'Many changes', schedule: 'every 1h', workspace, prompt: 'Review changes.', approvalMode: 'ask' });
  const request = (id, name, args) => finishReply({ role: 'assistant', content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
  const replies = Array.from({ length: 20 }, (_, i) => request('note-' + i, 'edit_file',
    { path: 'draft-' + i + '.txt', old_str: '', new_str: 'PRIVATE' }));
  replies.push(request('folder', 'make_directory', { path: 'last-folder' }));
  await runJobHere(job.id, { createAgent: (ui, options) =>
    createAgent(ui, { ...deps, ...options, executeLlmCall: scripted(...replies, final()) }) });
  const { items } = await reviewList();
  const detail = await reviewDetail(items[0].id);
  assert.equal(detail.review.skipped, 21);
  assert.equal(detail.review.steps.length, 20);
  assert.ok(detail.review.steps.every(step => step.kind === 'edit_file'));
  assert.deepEqual(detail.review.lastSkipped, { kind: 'make_directory', reason: 'rule' });
  assert.equal(detail.continuation, undefined);
  assert.doesNotMatch(JSON.stringify(detail.review), /PRIVATE|last-folder|draft-/);
  assert.equal(existsSync('last-folder'), false);
});

test('a specialist’s proposal can only run in its owner’s live context', async () => {
  const bot = createBot({ name: 'Research', mission: 'Review the report.', workspace });
  const other = createBot({ name: 'Second', mission: 'Review the report.', workspace });
  const one = await scheduled({ bot });
  assert.ok(one.ticket, JSON.stringify(one.detail));
  const wrong = await chat(true, { scheduledBot: other.id });
  assert.equal(await continueReview(one.id, one.ticket, wrong), 'blocked');
  assert.equal(wrong.prompts.length, 0);
  const two = await scheduled({ bot });
  const right = await chat(true, { scheduledBot: bot.id });
  assert.equal(await continueReview(two.id, two.ticket, right), 'completed');
  assert.equal(existsSync(one.path), false);
  assert.equal(existsSync(two.path), true);
});

test('pre-dispatch checkpoint failure cannot create anything', async () => {
  const { id, ticket, path } = await scheduled();
  const host = await chat(true, { saveRecovery() { throw new Error('Fixture unavailable'); } });
  assert.equal(await continueReview(id, ticket, host), 'blocked');
  assert.equal(host.prompts.length, 0);
  assert.equal(existsSync(path), false);
});

for (const specialist of [false, true]) test('desktop approval accepts only its chat’s answer • ' +
    (specialist ? 'existing specialist' : 'new main chat'), { timeout: 15000 }, async t => {
  const { createChatManager } = await import('../src/desktop/chats.js');
  const { installAutomationHandlers } = await import('../src/desktop/automation-handlers.js');
  const { botChatDirectory } = await import('../src/desktop/bots-data.js');
  const bot = specialist ? createBot({ name: 'Approver', mission: 'Review the proposal.', workspace }) : null;
  const { id, ticket, path } = await scheduled({ bot });
  const shown = Promise.withResolvers(), ready = Promise.withResolvers(), ended = Promise.withResolvers();
  let requests = 0, answered = false;
  const manager = createChatManager({ createAgent, bots: botChatDirectory, send(event) {
    if (event.type === 'prompt') shown.resolve(event);
    if (answered && event.type === 'chats:status' && event.chats.every(row => row.status !== 'working' && row.status !== 'awaiting_approval')) ended.resolve();
  }, agentDependencies: { ...deps, executeLlmCall: async () => { requests++; throw new Error('Unexpected request'); } } });
  t.after(() => manager.quitAll());
  const handlers = new Map();
  installAutomationHandlers({ handle: (channel, fn) => handlers.set(channel, fn), chats: manager });
  const first = manager.start({ onReady: ready.resolve, onSetupRequired: ready.reject });
  await ready.promise;
  const existing = specialist ? manager.openBot(bot.id).id : null;
  if (existing) await manager.whenStarted(existing);
  const { chatId } = await handlers.get('review-continue')(id, ticket);
  assert.notEqual(chatId, first);
  if (specialist) assert.equal(chatId, existing);
  assert.equal(manager.get(chatId).botId, bot?.id ?? null);
  const card = await shown.promise;
  assert.equal(card.chatId, chatId);
  assert.equal(card.reviewRequired, true);
  assert.equal(card.allowAlways, false);
  assert.equal(card.kind, 'confirm');
  assert.equal(manager.answer(first, card.id, 'approve'), false);
  assert.equal(existsSync(path), false);
  answered = true;
  assert.equal(manager.answer(chatId, card.id, 'approve'), true);
  await ended.promise;
  assert.equal(requests, 0);
  assert.equal(existsSync(path), true);
  assert.equal((await handlers.get('review-detail')(id)).continuation.state, 'completed');
  assert.equal(manager.get(first).agent.conversation.length, 0);
  assert.equal(manager.get(chatId).agent.conversation.some(entry => entry.role === 'tool' || entry.tool_calls), false);
  await assert.rejects(handlers.get('review-continue')(id, ticket));
});

test('IPC only accepts a bounded run id, opaque ticket and a scoped revocation with its owner', async () => {
  const { methodForChannel } = await import('../src/desktop/ipc/index.js');
  const { checkArguments } = await import('../src/desktop/ipc/contract.js');
  const next = methodForChannel('review-continue');
  const remove = methodForChannel('permission-revoke');
  const ticket = '0123456789abcdef';
  assert.deepEqual(checkArguments(next, ['main/abc/run', ticket]), ['main/abc/run', ticket]);
  const edited = { name: 'new.txt', text: 'Revised note' };
  assert.deepEqual(checkArguments(next, ['main/abc/run', ticket, edited]), ['main/abc/run', ticket, edited]);
  for (const edit of [{ path: 'injected' }, { name: '../escape' }, { name: 'a', text: 1 },
    { name: 'ok', path: 'extra' }, { name: 'new.txt', text: 'x'.repeat(701) }, { name: 'A:notes' }]) {
    assert.throws(() => checkArguments(next, ['main/abc/run', ticket, edit]));
  }
  for (const bad of ['', '0'.repeat(17), 'AAAAAAAAAAAAAAAA', null, { path: 'injected' }]) {
    assert.throws(() => checkArguments(next, ['main/abc/run', bad]));
  }
  assert.throws(() => checkArguments(next, ['x'.repeat(161), ticket]));
  assert.throws(() => checkArguments(remove, ['always', null, ticket]));
  assert.throws(() => checkArguments(remove, ['task', '../elsewhere', ticket]));
  assert.throws(() => checkArguments(remove, ['bot', '12345678', 'stale']));
  assert.deepEqual(checkArguments(remove, ['task', null, ticket]), ['task', null, ticket]);
  assert.deepEqual(checkArguments(remove, ['bot', '12345678', ticket]), ['bot', '12345678', ticket]);
});

test('a fresh process recovers a ready review but never reopens an interrupted decision', async () => {
  const { execFileSync } = await import('node:child_process');
  const { id, job, path, ticket, stem } = await scheduled();
  const readFromNewProcess = () => {
    const module = new URL('../src/desktop/run-review.js', import.meta.url);
    const guard = new URL('./helpers/machine-guard.js', import.meta.url);
    const code = `import { reviewDetail } from ${JSON.stringify(module.href)};
      const detail = await reviewDetail(process.argv[1]);
      process.stdout.write(JSON.stringify(detail.continuation));`;
    return JSON.parse(execFileSync(process.execPath, ['--import', guard.href, '--input-type=module', '-e', code, id],
      { encoding: 'utf8', timeout: 15000 }));
  };
  assert.equal(readFromNewProcess().ticket, ticket);
  const { settle } = await claimProposal(job, stem, ticket);
  try {
    assert.deepEqual(readFromNewProcess(), { state: 'uncertain' });
    await assert.rejects(claimProposal(job, stem, ticket));
    assert.equal(existsSync(path), false);
  } finally { await settle('uncertain'); }
});

test('a busy chat can only retry from a new preview if it never accepted the proposal', async () => {
  const { id, path, ticket } = await scheduled();
  await assert.rejects(continueReview(id, ticket, { reviewAction() { throw new Error('Busy'); } }), /Busy/);
  const next = (await reviewDetail(id)).continuation;
  assert.equal(next.state, 'ready');
  assert.notEqual(next.ticket, ticket);
  const host = await chat(true);
  await assert.rejects(continueReview(id, ticket, host));
  assert.equal(existsSync(path), false);
  assert.equal(await continueReview(id, next.ticket, host), 'completed');
  assert.equal(host.prompts.length, 1);
});

test('a changed local account invalidates the proposal before authorization', async t => {
  const os = (await import('node:os')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { id, path, ticket } = await scheduled();
  const mock = t.mock.method(os, 'userInfo', () => ({ username: 'fixture-different-local-user', uid: -2, gid: -2, homedir: root }));
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await reviewDetail(id)).continuation, { state: 'stale' });
    const host = await chat(true);
    await assert.rejects(continueReview(id, ticket, host));
    assert.equal(host.prompts.length, 0);
    assert.equal(existsSync(path), false);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('only the latest completed run is offered in the list and stale reports cannot be approved', async () => {
  const { job, id, ticket, run } = await scheduled();
  const later = new Date(Date.parse(run.started) + 1).toISOString();
  writeRunRecord(job, { started: later, finished: later, outcome: 'Finished', reply: 'Nothing to do.' });
  assert.equal((await reviewList()).items.find(item => item.id === id).continuation, 'stale');
  assert.equal((await reviewDetail(id)).continuation.state, 'stale');
  await assert.rejects(continueReview(id, ticket, await chat(true)));
});

test('two unattended skips never create an action button, even when both are harmless', async () => {
  const job = addJob({ name: 'Two actions', schedule: 'every 1h', workspace, prompt: 'Work on two folders', approvalMode: 'ask' });
  await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...deps, ...options, executeLlmCall: scripted(
      callsWith('make_directory', { path: 'one-skip' }), callsWith('make_directory', { path: 'two-skips' }), final()) }),
  });
  const { items } = await reviewList();
  assert.equal(items[0].review.skipped, 2);
  assert.equal((await reviewDetail(items[0].id)).continuation, undefined);
  assert.equal(existsSync(join(SCHEDULE_RUNS_DIR, job.id, '.review-actions')), false);
  assert.equal(existsSync('one-skip') || existsSync('two-skips'), false);
});

test('one Ask rule prompts in chat and skips on both a paused one-off run and a scheduled run', async () => {
  const path = 'dispatch-fixture';
  const requests = () => scripted(callsWith('make_directory', { path }), final());
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: 'make_directory', decision: 'ask' }] }));
  const bot = createBot({ name: 'Dispatch', mission: 'Prepare shipments.', workspace });
  const job = addJob({ name: 'Weekly shipments', botId: bot.id, prompt: 'Prepare the folder.', schedule: 'every 1h',
    workspace, approvalMode: 'auto' });
  setJobEnabled(job.id, false);
  const decisions = [];
  const ui = recordingUi();
  ui.confirmTool = async (tool, options) => {
    decisions.push({ kind: tool.name, reason: options.approvalReason });
    return false;
  };
  const agent = quitAfter(createAgent(ui, { ...deps, scheduledBot: bot.id, executeLlmCall: requests() }));
  await agent.start();
  await agent.submit(job.prompt);
  assert.deepEqual(decisions, [{ kind: 'make_directory', reason: 'rule' }]);
  assert.equal(existsSync(path), false);
  let asked = 0;
  const scheduler = startScheduler({ intervalMs: 60_000, runJob: task => runJobHere(task.id, {
    createAgent: (sink, options) => {
      sink.confirmTool = async () => { asked++; return false; };
      return createAgent(sink, { ...deps, ...options, executeLlmCall: requests() });
    },
  }) });
  try {
    await jobActionFromDesktop(job.id, 'run');
    assert.equal(findJob(job.id).pause_after_run, true);
    await scheduler.tick();
    const one = lastRun(job.id);
    assert.deepEqual(one.review.lastSkipped, decisions[0]);
    assert.equal(findJob(job.id).enabled, false);
    assert.equal(findJob(job.id).next_run_at, null);
    await scheduler.tick();
    assert.equal(findJob(job.id).runs, 1);
    setJobEnabled(job.id, true);
    updateJobs(jobs => jobs.map(item => item.id === job.id ? { ...item, next_run_at: new Date(Date.now() - 1_000).toISOString() } : item));
    await scheduler.tick();
    const timed = lastRun(job.id);
    assert.equal(findJob(job.id).runs, 2);
    assert.equal(findJob(job.id).enabled, true);
    assert.notEqual(timed.started, one.started);
    assert.deepEqual(timed.review.lastSkipped, decisions[0]);
    assert.equal(asked, 0, 'neither background run asks the user to reply');
    const { items } = await reviewList();
    assert.deepEqual(items.map(item => item.id), [timed, one].map(run => [bot.id, job.id, runStem(run.started)].join('/')));
    for (const [index, run] of [timed, one].entries()) {
      const detail = await reviewDetail(items[index].id);
      assert.equal(detail.sessionId, run.session);
      assert.deepEqual(detail.source, { owner: bot.id, bot: bot.name, taskId: job.id, task: job.name, started: run.started });
    }
    assert.equal(existsSync(path), false);
  } finally {
    scheduler.stop();
    await scheduler.idle();
  }
});

test('one skip inside a longer set of changes remains review-only and shows what already ran', async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: 'make_directory', decision: 'ask' }] }));
  const job = addJob({ name: 'Two changes', schedule: 'every 1h', workspace, prompt: 'Work in the fixture', approvalMode: 'auto' });
  await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...deps, ...options, executeLlmCall: scripted(
      callsWith('edit_file', { path: 'already-done.txt', old_str: '', new_str: 'finished' }),
      callsWith('make_directory', { path: 'only-skip' }), final()) }),
  });
  const { items } = await reviewList();
  const detail = await reviewDetail(items[0].id);
  assert.equal(items[0].review.skipped, 1);
  assert.deepEqual(detail.review.lastSkipped, { kind: 'make_directory', reason: 'rule' });
  const item = scheduleView().jobs[0];
  const entry = item.recentRuns[0];
  assert.deepEqual(entry.review.lastSkipped, detail.review.lastSkipped);
  assert.deepEqual(detail.source, { owner: 'main', bot: 'Gizmo', taskId: job.id, task: job.name, started: entry.started });
  assert.equal(items[0].continuation, undefined);
  assert.equal(detail.actions.length, 2);
  assert.equal(detail.continuation, undefined);
  // Changing the rule after the run must not rewrite its history. Use
  // the actual task editor, shared reader and editable draft generator.
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [] }));
  const { markup } = await import('./fixtures/renderer-components.js');
  const { TaskEditor } = await import('../src/desktop/renderer/BotEditor.jsx');
  const { RunReport } = await import('../src/desktop/renderer/RunReport.jsx');
  const { reviewDraft } = await import('../src/desktop/renderer/workspace-view.js');
  const editor = markup(TaskEditor, { owner: { id: 'main', name: 'Gizmo' }, entry: { type: 'task', item } });
  const report = markup(RunReport, { id: items[0].id, entry });
  const draft = reviewDraft(await reviewDetail(items[0].id));
  const explanation = 'Gizmo skipped “Create a folder”. A shared Ask rule requires your approval. Background runs can’t wait for an answer.';
  for (const output of [editor, report, draft]) {
    assert.ok(output.includes(explanation), output);
    assert.doesNotMatch(output, /skipped “Edit a file”|Approve and continue|only-skip/);
  }
  for (const html of [editor, report]) assert.match(html, /Review and edit in chat/);
  assert.match(draft, /Leave completed work alone\. Do not repeat or change anything yet\./);
  for (const value of [job.id, entry.started, detail.sessionId]) assert.ok(draft.includes(value));
  assert.equal(existsSync(join(SCHEDULE_RUNS_DIR, job.id, '.review-actions')), false);
  assert.equal(readFileSync('already-done.txt', 'utf8'), 'finished');
  assert.equal(existsSync('only-skip'), false);
});
