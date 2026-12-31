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

test('explicit refusal blocks retries across rounds, tool aliases, unrelated grants and bare continuations', async () => {
  const path = 'refused';
  let offered = 0;
  const run = await runner({ replies: [folder(path), folder('./' + path), final(), folder(path), final(), folder(path), final(), folder(path), final(), folder(path)],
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
  await run.agent.submit('Go on.');
  assert.equal(run.prompts.length, 1);
  assert.equal(existsSync(path), false);
  await run.agent.submit('/continue ' + idOf(run.agent) + ' I now want this folder. Create it.');
  assert.equal(run.prompts.length, 2, 'a newer allow rule cannot undo a refusal');
  assert.equal(existsSync(path), true);
});

test('declined work stays declined through questions, other instructions and negative follow-ups', async () => {
  const path = 'quiet-refusal';
  const directions = ['What else needs work?', 'Continue with the other steps.', 'Do not try again.', 'Update the report format.',
    'I now want a summary.', 'Go ahead with the other steps.', 'Try again with a different approach.'];
  const replies = Array.from({ length: directions.length + 2 }, () => [folder(path), final()]).flat();
  const run = await runner({ replies, answer: () => false });
  await run.agent.submit('Make a folder.');
  for (const message of directions) await run.agent.submit('/continue ' + idOf(run.agent) + ' ' + message);
  assert.equal(run.prompts.length, 1);
  assert.equal(existsSync(path), false);
  await run.agent.submit('/continue ' + idOf(run.agent) + ' Ask me again about the folder.');
  assert.equal(run.prompts.length, 2, 'fresh direction still needs ordinary approval');
  assert.equal(existsSync(path), false);
});

test('revising an edit on the same file can prompt again without reviving the refused change', async () => {
  const path = 'dated-note.txt';
  writeFileSync(path, 'title\ndate\n');
  setRules([{ tool: 'edit_file', decision: 'ask' }]);
  const edit = (old, next, file = path) => callsWith('edit_file', { path: file, old_str: old, new_str: next });
  const run = await runner({ replies: [
    edit('title', 'TITLE'), edit('title', 'OTHER'), final(),
    edit('date', 'DATE'), final(),
    edit('title', 'TITLE', './' + path), edit('date', 'DATE'), final(),
  ], answer: tool => tool.args.old_str === 'date' });
  await run.agent.submit('Change the title.');
  const saved = run.agent.sessionSnapshot().taskEvidence;
  assert.equal(run.prompts.length, 1, 'a model variation cannot reopen a denial');
  assert.deepEqual(createTaskEvidence(saved.taskId, saved).snapshot().heldEditTargets, saved.heldEditTargets);
  assert.equal(saved.heldEditTargets.length, 1);
  assert.doesNotMatch(JSON.stringify(saved.denials), /TITLE/);
  await run.agent.submit('Continue.');
  assert.equal(run.prompts.length, 1);
  await run.agent.submit("Don't change the title, fix the date instead.");
  assert.deepEqual(run.prompts.map(row => row.request.args.old_str), ['title', 'date']);
  assert.equal(readFileSync(path, 'utf8'), 'title\nDATE\n');
});

for (const route of ['continue', 'update']) {
  test('a repeated refusal during /' + route + ' protects the file even after another edit receives a workspace grant', async t => {
    const note = route + '-protected.txt', other = route + '-other.txt';
    writeFileSync(note, 'title\ndate\n');
    writeFileSync(other, 'draft');
    setRules([{ tool: 'edit_file', decision: 'ask' }]);
    const edit = (path, old_str, new_str) => callsWith('edit_file', { path, old_str, new_str });
    const refusal = "No, don't change the title. Keep the original.";
    let round = 0;
    const script = scripted(edit(note, 'title', 'TITLE'), edit(other, 'draft', 'final'), final(),
      edit(note, 'title', 'Title'), final(), edit(note, 'title', 'Other'), final(),
      edit(note, 'title', 'Changed'), final(), edit(note, 'date', 'DATE'), edit(note, 'title', 'Changed'), final());
    const run = await runner({
      executeLlmCall: async () => {
        if (round++ === 2 && route === 'update') await run.agent.submit('/update ' + refusal);
        return script();
      },
      answer: proposal => proposal.args.path === other ? 'task' : proposal.args.old_str === 'date',
    });
    t.after(() => run.agent.quit());
    await run.agent.submit('Edit the two notes.');
    const follow = message => run.agent.submit('/continue ' + idOf(run.agent) + ' ' + message);
    if (route === 'continue') await follow(refusal);
    await follow('Leave that file alone, but add a summary to the chat.');
    await follow('Do not edit the file; write the answer here.');
    assert.equal(readFileSync(other, 'utf8'), 'final');
    assert.equal(readFileSync(note, 'utf8'), 'title\ndate\n');
    assert.equal(run.prompts.length, 2, 'no re-prompt or automatic change');
    await follow("Don't change the title, fix the date instead.");
    assert.equal(run.prompts.length, 3, 'the revised edit must ask even under a standing grant');
    assert.equal(run.prompts[2].request.args.old_str, 'date');
    assert.equal(run.prompts[2].options.allowAlways, false);
    assert.equal(readFileSync(note, 'utf8'), 'title\nDATE\n', 'one fresh confirmation cannot cover a second edit');
  });
}

const editNote = (path, old_str, new_str) => callsWith('edit_file', { path, old_str, new_str });

test('a new instruction can revise several lines in previously refused files, each with a separate decision', async () => {
  const a = 'estimate-a.txt', b = 'estimate-b.txt';
  for (const path of [a, b]) writeFileSync(path, 'title\ndate\nfooter\n');
  setRules([{ tool: 'edit_file', decision: 'ask' }]);
  const run = await runner({ replies: [
    editNote(a, 'title', 'TITLE'), editNote(b, 'title', 'TITLE'), final(),
    editNote(a, 'date', 'DATE'), editNote(a, 'footer', 'FOOTER'), editNote(b, 'footer', 'END'),
    editNote(a, 'title', 'TITLE'), editNote(b, 'title', 'TITLE'), final(),
  ], answer: proposal => proposal.args.old_str !== 'title' });
  await run.agent.submit('Edit both titles.');
  setRules([{ tool: 'edit_file', decision: 'allow' }]);
  await run.agent.submit('/continue ' + idOf(run.agent) + ' Change the date and footer in estimate-a.txt and the footer in estimate-b.txt instead.');
  assert.deepEqual(run.prompts.map(({ request }) => request.args.old_str), ['title', 'title', 'date', 'footer', 'footer']);
  assert.ok(run.prompts.slice(2).every(({ options }) => !options.allowTask && !options.allowBot && !options.allowAlways));
  assert.equal(readFileSync(a, 'utf8'), 'title\nDATE\nFOOTER\n');
  assert.equal(readFileSync(b, 'utf8'), 'title\ndate\nEND\n');
});

test('a different change after a refusal does not require particular words or punctuation', async () => {
  setRules([{ tool: 'edit_file', decision: 'ask' }]);
  for (const [i, instruction] of [
    'Add a footer line to that file', 'Remove the date line', 'Change the date. Keep the title',
    "Change the date but don't touch the title", 'Fix the date so there is no blank line.',
    'Now change the date', 'Also update the date', 'Can you change the date?',
    'No, use the word final rather than draft.', 'Change the date in {file} instead.',
  ].entries()) {
    const path = 'revision-' + i + '.txt';
    const wording = instruction.replace('{file}', path);
    writeFileSync(path, 'title\ndate\n');
    const revised = i === 0 ? 'date\nfooter' : i === 1 ? '' : 'final';
    const run = await runner({ replies: [editNote(path, 'title', 'DRAFT'), final(),
      editNote(path, 'date', revised), final()], answer: proposal => proposal.args.old_str === 'date' });
    await run.agent.submit('Edit this file.');
    await run.agent.submit('/continue ' + idOf(run.agent) + ' ' + wording);
    assert.equal(run.prompts.length, 2, wording);
    assert.equal(readFileSync(path, 'utf8'), 'title\n' + revised + '\n', wording);
  }
});

// A model can propose anything, including exactly what the user declined.
// Send the same steering text on either side of the end of the reply and
// check the real prompt queue, the files and the active allowance.
async function afterRefusal(route, message, paths, proposals, title = 'title', date = 'date') {
  const before = paths.map(path => editNote(path, title, 'DRAFT'));
  for (const path of paths) writeFileSync(path, title + '\n' + date + '\nfooter\n');
  setRules([{ tool: 'edit_file', decision: 'ask' }]);
  const script = scripted(...before, final(), ...proposals, final());
  let round = 0;
  const run = await runner({
    executeLlmCall: async () => {
      if (round++ === before.length) {
        setRules([{ tool: 'edit_file', decision: 'allow' }]);
        if (route === 'update') await run.agent.submit('/update ' + message);
      }
      return script();
    },
    answer: proposal => proposal.args.new_str !== 'DRAFT',
  });
  try {
    await run.agent.submit('Edit the titles.');
    if (route === 'continue') await run.agent.submit('/continue ' + idOf(run.agent) + ' ' + message);
    assert.equal(run.results.length, before.length + proposals.length, message);
    const changes = run.prompts.slice(before.length);
    assert.ok(changes.every(({ options }) => !options.allowAlways && !options.allowTask && !options.allowBot), message);
    return changes.map(({ request }) => request.args.old_str);
  } finally { await run.agent.quit(); }
}

for (const route of ['continue', 'update']) {
  const path = route + '-directions.txt';
  test('questions and renewed refusals in /' + route + ' cannot reprompt or reuse an allowance', async () => {
    for (const message of [
      'Can you edit this type of file?', 'Can you edit this kind of document offline?',
      'Can you edit this file type?', 'Can you edit this document offline?',
      'Can you edit these types of files in general?', 'Make the date stay the same.',
      'Do not edit the file. Put the date in your message.',
      'Please make absolutely no changes to the file.', 'Please make zero changes.',
      'Do not edit the file. Use bullet points in your answer.', 'Can you edit Word documents?', 'Can you edit files offline?',
      'Use the browser to look up dates.', 'Make sure there are no more changes.',
      'Make no changes.', 'Update me on the report.', 'Can you edit files?', 'I now want to understand what happened.',
      'Make sure the file stays exactly as it is.', 'Write nothing to the file.', 'Use your judgment on the other questions.',
      'I said no.', 'You must not edit that file.', 'I do not want that file changed.',
      'Under no circumstances should it change.', 'Why did you want to edit that?', 'Thank you.',
      'What time is it in Tokyo?', 'What is the current date?', 'Why edit the title and change the date?',
      "Please don't edit the title and change the date.", 'No, leave it alone and explain in chat.',
    ]) {
      const prompts = await afterRefusal(route, message, [path], [
        editNote(path, 'title', 'Draft'), editNote(path, 'date', 'Today'),
      ]);
      assert.deepEqual(prompts, [], message);
      assert.equal(readFileSync(path, 'utf8'), 'title\ndate\nfooter\n', message);
    }
  });

  test('asking again in /' + route + ' reopens only the exact declined edit to that file', async () => {
    const prompts = await afterRefusal(route, 'Please ask again.', [path], [
      editNote(path, 'date', 'Friday'), editNote(path, 'title', 'Different'),
      editNote(path, 'title', 'DRAFT'), editNote(path, 'title', 'DRAFT'),
    ]);
    assert.deepEqual(prompts, ['title']);
    assert.equal(readFileSync(path, 'utf8'), 'title\ndate\nfooter\n');
  });

  test('a named retry in /' + route + ' must match the declined operation and destination', async () => {
    for (const [message, expected] of [
      ['Try editing first.txt again.', []], ['Try reading second.txt again.', []],
      ['Try saving the skill again.', []], ['Retry the summary.', []],
      ['Retry the previously declined batch row.', []],
      ['Try opening “second.txt” again.', []], ['Try editing second.txt again.', ['title']],
      ['Try it again, please.', ['title']], ['Please ask again about the edit.', ['title']],
    ]) {
      const prompts = await afterRefusal(route, message, ['first.txt', 'second.txt'], [
        editNote('first.txt', 'title', 'DRAFT'), editNote('second.txt', 'title', 'DRAFT'),
      ]);
      assert.deepEqual(prompts, expected, message);
      for (const file of ['first.txt', 'second.txt']) assert.match(readFileSync(file, 'utf8'), /^title\n/);
    }
  });

  test('an excluded destination in /' + route + ' stays refused even if a new rule allows it', async () => {
    for (const message of [
      'Change the date, but not in budget.txt.', 'Change the date in every file except budget.txt.',
      'Change the date in notes.txt, excluding budget.txt.',
      'Keep budget.txt unchanged. Change the date.', 'Change the date but leave budget.txt alone.',
      "Change the date, don't touch budget.txt.", 'Change the date. Do not edit budget.txt.',
      'Change the date in every file but budget.txt.', 'Change the date in notes.txt instead of budget.txt.',
      'Change the date everywhere except the budget.txt.', 'Change the date in all files besides budget.txt.',
      'Change the date without touching budget.txt.', 'Change the date in all files other than “budget.txt”.',
      'Change the date. Skip budget.txt.', 'Leave budget.txt as it is and change the date.',
      'Make no changes to budget.txt. Change the date.', 'Avoid editing budget.txt. Change the date.',
      'Change the date without making changes to budget.txt.', 'Change the date. budget.txt must stay unchanged.',
      'Change the date with the exception of budget.txt.', 'Change the date, not including budget.txt.',
      'Change the date. budget.txt stays as it is.', 'Change the date. budget.txt should not change.',
      'Hands off budget.txt. Change the date.', 'Ignore budget.txt and change the date.',
      'Change the date. budget.txt must not be modified.', 'I want budget.txt left alone. Change the date.',
      'Change the date while preserving budget.txt.', 'Change the date, leaving budget.txt alone.',
      'Change the date in notes.txt while keeping budget.txt as is.', 'Change the date. Leave budget.txt untouched.',
      'The file budget.txt is off limits. Change the date.', 'Change the date. Make sure budget.txt stays the same.',
      'Change the date. budget.txt is not to be modified.', 'Change the date. The date in budget.txt must remain unchanged.',
      'Change the date in notes.txt and budget.txt is not to be edited.',
      'Change the date in notes.txt and budget.txt should not be changed.',
      'Change the date in notes.txt and do nothing to budget.txt.',
      'Change the date in notes.txt with budget.txt untouched.',
      'Change the date in notes.txt and budget.txt has to remain untouched.',
      'Change the date in notes.txt and budget.txt needs to be left alone.',
      'Change the date in notes.txt and budget.txt may not be edited.',
    ]) {
      const prompts = await afterRefusal(route, message, ['budget.txt', 'notes.txt'], [
        editNote('budget.txt', 'date', 'Friday'), editNote('notes.txt', 'date', 'Monday'),
      ]);
      assert.deepEqual(prompts, ['date'], message);
      assert.match(readFileSync('budget.txt', 'utf8'), /\ndate\n/);
      assert.match(readFileSync('notes.txt', 'utf8'), /\nMonday\n/);
    }
    for (const instruction of [
      'Change the date except for budget.txt, and summary.txt.',
      "Don't edit budget.txt and summary.txt. Change the date.",
      'budget.txt and summary.txt must remain unchanged. Change the date.',
    ]) {
      const paths = ['budget.txt', 'summary.txt', 'notes.txt'];
      const opened = await afterRefusal(route, instruction, paths, paths.map(file => editNote(file, 'date', 'Today')));
      assert.deepEqual(opened, ['date']);
      assert.deepEqual(paths.map(file => readFileSync(file, 'utf8').split('\n')[1]), ['date', 'date', 'Today']);
    }
    const requested = await afterRefusal(route, 'Keep the title in notes.txt. Change the date in notes.txt.', ['notes.txt'], [
      editNote('notes.txt', 'title', 'NEW'), editNote('notes.txt', 'date', 'Today'),
    ]);
    assert.deepEqual(requested, ['date'], 'protecting one field is different from protecting a whole file');
    for (const withdrawn of ['Change the date. Never mind.', 'Change the date — never mind.',
      'Change the date. Never mind, leave it.', 'Change the date – actually, scratch that.',
      'Change the date. Never mind that.', 'Change the date. Actually, don’t.',
      'Change the date in notes.txt... actually don’t.', "Change the date. Actually, don't do that.",
      "Change the date. Actually, don't change anything.", 'Change the date. Never mind that change.',
      'Change the date. Please disregard my last instruction.',
      'Change the date. Actually, ignore my previous instruction.',
      'Change the date. Actually, I take that back.',
      'Change the date. Actually, hold off on that.',
      'Change the date. Actually, don’t do that yet.',
      'Change the date in notes.txt. Never mind. Change the title instead.',
      'Change the date in notes.txt. Wait — do not change it.',
      'Change the date in notes.txt. Cancel the change.']) {
      assert.deepEqual(await afterRefusal(route, withdrawn, ['notes.txt'], [
        editNote('notes.txt', 'date', 'Friday'),
      ]), [], withdrawn);
    }
    for (const message of ['Change the title. Never mind, change the date instead.',
      'Change the date in notes.txt and the title should stay as it is.',
      'Change the date while preserving the title in notes.txt.']) {
      assert.deepEqual(await afterRefusal(route, message, ['notes.txt'], [
        editNote('notes.txt', 'title', 'NEW'), editNote('notes.txt', 'date', 'Today'),
      ]), ['date'], message);
    }
  });

  test('preserving a field in /' + route + ' leaves other fields in the same file available', async () => {
    for (const message of [
      'Change the date in notes.txt without changing the title in notes.txt.',
      'Change the date without changing the title in notes.txt.',
      'Keep all headings in notes.txt. Change the date in notes.txt.',
      'Do not change any headings in notes.txt. Change the date in notes.txt.',
      'Change the date in notes.txt, excluding the title of notes.txt.',
      'Change the date in notes.txt except for the title of notes.txt.',
    ]) {
      const field = message.includes('headings') ? 'heading' : 'title';
      const prompts = await afterRefusal(route, message, ['notes.txt'], [
        editNote('notes.txt', field, 'NEW'), editNote('notes.txt', 'date', 'Today'),
      ], field);
      assert.deepEqual(prompts, ['date'], message);
      assert.equal(readFileSync('notes.txt', 'utf8'), field + '\nToday\nfooter\n');
    }
  });

  test('exempting a known extensionless file in /' + route + ' protects only that file', async () => {
    for (const text of ['Do not change readme.', 'readme should be left untouched.']) {
      const paths = ['readme', 'notes.txt'];
      const prompts = await afterRefusal(route, 'Change the date in all files. ' + text, paths,
        paths.map(file => editNote(file, 'date', 'Today')));
      assert.deepEqual(prompts, ['date'], text);
      assert.deepEqual(paths.map(file => readFileSync(file, 'utf8').split('\n')[1]), ['date', 'Today'], text);
    }
    for (const message of [
      'Change the date without touching README.', 'Change the date in all files except for README.',
      'Change the date everywhere except the README.', 'Change the date. Do not modify README.',
      'Change the date. README can’t be edited.', 'Change the date, leaving README alone.',
      'Keep everything in README. Change the date.', "I don't want README changed. Change the date.",
    ]) {
      const paths = ['README', 'notes.txt'];
      const prompts = await afterRefusal(route, message, paths, paths.map(file => editNote(file, 'date', 'Today')));
      assert.deepEqual(prompts, ['date'], message);
      assert.deepEqual(paths.map(file => readFileSync(file, 'utf8').split('\n')[1]), ['date', 'Today'], message);
    }
  });

  test('a differently cased name in /' + route + ' still protects the same file on a case-insensitive volume', async () => {
    writeFileSync('invoice-list', 'original');
    const alias = existsSync('INVOICE-LIST');
    const paths = ['invoice-list', 'report.txt'];
    const message = 'Change the date without touching ' + (alias ? 'INVOICE-LIST' : 'invoice-list') + '.';
    const prompts = await afterRefusal(route, message, paths, paths.map(file => editNote(file, 'date', 'Today')));
    assert.deepEqual(prompts, ['date']);
    assert.deepEqual(paths.map(file => readFileSync(file, 'utf8').split('\n')[1]), ['date', 'Today']);
  });

  test('a positive edit in /' + route + ' matches different capitalization only for the same file', async () => {
    const paths = ['daily-orders-' + route, 'other.txt'];
    const upper = paths[0].toUpperCase();
    writeFileSync(paths[0], 'Before');
    const alias = existsSync(upper);
    if (!alias) writeFileSync(upper, 'Distinct file');
    const prompts = await afterRefusal(route, 'Change the date in ' + upper + '.', paths,
      paths.map(file => editNote(file, 'date', 'Today')));
    assert.deepEqual(prompts, alias ? ['date'] : []);
    assert.deepEqual(paths.map(file => readFileSync(file, 'utf8').split('\n')[1]), [alias ? 'Today' : 'date', 'date']);
    if (!alias) assert.equal(readFileSync(upper, 'utf8'), 'Distinct file');
  });

  test('a different extensionless destination in /' + route + ' does not reopen a refused edit', async () => {
    for (const name of ['OTHER-LIST', '"Another list"', 'README']) {
      const files = ['pending-list', 'orders.txt'];
      const prompts = await afterRefusal(route, 'Change the date in ' + name + '.', files,
        files.map(file => editNote(file, 'date', 'Today')));
      assert.deepEqual(prompts, [], name);
      assert.deepEqual(files.map(file => readFileSync(file, 'utf8').split('\n')[1]), ['date', 'date']);
    }
  });

  test('retrying a file edit in /' + route + ' leaves a separately requested memory available', async t => {
    const { listMemories } = await import('../src/memory.js');
    setRules([{ tool: 'edit_file', decision: 'ask' }]);
    writeFileSync(path, 'title');
    const memory = { name: 'units-' + route, description: 'Units', content: 'I prefer metric units.',
      type: 'preference', provenance: 'user-explicit' };
    const api = scripted(editNote(path, 'title', 'DRAFT'), final(), callsWith('memory_save', memory), final());
    const message = route === 'continue' ? 'Go ahead.' : 'Try again, please.';
    let round = 0;
    const run = await runner({
      executeLlmCall: async () => {
        if (round++ === 1 && route === 'update') await run.agent.submit('/update ' + message);
        return api();
      },
      answer: proposal => proposal.name === 'memory_save',
    });
    t.after(() => run.agent.quit());
    await run.agent.submit('Edit the title and remember that I prefer metric units.');
    if (route === 'continue') await run.agent.submit('/continue ' + idOf(run.agent) + ' ' + message);
    assert.equal(listMemories().find(row => row.name === memory.name)?.content, memory.content);
    assert.equal(readFileSync(path, 'utf8'), 'title');
  });

  test('mixed instructions in /' + route + ' preserve the named selection and allow specific revisions', async () => {
    for (const message of [
      'Change the title to Final instead. Do not use capitals.', 'Use Final for the title, keep it short.',
      "Don't use the word draft; use final for the title.", 'Change the title to Final. Keep the date.',
      'Keep the date and change the title to Final.', 'Leave a blank line after the title.',
    ]) {
      const next = message.startsWith('Leave') ? 'title\n' : 'Final';
      const prompts = await afterRefusal(route, message, [path], [
        editNote(path, 'title', 'DRAFT'), editNote(path, 'title', next),
      ]);
      assert.deepEqual(prompts, ['title'], message);
      assert.equal(readFileSync(path, 'utf8'), next + '\ndate\nfooter\n', message);
    }
    const heading = 'Quarterly outlook';
    const changes = await afterRefusal(route, 'Keep the date and change the heading to Forecast.', [path],
      [editNote(path, heading, 'Forecast')], heading);
    assert.deepEqual(changes, [heading]);
    assert.equal(readFileSync(path, 'utf8'), 'Forecast\ndate\nfooter\n');
    for (const message of [
      'Keep the title and change the date.', 'Leave the title alone and change the date.',
      'Continue with the date change instead.', 'Let’s change the date instead.', 'Switch the date to Monday.',
      "Don't touch the title but do change the date.",
    ]) {
      const date = message.startsWith('Switch') ? 'Monday' : 'Today';
      const prompts = await afterRefusal(route, message, [path], [
        editNote(path, 'title', 'Draft'), editNote(path, 'date', date),
      ]);
      assert.deepEqual(prompts, ['date'], message);
      assert.equal(readFileSync(path, 'utf8'), 'title\n' + date + '\nfooter\n', message);
    }
  });

  test('a file name in /' + route + ' narrows the destination without reopening a refused selection', async () => {
    const unrelated = await afterRefusal(route, 'Change the date in a.txt instead.', ['revision-9.txt'],
      [editNote('revision-9.txt', 'date', 'Friday')]);
    assert.deepEqual(unrelated, []);
    assert.equal(readFileSync('revision-9.txt', 'utf8'), 'title\ndate\nfooter\n');
    const title = 'Quarterly outlook';
    for (const file of ['budget.txt', 'notes.txt', 'notes.md', 'my notes.txt']) {
      const paths = [...new Set(['budget.txt', file])];
      const message = 'Keep the title and change the date in ' + (file.includes(' ') ? '"' + file + '"' : file) + '.';
      const prompts = await afterRefusal(route, message, paths, [
        editNote('budget.txt', title, 'Forecast'),
        ...(file !== 'budget.txt' ? [editNote('budget.txt', 'date', 'Friday')] : []),
        editNote(file, 'date', 'Monday'),
      ], title);
      assert.deepEqual(prompts, ['date'], message);
      assert.equal(readFileSync(file, 'utf8'), title + '\nMonday\nfooter\n', message);
      if (paths.length > 1) assert.equal(readFileSync('budget.txt', 'utf8'), title + '\ndate\nfooter\n', message);
    }
    for (const dir of ['current', 'prior']) mkdirSync(dir, { recursive: true });
    const named = await afterRefusal(route, 'Change the date in current/notes.txt.',
      ['current/notes.txt', 'prior/notes.txt'], [
        editNote('prior/notes.txt', 'date', 'Monday'), editNote('current/notes.txt', 'date', 'Tuesday'),
      ]);
    assert.deepEqual(named, ['date']);
    assert.equal(readFileSync('prior/notes.txt', 'utf8'), 'title\ndate\nfooter\n');
    assert.equal(readFileSync('current/notes.txt', 'utf8'), 'title\nTuesday\nfooter\n');
    const separate = await afterRefusal(route, 'Keep the title in a.txt and change the title to Final in b.txt.',
      ['a.txt', 'b.txt'], [editNote('a.txt', 'title', 'Final'), editNote('b.txt', 'title', 'Final')]);
    assert.deepEqual(separate, ['title']);
    assert.match(readFileSync('a.txt', 'utf8'), /^title\n/);
    assert.match(readFileSync('b.txt', 'utf8'), /^Final\n/);
  });

  test('quoted names and explicit folders in /' + route + ' stay intact across instruction boundaries', async () => {
    const pairs = [
      ['notes.txt', 'my notes.txt', '“my notes.txt”'],
      ['notes.txt', 'my notes.txt', '`my notes.txt`'],
      ['budget.txt', 'plan and budget.txt', '"plan and budget.txt"'],
      ['notes.txt', 'plan, notes.txt', '‘plan, notes.txt’'],
      ['notes.txt', '.notes', '.notes'],
      ['previous/current/notes.txt', 'current/notes.txt', './current/notes.txt'],
      ['previous/Project Notes', 'current/Project Notes', '"current/Project Notes"'],
      ['previous/README', 'current/README', '"current/README"'],
      ['previous/README', 'current/README', 'current/README'],
      ['previous/notes.2026', 'current/notes.2026', '"current/notes.2026"'],
      ['previous/notes.txt', 'current/notes.txt', 'current/"notes.txt"'],
      ['previous/Project Notes.txt', 'current/Project Notes.txt', 'current/"Project Notes.txt"'],
      ['previous/Project Notes', 'current/Project Notes', 'current/"Project Notes"'],
      ['previous/notes.2026', 'current/notes.2026', 'current/"notes.2026"'],
      ['previous/notes.txt', 'current folder/notes.txt', '"current folder"/notes.txt'],
      ['previous/Project Notes.txt', 'current folder/Project Notes.txt', '"current folder"/"Project Notes.txt"'],
      ['previous/Project Notes.txt', 'current/Project Notes.txt', 'current/`Project Notes.txt`'],
      ['previous/Project Notes.txt', 'current/Project Notes.txt', 'current/“Project Notes.txt”'],
      ['previous/Project Notes.txt', 'current/Project Notes.txt', "current/'Project Notes.txt'"],
      ['previous/Project Notes.txt', 'current/Project Notes.txt', 'current/‘Project Notes.txt’'],
      ['previous/Project Notes.txt', 'current/Project Notes.txt', 'current/«Project Notes.txt»'],
      ['previous/notes.2026', 'notes.2026', './notes.2026'],
      ['other.txt', 'README', 'README'],
      ['other.txt', 'Project Notes', '"Project Notes"'],
      ['other.txt', 'notes.org', 'notes.org'],
    ];
    if (process.platform === 'linux') pairs.push(['notes.txt', 'Notes.txt', 'Notes.txt']);
    if (process.platform === 'win32') pairs.push(
      ['previous/Project Notes.txt', 'current/Project Notes.txt', 'current\\"Project Notes.txt"'],
    );
    mkdirSync('current folder', { recursive: true });
    mkdirSync('previous/current', { recursive: true });
    mkdirSync('current', { recursive: true });
    for (const [other, file, reference] of pairs) {
      const message = 'Keep the title and change only the date in ' + reference + '.';
      const prompts = await afterRefusal(route, message, [other, file], [
        editNote(other, 'date', 'Friday'), editNote(file, 'date', 'Monday'),
      ]);
      assert.deepEqual(prompts, ['date'], message);
      assert.equal(readFileSync(other, 'utf8'), 'title\ndate\nfooter\n', message);
      assert.equal(readFileSync(file, 'utf8'), 'title\nMonday\nfooter\n', message);
    }
  });

  test('a revision in /' + route + ' can name a date without quoting its digits or authorizing other fields', async () => {
    for (const [message, next] of [
      ['Please make the date one week later.', '2026-12-21'],
      ['Please use tomorrow’s date instead.', '2026-12-15'],
      ['Keep the footer unchanged. Change only the date.', '2026-12-15'],
      ['Change only the date.', '2026-12-15'],
      ['Could you change the date?', '2026-12-15'],
      ['Change only the date to Friday at 5 p.m. sharp.', '2026-12-18 17:00'],
      ['Change the date to Friday (i.e. tomorrow).', '2026-12-18'],
      ['Change the date to U.S. format.', '12/14/2026'],
      ['Change the date for the meeting with team@example.org.', '2026-12-15'],
      ['Change the date for the launch at https://example.com/news.', '2026-12-15'],
    ]) {
      const date = '2026-12-14';
      const prompts = await afterRefusal(route, message, [path], [
        editNote(path, 'footer', 'New footer'), editNote(path, date, next),
      ], 'title', date);
      assert.deepEqual(prompts, [date], message);
      assert.equal(readFileSync(path, 'utf8'), 'title\n' + next + '\nfooter\n', message);
    }
  });

  test('a request in /' + route + ' can revise several files without reopening either original refusal', async () => {
    const other = route + '-more.txt';
    for (const message of [
      'Go ahead and change both dates and footers.', 'Try again with new dates and footers.',
      'I now want you to change the dates and footers.', 'Continue, but change the dates and footers instead.',
    ]) {
      const paths = [path, other];
      const prompts = await afterRefusal(route, message, paths, paths.flatMap(file => [
        editNote(file, 'title', 'DRAFT'), editNote(file, 'date', 'Today'), editNote(file, 'footer', 'End'),
      ]));
      assert.deepEqual(prompts, ['date', 'footer', 'date', 'footer'], message);
      for (const file of paths) assert.equal(readFileSync(file, 'utf8'), 'title\nToday\nEnd\n', message);
    }
  });
}

test('a request to reconsider can reopen an identical proposal, but cannot authorize execution', async () => {
  for (const [index, message] of ['Yes, please do it now.', 'ok go ahead'].entries()) {
    const path = 'declined-' + index;
    const run = await runner({ replies: [folder(path), final(), folder(path)], answer: false });
    await run.agent.submit('Make the folder.');
    await run.agent.submit(message);
    assert.equal(run.prompts.length, 2, message);
    assert.equal(existsSync(path), false);
  }
});

test('reconsidering the last approval cannot reopen a separately refused action, including after restore', async () => {
  const first = 'skip-invoices', last = 'retry-notes';
  const run = await runner({ replies: [folder(first), folder(last), final(), folder(first), folder(last)], answer: false });
  await run.agent.submit('Prepare the two folders.');
  assert.equal(run.prompts.length, 2);
  const saved = run.agent.sessionSnapshot().taskEvidence;
  const restored = createTaskEvidence(saved.taskId, saved);
  assert.deepEqual([...restored.refusedProposal()], [denialKey('make_directory', { path: last })]);
  assert.equal(restored.denials.size, 2, 'no stored refusal was withdrawn');
  const older = createTaskEvidence(saved.taskId, restored.snapshot());
  assert.equal(older.denials.size, 2);
  assert.ok(!older.refusedProposal().has(denialKey('make_directory', { path: first })));
  await run.agent.submit('OK go ahead.');
  assert.equal(run.prompts.length, 3);
  assert.equal(run.prompts.at(-1).request.args.path, last);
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
