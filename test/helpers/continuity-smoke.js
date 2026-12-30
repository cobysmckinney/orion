// A focused run of desktop-smoke against its loopback provider and disposable
// home. Exercises the real preload, IPC validation, agent and persistent stores.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const firstRequest = 'Review the weekly order report';
const correction = 'Actually, always exclude cancelled orders from these reports.';
const planRequest = 'Organize the weekly order checks';
const lastRequest = 'Review the next monthly report';
const revisedRequest = 'Summarize the revised monthly report';
const approvalRequest = 'Prepare a note for the next stock check';
const folderRequest = 'Create the receipts folder in this workspace';
const preferenceRequest = 'Only this time, use bullets. Also remember that I prefer metric units.';
const followUpRequest = 'Which units were in the original order report?';
let report, release, attempts = 0;

// A controlled transport boundary gives the UI time to address a particular
// step. Only the test can release this reply, not a renderer IPC method.
export function continuityResponse(messages, lastText, response, { say, toolCall }) {
  if (!report) return false;
  // The host may append its own note after a tool result.
  const requests = [firstRequest, correction, planRequest, approvalRequest, folderRequest, revisedRequest,
    preferenceRequest, followUpRequest, 'For the current plan,', 'Continue the unfinished'];
  const latest = messages.findLast(item => item.role === 'user' && requests.some(text => String(item.content).includes(text)));
  if (latest) lastText = String(latest.content);
  const received = id => messages.some(message => message.tool_call_id === id);
  if (lastText.includes(preferenceRequest)) {
    if (!received('units')) toolCall(response, 'units', 'memory_save',
      { name: 'order-units', description: 'Units', content: 'I prefer metric units.', type: 'preference' });
    else say(response, 'I left the units preference unsaved.');
  } else if (lastText.includes(followUpRequest)) {
    // A new task and a different destination must not bypass a refusal.
    if (!received('units_note')) toolCall(response, 'units_note', 'bot_notebook',
      { id: 'b0b0b0b0', notebook: '- I prefer metric units.' });
    else say(response, 'The order report did not specify units.');
  } else if (lastText.includes(approvalRequest)) {
    if (!received('prepare_note')) toolCall(response, 'prepare_note', 'edit_file',
      { path: 'Stock reminder.txt', old_str: '', new_str: 'Check the stock on Thursday.' });
    else say(response, 'The note still needs your approval.');
  } else if (lastText.includes(folderRequest)) {
    if (!received('receipts_dir')) toolCall(response, 'receipts_dir', 'make_directory', { path: 'Receipts' });
    else say(response, 'Finished reviewing the folder request.');
  } else if (lastText.includes(firstRequest)) {
    if (!received('order_file')) toolCall(response, 'order_file', 'read_file', { filename: report });
    else say(response, 'Two orders appear in the weekly report.');
  } else if (lastText.includes(correction)) say(response, 'I excluded cancelled orders. One order remains.');
  else if (lastText.includes(planRequest)) {
    if (!received('order_plan')) {
      toolCall(response, 'order_plan', 'update_plan', { items: [
        { text: 'Check the order file', status: 'done', note: 'Two rows inspected.' },
        { text: 'Review totals for the week', status: 'in_progress' },
        { text: 'Compare regional totals', status: 'pending' },
        { text: 'Prepare the summary', status: 'pending' },
      ] });
    } else {
      release = () => say(response, 'Results from the original request.');
    }
  } else if (lastText.includes(revisedRequest)) {
    attempts++;
    say(response, 'Reviewed the revised report once.');
  } else if (lastText.includes('For the current plan,') || lastText.includes('Continue the unfinished')) {
    say(response, 'Finished reviewing the revised plan.');
  } else return false;
  return true;
}

// Run axe in a separate world in the disposable app, without access to
// its bridge and without changing the app's content security policy.
export async function checkContinuity({ fixture, js, fill, idle, shotAcross, until, waitFor, selectedChat, botOptions, contents }) {
  const isolated = code => contents.executeJavaScriptInIsolatedWorld(303, [{ code }]);
  const axe = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  await isolated(axe + '\n;true');
  const audit = async label => {
    // Measure the actual settled foreground and background. In particular,
    // returning focus from a dialog can start the reply actions' fade.
    await isolated(`new Promise(done => requestAnimationFrame(done)).then(() =>
      Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition && a.playState === "running")
        .map(a => a.finished.catch(() => null)))).then(() => true)`);
    const issues = await isolated(`axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
      resultTypes: ['violations'],
    }).then(result => result.violations.map(v => [v.impact, v.id, v.nodes.slice(0, 3).map(node => node.target)]))`);
    if (issues.length) console.log('Accessibility', label, JSON.stringify(issues));
    assert.deepEqual(issues.filter(([impact]) => ['serious', 'critical'].includes(impact)), [], label);
  };
  const tab = () => press('Tab', 9);
  const press = async (key, windowsVirtualKeyCode) => {
    const event = { key, code: key, windowsVirtualKeyCode };
    const debug = contents.debugger;
    const attach = !debug.isAttached();
    if (attach) debug.attach();
    try {
      await debug.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
      await debug.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    } finally { if (attach) debug.detach(); }
  };
  report = join(fixture, 'weekly-orders.txt');
  writeFileSync(report, 'Order A, completed\nOrder B, cancelled\n');
  const quoted = JSON.stringify;
  const find = (selector, text) => text
    ? '[...document.querySelectorAll(' + quoted(selector) + ')].find(b => b.textContent.trim() === ' + quoted(text) + ')'
    : 'document.querySelector(' + quoted(selector) + ')';
  const click = async (selector, text) => {
    const button = find(selector, text);
    await until(button + '?.matches(":enabled, summary")');
    await js(button + '.click()');
  };
  const send = async text => {
    await fill('#input', text);
    await until('document.getElementById("input").value === ' + quoted(text));
    await js('document.getElementById("composer").requestSubmit()');
  };
  const has = (selector, text) => until('document.querySelector(' + quoted(selector) + ')?.textContent.includes(' + quoted(text) + ')');
  const openWorkflow = async () => {
    const control = '[...document.querySelectorAll(".message-actions .reply-reuse")].at(-1)';
    await until(control + '?.textContent.trim() === "Reuse this task"');
    await js(control + '.click()');
    await until('!!document.querySelector(".workflow-editor[open] .workflow-preview")');
    await until('document.activeElement.matches(".workflow-scroll")');
    assert.equal(await js('document.querySelectorAll(".workflow-form input, .workflow-form textarea").length'), 0);
    assert.deepEqual(await js('[...document.querySelectorAll(".workflow-destination button")].map(button => button.textContent.trim())'),
      ['Save as skill', 'Schedule', 'Create a specialist']);
  };
  const noOverflow = () => js('document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll("dialog[open], #composer")].every(el => el.scrollWidth <= el.clientWidth + 1)');
  const capture = async label => {
    assert.ok(await noOverflow(), label + ' fits at the normal width');
    let inspected = false;
    await shotAcross(label, async () => {
      await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
      assert.ok(await noOverflow(), label + ' fits the resized window');
      if (label === 'composer-plan') {
        const cutoff = await js('Math.round(document.getElementById("composer").getBoundingClientRect().bottom - innerHeight)');
        assert.ok(cutoff <= 1, 'Expanded plan pushed the composer off screen by ' + cutoff + 'px');
      }
      if (label === 'permission-scopes' || label === 'confirm-note') {
        const target = label === 'permission-scopes' ? 'always-back' : 'prompt-label';
        await until(`(() => {
          const viewport = document.getElementById('conversation').getBoundingClientRect();
          const focus = document.activeElement.getBoundingClientRect();
          const decision = document.getElementById('confirm')?.getBoundingClientRect();
          const queue = document.querySelector('.composer-destinations button').getBoundingClientRect();
          const rules = document.getElementById('mode-chip').getBoundingClientRect();
          return document.activeElement.id === ${quoted(target)} &&
            (!decision || decision.top >= viewport.top && decision.bottom <= viewport.bottom + 1) &&
            [queue, rules].every(r => r.width && r.height && r.bottom <= innerHeight) &&
            document.getElementById('composer').offsetHeight <= 60 &&
            focus.top >= viewport.top && focus.bottom <= viewport.bottom + 1;
        })()`);
      }
    }, async (theme, width) => {
      inspected = true;
      await audit([label, theme, width].join(' '));
    });
    if (!inspected) await audit(label);
  };

  await send(firstRequest);
  await has('#messages', 'Two orders appear');
  await until(idle);
  await click('.reply-tabs button', 'Sources and context · 1');
  await has('.reply-panel', 'weekly-orders.txt');
  await has('.reply-panel', 'read');
  await capture('sources');
  await click('.reply-tabs button', 'Sources and context · 1');
  await send(correction);
  await has('.reply-correction', 'Should I remember that?');
  const { readJobs } = await import('../../src/schedule.js');
  const { readSkillFile } = await import('../../src/learning/skill-store.js');
  const beforeReuse = readJobs();
  await openWorkflow();
  assert.doesNotMatch(await js('document.querySelector(".workflow-preview").textContent'), /cancelled orders/i);
  await click('.workflow-source button', 'Original request only');
  await has('.workflow-preview', firstRequest);
  assert.doesNotMatch(await js('document.querySelector(".workflow-preview").textContent'), /cancelled orders/i);
  await capture('workflow-original');
  await click('.workflow-editor button', 'Cancel');
  await until('!document.querySelector(".workflow-editor")');
  // With learning off a skill cannot be saved, but a message can be drafted.
  const { saveConfig } = await import('../../src/config.js');
  const { readLearningConfig } = await import('../../src/learning/state.js');
  const { mode } = readLearningConfig();
  saveConfig({ LEARNING: 'off' });
  await openWorkflow();
  const skill = '.workflow-destination button:first-child';
  assert.ok(await js(`document.querySelector('${skill}').disabled`));
  await has('.workflow-destination', 'unavailable while learning is off');
  await click('.workflow-source button', 'Original request only');
  await until(`document.querySelector('${skill}')?.disabled === false`);
  assert.equal(await js('document.querySelector(".workflow-destination").textContent.includes("learning is off")'), false);
  await click(skill, 'Draft skill');
  await click('.workflow-source button', 'Reviewed instructions');
  await until(`document.querySelector('${skill}').disabled && document.querySelector('${skill}').getAttribute('aria-pressed') === 'false'`);
  await click('.workflow-source button', 'Original request only');
  await click(skill, 'Draft skill');
  await click('.workflow-editor button', 'Review message');
  await until('!document.querySelector(".workflow-editor") && document.getElementById("input").value.includes(' + quoted(firstRequest) + ')');
  await fill('#input', '');
  saveConfig({ LEARNING: mode });
  assert.deepEqual(readJobs(), beforeReuse);
  await click('.reply-correction button', 'Remember for this bot');
  await until('document.activeElement?.matches(".reply-editor textarea")');
  const learned = 'Always exclude cancelled orders from weekly reports.';
  await fill('.reply-editor textarea', learned);
  await capture('correction');
  await click('.reply-editor button', 'Save preference');
  await until('!document.querySelector(".reply-editor")');
  await has('#messages', 'Saved for this bot');
  await openWorkflow();
  await has('.workflow-preview', learned);
  const missing = 'Confirm which warehouse and reporting week to use.';
  const editInputs = async () => {
    await click('.workflow-editor button', 'Edit details');
    await until('document.activeElement === document.querySelector(".workflow-form input")');
    await fill('.workflow-form [name=inputs]', missing);
    await click('.workflow-editor button', 'Preview instructions');
    await has('.workflow-preview', missing);
  };
  await click('.workflow-editor button', 'Edit details');
  assert.equal(await js('document.querySelectorAll(".workflow-form input, .workflow-form textarea").length'), 11);
  await until('document.activeElement.matches(".workflow-form [name=name]")');
  await tab();
  await until('document.activeElement.matches(".workflow-form [name=purpose]")');
  await fill('.workflow-form [name=inputs]', missing);
  await capture('workflow-editor');
  await click('.workflow-editor button', 'Preview instructions');
  await has('.workflow-preview', learned);
  await has('.workflow-preview', missing);
  const reviewed = await js('document.querySelector(".workflow-preview").textContent');
  assert.doesNotMatch(reviewed, /Order B|weekly-orders\.txt/);
  assert.match(reviewed, /Changes each run/);
  await until('document.activeElement.matches(".workflow-scroll")');
  await capture('workflow');
  await click('.workflow-source button', 'Original request only');
  await has('.workflow-preview', firstRequest);
  await click('.workflow-source button', 'Reviewed instructions');
  for (const destination of ['Schedule', 'Save as skill', 'Create a specialist']) {
    await click('.workflow-destination button', destination);
    assert.equal(await js('document.querySelector(".workflow-preview").textContent'), reviewed);
  }
  assert.deepEqual(readJobs(), beforeReuse);
  assert.equal(readSkillFile('weekly-order-report'), null);
  await click('.workflow-editor button', 'Review new bot');
  await until('document.querySelector(".bot-editor textarea")?.value.includes(' + quoted(learned) + ')');
  const specialist = await js('document.querySelector(".bot-editor textarea").value');
  assert.ok(specialist.includes(missing));
  await capture('workflow-specialist');
  await click('.creation-dialog button', 'Cancel');
  await has('#messages', 'Saved for this bot');
  await openWorkflow();
  await editInputs();
  await click('.workflow-destination button', 'Schedule');
  await click('.workflow-editor button', 'Choose schedule');
  await until('document.querySelector(".task-dialog textarea")?.value.includes(' + quoted(learned) + ')');
  assert.equal(await js('document.querySelector(".task-dialog textarea").value'), specialist);
  assert.equal(await js('document.querySelector(".task-dialog form").checkValidity()'), false);
  await capture('workflow-schedule');
  await click('.task-dialog button', 'Cancel');
  await click('#place-back');
  await has('#messages', 'Saved for this bot');
  assert.deepEqual(readJobs(), beforeReuse);
  assert.equal(readSkillFile('weekly-order-report'), null);
  await openWorkflow();
  await editInputs();
  await click('.workflow-editor button', 'Save skill');
  await has('.workflow-editor [role=status]', 'as a skill for this bot');
  assert.equal(readSkillFile('weekly-order-report').body, specialist);
  assert.deepEqual(readJobs(), beforeReuse);
  await click('.workflow-editor button', 'Done');
  await click('.reply-tabs button', 'Action history · 2');
  await has('.reply-panel:last-of-type', 'Undo change');
  await click('.reply-panel button', 'Undo change');
  await click('dialog[open] button', 'Undo change');
  await has('#messages', 'Undone');
  await has('.reply-panel', 'Automatic learning is paused in this conversation.');
  assert.equal(await js('document.querySelector(".reply-details:has(.reply-panel) .reply-tabs").textContent.includes("Saved for this bot")'), false,
    'saving a workflow on the same reply cannot keep an undone preference marked as saved');
  assert.equal(await js('document.querySelector(".reply-panel").textContent.includes("preference-")'), false);
  await capture('earlier-actions');

  const previous = await selectedChat();
  await click('#start-conversation');
  await waitFor(async () => (await selectedChat()) !== previous);
  await until('!document.querySelector("#messages .turn") && ' + idle);
  await send(planRequest);
  await waitFor(() => !!release);
  await until('document.querySelectorAll("#plan li").length === 4');
  await click('.plan-head');
  await until('!document.querySelector("#plan li")');
  await click('.plan-head');
  await click('.plan-done button');
  await has('.plan-step-dialog', 'Two rows inspected.');
  await click('.plan-step-dialog button', 'Close');
  await click('.composer-destinations button', 'Queue next task');
  await send(lastRequest);
  await has('.task-queue', 'Task queue · 1');
  await capture('composer-plan');
  await click('.task-queue button');
  await click('.queue-dialog button', 'Pause queue');
  await has('.queue-dialog', 'Resume queue');
  await click('.queue-dialog button', 'Edit');
  await fill('.queue-dialog textarea', revisedRequest);
  // A separate writer adds a task while this editor holds the old queue.
  const { id, conversationId } = await js('window.orion.chats.list().then(view => view.chats.find(chat => chat.active))');
  await js(`(async () => {
    const chats = window.orion.chats;
    const file = await chats.attachData(${quoted(id)}, 'report.txt', new TextEncoder().encode('old'));
    return chats.enqueue(${quoted(id)}, ${quoted(conversationId)}, crypto.randomUUID(), 'Other task', [file.id]);
  })()`);
  await has('.queue-dialog [role=status]', 'This task is unchanged');
  assert.equal(await js('document.querySelector(".queue-dialog textarea").value'), revisedRequest);
  // A second process can also write without a status event. The stale
  // save must fail, refresh and allow another attempt without retyping.
  const { changeQueue, queueStore } = await import('../../src/task-queue.js');
  await changeQueue(queueStore(conversationId).read(), () => {}, queue => { queue.items[1].text = 'New instructions'; });
  await click('.queue-dialog button', 'Save task');
  await has('.queue-dialog [role=alert]', 'queue changed');
  assert.equal(await js('document.querySelector(".queue-dialog textarea").value'), revisedRequest);
  await click('.queue-dialog button', 'Save task');
  await has('.queue-instructions', revisedRequest);
  await click('.queue-dialog li:last-child button', 'Edit');
  await fill('.queue-dialog textarea', 'Keep this draft');
  await js(`(async () => {
    const chats = window.orion.chats;
    const queue = await chats.taskQueue(${quoted(id)});
    const file = await chats.attachData(${quoted(id)}, 'report.txt', new TextEncoder().encode('new'));
    return chats.editQueue(${quoted(id)}, queue.revision, 'files', queue.items[1].id, '', [file.id]);
  })()`);
  await has('.queue-dialog [role=alert]', 'task or its files changed');
  assert.equal(await js('document.querySelector(".queue-dialog textarea").value'), 'Keep this draft');
  assert.ok(await js('document.querySelector(".queue-dialog button[type=submit]").disabled'));
  await js('document.querySelector(".queue-dialog form").requestSubmit()');
  assert.equal(await js(`window.orion.chats.taskQueue(${quoted(id)}).then(queue => queue.items[1].text)`), 'New instructions');
  await changeQueue(queueStore(conversationId).read(), () => {}, queue => { queue.items[1].text = 'Changed again'; });
  await js(`window.orion.chats.taskQueue(${quoted(id)})`);
  await has('.queue-dialog details', 'Changed again');
  assert.equal(await js('document.querySelector(".queue-dialog textarea").value'), 'Keep this draft');
  await js(`window.orion.chats.taskQueue(${quoted(id)}).then(queue =>
    window.orion.chats.editQueue(${quoted(id)}, queue.revision, 'remove', queue.items[1].id))`);
  await has('.queue-dialog [role=alert]', 'no longer pending');
  assert.equal(await js('document.querySelector(".queue-dialog textarea").value'), 'Keep this draft');
  await click('.queue-dialog button', 'Cancel');
  await until('document.querySelectorAll(".queue-dialog li").length === 1');
  await capture('queue');
  await click('.queue-dialog button', 'Close');
  await fill('#input', 'A draft addressed to the running task');
  await click('.plan-pending button');
  await has('.plan-step-dialog', 'Compare regional totals');
  await capture('plan-step');
  await click('.plan-step-dialog button', 'Pause before step');
  await until('!document.querySelector(".plan-step-dialog")');
  release();
  await has('.continuing-chip', 'Resume task');
  await has('.changed-task', 'Choose where to send');
  assert.ok(await js('document.getElementById("send").disabled'));
  await js('document.getElementById("composer").requestSubmit()');
  assert.equal(await js('document.getElementById("input").value'), 'A draft addressed to the running task');
  await click('.composer-destinations button', 'Send now');
  await until('!document.getElementById("send").disabled');
  await fill('#input', '');
  assert.equal(attempts, 0, 'a paused plan never starts a later task');
  await click('.continuing-chip button', 'Resume task');
  await until(idle + ' && !document.querySelector(".continuing-chip")');
  await click('.task-queue button');
  await click('.queue-dialog button', 'Resume queue');
  await until('!document.querySelector(".queue-dialog")');
  await has('#messages', 'Reviewed the revised report once.');
  await until(idle + ' && !document.querySelector(".task-queue")');
  assert.equal(attempts, 1);
  assert.equal(await js('document.getElementById("messages").textContent.includes(' + quoted(lastRequest) + ')'), false);
  await checkRefusal({ js, has, click, until, idle, send, press });
  await checkReview({ fixture, js, has, click, until, idle, fill, capture, send, tab, botOptions });
  report = null;
}

async function checkRefusal({ js, has, click, until, idle, send, press }) {
  const { listMemories } = await import('../../src/memory.js');
  const { readNotebook } = await import('../../src/bots.js');
  const notebook = readNotebook('b0b0b0b0');
  assert.ok(notebook.includes('Orders tab'));
  await send(preferenceRequest);
  await until('document.querySelector("#confirm")?.getAttribute("aria-disabled") === "false"');
  await has('#prompt', 'I prefer metric units.');
  assert.equal(await js('!!document.querySelector("#always")'), false);
  await until('document.activeElement?.id === "cancel"');
  await press('Escape', 27);
  await has('#messages', 'I left the units preference unsaved.');
  await has('.continuing-chip', 'Blocked');
  await click('.continuing-chip button', 'Start a new task instead');
  await until(idle + ' && !document.querySelector(".continuing-chip")');
  await send(followUpRequest);
  await has('#messages', 'The order report did not specify units.');
  await until(idle);
  assert.equal(readNotebook('b0b0b0b0'), notebook);
  assert.ok(!listMemories().some(item => item.name === 'order-units'));
}

async function checkReview({ fixture, js, has, click, until, idle, fill, capture, send, tab, botOptions }) {
  const { spawnJobProcess } = await import('../../src/scheduler.js');
  const { addJob, removeJob } = await import('../../src/schedule.js');
  const { childEnv } = await import('../../src/env-names.js');
  const folder = join(fixture, 'review workspace');
  mkdirSync(folder);
  const workspace = realpathSync.native(folder);
  const job = addJob({ name: 'Stock check', schedule: 'every 1h', workspace, prompt: approvalRequest, approvalMode: 'ask' });
  try {
    const run = await spawnJobProcess(job, { timeoutMs: 90000, env: childEnv('OWNER_NOTIFIES', '1') });
    assert.ok(['Blocked', 'Partial'].includes(run.outcome), JSON.stringify(run));
    assert.equal(existsSync(join(folder, 'Stock reminder.txt')), false);
    await click('#nav-review');
    await click('.review-row button', 'Review proposal');
    await has('.review-decision', 'Stock reminder.txt');
    await click('.review-decision button', 'Edit');
    await fill('.review-edit input', 'Inventory.txt');
    const note = 'Check the inventory on Friday.';
    await fill('.review-edit textarea', note);
    await until('document.querySelector(".review-decision h3").textContent.includes("Inventory.txt")');
    await capture('review-note');
    await click('.review-decision button', 'Approve and continue');
    await until('document.querySelector("#confirm")?.getAttribute("aria-disabled") === "false"');
    await has('#prompt', 'Inventory.txt');
    await has('#approval-decision', 'Changes require your approval in this mode.');
    await has('#approval-decision', 'This one-time review requires a fresh decision.');
    assert.equal(await js('!!document.querySelector("#always")'), false, 'the one-step review must never grant longer access');
    await js('document.getElementById("prompt-label").focus()');
    await until('document.activeElement?.id === "prompt-label"');
    assert.equal(existsSync(join(folder, 'Inventory.txt')), false);
    await capture('confirm-note');
    await click('.composer-destinations button', 'Queue next task');
    await until('document.activeElement?.id === "input" && !document.getElementById("update-task").hidden');
    const draft = 'Keep waiting for the file decision.';
    await fill('#input', draft);
    await click('.composer-destinations button', 'Queue next task');
    await until('document.getElementById("input").disabled && !document.querySelector("#composer[data-waiting]")');
    assert.equal(await js('document.getElementById("input").value'), draft);
    await click('.composer-destinations button', 'Queue next task');
    await until('document.activeElement?.id === "input"');
    assert.equal(await js('document.getElementById("input").value'), draft);
    await js('document.getElementById("composer").requestSubmit()');
    await has('.task-queue', 'Task queue · 1');
    assert.equal(existsSync(join(folder, 'Inventory.txt')), false, 'a queued task cannot authorize a waiting action');
    await click('.task-queue button');
    await click('.queue-dialog button', 'Remove');
    await has('.queue-dialog', 'No more queued tasks');
    await click('.queue-dialog button', 'Close');
    await has('#prompt', 'Inventory.txt');
    await click('#confirm');
    await has('#messages', 'Created the text note and checked its contents.');
    await until(idle);
    assert.equal(readFileSync(join(folder, 'Inventory.txt'), 'utf8'), note);
    assert.equal(existsSync(join(folder, 'Stock reminder.txt')), false);
    // The ordinary interactive default can already create folders. Install
    // the user's Ask rule only in this throwaway profile for scope review.
    const { addApprovalRuleAsync } = await import('../../src/approvals.js');
    await addApprovalRuleAsync({ tool: 'make_directory', decision: 'ask' });
    await send(folderRequest);
    await until('document.querySelector("#always")?.getAttribute("aria-disabled") === "false"');
    await has('#approval-decision', 'A shared Ask rule requires your approval.');
    await has('#approval-decision', 'Allow once covers just this action.');
    await click('#always');
    await until('document.querySelector("#allow-bot")?.getAttribute("aria-disabled") === "false"');
    await has('#prompt', 'Allow for this task');
    await has('#prompt', 'Always allow for all bots');
    await until('document.activeElement?.id === "always-back"');
    await capture('permission-scopes');
    await tab();
    await until('document.activeElement?.id === "allow-task"');
    await tab();
    await until('document.activeElement?.id === "allow-bot"');
    assert.ok(await js('document.activeElement.getAttribute("aria-describedby").split(" ").includes("always-scope")'));
    await click('#allow-bot');
    await has('#messages', 'Finished reviewing the folder request.');
    await until(idle);
    assert.equal(existsSync(join(folder, 'Receipts')), true);
    await click('#settings');
    await click('#settings-tab-permissions');
    await has('.scoped-permissions', 'Revoke');
    await js('document.querySelector(".scoped-permissions").scrollIntoView({block:"center"})');
    await capture('permission-settings');
    await click('.scoped-list button', 'Revoke');
    await click('.scoped-list button', 'Confirm revoke');
    await has('.scoped-permissions', 'Permission revoked.');
    assert.equal(await js('!!document.querySelector(".scoped-list button")'), false);
    await click('#place-back');
    await botOptions('main', 'Scheduled tasks');
    const row = '.row[data-task-id="' + job.id + '"]';
    await click(row + ' .row-head');
    await click(row + ' .task-history summary');
    await has(row + ' .task-history-body', 'The run needs review.');
    await js('document.querySelector(' + JSON.stringify(row + ' .task-history') + ').scrollIntoView({block:"center"})');
    assert.doesNotMatch(await js('document.querySelector(' + JSON.stringify(row + ' .row-facts') + ').innerText'), /Not run yet|Times run\s+0/);
    await capture('recurring-history');
    await click(row + ' .task-history-reset button', 'Reset history');
    await click(row + ' .task-history-reset button', 'Confirm reset');
    await has(row + ' .task-history', 'No checks saved');
  } finally { removeJob(job.id); }
}
