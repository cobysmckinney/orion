// Shared results in Bot settings (#1605), in the real window: a Lab that is
// off has no tab. Then the user creates a result, sees what was published,
// changes who reads it and deletes it. bot: the publisher under test.
import assert from 'node:assert/strict';

export async function checkSharedResults({ js, until, click, open, back, shot, bot }) {
  const { setLab } = await import('../../src/labs/store.js');
  const { publishSharedResult, readSharedResult, sharedResultsList } = await import('../../src/shared-results.js');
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
  const remove = "document.querySelector('.shared-results .danger-button')";
  await js(`${remove}.click()`);
  await until(`${remove}.textContent === 'Delete for all bots'`);
  await js(`${remove}.click()`);
  await until("document.querySelector('.shared-results').textContent.includes('Nothing shared yet.')");
  assert.deepEqual(sharedResultsList(), []);
  assert.equal(await js("document.querySelector('.shared-results').contains(document.activeElement)"), true, 'the keyboard keeps its place');
  await setLab('shared-results', false);
  await back();
}
