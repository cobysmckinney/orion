// Disposable desktop fixture. All choices go through the real renderer and
// validated bridge. The only provider is the smoke test's loopback fixture.
import assert from 'node:assert/strict';

export async function checkIdleChoice({ js, until, click, fill, shotAcross }) {
  const folder = '#automatic-folder-b2b2b2b2';
  const planner = "document.querySelector('[data-automatic-bot=b2b2b2b2]')";
  const main = "document.querySelector('[data-automatic-bot=main]')";
  const value = "document.querySelector('" + folder + "')";
  const scope = level => until(`window.orion.automaticOptions().then(rows => rows.find(row => row.id === 'b2b2b2b2').folder.scope === '${level}' && ${value}?.value === '${level}')`);
  const fit = selector => async () => assert.ok(await js(`(() => {
    const row = document.querySelector('${selector}');
    return row.scrollWidth <= row.clientWidth + 1;
  })()`), selector + ' fits');
  await until("!!document.getElementById('review-idle-work')");
  assert.ok(await js('window.orion.preferences().then(v => !v.automaticChoiceMade && !v.automaticActions && !v.automaticFollowUps)'));
  await shotAcross('idle-notice', null, fit('.automatic-notice'));
  await click('#review-idle-work');
  await until("document.activeElement?.id === 'settings-automatic-work-title'");
  await until(`${planner}?.textContent.includes('Quiet for all bots')`);
  assert.deepEqual(await js(`[...document.querySelectorAll('.automatic-modes input')].map(input => input.getAttribute('aria-label'))`),
    ['Quiet', 'Suggestions', 'Suggestions and private work']);
  assert.ok(await js(value + ".disabled && " + value + ".labels[0].textContent.includes('Launch planner')"));
  assert.match(await js("document.querySelector('#settings-automatic-work').textContent"), /charges.*filenames.*PDF files/);
  await shotAcross('idle-options', () => js("document.querySelector('#settings-automatic-work').scrollIntoView()"), fit('#settings-automatic-work'));
  // Closing the preview is not an opt-in. Choosing Quiet is remembered.
  await click('#place-back');
  await click('#keep-quiet');
  await until("!document.querySelector('.automatic-notice') && window.orion.preferences().then(v => v.automaticChoiceMade && !v.automaticFollowUps)");
  await click('#bot-panel-toggle');
  await click('.bot-follow-ups .bot-panel-more');
  await until("document.getElementById('idle-quiet')?.checked");
  await click('#idle-suggestions');
  await until(`${planner}?.textContent.includes('Private work is off') && !${value}.disabled`);
  assert.ok(await js(value + ".querySelector('option[value=documents]').disabled"));
  await fill(folder, 'names');
  await scope('names');
  await click('#idle-private');
  await until(`${planner}?.textContent.includes('saved assignment') && !${value}.querySelector('option[value=documents]').disabled`);
  await scope('names');
  assert.ok(await js(planner + ".textContent.includes('Only new filenames')"));
  await fill(folder, 'documents');
  await scope('documents');
  await until(`${planner}.textContent.includes('eligible document contents')`);
  await shotAcross('idle-bots', () => js(planner + ".scrollIntoView({block:'center'})"), fit('#settings-automatic-bots'));
  await click('#place-back');
  await click('#bot-panel-toggle');
  await click('#bot-follow-ups:checked');
  await until("window.orion.preferences().then(v => v.mutedFollowUps.includes('main'))");
  await click('.bot-follow-ups .bot-panel-more');
  await until(`${main}?.textContent.includes('muted in Activity') && ${planner}?.textContent.includes('saved assignment')`);
  const scheduler = '#settings-scheduling [data-setting=SCHEDULER_ENABLED] input';
  await click(scheduler);
  await until(`${planner}.textContent.includes('scheduled tasks are off') && window.orion.getSettings().then(v => !v.schedulerEnabled)`);
  await click(scheduler);
  await until(`${planner}.textContent.includes('eligible document contents') && window.orion.getSettings().then(v => v.schedulerEnabled)`);
  await click('#idle-quiet');
  await until(`${planner}.textContent.includes('Quiet for all bots')`);
  await fill(folder, 'off');
  await scope('off');
  await click('#idle-suggestions');
  await until(`${main}.textContent.includes('muted in Activity') && ${planner}.textContent.includes('No folder is watched')`);
  await click('#idle-quiet');
  await until("window.orion.preferences().then(v => !v.automaticActions && !v.automaticFollowUps && v.mutedFollowUps.includes('main'))");
}
