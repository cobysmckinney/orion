// Settings, Accounts: a refused or cancelled setup keeps the user's choices
// for the next try, but never the token or host (#1547). The real form runs
// in the offline demo. Only the account service behind it is a stand-in.
import assert from 'node:assert/strict';

const SLACK = '#settings-connection-slack';
const GOOGLE = '#settings-connection-google';
const TANIUM = '#settings-connection-tanium';
const RESEARCH = 'bbbbbbbb';

// Each try waits for settle(id, { problem }) or settle(id, { account }), or
// for Cancel. Only the outcome of a try reaches the page, as in the app.
const STAND_IN = `(() => {
  const { apps } = window.orion.connections;
  const read = apps.status;
  const calls = window.a11yDemo.tries = [];
  const problems = {}, connected = {};
  let pending = null;
  apps.status = async () => {
    const data = await read();
    return { ...data, storage: 'in the sample keyring', taniumCac: true, pending,
      apps: data.apps.map(app => ({ ...app, problem: problems[app.id] ?? null, connection: connected[app.id] ?? null })) };
  };
  const start = (id, phase, choices) => {
    calls.push({ id, ...choices });
    delete problems[id];
    pending = { app: id, phase };
    return apps.status();
  };
  apps.connect = (id, token, remember, scheduled, botIds) => start(id, 'checking', { token: token === 'fixture-token', remember, scheduled, botIds });
  apps.google = (scopes, remember, scheduled, botIds) => start('google', 'signing-in', { scopes, remember, scheduled, botIds });
  apps.tanium = (host, token, remember, scheduled, api, c2c, botIds) => start('tanium', 'certificate', { host, remember, scheduled, api, c2c, botIds });
  apps.cancel = () => { pending = null; return apps.status(); };
  apps.disconnect = id => { delete connected[id]; return apps.status(); };
  window.a11yDemo.settle = (id, { problem, account }) => {
    pending = null;
    if (problem) problems[id] = problem;
    else {
      const { remember, scheduled, botIds } = calls.at(-1);
      connected[id] = { account, checkedAt: new Date().toISOString(), session: !remember, scheduled, botIds, granted: [], accessRevision: 'a'.repeat(64) };
    }
  };
})()`;

// What the form in this row shows now.
const form = row => `(() => {
  const form = document.querySelector('${row} form');
  if (!form) return null;
  const labelled = text => [...form.querySelectorAll('label')].find(label => label.textContent.includes(text))?.querySelector('input')?.checked;
  return {
    allBots: labelled('All bots'),
    bots: [...form.querySelectorAll('.account-choices label')].filter(label => label.querySelector('input').checked).map(label => label.textContent),
    remember: labelled('Remember on this computer'), scheduled: labelled('Allow scheduled reads'),
    secrets: [...form.querySelectorAll('.app-secret input')].map(input => input.value),
  };
})()`;

export async function checkAccountRetry({ js, until, click }) {
  const read = row => js(form(row));
  const tick = (row, text) => js(`[...document.querySelectorAll('${row} form label')].find(label => label.textContent.includes('${text}')).querySelector('input').click()`);
  const open = async (row, ready = `${row} form`) => {
    await click(`${row} .app-row[aria-expanded=false]`);
    await until(`!!document.querySelector('${ready}')`, row + ' opens');
  };
  const openAccounts = async () => {
    await click('#settings-tab-connections');
    await until(`!!document.querySelector('${SLACK} .app-row')`, 'the accounts load');
  };
  const submit = async row => {
    await js(`(() => {
      for (const field of document.querySelectorAll('${row} .app-secret input')) field.value = field.type === 'password' ? 'fixture-token' : 'tanium.example.invalid';
      document.querySelector('${row} form').requestSubmit();
    })()`);
    await until(`!document.querySelector('${row} form') && document.querySelector('${row} [role=status] button')?.textContent === 'Cancel'`, row + ' is being checked');
  };
  const refuse = async (row, id) => {
    await submit(row);
    await js(`window.a11yDemo.settle('${id}', { problem: 'Sample refusal.' })`);
    await until(`!!document.querySelector('${row} form') && document.querySelector('${row}').textContent.includes('Sample refusal.')`, row + ' reports the refusal');
  };
  const cancel = async row => {
    await submit(row);
    await click(`${row} [role=status] button`);
    await until(`!!document.querySelector('${row} form')`, row + ' returns after Cancel');
  };
  const lastTry = () => js('window.a11yDemo.tries.at(-1)');

  await click('#settings-tab-general');
  await until(`!document.querySelector('${SLACK}')`, 'the accounts close');
  await js(`window.a11yDemo.sampleAccounts(); ${STAND_IN}`);
  try {
    await openAccounts();
    await open(SLACK);
    const untouched = { allBots: true, bots: [], remember: true, scheduled: false, secrets: [''] };
    assert.deepEqual(await read(SLACK), untouched);
    await tick(SLACK, 'Remember on this computer');
    await tick(SLACK, 'Selected bots');
    await tick(SLACK, 'Research');
    const chosen = { allBots: false, bots: ['Research'], remember: false, scheduled: undefined, secrets: [''] };
    await refuse(SLACK, 'slack');
    assert.deepEqual(await read(SLACK), chosen, 'a refused token keeps the bot and Remember, and clears the token');
    await cancel(SLACK);
    assert.deepEqual(await read(SLACK), chosen, 'Cancel keeps them too');

    // The check goes on while the user looks at another section.
    await submit(SLACK);
    await click('#settings-tab-general');
    await until(`!document.querySelector('${SLACK}')`, 'another section');
    await js("window.a11yDemo.settle('slack', { problem: 'Sample refusal.' })");
    await openAccounts();
    await open(SLACK);
    assert.deepEqual(await read(SLACK), chosen, 'coming back to a refusal keeps them as well');

    await open('#settings-connection-notion');
    assert.deepEqual(await read('#settings-connection-notion'), untouched, 'another app starts with its own defaults');
    await open(SLACK);
    await submit(SLACK);
    assert.deepEqual(await lastTry(), { id: 'slack', token: true, remember: false, scheduled: false, botIds: [RESEARCH] });
    await js("window.a11yDemo.settle('slack', { account: 'Sample workspace' })");
    await until(`document.querySelector('${SLACK} .account-access')?.textContent.includes('Research')`, 'only the chosen bot has access');
    assert.match(await js(`document.querySelector('${SLACK}').textContent`), /Connected until Gizmo closes/);
    await js(`[...document.querySelectorAll('${SLACK} .app-setup button')].find(button => button.textContent === 'Disconnect').click()`);
    await click(`${SLACK} .account-review .danger-button`);
    await until(`!!document.querySelector('${SLACK} form')`, 'Slack is disconnected');
    assert.deepEqual(await read(SLACK), untouched, 'the next account starts from the defaults');

    await open(GOOGLE);
    await js(`document.querySelector('${GOOGLE} .app-permissions input').click()`);
    await tick(GOOGLE, 'Selected bots');
    await tick(GOOGLE, 'Inbox');
    await tick(GOOGLE, 'Allow scheduled reads');
    await cancel(GOOGLE);
    assert.deepEqual(await read(GOOGLE), { allBots: false, bots: ['Inbox'], remember: true, scheduled: true, secrets: [] }, 'a cancelled Google sign-in');
    assert.equal(await js(`document.querySelector('${GOOGLE} .app-permissions input').checked`), true, 'the Google permission stays chosen');

    await open(TANIUM);
    await js(`(() => { const select = document.querySelector('${TANIUM} select');
      select.value = 'gateway-cac'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(`document.querySelector('${TANIUM} form')?.textContent.includes('cached C2C')`, 'the CAC form');
    await tick(TANIUM, 'cached C2C');
    await tick(TANIUM, 'Selected bots');
    await tick(TANIUM, 'Research');
    await refuse(TANIUM, 'tanium');
    assert.deepEqual(await read(TANIUM), { allBots: false, bots: ['Research'], remember: undefined, scheduled: undefined, secrets: ['', ''] });
    assert.equal(await js(`document.querySelector('${TANIUM} select').value`), 'gateway-cac');
    await submit(TANIUM);
    const { api, c2c, botIds } = await lastTry();
    assert.deepEqual({ api, c2c, botIds }, { api: 'gateway-cac', c2c: true, botIds: [RESEARCH] });
    await js('window.orion.connections.apps.cancel()');
    await click('#settings-tab-general');
    await until(`!document.querySelector('${SLACK}')`, 'the accounts close');
  } finally {
    await js('window.a11yDemo.restoreAccounts(); delete window.a11yDemo.tries; delete window.a11yDemo.settle');
  }
}
