// The browser's address bar and History in the offline demo. No page loads:
// the stand-ins only record the address each choice would open.
import assert from 'node:assert/strict';

const FIELD = "document.getElementById('browser-address')";
const OPTIONS = "[...document.querySelectorAll('#browser-suggestions [role=option]')]";
// The row a screen reader hears, and the rows drawn as chosen: always one.
const CHOSEN = `(() => {
  const announced = document.getElementById(${FIELD}.getAttribute('aria-activedescendant'));
  const drawn = ${OPTIONS}.filter(row => row.getAttribute('aria-selected') === 'true' || row.classList.contains('selected'));
  return { announced: announced?.querySelector('.browser-row-title').textContent ?? null,
    drawn: drawn.map(row => row.querySelector('.browser-row-title').textContent) };
})()`;
const middle = index => `(() => { const box = ${OPTIONS}[${index}].getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`;
const nothing = { announced: null, drawn: [] };
const only = title => ({ announced: title, drawn: [title] });

// Enter opens what was typed unless the arrow keys chose a suggestion (#1560).
export async function checkSuggestionChoice({ js, until, press, nextPaint, window }) {
  const cdp = (method, params) => window.webContents.debugger.sendCommand(method, params);
  const type = async text => {
    await js(`${FIELD}.focus(); ${FIELD}.select()`);
    await window.webContents.insertText(text);
    await until(`${OPTIONS}.some(row => row.textContent.includes('Search the web for "${text}"'))`, 'suggestions for ' + text);
  };
  // Enter submits the form only as a key that types a character.
  const enter = async () => {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    await until("!document.getElementById('browser-suggest')", 'the suggestions close');
  };
  const opened = () => js('window.a11yDemo.opened.splice(0)');
  const visits = 'window.a11yDemo.calls';
  const answer = title => js(`${visits}.at(-1)([{ title: '${title}', url: 'https://example.invalid/report', at: new Date().toISOString() }])`);
  const move = (x, y) => cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await js(`(() => {
    const { browser } = window.orion;
    const { navigate, activate, open } = browser;
    const opened = window.a11yDemo.opened = [];
    browser.navigate = async (tab, address) => { opened.push(address); };
    browser.activate = async tab => { opened.push(tab); };
    browser.open = async address => { opened.push(address); };
    window.a11yDemo.restoreOpened = () => Object.assign(browser, { navigate, activate, open });
    window.a11yDemo.holdRequests('history');
  })()`);
  try {
    // On a new tab the visited pages arrive under a pointer that never moves.
    const view = await js(`window.orion.chats.list().then(({ activeChatId: chatId }) => ({ chatId, activeTabId: 't1',
      tabs: ['Order 0', 'Order 1', 'Order 2'].map((title, i) => ({ id: 't' + (i + 1), title, url: 'https://store.example.invalid/' + i })) }))`);
    const deliver = tabs => js(`window.a11yDemo.deliver({ type: 'browser-state', view: ${JSON.stringify({ ...view, tabs })} })`);
    await deliver([]);
    await until("!!document.querySelector('.browser-places')", 'the start page');
    await type('report');
    const { x, y } = await js(middle(0));
    await press('Escape', 27);
    await until("!document.getElementById('browser-suggest')", 'Escape closes the suggestions');
    await move(x, y);
    await type('report');
    await until(`${visits}.last === 'report'`, 'the visited pages are asked for');
    await answer('Quarterly report');
    await until(`${OPTIONS}[0]?.textContent.includes('Quarterly report')`, 'the visited page comes first');
    await until(`${OPTIONS}[0].matches(':hover')`, 'the pointer rests on the visited page');
    await nextPaint();
    assert.deepEqual(await js(CHOSEN), nothing, 'a resting pointer chooses nothing');
    const second = await js(middle(1));
    await move(second.x, second.y);
    await until(`${OPTIONS}[1].matches(':hover')`, 'the pointer moves to the next row');
    await nextPaint();
    assert.deepEqual(await js(CHOSEN), nothing, 'pointing at a row only highlights it');
    await enter();
    assert.deepEqual(await opened(), ['report'], 'Enter opens what was typed');

    // The row stays chosen when other rows arrive above it.
    await deliver(view.tabs);
    await until("!!document.querySelector('.browser-toolbar')", 'a page is open');
    await type('report 2');
    await until(`${visits}.last === 'report 2'`, 'the next visited pages are asked for');
    await press('ArrowDown', 40);
    const search = 'Search the web for "report 2"';
    await until(`${OPTIONS}[0].getAttribute('aria-selected') === 'true'`, 'the arrow key chooses the search');
    assert.deepEqual(await js(CHOSEN), only(search));
    await answer('Quarterly report 2');
    await until(`${OPTIONS}[0]?.textContent.includes('Quarterly report 2')`, 'a late visited page');
    assert.deepEqual(await js(CHOSEN), only(search), 'the search stays chosen');
    await enter();
    assert.deepEqual(await opened(), ['report 2'], 'Enter searches');

    // Arrow keys still go through the list, and Enter opens their choice.
    await type('report');
    await until(`${visits}.last === 'report'`, 'the visited pages again');
    await answer('Quarterly report');
    await until(`${OPTIONS}[0]?.textContent.includes('Quarterly report')`, 'the visited page is back');
    await press('ArrowUp', 38);
    await until(`${OPTIONS}.at(-1).getAttribute('aria-selected') === 'true'`, 'up goes to the last row');
    await press('ArrowDown', 40);
    await until(`!${FIELD}.hasAttribute('aria-activedescendant')`, 'down from the last row returns to the field');
    await press('ArrowDown', 40);
    await until(`${OPTIONS}[0].getAttribute('aria-selected') === 'true'`, 'and then to the first row');
    assert.deepEqual(await js(CHOSEN), only('Quarterly report'));
    await enter();
    assert.deepEqual(await opened(), ['https://example.invalid/report']);

    // A chosen tab that closes leaves nothing chosen.
    await type('Order');
    await press('ArrowDown', 40);
    await until(`${CHOSEN}.announced === 'Order 1'`, 'the first open tab is chosen');
    await deliver([view.tabs[0], view.tabs[2]]);
    await until(`${OPTIONS}[0].textContent.includes('Order 2')`, 'the chosen tab closed');
    assert.deepEqual(await js(CHOSEN), nothing, 'the row that took its place is not chosen');
    await deliver(view.tabs);
    await until(`${OPTIONS}[0].textContent.includes('Order 1')`, 'the tab is back');
    assert.deepEqual(await js(CHOSEN), nothing, 'nor is the tab when it returns');
    // A click opens the row under the pointer, whatever the keys chose.
    await press('ArrowDown', 40);
    const row = await js(middle(1));
    for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, ...row, button: 'left', clickCount: 1 });
    await until("!document.getElementById('browser-suggest')", 'the click picks');
    assert.deepEqual(await opened(), ['t3']);
  } finally {
    await move(0, 0);
    await js(`${visits}.restore(); window.a11yDemo.restoreOpened(); delete window.a11yDemo.opened; delete window.a11yDemo.restoreOpened`);
  }
}

// History does not call an unchecked profile's list empty (#1574).
export async function checkUnknownHistory({ js, until, click }) {
  const original = await js("document.querySelector('#bots-list .bot-item.selected').dataset.botId");
  const other = await js("document.querySelector('#bots-list .bot-item:not(.selected)').dataset.botId");
  const select = async id => {
    await js(`document.querySelector('[data-bot-id="${id}"] .chat-open').click()`);
    await until(`document.querySelector('.bot-item.selected')?.dataset.botId === '${id}'`, 'the selected bot');
  };
  const list = "document.querySelector('#browser-library .browser-lib-body')?.textContent";
  await js(`(() => {
    const { bots } = window.orion;
    const { view } = bots;
    bots.view = async () => { const data = await view(); return { ...data, bots: data.bots.map(({ computer, ...bot }) => bot) }; };
    window.a11yDemo.restoreProfiles = () => { bots.view = view; window.a11yDemo.deliver({ type: 'schedule-changed' }); };
    window.a11yDemo.deliver({ type: 'schedule-changed' });
  })()`);
  await select(other);
  try {
    await until("document.getElementById('browser-profile')?.textContent.includes('Checking profile…')", 'the profile is unknown');
    await js("[...document.querySelectorAll('.browser-places button')].find(button => button.textContent === 'History').click()");
    await until(`${list}?.includes('Checking profile…')`, 'History waits for the profile');
    assert.doesNotMatch(await js(list), /No visited page/);
    await js(`window.a11yDemo.deliver({ type: 'browser-state', view: { tabs: [], ownBrowser: true,
      chatId: document.querySelector('[data-chat-id].selected').dataset.chatId } })`);
    await until(`${list}?.includes('No visited pages yet.')`, 'a known profile can be empty');
    assert.doesNotMatch(await js(list), /Checking profile/);
    await click('#browser-library-page');
  } finally {
    await js('window.a11yDemo.restoreProfiles(); delete window.a11yDemo.restoreProfiles');
    await select(original);
  }
}
