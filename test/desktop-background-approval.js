// Isolated desktop fixture. The review lane disables the timer to keep its
// other recorded runs stable. --background-approval also drives the timer.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createBot } from '../src/bots.js';
import { addApprovalRuleAsync } from '../src/approvals.js';
import { addJob, findJob, setJobEnabled } from '../src/schedule.js';
import { spawnJobProcess } from '../src/scheduler.js';
import { childEnv } from '../src/env-names.js';
import { lastRun } from '../src/run-records.js';
import { SCHEDULE_RUNS_DIR } from '../src/constants.js';

export async function checkSkippedStep({ window, fixture, js, until, waitFor, click, fill, send, shot, idle, botOptions, refreshSchedule, manual }) {
  const folder = join(fixture, 'warehouse');
  mkdirSync(folder);
  const workspace = realpathSync.native(folder);
  const bot = createBot({ name: 'Warehouse', mission: 'Check dispatch records.', workspace });
  const job = addJob({ botId: bot.id, name: 'Dispatch checklist', workspace, approvalMode: 'auto', schedule: '0 7 * * *',
    prompt: 'File the warehouse count and prepare the dispatch folder.' });
  setJobEnabled(job.id, false);
  await addApprovalRuleAsync({ tool: 'make_directory', decision: 'ask' });
  const row = `.row[data-task-id="${job.id}"]`;
  const once = row + ' [aria-label="Run once in background · Dispatch checklist"]';
  const get = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const text = selector => get(selector) + '?.textContent';
  const value = get('#input') + '?.value';
  const explanation = 'Warehouse skipped “Create a folder”. A shared Ask rule requires your approval. Background runs can’t wait for an answer.';
  const includes = (code, part) => until(code + '?.includes(' + JSON.stringify(part) + ')');
  window.setContentSize(1220, 840);
  if (!manual) {
    const run = await spawnJobProcess(job, { timeoutMs: 90000, env: childEnv('OWNER_NOTIFIES', '1') });
    assert.equal(run.outcome, 'Blocked');
  }
  refreshSchedule();
  await botOptions(bot.id, 'Scheduled tasks');
  await includes(text(once), 'Run once in background');
  if (manual) {
    assert.match(await js(get(once) + '.getAttribute("aria-description")'), /approval.*skipped and reported.*stays paused/);
    await click(once);
    await waitFor(() => findJob(job.id)?.runs === 1 && findJob(job.id)?.enabled === false, 2400);
  }
  const run = lastRun(job.id);
  assert.equal(run.outcome, 'Blocked');
  assert.deepEqual(run.review.lastSkipped, { kind: 'make_directory', reason: 'rule' });
  const note = join(folder, 'Count.txt');
  assert.equal(readFileSync(note, 'utf8'), 'Four cartons');
  const saved = statSync(note).mtimeMs;
  const unchanged = (created = false) => {
    assert.equal(statSync(note).mtimeMs, saved);
    assert.equal(existsSync(join(folder, 'Dispatch')), created);
    assert.equal(existsSync(join(SCHEDULE_RUNS_DIR, job.id, '.review-actions')), false);
    assert.equal(findJob(job.id).enabled, false);
    assert.equal(findJob(job.id).next_run_at, null);
    assert.equal(findJob(job.id).runs, manual ? 1 : 0);
  };
  unchanged();
  await click(row + ' .row-head');
  await click(row + ' .bot-run-head');
  await includes(text(row + ' .skipped-step'), explanation);
  assert.doesNotMatch(await js(text(row)), /Approve and continue/);
  await shot('skipped-report');
  await click(row + ' [aria-label="Edit Dispatch checklist"]');
  await includes(text('.task-dialog .skipped-step'), explanation);
  await includes(text('.task-dialog [data-fact=approvals]'), 'Running once leaves the schedule paused.');
  const draft = '.task-dialog .skipped-step button';
  await fill('.task-dialog textarea', 'Unsaved change');
  await until(get(draft) + '?.disabled');
  await fill('.task-dialog textarea', job.prompt);
  await until(get(draft) + '?.matches(":enabled")');
  await shot('skipped-editor');
  window.setContentSize(480, 740);
  await until('innerWidth <= 480');
  assert.ok(await js(`[...document.querySelectorAll('.task-dialog, .task-dialog .skipped-step')].every(node => node.scrollWidth <= node.clientWidth + 1)`));
  await shot('skipped-editor-narrow');
  window.setContentSize(1220, 840);
  await until('innerWidth >= 1200');
  await click(draft);
  await includes(value, explanation);
  assert.equal(await js(text('#chat-title')), bot.name);
  const contents = await js(value);
  for (const part of [bot.id, job.id, run.started, run.session, 'Leave completed work alone. Do not repeat or change anything yet.']) {
    assert.ok(contents.includes(part), part);
  }
  assert.equal(await js('!!document.querySelector("#prompt, .task-dialog, .task-queue")'), false);
  assert.doesNotMatch(await js(text('#messages')), /Dispatch checklist|Create a folder/);
  await shot('skipped-draft');
  unchanged();
  // A second visit must leave the user's edits alone.
  await fill('#input', 'Keep this draft.');
  await click('#bot-panel-toggle');
  await click(`[data-thread="${job.id}"]`);
  await includes(text('.task-thread .skipped-step'), explanation);
  await click('.task-thread .skipped-step button');
  await includes(text('body'), 'Your existing draft is still here.');
  assert.equal(await js(value), 'Keep this draft.');
  unchanged();
  await click('.bot-panel [aria-label="Close task results"]');
  await until('!document.querySelector(".bot-panel")');
  await fill('#input', '');
  await click('#bot-panel-toggle');
  await click(`[data-thread="${job.id}"]`);
  await click('.task-thread .skipped-step button');
  await includes(value, explanation);
  await until('!document.querySelector(".bot-panel") && document.activeElement?.id === "input"');
  assert.equal(await js(value), contents, 'the thread and editor point to the same source');
  unchanged();
  // A mixed run has receipts but no approvable action in Needs review.
  await fill('#input', '');
  await click('#nav-review');
  const review = '[...document.querySelectorAll(".review-row")].find(row => row.querySelector("h2").textContent === "Dispatch checklist")';
  await until(`!!${review}?.querySelector("[aria-expanded]")`);
  await js(`${review}.querySelector("[aria-expanded]").click()`);
  await includes(`${review}.querySelector(".review-details")?.textContent`, explanation);
  // A task's record keeps Windows paths in lower case, so this name does too.
  assert.match(await js(`${review}.querySelector(".receipt-list").textContent`), process.platform === 'win32' ? /count\.txt/ : /Count\.txt/);
  assert.doesNotMatch(await js(`${review}.textContent`), /Review proposal|Approve and continue/);
  await js(`${review}.querySelector(".page-actions button").click()`);
  await includes(value, explanation);
  assert.equal(await js(value), contents, 'Needs review also uses the same saved run');
  unchanged();
  // Only this explicit new request should reach an interactive approval.
  await send('Prepare the dispatch folder for review.');
  await includes(text('#approval-decision'), 'Warehouse needs your decision. A shared Ask rule requires your approval.');
  await includes(text('#approval-decision'), 'Allow once covers just this action.');
  await includes(text('#approval-effect'), 'warehouse');
  await until(get('#confirm') + '?.getAttribute("aria-disabled") === "false"');
  await shot('rule-prompt');
  if (manual) {
    await click('#approval-decision .settings-link');
    await includes(text('#settings-permissions'), 'Rules for all bots');
    await click('#place-back');
    await until(get('#confirm') + '?.getAttribute("aria-disabled") === "false"');
  }
  unchanged();
  await click(manual ? '#confirm' : '#cancel');
  await until(idle);
  unchanged(manual);
  // Let the final chat update refresh the roster before the smoke app exits.
  await js('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
}
