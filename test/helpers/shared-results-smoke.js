// Shared results in Bot settings (#1605), in the real window: a Lab that is
// off has no tab. Then the user creates a result, sees what was published,
// changes who reads it and deletes it. bot: the publisher under test.
import assert from 'node:assert/strict';

export async function checkSharedResults({ js, until, click, open, back, shot, bot }) {
  const { setLab } = await import('../../src/labs/store.js');
  const { createSharedResult, publishSharedResult, readSharedResult, sharedResultsList } = await import('../../src/shared-results.js');
  const text = selector => js(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
  const tab = "[...document.querySelectorAll('.bot-sections button')].find(button => button.textContent === 'Shared results')";
  const button = (within, label) => `[...document.querySelectorAll('${within} button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;

  await open('Bot settings');
  await until("!!document.querySelector('.bot-sections')");
  assert.equal(await js(`!!${tab}`), false, 'no tab while the Lab is off');
  assert.match(await js(`window.orion.sharedResults.view(null).then(() => 'answered', error => error.message)`), /Settings, Labs/);
  await back();

  await setLab('shared-results', true);
  await open('Bot settings');
  await until(`!!${tab}`);
  await js(`${tab}.click()`);
  await until("document.querySelector('.shared-results')?.textContent.includes('Nothing shared yet.')");
  await click('.shared-results .primary-button');
  const dialog = 'dialog.shared-result-dialog';
  await until(`!!document.querySelector('${dialog} input')`);
  await js(`(() => { const input = document.querySelector('${dialog} input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Smoke figures');
    input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await js(`document.querySelector('${dialog} .shared-result-readers input').click()`);
  await shot('shared-result-new');
  await click(`${dialog} [type=submit]`);
  await until(`!document.querySelector('${dialog}') && document.querySelector('.shared-results').textContent.includes('Nothing published yet.')`);
  const [{ entry, readers }] = sharedResultsList();
  assert.deepEqual([entry.name, entry.publisher.owner, readers], ['Smoke figures', bot.id, ['main']]);

  await publishSharedResult(bot.id, entry.id, { summary: '<img src=x onerror=alert(1)> Up 4%', data: { total: 1200 }, sources: ['https://example.invalid/'] });
  await js(`${button('.shared-results', 'Refresh')}.click()`);
  await until("document.querySelector('.shared-results').textContent.includes('Version 1')");
  await shot('shared-results');
  await js(`${button('.shared-results', 'View')}.click()`);
  await until(`document.querySelector('${dialog}')?.textContent.includes('Up 4%')`);
  assert.equal(await js(`document.querySelectorAll('${dialog} img').length`), 0, 'content is text');
  assert.match(await text(`${dialog} pre`), /"total": 1200/);
  await shot('shared-result-view');
  await js(`${button(dialog, 'Close')}.click()`);
  await until(`!document.querySelector('${dialog}')`);

  assert.equal(readSharedResult(null, entry.id).version, 1);
  await click('.shared-results details summary');
  await js("document.querySelector('.shared-results details input').click()");
  await until("document.querySelector('.shared-results [role=status]').textContent.includes('can no longer read it')");
  assert.throws(() => readSharedResult(null, entry.id), /available to this bot/);

  // Deleting the bot or its task names what goes with it, the change just made included.
  const { addJob, findJob } = await import('../../src/schedule.js');
  const job = addJob({ botId: bot.id, name: 'Smoke publisher', schedule: '0 8 * * *', prompt: 'Publish the figures.' });
  await createSharedResult({ name: 'Task figures', publisher: bot.id, task: job.id, readers: [bot.id] });
  await js("document.querySelector('.shared-results details input').click()");
  await until("document.querySelector('.shared-results [role=status]').textContent.includes('may read it now')");
  const row = "[...document.querySelectorAll('#shared-results-readable .setting-row')].find(item => item.textContent.includes('Task figures') && [...item.querySelectorAll('button')].some(button => button.textContent === 'Stop'))";
  await publishSharedResult(bot.id, sharedResultsList().find(item => item.entry.name === 'Task figures').entry.id, { summary: 'Up' }, { run: { task: job.id, started: new Date().toISOString() } });
  await js(`${button('.shared-results', 'Refresh')}.click()`);
  await until(`${row}?.querySelectorAll('button').length === 2`);
  const gap = await js(`(() => { const [view, stop] = [...${row}.querySelectorAll('button')].map(item => item.getBoundingClientRect()); return stop.top >= view.bottom ? stop.top - view.bottom : stop.left - view.right; })()`);
  assert.ok(gap >= 6, `View and Stop are ${gap}px apart`);
  await shot('shared-results-reader');
  await js("[...document.querySelectorAll('.bot-sections button')].find(item => item.textContent === 'Tasks').click()");
  const taskRow = `.row[data-task-id="${job.id}"]`;
  await until(`!!document.querySelector('${taskRow} .row-head')`);
  await click(`${taskRow} .row-head`);
  await until(`document.querySelector('${taskRow}').textContent.includes('Deleting this task also deletes the shared result “Task figures”')`);
  await js(`${button(taskRow, 'Delete task')}.click()`);
  await until(`!!${button(taskRow, 'Delete with what it shares')}`);
  await shot('shared-result-task-delete');
  await js("[...document.querySelectorAll('.bot-sections button')].find(item => item.textContent === 'Profile').click()");
  await click('.bot-editor .delete-profile');
  await until("document.querySelector('.delete-bot')?.textContent.includes('This also deletes the shared results “Smoke figures” and “Task figures”')");
  await shot('shared-result-bot-delete');
  // One created while the dialog is open is not deleted unnamed.
  await createSharedResult({ name: 'Late figures', publisher: bot.id, task: job.id });
  await click('.delete-bot [type=submit]');
  await until("document.querySelector('.delete-bot .form-error')?.textContent.includes('The shared results changed. Review again.') && document.querySelector('.delete-bot').textContent.includes('“Late figures”')");
  assert.ok(findJob(bot.id));
  await click('.delete-bot .editor-actions .text-button');
  await until("!document.querySelector('.delete-bot')");
  await js("[...document.querySelectorAll('.bot-sections button')].find(item => item.textContent === 'Tasks').click()");
  await until(`!!document.querySelector('${taskRow} .row-head')`);
  await js(`document.querySelector('${taskRow} .row-head[aria-expanded=false]')?.click()`);
  await until(`document.querySelector('${taskRow}').textContent.includes('“Task figures” and “Late figures”')`);
  await js(`${button(taskRow, 'Delete task')}.click()`);
  await until(`!!${button(taskRow, 'Delete with what it shares')}`);
  await js(`${button(taskRow, 'Delete with what it shares')}.click()`);
  await until(`!document.querySelector('${taskRow}')`);
  await until("window.orion.sharedResults.view(null).then(view => view.results.length === 1)");
  await js(`${tab}.click()`);
  await js(`${button('.shared-results', 'Refresh')}.click()`);
  await until("!document.querySelector('.shared-results').textContent.includes('Task figures')");

  const remove = "document.querySelector('.shared-results .danger-button')";
  await js(`${remove}.focus(); ${remove}.click()`);
  await until(`${remove}.textContent === 'Delete for all bots'`);
  await js(`${remove}.click()`);
  await until("document.querySelector('.shared-results').textContent.includes('Nothing shared yet.')");
  assert.deepEqual(sharedResultsList(), []);
  assert.equal(await js("document.querySelector('.shared-results').contains(document.activeElement)"), true, 'the keyboard keeps its place');
  await setLab('shared-results', false);
  await back();
}
