import assert from 'node:assert/strict';

export async function checkOpenWork({ js, fill, idle, click, until, send, shotAcross }) {
  const items = "document.querySelectorAll('.open-work li')";
  const panel = "document.querySelector('.open-work')";
  const fit = selector => async () => assert.ok(await js(`(() => {
    const element = document.querySelector('${selector}');
    return element.scrollWidth <= element.clientWidth + 1;
  })()`), selector + ' fits its dialog');
  await send('Check the two Friday arrangements');
  await until(idle + ' && !!document.querySelector(".message-actions .reply-open-work")');
  assert.equal(await js("document.querySelector('.message-actions .reply-open-work').textContent.trim()"), 'Add to Open work');
  await click('.message-actions .reply-open-work');
  await until("document.querySelectorAll('dialog.work-suggestions:modal li').length === 2");
  await shotAcross('open-work-suggestions', null, fit('.work-suggestions'));
  for (const title of ['Confirm the venue', 'Confirm catering']) {
    await click(`.work-suggestions [aria-label="Add ${title}"]:enabled`);
    await until(`!document.querySelector('.work-suggestions [aria-label="Add ${title}"]')`);
  }
  await click('.work-suggestions .primary-button');
  await click('#bot-panel-toggle');
  await until(`${items}.length === 2`);
  assert.ok(await js(`[...${items}].every(item => item.textContent.includes('Automatic follow-up linked') && item.querySelector('.work-source'))`));
  await click('[aria-label="Edit title · Confirm catering"]');
  await fill('.open-work input', 'Confirm the venue');
  await click('.open-work [type=submit]');
  await until(`document.querySelectorAll('.open-work [aria-label="Mark done · Confirm the venue"]').length === 2`);
  await click('.open-work [aria-label="Mark done · Confirm the venue"]');
  await until(`!!${items}[0].querySelector('[aria-label="Reopen Confirm the venue"]')`);
  assert.ok(await js(`${items}[0].textContent.includes('No linked follow-up') && ${items}[1].textContent.includes('Automatic follow-up linked')`));
  assert.ok(await js(`${panel}.textContent.includes('Manage schedules and reply watches separately')`));
  await shotAcross('open-work-activity', () => js(`${panel}.scrollIntoView({block:'center'})`), fit('dialog.bot-panel'));
  await click('.open-work [aria-label="Reopen Confirm the venue"]');
  await until(`!!${items}[0].querySelector('[aria-label^="Mark done"]')`);
  assert.ok(await js(`${items}[0].textContent.includes('No linked follow-up')`));
  await click('[aria-label="Add work item"]');
  await fill('.open-work input', 'https://example.test/private');
  await click('.open-work [type=submit]');
  await until("!!document.querySelector('.open-work [role=alert]') && !!document.querySelector('.open-work input')");
  assert.equal(await js(`${items}.length`), 2);
  await fill('.open-work input', 'Buy flowers');
  await click('.open-work [type=submit]');
  await until(`${items}.length === 3 && ${items}[2].textContent.includes('No linked follow-up')`);
  await click('[aria-label="Remove · Buy flowers"]');
  await click('.open-work .danger-button');
  await until(`${items}.length === 2`);
  await click('.open-work .work-source');
  await until("!document.querySelector('.bot-panel') && document.getElementById('messages')?.textContent.includes('Confirm catering')");
  await click('#bot-panel-toggle');
  await until(`${items}.length === 2`);
  await click('.open-work .work-manage');
  await until("!document.querySelector('.bot-panel') && !!document.querySelector('.bots-page #new-task')");
}
