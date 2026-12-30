// Run by desktop-smoke --events with a fresh home. Nobody messages
// either bot. The model, native picker and OS toast are fixtures.
import assert from 'node:assert/strict';
import { dialog, Notification, nativeTheme, shell } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJobs, findJob, addJob } from '../src/schedule.js';
import { listRuns, writeRunRecord } from '../src/run-records.js';
import { withLinearFixture } from './helpers/linear-watch.js';

export async function checkAutomaticWork({ window, js, fill, click, until, shot, mission }) {
  const planner = '#bots-list [data-bot-id="b2b2b2b2"]';
  await fill('#input', 'Keep this draft.');
  await until(`!!document.querySelector('${planner}.bot-unread')`, 1200);
  assert.equal(await js('document.getElementById("input").value'), 'Keep this draft.');
  assert.equal(await js('!!document.getElementById("artifact-panel")'), false);
  await click(planner + ' .chat-open');
  await until("document.querySelector('#chat-title')?.textContent === 'Launch planner'");
  assert.equal(await js("!!document.querySelector('#messages .message-user')"), false);
  const bot = findJob('b2b2b2b2');
  assert.equal(bot.next_run_at, null);
  if (mission) {
    assert.equal(bot.runs, 1);
    assert.equal(readFileSync(join(bot.workspace, 'Work', 'Outline.md'), 'utf8'), 'Launch timeline and open decisions');
    await until("document.querySelector('#messages').textContent.includes('Outline.md')");
    await until("document.querySelector('#messages').textContent.includes('Open bot folder')");
    await shot('automatic-mission');
    const open = shell.openPath;
    let folder;
    try {
      shell.openPath = async path => { folder = path; return ''; };
      await js("[...document.querySelectorAll('#messages button')].find(button => button.textContent.includes('Open bot folder')).click()");
      for (let i = 0; i < 100 && !folder; i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(folder, bot.workspace);
    } finally { shell.openPath = open; }
    await click('#bot-panel-toggle');
    await until("!!document.querySelector('#bot-automatic-actions')");
    assert.match(await js("document.querySelector('#bot-automatic-actions').closest('label').textContent"),
      /Automatic actions.*decide whether to work on new documents.*File triggers take priority.*New event trigger/);
    await click('.bot-panel [aria-label="Close bot details"]');
  } else {
    assert.equal(bot.runs, 0);
    await until("!!document.querySelector('#messages .task-source[data-artifact-id=a1]')");
    assert.match(await js("document.querySelector('#messages').textContent"), /Automatic action.*Board meeting checklist/);
    await click('#messages .task-source[data-artifact-id=a1]');
    await until("document.querySelector('#artifact-title')?.textContent === 'Board meeting checklist'");
    let page;
    for (let i = 0; i < 200; i++) {
      page = window.contentView.children.map(child => child.webContents)
        .find(item => item && !item.isDestroyed() && !item.isLoading() && item.getURL().startsWith('orion-artifact://'));
      if (page) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(page, 'the private checklist opened in the offline view');
    assert.equal(await page.executeJavaScript("document.querySelectorAll('input[type=checkbox]').length"), 2);
    assert.equal(await page.executeJavaScript("document.querySelector('label').click(); document.querySelector('input').checked"), true);
    assert.equal(await page.executeJavaScript("typeof window.orion"), 'undefined');
    await shot('automatic-checklist');
    await shot('automatic-checklist-page', page);
  }
}

export async function checkEventTriggers({ window, fixture, js, fill, click, until, shot, shotAcross, withGmailMailbox, refreshSchedule }) {
  const owner = 'b0b0b0b0';
  const dir = join(fixture, 'Incoming invoices');
  mkdirSync(dir);
  writeFileSync(join(dir, 'earlier.pdf'), '');
  const realPicker = dialog.showOpenDialog;
  const notifications = [];
  const show = Notification.prototype.show;
  const supported = Notification.isSupported;
  const name = 'New supplier invoices';
  const draft = 'Remember this unsent draft.';
  const modal = '.task-dialog[aria-label="New event trigger"][open]';
  const filterDialog = '.task-dialog[aria-label="New messages matching a filter"][open]';
  const present = selector => `!!document.querySelector(${JSON.stringify(selector)})`;
  const text = selector => `document.querySelector(${JSON.stringify(selector)})?.textContent`;
  const button = (selector, label) => js(`[...document.querySelectorAll('${selector}')].find(item => item.textContent.includes('${label}')).click()`);
  const source = '.event-fields .when-fields select';
  const submit = '.task-dialog [type="submit"]';
  const row = id => `.row[data-task-id="${id}"]`;
  const settings = '.task-shortcuts button';
  const cancel = '.task-dialog .editor-actions [type=button]';
  const fits = async () => assert.ok(await js(`[...document.querySelectorAll('.task-dialog[open],.event-fields,.event-ping,.chat')].every(el => el.scrollWidth <= el.clientWidth + 1)`));
  dialog.showOpenDialog = async (parent, options) => {
    assert.equal(parent, window);
    assert.deepEqual(options.properties, ['openDirectory']);
    return { canceled: false, filePaths: [dir] };
  };
  Notification.isSupported = () => true;
  Notification.prototype.show = function () {
    notifications.push(this);
    this.emit('show');
  };
  try {
    window.setContentSize(1280, 800);
    nativeTheme.themeSource = 'light';
    // Let the real idle check find a new responsibility. No schedule,
    // trigger, manual refresh or user message, even in another chat.
    const planner = '#bots-list [data-bot-id="b2b2b2b2"]';
    await fill('#input', 'A draft in another chat.');
    await until(present(planner + '.bot-unread'), 1200);
    assert.equal(await js('document.getElementById("input").value'), 'A draft in another chat.');
    assert.doesNotMatch(await js(text('#messages')), /board slides/);
    await click(planner + ' .chat-open');
    await until(present('#messages .follow-up-text'));
    assert.match(await js(text('#messages')), /Launch planner.*Follow-up.*board slides/);
    assert.ok(await js("document.querySelector('#messages .message-author').offsetWidth > 50"));
    assert.equal(await js(present('#messages .message-user')), false);
    assert.equal(findJob('b2b2b2b2').runs, 0);
    await shot('automatic-follow-up');
    await click('#bot-panel-toggle');
    await until(present('#bot-follow-ups:checked'));
    await until(present('#bot-automatic-actions:checked'));
    await shotAcross('follow-up-control', null, fits);
    await click('#bot-automatic-actions');
    await until("window.orion.preferences().then(view => view.mutedActions.includes('b2b2b2b2') && !view.mutedFollowUps.includes('b2b2b2b2'))");
    await click('#bot-automatic-actions');
    await until("window.orion.preferences().then(view => !view.mutedActions.includes('b2b2b2b2'))");
    await click('#bot-follow-ups');
    await until("window.orion.preferences().then(view => view.mutedFollowUps.includes('b2b2b2b2'))");
    await until(present('#bot-automatic-actions:disabled:not(:checked)'));
    await click('.bot-panel [aria-label="Close bot details"]');
    notifications.length = 0;
    await click(`#bots-list [data-bot-id="${owner}"] .chat-open`);
    await until(`${text('#chat-title')} === 'Supplier portal bot' && !!document.getElementById('input')`);
    await fill('#input', draft);
    await click('#bot-panel-toggle');
    await until(`${text('.bot-panel')}?.includes('New event trigger')`);
    await button('.bot-panel .bot-destination', 'Watch mail');
    await until(present('.mail-watch-chooser[open]'));
    await click(cancel);
    await until('!' + present('.mail-watch-chooser[open]'));
    await button(settings, 'New event trigger');
    await until(present(modal));
    assert.deepEqual(await js(`[...document.querySelector('${source}').options].map(option => option.value)`), ['file', 'linear', 'task']);
    await until(present('.task-dialog [type=submit]:enabled'));
    await click('.event-folder button');
    await until(`${text('.event-folder')}?.includes('Incoming invoices')`);
    await fill('.event-fields input[placeholder="e.g. .pdf"]', '.pdf');
    await fill('.event-fields input[maxlength="80"]', name);
    const description = () => js(`document.getElementById(document.querySelector('.event-response [aria-pressed=true]').getAttribute('aria-describedby'))?.textContent`);
    assert.equal(await js(text('.event-response [aria-pressed=true]')), 'Ping me · Name only');
    assert.match(await description(), /Name-only alert.*first check.*empty file.*automatic checks skip matching files/);
    await shotAcross('trigger-file', null, fits);
    await click('.event-response button:last-child');
    await until(present('.event-fields textarea'));
    assert.equal(await js(text('.event-response [aria-pressed=true]')), 'Run a task');
    assert.match(await description(), /nonempty file.*two checks.*working folder.*automatic checks skip matching files/);
    assert.equal(await js("document.querySelector('.task-dialog [type=submit]').disabled"), true);
    await fill('.event-fields textarea', 'Extract the invoice totals into my existing spreadsheet.');
    assert.equal(await js("document.querySelector('.event-fields [type=checkbox]').checked"), false);
    await click('.event-fields .setting-toggle');
    await until("document.querySelector('.event-fields [type=checkbox]').checked");
    await shotAcross('trigger-action', null, fits);
    await click('.event-response button:first-child');
    await click(submit);
    await until('!' + present(modal));
    const saved = readJobs().find(job => job.kind === 'event');
    assert.equal(saved.ownerBotId, owner);
    assert.equal(saved.event.action, 'notify');
    assert.equal(saved.approval_mode, undefined);
    assert.equal(saved.name, name);
    const entry = row(saved.id);
    await until(present(entry));
    assert.doesNotMatch(await js(text(entry)), /Run once in background|Every 5 minutes/);
    await click(entry + ' .row-head');
    await until(`${text(entry)}?.includes('Last checked')`);
    assert.match(await js(text(entry)), /Name-only alert.*empty file.*even while this rule is paused/);
    const toggle = entry + ' [title="Pause trigger"] input';
    assert.equal(await js(`document.querySelector('${toggle}').getAttribute('aria-label')`), 'Trigger for ' + name);
    assert.match(await js(`document.querySelector('${toggle}').getAttribute('aria-description')`), /Resume from now skips waiting files/);
    await click(entry + ' [title="Pause trigger"]');
    await until(present(entry + ' [title="Resume trigger"]'));
    assert.match(await js(text(entry)), /Review missed items/);
    writeFileSync(join(dir, 'paused.pdf'), '');
    const ask = dialog.showMessageBox;
    const prompts = [];
    try {
      dialog.showMessageBox = async (parent, options) => {
        assert.equal(parent, window);
        prompts.push(options);
        return { response: prompts.length === 1 ? options.buttons.indexOf('Review missed items') : options.defaultId };
      };
      await click(entry + ' [title="Resume trigger"]');
      await until(present(entry + ' [title="Pause trigger"]'));
      assert.deepEqual(prompts[0].buttons, ['Resume from now', 'Review missed items', 'Cancel']);
      assert.match(prompts[1].detail, /one alert without running a model[\s\S]*paused\.pdf/);
      assert.doesNotMatch(prompts[1].detail, /earlier\.pdf/);
    } finally { dialog.showMessageBox = ask; }
    await shot('trigger-settings');
    await click('#place-back');
    await until('!document.querySelector(".bots-page") && !!document.querySelector("#input")');
    assert.equal(await js(present('.event-ping button')), false);
    writeFileSync(join(dir, 'delivery-246.pdf'), '');
    // The real scheduler checks on its next tick even though the regular
    // rescan is still five minutes away. No forced refresh or manual run.
    await until(present('.event-ping button'), 2400);
    assert.match(await js(text('.event-ping')), /New supplier invoices.*A new file arrived/);
    assert.equal(await js("document.getElementById('input').value"), draft);
    assert.doesNotMatch(await js(text('#messages')), /delivery-246|earlier.pdf/);
    assert.equal(listRuns(saved.id).length, 1);
    assert.equal(findJob(saved.id).runs, 1);
    // On an unregistered Windows checkout the fallback doesn't have
    // clickable toasts. Other platforms always take the native path here.
    if (notifications.length || process.platform !== 'win32') {
      assert.equal(notifications.length, 1);
      assert.match(notifications[0].title, /Supplier portal bot.*New supplier invoices/);
      assert.equal(notifications[0].body, 'A new file arrived.');
    }
    await shotAcross('trigger-ping', null, fits);
    await click('.event-ping button');
    await until(`${text('.result-copy')}?.includes('delivery-246.pdf')`);
    assert.doesNotMatch(await js(text('.result-copy')), /earlier.pdf|paused.pdf/);
    await until('!' + present('.event-ping button'));
    await shot('trigger-report');
    await click('.bot-panel [aria-label="Close task results"]');
    await until('!document.querySelector(".bot-panel")');
    assert.equal(await js("document.getElementById('input').value"), draft);
    if (notifications[0]?.listenerCount('click')) {
      const later = new Date().toISOString();
      writeRunRecord(saved, { started: later, finished: later, outcome: 'Finished', reply: 'Another delivery.' });
      refreshSchedule();
      await until(`${text('.event-ping')}?.includes('Another delivery.')`, 600);
      notifications[0].emit('click');
      await until(`${text('.result-copy')}?.includes('delivery-246.pdf')`);
      assert.doesNotMatch(await js(text('.result-copy')), /Another delivery/);
      await click('.bot-panel [aria-label="Close task results"]');
      await until('!document.querySelector(".bot-panel")');
      assert.match(await js(text('.event-ping')), /Another delivery/);
      assert.equal(await js("document.getElementById('input').value"), draft);
    } else assert.equal(process.platform, 'win32');
    addJob({ name: 'Friday reconciliation', schedule: '0 11 * * 5', prompt: 'Review missing receipts.', botId: owner });
    await click('#bot-panel-toggle');
    await until(`${text('.bot-panel')}?.includes('New event trigger')`);
    await button('.bot-panel .bot-destination', 'New event trigger');
    await until(present(modal));
    await fill(source, 'task');
    await until(`${text(modal)}?.includes('Friday reconciliation')`);
    assert.doesNotMatch(await js(text(modal)), /New supplier invoices/);
    const other = readJobs().find(job => job.name === 'Friday reconciliation');
    await fill('.event-fields select:has(option[value="' + other.id + '"])', other.id);
    await until(present(submit + ':enabled'));
    await shot('trigger-task');
    await click(cancel);
    await until('!' + present(modal));
    await button(settings, 'New event trigger');
    await until(present(modal));
    await withLinearFixture(async box => {
      await fill(source, 'linear');
      const issue = '.linear-issue input', statuses = '.event-fields select:has(option[value="Done"])';
      await until(`${text(modal)}?.includes('Linear account · Delivery team')`);
      assert.ok(await js(present(submit + ':disabled')));
      await fill(issue, 'ENG-42');
      await fill('.event-fields select:has(option[value="15"])', '15');
      await click('.linear-issue button');
      await until(present(statuses));
      assert.ok(await js(present(submit + ':disabled')));
      assert.deepEqual(await js(`[...document.querySelectorAll('.event-fields select, .linear-issue input')]
        .map(control => control.labels[0]?.firstElementChild.textContent)`), ['When', 'Check every', 'Linear issue', 'Target status']);
      await fill(statuses, 'Done');
      await until(present(submit + ':enabled'));
      await fill(issue, 'ENG-43');
      await until('!' + present(statuses));
      assert.ok(await js(present(submit + ':disabled')));
      await fill(issue, 'ENG-42');
      await click('.linear-issue button');
      await until(present(statuses));
      await fill(statuses, 'Done');
      await until(present(submit + ':enabled'));
      await shotAcross('trigger-linear', null, fits);
      await click(submit);
      await until('!' + present(modal));
      const saved = readJobs().find(job => job.event?.source === 'linear');
      assert.equal(saved.ownerBotId, owner);
      assert.equal(saved.event.action, 'notify');
      assert.equal(saved.event.minutes, 15);
      assert.deepEqual(box.calls, ['ENG-42', 'ENG-42', 'stable-linear-issue']);
      const details = row(saved.id);
      await until(present(details));
      await click(details + ' .row-head');
      await until(`${text(details)}?.includes('Target status')`);
      assert.match(await js(text(details)), /Delivery team.*ENG-42.*Done.*15 minutes/);
    });
    await button(settings, 'Watch mail');
    await until(present('.mail-watch-chooser[open]'));
    await button('.mail-watch-chooser .bot-destination', 'New messages matching a filter');
    await until(present(filterDialog));
    assert.deepEqual(await js(`[...document.querySelector('${source}').options].map(option => option.value)`), ['outlook', 'gmail']);
    await until(present('.event-source-error'));
    assert.ok(await js(present(submit + ':disabled')));
    await withGmailMailbox(async requests => {
      await fill(source, 'gmail');
      await until(`${text('.event-fields')}?.includes('team@example.org')`);
      await fill('.event-fields input[type=email]', 'private@example.org');
      await fill('.event-fields input[placeholder="e.g. Invoice"]', 'Private');
      await click('.event-response button:last-child');
      await until(present('.event-fields textarea'));
      await fill('.event-fields textarea', 'Review these matches.');
      await click('.event-fields .setting-toggle');
      await until("document.querySelector('.event-fields [type=checkbox]').checked");
      assert.match(await js(text('.mail-watch-preview')), /Only new matches start a model task.*message IDs/);
      await shot('trigger-mail-action');
      await fill(source, 'outlook');
      await until(present('.event-source-error'));
      assert.equal(await js(present('.event-fields textarea')), false);
      await fill(source, 'gmail');
      await until(present('.event-fields input[type=email]'));
      assert.equal(await js("document.querySelector('.event-fields input[type=email]').value"), '');
      assert.equal(await js("document.querySelector('.event-fields input[placeholder=\"e.g. Invoice\"]').value"), '');
      await click('.event-response button:last-child');
      await until(present('.event-fields textarea'));
      assert.equal(await js("document.querySelector('.event-fields textarea').value"), '');
      assert.equal(await js("document.querySelector('.event-fields [type=checkbox]').checked"), false);
      await click('.event-response button:first-child');
      await fill('.event-fields .when-fields select:has(option[value="15"])', '15');
      await until(`${text('.mail-watch-preview')}?.includes('Every 15 minutes')`);
      assert.match(await js(text('.mail-watch-preview')), /team@example.org.*after each match.*No model runs.*paused are skipped.*50 messages.*20 new matches/s);
      await fill('.event-fields input[type=email]', 'vendor@example.org');
      await fill('.event-fields input[placeholder="e.g. Invoice"]', 'Quote');
      await shotAcross('trigger-gmail', null, fits);
      await js("const filterDialog = document.querySelector('.task-dialog'); filterDialog.scrollTop = filterDialog.scrollHeight");
      await until("document.querySelector('.mail-watch-preview').getBoundingClientRect().bottom <= document.querySelector('.task-dialog .editor-actions').getBoundingClientRect().top");
      await shot('trigger-gmail-preview');
      assert.deepEqual(requests, [], 'no headers before confirmation');
      await click(submit);
      await until('!' + present(filterDialog));
      const mail = readJobs().find(job => job.event?.source === 'gmail');
      assert.equal(mail.name, 'New Gmail message');
      assert.equal(mail.event.action, 'notify');
      assert.equal(mail.schedule, 'every 15m');
      assert.equal(mail.approval_mode, undefined);
      assert.equal(mail.event.sender, 'vendor@example.org');
      assert.equal(mail.event.filter, 'Quote');
    }, ['messages', 'messages/other', 'messages/quote']);
    await click(entry + ' .row-head');
    if (!await js(present(entry + ' .danger-button'))) await click(entry + ' .row-head');
    await click(entry + ' .danger-button');
    await click(entry + ' .danger-button.armed');
    await until('!' + present(entry));
    assert.equal(findJob(saved.id), null);
  } finally {
    dialog.showOpenDialog = realPicker;
    Notification.isSupported = supported;
    Notification.prototype.show = show;
  }
}
