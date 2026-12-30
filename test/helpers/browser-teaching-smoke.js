// npm run test:desktop -- --teaching. Both pages and the scripted provider
// use the fixture's loopback server. The original tab has inert canaries,
// never actual sign-in details. Neither the test nor teaching reads a field.
import assert from 'node:assert/strict';

export const teachingPages = {
  '/site/teaching': `<!doctype html><title>Teaching reports</title>
    <h1>Reports</h1><p>DEMO_BODY_MARKER</p>
    <button id="weekly" onclick="document.querySelector('form').hidden=false">Weekly activity</button>
    <form hidden onsubmit="event.preventDefault();this.hidden=true;document.querySelector('section').hidden=false">
      <label>Sign in <input type="password" value="DEMO_SIGNIN_MARKER"></label><button>Continue</button>
    </form>
    <section hidden><label>Week <input value="DEMO_WEEK_MARKER"></label>
      <button id="export" onclick="window.demoDone=true">Export CSV</button></section>`,
  '/site/changed-reports': `<!doctype html><title>Reports redesigned</title>
    <button onclick="window.wrong=true">Archive</button><section><h1>Weekly activity</h1>
    <footer><button onclick="window.exported=true">Export CSV</button></footer></section>`,
};
const privateDetails = /DEMO_(?:BODY|SIGNIN|WEEK|ADDRESS)_MARKER|Removed label|\/site\/teaching/;
let calls = 0, skillSent = false;

// Use the fresh outline after the layout changed. There is no selector,
// reference or position from the demonstration to replay.
export function teachingResponse(messages, response, { body, site, say, toolCall }) {
  assert.equal(privateDetails.test(body), false, 'a private demonstration detail reached a model request');
  // The standard smoke home has a bot whose specialty is filled in at startup.
  if (messages.length === 1 && String(messages[0].content).startsWith('GIZMO BOT SPECIALTY')) return false;
  calls++;
  const trial = messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('Use the weekly-export skill'));
  if (!trial) return say(response, 'No task.');
  skillSent ||= body.includes('{{report_week}}') && body.includes('Choose Export CSV');
  const results = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message.content]));
  const call = (id, args) => toolCall(response, id, 'browser', args);
  if (!results.has('reports_open')) return call('reports_open', { operation: 'open', url: site + '/site/changed-reports' });
  const tab = /"tab":\s*"(t\d+)"/.exec(results.get('reports_open'))?.[1];
  assert.ok(tab, 'the trial opened a new tab');
  if (!results.has('reports_now')) return call('reports_now', { operation: 'snapshot', tab });
  const ref = /\[(e\d+)\] button .{0,4}Export CSV/.exec(results.get('reports_now'))?.[1];
  assert.ok(ref, 'the new outline identifies the Export button');
  if (!results.has('reports_export')) return call('reports_export', { operation: 'click', tab, ref });
  return say(response, 'Finished the fixture trial.');
}

export async function checkTeaching({ window, js, fill, until, waitFor, idle, click, browserState, tabContents, askFor, endpoint }) {
  const { diagnosticEvents } = await import('../../src/diagnostics.js');
  const { readSkillFile } = await import('../../src/learning/skill-store.js');
  const site = endpoint.replace(/\/v1$/, '');
  const originalUrl = site + '/site/teaching?week=DEMO_ADDRESS_MARKER';
  const bar = '.browser-teaching', dialog = 'dialog.teaching-review[open]';
  const button = async (label, scope = bar) => {
    const find = `[...document.querySelectorAll('${scope} button')].find(item => item.textContent === ${JSON.stringify(label)} && !item.disabled)`;
    await until(`!!${find}`);
    await js(`${find}.click()`);
  };
  const fit = async scope => {
    assert.equal(await js(`document.querySelector('${scope}').scrollWidth <= document.querySelector('${scope}').clientWidth + 1`), true, scope);
    assert.deepEqual(await js(`[...document.querySelectorAll('${scope} :is(input, select, button):not([inert])')]
      .filter(node => !node.getAttribute('aria-label') && !node.labels?.length && !node.textContent.trim())
      .map(node => node.tagName)`), [], 'every teaching control has a name');
  };
  const confirm = async (kind, text, count) => {
    await fill(bar + ' select', kind);
    if (kind === 'signin') {
      await until("!!document.querySelector('.teaching-pause')");
      assert.equal(await js("!!document.querySelector('.browser-teaching input')"), false);
    } else await fill(bar + ' input', text);
    await button('Confirm step');
    await until(`document.querySelector('.browser-teaching strong').textContent.includes('${count} step')`);
  };

  await click('#browser-toggle');
  await until("!!document.querySelector('#browser-panel .browser-empty')");
  await fill('#browser-address', originalUrl);
  await js("document.querySelector('.browser-address').requestSubmit()");
  await until("document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === 'Teaching reports'");
  await waitFor(() => window.contentView.children.length === 1);
  const demo = tabContents(originalUrl);
  assert.equal(await demo.executeJavaScript('typeof window.orion + typeof window.require + typeof window.process'), 'undefinedundefinedundefined');
  assert.equal(await js("!!document.getElementById('browser-start-teaching')"), false, 'exclusive control first');
  await click('#browser-take-over');
  await click('#browser-start-teaching');
  await confirm('step', 'Removed label', 1);
  await click('#browser-new-tab');
  await until("document.querySelector('.browser-teaching strong')?.textContent.includes('Teaching paused')");
  assert.equal(await js("!!document.querySelector('.browser-teaching input')"), false);
  await button('Return to tab');
  await until("!!document.querySelector('.browser-teaching input')");
  await click('.browser-tab:not(.selected) .browser-tab-close');
  await button('Discard');
  await until("!document.querySelector('.browser-teaching') && !!document.getElementById('browser-hand-back')");
  assert.equal((await browserState()).tabs[0].takenOver.teaching, null);
  const original = (await browserState()).activeTabId;
  await click('#browser-start-teaching');
  await until("!!document.querySelector('.browser-teaching input')");
  await fit(bar);
  await fit('#browser-status');
  await demo.executeJavaScript("document.getElementById('weekly').click()");
  await confirm('step', 'Open Reports', 1);
  await confirm('signin', '', 2);
  assert.equal(await js("!!document.querySelector('.browser-teaching form')"), false);
  await demo.executeJavaScript("document.querySelector('form').requestSubmit()");
  await button('Resume teaching');
  await until("!!document.querySelector('.browser-teaching input')");
  await confirm('input', 'report_week', 3);
  await confirm('step', 'Removed label', 4);
  await demo.executeJavaScript("document.getElementById('export').click()");
  await confirm('step', 'Choose Export', 5);
  assert.equal(await demo.executeJavaScript('window.demoDone'), true);
  await button('Stop and review');
  await until("!!document.querySelector('dialog.teaching-review[open]')");
  await waitFor(() => window.contentView.children.length === 0);
  await fit(dialog);
  await fill(dialog + ' .field input', 'Smoke steps');
  await fill(dialog + ' .field + .field input', 'Export weekly activity as CSV');
  await fill('[aria-label="Step 1 action"]', 'Open Reports and choose Weekly activity');
  await click('[aria-label="Remove step 4"]');
  await fill('[aria-label="Step 4 action"]', 'Choose Export CSV');
  await button('Add check', dialog);
  await fill('[aria-label="Step 5 check"]', 'The displayed week matches');
  await click('[aria-label="Move step 5 up"]');
  await button('Add check', dialog);
  await fill('[aria-label="Step 6 check"]', 'Verify the headings and the week');
  await button('Back to page', dialog);
  await waitFor(() => window.contentView.children.length === 1);
  await button('Review draft');
  await until("!!document.querySelector('dialog.teaching-review[open]')");
  assert.equal(await js("!!document.querySelector('.workflow-preview')"), false);
  await button('Preview instructions', dialog);
  await until("!!document.querySelector('.workflow-preview')");
  const preview = await js("document.querySelector('.workflow-preview').textContent");
  assert.match(preview, /Weekly activity[\s\S]*Wait for the user to sign in\.[\s\S]*\{\{report_week\}\}[\s\S]*displayed week matches[\s\S]*Choose Export CSV[\s\S]*Verify the headings/);
  assert.doesNotMatch(preview, privateDetails);
  assert.equal(calls, 0, 'review is local');
  await button('Save skill', dialog);
  await until("document.querySelector('.teaching-review [role=alert]')?.textContent.includes('already exists')");
  assert.match(readSkillFile('smoke-steps').body, /A fixture skill/);
  await button('Edit steps', dialog);
  await fill(dialog + ' .field input', 'Weekly export');
  window.setSize(480, 580);
  await until('innerWidth < 510');
  await fit(dialog);
  await fit('.teaching-review .workflow-scroll');
  await button('Preview instructions', dialog);
  await until("!!document.querySelector('.workflow-preview')");
  assert.equal(readSkillFile('weekly-export'), null);
  await button('Save skill', dialog);
  await until("document.querySelector('.browser-teaching strong')?.textContent.includes('weekly-export')");
  const saved = readSkillFile('weekly-export');
  assert.equal(saved.meta.version, 1);
  assert.doesNotMatch(saved.raw, privateDetails);
  assert.match(saved.body, /Choose Export CSV/);
  assert.equal(calls, 0, 'Save does not start a task');
  window.setSize(1120, 820);
  await until('innerWidth > 1000');
  askFor({ tool: 'browser', operation: 'click' });
  await button('Try it');
  await until("!!document.getElementById('confirm')");
  assert.equal(skillSent, true);
  assert.match(await js("document.getElementById('prompt').textContent"), /Click \[e\d+\] button "Export CSV"/);
  const changed = tabContents(site + '/site/changed-reports');
  assert.ok(changed && changed !== demo);
  assert.equal(await changed.executeJavaScript('!!(window.exported || window.wrong)'), false);
  assert.ok((await browserState()).tabs.find(tab => tab.id === original).takenOver, 'the user keeps the original tab');
  await until("document.getElementById('confirm')?.getAttribute('aria-disabled') === 'false'");
  await click('#confirm');
  await until(idle);
  assert.equal(await changed.executeJavaScript('!!window.exported && !window.wrong'), true);
  assert.equal(privateDetails.test(JSON.stringify(diagnosticEvents())), false, 'private demonstration details stayed out of diagnostics');
  for (const tab of (await browserState()).tabs) await js(`window.orion.browser.close(${JSON.stringify(tab.id)})`);
  await waitFor(() => window.contentView.children.length === 0);
  await until("!!document.querySelector('#composer') && " + idle);
  await js('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
}
