// Exercise actual prompts and dispatch with an isolated home and local fixtures.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { agentFixture, baseConfig, removeTree } from './helpers/fixture-home.js';
import { recordingUi } from './helpers/agent-ui.js';

const { workspace, root, quitAfter } = agentFixture('scoped-approvals');
const { CONFIG_DIR, CONFIG_PATH, APPROVALS_PATH } = await import('../src/constants.js');
const { createAgent } = await import('../src/agent.js');
const { createBot } = await import('../src/bots.js');
const { updateJobs } = await import('../src/schedule.js');
const { callsWith, final, scripted } = await import('./helpers/model-replies.js');
const { BOT_GRANTS_PATH, scopedApproval, permissionScopes, revokePermission, forgetTaskPermissions } = await import('../src/approval-scopes.js');
const { loadApprovalRules, decideApproval, alwaysAllowOffer, offerStillMatches } = await import('../src/approvals.js');
const { createTaskEvidence, validTaskEvidence, denialKey } = await import('../src/task-evidence.js');
const { createDesktopUI } = await import('../src/desktop/ui.js');
const { approvalView } = await import('../src/desktop/renderer/chat-store.js');
const { addPermissionFromDesktop, removeScopedPermission } = await import('../src/desktop/data.js');
const { approvalText } = await import('../src/terminal-ui-shared.js');
const { finishReply } = await import('../src/api.js');
const { withBotKnowledge } = await import('../src/bot-knowledge.js');

const folder = path => callsWith('make_directory', { path });
const tool = path => ({ name: 'make_directory', args: { path } });
const asks = [{ tool: 'make_directory', decision: 'ask' }];
const setRules = rules => writeFileSync(APPROVALS_PATH, JSON.stringify({ rules }));
const globals = () => readFileSync(APPROVALS_PATH, 'utf8');
const rawGrants = () => readFileSync(BOT_GRANTS_PATH, 'utf8');
const idOf = agent => agent.sessionSnapshot().taskEvidence.taskId;
const resultsOf = agent => agent.conversation.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
const bot = name => createBot({ name, mission: 'Work on test files.' });
beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig);
  setRules(asks);
});

async function runner({ replies, answer = false, owner, executeLlmCall, ...deps }) {
  const ui = recordingUi({ also: ['endRun'] });
  const prompts = [];
  ui.confirmTool = async (request, options) => {
    prompts.push({ request, options });
    return typeof answer === 'function' ? answer(request, options) : answer;
  };
  const agent = quitAfter(createAgent(ui, { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: executeLlmCall ?? scripted(...replies, final()), ...deps }));
  if (owner) agent.featureAction('bindBotChat', owner.id);
  await agent.start();
  return { agent, ui, prompts, get results() { return resultsOf(agent); } };
}

test('task allowance lasts only for the linked live task and never enters an older copy’s global rules', async () => {
  const before = globals();
  const run = await runner({ replies: [folder('first'), folder('second'), final(), folder('third')], answer: 'task' });
  await run.agent.submit('Create my folders.');
  assert.deepEqual(run.results.map(result => result.action), ['directory_created', 'directory_created']);
  assert.equal(run.prompts.length, 1);
  const { options } = run.prompts[0];
  assert.equal(options.approvalOwner, 'Gizmo');
  assert.equal(options.allowTask, true);
  assert.equal(options.allowBot, true);
  assert.equal(options.allowAlways, true);
  assert.equal(options.alwaysScope, 'new folders anywhere in ' + workspace);
  assert.deepEqual(permissionScopes().grants, []);
  assert.equal(existsSync(BOT_GRANTS_PATH), false);
  assert.equal(globals(), before);
  await run.agent.submit('/continue ' + idOf(run.agent) + ' Make the last one.');
  assert.equal(run.prompts.length, 2);
  assert.equal(existsSync('third'), true);
});

test('a task grant survives a partial turn, can be revoked, and cannot be restored from a saved task id', async () => {
  const task = createTaskEvidence('approval-fixture');
  const args = { task, rules: loadApprovalRules().rules };
  const first = scopedApproval(tool('partial'), args);
  const grant = await first.save('task', () => true);
  assert.equal(scopedApproval(tool('work'), args).match.id, grant.id);
  const restored = createTaskEvidence(task.taskId, task.snapshot());
  assert.equal(scopedApproval(tool('work'), { ...args, task: restored }).match, undefined);
  assert.equal(permissionScopes().grants[0].scope, 'task');
  await assert.rejects(revokePermission('task', 'deadbeef', grant.id));
  const view = await removeScopedPermission('task', null, grant.id);
  assert.deepEqual(view.scopes.grants, []);
  assert.equal(scopedApproval(tool('work'), args).match, undefined);
  await first.save('task', () => true);
  forgetTaskPermissions(task);
  assert.deepEqual(permissionScopes().grants, []);
});

test('a bot allowance follows that bot through fresh chats, never a different bot or the main owner', async () => {
  const primary = bot('Research'), other = bot('Operations');
  const before = globals();
  const first = await runner({ replies: [folder('owned')], answer: 'bot', owner: primary });
  await first.agent.submit('Create.');
  assert.equal(first.prompts[0].options.approvalOwner, 'Research');
  assert.equal(globals(), before);
  assert.equal(JSON.parse(rawGrants()).rules, undefined);
  const grants = permissionScopes().grants;
  assert.equal(grants.length, 1);
  assert.equal(grants[0].owner, primary.id);
  assert.equal(grants[0].active, true);
  assert.equal(grants[0].scope, 'bot');
  await first.agent.quit();
  for (const owner of [primary, other, null]) {
    const name = 'owner-' + (owner?.id ?? 'main');
    const next = await runner({ owner, replies: [folder(name)] });
    await next.agent.submit('Create another.');
    assert.equal(next.prompts.length, owner === primary ? 0 : 1);
    assert.equal(existsSync(name), owner === primary);
  }
  await assert.rejects(removeScopedPermission('bot', other.id, grants[0].id));
  await removeScopedPermission('bot', primary.id, grants[0].id);
  await assert.rejects(removeScopedPermission('bot', primary.id, grants[0].id));
  const after = await runner({ owner: primary, replies: [folder('revoked')] });
  await after.agent.submit('Create another.');
  assert.equal(after.prompts.length, 1);
  assert.equal(existsSync('revoked'), false);
  assert.equal(globals(), before);
});

test('saved grants and the live scope fail closed on owner replacement, deletion, or concurrent revocation', async () => {
  const owner = bot('Archived');
  const options = { task: {}, rules: loadApprovalRules().rules };
  await withBotKnowledge(owner.id, async () => {
    const first = scopedApproval(tool('owner-change'), options);
    const grant = await first.save('bot', () => true);
    const open = scopedApproval(tool('owner-change'), options);
    assert.ok(open.match);
    await revokePermission('bot', owner.id, grant.id);
    assert.equal(open.unchanged(), false);
    await scopedApproval(tool('another'), options).save('bot', () => true);
    const pending = scopedApproval(tool('yet-another'), options);
    updateJobs(jobs => jobs.map(item => ({ ...item, created_at: '2025-01-01T00:00:00.000Z' })));
    assert.equal(pending.unchanged(), false);
    assert.equal(scopedApproval(tool('after-replacement'), options).match, undefined);
    assert.equal(permissionScopes().grants[0].active, false);
    updateJobs(() => []);
    assert.equal(scopedApproval(tool('deleted'), options), null);
    assert.equal(permissionScopes().grants[0].active, false);
  });
});

test('the existing all-bots choice still writes the original rule format and can be read by the global reader', async () => {
  const run = await runner({ replies: [folder('global')], answer: 'always' });
  await run.agent.submit('Create.');
  const original = JSON.parse(globals());
  assert.equal(original.rules[0].decision, 'allow');
  assert.equal(original.rules[0].tool, 'make_directory');
  assert.equal(original.rules[0].path.endsWith('/**'), true);
  assert.equal(existsSync(BOT_GRANTS_PATH), false);
  const other = await runner({ owner: bot('Global'), replies: [folder('global-other')] });
  await other.agent.submit('Create.');
  assert.equal(other.prompts.length, 0);
  assert.equal(existsSync('global-other'), true);
});

test('an existing bot grant cannot bypass a new Ask rule, a block anywhere, or mandatory administrator review', async () => {
  const first = await runner({ replies: [folder('ordinary')], answer: 'bot' });
  await first.agent.submit('Create.');
  const ask = { tool: 'make_directory', path: join(workspace, 'protected'), decision: 'ask' };
  setRules([ask, ...asks]);
  const changed = await runner({ replies: [folder('protected')] });
  await changed.agent.submit('Create.');
  assert.equal(changed.prompts.length, 1);
  assert.equal(existsSync('protected'), false);
  await addPermissionFromDesktop({ tool: 'make_directory', decision: 'deny' });
  const denied = await runner({ replies: [folder('blocked')], answer: 'bot' });
  await denied.agent.submit('Create.');
  assert.equal(denied.results[0].approval_status, 'blocked');
  assert.equal(denied.prompts.length, 0);
  assert.equal(existsSync('blocked'), false);
  setRules(asks);
  const managed = await runner({ replies: [folder('admin')], answer: 'bot', machinePolicy: { disabledTools: [], requireApproval: ['make_directory'] } });
  await managed.agent.submit('Create.');
  assert.equal(managed.prompts[0].request.reviewRequired, true);
  assert.equal(managed.prompts[0].options.allowAlways, false);
  assert.equal(managed.prompts[0].options.allowBot, undefined);
  assert.equal(existsSync('admin'), false);
});

test('a corrupt grant file cannot resurrect revoked access, and failed handlers save nothing', async () => {
  const initial = await runner({ replies: [folder('saved')], answer: 'bot' });
  await initial.agent.submit('Create.');
  writeFileSync(BOT_GRANTS_PATH + '.bak', rawGrants());
  writeFileSync(BOT_GRANTS_PATH, '{');
  const next = await runner({ replies: [folder('corrupt')] });
  await next.agent.submit('Create.');
  assert.equal(next.prompts.length, 1);
  assert.equal(existsSync('corrupt'), false);
  assert.deepEqual(permissionScopes().grants, []);
  writeFileSync('collision', 'keep');
  const failed = await runner({ replies: [folder('collision')], answer: 'bot' });
  await failed.agent.submit('Create.');
  assert.ok(failed.results[0].error);
  assert.equal(readFileSync('collision', 'utf8'), 'keep');
  assert.deepEqual(permissionScopes().grants, []);
});

test('a file rule cannot follow a substituted link outside the allowed tree or cover just one end of a copy', async () => {
  const out = join(root, 'outside');
  mkdirSync(out);
  symlinkSync(out, 'outsidelink', process.platform === 'win32' ? 'junction' : 'dir');
  const opts = { task: {}, rules: [] };
  const local = scopedApproval(tool('safe'), opts);
  await local.save('bot', () => true);
  assert.ok(scopedApproval(tool('sibling'), opts).match);
  assert.equal(scopedApproval(tool('outsidelink/other'), opts).match, undefined);
  const copy = (source, destination) => scopedApproval({ name: 'copy_path', args: { source, destination } }, opts);
  await copy('local', 'also-local').save('bot', () => true);
  assert.ok(copy('second', 'third').match);
  assert.equal(copy('second', join(out, 'elsewhere')), null);
});

test('shell grants never retain shell text, follow another cwd or silently upgrade changed scripts', async () => {
  const opts = { task: {}, rules: [] };
  const command = (process.platform === 'win32' ? '.\\fixture.ps1' : './fixture.ps1') + ' PRIVATE_LITERAL';
  const shell = (extra = {}) => ({ name: 'run_shell', args: { command, ...extra } });
  writeFileSync('fixture.ps1', 'Write-Output 1');
  const original = scopedApproval(shell(), opts);
  assert.ok(original.offer.rule.scripts);
  await original.save('bot', () => true);
  assert.doesNotMatch(rawGrants(), /PRIVATE_LITERAL|Write-Output|fixture\.ps1/);
  assert.ok(scopedApproval(shell(), opts).match);
  assert.equal(scopedApproval(shell({ command: command + ' extra' }), opts).match, undefined);
  assert.equal(scopedApproval(shell({ cwd: root }), opts).match, undefined);
  writeFileSync('fixture.ps1', 'Write-Output 2');
  assert.equal(offerStillMatches(shell(), original.offer.rule), false);
  assert.equal(scopedApproval(shell(), opts).match, undefined);
  assert.equal(JSON.stringify(permissionScopes()).includes('commandId'), false);
});

test('a refusal holds across rounds, spellings, grants, bare and automatic continuations', async () => {
  const path = 'refused';
  let offered = 0;
  const run = await runner({ replies: [folder(path), folder('./' + path), final(), folder(path), final(), folder(path), final(), folder(path)],
    answer: (_request, options) => {
      if (offered++ === 0) { assert.ok(options.allowTask); return false; }
      assert.equal(options.allowAlways, false);
      return true;
    } });
  await run.agent.submit('Make a folder.');
  assert.equal(run.prompts.length, 1);
  assert.deepEqual(run.results.map(value => value.approval_status), ['denied', 'denied']);
  const saved = run.agent.sessionSnapshot().taskEvidence;
  assert.equal(validTaskEvidence(saved).denials.length, 1);
  assert.match(saved.denials[0], /^[a-f0-9]{64}$/);
  assert.equal(createTaskEvidence(saved.taskId, saved).denials.has(denialKey('make_directory', { path })), true);
  setRules([{ tool: 'make_directory', decision: 'allow' }]);
  await run.agent.submit('/continue');
  await run.agent.submit('/continue ' + idOf(run.agent) + ' Automatic follow-up', { automatic: true });
  assert.equal(run.prompts.length, 1, 'nothing the user did not write reopens a refusal');
  assert.equal(existsSync(path), false);
  await run.agent.submit('/continue ' + idOf(run.agent) + ' I now want this folder. Create it.');
  assert.equal(run.prompts.length, 2, 'a newer allow rule cannot undo a refusal');
  assert.equal(existsSync(path), true);
});

const editNote = (path, old_str, new_str) => callsWith('edit_file', { path, old_str, new_str });

for (const route of ['plain message', 'continue', 'update']) {
  test('the next message lets a refused action ask once more, whatever its words (' + route + ')', async () => {
    for (const [index, message] of ['yes please delete it now', 'I approve', 'go for it', 'sí, hazlo', 'はい、お願いします',
      'Ok, the folder is fine after all.'].entries()) {
      const path = route.replace(' ', '-') + '-' + index;
      let round = 0;
      const script = scripted(folder(path), final(), folder(path), folder(path), final());
      const run = await runner({ executeLlmCall: async () => {
        if (round++ === 1 && route === 'update') await run.agent.submit('/update ' + message);
        return script();
      }, answer: () => false });
      await run.agent.submit('Make the folder.');
      if (route !== 'update') await run.agent.submit((route === 'continue' ? '/continue ' + idOf(run.agent) + ' ' : '') + message);
      assert.equal(run.prompts.length, 2, message + ': asked again, and a second refusal holds for the message');
      assert.equal(run.prompts[1].options.allowAlways, false, 'a retry is decided once, never remembered');
      assert.equal(existsSync(path), false, message);
      await run.agent.quit();
    }
  });

  test('a refused file asks again after a message even under a newer allow rule (' + route + ')', async () => {
    const path = 'note-' + route.replace(' ', '-') + '.txt', other = 'other-' + path;
    writeFileSync(path, 'title\ndate\nfooter\n');
    writeFileSync(other, 'title\n');
    setRules([{ tool: 'edit_file', decision: 'ask' }]);
    const message = 'Fix the date instead.';
    let round = 0;
    const script = scripted(editNote(path, 'title', 'TITLE'), editNote(path, 'title', 'Reworded'), final(),
      editNote(path, 'date', 'DATE'), editNote(path, 'footer', 'FOOTER'), editNote(other, 'title', 'TITLE'), final());
    const run = await runner({ executeLlmCall: async () => {
      if (round++ === 2) {
        setRules([{ tool: 'edit_file', decision: 'allow' }]);
        if (route === 'update') await run.agent.submit('/update ' + message);
      }
      return script();
    }, answer: proposal => proposal.args.old_str === 'date' });
    await run.agent.submit('Change the title.');
    if (route !== 'update') await run.agent.submit((route === 'continue' ? '/continue ' + idOf(run.agent) + ' ' : '') + message);
    assert.deepEqual(run.prompts.map(({ request }) => request.args.old_str), ['title', 'date'],
      'rewording cannot reopen a refusal, and a yes returns the file to the usual rules');
    assert.equal(readFileSync(path, 'utf8'), 'title\nDATE\nFOOTER\n');
    assert.equal(readFileSync(other, 'utf8'), 'TITLE\n');
    await run.agent.quit();
  });
}

test('a plain continue says nothing about a refused action', async () => {
  for (const [index, message] of ['continue', 'Continue.', 'please continue', 'ok, go on'].entries()) {
    const path = 'carry-on-' + index;
    const run = await runner({ executeLlmCall: scripted(folder(path), final(), folder(path), final()), answer: () => false });
    await run.agent.submit('Make the folder.');
    await run.agent.submit(message);
    assert.equal(run.prompts.length, 1, message);
    assert.equal(existsSync(path), false, message);
    await run.agent.quit();
  }
});

test('asking again never grants anything: a block rule still wins and a second no protects the file', async () => {
  const path = 'kept.txt';
  writeFileSync(path, 'title\ndate\n');
  setRules([{ tool: 'edit_file', decision: 'ask' }]);
  const run = await runner({ replies: [editNote(path, 'title', 'A'), final(), editNote(path, 'title', 'B'), editNote(path, 'date', 'C'), final(),
    editNote(path, 'title', 'D'), final()], answer: false });
  await run.agent.submit('Change the title.');
  await run.agent.submit('Hmm, what would it look like?');
  assert.equal(run.prompts.length, 2, 'the second refusal covers the whole file until the next message');
  setRules([{ tool: 'edit_file', decision: 'deny' }]);
  await run.agent.submit('Yes, do it.');
  assert.equal(run.prompts.length, 2);
  assert.equal(readFileSync(path, 'utf8'), 'title\ndate\n');
});

test('every refusal before a message is reopened, including after a restore, and none is withdrawn unasked', async () => {
  const first = 'skip-invoices', last = 'retry-notes';
  const run = await runner({ replies: [folder(first), folder(last), final(), folder(first), folder(last)], answer: false });
  await run.agent.submit('Prepare the two folders.');
  const saved = run.agent.sessionSnapshot().taskEvidence;
  const restored = createTaskEvidence(saved.taskId, saved);
  assert.equal(restored.denials.size, 2);
  assert.deepEqual([...restored.refusedProposal()], [denialKey('make_directory', { path: last })]);
  // A record saved by an earlier release also named the refused files.
  assert.equal(validTaskEvidence({ ...saved, heldEditTargets: [saved.denials[0]] }).denials.length, 2);
  await run.agent.submit('OK go ahead.');
  assert.deepEqual(run.prompts.map(({ request }) => request.args.path), [first, last, first, last]);
  assert.equal(run.agent.sessionSnapshot().taskEvidence.denials.length, 2);
  assert.ok(!existsSync(first) && !existsSync(last));
});

test('two already-queued calls share one explicit denial before the prompt queue advances', async () => {
  setRules([{ tool: 'file_info', decision: 'ask' }]);
  const replies = finishReply({ role: 'assistant', content: null, tool_calls: ['one', 'two'].map(id => ({
    id, type: 'function', function: { name: 'file_info', arguments: JSON.stringify({ path: 'already-queued' }) },
  })) }, 'tool_calls');
  const run = await runner({ replies: [replies] });
  await run.agent.submit('Check it.');
  assert.equal(run.prompts.length, 1);
  assert.deepEqual(run.results.map(result => result.approval_status), ['denied', 'denied']);
});

test('the desktop and terminal accept only the scopes actually offered, even with forged answers', async () => {
  const events = [];
  const ui = createDesktopUI(event => events.push(event));
  const options = { allowAlways: true, allowTask: true, allowBot: true, approvalOwner: 'Research', alwaysScope: 'new folders in the workspace' };
  for (const answer of ['task', 'bot', 'always']) {
    const asked = ui.confirmTool(tool('x'), options);
    const prompt = events.findLast(event => event.type === 'prompt');
    assert.equal(approvalView(prompt).allowBot, true);
    ui.answer(prompt.id, answer);
    assert.equal(await asked, answer);
    const forced = ui.confirmTool({ ...tool('x'), reviewRequired: true }, options);
    const careful = events.findLast(event => event.type === 'prompt');
    assert.equal(careful.allowAlways, false);
    assert.equal(careful.allowTask, undefined);
    ui.answer(careful.id, answer);
    assert.equal(await forced, false);
  }
  ui.close();
  const text = approvalText(tool('x'), options);
  assert.equal(text.task && text.bot, true);
  assert.match(text.alwaysText, /this live task only.*Research.*scheduled work.*all bots/);
  assert.equal(approvalText({ ...tool('x'), elevated: true }, options).task, false);
});

test('a policy decision that has already denied an action cannot be converted into a scoped offer', () => {
  const rules = [{ tool: '*', decision: 'allow' }, { tool: 'make_directory', decision: 'deny' }];
  assert.equal(decideApproval(tool('x'), { rules }).decision, 'deny');
  assert.equal(scopedApproval({ name: 'graph_request', args: { method: 'POST', path: '/me/sendMail' } }, { task: {}, rules }), null);
  assert.equal(denialKey('edit_file', { path: 'invoice', new_str: 'one' }), denialKey('edit_file', { path: './invoice', new_str: 'two' }));
  assert.equal(denialKey('run_shell', { command: 'echo fixture', timeout_ms: 5 }), denialKey('run_shell', { command: ' echo fixture ', timeout_ms: 30 }));
});

test('a linked task retains its own permission until /task new, including across a blocked turn', async () => {
  setRules([...asks, { tool: 'delete_path', decision: 'deny' }]);
  const run = await runner({ replies: [
    folder('start-linked'), callsWith('delete_path', { path: 'no-delete' }), final(),
    folder('next-linked'), final(), folder('after-reset'),
  ], answer: 'task' });
  await run.agent.submit('Make the folders.');
  const task = idOf(run.agent);
  assert.equal(permissionScopes().grants[0].scope, 'task');
  assert.equal(run.prompts.length, 1);
  await run.agent.submit('/continue');
  assert.equal(idOf(run.agent), task);
  assert.equal(existsSync('next-linked'), true);
  assert.equal(run.prompts.length, 1);
  await run.agent.submit('/task new');
  assert.deepEqual(permissionScopes().grants, []);
  await run.agent.submit('Start something else.');
  assert.notEqual(idOf(run.agent), task);
  assert.equal(run.prompts.length, 2);
});

test('declined Microsoft 365 writes stay identified across regrouping without blocking inspection or validation', async () => {
  const { TOOL_DEFINITIONS } = await import('../src/tool-definitions.js');
  const { approvalTargets } = TOOL_DEFINITIONS.find(item => item.function.name === 'graph_request');
  const send = { method: 'POST', path: '/me/messages/fixture/send', body: { comment: 'PRIVATE' } };
  const batch = { method: 'POST', path: '/$batch', body: { requests: [
    { id: '1', method: 'GET', url: '/me/messages' },
    { id: '2', method: 'POST', url: '/me/messages/fixture/send' },
  ] } };
  assert.deepEqual(approvalTargets(batch), approvalTargets(send));
  assert.deepEqual(approvalTargets(send), approvalTargets({ ...send, path: '/v1.0/ME/Messages/fixture/%73end?query=value' }));
  assert.doesNotMatch(JSON.stringify(approvalTargets(send)), /PRIVATE/);
  assert.notDeepEqual(approvalTargets(send), approvalTargets({ method: 'GET', path: '/me/messages/fixture' }));
  assert.throws(() => approvalTargets({ ...batch, body: { requests: [{ id: '1', Method: 'POST', url: '/me/sendMail' }] } }));
});

test('the full-screen and plain terminal take task and bot shortcuts only where offered', async () => {
  const { createTuiController, APPROVAL_ARM_DELAY_MS } = await import('../src/tui/controller.js');
  const { createReplUI } = await import('../src/repl.js');
  const { PassThrough } = await import('node:stream');
  const options = { allowAlways: true, allowBot: true, allowTask: true, approvalOwner: 'Research', alwaysScope: 'new folders' };
  let now = 10000;
  const tui = createTuiController({ now: () => now });
  for (const [key, choice] of [['t', 'task'], ['b', 'bot'], ['a', 'always'], ['y', true]]) {
    const asked = tui.ui.confirmTool(tool('x'), options);
    assert.deepEqual(tui.getSnapshot().card.choices, ['yes', 'no', 'task', 'bot', 'always']);
    tui.handleKey(key, {});
    assert.match(tui.getSnapshot().hint, /too soon/);
    now += APPROVAL_ARM_DELAY_MS;
    tui.handleKey(key, {});
    assert.equal(await asked, choice);
    const stdin = new PassThrough();
    const ui = createReplUI({ stdin, stdout: new PassThrough() });
    try {
      const line = ui.confirmTool(tool('x'), options);
      stdin.write(key + '\n');
      assert.equal(await line, choice);
    } finally { ui.close(); }
  }
  const careful = tui.ui.confirmTool({ ...tool('x'), reviewRequired: true }, options);
  now += APPROVAL_ARM_DELAY_MS;
  for (const key of ['b', 't', 'a']) tui.handleKey(key, {});
  assert.deepEqual(tui.getSnapshot().card.choices, ['yes', 'no']);
  tui.handleKey('', { return: true });
  assert.equal(await careful, false);
  tui.ui.close();
});

test('a scheduled task can use exactly its bot’s current grant and a revocation applies on the next run', async () => {
  const { addJob } = await import('../src/schedule.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const { lastRun } = await import('../src/run-records.js');
  const owner = bot('Granted'), other = bot('Separate');
  const first = await runner({ owner, replies: [folder('scheduled-first')], answer: 'bot' });
  await first.agent.submit('Create the first folder.');
  const [{ id }] = permissionScopes().grants;
  const run = async (botId, path) => {
    const job = addJob({ name: 'Scheduled fixture', schedule: 'every 1h', botId, workspace,
      prompt: 'Create the requested folder', approvalMode: 'ask' });
    await runJobHere(job.id, { createAgent: (ui, options) => createAgent(ui, { ...options, processHooks: false,
      executeLlmCall: scripted(folder(path), final()), loadCustomTools: async () => [] }) });
    return lastRun(job.id);
  };
  assert.equal((await run(owner.id, 'scheduled-granted')).approval.refused, 0);
  assert.equal(existsSync('scheduled-granted'), true);
  assert.equal((await run(other.id, 'scheduled-separate')).review.skipped, 1);
  assert.equal(existsSync('scheduled-separate'), false);
  await revokePermission('bot', owner.id, id);
  assert.equal((await run(owner.id, 'scheduled-revoked')).review.skipped, 1);
  assert.equal(existsSync('scheduled-revoked'), false);
});

test('Allow once survives unrelated permission edits in another chat but rechecks blocks and bot identity', async () => {
  const allowed = await runner({ replies: [folder('once-only')], answer: () => {
    writeFileSync(BOT_GRANTS_PATH, '{"grants":[]}');
    setRules([...asks, { tool: 'delete_path', decision: 'deny' }]);
    return true;
  } });
  await allowed.agent.submit('Make a folder.');
  assert.equal(existsSync('once-only'), true);
  assert.deepEqual(permissionScopes().grants, []);
  const blocked = await runner({ replies: [folder('late-denial')], answer: () => {
    setRules([...asks, { tool: 'make_directory', decision: 'deny' }]);
    return true;
  } });
  await blocked.agent.submit('Make another folder.');
  assert.equal(blocked.results[0].approval_status, 'blocked');
  assert.equal(existsSync('late-denial'), false);
  setRules(asks);
  const owner = bot('Replaced while open');
  const stale = await runner({ owner, replies: [folder('stale-owner')], answer: () => {
    updateJobs(jobs => jobs.map(item => ({ ...item, created_at: '2024-01-01T00:00:00.000Z' })));
    return true;
  } });
  await stale.agent.submit('Make another folder.');
  assert.equal(stale.results[0].approval_status, 'blocked');
  assert.equal(existsSync('stale-owner'), false);
});

test('a late block, cancellation or changed script prevents an offered scope from acting or being saved', async () => {
  const blocked = await runner({ replies: [folder('changed-rules')], answer: () => {
    setRules([...asks, { tool: 'make_directory', decision: 'deny' }]);
    return 'bot';
  } });
  await blocked.agent.submit('Create a folder.');
  assert.equal(existsSync('changed-rules'), false);
  assert.equal(blocked.results[0].approval_status, 'blocked');
  setRules(asks);
  const stopped = await runner({ replies: [folder('cancelled-scope')], answer: () => { stopped.agent.cancel(); return 'task'; } });
  await stopped.agent.submit('Create a folder.');
  assert.equal(existsSync('cancelled-scope'), false);
  setRules([{ tool: 'run_shell', decision: 'ask' }]);
  const command = process.platform === 'win32' ? '.\\sample.ps1' : './sample.ps1';
  writeFileSync('sample.ps1', 'Write-Output 1');
  const changed = await runner({ replies: [callsWith('run_shell', { command })], answer: () => {
    writeFileSync('sample.ps1', 'Write-Output 2');
    return 'bot';
  } });
  await changed.agent.submit('Check the sample.');
  assert.equal(changed.prompts.length, 1);
  assert.equal(changed.prompts[0].options.allowBot, true);
  assert.equal(changed.results[0].not_executed, true);
  assert.equal(changed.results[0].approval_status, 'blocked');
  assert.deepEqual(permissionScopes().grants, []);
  assert.equal(existsSync(BOT_GRANTS_PATH), false);
});

test('hidden characters or a truncated destination cannot become a longer permission', () => {
  for (const folder of ['unsafe\u202efolder', 'a'.repeat(2100)]) {
    const request = tool(join(root, folder, 'leaf'));
    assert.match(alwaysAllowOffer(request).unavailable, /displayed safely/);
    assert.equal(scopedApproval(request, { task: {}, rules: [] }), null);
  }
});

// Another chat, or a subagent beside this one, saves a permission while this
// chat's card is open (#1595).
for (const [other, mine] of [['always', 'always'], ['always', 'approve'], ['bot', 'bot'], ['bot', 'always'], ['always', 'bot']]) {
  test(`a permission saved elsewhere (${other}) does not void the answer to an open card (${mine})`, async () => {
    const elsewhere = await runner({ replies: [folder('elsewhere')], answer: other });
    const run = await runner({ replies: [folder('here')], answer: async () => {
      await elsewhere.agent.submit('Create the other folder.');
      assert.equal(existsSync('elsewhere'), true);
      return mine === 'approve' ? true : mine;
    } });
    await run.agent.submit('Create a folder.');
    assert.equal(run.results[0].action, 'directory_created');
    assert.equal(run.prompts.length, 1);
    assert.doesNotMatch(JSON.stringify(run.ui.events), /didn't save/);
    removeTree('here');
    removeTree('elsewhere');
  });
}

test('a card left open does not outlive a changed Ask rule or a new block', async () => {
  for (const [rules, choice] of [[[{ tool: 'make_directory', decision: 'deny' }], true], [[{ tool: 'make_directory', decision: 'deny' }], 'always'],
    [[{ tool: 'make_directory', path: join(workspace, '**'), decision: 'ask' }], 'bot']]) {
    setRules(asks);
    const run = await runner({ replies: [folder('changed-ask')], answer: () => { setRules(rules); return choice; } });
    await run.agent.submit('Create a folder.');
    assert.equal(run.results[0].approval_status, 'blocked');
    assert.equal(existsSync('changed-ask'), false);
    assert.equal(existsSync(BOT_GRANTS_PATH), false);
  }
});

// "Always allow" covers the whole working folder and goes above every other
// rule, so a rule added meanwhile counts even if it is not about this card.
const guarded = (path, decision) => [{ tool: 'make_directory', path: join(workspace, path), decision }, ...asks];
for (const [name, path, decision] of [['secret', 'secret*', 'ask'], ['plain', 'secret*/**', 'ask'], ['plain', 'secret*/**', 'deny']]) {
  test(`"Always allow" on an open card (${name}) does not switch off a new ${decision} rule for ${path}`, async () => {
    const rules = guarded(path, decision);
    const run = await runner({ replies: [folder(name), final(), folder('secret2/x')],
      answer: () => { if (run.prompts.length > 1) return false; setRules(rules); return 'always'; } });
    await run.agent.submit('Create a folder.');
    assert.equal(run.results[0].approval_status, 'blocked');
    assert.equal(existsSync(name), false);
    assert.deepEqual(JSON.parse(globals()).rules, rules);
    await run.agent.submit('Create the other folder.');
    assert.equal(existsSync('secret2'), false);
    assert.equal(run.prompts.length, decision === 'ask' ? 2 : 1);
  });
}

for (const choice of ['bot', 'task']) {
  test(`a permission for this ${choice} never answers an Ask rule added while its card was open`, async () => {
    const run = await runner({ replies: [folder('plain'), folder('plain2'), folder('secret2/x')],
      answer: () => { if (run.prompts.length > 1) return false; setRules(guarded('secret*/**', 'ask')); return choice; } });
    await run.agent.submit('Create the folders.');
    assert.equal(existsSync('plain'), true);
    assert.equal(existsSync('plain2'), true, 'the permission holds for its own rule');
    assert.equal(existsSync('secret2'), false);
    assert.equal(run.prompts.length, 2);
    removeTree('plain');
    removeTree('plain2');
  });
}

test('"Allow once" does not answer a different Ask rule added while the card was open', async () => {
  const run = await runner({ replies: [folder('secret')], answer: () => { setRules(guarded('secret*', 'ask')); return true; } });
  await run.agent.submit('Create a folder.');
  assert.equal(run.results[0].approval_status, 'blocked');
  assert.equal(existsSync('secret'), false);
});

test('a follow-up closes the approval it supersedes, so no answer is taken and then ignored', async () => {
  const events = [];
  const opened = [Promise.withResolvers(), Promise.withResolvers()];
  const prompts = () => events.filter(event => event.type === 'prompt');
  const ui = createDesktopUI(event => { events.push(event); if (event.type === 'prompt') opened[prompts().length - 1].resolve(event); });
  const agent = quitAfter(createAgent(ui, { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: scripted(folder('superseded'), folder('superseded'), final()) }));
  await agent.start();
  const work = agent.submit('Create a folder.');
  const card = await opened[0].promise;
  await agent.submit('/update Use it for the reports.');
  assert.deepEqual(events.filter(event => event.type === 'dismiss-prompt').map(event => event.id), [card.id]);
  assert.equal(ui.answer(card.id, 'approve'), false);
  // Closing the card is no refusal: the action can be asked again.
  const again = await opened[1].promise;
  assert.equal(existsSync('superseded'), false);
  ui.answer(again.id, 'approve');
  await work;
  assert.equal(existsSync('superseded'), true);
  assert.equal(prompts().length, 2);
});
