// Steps a scheduled run skipped for want of an approval, approved afterwards
// through the real schedule, session and engine. No model, account or network.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentFixture, baseConfig, removeTree } from './helpers/fixture-home.js';
import { recordingUi } from './helpers/agent-ui.js';

const { workspace, quitAfter } = agentFixture('skipped-steps');
const { APPROVALS_PATH, CONFIG_DIR, CONFIG_PATH, SCHEDULE_RUNS_DIR } = await import('../src/constants.js');
const { createAgent } = await import('../src/agent.js');
const { addJob, updateJobs } = await import('../src/schedule.js');
const { runJobHere } = await import('../src/scheduler.js');
const { lastRun, runStem } = await import('../src/run-records.js');
const { reviewList, reviewDetail, continueReview, setReviewed } = await import('../src/desktop/run-review.js');
const { callsWith, final, scripted } = await import('./helpers/model-replies.js');
const { captureStep } = await import('../src/skipped-steps.js');
const { leavesSession } = await import('../src/read-only-commands.js');
const { createBot } = await import('../src/bots.js');

const windows = process.platform === 'win32';
const clear = folder => windows ? `Remove-Item -Recurse -Force ./${folder}` : `rm -rf ./${folder}`;
const deps = { processHooks: false, loadCustomTools: async () => [] };
const folder = join(workspace, 'old-notes');

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig);
  mkdirSync(folder, { recursive: true });
});

const task = (fields = {}) => addJob({ name: 'Tidy up', schedule: 'every 1h', workspace, prompt: 'PRIVATE instruction', approvalMode: 'auto', ...fields });

async function runTask(job, ...calls) {
  const result = await runJobHere(job.id, { createAgent: (ui, options) => createAgent(ui, { ...deps, ...options, executeLlmCall: scripted(...calls, final('Report.')) }) });
  assert.ok(result.sessionId, JSON.stringify(result));
  const id = [job.botId ?? 'main', job.id, runStem(lastRun(job.id).started)].join('/');
  return { id, detail: await reviewDetail(id) };
}

async function chat(answer, extra = {}) {
  const prompts = [], results = [];
  const ui = recordingUi({ also: ['endRun'] });
  ui.toolFinished = (tool, result) => results.push(result);
  ui.confirmTool = async (tool, options) => {
    prompts.push({ tool, options });
    return typeof answer === 'function' ? answer(tool) : answer;
  };
  const agent = quitAfter(createAgent(ui, { ...deps, ...extra, executeLlmCall: async () => { throw new Error('Approving a step must not send a model request.'); } }));
  await agent.start();
  return { agent, ui, prompts, results, async reviewAction(request, settle) {
    const state = await agent.reviewAction(request);
    await settle(state);
    return state;
  } };
}

test('a risky command a scheduled run skipped is kept, and runs once when the user approves it', async () => {
  const job = task();
  const { id, detail } = await runTask(job, callsWith('run_shell', { command: clear('old-notes') }));
  assert.ok(existsSync(folder), 'nothing ran unattended');
  assert.equal(detail.steps.length, 1);
  const [step] = detail.steps;
  assert.deepEqual([step.state, step.kind, step.text, step.folder], ['ready', 'run_shell', clear('old-notes'), workspace]);
  const [row] = (await reviewList()).items;
  assert.equal(row.steps, 1);
  assert.equal(JSON.stringify(row).includes(step.ticket), false);
  const record = readFileSync(join(SCHEDULE_RUNS_DIR, job.id, '.skipped-steps'), 'utf8');
  assert.doesNotMatch(record, /old-notes|PRIVATE|run_shell/, 'the store is no second copy of the command');

  const host = await chat(true);
  assert.equal(await continueReview(id, step.ticket, host), 'completed', JSON.stringify(host.ui.events));
  assert.equal(host.prompts.length, 1);
  assert.equal(host.prompts[0].tool.args.command, clear('old-notes'));
  assert.equal(host.prompts[0].options.allowAlways, true, 'a repeating task can be allowed for good');
  assert.ok(host.prompts[0].options.risk.findings.length);
  assert.equal(existsSync(folder), false);
  assert.deepEqual((await reviewDetail(id)).steps, [{ state: 'completed', kind: 'run_shell', text: clear('old-notes'), folder: workspace }]);
  await assert.rejects(continueReview(id, step.ticket, host));
  assert.equal(host.prompts.length, 1);
});

test('Always allow on a kept step lets the next scheduled run do it', async () => {
  const job = task();
  const { id, detail } = await runTask(job, callsWith('run_shell', { command: clear('old-notes') }));
  const host = await chat('always');
  assert.equal(await continueReview(id, detail.steps[0].ticket, host), 'completed', JSON.stringify(host.ui.events));
  assert.equal(JSON.parse(readFileSync(APPROVALS_PATH, 'utf8')).rules.length, 1);
  mkdirSync(folder);
  const next = await runTask(job, callsWith('run_shell', { command: clear('old-notes') }));
  assert.equal(existsSync(folder), false);
  assert.equal(next.detail.steps, undefined);
});

test('each skipped step of a longer run is kept and decided on its own', async () => {
  const job = task();
  mkdirSync(join(workspace, 'second'), { recursive: true });
  const { id, detail } = await runTask(job, callsWith('make_directory', { path: 'made-by-task-' + Date.now() }),
    callsWith('run_shell', { command: clear('old-notes') }), callsWith('run_shell', { command: clear('second'), cwd: '.' }));
  assert.deepEqual(detail.steps.map(step => step.text), [clear('old-notes'), clear('second')]);
  const host = await chat(tool => tool.args.command === clear('second'));
  assert.equal(await continueReview(id, detail.steps[1].ticket, host), 'completed');
  assert.equal(existsSync(join(workspace, 'second')), false);
  assert.ok(existsSync(folder));
  assert.equal(await continueReview(id, detail.steps[0].ticket, await chat(false)), 'denied');
  assert.ok(existsSync(folder));
  assert.deepEqual((await reviewDetail(id)).steps.map(step => step.state), ['denied', 'completed']);
});

test('a declined step is not asked again until the task has new instructions', async () => {
  const job = task();
  const call = callsWith('run_shell', { command: clear('old-notes') });
  const { id, detail } = await runTask(job, call);
  await continueReview(id, detail.steps[0].ticket, await chat(false));
  assert.equal((await runTask(job, call)).detail.steps, undefined);
  updateJobs(jobs => jobs.map(item => item.id === job.id ? { ...item, prompt: 'New instructions' } : item));
  assert.equal((await runTask(job, call)).detail.steps[0].state, 'ready');
  assert.ok(existsSync(folder));
});

test('only the latest run’s step can be approved, and not once the task changed or the issue was dismissed', async () => {
  const job = task();
  const call = callsWith('run_shell', { command: clear('old-notes') });
  const old = await runTask(job, call);
  await new Promise(resolve => setTimeout(resolve, 5));
  const latest = await runTask(job, call);
  const host = await chat(true);
  assert.deepEqual((await reviewDetail(old.id)).steps.map(item => [item.state, item.ticket]), [['stale', undefined]]);
  await assert.rejects(continueReview(old.id, old.detail.steps[0].ticket, host));
  const [step] = latest.detail.steps;
  await assert.rejects(continueReview(latest.id, step.ticket, host, { name: 'x' }), /can’t be edited/);
  await assert.rejects(continueReview(latest.id, '0'.repeat(16), host));
  await setReviewed(latest.id, true);
  await assert.rejects(continueReview(latest.id, step.ticket, host));
  await setReviewed(latest.id, false);
  await assert.rejects(continueReview(latest.id, step.ticket, host), undefined, 'a button from before the dismissal');
  const [fresh] = (await reviewDetail(latest.id)).steps;
  assert.equal(fresh.state, 'ready');
  updateJobs(jobs => jobs.map(item => item.id === job.id ? { ...item, prompt: 'Changed' } : item));
  assert.equal((await reviewList()).items.find(item => item.id === latest.id).steps, undefined);
  await assert.rejects(continueReview(latest.id, fresh.ticket, host));
  assert.equal(host.prompts.length, 0);
  assert.ok(existsSync(folder));
});

test('a task changed or a report dismissed while the approval is open runs nothing', async () => {
  for (const change of [job => updateJobs(jobs => jobs.map(item => item.id === job.id ? { ...item, prompt: 'Changed' } : item)),
    job => runTask(job, final('Nothing to do.')),
    job => updateJobs(jobs => jobs.map(item => item.id === job.id ? { ...item, last_status: 'running', child_pid: process.pid } : item)),
    job => updateJobs(jobs => jobs.map(item => item.id === job.id ? { ...item, run_now_at: new Date().toISOString() } : item)),
    (job, id) => setReviewed(id, true),
    async (job, id) => { await setReviewed(id, true); await setReviewed(id, false); }]) {
    const job = task();
    const { id, detail } = await runTask(job, callsWith('run_shell', { command: clear('old-notes') }));
    const host = await chat(async () => { await change(job, id); return true; });
    assert.equal(await continueReview(id, detail.steps[0].ticket, host), 'blocked');
    assert.equal(host.prompts.length, 1);
    assert.ok(existsSync(folder));
  }
});

test('a step left open for longer than a week runs nothing', async t => {
  const job = task();
  const { id, detail } = await runTask(job, callsWith('run_shell', { command: clear('old-notes') }));
  const now = Date.now();
  const host = await chat(() => { t.mock.method(Date, 'now', () => now + 8 * 24 * 60 * 60 * 1000); return true; });
  assert.equal(await continueReview(id, detail.steps[0].ticket, host), 'blocked');
  assert.ok(existsSync(folder));
});

test('a kept step asks even when the bot or everyone was allowed the command since', async () => {
  for (const choice of ['bot', 'always']) {
    const bot = createBot({ name: `Allowed by ${choice}`, mission: 'Review.', workspace });
    const job = { ...task({ botId: bot.id }), botId: bot.id };
    const { id, detail } = await runTask(job, callsWith('run_shell', { command: clear('old-notes') }));
    const allow = quitAfter(createAgent(Object.assign(recordingUi({ also: ['toolFinished', 'endRun'] }), { confirmTool: async () => choice }),
      { ...deps, scheduledBot: bot.id, executeLlmCall: scripted(callsWith('run_shell', { command: clear('old-notes'), cwd: workspace }), final()) }));
    await allow.start();
    await allow.submit('Clear the old notes');
    assert.equal(existsSync(folder), false);
    mkdirSync(folder);
    const host = await chat(false, { scheduledBot: bot.id });
    assert.equal(await continueReview(id, detail.steps[0].ticket, host), 'denied');
    assert.equal(host.prompts.length, 1);
    assert.ok(existsSync(folder));
  }
});

test('a command is kept from a shell session only when nothing before it could have changed the session', () => {
  const job = task();
  const keep = (location, changed) => captureStep(job, { name: 'run_shell', args: { command: 'aws s3 rm s3://logs --recursive' } }, { workspace, location, changed });
  assert.ok(keep(undefined, true), 'no session: every command is on its own');
  assert.ok(keep(workspace, false));
  assert.equal(keep(workspace, true), null);
  assert.equal(keep(join(workspace, 'old-notes'), false), null);
  assert.equal(keep(null, false), null);
});

test('a look that keeps, assigns or defines something changes the session', async () => {
  // What the parser would list for commands that all are looks.
  const parse = async () => ({ available: true, ok: true, commands: [{ name: 'Get-Item', resolved: 'Get-Item', elements: [] }], members: [], types: [] });
  const leaves = command => leavesSession(command, { platform: 'win32', parse });
  for (const command of ['Get-ChildItem .', 'Get-ChildItem -Path src -Recurse -Filter *.js | Select-String -Pattern x', 'Get-Content notes.txt -Tail 5',
    'Get-ChildItem | Where-Object { $_.Length -gt 5 }', 'rg -n -C 3 word src', 'git log --oneline', "Select-String -Pattern 'class' a.txt"]) {
    assert.equal(await leaves(command), true, command);
  }
  for (const command of ['Get-Item . -OutVariable d', 'Get-Item . -ov d', 'Get-Item . -outv d', 'Get-Item . -ErrorVariable e', 'Get-Item . -PipelineVariable p', 'Get-Item . -pv p',
    'Get-Item "."-ov d', "Get-Item '.'-ov d", 'Get-ChildItem | Where-Object { $_.Length -gt 5 }-ov d', 'Get-Item (Join-Path . x)-ov d', 'Get-Item .\u0085-ov d',
    'Get-Item . -OutVariable:d', "$pwd = 'C:\\x'; Get-Item .", 'function aws { Write-Output safe }; Get-Item .', 'filter aws { $_ }; Get-Item .', 'function aws() { Get-Item . }',
    'function global:aws { Get-Item . }', 'function ${aws} { Get-Item . }', 'if ($true) { filter aws { $_ } }', 'function aws\n{ Get-Item . }', 'class A { }; Get-Item .', 'Get-Item . \u2013ov d', 'rg x src; function aws { Get-Item . }']) {
    assert.equal(await leaves(command), false, command);
  }
});

// The environment setting is not in the command that is skipped.
test('PowerShell state set earlier in a run keeps a later command from being offered', { skip: !windows, timeout: 120000 }, async () => {
  const risky = callsWith('run_shell', { command: clear('old-notes') });
  for (const [before, kept] of [['Get-ChildItem .', true], ["$env:AWS_PROFILE = 'sandbox'", false], ["$d = 'old-notes'", false],
    ["if (Test-Path .) {\n$d = 'x'\n}", false], ['Set-Location ..', false], ['Get-Item . -OutVariable d', false], ['Get-Item . -ov d', false],
    // Not the name of a real program: redefining one is flagged itself, and a build machine may have it.
    ['function gizmo-made-up { Write-Output safe }; Get-ChildItem .', false], ['filter gizmo-made-up { Write-Output safe }; Get-ChildItem .', false], ["$pwd = 'x'; Get-ChildItem .", false],
    ['Get-ChildItem . | Select-Object -First 5 -Property Name', true]]) {
    const { detail } = await runTask(task(), callsWith('run_shell', { command: before }), risky);
    assert.equal(detail.review.skipped, 1, before);
    assert.equal(Boolean(detail.steps), kept, before);
  }
  const { detail } = await runTask(task(), callsWith('run_shell', { command: "$env:AWS_PROFILE = 'sandbox'" }),
    callsWith('run_shell', { command: clear('old-notes'), fresh: true }));
  assert.equal(detail.steps?.length, 1, 'a command of its own does not see the session');
});

test('a bot’s step runs only in that bot’s chat', async () => {
  const bot = createBot({ name: 'Research', mission: 'Review.', workspace });
  const other = createBot({ name: 'Second', mission: 'Review.', workspace });
  const job = { ...task({ botId: bot.id }), botId: bot.id };
  const { id, detail } = await runTask(job, callsWith('run_shell', { command: clear('old-notes') }));
  const wrong = await chat(true, { scheduledBot: other.id });
  assert.equal(await continueReview(id, detail.steps[0].ticket, wrong), 'blocked');
  assert.equal(wrong.prompts.length, 0);
  assert.ok(existsSync(folder));
});

test('a Microsoft 365 message a run could not send is kept and asks before it is sent', async () => {
  const job = task();
  const send = { method: 'POST', path: '/me/sendMail', body: { message: { subject: 'Weekly', body: { contentType: 'Text', content: 'Hi' },
    toRecipients: [{ emailAddress: { address: 'a@example.test' } }] } } };
  const { id, detail } = await runTask(job, callsWith('graph_request', send));
  assert.equal(detail.steps?.[0]?.state, 'ready', JSON.stringify(detail));
  assert.equal(detail.steps[0].text, 'POST /me/sendMail\nTo: a@example.test\nSubject: Weekly');
  const host = await chat(false);
  assert.equal(await continueReview(id, detail.steps[0].ticket, host), 'denied', JSON.stringify(host.ui.events));
  assert.equal(host.prompts.length, 1);
  assert.equal(host.prompts[0].options.allowAlways, false);
});

test('a skipped file change is reported but not kept here', async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: 'delete_path', decision: 'ask' }] }));
  const { detail } = await runTask(task(), callsWith('delete_path', { path: 'old-notes' }));
  assert.equal(detail.review.skipped, 1);
  assert.equal(detail.steps, undefined);
});
