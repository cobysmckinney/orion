// The accessibility check (#759). Run with npm run test:a11y after
// npm run build:site; CI runs it on Windows after the desktop smoke test.
//
// It shows the built website demo (site/public/demo), which is the desktop
// renderer unchanged with the demo backend in place of the bridge, in a
// window of the pinned desktop runtime, and on each screen:
//   - runs axe-core (WCAG 2.0, 2.1 and 2.2 A and AA, and axe's best
//     practices) in the dark and the light theme, and fails on any serious
//     or critical issue;
//   - runs axe's naming rules again with every title attribute taken away:
//     a control's name must not come from its tooltip;
//   - at 200% zoom, checks that the page does not scroll sideways (reflow);
//   - tabs through the screen and checks that each stop is on screen and
//     visibly marked.
// Screens: a new chat, a finished reply, a risky approval, every place in
// the sidebar (Usage, Help and each Settings tab), bot menus and their
// settings, tasks, memory and skills, Browser and first-run setup.
//
// npm run test:a11y -- --editors checks only the editors' unsaved text and
// focus (test/helpers/editor-smoke.js), in under a minute.
//
// The offline demo starts from local files in a fresh, sandboxed window.
// The same fixtures drive the design gallery.
import { nativeTheme } from 'electron';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runDemo } from './helpers/demo-window.js';
import { checkEditors } from './helpers/editor-smoke.js';
import { checkAccountRetry } from './helpers/account-retry-smoke.js';
import { checkSuggestionChoice, checkUnknownHistory } from './helpers/address-bar-smoke.js';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
// The rules that check a name: run again with the title attributes removed.
const NAME_RULES = ['button-name', 'link-name', 'input-button-name', 'label', 'select-name', 'aria-command-name', 'aria-input-field-name',
  'aria-toggle-field-name', 'aria-meter-name', 'aria-progressbar-name', 'aria-dialog-name', 'aria-treeitem-name', 'image-alt', 'svg-img-alt', 'role-img-alt'];
const FAILING = new Set(['serious', 'critical']);
const MAX_TAB_STOPS = 80;
const pause = ms => new Promise(done => setTimeout(done, ms));
const failures = [];
const notes = [];
let window;
let screens = 0;

const js = code => window.webContents.executeJavaScript(code, true);
async function until(code, what = code, tries = 400) {
  if (process.env.A11Y_TRACE) console.log(`[${process.uptime().toFixed(1)}s] ${what.slice(0, 90)}`);
  for (let i = 0; i < tries; i++) { if (await js(code)) return; await pause(25); }
  throw new Error(`Timed out: ${what}`);
}
// A turn stays busy while it waits for the approval under test. Everything
// else must finish loading before we inspect the page.
async function settle(approval = false) {
  const busy = approval ? '[aria-busy=true]:not(.turn)' : '[aria-busy=true]';
  await until(`!document.querySelector('${busy}, .page-loading, .splash')`, 'the page settles');
  await nextPaint();
}

function describe(violation) {
  const targets = violation.nodes.slice(0, 4).map(node => node.target.join(' ')).join('; ');
  return `${violation.id} (${violation.impact}): ${violation.help} [${violation.nodes.length}: ${targets}]`;
}

async function axe(options) {
  return js(`axe.run(document, ${JSON.stringify(options)}).then(result => result.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help,
    nodes: v.nodes.map(node => ({ target: node.target })) })))`);
}

// axe in this theme: serious and critical issues fail, the rest are noted.
async function audit(screen, theme) {
  const violations = await axe({ runOnly: { type: 'tag', values: TAGS }, resultTypes: ['violations'] });
  for (const violation of violations) {
    (FAILING.has(violation.impact) ? failures : notes).push(`${screen} (${theme}): ${describe(violation)}`);
  }
}

// The naming rules with every title attribute removed, then put back.
async function namesWithoutTitles(screen) {
  await js("window.a11yTitles = [...document.querySelectorAll('[title]')].filter(node => node.tagName !== 'IFRAME').map(node => [node, node.getAttribute('title')]);"
    + " for (const [node] of window.a11yTitles) node.removeAttribute('title'); true");
  try {
    const violations = await axe({ runOnly: { type: 'rule', values: NAME_RULES }, resultTypes: ['violations'] });
    for (const violation of violations) failures.push(`${screen}: name only in a tooltip: ${describe(violation)}`);
  } finally {
    await js("for (const [node, title] of window.a11yTitles) node.setAttribute('title', title); delete window.a11yTitles; true");
  }
}

// A hidden window can draw just once a second. Request a paint from the
// offline demo, discarding the single pixel, then wait for two real frames.
async function nextPaint() {
  await window.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 });
  await js("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
}

// A pending window resize can arrive before the zoom's own resize. Wait
// for the actual dimensions, then let the responsive controls catch up.
async function zoomTo(factor) {
  const [width, height] = window.getContentSize();
  window.webContents.setZoomFactor(factor);
  await until(`Math.abs(innerWidth - ${width / factor}) <= 1 && Math.abs(innerHeight - ${height / factor}) <= 1`,
    `the ${width}×${height} viewport at ${factor * 100}% zoom`);
  await nextPaint();
}

// Reflow at 200%: the page does not scroll sideways.
async function reflow(screen) {
  // A check can be nested inside a keyboard scenario already at 200%.
  const originalZoom = window.webContents.getZoomFactor();
  await zoomTo(2);
  try {
    const overflow = await js(`(() => {
      // The app shell clips overflow. A page can be too wide even when
      // the document itself has no horizontal scrollbar.
      const root = [...document.querySelectorAll('html, .app-shell, .workspace, .place, .page, dialog[open]')].find(el => el.scrollWidth > el.clientWidth + 1);
      if (!root) return '';
      const edge = root.getBoundingClientRect().right;
      const wide = [...root.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > edge + 1 && node.getClientRects().length)
        .slice(0, 3).map(node => node.id ? '#' + node.id : node.tagName.toLowerCase() + '.' + [...node.classList].join('.'));
      return root.scrollWidth + ' > ' + root.clientWidth + ' (' + wide.join(', ') + ')';
    })()`);
    if (overflow) failures.push(`${screen}: scrolls sideways at 200% zoom: ${overflow}`);
  } finally {
    await zoomTo(originalZoom);
  }
}

function shortcut(key, shiftKey = false) {
  const chord = { key, shiftKey, [process.platform === 'darwin' ? 'metaKey' : 'ctrlKey']: true, cancelable: true };
  return js(`window.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify(chord)}))`);
}

// A key press the page takes as the user's own (trusted).
async function press(key, code = 9, modifiers = 0) {
  const event = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: code, modifiers };
  await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
  await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

// An input method owns its candidate keys. No app handler should take the
// event, move focus or finish the edit before committed text arrives.
async function composingKey(key) {
  const result = await js(`(() => {
    const field = document.activeElement;
    const event = new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true, isComposing: true });
    return [field.dispatchEvent(event), document.activeElement === field];
  })()`);
  assert.deepEqual(result, [true, true], `composing ${key} stays with the field`);
}

async function checkComposition() {
  const chatId = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  await js(`(() => {
    const { rename, answer } = orion.chats;
    const probe = a11yDemo.composition = { names: [], replies: [], restore: () => Object.assign(orion.chats, { rename, answer }) };
    orion.chats.rename = async (chat, title) => { probe.names.push(title); };
    orion.chats.answer = async (chat, id, reply) => { probe.replies.push([chat, id, reply]); };
  })()`);
  try {
    for (const key of ['Enter', 'Escape']) {
      await click('#chat-menu-toggle');
      await click('#rename-chat');
      await until("document.activeElement.matches('.header-rename')", 'the title has focus');
      await window.webContents.debugger.sendCommand('Input.imeSetComposition', { text: 'し', selectionStart: 1, selectionEnd: 1 });
      await composingKey(key);
      await window.webContents.debugger.sendCommand('Input.insertText', { text: '資料' });
      await until("document.activeElement.matches('.header-rename') && document.activeElement.value === '資料'", 'the committed title stays editable');
      await js("document.getElementById('attach').focus()");
      await until("!document.querySelector('.header-rename')", 'blur ends the rename');
      assert.equal(await js('document.activeElement.id'), 'attach', 'blur leaves focus on the chosen control');
      assert.deepEqual(await js('a11yDemo.composition.names.splice(0)'), ['資料'], 'only the committed title is saved, once');
    }
    for (const id of [1, 2]) {
      await js(`a11yDemo.deliver({ type: 'prompt', chatId: '${chatId}', id: ${id}, kind: 'question', label: 'Which file?' })`);
      await until("!!document.getElementById('prompt-input')", 'the question is ready');
      await js("document.getElementById('prompt-input').focus()");
      await window.webContents.debugger.sendCommand('Input.imeSetComposition', { text: 'し', selectionStart: 1, selectionEnd: 1 });
      await composingKey('Enter');
      await composingKey('Escape');
      assert.deepEqual(await js('a11yDemo.composition.replies'), []);
      await window.webContents.debugger.sendCommand('Input.insertText', { text: '資料' });
      if (id === 1) await js("document.getElementById('prompt-form').requestSubmit()");
      else await press('Escape', 27);
      assert.deepEqual(await js('a11yDemo.composition.replies.splice(0)'), [[chatId, id, id === 1 ? '資料' : null]]);
      await js(`a11yDemo.deliver({ type: 'dismiss-prompt', chatId: '${chatId}', id: ${id} })`);
      await until("!document.getElementById('prompt')", 'the question is answered');
    }
  } finally { await js('a11yDemo.composition.restore(); delete a11yDemo.composition'); }
}

const controlKey = process.platform === 'darwin' ? 4 : 2;
const undo = () => press('z', 90, controlKey);
const redo = () => press('z', 90, controlKey | 8);

// Tab through the screen: each stop is on screen and visibly marked (an
// outline or a ring), and the order never stalls. What is found is noted;
// a stop that cannot be seen at all fails.
async function keyboard(screen, required = [], from = 'panel-browser') {
  // Zoom can unmount the focused control. Begin before the section being
  // tested so reaching it never depends on Tab wrapping past the composer.
  await js(`document.activeElement?.blur(); window.scrollTo(0, 0);
    document.getElementById(${JSON.stringify(from)})?.focus();
    window.a11yTabStops = new WeakSet(); window.a11yDateField = null; true`);
  const stops = [];
  const missing = new Set(required);
  for (let stop = 0; stop < MAX_TAB_STOPS; stop++) {
    await press('Tab');
    const at = await js(`(() => {
      const node = document.activeElement;
      // Scrolling can put different rows at the same coordinates.
      if (!node || node === document.body) return null;
      // Chromium tabs through the parts of a date or time input.
      // They share one host element. A return after leaving it is a loop.
      if (window.a11yTabStops.has(node) && window.a11yDateField !== node) return null;
      window.a11yDateField = node.matches('input[type=date], input[type=time]') ? node : null;
      window.a11yTabStops.add(node);
      const name = node.id ? '#' + node.id : node.tagName.toLowerCase() + (node.className && typeof node.className === 'string' ? '.' + node.className.trim().split(/\\s+/).join('.') : '');
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const ring = item => { const look = getComputedStyle(item); return (look.outlineStyle !== 'none' && parseFloat(look.outlineWidth) > 0) || look.boxShadow !== 'none'; };
      // A field's ring may be drawn on the box around it (:focus-within).
      let marked = ring(node);
      for (let around = node.parentElement, up = 0; !marked && around && up < 3; around = around.parentElement, up++) marked = around.matches(':focus-within') && ring(around);
      const shown = box.width > 0 && box.height > 0 && style.visibility !== 'hidden';
      const matches = ${JSON.stringify(required)}.filter(selector => node.matches(selector));
      return { name, marked, shown, matches };
    })()`);
    if (!at) break;
    stops.push(at.name);
    for (const selector of at.matches) missing.delete(selector);
    if (!at.shown) failures.push(`${screen}: keyboard focus on something not shown: ${at.name}`);
    else if (!at.marked) notes.push(`${screen}: focus not marked by an outline or ring: ${at.name}`);
  }
  await js("delete window.a11yTabStops; delete window.a11yDateField");
  if (missing.size || process.env.A11Y_TRACE) console.log(screen, 'Tab stops', stops.join(' → '));
  for (const selector of missing) failures.push(`${screen}: Tab did not reach ${selector}`);
  if (stops.length === 0) notes.push(`${screen}: Tab reaches nothing`);
}

async function check(screen, { keys = true, required = [], from, approval = false } = {}) {
  screens++;
  await settle(approval);
  for (const theme of ['dark', 'light']) {
    nativeTheme.themeSource = theme;
    await until(`matchMedia('(prefers-color-scheme: ${theme})').matches`, `${theme} theme applied`);
    await audit(screen, theme);
  }
  nativeTheme.themeSource = 'dark';
  await namesWithoutTitles(screen);
  await reflow(screen);
  if (keys) await keyboard(screen, required, from);
  console.log(`checked: ${screen}`);
}

const botRow = id => `#bots-list [data-bot-id="${id}"]`;
const botMenu = id => `${botRow(id)} [role=menu]`;

// Right-click a bot even while another one is open. The first menu item
// gets focus and the built-in context menu must be suppressed.
async function openBotMenu(id) {
  // Scrolling the sidebar dismisses a menu. Let the scroll from moving
  // or revealing the bot finish before right-clicking its new position.
  await js(`document.querySelector('${botRow(id)} .chat-open').scrollIntoView({ block: 'nearest' })`);
  await nextPaint();
  const prevented = await js(`(() => {
    const row = document.querySelector('${botRow(id)} .chat-open');
    const { left, top, width, height } = row.getBoundingClientRect();
    return !row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
      button: 2, clientX: left + width / 2, clientY: top + height / 2 }));
  })()`);
  if (!prevented) failures.push('bot options: right click also opened the system menu');
  await until(`document.activeElement.matches('${botMenu(id)} [role=menuitem]:first-child')`, 'focus enters the requested bot’s menu');
}

async function botAction(id, label) {
  await openBotMenu(id);
  const action = `[...document.querySelectorAll('${botMenu(id)} [role=menuitem]')].find(item => item.textContent.trim() === ${JSON.stringify(label)})`;
  await until(`!!${action}`, `${label} is offered for this bot`);
  await js(`${action}.click()`);
  await until(`!document.querySelector('${botMenu(id)}')`, `${label} closes the menu`);
}

async function checkBotMenuKeys() {
  const row = botRow('main');
  const menu = botMenu('main');
  const items = `document.querySelectorAll('${menu} [role=menuitem]')`;
  const focusVisible = () => js(`(() => {
    const { x, y, width, height } = document.activeElement.getBoundingClientRect();
    return document.activeElement.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })()`);
  await nextPaint(); // Let focus scroll the bot into view before opening its menu.
  await press('F10', 121, 8); // Shift+F10, the keyboard equivalent of right-click.
  await until(`document.activeElement === ${items}[0]`, 'Shift+F10 opens bot options');
  const actions = await js(`[...${items}].map(item => item.textContent.trim())`);
  if (actions.join() !== 'Bot settings,Scheduled tasks,Skills,Memory,Folder and browser profile,Pin bot') failures.push(`Unexpected Gizmo menu: ${actions.join()}`);
  await check('bot menu at 200%', { keys: false });
  for (const [key, code, index] of [['ArrowDown', 40, 1], ['End', 35, actions.length - 1], ['Home', 36, 0]]) {
    await press(key, code);
    await until(`document.activeElement === ${items}[${index}]`, `${key} focuses ${actions[index]}`);
    if (!await focusVisible()) failures.push(`bot options: ${actions[index]} is obscured at 200% zoom`);
  }
  await press('Escape', 27);
  await until(`document.activeElement.matches('${row} .chat-open[aria-expanded=false]') && !document.querySelector('${menu}')`,
    'Escape returns focus to the bot without closing the sidebar');
  // The last bot moves out of the scrolled list and back again. Its menu
  // must stay usable from the keyboard without switching conversations.
  const last = await js("document.querySelector('#bots-list .bot-item:last-child').dataset.botId");
  await js(`document.querySelector('${botRow(last)} .chat-open').focus()`);
  for (const label of ['Pin bot', 'Unpin bot']) {
    await nextPaint();
    await press('F10', 121, 8);
    await until(`document.activeElement.matches('${botMenu(last)} [role=menuitem]')`, 'the specialist menu opens');
    await press('End', 35);
    await until("document.activeElement.textContent.trim() === 'Delete' && document.activeElement.getAttribute('aria-haspopup') === 'dialog'", 'End reaches the specialist deletion review');
    if (!await focusVisible()) failures.push('Delete is obscured at 200% zoom');
    await press('ArrowUp', 38);
    await until(`document.activeElement.textContent.trim() === '${label}'`, `ArrowUp reaches ${label}`);
    await press(' ', 32);
    const tile = label === 'Pin bot' ? '[data-tile]' : ':not([data-tile])';
    await until(`document.activeElement.matches('${botRow(last)}${tile} .chat-open')`, `${label} follows the moved bot`);
    if (!await focusVisible()) failures.push(`${label} left the focused bot off screen`);
    if (label === 'Pin bot') await check('pinned bot at 200%', { keys: false });
  }
  await js("a11yDemo.holdRequests('preferences')");
  try {
    await botAction(last, 'Pin bot');
    await until(`a11yDemo.calls.length === 1 && document.activeElement.matches('${botRow(last)}[data-tile] .chat-open')`, 'the pin save is pending');
    await js('a11yDemo.calls[0]()');
    await until(`document.activeElement.matches('${botRow(last)}:not([data-tile]) .chat-open') &&
      document.querySelector('#sidebar .toast[role=alert]')?.textContent.includes('save pinned bots')`, 'the failed pin returns to the list with an accessible error');
    if (!await focusVisible()) failures.push('a failed pin left the focused bot off screen');
    await click('#sidebar .toast [aria-label=Dismiss]');
    await until("!document.querySelector('.toast')", 'dismiss the error from the sidebar');
  } finally { await js('a11yDemo.calls.restore()'); }
  // Pinning another bot while the directory is incomplete must not
  // erase this one. Wait for both preferences and the restored list.
  await botAction(last, 'Pin bot');
  await until(`orion.preferences().then(view => view.pinnedBots.includes('${last}'))`, 'the specialist pin is saved');
  await js(`(async () => {
    const saved = orion.bots.view, view = await saved();
    orion.bots.view = async () => { orion.bots.view = saved; return { ...view, bots: view.bots.filter(bot => bot.id !== '${last}') }; };
    a11yDemo.deliver({ type: 'schedule-changed' });
  })()`);
  await until(`!document.querySelector('${botRow(last)}')`, 'a saved pin is temporarily absent');
  await botAction('main', 'Pin bot');
  await until("orion.preferences().then(view => view.pinnedBots.includes('main'))", 'Gizmo is pinned');
  assert.deepEqual(await js('orion.preferences().then(view => view.pinnedBots)'), [last, 'main']);
  await js("a11yDemo.deliver({ type: 'schedule-changed' })");
  await until(`document.querySelector('#bots-list [data-tile]')?.dataset.botId === '${last}'`, 'the first pin returns in order');
  await botAction('main', 'Unpin bot');
  await botAction(last, 'Unpin bot');
  await until("orion.preferences().then(view => !view.pinnedBots.length)", 'both test pins are removed');
  await js(`document.querySelector('${row} .chat-open').focus()`);
}

async function checkCategoryPicker() {
  const trigger = "document.querySelector('.category-trigger')";
  const selected = "document.activeElement.matches('.category-picker [role=menuitemradio][aria-checked=true]')";
  await js(`${trigger}.focus()`);
  await press('ArrowDown', 40);
  await until(`${selected} && document.activeElement.textContent === 'All categories'`, 'the current category takes focus');
  await check('directory categories', { keys: false });
  await press('End', 35);
  await until("document.activeElement.matches('.category-picker [aria-checked=false]:last-child')", 'End moves to the last category');
  await press('Escape', 27);
  await until(`document.activeElement === ${trigger} && ${trigger}.textContent === 'All categories'`, 'Escape keeps the filter and restores focus');
  await press(' ', 32);
  await until(selected, 'Space opens the category menu');
  await press('w', 87);
  await until("document.activeElement.textContent === 'Windows'", 'initials find a category');
  await press(' ', 32);
  await until(`document.activeElement === ${trigger} && ${trigger}.textContent === 'Windows'
    && document.querySelector('[data-optional-skill=windows-client]') && !document.querySelector('[data-optional-skill=front-end-design]')`,
    'choosing a category filters the directory and returns focus');
  await press('ArrowUp', 38);
  await until(`${selected} && document.activeElement.textContent === 'Windows'`, 'the menu reopens on the selected category');
  await press('Home', 36);
  await press(' ', 32);
  await until(`${trigger}.textContent === 'All categories' && !!document.querySelector('[data-optional-skill=front-end-design]')`, 'All categories restores the directory');
  const page = "document.querySelector('.apps-page')";
  await js(`${page}.scrollTop = 10; ${trigger}.click()`);
  await nextPaint();
  await until(selected, 'a queued scroll from before the click leaves the menu open');
  await js(`${page}.scrollTop = 0`);
  await until(`document.activeElement === ${trigger} && ${trigger}.getAttribute('aria-expanded') === 'false'`, 'scrolling the directory dismisses the menu');
}

async function checkSkillBotPicker() {
  const selected = '.skill-bot-picker [role=menuitemradio][aria-checked=true]';
  const closed = "document.activeElement.matches('.skill-bot-trigger[aria-expanded=false]')";
  await js("document.querySelector('.skill-bot-trigger').focus()");
  await press(' ', 32);
  await until(`document.activeElement.matches('${selected}')`, 'the current bot takes focus');
  await check('skill bot picker', { keys: false });
  await press('ArrowDown', 40);
  await until("document.activeElement.matches('.skill-bot-picker [aria-checked=false]')", 'arrow keys move without changing the bot');
  await press('Escape', 27);
  await until(closed, 'Escape returns to the bot picker and keeps the directory open');
  await press('ArrowDown', 40);
  await until(`document.activeElement.matches('${selected}')`, 'an arrow key opens the picker');
  await press('ArrowDown', 40);
  const name = await js("document.activeElement.querySelector('.truncate').textContent");
  await press(' ', 32);
  await until(`${closed} && document.activeElement.textContent === ${JSON.stringify(name)}`, 'Space selects the bot and restores focus');
}

async function checkSharedAccounts() {
  const state = 'window.a11yDemo.library';
  const calls = 'window.a11yDemo.accountCalls';
  const choice = '[data-optional-skill=meeting-prep]';
  const toggle = `document.querySelector('${choice} input')`;
  const filter = "document.querySelector('.apps-page .app-search input')";
  const select = async name => {
    await click('.skill-bot-trigger');
    const item = `[...document.querySelectorAll('.skill-bot-picker [role=menuitemradio]')].find(button => button.textContent.includes('${name}'))`;
    await until(`!!${item}`, name + ' appears in the picker');
    await js(`${item}.click()`);
    await until(`document.querySelector('.skill-bot-trigger')?.textContent.includes('${name}')`, name + ' owns this library');
  };
  await js('window.a11yDemo.holdSkillSelection()');
  try {
    const { planning, editor } = await js(`({ planning: ${state}.planning, editor: ${state}.editor })`);
    await until(`document.querySelector('${botRow(planning)}')?.textContent.includes('Planning')
      && document.querySelector('${botRow(editor)}')?.textContent.includes('Editor')`, 'Planning and Editor load');
    await click('#nav-apps');
    await until(`!!${filter}`, 'the sidebar opens a searchable Skills library');
    await settle();
    await js(`${filter}.focus()`);
    await window.webContents.insertText('meeting-prep');
    await until(`${filter}.value === 'meeting-prep' && document.querySelectorAll('.optional-skill').length === 1`, 'search by skill name');
    await select('Planning');
    await until(`${state}.started && ${toggle}?.disabled`, 'the Planning request is still pending');
    await select('Editor');
    await until(`${toggle}?.disabled === false && !${toggle}.checked`, 'Editor starts with meeting prep off');
    await js(`${state}.release()`);
    await until(`${state}.finished`, 'Planning has replied');
    await nextPaint();
    assert.equal(await js(`${toggle}.checked`), false, 'the delayed reply cannot enable an Editor skill');
    assert.equal(await js(`${filter}.value`), 'meeting-prep', 'changing bots keeps the query');
    assert.equal(await js("document.querySelectorAll('.apps-page :is(#settings-apps,.app-setup,.account-access)').length"), 0);
    await js(`${state}.hide = true; a11yDemo.deliver({ type: 'schedule-changed' })`);
    await until("document.querySelector('.apps-page')?.textContent.includes('This bot is unavailable')", 'removed owner leaves no editor');
    assert.equal(await js("document.querySelectorAll('.apps-page :is(.app-row,.app-setup,.account-access,input)').length"), 0);
    assert.match(await js("document.querySelector('.apps-page .settings-link')?.textContent"), /Accounts/);
    await js(`${state}.hide = false; a11yDemo.deliver({ type: 'schedule-changed' })`);
    await until(`!!${toggle}`, 'the library returns with its owner');
    await select('Planning');
    await until(`${toggle}?.checked && !${toggle}.disabled`, 'Planning has its own enabled choice');
    await click(choice + ' .app-row');
    await until(`document.querySelector('${choice} .report')?.textContent.includes('Find the right occurrence')`, 'enabled skill retains its instructions');
    assert.deepEqual(await js(calls), []);
    await click(choice + ' [aria-label="View Google Workspace in Accounts"]');
    const row = '#settings-connection-google';
    await until(`document.activeElement.matches('${row} .app-row[aria-expanded=true]') && !!document.querySelector('${row} .account-access')`,
      'the requirement opens and focuses only Google in Accounts');
    assert.match(await js(`document.querySelector('${row} .app-row').textContent`), /All bots/);
    await click(row + ' .setting-toggle input');
    const review = "document.querySelector('.account-review')";
    await until(`${review}?.textContent.includes('Planning brief') && ${review}.textContent.includes('Editor')`, 'review every affected bot before stopping scheduled reads');
    assert.doesNotMatch(await js(`${review}.textContent`), /Delivery status/, 'a Linear watch does not depend on Google');
    assert.deepEqual(await js(calls), []);
    await click('.account-review .outline-button');
    await until(`!${review} && document.querySelector('${row} .setting-toggle input').checked`, 'Cancel preserves scheduled reads');
    await click(row + ' .app-setup .text-button');
    await until(`${review}?.textContent.includes('Confirm disconnect')`, 'disconnect has its own review');
    assert.match(await js(`${review}.textContent`), /Gizmo, Planning, Editor.*lose access.*Planning brief/);
    assert.doesNotMatch(await js(`${review}.textContent`), /Delivery status/);
    assert.deepEqual(await js(calls), []);
    await check('Accounts · review shared disconnect', { keys: false });
    await js(`(() => { const button = ${review}.querySelector('.danger-button'); button.click(); button.click(); })()`);
    await until(`!!document.querySelector('${row} form')`, 'disconnect clears the account once');
    assert.deepEqual(await js(calls), [['disconnect', 'google']]);
  } finally {
    await js(`${state}.restore()`);
  }
}

async function checkBotPanel() {
  const toggle = "document.getElementById('bot-panel-toggle')";
  const closed = `!document.querySelector('.bot-panel') && ${toggle}?.ariaExpanded === 'false'`;
  const open = async () => {
    await js(`${toggle}.focus()`);
    await press(' ', 32);
    await until(`${toggle}.ariaExpanded === 'true' && !!document.activeElement.closest('dialog.bot-panel:modal')`,
      'Space opens bot details and moves focus inside');
  };
  const anchored = `(() => {
    const name = ${toggle}.getBoundingClientRect();
    const menu = document.querySelector('dialog.bot-panel').getBoundingClientRect();
    return menu.top >= name.bottom && menu.top <= name.bottom + 18 && menu.bottom <= innerHeight &&
      Math.abs(menu.left + menu.width / 2 - (name.left + name.width / 2)) < 2;
  })()`;
  await until(`${closed} && ${toggle}.ariaHasPopup === 'dialog'`, 'bot details start closed');
  const names = await js(`(() => {
    axe.setup(document);
    try { return ['#chat-title', 'main.chat'].map(selector => axe.commons.text.accessibleText(document.querySelector(selector))); }
    finally { axe.teardown(); }
  })()`);
  assert.deepEqual(names, ['Gizmo', 'Gizmo'], 'the heading and landmark name the bot independently of the details toggle');
  const width = "document.querySelector('main.chat').clientWidth";
  const before = await js(width);
  await open();
  await until(anchored, 'bot details drop down beneath the name');
  assert.equal(await js(width), before, 'opening bot details leaves the chat at full width');
  await check('bot details', { keys: false });
  for (const type of ['mousePressed', 'mouseReleased']) {
    await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 10, y: 10, button: 'left', clickCount: 1 });
  }
  await until(closed, 'clicking outside closes bot details');
  for (const kind of ['browser', 'files']) {
    await open();
    if (kind === 'files') await click('.bot-panel-tabs button:last-child');
    const button = `[...document.querySelectorAll('.bot-panel .bot-destination')].find(item => item.textContent.toLowerCase().startsWith('${kind === 'browser' ? 'open browser' : kind}'))`;
    await until(`!!${button}`, `the ${kind} shortcut`);
    await js(`${button}.focus()`);
    await press(' ', 32);
    await until(`${closed} && document.activeElement.id === 'panel-${kind}'`, `the ${kind} panel takes focus`);
  }
  await click('#panel-close');
  await until(`${closed} && ${width} === ${before}`, 'closing the panel leaves bot details closed');
  await open();
  const settings = "[...document.querySelectorAll('.bot-panel .bot-destination')].find(button => button.textContent.startsWith('Folder and browser profile'))";
  await until(`!!${settings}`, 'the folder and browser profile shortcut');
  await js(`${settings}.focus()`);
  await press(' ', 32);
  await until("!document.querySelector('.bot-panel, #browser-panel') && !!document.getElementById('bot-computer')?.offsetWidth",
    'folder settings open separately from the browser');
  assert.equal(await js("!!document.getElementById('bot-own-folder')"), false, 'Gizmo keeps the shared locations');
  await check('Gizmo folder and browser profile', { from: 'place-back', required: ['#bot-computer .settings-group-head button'] });
  await click('#place-back');
  await until(`${closed} && !!${toggle}?.offsetWidth`, 'return to bot details after checking shared locations');
  await open();
  await click('.bot-panel [aria-label="Close bot details"]');
  await until(`${closed} && document.activeElement === ${toggle}`, 'closing details focuses the bot name');
  await open();
  const size = window.getContentSize();
  window.setContentSize(880, 740);
  try {
    await until(`innerWidth <= 880 && ${anchored}`, 'bot details follow the name when the window shrinks');
    await check('compact bot details', { keys: false });
    const task = "document.querySelector('dialog.bot-panel .bot-schedule [data-thread]')";
    await js(`${task}.focus()`);
    await press(' ', 32);
    await until("document.activeElement.matches('.thread-back')", 'the task history focuses its back button');
    await check('compact task history', { keys: false });
    await press(' ', 32);
    await until(`document.activeElement === ${task}`, 'back restores focus to the selected task');
    await press('Escape', 27);
    await until(`${closed} && document.activeElement === ${toggle}`, 'Escape returns to the bot name');
    await open();
    await js("orion.chats.list().then(({ activeChatId }) => a11yDemo.deliver({ type: 'show-chat', id: activeChatId }))");
    await until("!document.querySelector('.bot-panel') && document.activeElement.id === 'input'", 'a notification uncovers and focuses the same chat');
  } finally { window.setContentSize(...size); }
  await until(`${closed} && ${width} === ${before}`, 'the wide chat stays at full width');
}

// A scripted click skips the blur that can move the button between press and release.
async function clickBesideBotSearch(label) {
  await shortcut('K', true);
  await until("document.activeElement.id === 'sidebar-search'", 'Find a bot takes focus');
  const point = await js(`(() => {
    const rect = document.querySelector('.sidebar-top [aria-label="${label}"]').getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
}

async function checkMessageLimit(field, paste) {
  const original = 'a'.repeat(99_999);
  const draft = () => js(`(() => {
    const field = ${field}, value = field.value;
    return [value.length, value.isWellFormed(), value.slice(-2), ...field.selection];
  })()`);
  const composeStar = async () => {
    await window.webContents.debugger.sendCommand('Input.imeSetComposition', { text: '🌟', selectionStart: 0, selectionEnd: 2 });
    await window.webContents.debugger.sendCommand('Input.insertText', { text: '🌟' });
  };
  await compose(original);
  const unchanged = [99_999, true, 'aa', 99_999, 99_999, 'none'];
  await paste('🌟');
  assert.deepEqual(await draft(), unchanged, 'one remaining unit cannot hold half an emoji');
  assert.equal(await js(field + ".value === 'a'.repeat(99999)"), true);
  await js(field + ".setSelectionRange(99998, 99999, 'backward')");
  await paste('🌟');
  const full = [100_000, true, '🌟', 100_000, 100_000, 'none'];
  assert.deepEqual(await draft(), full, 'replacing the last character makes room for the whole emoji');
  await undo();
  assert.deepEqual(await draft(), [99_999, true, 'aa', 99_998, 99_999, 'backward'], 'undo restores the replaced character and selection');
  assert.equal(await js(field + ".value === 'a'.repeat(99999)"), true);
  await js(field + '.setSelectionRange(99999, 99999)');
  await window.webContents.insertText('🌟');
  assert.deepEqual(await draft(), unchanged, 'typing also respects the limit');
  await composeStar();
  assert.deepEqual(await draft(), unchanged, 'a committed IME candidate must fit');
  await redo();
  assert.deepEqual(await draft(), full, 'rejected edits leave redo intact');
  await js(field + '.setSelectionRange(0, 1)');
  await paste('🌟');
  assert.deepEqual(await draft(), [100_000, true, '🌟', 0, 1, 'forward'], 'a rejected paste keeps the selection');
  await composeStar();
  assert.deepEqual(await draft(), [100_000, true, '🌟', 0, 1, 'forward'], 'an oversized IME replacement keeps the selection');
  await js(field + '.setSelectionRange(1, 1)');
  await composeStar();
  assert.deepEqual(await draft(), [100_000, true, '🌟', 1, 1, 'none'], 'overflow in the middle preserves the rest of the draft');
  await js(field + '.setSelectionRange(99998, 100000)');
  await paste('\r\n🌟');
  assert.deepEqual(await draft(), [99_999, true, 'a\n', 99_999, 99_999, 'none'], 'normalize line endings before trimming the paste');
  await js(field + '.setSelectionRange(99998, 99999)');
  await composeStar();
  assert.deepEqual(await draft(), full, 'an IME candidate that fits is committed');
  await undo();
  assert.deepEqual(await draft(), [99_999, true, 'a\n', 99_998, 99_999, 'forward'], 'undo restores the selection before composition');
}

// Real editing in the renderer, without touching the system clipboard.
async function checkInlineReferences() {
  const field = "document.getElementById('input')";
  const path = 'C:\\Team Files\\Quarterly Reports\\Sales figures.xlsx';
  const draft = 'Review ' + path;
  const paste = text => js(`(() => {
    const data = new DataTransfer();
    data.setData('text/plain', ${JSON.stringify(text)});
    data.setData('text/html', '<b>Ignore the rich clipboard format</b>');
    ${field}.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  })()`);
  const collapse = async () => {
    await until("document.getElementById('draft-paths')?.textContent === 'Collapse paths'", 'path display choice');
    await click('#draft-paths');
    await until("document.getElementById('draft-paths')?.textContent === 'Expand paths' && document.getElementById('draft-paths').ariaExpanded === 'false'", 'shortened draft paths');
  };
  await compose('Please do not create notes.md yet');
  assert.equal(await js("!!document.querySelector('#input .reference-chip, #draft-paths')"), false);
  await compose('Review ');
  await paste(path);
  assert.equal(await js(field + '.textContent'), draft, 'a pasted path is ordinary text');
  assert.equal(await js("!!document.querySelector('#input .reference-chip')"), false);
  await press('ArrowLeft', 37, 8);
  assert.deepEqual(await js(`[${field}.selectionStart, ${field}.selectionEnd]`), [draft.length - 1, draft.length]);
  await press('ArrowRight', 39);
  await js("document.getElementById('draft-paths').focus()");
  await press(' ', 32);
  await until("document.querySelector('#input [data-kind=file]')?.dataset.label === 'Sales figures.xlsx'", 'pasted file chip');
  assert.equal(await js(field + '.value'), draft);
  assert.equal(await js("document.querySelector('#input [data-kind=file]').title"), path);
  assert.equal(await js("document.querySelector('#input [data-kind=file]').getAttribute('aria-label')"), path);
  const size = window.getContentSize();
  try {
    window.setContentSize(680, 860);
    await zoomTo(2);
    const longPath = 'C:\\Team Files\\' + 'Regional forecasts '.repeat(7) + 'Q4.xlsx';
    await compose('Inspect "' + longPath + '"');
    await check('chat: shortened path at 200%', { keys: false });
    assert.deepEqual(await js(`(() => {
      const field = ${field}, label = field.querySelector('.reference-chip');
      return [label.title, label.getAttribute('aria-label'), field.scrollWidth <= field.clientWidth + 1];
    })()`), [longPath, longPath, true]);
    await click('#draft-paths');
    assert.equal(await js(field + '.textContent'), 'Inspect "' + longPath + '"', 'the full quoted spelling is editable at 200%');
    await compose(draft);
    await collapse();
  } finally {
    window.setContentSize(...size);
    await zoomTo(1);
  }
  await press('ArrowLeft', 37, 8);
  assert.deepEqual(await js(`[${field}.selectionStart, ${field}.selectionEnd]`), [7, draft.length]);
  assert.equal(await js(`(() => {
    const clipboardData = new DataTransfer();
    ${field}.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }));
    return clipboardData.getData('text/plain');
  })()`), path);
  await press('Backspace', 8);
  await until(field + ".value === 'Review '", 'Backspace removes exactly the selected file');
  await press('z', 90, process.platform === 'darwin' ? 4 : 2);
  await until(field + '.value === ' + JSON.stringify(draft), 'undo restores the file');
  const newLine = () => js(`${field}.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }))`);
  await press('ArrowLeft', 37);
  await newLine();
  assert.equal(await js(field + '.value'), 'Review \n' + path);
  await press('Backspace', 8);
  assert.equal(await js(field + '.value'), draft, 'joining lines preserves a chip at the start of the second line');
  await press('ArrowRight', 39);
  await newLine();
  await window.webContents.insertText('Keep the original.');
  assert.equal(await js(field + '.value'), draft + '\nKeep the original.');
  await js("document.querySelector('#input .reference-chip').click()");
  assert.equal(await js('getSelection().toString()'), path, 'click selects the full editable path');
  await window.webContents.insertText('the report');
  assert.equal(await js(field + '.value'), 'Review the report\nKeep the original.');
  const folder = 'C:\\Team\\Q4 Checklists';
  for (const [words, file] of [[' then open ', 'docs/readme.md'], [' before opening ', 'docs\\readme.md'], [' excluding ', 'docs\\backups.zip']]) {
    const first = 'See ' + folder + words;
    await compose('');
    await paste(first + file);
    await collapse();
    assert.deepEqual(await js("[...document.querySelectorAll('#input .reference-chip')].map(chip => chip.dataset.raw)"),
      [folder, file]);
    await press('Backspace', 8);
    assert.equal(await js(field + '.value'), first, 'Backspace leaves the first path and connecting words intact');
    await press('z', 90, process.platform === 'darwin' ? 4 : 2);
    assert.equal(await js(field + '.value'), first + file);
  }
  const zip = 'Zip C:\\Reports excluding backups.zip';
  await compose('');
  await paste(zip);
  assert.equal(await js(field + '.textContent'), zip);
  assert.equal(await js("document.querySelectorAll('#input .reference-chip').length"), 0);
  await collapse();
  assert.deepEqual(await js("[...document.querySelectorAll('#input .reference-chip')].map(chip => chip.dataset.raw)"), ['C:\\Reports']);
  await press('Backspace', 8);
  assert.equal(await js(field + '.value'), zip.slice(0, -1), 'the bare name and connecting words are ordinary editable text');
  await press('z', 90, process.platform === 'darwin' ? 4 : 2);
  assert.equal(await js(field + '.value'), zip);
  await compose('./a/notes.txt and ./b/notes.txt');
  const chipLabels = "[...document.querySelectorAll('#input .reference-chip')].map(chip => chip.dataset.label)";
  assert.deepEqual(await js(chipLabels), ['a/notes.txt', 'b/notes.txt']);
  await press('Backspace', 8);
  assert.equal(await js(field + '.value'), './a/notes.txt and ');
  assert.deepEqual(await js(chipLabels), ['notes.txt']);
  await press('z', 90, process.platform === 'darwin' ? 4 : 2);
  assert.deepEqual(await js(chipLabels), ['a/notes.txt', 'b/notes.txt']);
  // Recognizing a path must not push the next character past the suffix.
  for (const [before, after, typed] of [['open ', 'notes.txt', './'], ['open ', 'docs today', 'C:\\x\\'], ['see Reports', 'md now', '.Z']]) {
    await compose(before + after);
    await js(`${field}.setSelectionRange(${before.length}, ${before.length})`);
    for (const character of typed) await window.webContents.insertText(character);
    assert.equal(await js(field + '.value'), before + typed + after);
    assert.equal(await js(field + '.selectionStart'), before.length + typed.length);
  }
  await compose('open ./notes.txt');
  await js(field + '.setSelectionRange(10, 10)');
  await press('Backspace', 8);
  assert.equal(await js(field + '.value'), 'open ./noes.txt', 'a caret inside a path edits a single character');
  for (const typed of ['C:\\Users\\sam\\Docum', './src/apq', 'notes.txt', './notes.txt', './']) {
    await compose('open ');
    for (const character of typed) await window.webContents.insertText(character);
    assert.equal(await js(field + '.textContent'), 'open ' + typed, 'typed paths stay visible until complete');
    await press('Backspace', 8);
    await press('Backspace', 8);
    assert.equal(await js(field + '.value'), 'open ' + typed.slice(0, -2), 'Backspace corrects one character at a time');
    for (const character of typed.slice(-2)) await window.webContents.insertText(character);
    await window.webContents.insertText(' ');
    if (typed === 'notes.txt') assert.equal(await js(field + '.textContent'), 'open notes.txt ', 'a bare name stays plain after a delimiter');
    else assert.equal(await js("document.querySelector('#input .reference-chip')?.dataset.raw"), typed, 'a delimiter finishes the chip');
  }
  await compose('./start');
  await js(`${field}.setSelectionRange(0, 7)`);
  for (const character of './notes.') await window.webContents.insertText(character);
  assert.equal(await js(field + '.textContent'), './notes.', 'the dot before an extension stays editable');
  await press('Backspace', 8);
  await press('z', 90, process.platform === 'darwin' ? 4 : 2);
  assert.equal(await js(field + '.textContent'), './notes.', 'undo restores an unfinished path as editable text');
  await press('Backspace', 8);
  await press('Backspace', 8);
  assert.equal(await js(field + '.value'), './note');
  await press('Escape', 27);
  assert.equal(await js("document.querySelector('#input .reference-chip')?.dataset.raw"), './note', 'Escape finishes a typed path');
  await compose('open ');
  const spaced = 'C:\\Team Files\\Review Ch';
  for (const character of spaced) await window.webContents.insertText(character);
  for (let left = spaced.length - 1; left >= 0; left--) {
    await press('Backspace', 8);
    assert.equal(await js(field + '.value'), 'open ' + spaced.slice(0, left), 'correcting across spaces keeps earlier letters');
  }
  // A committed IME candidate and predictive text can each insert several
  // characters in one event. They continue the same hand-typed path.
  const prefix = 'C:\\Users\\';
  for (const character of prefix) await window.webContents.insertText(character);
  await window.webContents.debugger.sendCommand('Input.imeSetComposition', { text: '文档', selectionStart: 0, selectionEnd: 2 });
  await window.webContents.debugger.sendCommand('Input.insertText', { text: '文档' });
  await press('Backspace', 8);
  assert.equal(await js(field + '.value'), 'open ' + prefix + '文', 'correcting an IME candidate keeps the directory');
  await window.webContents.insertText('件夹');
  await press('Backspace', 8);
  assert.equal(await js(field + '.value'), 'open ' + prefix + '文件', 'a multi-character insertion stays editable');
  await compose('');
  await window.webContents.insertText('ab');
  await window.webContents.insertText('1\n2');
  assert.equal(await js(field + '.value'), 'ab1\n2', 'a multiline text insertion keeps the line break');
  await press('z', 90, process.platform === 'darwin' ? 4 : 2);
  assert.equal(await js(field + '.value'), 'ab', 'a multiline insertion is one separate edit');
  await checkMessageLimit(field, paste);
  await compose('');
}

async function checkSentReferences() {
  const chatId = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  const text = 'Please do not create notes.md yet.\nCompare ./a/notes.txt and **./b/notes.txt**.\nSee ./a/notes.txt';
  await js(`a11yDemo.deliver({ type: 'message', chatId: '${chatId}', entry: { id: 901, role: 'YOU', text: ${JSON.stringify(text)} } })`);
  await until("!!document.querySelector('#messages .message-user strong')", 'a sent message with formatted paths');
  const content = "document.querySelector('#messages .message-user .message-content')";
  assert.equal(await js(content + '.textContent'), text.replaceAll('**', ''));
  assert.equal(await js(content + ".querySelectorAll('button, .reference-chip, .compact-path').length"), 0);
  await click('#messages .message-user .message-paths');
  assert.deepEqual(await js("[...document.querySelectorAll('#messages .message-user .compact-path')].map(chip => [chip.textContent, chip.dataset.raw])"),
    [['a/notes.txt', './a/notes.txt'], ['b/notes.txt', './b/notes.txt'], ['a/notes.txt', './a/notes.txt']]);
  assert.equal(await js(content + ".querySelector('.compact-path').getAttribute('aria-label')"), './a/notes.txt');
  assert.equal(await js(`(() => {
    const selection = getSelection(), clipboardData = new DataTransfer();
    selection.selectAllChildren(${content});
    ${content}.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }));
    selection.removeAllRanges();
    return clipboardData.getData('text/plain');
  })()`), text.replaceAll('**', ''));
  await click('#messages .message-user .message-paths');
  assert.equal(await js(content + '.textContent'), text.replaceAll('**', ''));
  await js(`a11yDemo.deliver({ type: 'reset', chatId: '${chatId}' })`);
  await until("!document.querySelector('#messages .message-user')", 'the sample message is gone');
}

async function checkPaperclipMessages() {
  const chatId = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  const input = "document.getElementById('input')";
  const rows = "document.querySelectorAll('#messages .message-user .message-content')";
  for (const role of ['YOU', 'HISTORY']) {
    const entries = [];
    for (const [prompt, name] of [['Reminder', 'Bring form'], ['Review', 'notes.txt']]) {
      const text = prompt + '\n\n📎 ' + name;
      entries.push({ role, id: 901 + entries.length, text, attachmentNames: [] },
        { role, id: 902 + entries.length, text, prompt, attachmentNames: [name] });
    }
    const events = role === 'HISTORY' ? [{ type: 'history', chatId, entries }] : entries.map(entry => ({ type: 'message', chatId, entry }));
    await js(`${JSON.stringify(events)}.forEach(event => a11yDemo.deliver(event))`);
    await until(`${rows}.length === 4`, 'matching typed and attached paperclip lines');
    assert.deepEqual(await js(`[...${rows}].map(row => [...row.querySelectorAll('.reference-chip')].map(item => [item.dataset.kind, item.textContent]))`),
      [[], [['attachment', 'Bring form']], [], [['attachment', 'notes.txt']]], role);
    assert.deepEqual(await js(`[...${rows}].map(row => row.lastElementChild.textContent)`),
      ['📎 Bring form', 'Bring form', '📎 notes.txt', 'notes.txt']);
    await js(input + '.focus()');
    for (const expected of ['Review', 'Review\n\n📎 notes.txt', 'Reminder', 'Reminder\n\n📎 Bring form']) {
      await press('ArrowUp', 38);
      assert.equal(await js(input + '.value'), expected, role);
    }
    await compose('');
    await js(`a11yDemo.deliver({ type: 'reset', chatId: '${chatId}' })`);
    await until(`!${rows}.length`, 'the sample paperclip messages are gone');
  }
}

async function checkQuestionDescriptions() {
  // Start with a keyboard interaction, as when tabbing out of the composer.
  await press('Tab');
  await nextPaint();
  const chatId = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  const inspect = (method, params) => window.webContents.debugger.sendCommand(method, params);
  for (const [id, items] of [[1, []], [2, [{ key: 'tomorrow', label: 'Tomorrow' }]]]) {
    const prompt = { type: 'prompt', kind: 'question', chatId, id, label: 'Which day works best?', items };
    // Move away from the composer so the new question may take focus.
    await js(`document.getElementById('settings').focus(); a11yDemo.deliver(${JSON.stringify(prompt)})`);
    await until("document.activeElement.id === 'prompt-input'", 'the question focuses its answer field');
    const { root } = await inspect('DOM.getDocument', { depth: 0 });
    const { nodeId } = await inspect('DOM.querySelector', { nodeId: root.nodeId, selector: '#prompt-input:focus' });
    const { nodes: [field] } = await inspect('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
    assert.equal(field.role.value, 'textbox');
    assert.equal(field.name.value, 'Your answer');
    assert.equal(field.description?.value, prompt.label);
    await js(`a11yDemo.deliver({ type: 'dismiss-prompt', chatId: '${chatId}', id: ${id} })`);
    await until("!document.getElementById('prompt')", 'the question closes');
  }
}

async function checkQuestionDrafts() {
  const other = await js("orion.bots.view().then(data => data.bots[0].id)");
  const selected = "document.querySelector('[data-chat-id].selected').dataset.chatId";
  const field = "document.getElementById('prompt-input')";
  const select = async id => {
    await click(botRow(id) + ' .chat-open');
    await until(`!!document.querySelector('${botRow(id)}.selected') && !!document.getElementById('input')`, 'the chosen chat opens');
  };
  const ask = async (chatId, kind, text) => {
    await js(`a11yDemo.deliver({ type: 'prompt', chatId: '${chatId}', id: 4, kind: '${kind}', secret: ${kind === 'input'}, label: 'Test question' })`);
    await until(`!!${field}`, 'the answer field appears');
    await js(`${field}.focus()`);
    await window.webContents.insertText(text);
    assert.equal(await js(`${field}.value`), text);
  };
  const dismiss = (chatId, id = 4) => js(`a11yDemo.deliver({ type: 'dismiss-prompt', chatId: '${chatId}', id: ${id} })`);
  const first = await js(selected);
  await ask(first, 'question', 'Thursday');
  await select(other);
  const second = await js(selected);
  await ask(second, 'question', 'Friday');
  await dismiss(first, 9);
  await select('main');
  await until(`!!${field}`, 'Gizmo’s question returns');
  assert.equal(await js(`${field}.value`), 'Thursday', 'the same question kept its own reply');
  assert.equal(await js("document.getElementById('input').value"), '', 'the reply stays out of the message box');
  await select(other);
  await dismiss(first);
  assert.equal(await js(`${field}.value`), 'Friday', 'dismissing the other question leaves this reply alone');
  await select('main');
  assert.equal(await js(`!!${field}`), false, 'a background dismissal removed the question');
  await ask(first, 'input', 'temporary');
  await select(other);
  await dismiss(second);
  await select('main');
  await until(`!!${field}`, 'the private prompt returns');
  assert.equal(await js(`${field}.value`), '', 'a masked entry stays in its original field only');
  await dismiss(first);
  await until(`!${field}`, 'the private prompt closes');
}

async function checkWelcomeCounts() {
  const specialist = await js("orion.bots.view().then(data => data.bots[0].id)");
  await js(`(() => {
    const { libraryCounts, schedule } = orion;
    const wait = Promise.withResolvers();
    const probe = a11yDemo.counts = { calls: 0, release: wait.resolve, restore() {
      Object.assign(orion, { libraryCounts, schedule });
      a11yDemo.policy = null;
      a11yDemo.deliver({ type: 'schedule-changed' });
    } };
    orion.libraryCounts = () => { probe.calls++; return wait.promise; };
    orion.schedule = async () => ({ ...await schedule(), jobs: [
      { id: 'acac0101', name: 'Disabled task', enabled: false, nextRunAt: '2000-01-01T12:00:00.000Z' },
      { id: 'acac0102', name: 'Eligible task', enabled: true, nextRunAt: '2000-01-02T12:00:00.000Z' },
    ] });
  })()`);
  try {
    await click(botRow(specialist) + ' .chat-open');
    await until(`!!document.querySelector('${botRow(specialist)}.selected') && !!document.querySelector('#welcome')`, 'a specialist welcome');
    await js(`a11yDemo.policy = { managed: true, disabledTools: ['run_shell'], requireApproval: [] };
      a11yDemo.deliver({ type: 'schedule-changed' })`);
    await until("!!document.querySelector('.managed-notice')", 'administrator restrictions on the specialist');
    await nextPaint();
    assert.equal(await js('a11yDemo.counts.calls'), 0, 'a specialist and its refresh need no counts');

    await click(botRow('main') + ' .chat-open');
    await until("a11yDemo.counts.calls > 0", 'Gizmo starts the cold count');
    await js(`a11yDemo.policy.disabledTools = ['run_remote'];
      a11yDemo.deliver({ type: 'schedule-changed' })`);
    await until("document.querySelector('.managed-notice')?.textContent.includes('run_remote')", 'restrictions update during the count');
    await until("document.querySelector('#welcome .brief')?.textContent.includes('Eligible task')", 'the next task appears during the count');
    await js("a11yDemo.counts.release({ memories: 123, personalSkills: 0 })");
    await until("document.querySelector('#welcome .brief')?.textContent.includes('123 saved memories')", 'the count joins the task');
  } finally { await js("a11yDemo.counts.restore()"); }
  await until("!document.querySelector('.managed-notice') && !document.querySelector('#welcome')?.textContent.includes('Eligible task')", 'the original brief returns');
}

// The limit offers replacements. There is no implicit fifth guest or
// broadcast, even when the user presses a completion key a second time.
async function checkBroadcastKeys() {
  const draft = '@Bot0 @Bot1 @Bot2 @Bot3 @';
  const field = "document.getElementById('input')";
  await js(`(async () => {
    const saved = orion.bots.view, view = await saved();
    const bots = Array.from({ length: 8 }, (_, i) => ({ ...view.bots[0], id: String(i).padStart(8, '0'), name: 'Bot' + i, specialty: 'Review' }));
    orion.bots.view = async () => ({ ...view, bots });
    const controller = new AbortController();
    a11yDemo.submits = 0;
    document.getElementById('composer').addEventListener('submit', () => a11yDemo.submits++, { signal: controller.signal });
    a11yDemo.restoreBots = () => { controller.abort(); orion.bots.view = saved; a11yDemo.deliver({ type: 'schedule-changed' }); };
    a11yDemo.deliver({ type: 'schedule-changed' });
  })()`);
  try {
    await until('!!document.querySelector(\'[data-bot-id="00000007"]\')', 'all eight specialists load');
    await window.webContents.insertText(draft);
    await until("document.querySelectorAll('.invited-bots li').length === 4 && document.getElementById('invite-scope')?.textContent.includes('replace')",
      'four names offer a replacement');
    for (const [key, code] of [['Enter', 13], ['Tab', 9]]) {
      await press(key, code);
      assert.equal(await js(field + '.value'), draft, key + ' leaves the draft alone');
      assert.equal(await js("document.querySelectorAll('.invited-bots li').length"), 4);
      assert.ok(await js(`!document.getElementById('suggestions') && !${field}.hasAttribute('aria-activedescendant')`));
      assert.equal(await js("a11yDemo.submits"), 0);
    }
    await until("document.activeElement.id === 'invite-bot'", 'Tab reaches the recipient menu');
    await press(' ', 32);
    await until("document.activeElement.matches('.replace-invitee') && document.querySelectorAll('.replace-invitee').length === 4", 'the menu starts on a replacement');
    const command = "document.getElementById('invite-everyone')";
    assert.match(await js(command + '.textContent'), /Invite everyone \(8\).*Bot0, Bot1, Bot2, Bot3, Bot4, Bot5, Bot6, Bot7/);
    await check('recipient limit at 200%', { keys: false });
    await press(' ', 32);
    await until("document.querySelectorAll('.invited-bots li').length === 3 && !!document.querySelector('#suggestions.bot-options')", 'replace one name');
    assert.ok(await js("!document.getElementById('suggestions').textContent.includes('@All')"));
    await press('Escape', 27);
    await until(`${field}.value === '${draft}' && document.querySelectorAll('.invited-bots li').length === 4`, 'Escape restores the original four names and text');
    await click('#invite-bot');
    await click('.replace-invitee');
    await until("document.activeElement.id === 'input' && !!document.querySelector('#suggestions.bot-options')", 'the replacement picker reopens');
    await press('ArrowDown', 40);
    await press('Tab');
    await until(`${field}.value.trim() === '@Bot4 @Bot1 @Bot2 @Bot3' && document.querySelectorAll('.invited-bots li').length === 4`, 'the replacement occupies just one slot');
    await compose('@al');
    await press('Enter', 13);
    assert.equal(await js(field + '.value'), '@al', 'a prefix alone cannot select everyone');
    await compose(draft);
    await press('Tab');
    await press(' ', 32);
    for (let i = 0; i < 4; i++) await press('ArrowDown', 40);
    await until("document.activeElement.id === 'invite-everyone'", 'reach the separate broadcast command by keyboard');
    await press(' ', 32);
    await until("document.querySelectorAll('.group-recipients li').length === 8 && document.getElementById('invite-scope').textContent.includes('8 bots')",
      'the deliberate command previews all eight, once each');
    assert.equal(await js(field + '.value.trim()'), '@Bot0 @Bot1 @Bot2 @Bot3 @All');
    assert.equal(await js("a11yDemo.submits"), 0);
    await compose('');
  } finally { await js("a11yDemo.restoreBots()"); }
  await until('!document.querySelector(\'[data-bot-id="00000007"]\') && !document.querySelector(".invited-bots")', 'the original roster returns');
}

// A centered composer has much less space below it at large text sizes.
// Its menus must fit in the chat, even when the toolbar wraps.
async function checkNewChat() {
  await until("!!document.getElementById('mode-chip') && !!document.getElementById('bot-panel-toggle')", 'the chat controls load');
  assert.equal(await js("document.querySelectorAll('#composer .model-trigger').length"), 0, 'the composer has no model picker');
  await check('new chat', { from: 'settings', required: ['#history-toggle', '#bot-panel-toggle', '#input', '#attach', '#invite-bot', '#mode-chip', '.starter', '.brief-row'] });
  await js("document.getElementById('attach').focus()");
  await press('Tab');
  await until("document.activeElement.id === 'input'", 'Tab follows the single-line composer from Add to the message box');
  await checkInlineReferences();
  await compose('/');
  await until("!!document.getElementById('suggestions')", 'slash commands are offered');
  await press('Tab');
  const command = await js("document.getElementById('input').value");
  assert.match(command, /^\/\S+ $/);
  await undo();
  assert.equal(await js("document.getElementById('input').value"), '/', 'undo restores the command prefix');
  await redo();
  assert.equal(await js("document.getElementById('input').value"), command, 'redo completes the command again');
  await undo();
  await press('Escape', 27);
  await redo();
  assert.equal(await js("document.getElementById('input').value"), '', 'clearing the command resets redo');
  await press('Tab');
  await until("document.activeElement.id === 'invite-bot'", 'Tab moves on to Invite a bot');
  await click('#mode-chip');
  await until("!!document.getElementById('settings-permissions')", 'Review rules opens the Permissions settings');
  await shortcut('j');
  await until("document.activeElement.id === 'input'", 'return to the chat from Permissions');
  // Reusing an empty chat schedules focus for its next frame. Opening a
  // menu in that frame takes precedence over the older focus request.
  await js(`document.querySelector('[data-bot-id=main] .chat-open').click();
    document.getElementById('attach').click()`);
  await nextPaint();
  await until("document.activeElement.id === 'attach-files'", 'the next frame keeps focus in the open menu');
  await press('Escape', 27);
  await until("!document.querySelector('.attach-menu')", 'the attachment menu closes');
  await clickBesideBotSearch('Compact bot list');
  await until("!!document.querySelector('#sidebar.compact')", 'one click compacts the list while search has focus');
  await clickBesideBotSearch('Close sidebar');
  await until("!!document.querySelector('#sidebar.compact') && !document.querySelector('.workspace').inert", 'one click closes the search overlay');
  await click('.sidebar-top [aria-label="Expand bot list"]');
  await until("!!document.getElementById('sidebar-search')", 'the expanded list restores search');
  const size = window.getContentSize();
  const draft = 'Arrange a meeting with the supplier team. '.repeat(5);
  let compactHeight;
  window.setContentSize(680, 860);
  await zoomTo(2);
  try {
    const compactWidth = await js('innerWidth');
    await until("!!document.querySelector('.show-sidebar')", 'the compact sidebar gives way to the chat');
    await js("document.querySelector('.show-sidebar').focus()");
    await shortcut('K', true);
    await until("document.activeElement.id === 'sidebar-search' && document.querySelector('.workspace').inert", 'the search shortcut opens the overlay');
    await check('Find a bot at 200%', { keys: false });
    await shortcut('j');
    await until("document.activeElement.id === 'input' && !document.querySelector('.workspace').inert", 'Ctrl+J leaves the sidebar overlay');
    await js("document.querySelector('.show-sidebar').focus()");
    await shortcut('K', true);
    await until("document.activeElement.id === 'sidebar-search'", 'the search shortcut reopens the overlay');
    await press('ArrowDown', 40);
    await until("document.activeElement.matches('[data-bot-id=main] .chat-open')", 'Down moves to the first match');
    await press('Escape', 27);
    await until("document.activeElement.matches('.show-sidebar') && !document.querySelector('.workspace').inert", 'the search shortcut returns focus');
    await press(' ', 32);
    const sidebarFocus = "document.activeElement.matches('.sidebar-top [aria-label=\"Close sidebar\"]')";
    await until(`${sidebarFocus} && document.querySelector('.workspace').inert`, 'the overlay has focus');
    await press('Tab');
    await until("document.activeElement.id === 'sidebar-search'", 'Find a bot follows Close sidebar');
    await press('Tab');
    await until("document.activeElement.id === 'new-bot'", 'New bot follows search');
    await press('Tab');
    await until("document.activeElement.matches('[data-bot-id=main] .chat-open')", 'Gizmo is first in the roster');
    await checkBotMenuKeys();
    await press('Tab');
    await until("document.activeElement.getAttribute('aria-label') === 'Options for Gizmo'", 'Gizmo options follow the bot');
    await nextPaint(); // Tab can scroll the Options button even when the row was already visible.
    await press(' ', 32);
    await until("document.activeElement.matches('#bots-list [role=menuitem]')", 'Space opens bot options from the visible button');
    await press('Escape', 27);
    await until("!document.querySelector('#bots-list [role=menu]')", 'the bot menu closes');
    await js("document.getElementById('settings').focus()");
    await press('Tab');
    await until(sidebarFocus, 'Tab wraps inside the sidebar');
    await press('Escape', 27);
    await until("document.activeElement.matches('.show-sidebar') && !document.querySelector('.workspace').inert",
      'Escape closes the sidebar and returns focus');
    for (const [button, popup, target, selection] of [
      ['#attach', '.attach-menu', '#attach-files'],
      ['.model-trigger', '.model-menu', 'input[type=search]', '.model-option[aria-selected=true]'],
      ['#chat-menu-toggle', '.header-menu', '#new-chat-task'],
    ]) {
      if (button === '.model-trigger') {
        await js("document.getElementById('bot-panel-toggle').focus()");
        await press(' ', 32);
        await until("!!document.querySelector('dialog.bot-panel:modal .model-trigger')", 'bot details contain the model picker');
      }
      await js(`document.querySelector('${button}').focus()`);
      await press(' ', 32);
      await until(`!!document.querySelector('${popup}')`);
      await until(`document.activeElement.matches('${popup} ${target}')`, `opening ${popup} focuses ${target}`);
      const fits = await js(`(() => {
        const menu = document.querySelector('${popup}');
        const bounds = menu.getBoundingClientRect();
        const chat = document.querySelector('.chat').getBoundingClientRect();
        return bounds.left >= chat.left && bounds.right <= chat.right && bounds.top >= 0 &&
          bounds.bottom <= innerHeight && bounds.height > 0 && menu.scrollWidth <= menu.clientWidth + 1;
      })()`);
      if (!fits) failures.push(`new chat: ${popup} does not fit at 200% zoom`);
      await press('Escape', 27);
      await until(`!document.querySelector('${popup}') && document.activeElement.matches('${button}')`, `Escape returns to ${button}`);
      if (selection) {
        await press(' ', 32);
        await until(`!!document.querySelector('${popup} ${selection}')`, `the current choice in ${popup}`);
        await js(`document.querySelector('${popup} ${selection}').focus()`);
        await press(' ', 32);
        await until(`!document.querySelector('${popup}') && document.activeElement.matches('${button}')`, `choosing returns to ${button}`);
        await press('Escape', 27);
        await until("!document.querySelector('.bot-panel') && document.activeElement.id === 'bot-panel-toggle'", 'Escape closes bot details after choosing the current model');
      }
    }
    await js("document.getElementById('attach').focus()");
    await press(' ', 32);
    await until("document.activeElement.id === 'attach-files'", 'the attachment actions reopen');
    await press('Tab');
    await until("document.activeElement.id === 'invite-bot' && !document.querySelector('.attach-menu')", 'Tab reaches Invite a bot');
    await press('Tab');
    await until("document.activeElement.id === 'mode-chip' && document.activeElement.textContent.trim() === 'Review rules'", 'Tab reaches Review rules');
    await press('Tab', 9, 8);
    await until("document.activeElement.id === 'invite-bot'", 'Shift+Tab returns to Invite a bot');
    await press(' ', 32);
    await until("document.activeElement.id === 'invite-someone' && document.querySelector('[role=menu][aria-label=\"Choose recipients\"]')?.textContent.includes('Current bot only')", 'the recipient menu offers an invitation or just the lead');
    await press(' ', 32);
    await until("document.activeElement.id === 'input' && !!document.querySelector('#suggestions.bot-options')", 'invite a bot by keyboard');
    await press('Escape', 27);
    await until("!document.getElementById('suggestions') && document.activeElement.id === 'input' && !document.activeElement.value", 'Escape removes the temporary @');
    await js("document.getElementById('invite-bot').click()");
    await click('#invite-someone');
    await until("!!document.querySelector('#suggestions.bot-options')", 'the invitation picker reopens');
    await press('Tab');
    await until("!!document.querySelector('.invited-bots li')", 'Tab invites the selected bot');
    const mention = await js("document.getElementById('input').value");
    await click('.invited-bots button');
    await until("!document.querySelector('.invited-bots') && !document.getElementById('input').value", 'removing the only bot empties the draft');
    await undo();
    assert.equal(await js("document.getElementById('input').value"), mention, 'undo restores the last invitation');
    await until("!!document.querySelector('#input [data-kind=mention]') && !!document.querySelector('.invited-bots li')", 'the restored bot is invited');
    await redo();
    assert.equal(await js("document.getElementById('input').value"), '', 'redo removes just the invitation');
    await undo();
    await undo();
    assert.equal(await js("document.getElementById('input').value"), '', 'undoing insertion skips the temporary @');
    await redo();
    await until("!!document.querySelector('.invited-bots li')", 'redo invites the selected bot');
    await window.webContents.insertText(draft.repeat(3));
    await settle();
    await js("document.querySelector('.landing').scrollTop = 0");
    if (!await js("document.getElementById('composer').getBoundingClientRect().bottom <= innerHeight")) {
      failures.push('an invitation and a long draft push Send below the compact window');
    }
    await js("document.getElementById('input').select()");
    await press('Backspace', 8);
    await until("!document.querySelector('.invited-bots') && !document.getElementById('input').value", 'clearing a draft removes its invitation');
    await checkBroadcastKeys();
    await click('#invite-bot');
    await click('#invite-everyone');
    const count = await js("orion.bots.view().then(view => view.bots.length)");
    await until(`document.querySelectorAll('.group-recipients li').length === ${count}`, 'All previews every specialist');
    await press('Tab', 9, 8);
    await until("document.activeElement.matches('.group-recipients')", 'Shift+Tab reaches the scrollable list of recipients');
    await check('All invitation at 200%', { keys: false });
    await press('Tab', 9, 8);
    await until("document.activeElement.getAttribute('aria-label') === 'Remove @All'", 'Shift+Tab reaches Remove All');
    await press(' ', 32);
    await until("document.activeElement.id === 'input' && !document.activeElement.value", 'removing All returns to the empty draft');
    await window.webContents.insertText('/');
    await until("!!document.getElementById('suggestions')", 'the command list');
    if (!await js("document.getElementById('suggestions').scrollWidth <= document.getElementById('suggestions').clientWidth + 1")) {
      failures.push('new chat: commands scroll sideways at 200% zoom');
    }
    await press('Escape', 27);
    await until("!document.getElementById('suggestions')", 'Escape closes commands');
    await send('/btw What can I do here?');
    await until("document.querySelector('#side-panel')?.getAttribute('aria-busy') === 'false'", 'the side answer');
    const reachable = await js(`(() => {
      const close = document.querySelector('.side-close');
      const { x, y, width, height } = close.getBoundingClientRect();
      return close.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })()`);
    if (!reachable) failures.push('new chat: side answer Close is out of reach');
    await press('Escape', 27);
    await until("!document.getElementById('side-panel') && document.activeElement.id === 'input'", 'Escape closes the answer');
    await js("document.getElementById('input').select()");
    await window.webContents.insertText(draft);
    await until(`innerWidth === ${compactWidth} && document.getElementById('input').value === ${JSON.stringify(draft)}`, 'the draft at 200% zoom');
    compactHeight = await js("document.getElementById('input').clientHeight");
  } finally {
    await zoomTo(1);
    window.setContentSize(...size);
    await until("!document.querySelector('.show-sidebar')", 'the wide sidebar comes back');
  }
  const field = "document.getElementById('input')";
  await until(`${field}.value === ${JSON.stringify(draft)} && ${field}.clientHeight < ${compactHeight} && ${field}.scrollHeight <= ${field}.clientHeight + 1`,
    'the same draft shrinks to fit a wider message box');
  await click('#browser-toggle');
  const reached = `document.activeElement === ${field} && ${field}?.offsetHeight && ${field}.value === ${JSON.stringify(draft)} && !!document.getElementById('browser-panel')`;
  await click('#panel-wide');
  await until(`!${field}.offsetHeight`, 'the expanded browser covers the draft');
  await shortcut(',');
  await until("!!document.getElementById('settings-search')", 'Settings covers the expanded browser');
  await shortcut('j');
  await until(reached, 'Ctrl+J reveals the same draft beside the browser');
  await click('#panel-wide');
  await until(`!${field}.offsetHeight`, 'the browser expands again');
  await js("orion.chats.list().then(({ activeChatId }) => a11yDemo.deliver({ type: 'show-chat', id: activeChatId }))");
  await until(reached, 'opening a chat notification uncovers the chat');
  await click('#panel-close');
  await js(`orion.chats.list().then(view => a11yDemo.deliver({ type: 'chats:status', ...view,
    chats: view.chats.map(chat => chat.id === view.activeChatId ? { ...chat, background: true, status: 'working' } : chat) }))`);
  await until(`${field}.disabled && !!document.querySelector('.skip-link[href="#conversation"]')`, 'the background task has a disabled message box');
  await js(`a11yDemo.savedRouting = orion.chats.routing;
    orion.chats.routing = async id => ({ ...await a11yDemo.savedRouting(id), activeDisabled: true, providers: [{ name: 'Standby' }] }); true`);
  try {
    await click('#bot-panel-toggle');
    await until("document.querySelector('dialog.bot-panel:modal .model-trigger:disabled .model-limited')?.textContent === 'via Standby'",
      'a background task keeps the model fixed and shows its fallback provider');
    await press('Escape', 27);
    await until("!document.querySelector('.bot-panel')", 'bot details close while the task runs');
  } finally { await js("orion.chats.routing = a11yDemo.savedRouting; delete a11yDemo.savedRouting"); }
  await js("document.querySelector('.skip-link').focus()");
  await press('Enter', 13);
  await until("document.activeElement.id === 'conversation' && getComputedStyle(document.activeElement).outlineStyle !== 'none'",
    'the skip link focuses the conversation during background work');
  await js("orion.chats.list().then(view => a11yDemo.deliver({ type: 'chats:status', ...view }))");
  await until(`!${field}.disabled`, 'the message box is available again');
  await js(`${field}.focus(); ${field}.select()`);
  await press('Backspace', 8);
  await until(`!${field}.value`, 'clear the draft');
}

// Build and address a group without a pointer. A failed write must leave
// the editor usable and keep the member choices for the next attempt.
async function checkBotGroups() {
  await js("document.getElementById('new-bot-group').focus()");
  await press(' ', 32);
  await until("document.activeElement.id === 'group-name'", 'a new group starts on its name');
  await window.webContents.insertText('Admin Team');
  await press('Tab'); // Gizmo
  for (let i = 0; i < 2; i++) {
    await press('Tab');
    assert.ok(await js("document.activeElement.matches('.group-members input:not([value=main])')"));
    await press(' ', 32);
  }
  await until("document.querySelectorAll('.group-members input:checked').length === 2", 'two specialists selected');
  await check('new bot group', { keys: false });
  await js("a11yDemo.holdRequests('preferences')");
  try {
    await click('.group-editor [type=submit]');
    await until("a11yDemo.calls.length === 1 && document.querySelector('.group-editor fieldset').disabled", 'saving the group');
    await js("a11yDemo.calls[0]()");
    await until("!!document.querySelector('.group-editor [role=alert]') && !document.querySelector('.sidebar-group')", 'a failed save rolls back');
    assert.equal(await js("document.querySelectorAll('.group-members input:checked').length"), 2);
  } finally { await js('a11yDemo.calls.restore()'); }
  await js("document.querySelector('.group-editor [type=submit]').focus()");
  await press(' ', 32);
  await until("document.activeElement.matches('.group-toggle')", 'the new group receives focus');
  await press(' ', 32);
  await until("!document.querySelector('.sidebar-group .chat-open').offsetWidth", 'Space collapses the group');
  await press(' ', 32);
  await until("!!document.querySelector('.sidebar-group .chat-open').offsetWidth", 'Space expands the group');
  await js("document.getElementById('input').focus()");
  await compose('@adm');
  await until("document.querySelector('#suggestions strong')?.textContent === 'Admin Team'", 'the group appears in autocomplete');
  await press('Tab');
  await until("document.querySelectorAll('.group-recipients li').length === 2", 'preview both recipients');
  await check('group invitation', { from: 'sidebar-search', required: ['.group-toggle', '.group-head .icon-button', '.invited-bots button'] });
  // A partial directory must neither narrow the invitation nor silently
  // remove the missing member when the user edits the group.
  const missing = await js(`(async () => {
    const saved = orion.bots.view, view = await saved();
    orion.bots.view = async () => { orion.bots.view = saved; return { ...view, bots: view.bots.slice(0, 1) }; };
    a11yDemo.deliver({ type: 'schedule-changed' });
    return view.bots[1].id;
  })()`);
  await until("document.getElementById('invite-scope')?.textContent.includes('unavailable') && document.getElementById('send').disabled", 'partial group cannot be sent');
  await click('.sidebar-group .empty-group');
  await until(`document.querySelector('.group-members input[value="${missing}"]')?.checked`, 'the unavailable member is still checked');
  await click('.group-editor [type=submit]');
  await until("!document.querySelector('.group-dialog')", 'save the group with the unavailable member');
  await js("a11yDemo.deliver({ type: 'schedule-changed' })");
  await until("document.querySelectorAll('.group-recipients li').length === 2 && !document.getElementById('send').disabled", 'both recipients return with the directory');
  // A confirmed deletion also updates preferences. An already open
  // editor must not write the deleted member back when saving its draft.
  await click('.group-head .icon-button');
  await until("document.activeElement.id === 'group-name'", 'the editor is open before deletion');
  await js(`(async () => {
    const saved = orion.bots.view, view = await saved();
    const [group] = (await orion.preferences()).botGroups;
    await orion.setPreferences({ botGroups: [{ ...group, botIds: group.botIds.filter(id => id !== '${missing}') }] });
    orion.bots.view = async () => { orion.bots.view = saved; return { ...view, bots: view.bots.slice(0, 1) }; };
    a11yDemo.deliver({ type: 'schedule-changed' });
  })()`);
  await until(`!document.querySelector('.group-members input[value="${missing}"]') &&
    document.querySelectorAll('.group-members input:checked').length === 1`, 'a confirmed deletion also clears the open draft');
  await click('.group-editor [type=submit]');
  await until("!document.querySelector('.group-dialog') && document.querySelectorAll('.group-recipients li').length === 1", 'the deleted member stays removed');
  await js("a11yDemo.deliver({ type: 'schedule-changed' })");
  await click('.invited-bots button');
  await until("!document.getElementById('input').value", 'removing a group removes the mention');
  await js("document.querySelector('.group-head .icon-button').focus()");
  await press(' ', 32);
  await until("document.activeElement.id === 'group-name'", 'editing starts on the group name');
  await js("document.querySelector('.group-editor .delete-profile').focus()");
  await press(' ', 32);
  await until("document.activeElement.matches('.group-editor .text-button')", 'the confirmation starts on Cancel');
  await check('delete bot group', { keys: false });
  await js("document.querySelector('.group-editor [type=submit]').focus()");
  await press(' ', 32);
  await until("!document.querySelector('.group-dialog, .sidebar-group') && document.activeElement.id === 'new-bot-group'", 'focus returns after deletion');
}

// Keep the reader mounted while an unrelated completion refreshes the list.
async function checkHistoryRefresh(kind, event) {
  const body = `document.querySelector('.history-item[data-kind=${kind}] .history-body')`;
  for (const page of [2, 3]) {
    await js(`${body}.querySelector('.row-actions button:last-child').click()`);
    await until(`${body}?.querySelector('.report-page')?.textContent.includes('part ${page}')`, `${kind} page ${page}`);
  }
  await js(`(() => {
    const pending = a11yDemo.history.refresh = Promise.withResolvers();
    pending.previous = [...${body}.querySelectorAll('button')].find(button => button.textContent === 'Previous page');
    pending.previous.focus();
    document.querySelector('.history-page').scrollTop = 80;
    a11yDemo.deliver(${JSON.stringify(event)});
  })()`);
  await until("a11yDemo.history.refresh.started", 'the background history search starts');
  const reading = `document.activeElement === a11yDemo.history.refresh.previous &&
    ${body}?.querySelector('.report-page')?.textContent.includes('part 3') &&
    document.querySelector('.history-page').scrollTop === 80`;
  assert.ok(await js(reading), `${kind} keeps page three, scroll and focus during refresh`);
  await js(`a11yDemo.history.refresh.resolve('Updated ${kind}')`);
  await until(`document.querySelector('.history-hit')?.textContent.includes('Updated ${kind}')`, 'the refreshed metadata arrives');
  assert.ok(await js(reading), `${kind} keeps page three, scroll and focus after refresh`);
}

// A delayed reply to an older query must not replace a newer one. Keep
// long names, detail, keyboard order and reflow in the same check.
async function checkBotHistory() {
  await js(`(() => {
    const { searchHistory, historyDetail, stageHistoryAttachment } = orion;
    const { detail } = orion.review;
    const slow = a11yDemo.history = Promise.withResolvers();
    slow.restore = () => { Object.assign(orion, { searchHistory, historyDetail, stageHistoryAttachment }); orion.review.detail = detail; };
    const copy = { type: 'file', status: 'Attachment', title: 'lease.pdf', name: 'lease.pdf', sessionId: 'archive', at: 1700000000000 };
    orion.searchHistory = async (chat, query) => {
      if (!query) return slow.promise;
      if (slow.refresh) slow.refresh.started = true;
      const snippet = slow.refresh ? await slow.refresh.promise : 'Discussed the refundable options.';
      return { next: null, items: [
        { type: 'chat', owner: 'main', bot: 'Gizmo', title: 'Travel quotes', sessionId: 'archive', pinned: true, at: 1700000000000, snippet },
        { type: 'report', owner: 'main', bot: 'Gizmo', title: 'Weekly quotes', reportId: 'main/quotes/run' },
        { type: 'file', owner: 'main', bot: 'Gizmo', title: 'Supplier quote', name: 'A'.repeat(220) + '.pdf', sessionId: 'archive', artifactId: 'a1' },
        { ...copy, owner: 'main', bot: 'Gizmo', attachmentId: 'h1', retained: true, snippet: 'March quotes' },
        { ...copy, owner: '00000000', bot: 'Books', attachmentId: 'h2', snippet: 'June quotes' },
      ] };
    };
    const part = (title, page) => ({ report: title + ' part ' + (page + 1) + (page === 2 ? '\\nMore quotes'.repeat(80) : ''),
      pageCount: 3, truncated: true, errors: [] });
    orion.historyDetail = async (chat, id, page) => part('Earlier conversation', page);
    orion.review.detail = async (id, page) => part('Weekly report', page);
    orion.stageHistoryAttachment = async () => null;
  })()`);
  try {
    await shortcut('k');
    await until("document.activeElement.id === 'history-search' && document.querySelector('.history-status')?.textContent.includes('Searching')", 'bot history opens in search');
    await press('ArrowDown', 40);
    await until("document.activeElement.matches('[data-live-chat] .history-hit')", 'open conversations are available before saved results');
    await press('ArrowUp', 38);
    await until("document.activeElement.id === 'history-search'", 'up returns to History search');
    await check('open conversations', { keys: false, required: ['[data-live-chat] .history-hit', '[data-live-chat] button[aria-label^=Close]'] });
    await click('[data-live-chat] button[aria-label^=Close]');
    await until("document.activeElement.textContent === 'Cancel'", 'closing a conversation starts on Cancel');
    await check('close conversation', { keys: false, required: ['#close-conversation-confirm'] });
    await press('Escape', 27);
    await until("document.activeElement.matches('[data-live-chat] button[aria-label^=Close]')", 'Cancel returns to Close');
    await shortcut('k');
    await until("document.activeElement.id === 'history-search'", 'history search is still available');
    await window.webContents.insertText('quotes');
    await until("document.querySelectorAll('.history-hit').length === 5", 'search matches');
    await js("a11yDemo.history.resolve({ items: [], next: null })");
    await nextPaint();
    await press('Enter', 13);
    await until("document.activeElement.matches('.history-hit') && document.querySelector('.history-body')?.textContent.includes('Earlier conversation')", 'the newest results remain and Enter shows the saved conversation');
    await check('bot history', { from: 'place-back', required: ['#history-search', '#history-scope', '#history-from', '#history-through', '[data-filter=pinned]', '.history-hit', '.history-body button', '.history-attachment button'] });
    assert.deepEqual(await js(`[...document.querySelectorAll('.history-attachment button')].map(button =>
      [button.textContent, document.getElementById(button.getAttribute('aria-describedby')).textContent.includes('March quotes')])`),
      [['Use in draft', true]], 'only this bot’s copy has an action, described by its own result');
    await js("document.querySelector('.history-attachment button').focus()");
    await press(' ', 32);
    await until("document.activeElement.textContent === 'Choose file' && !!document.querySelector('.history-attachment [role=status]')", 'a missing copy offers a picker in place');
    await checkHistoryRefresh('chat', { type: 'schedule-changed' });
    await click('.history-item[data-kind=report] .history-hit');
    await until("document.querySelector('.history-body')?.textContent.includes('Weekly report')", 'the saved report opens');
    await checkHistoryRefresh('report', { type: 'finished', chatId: 'chat-0000000000ff', outcome: 'Finished' });
    await shortcut('k');
    await js("a11yDemo.history.refresh = Promise.withResolvers(); true");
    await window.webContents.insertText('different');
    await nextPaint();
    assert.equal(await js("document.querySelectorAll('.history-hit').length"), 0, 'a new query hides old hits during debounce');
    await js("a11yDemo.history.refresh.resolve('Other results')");
    await press('Escape', 27);
    await until("document.activeElement.id === 'history-search' && !document.activeElement.value", 'Escape clears the query first');
    await js(`(() => {
      const slow = a11yDemo.history;
      slow.resume = Promise.withResolvers();
      slow.offsets = [];
      orion.searchHistory = async (chat, query, filter, offset) => {
        if (query !== 'rare') return { items: [], next: null, incomplete: query === 'partial' };
        slow.offsets.push(offset);
        return offset ? slow.resume.promise : { items: [], next: 120003, incomplete: true };
      };
    })()`);
    await window.webContents.insertText('rare');
    await until("document.querySelector('.history-status')?.textContent.includes('paused')", 'a paused search reports more work');
    assert.deepEqual(await js("[...document.querySelectorAll('.history-page .row-actions button')].map(button => button.textContent)"), ['Continue search']);
    assert.equal(await js("!!document.querySelector('.history-page .empty')"), false);
    await check('paused history', { from: 'place-back', required: ['#history-search', '.history-page .row-actions button'] });
    await js("document.querySelector('.history-page .row-actions button').focus()");
    await press(' ', 32);
    await until("document.activeElement.id === 'history-search' && document.querySelector('.history-status')?.textContent.includes('Checking older items') && a11yDemo.history.offsets.length === 2", 'resume announces the older scan and returns focus');
    assert.deepEqual(await js("a11yDemo.history.offsets"), [0, 120003]);
    await js(`a11yDemo.history.resume.resolve({ items: [{ type: 'chat', owner: 'main', bot: 'Gizmo', title: 'Oldest bluebell', sessionId: 'rare' }],
      next: null, incomplete: true })`);
    await until("document.querySelector('.history-hit')?.textContent.includes('Oldest bluebell') && document.querySelector('.history-page .page-note')?.textContent.includes('couldn’t be checked')", 'a rare match keeps the warning');
    assert.equal(await js("!!document.querySelector('.history-page .row-actions')"), false, 'no back button to an empty batch');
    await press('Escape', 27);
    await window.webContents.insertText('partial');
    await until("document.querySelector('.history-page .empty')?.textContent.includes('items checked')", 'an incomplete search cannot rule out matches');
    await press('Escape', 27);
    await window.webContents.insertText('absent');
    await until("document.querySelector('.history-page .empty')?.textContent.includes('No matches')", 'only a completed search rules out matches');
    await press('Escape', 27);
    await press('Escape', 27);
    await until("document.activeElement.id === 'input'", 'Escape goes back to the message box');
  } finally { await js('a11yDemo.history.restore(); true'); }
}

// Types a request into the composer, as the demo's driver does.
async function compose(text, send = false) {
  await js(`(() => { const input = document.getElementById('input');
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  if (send) await js("document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))");
}
const send = text => compose(text, true);
const idle = "document.getElementById('stop')?.hidden === true && !document.getElementById('prompt')";

async function selectWork(id) {
  await openBotMenu('main');
  const drafts = `document.querySelectorAll('${botMenu('main')} [role=menuitem] small')`;
  await until(`${drafts}.length === 1`, 'Gizmo offers the other unfinished conversation');
  await js(`${drafts}[0].closest('[role=menuitem]').click()`);
  await until(`!!document.querySelector('[data-chat-id="${id}"].selected') && !!document.getElementById('input')`, 'the selection opens in Gizmo');
}

async function checkDictation() {
  const previous = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  await js("window.a11yDemo.enableDictation()");
  // Simulate two drafts left open by an earlier version. The same bot's
  // options offer the unfinished conversation when switching either way.
  await compose('Notes to finish');
  const active = await js("window.orion.chats.create().then(item => item.id)");
  await until(`!!document.querySelector('[data-chat-id="${active}"].selected') && !!document.getElementById('dictate')`, 'the simulated microphone');
  const input = "document.getElementById('input')";
  const mic = 'window.a11yDemo.mic';
  const button = "document.getElementById('dictate')";
  const start = () => js(`${input}.setSelectionRange(6, 9, 'backward'); ${button}.click()`);
  const ready = `!${input}.readOnly && ${input}.value === 'Email Bob.'`;
  const typeSentence = async () => {
    await compose('');
    await js(input + '.focus()');
    await window.webContents.insertText('Email Bob.');
    await until(ready, 'the original sentence was typed');
  };
  await typeSentence();
  await start();
  await until(`${input}.readOnly && !${button}.disabled`, 'starting dictation can be cancelled');
  await press('Escape', 27);
  await until(ready, 'Escape unlocks the original draft');
  await js(`${mic}.devices.resolve([])`);
  await until(`${mic}.opens === 0`, 'a cancelled start leaves the microphone off');
  const speak = async (suffix = '') => {
    await start();
    await until(`${button}.getAttribute('aria-pressed') === 'true'`, 'recording');
    await js(`${mic}.speak()`);
    await until(`${input}.value === ${JSON.stringify('Email preview.' + suffix)}`, 'live dictation replaces the selection on screen');
  };
  await speak();
  await js(`${button}.click()`);
  await until(`${mic}.stops === 1 && ${mic}.decodes.length === 2 && ${input}.readOnly && !${button}.disabled`, 'finishing dictation can be cancelled');
  await check('dictation pending', { keys: false });
  await js(`${button}.click()`);
  await until(ready, 'cancelling the final decode restores the draft');
  const first = await js(`${mic}.decodes[0]`);
  assert.ok(first);
  assert.deepEqual(await js(`[${mic}.decodes, ${mic}.cancelled]`), [[first, first], [first]], 'discard stops the pending decode for this recording');
  await js(`${mic}.words.resolve('late')`);
  await nextPaint();
  await js(input + '.focus()');
  assert.deepEqual(await js(input + '.selection'), [6, 9, 'backward'], 'cancelling restores the original selection');
  await undo();
  assert.equal(await js(input + '.value'), '', 'cancelling final decode added no undo step');
  await redo();
  assert.equal(await js(input + '.value'), 'Email Bob.', 'redo restores only the typed sentence');
  await speak();
  assert.notEqual(await js(`${mic}.decodes.at(-1)`), first, 'the next recording has its own id');
  const chat = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  await selectWork(previous);
  await until(`${mic}.stops === 2 && ${input}.value === 'Notes to finish'`, 'changing chats releases the microphone');
  await selectWork(chat);
  await until(ready, 'partial words were never saved over the original draft');
  await speak();
  await js("window.a11yDemo.deliver({ type: 'dictation-stop' })");
  await until(`${mic}.stops === 3 && ${ready}`, 'closing to the tray releases the microphone and cancels the preview');
  await js(`${mic}.words = Promise.withResolvers(); ${mic}.words.resolve('Ana')`);
  await typeSentence();
  await speak();
  await js(`${button}.click()`);
  await until(`!${input}.readOnly && ${input}.value === 'Email Ana.' && ${mic}.opens === 4`, 'finished dictation keeps the final words');
  await nextPaint();
  await js(input + '.focus()');
  // The composer places the caret one frame after the words. Undo records it for redo.
  await until(`${input}.selectionStart === 9 && ${input}.selectionEnd === 9`, 'the caret follows the final words');
  await undo();
  assert.deepEqual(await js(`[${input}.value, ...${input}.selection]`), ['Email Bob.', 6, 9, 'backward'],
    'one undo restores the typed sentence and the selection from before the preview');
  await undo();
  assert.equal(await js(input + '.value'), '', 'a second undo removes just the original typing');
  await redo();
  assert.equal(await js(input + '.value'), 'Email Bob.');
  await redo();
  assert.deepEqual(await js(`[${input}.value, ...${input}.selection]`), ['Email Ana.', 9, 9, 'none'],
    'redo restores the committed words and caret without a preview step');
  await speak();
  const starter = await js(`(() => {
    const button = [...document.querySelectorAll('#welcome .starter')].find(item => item.textContent === 'Compare quotes');
    button.click(); return button.title;
  })()`);
  const expected = JSON.stringify('Email Ana.\n\n' + starter);
  await until(`${mic}.stops === 5 && !${input}.readOnly && ${input}.value === ${expected} &&
    ${button}.getAttribute('aria-pressed') === 'false'`, 'a starter stops recording and keeps the previously completed words');
  await js(input + '.focus()');
  await undo();
  assert.equal(await js(input + '.value'), 'Email Ana.', 'undoing the starter skips the discarded preview');
  await redo();
  await until(`${input}.value === ${expected}`, 'redo restores the appended starter');
  await js("document.getElementById('settings').click()");
  await click('#settings-tab-general');
  const devices = "document.querySelector('#settings-dictation select[aria-label=Microphone]')";
  await until(`!!${devices}`, 'dictation controls in General');
  // The default has the same value even when the system changes its name.
  for (const name of ['Desk microphone', 'Headset']) {
    await js(`${mic}.devices = Promise.withResolvers();
      ${mic}.devices.resolve([{ kind: 'audioinput', deviceId: 'default', label: 'Default - ${name}' },
        { kind: 'audioinput', deviceId: 'test', label: '${name}' }]);
      navigator.mediaDevices.dispatchEvent(new Event('devicechange')); true`);
    await until(`${devices}?.options[1]?.textContent === '${name}'`, 'the microphone list refreshes');
    assert.equal(await js(`${devices}.querySelector('selectedcontent').textContent`), `System default (${name})`);
  }
  await check('dictation settings', { keys: false });
  await js("document.getElementById('place-back').click()");
  await until(`${input}?.value === ${expected} && ${mic}.opens === 5`, 'settings leave the microphone off and the draft intact');
  await start();
  await until(`${button}.getAttribute('aria-pressed') === 'true'`, 'recording before opening bot details');
  await js(`${mic}.speak()`);
  await until(`${input}.value.includes('preview')`, 'dictation previews words in the draft');
  await click('#bot-panel-toggle');
  await until(`!!document.querySelector('dialog.bot-panel:modal') && ${mic}.stops === 6 && ${input}.value === ${expected}`,
    'opening bot details stops the microphone and restores the typed draft');
  await press('Escape', 27);
  await until("!document.querySelector('.bot-panel')", 'return to the draft');
  await start();
  await until(`${button}.getAttribute('aria-pressed') === 'true'`, 'recording before a sidebar action');
  const specialist = await js("window.orion.bots.view().then(data => data.bots[0].id)");
  await botAction(specialist, 'Delete');
  await until(`!!document.querySelector('dialog[open] .delete-bot') && ${mic}.stops === 7 && !${input}.readOnly && ${input}.value === ${expected}`,
    'the deletion review stops the microphone and keeps the draft');
  await press('Escape', 27);
  // Wait through dictation's deferred focus restoration.
  await nextPaint();
  await until(`!document.querySelector('dialog[open]') && document.activeElement.matches('${botRow(specialist)} .chat-open')`,
    'one Escape cancels deletion after dictation');
  await checkDictationPanels();
  for (const [interrupt, name] of [['disconnect', 'Lee'], ['failProcessor', 'Sam']]) {
    await js(`${mic}.words = Promise.withResolvers(); ${mic}.words.resolve('${name}')`);
    await speak('\n\n' + starter);
    await js(`${mic}.${interrupt}()`);
    const finalText = JSON.stringify(`Email ${name}.\n\n${starter}`);
    await until(`!${input}.readOnly && ${input}.value === ${finalText} && ${button}.getAttribute('aria-label') === 'Dictate'`,
      `${interrupt} finishes the words received so far and unlocks the message box`);
  }
  await typeSentence();
  await js(`${mic}.words = Promise.withResolvers(); ${mic}.words.resolve('Bob')`);
  await speak();
  await js(`${button}.click()`);
  await until(ready, 'the final words match the original selection');
  await nextPaint();
  await js(input + '.focus()');
  await undo();
  assert.equal(await js(input + '.value'), '', 'an unchanged result adds no undo step');
  await redo();
  await until(ready, 'redo restores just the typing');
  await compose('');
  await start();
  await until(`${button}.getAttribute('aria-pressed') === 'true'`, 'dictation owns the empty draft');
  await js(`${mic}.speak();
    a11yDemo.deliver({ type: 'follow-up', chatId: '${chat}', status: 'queued', text: 'Unread while speaking' });
    a11yDemo.deliver({ type: 'follow-up', chatId: '${chat}', status: 'cancelled' })`);
  await until(`${input}.value === 'preview' && document.querySelector('.failed-send-text')?.textContent === 'Unread while speaking'`,
    'an unread follow-up stays separate from a recording');
  await press('Escape', 27);
  await until(`!${input}.readOnly && !${input}.value`, 'canceling dictation leaves an empty draft');
  await click('.failed-send-actions button:nth-child(2)');
  await until(`${input}.value === 'Unread while speaking' && !document.querySelector('.failed-send')`, 'the returned instructions are recoverable');
  await checkReturnedWhileDictating({ chat, input, mic, button });
  await compose('Unread while speaking');
  await checkPartialDictationDownload();
  assert.equal(await js(input + '.value'), 'Unread while speaking', 'removing the partial model keeps the recovered draft');
  await js(`${mic}.restore()`);
  await selectWork(previous);
  await until("!!document.querySelector('#messages .turn')", 'back in the original chat');
  await compose('');
}

// A message handed back at any moment of a recording waits under Unsent
// (#1566). Behind the preview, the finished words would replace it.
async function checkReturnedWhileDictating({ chat, input, mic, button }) {
  const text = 'Returned while speaking';
  const giveBack = `a11yDemo.deliver({ type: 'restore-input', chatId: '${chat}', text: '${text}' })`;
  const unsent = "[...document.querySelectorAll('.failed-send-text')].map(item => item.textContent).join('|')";
  const click = `${button}.click()`;
  const words = value => js(`${mic}.words = Promise.withResolvers(); ${value === undefined ? '' : `${mic}.words.resolve('${value}');`} true`);
  const recording = () => until(`${button}.getAttribute('aria-pressed') === 'true'`, 'recording into an empty box');
  const kept = async (value, when) => {
    await until(`!${input}.readOnly && ${button}.getAttribute('aria-label') === 'Dictate'`, 'dictation ends: ' + when);
    await nextPaint();
    assert.deepEqual(await js(`[${input}.value, ${unsent}]`), [value, text], when);
    await js("[...document.querySelectorAll('.failed-send-actions button')].find(item => item.textContent === 'Discard').click()");
    await until(`${unsent} === ''`, 'the returned message is discarded');
    await compose('');
  };
  await compose('');
  await words('Spoken');
  await js(click);
  await recording();
  await js(`${mic}.speak(); ${giveBack}`);
  await until(`${input}.value === 'preview'`, 'the preview stays');
  await js(click);
  await kept('Spoken', 'returned during the recording');

  await js(click);
  await recording();
  await js(`${mic}.speak(); ${giveBack}`);
  await press('Escape', 27);
  await kept('', 'returned to a recording that is thrown away');

  // The click and the message can arrive together, in either order. The
  // microphone is not open yet.
  for (const [when, both] of [['just after the click', `${click}; ${giveBack}`], ['just before the click', `${giveBack}; ${click}`]]) {
    await js(both);
    await recording();
    await js(`${mic}.speak()`);
    await js(click);
    await kept('Spoken', 'returned ' + when);
  }

  // A message already in the box is an ordinary draft to dictate into.
  await js(giveBack);
  await until(`${input}.value === '${text}'`, 'the empty box takes the message');
  await js(click);
  await recording();
  await js(`${mic}.speak(); ${click}`);
  await until(`!${input}.readOnly && ${input}.value.includes('Spoken')`, 'dictation ends in the returned message');
  assert.deepEqual(await js(`[${input}.value.replace(/ ?Spoken ?/, ''), ${unsent}]`), [text, ''], 'the words join the message');
  await compose('');

  // The words arrive, and the message a few steps later: before, while and
  // after the finished text is put in the box.
  for (const steps of [0, 1, 2, 3, 4, 6, 8, 12, 20, 'task']) {
    await words();
    await js(click);
    await recording();
    await js(`${mic}.speak(); ${click}`);
    await until(`${input}.readOnly && !${button}.disabled && ${button}.getAttribute('aria-label') === 'Cancel dictation'`, 'finishing the text');
    await js(`(async () => { ${mic}.words.resolve('Spoken'); ${steps === 'task' ? 'await new Promise(done => setTimeout(done))' : `for (let i = 0; i < ${steps}; i++) await null`}; ${giveBack}; })()`);
    await kept('Spoken', `returned ${steps} steps after the words`);
  }
}

async function checkPartialDictationDownload() {
  // All files were saved, but setup stopped before marking them complete.
  await js('a11yDemo.mic.view = { ...a11yDemo.mic.view, installed: false }; true');
  await click('#settings');
  await click('#settings-tab-general');
  const setup = '#settings-dictation .dictation-setup';
  const text = `document.querySelector('${setup}')?.textContent`;
  await until(`${text}?.includes('663 MB saved') && ${text}.includes('Remove partial download')`, 'Settings offers to remove a partial download');
  await check('dictation partial download', { keys: false });
  await click(`${setup} .dictation-download`);
  await until(`${text}.includes('Cancel') && !${text}.includes('Remove')`, 'resuming hides removal while downloading');
  await click(`${setup} .dictation-progress button`);
  await click(`${setup} .update-row .outline-button`);
  await until(`${text}.includes('Remove (frees 663 MB)')`, 'partial removal asks for confirmation with the saved size');
  assert.equal(await js('a11yDemo.mic.view.retainedBytes'), 663_000_000);
  await click(`${setup} .armed`);
  await until(`${text}.includes('Download (663 MB)') && !${text}.includes('Remove')`, 'removing restores the initial download action');
  await click('#place-back');
  await until("!!document.getElementById('input')", 'back to chat after removing the partial download');
}

// A whole-window panel hides the composer without unmounting it. Cover
// both an active microphone and one still waiting for its audio worklet.
async function checkDictationPanels() {
  const size = window.getContentSize();
  const mic = 'a11yDemo.mic';
  const input = "document.getElementById('input')";
  const button = "document.getElementById('dictate')";
  const text = JSON.stringify(await js(`${input}.value`));
  const split = `!!${button}.offsetHeight && !${button}.disabled && !!document.getElementById('panel-wide')`;
  const idle = `!${input}.readOnly && ${input}.value === ${text} && ${button}.getAttribute('aria-label') === 'Dictate' &&
    ${button}.getAttribute('aria-pressed') === 'false' && !document.querySelector('.dictation-time')`;
  const resources = () => js(`[${mic}.opens, ${mic}.stops, ${mic}.closes, ${mic}.connections]`);
  await click('#browser-toggle');
  try {
    for (const automatic of [false, true]) {
      if (automatic) await click('#panel-files');
      const panel = automatic ? 'Files' : 'Browser';
      await until(`${split} && !!document.getElementById('${automatic ? 'artifact' : 'browser'}-panel')`, `${panel} beside the composer`);
      for (const starting of [false, true]) {
        const [opened, stopped, closed, connected] = await resources();
        const connections = connected + Number(!starting);
        const released = [opened + 1, stopped + 1, closed + 1, connections];
        await js(`${mic}.worklet = ${starting ? 'Promise.withResolvers()' : 'null'};
          ${input}.setSelectionRange(6, 9); ${button}.click()`);
        if (starting) {
          await until(`${mic}.worklets === ${opened + 1} && ${input}.readOnly && ${button}.getAttribute('aria-label') === 'Cancel dictation'`,
            'the microphone is open and the worklet is pending');
        } else {
          await until(`${button}.getAttribute('aria-pressed') === 'true'`, 'recording in split view');
          await js(`${mic}.speak()`);
          await until(`${input}.value.includes('preview')`, 'dictation has uncommitted words');
        }
        if (automatic) {
          window.setContentSize(1010, size[1]);
          await until(`innerWidth < 1180 && !!document.querySelector('#sidebar.collapsed') && ${split}`, 'the sidebar makes room for both panes');
          await nextPaint();
          assert.deepEqual(await resources(), [opened + 1, stopped, closed, connections], 'resizing within split view keeps dictation');
          window.setContentSize(780, size[1]);
        } else await click('#panel-wide');
        await until(`!!document.getElementById('panel-chat')?.offsetHeight && !${button}.offsetHeight`, `${panel} covers the composer`);
        await nextPaint();
        assert.equal(await js("a11yDemo.chatVisible"), false, `${panel} alone leaves chat results unread`);
        assert.deepEqual(await resources(), released, `${panel} releases the microphone and context without waiting for startup`);
        await until(`${button}.disabled && ${idle}`, 'hiding the controls discards only the preview and stops the timer');
        if (starting) await js(`${mic}.worklet.resolve()`);
        if (automatic) window.setContentSize(...size);
        else await click('#panel-chat');
        await until(`innerWidth >= 1180 && ${split} && ${idle}`, `the original draft returns beside ${panel}`);
        await nextPaint();
        assert.equal(await js("a11yDemo.chatVisible"), true, `the chat is visible beside ${panel}`);
        assert.deepEqual(await resources(), released, 'no late connection, second release or restart on return');
      }
    }
    // When the device list itself is pending, the hidden chat must never
    // request a stream, even if the list arrives after it comes back.
    const before = await resources();
    await js(`${mic}.devices = Promise.withResolvers(); ${button}.click()`);
    await until(`${input}.readOnly && ${button}.getAttribute('aria-label') === 'Cancel dictation'`, 'waiting for the device list');
    await click('#panel-wide');
    await until(`${button}.disabled && ${idle}`, 'expanding Files cancels device selection');
    await click('#panel-chat');
    await until(`${split} && ${idle}`, 'back to chat before enumeration finishes');
    await js(`${mic}.devices.resolve([])`);
    await nextPaint();
    assert.deepEqual(await resources(), before, 'a cancelled start never requests the microphone');
    await click('#panel-close');
  } finally {
    window.setContentSize(...size);
    await js(`${mic}.worklet?.resolve(); ${mic}.worklet = null`);
  }
}

// A long range still takes one Tab stop. Use the same horizontal keys a
// toolbar uses and leave the selected column visible at both edges.
async function checkUsageKeys() {
  const bars = "document.querySelectorAll('.usage-bar')";
  await js("document.querySelector('#usage-report .segmented button:last-child').click()");
  await until(`${bars}.length === 90`, '90 days of usage');
  await js("document.querySelector('#usage-report .segmented button:last-child').focus()");
  for (const [key, code, index] of [['Tab', 9, 0], ['ArrowRight', 39, 1], ['End', 35, 89], ['ArrowLeft', 37, 88], ['Home', 36, 0]]) {
    await press(key, code);
    await until(`document.activeElement === ${bars}[${index}] && document.activeElement.classList.contains('active')`, `${key} focuses day ${index + 1}`);
    const fits = await js(`(() => {
      const plot = document.querySelector('.usage-plot').getBoundingClientRect();
      const tip = document.querySelector('.usage-tooltip').getBoundingClientRect();
      const bar = document.activeElement.getBoundingClientRect();
      return tip.left >= plot.left && tip.right <= plot.right && (tip.left >= bar.right || tip.right <= bar.left);
    })()`);
    if (!fits) failures.push(`usage: tooltip hides day ${index + 1} or extends outside the chart`);
  }
  await press('Tab');
  if (await js("!!document.activeElement.closest('.usage-plot')")) failures.push('usage: Tab stays in the chart');
}

async function checkAttachments() {
  const original = await js("document.querySelector('#bots-list .bot-item.selected').dataset.botId");
  const other = await js("document.querySelector('#bots-list .bot-item:not(.selected)').dataset.botId");
  const select = async id => {
    await js(`document.querySelector('[data-bot-id="${id}"] .chat-open').click()`);
    await until(`document.querySelector('.bot-item.selected')?.dataset.botId === '${id}' && !!document.getElementById('input')`, 'the selected bot');
  };
  const files = 'window.a11yDemo.files';
  const chips = "document.querySelectorAll('#composer .attachment-chip').length";
  await js("window.a11yDemo.enableAttachments(); document.getElementById('attach').click()");
  await until("!!document.getElementById('attach-files')", 'the attach menu');
  await js("document.getElementById('attach-files').click()");
  await until(`${files}.opened`, 'the stand-in picker opens');
  await js('window.a11yDemo.holdBotOpen()');
  await select(other);
  await compose('Unfinished note');
  await js(`${files}.picker.resolve([{ id: 'file1', name: 'agenda.txt', size: 6, kind: 'text' }])`);
  await until(`${chips} === 0`, 'the other chat has no files');
  await select(original);
  await until(`${chips} === 1`, 'a late file returns to its draft');
  await js("window.a11yDemo.releaseOpen()");
  await settle();
  if (!await js(`document.querySelector('.bot-item.selected')?.dataset.botId === '${original}' && ${chips} === 1`)) {
    failures.push('the late reply to opening a specialist stole focus from Gizmo');
  }
  // A preference belongs with the specialist's draft. Nothing is sent.
  await select(other);
  await until("document.querySelector('#input')?.value === 'Unfinished note'", 'the specialist kept its own draft');
  await js("[...document.querySelectorAll('#welcome .starter')].find(b => b.textContent.includes('Set a preference')).click()");
  await until(`document.querySelector('.bot-item.selected')?.dataset.botId === '${other}' &&
    document.querySelector('#input')?.value.startsWith('Unfinished note\\n\\nFrom now on,') && ${chips} === 0`, 'a preference preserves its bot’s draft');
  // A failed schedule read must not relabel a specialist as Gizmo.
  const recipient = await js(`(() => {
    const saved = orion.bots.view;
    orion.bots.view = async () => {
      orion.bots.view = saved;
      return { bots: [], error: 'Schedule is busy.' };
    };
    a11yDemo.deliver({ type: 'schedule-changed' });
    return document.getElementById('chat-title').textContent;
  })()`);
  await until("!!document.querySelector('.load-error button')", 'retry the roster');
  await check('bot directory unavailable', { keys: false, required: ['.load-error button', '#input'] });
  if (await js("document.getElementById('chat-title').textContent") !== recipient) failures.push('a failed read changed the recipient');
  await js("document.querySelector('.load-error button').click()");
  await until("!document.querySelector('.load-error') && document.getElementById('input').value.startsWith('Unfinished note')", 'retry kept the draft');
  await select(original);
  await until(`${chips} === 1 && !document.getElementById('input').value && !${files}.sent.length`, 'no preference lands in the original draft');
  // Two identical names must remain distinct before and after Tab.
  const second = await js(`(async () => {
    const saved = orion.bots.view, view = await saved();
    const bots = view.bots.slice(0, 2).map(bot => ({ ...bot, name: 'Regional planning team for the quarterly review' }));
    orion.bots.view = async () => { orion.bots.view = saved; return { ...view, bots }; };
    a11yDemo.deliver({ type: 'schedule-changed' });
    document.getElementById('input').focus();
    return bots[1].id;
  })()`);
  await compose('@Regional');
  await until("document.querySelectorAll('.bot-options .main-label').length === 2", 'each suggestion shows its suffix');
  await press('ArrowDown', 40);
  await press('Tab');
  await until(`document.querySelector('.invited-bots .main-label')?.textContent === '~${second}' &&
    document.getElementById('invite-scope')?.textContent.includes('attachments')`, 'the chosen bot and sharing scope are explicit');
  await js("document.querySelector('.invited-bots button').click(); a11yDemo.deliver({ type: 'schedule-changed' })");
  await until(`${chips} === 1 && !document.getElementById('input').value`, 'removing the invitation leaves the file');
  await js("document.getElementById('input').focus()");
  await compose('/');
  await until("!!document.getElementById('suggestions')", 'the command list is open');
  await press('Tab', 9, 2); // Ctrl+Tab switches bots even with suggestions open.
  await until(`document.querySelector('.bot-item.selected')?.dataset.botId === '${other}'`, 'Ctrl+Tab switches bots');
  await select(original);
  await until(`${chips} === 1 && document.getElementById('input').value === '/'`, 'switching bots did not insert a suggestion');
  await js("a11yDemo.holdRequests('side')");
  try {
    await send('/btw Is the agenda ready?');
    await until(`a11yDemo.calls.length === 1 && ${chips} === 1 && !document.getElementById('input').value`, 'the side question leaves the file staged');
    await select(other);
    await js("a11yDemo.calls[0]()");
    await until("document.querySelector('.toast[role=alert]')?.textContent.includes('Sample refusal')", 'the side question failed in the other chat');
    await click('.toast [aria-label=Dismiss]');
    assert.ok(await js("document.getElementById('input').value.startsWith('Unfinished note') && !document.querySelector('.attachment-chip')"));
    await select(original);
    await until(`${chips} === 1 && !document.getElementById('input').value && document.querySelector('.failed-send-text')?.textContent === '/btw Is the agenda ready?'`, 'the unsent question is separate from the file');
    await click('.failed-send-actions .text-button');
    await until(`${chips} === 1 && !document.querySelector('.failed-send')`, 'discard removes only the unsent question');
  } finally { await js('a11yDemo.calls.restore()'); }
  await send('/status');
  await until(`${files}.sent[0]?.ids.length === 0 && ${chips} === 1`, 'a control command keeps the attachment');
  await check('chat: staged attachment', { keys: false });
  await send('/skills run recall_work Read the agenda');
  await until(`${files}.sent[1]?.ids.join() === 'file1' && ${chips} === 0`, 'a workflow takes the file once');
  await js(`${files}.restore()`);
  // The first IPC promise rejects after the user has started another
  // message. Retry must use the old payload without changing the new one.
  for (const switched of [false, true]) {
    await js(`(() => { a11yDemo.enableAttachments();
      const held = a11yDemo.held = Promise.withResolvers();
      const submit = orion.chats.submit;
      orion.chats.submit = (...args) => { orion.chats.submit = submit; held.args = args; return held.promise; };
      a11yDemo.files.picker.resolve([{ id: 'bill', name: 'bill.txt', size: 6, kind: 'text' }]); })()`);
    await click('#attach');
    await click('#attach-files');
    await until(`${chips} === 1`, 'the invoice is attached');
    await send('Read this bill');
    await until("!!a11yDemo.held.args && !document.querySelector('.attachment-chip')", 'the first send is pending');
    await compose('New message');
    if (switched) await select(other);
    await js("a11yDemo.held.reject(new Error('Cannot start this request'))");
    if (switched) {
      await until("document.querySelector('.toast[role=alert]')?.textContent.includes('Cannot start this request')", 'refusal in a hidden chat');
      assert.ok(await js("!document.querySelector('.failed-send, .attachment-chip')"));
      await click('.toast [aria-label=Dismiss]');
      await select(original);
    }
    await until(`${chips} === 0 && document.getElementById('input').value === 'New message' &&
      document.querySelector('.failed-send')?.textContent.includes('bill.txt')`, 'the rejection leaves the second draft intact');
    if (!switched) {
      await check('chat: unsent message', { keys: false });
      await click('.failed-send-actions button:first-child');
      await until(`${files}.sent[0]?.text === 'Read this bill' && ${files}.sent[0].ids.join() === 'bill' &&
        !document.querySelector('.failed-send') && document.getElementById('input').value === 'New message'`, 'retry preserves both messages');
    }
    await click('#send');
    await until(`${files}.sent.at(-1)?.text === 'New message' && !${files}.sent.at(-1).ids.length`, 'the new message has no invoice');
    if (switched) {
      await click('.failed-send-actions button:nth-child(2)');
      await until(`${chips} === 1 && document.getElementById('input').value === 'Read this bill' && !document.querySelector('.failed-send')`, 'restore recovers both file and text');
      await click('#send');
      await until(`${files}.sent[1]?.ids.join() === 'bill' && ${chips} === 0`, 'the restored file is sent only with its message');
    }
    await js(`${files}.restore()`);
  }
  await checkRejectedMessages(select, original, other);
  await checkPasteLimits();
  await checkPendingAttachments(select, original, other);
  await checkReturnedFollowUps(select, original, other);
  await checkRecoveredAttachments();
  await checkReplyQuote(select, original, other);
}

// Exercise a restored reply, including the exact occurrence of a repeated
// link label, a rejected send and a conversation change in the same tab.
async function checkReplyQuote(select, original, other) {
  const chat = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  const id = '53531332-0000-0000-0000-000000000001';
  const answer = '# **Options**\n\n[Source](https://one.example)\n\n[Source](https://two.example)\n\n/stop @Inbox report.pdf' +
    '\n\nCompare "./old/notes.md" and ./new/notes.md.\n\n| Model | Price |\n| --- | --- |\n| Birch | 2 |\n| Alder | 10 |\n| Cedar | 2 |\n| Drift | |';
  const source = `document.querySelector('[data-reply-id="${id}"]')`;
  const text = "document.querySelector('.reply-quote blockquote')?.textContent";
  const input = "document.getElementById('input')";
  const file = "document.querySelector('.attachment-chip')?.textContent.includes('note.txt')";
  const question = 'Which source supports this?';
  const keep = `${input}.value === '${question}' && ${file}`;
  const status = conversation => js(`orion.chats.list().then(view => a11yDemo.deliver({ type: 'chats:status', ...view,
    chats: view.chats.map(item => item.id === '${chat}' ? { ...item, conversationId: '${conversation}' } : item) }))`);
  await js(`(() => {
    const { submit, attachDialog, removeAttachment, setDraft } = orion.chats;
    const fixture = a11yDemo.quotes = { sent: [] };
    fixture.restore = () => Object.assign(orion.chats, { submit, attachDialog, removeAttachment, setDraft });
    orion.chats.attachDialog = async () => [{ id: 'same-file', name: 'note.txt', size: 6, kind: 'text' }];
    orion.chats.removeAttachment = async () => {};
    // The demo's status after a draft change would drop the conversation id set below.
    orion.chats.setDraft = async (_id, occupied) => occupied;
    orion.chats.submit = async (...args) => {
      fixture.sent.push(args);
      throw new Error('The quoted reply changed. Remove the quote or select the passage again.');
    };
    a11yDemo.deliver({ type: 'history', chatId: '${chat}', entries: [{ id: 'sample-reply', role: 'GIZMO',
      text: ${JSON.stringify(answer)}, receipt: { id: '${id}', outcome: 'Finished', actions: 0, sources: 0 } }] });
  })()`);
  try {
    await status('current');
    await until(`!!${source}?.querySelector('h2 strong')`, 'the formatted source reply');
    await compose(question);
    await click('#attach');
    await click('#attach-files');
    await until(keep, 'a question and an attachment');
    await settle();
    await js(`${source}.focus()`);
    await press('Home', 36);
    await press('ArrowDown', 40);
    await press('ArrowDown', 40);
    await press('Home', 36);
    await press('End', 35, 8);
    await until("!!document.getElementById('quote-selection')", 'Quote in reply for a keyboard selection');
    assert.equal(await js("getSelection().toString().trim()"), 'Source');
    await press('Tab');
    assert.equal(await js('document.activeElement.textContent'), 'Quote in reply');
    // A button needs the Enter character as well as the raw key press.
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(`${text} === 'Source' && ${keep}`, 'the second label is quoted without a hidden URL');
    await js(`${source}.querySelector('th:last-child button').focus()`);
    await press(' ', 32);
    await until(`${source}.querySelector('th:last-child')?.getAttribute('aria-sort') === 'ascending'`, 'sorted comparison with a quote');
    const display = `${source}.parentElement.querySelector('.message-paths')`;
    assert.equal(await js(`${source}.querySelectorAll('.reference-chip, .compact-path').length`), 0, 'ordinary reply filenames and paths have no file actions');
    await js(`${display}.click()`);
    await until(`${source}.querySelectorAll('.compact-path').length === 2`, 'opt-in reply path labels');
    assert.deepEqual(await js(`[...${source}.querySelectorAll('.compact-path')].map(node => [node.textContent, node.title])`),
      [['old/notes.md', './old/notes.md'], ['new/notes.md', './new/notes.md']]);
    await check('chat: quote in reply, shortened paths and sorted comparison', { keys: false });
    await js(`${display}.click()`);
    assert.equal(await js(`${source}.querySelector('th:last-child').getAttribute('aria-sort')`), 'ascending');
    assert.equal(await js(`${source}.textContent.includes('Compare "./old/notes.md" and ./new/notes.md.')`), true);
    assert.equal(await js(text), 'Source', 'view changes keep the excerpt');
    await select(other);
    assert.ok(await js("!document.querySelector('.reply-quote, #quote-selection, .attachment-chip')"));
    await select(original);
    await status('current');
    await until(`${text} === 'Source' && ${keep}`, 'the quote belongs to the original chat');
    await click('.reply-quote button:first-child');
    await until(`getSelection().anchorNode === ${source}.querySelectorAll('a')[1].firstChild`, 'return to the second occurrence');
    await click('.reply-quote button:last-child');
    await until(`!${text} && ${keep}`, 'Remove quote preserves the attached question');
    await js(`getSelection().selectAllChildren(${source}.querySelector('h2'))`);
    await click('#quote-selection');
    await until(`${text} === 'Options'`, 'the heading is quoted as rendered text');
    await click('#send');
    await until(`a11yDemo.quotes.sent.length === 1 && ${text} === 'Options' && ${keep} &&
      [...document.querySelectorAll('#messages .message-error[role=alert]')].at(-1)?.textContent.includes('quoted reply changed')`, 'a failed quote restores the whole draft');
    const sent = await js('a11yDemo.quotes.sent[0]');
    assert.deepEqual(sent.slice(0, 3), [chat, question, ['same-file']]);
    assert.deepEqual([sent[5].replyId, sent[5].start, sent[5].text], [id, 0, 'Options']);
    await status('new');
    await until(`${keep} && document.getElementById('send').disabled &&
      document.querySelector('.reply-quote [role=alert]')?.textContent.includes('another conversation')`, 'a reused tab cannot send a stale quote');
    await js("document.getElementById('composer').requestSubmit()");
    assert.equal(await js('a11yDemo.quotes.sent.length'), 1);
    await click('.reply-quote button:last-child');
    await click('.attachment-chip button');
    await compose('');
  } finally {
    await js("a11yDemo.quotes.restore(); orion.chats.list().then(view => a11yDemo.deliver({ type: 'chats:status', ...view }))");
  }
}

// A stopped task may hand back instructions while its chat is hidden.
// Reopen the chat twice to catch both a lost restore and a repeated one.
async function checkReturnedFollowUps(select, original, other) {
  const input = "document.getElementById('input')";
  const chatId = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  const text = 'Also check the dates';
  const unsent = "document.querySelectorAll('.failed-send')";
  const stop = `a11yDemo.deliver({ type: 'follow-up', status: 'cancelled', chatId: '${chatId}' });
    a11yDemo.deliver({ type: 'finished', outcome: 'Stopped', chatId: '${chatId}' })`;
  await js(`a11yDemo.cancel = orion.chats.cancel; orion.chats.cancel = async id => {
    if (id !== '${chatId}') throw new Error('Stopped the wrong chat');
    ${stop};
  }; true`);
  try {
    for (const hidden of [false, true]) {
      for (const occupied of [true, false]) {
        await js(`a11yDemo.deliver({ type: 'run-start', chatId: '${chatId}' });
          a11yDemo.deliver({ type: 'state', busy: true, phase: 'Working', chatId: '${chatId}' });
          a11yDemo.deliver({ type: 'follow-up', status: 'queued', text: '${text}', chatId: '${chatId}' })`);
        await until("!!document.querySelector('.queued-follow-up') && !document.getElementById('stop').hidden", 'the follow-up is waiting');
        const newer = 'A different request';
        if (occupied) await compose(newer);
        if (hidden) {
          await select(other);
          const away = await js(`${input}.value`);
          await js(`orion.chats.cancel('${chatId}')`);
          await nextPaint();
          assert.equal(await js(`${input}.value`), away, 'returning text cannot change another chat');
          assert.equal(await js(`${unsent}.length`), 0);
          await select(original);
        } else await click('#stop');
        const expected = `${idle} && !document.querySelector('.queued-follow-up') &&
          ${input}.value === '${occupied ? newer : text}' && ${unsent}.length === ${Number(occupied)}`;
        await until(expected, 'the stopped task preserves both the follow-up and the current draft');
        await select(other);
        await select(original);
        await until(expected, 'a second visit neither duplicates nor loses the returned text');
        if (occupied) {
          assert.equal(await js(`${unsent}[0].querySelector('strong').textContent`), 'Unsent follow-up');
          assert.equal(await js(`${unsent}[0].querySelector('.failed-send-text').textContent`), text);
          assert.ok(await js(`${unsent}[0].querySelector('button').disabled`), 'Retry cannot send instructions to another task');
          await compose('');
          await click('.failed-send-actions button:nth-child(2)');
          await until(`${input}.value === '${text}' && !${unsent}.length`, 'Restore returns one editable copy');
        }
        await compose('');
      }
    }
  } finally {
    await js('orion.chats.cancel = a11yDemo.cancel; delete a11yDemo.cancel');
  }
}

// A fresh window gets only names and attachment IDs. It cannot infer what
// text or recipients the previous window intended to send with them.
async function checkRecoveredAttachments() {
  const previous = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  const files = 'a11yDemo.files';
  const batches = "document.querySelectorAll('#composer .failed-send')";
  const chips = "document.querySelectorAll('#composer .attachment-chip')";
  const id = await js(`(async () => {
    a11yDemo.enableAttachments();
    const known = new Set((await orion.chats.list()).chats.map(chat => chat.id));
    const snapshot = ${files}.originalSnapshot = orion.chats.snapshot;
    orion.chats.snapshot = async id => {
      const view = await snapshot(id);
      return known.has(id) ? view : { ...view, attachmentRequests: [77],
        stagedAttachments: [{ id: 'extra', name: 'extra.txt', size: 5, kind: 'text' }] };
    };
    return (await orion.chats.create()).id;
  })()`);
  try {
    await until(`${batches}.length === 1 && ${batches}[0].textContent.includes('extra.txt') &&
      !!document.querySelector('#composer .attachment-note')`, 'unclaimed files are separate while a send is pending');
    assert.deepEqual(await js(`Array.from(${batches}[0].querySelectorAll('button'), button => button.textContent)`),
      ['Restore', 'Discard'], 'a batch with no message cannot be retried');
    assert.equal(await js(`${chips}.length`), 0);
    await js(`${files}.paste(Array.from({ length: 10 }, (_, i) => 'file-' + i))`);
    await nextPaint();
    assert.equal(await js(`${files}.reads`), 0, 'recovered files count toward the paste limit');
    await compose('Unrelated draft');
    await until(`${batches}[0].querySelector('button').disabled`, 'Restore will not overwrite new text');
    await js(`a11yDemo.deliver({ type: 'attachment-result', request: 77, chatId: '${id}', seq: 1000,
      attachments: [{ id: 'returned', name: 'returned.txt', size: 4, kind: 'text' }] })`);
    await until(`${batches}.length === 2 && ${batches}[1].textContent.includes('returned.txt') &&
      !document.querySelector('#composer .attachment-note')`, 'an interrupted send returns its files separately');
    await check('Unsent attachments after a reload', { keys: false });
    await click('#send');
    await until(`${files}.sent.length === 1 && !${batches}[0].querySelector('button').disabled`, 'only the new text was sent');
    assert.deepEqual(await js(`${files}.sent[0]`), { id, text: 'Unrelated draft', ids: [] });
    await click('.failed-send-actions button:last-child');
    await until(`${batches}.length === 1 && ${batches}[0].textContent.includes('returned.txt')`, 'one batch discarded');
    assert.deepEqual(await js(`${files}.removed`), [[id, 'extra']]);
    await click('.failed-send-actions button:first-child');
    await until(`!${batches}.length && ${chips}.length === 1`, 'selected batch restored');
    await send('Read the returned file');
    assert.deepEqual(await js(`${files}.sent[1]`), { id, text: 'Read the returned file', ids: ['returned'] });
  } finally {
    await js(`orion.chats.snapshot = ${files}.originalSnapshot; ${files}.restore();
      orion.chats.activate('${previous}').then(() => orion.chats.close('${id}'))`);
    await until(`!!document.querySelector('[data-chat-id="${previous}"].selected')`, 'return to earlier chat');
  }
}

// Synthetic clipboard metadata only. A rejected batch must never ask for
// the bytes, even for a small file before the one that exceeds the limit.
async function checkPasteLimits() {
  const files = 'a11yDemo.files';
  const chips = "document.querySelectorAll('#composer .attachment-chip').length";
  await js("a11yDemo.enableAttachments()");
  try {
    await js(`${files}.paste(Array.from({ length: 15 }, (_, i) => 'large-' + i), '', Array(15).fill(30_000_000));
      ${files}.paste(['small', 'large'], '', [1, 25_000_001]);
      ${files}.paste(['empty'], '', [0])`);
    await nextPaint();
    assert.equal(await js(`${files}.reads`), 0, 'no file in a refused batch is read');
    assert.deepEqual(await js(`Object.keys(${files}.copies)`), [], 'no part of a refused paste reaches the host');
    assert.ok(await js("document.getElementById('messages').textContent.includes('25 MB')"));
    await click('#attach');
    await click('#attach-files');
    await until(`${files}.opened`, 'picker for the first nine files');
    await js(`${files}.picker.resolve(Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: 'file-' + i })))`);
    await until(`${chips} === 9`, 'only one attachment slot remains');
    await js(`${files}.paste(['extra', 'another'])`);
    await nextPaint();
    assert.equal(await js(`${files}.reads`), 0, 'nine existing files leave no room for a pair');
    assert.deepEqual(await js(`Object.keys(${files}.copies)`), []);
    assert.ok(await js("document.getElementById('messages').textContent.includes('At most 10 attachments')"));
    await js(`${files}.paste(['exact'], '', [25_000_000]); ${files}.paste(['overflow'])`);
    await until(`!!${files}.copies.exact`, 'a file of exactly 25 MB fits');
    assert.equal(await js(`${files}.reads`), 1, 'the pending paste occupies the last slot immediately');
    await js(`${files}.copies.exact.resolve({ id: 'exact', name: 'exact' })`);
    await until(`${chips} === 10`, 'the first nine files are intact');
    await send('The complete batch');
    await until(`${chips} === 0 && ${files}.sent.length === 1`, 'send all ten');
    assert.deepEqual(await js(`${files}.sent[0].ids`), ['0', '1', '2', '3', '4', '5', '6', '7', '8', 'exact']);
  } finally {
    await js(`${files}.restore()`);
  }
}

// Keep the slash in place through destination and task changes. Queue
// rejects commands even if the active task finishes mid-draft.
async function checkQueueCommands(chatId) {
  const update = '.composer-destinations button:first-child';
  const queue = '.composer-destinations button:nth-child(2)';
  const input = "document.getElementById('input')";
  const offered = "[...document.querySelectorAll('#suggestions strong')].map(node => node.textContent)";
  const queued = `${input}.getAttribute('aria-label') === 'Next task' && !document.getElementById('suggestions') &&
    !${input}.hasAttribute('aria-activedescendant') && !${input}.hasAttribute('aria-controls')`;
  await compose('/');
  await until(`${offered}.sort().join() === '/btw,/stop'`, 'Update offers the two running-task commands');
  await click(queue);
  await until(`${queued} && ${input}.value === '/'`, 'Queue removes the open slash menu');
  await click(update);
  await until(`${offered}.sort().join() === '/btw,/stop'`, 'Update restores commands without retyping');
  await click(queue);
  await until(queued, 'Queue hides commands again');
  await js(`a11yDemo.deliver({ type: 'finished', outcome: 'Completed', chatId: '${chatId}' })`);
  await until(`${idle} && ${queued} && ${input}.value === '/'`, 'Queue stays free of commands after the task finishes');
  await compose('/deb');
  await nextPaint();
  assert.ok(await js(`${queued} && ${input}.value === '/deb'`), 'typed maintenance commands stay out of the queue menu');
  await click(update);
  await until(`${offered}[0] === '/debug' && ${input}.getAttribute('aria-activedescendant') === 'suggestion-0'`, 'Send now searches the full catalog');
  await press('Tab', 9);
  await until(`${input}.value === '/debug ' && !document.getElementById('suggestions')`, 'Tab inserts the maintenance command');
  await compose('');
  await js(`a11yDemo.deliver({ type: 'state', busy: true, phase: 'Working', chatId: '${chatId}' })`);
  await until("!document.getElementById('update-task').hidden", 'a new task accepts follow-ups');
}

// Hold the file reads and bridge calls separately. Enter submits the form
// even with a disabled Send button, so check the actual deliveries too.
async function checkPendingAttachments(select, original, other) {
  const files = 'a11yDemo.files';
  const input = "document.getElementById('input')";
  const chips = "document.querySelectorAll('#composer .attachment-chip').length";
  const enter = () => js(`${input}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
  const drop = () => js(`(() => {
    ${files}.drop = Promise.withResolvers();
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['text'], 'notes.txt'));
    ${input}.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  })()`);
  const chatId = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  await js("a11yDemo.enableAttachments()");
  try {
    await js(`${files}.paste(['cells.png'], 'North\\t12', [30_000_000])`);
    await until(`${input}.value === 'North\\t12' && !document.getElementById('send').disabled`, 'spreadsheet text is ready immediately');
    assert.equal(await js(`${files}.reads`), 0, 'the accompanying picture is never read');
    await compose('Read both files');
    await js(`${files}.read = { first: Promise.withResolvers() }; ${files}.paste(['first', 'second']);
      ${input}.form.requestSubmit()`);
    assert.deepEqual(await js(`${files}.sent`), [], 'a same-event submit cannot beat the pending render');
    await until(`!!${files}.copies.second`, 'the second file is ready to copy');
    await js(`${files}.copies.second.resolve({ id: 'two', name: 'second' })`);
    await nextPaint();
    await enter();
    assert.deepEqual(await js(`${files}.sent`), [], 'Enter cannot submit just the second file');
    assert.ok(await js(`document.getElementById('send').disabled && !!document.querySelector('#composer [role=status]')`));
    await select(other);
    // The teaching check later in the suite reuses this specialist's draft.
    const specialistDraft = await js(`${input}.value`);
    assert.match(specialistDraft, /^Unfinished note/);
    await send('A different chat');
    await until(`${files}.sent.length === 1 && ${chips} === 0`, 'the other chat can send');
    assert.deepEqual(await js(`${files}.sent[0].ids`), []);
    await compose(specialistDraft);
    await select(original);
    await until(`${input}.value === 'Read both files' && document.getElementById('send').disabled`, 'the pending draft survives a round trip');
    await js(`${files}.read.first.resolve(new ArrayBuffer(1))`);
    await until(`!!${files}.copies.first`, 'the first file is now copying');
    await enter();
    assert.equal(await js(`${files}.sent.length`), 1, 'the bridge is still staging the first file');
    await js(`${files}.copies.first.resolve({ id: 'one', name: 'first' })`);
    await until(`${chips} === 2 && !document.getElementById('send').disabled`, 'both files are ready');
    await enter();
    await until(`${files}.sent.length === 2 && ${chips} === 0`, 'both files went with one message');
    assert.deepEqual(await js(`${files}.sent[1]`), { id: chatId, text: 'Read both files', ids: ['one', 'two'] });
    await send('Unrelated');
    assert.deepEqual(await js(`${files}.sent[2]`), { id: chatId, text: 'Unrelated', ids: [] });

    await drop();
    await send('Keep this draft');
    await js(`${files}.drop.reject(new Error('Cannot copy notes'))`);
    await until(`${input}.value === 'Keep this draft' && !document.getElementById('send').disabled &&
      document.getElementById('messages').textContent.includes('Cannot copy notes')`, 'a failed copy leaves the text and explains the failure');
    assert.equal(await js(`${files}.sent.length`), 3, 'a failure does not auto-send the draft');
    await drop();
    // A message handed back by the host never replaces what was typed since,
    // nor takes the files being added to it (#1566).
    const giveBack = () => js(`a11yDemo.deliver({ type: 'restore-input', chatId: '${chatId}', text: 'Recovered message' })`);
    const unsent = "[...document.querySelectorAll('.failed-send-text')].map(item => item.textContent).join('|')";
    await giveBack();
    await until(`${unsent} === 'Recovered message'`, 'the returned message waits under Unsent');
    assert.equal(await js(`${input}.value`), 'Keep this draft', 'the typed text stays');
    await js(`${files}.drop.resolve([{ id: 'kept', name: 'kept.txt' }])`);
    await until(`${chips} === 1 && !document.getElementById('send').disabled`, 'the file joins the draft it was added to');
    await enter();
    await until(`${chips} === 0 && ${files}.sent.length === 4`, 'the draft goes with its file');
    assert.deepEqual(await js(`${files}.sent.at(-1)`), { id: chatId, text: 'Keep this draft', ids: ['kept'] });
    await js("[...document.querySelectorAll('.failed-send-actions button')].find(button => button.textContent === 'Discard').click()");
    await until(`${unsent} === ''`, 'the unsent copy is discarded');
    await giveBack();
    await until(`${input}.value === 'Recovered message' && document.activeElement.id === 'input'`, 'an empty box takes the returned message');
    assert.equal(await js(unsent), '');
    await compose('');

    await js(`orion.chats.list().then(view => {
      a11yDemo.deliver({ type: 'chats:status', ...view, chats: view.chats.map(item =>
        item.id === '${chatId}' ? { ...item, conversationId: 'active' } : item) });
      a11yDemo.deliver({ type: 'state', busy: true, phase: 'Working', chatId: '${chatId}' });
    })`);
    await until("!document.getElementById('update-task').hidden", 'a follow-up can be written');
    await checkQueueCommands(chatId);
    await click('#attach');
    await click('#attach-files');
    await until(`${files}.opened`, 'the busy chat opened the picker');
    await compose('Keep the follow-up');
    await js(`${files}.picker.resolve([]); ${files}.picker = Promise.withResolvers(); ${files}.opened = false`);
    await until(`${input}.value === 'Keep the follow-up' && document.getElementById('update-task').matches('[aria-label="Send follow-up"]:enabled')`,
      'cancelling the picker keeps the old destination');
    await click('#attach');
    await click('#attach-files');
    await until(`${files}.opened && ${input}.getAttribute('aria-label') === 'Follow up on the running task'`, 'the picker keeps the existing follow-up addressed');
    await send('Queue the notes');
    await click('.composer-destinations button:first-child');
    await enter();
    assert.ok(await js(`document.getElementById('update-task').disabled && !${files}.updates.length && !${files}.queued.length &&
      ${input}.value === 'Queue the notes'`), 'the pending request cannot be split or redirected to the current task');
    await js(`${files}.picker.resolve([{ id: 'notes', name: 'notes.txt' }])`);
    await until(`${chips} === 1 && document.getElementById('update-task').matches('[aria-label="Send correction now"]:enabled') &&
      document.querySelector('.composer-destinations button[aria-pressed=true]')?.textContent === 'Update current task'`,
      'a ready file cannot turn the correction into another task');
    assert.equal(await js(`${input}.value`), 'Queue the notes');
    await check('chat: correction with a file', { keys: false });
    await click('.composer-destinations button:nth-child(2)');
    await until(`${chips} === 1 && document.getElementById('update-task').matches('[aria-label="Add to task queue"]:enabled')`, 'ready for the queue');
    await enter();
    await until(`${files}.queued.length === 1 && !${input}.value && ${chips} === 0`, 'the queue took the complete request');
    assert.deepEqual(await js(`${files}.queued`), [{ id: chatId, conversation: 'active', text: 'Queue the notes', ids: ['notes'] }]);
    assert.deepEqual(await js(`${files}.updates`), []);
    await checkStagedFollowUps(chatId, drop);

    // An update can be refused after the file is ready. It must only
    // retry the original turn, even when restored after the turn ends.
    await js(`a11yDemo.deliver({ type: 'run-start', chatId: '${chatId}' })`);
    await nextPaint();
    await compose('Use the revised prices');
    await drop();
    await js(`${files}.drop.resolve([{ id: 'prices', name: 'prices.csv' }])`);
    await until(`${chips} === 1 && document.getElementById('update-task').matches('[aria-label="Send correction now"]:enabled')`,
      'an update can send just the text');
    await enter();
    await until(`${files}.updates.length === 1 && document.querySelector('.failed-send-text')?.textContent === 'Use the revised prices' &&
      ${chips} === 1 && !${input}.value`, 'the refused correction stays separate from its staged file');
    await until("document.querySelector('.toast[role=alert]')?.textContent.includes('Your follow-up did not reach the task')",
      'the user sees that the task did not receive the correction');
    await click('.toast [aria-label=Dismiss]');
    await js(`a11yDemo.deliver({ type: 'finished', outcome: 'Stopped', chatId: '${chatId}' })`);
    await until(`${idle} && document.querySelector('.failed-send-actions button').disabled`, 'Retry cannot address a finished task');
    await click('.attachment-chip button');
    await until("document.querySelector('.failed-send-actions button:nth-child(2)')?.disabled === false", 'the emptied draft can accept the correction');
    await click('.failed-send-actions button:nth-child(2)');
    await until(`${input}.value === 'Use the revised prices' && !!document.querySelector('.changed-task') &&
      document.getElementById('send').disabled`, 'restoring the correction still requires an explicit destination');
    await enter();
    assert.equal(await js(`${files}.updates.length`), 1);
    assert.equal(await js(`${files}.queued.length`), 2);
    assert.equal(await js(`${input}.value`), 'Use the revised prices');
    assert.deepEqual(await js(`${files}.removed`), [[chatId, 'prices']]);
    await compose('');
    await js(`a11yDemo.deliver({ type: 'state', busy: true, phase: 'Working', chatId: '${chatId}' })`);
    await until("!document.getElementById('update-task').hidden", 'the next task starts');
    await drop();
    await js("orion.chats.list().then(view => a11yDemo.deliver({ type: 'chats:status', ...view }))");
    await until(`!document.querySelector('#composer .attachment-note')`, 'the old conversation no longer owns this composer');
    await js(`${files}.drop.resolve([{ id: 'stale', name: 'stale.txt' }])`);
    await until(`${files}.removed.length === 2 && ${chips} === 0`, 'a late queue copy cannot reach a different conversation in the same chat');
    assert.deepEqual(await js(`${files}.removed.at(-1)`), [chatId, 'stale']);
  } finally {
    await js(`${files}.restore(); a11yDemo.deliver({ type: 'state', busy: false, phase: 'Ready', chatId: '${chatId}' });
      orion.chats.list().then(view => a11yDemo.deliver({ type: 'chats:status', ...view }))`);
  }
}

async function checkRefusedSideQuestions() {
  const field = "document.getElementById('input')";
  const files = 'a11yDemo.files';
  const action = label => `[...document.querySelectorAll('.failed-send-actions button')].find(button => button.textContent === '${label}')`;
  const normal = action('Send normally'), edit = action('Edit as message');
  const chatId = await js('orion.chats.list().then(view => view.activeChatId)');
  const working = busy => js(`a11yDemo.deliver({ type: 'state', chatId: '${chatId}', busy: ${busy}, phase: '${busy ? 'Working' : 'Ready'}' })`);
  await js("a11yDemo.enableAttachments(); a11yDemo.holdRequests('side')");
  try {
    await send('/BTW   Which day?');
    await until('a11yDemo.calls.length === 1', 'the question is awaiting acceptance');
    await compose('A different request');
    await click('#attach');
    await click('#attach-files');
    await until(`${files}.opened`, 'the newer draft adds a file');
    await js(`${files}.picker.resolve([{ id: 'other', name: 'other.txt', size: 1, kind: 'text' }]); a11yDemo.calls[0]()`);
    await until(`${normal}?.disabled === false && ${edit}?.disabled && !!document.querySelector('.attachment-chip')`, 'only the separate question can be sent now');
    await check('Unsent side question', { keys: false });
    await js(`(() => {
      const submit = orion.chats.submit;
      orion.chats.submit = async () => { orion.chats.submit = submit; throw new Error('Message refused'); };
      ${normal}.click();
    })()`);
    await until(`document.getElementById('messages').textContent.includes('Message refused') &&
      document.querySelector('.failed-send-text')?.textContent === '/BTW   Which day?' && !${normal}.disabled`, 'a failed normal send keeps the original question');
    await js(`${normal}.click()`);
    await until(`!document.querySelector('.failed-send') && ${files}.sent.length === 1`, 'the question was sent once');
    assert.equal(await js(`${field}.value`), 'A different request');
    assert.equal(await js("document.querySelector('.attachment-name').textContent"), 'other.txt');
    await js(`${field}.form.requestSubmit()`);
    await until(`${files}.sent.length === 2 && !document.querySelector('.attachment-chip')`, 'the new draft retains its own file');
    assert.deepEqual(await js(`${files}.sent`), [{ id: chatId, text: 'Which day?', ids: [] }, { id: chatId, text: 'A different request', ids: ['other'] }]);

    await working(true);
    await click('.composer-destinations[role=group] button:last-child');
    await until(`${field}.getAttribute('aria-label') === 'Ask a side question'`, 'side mode accepts plain text');
    await send('How far along?');
    await until('a11yDemo.calls.length === 2', 'the plain question used the side request');
    await js('a11yDemo.calls[1]()');
    await until(`${normal}?.disabled && ${edit}?.disabled`, 'normal sending waits for the active task to end');
    await working(false);
    await until(`${edit}?.disabled === false`, 'the side question can be edited as a message');
    await js(`${edit}.click()`);
    await until(`${field}.value === 'How far along?' && ${field}.getAttribute('aria-label').startsWith('Message ') &&
      !document.querySelector('.failed-send')`, 'editing leaves side mode');
    await js(`${field}.form.requestSubmit()`);
    await until(`${files}.sent.length === 3`, 'the edited question goes through normal chat');
    assert.equal(await js('a11yDemo.calls.length'), 2);
    assert.deepEqual(await js(`${files}.sent[2]`), { id: chatId, text: 'How far along?', ids: [] });
  } finally { await js('a11yDemo.calls.restore(); a11yDemo.files.restore()'); }
}

// Unread instructions belong to the stopped task. They must be recoverable
// even when the new draft is waiting for a picker or a copy and has no text.
async function checkStagedFollowUps(chatId, drop) {
  const files = 'a11yDemo.files';
  const input = "document.getElementById('input')";
  const restore = '.failed-send-actions button:nth-child(2)';
  for (const picker of [true, false]) {
    const text = picker ? 'Return during the picker' : 'Return during the copy';
    await js(`a11yDemo.deliver({ type: 'follow-up', status: 'queued', chatId: '${chatId}', text: '${text}' })`);
    if (picker) {
      await js(`${files}.picker = Promise.withResolvers(); ${files}.opened = false`);
      await click('#attach');
      await click('#attach-files');
      await until(`${files}.opened`, 'picker is waiting');
    } else await drop();
    await until("!!document.querySelector('#composer .attachment-note[role=status]')", 'files are pending');
    assert.equal(await js(`${files}.drafts['${chatId}']`), true, 'a file request protects the chat even when the text is empty');
    await js(`a11yDemo.deliver({ type: 'follow-up', status: 'cancelled', chatId: '${chatId}' })`);
    await until(`document.querySelector('.failed-send-text')?.textContent === '${text}' &&
      !${input}.value && document.querySelector('${restore}').disabled`, 'an unread follow-up stays separate from pending files');
    if (picker) await js(`${files}.picker.resolve([])`);
    else {
      await js(`${files}.drop.resolve([{ id: 'agenda', name: 'agenda.txt' }])`);
      await until(`!!document.querySelector('.attachment-chip') && !${input}.value`, 'a completed file never picks up the old text');
      await js(`a11yDemo.deliver({ type: 'follow-up', status: 'queued', chatId: '${chatId}', text: 'Return after the copy' });
        a11yDemo.deliver({ type: 'follow-up', status: 'cancelled', chatId: '${chatId}' })`);
      await until(`document.querySelectorAll('.failed-send').length === 2 && !${input}.value`, 'a file alone occupies a draft');
      assert.deepEqual(await js("[...document.querySelectorAll('.failed-send-text')].map(item => item.textContent)"), [text, 'Return after the copy']);
      await click('.failed-send:nth-child(2) .failed-send-actions .text-button');
      await until("document.querySelectorAll('.failed-send').length === 1", 'discarding one leaves the earlier follow-up');
      await send('New request');
      await until(`${files}.queued.length === 2`, 'the new task takes its own file');
      assert.deepEqual(await js(`${files}.queued[1]`), { id: chatId, conversation: 'active', text: 'New request', ids: ['agenda'] });
    }
    await until(`document.querySelector('${restore}')?.disabled === false`, 'the follow-up can be recovered once the new draft is clear');
    await click(restore);
    await until(`${input}.value === '${text}' && !document.querySelector('.failed-send, .attachment-chip')`, 'only the original follow-up returns');
    await compose('');
  }
}

// Two sends fail out of order. A retry can span a bot switch and fail
// again, without duplicating the held files or touching a third draft.
async function checkRejectedMessages(select, original, other) {
  await js(`(() => {
    const { submit, attachDialog, removeAttachment } = orion.chats;
    const fixture = a11yDemo.held = { sent: [], removed: [], next: 0 };
    fixture.restore = () => Object.assign(orion.chats, { submit, attachDialog, removeAttachment });
    orion.chats.attachDialog = async () => {
      const id = 'file-' + (++fixture.next);
      return [{ id, name: id + '.txt', size: 6, kind: 'text' }];
    };
    orion.chats.removeAttachment = async (_chat, id) => { fixture.removed.push(id); };
    orion.chats.submit = (...args) => {
      const held = Promise.withResolvers();
      fixture.sent.push({ args, ...held });
      if (fixture.sent.length > 3) held.resolve();
      return held.promise;
    };
  })()`);
  const attach = async number => {
    await click('#attach');
    await click('#attach-files');
    await until(`document.querySelector('.attachment-chip')?.textContent.includes('file-${number}.txt')`, 'staging one file');
  };
  const sent = 'a11yDemo.held.sent';
  const first = '.failed-send:nth-child(2) .failed-send-actions';
  try {
    await attach(1);
    await click('#invite-bot');
    await click('#invite-someone');
    await click('.bot-options button');
    await until("!!document.querySelector('.invited-bots')", 'the first message invites a bot');
    await click('#send');
    await until(`${sent}[0]?.args[3]?.length === 1 && !document.querySelector('.attachment-chip')`, 'the invitation was submitted');
    await attach(2);
    await send('Second message');
    await until(`${sent}.length === 2 && !document.querySelector('.attachment-chip')`, 'the second message is pending');
    await attach(3);
    await compose('Current ');
    await js("document.getElementById('input').focus()");
    await window.webContents.insertText('draft');
    await js(`${sent}[1].reject(new Error('Second failed')); ${sent}[0].reject(new Error('First failed'))`);
    await until("document.querySelectorAll('.failed-send').length === 2 && !document.querySelector('.invited-bots')", 'two refusals are recoverable');
    assert.ok(await js("document.querySelectorAll('.failed-send-actions button:nth-child(2):disabled').length === 2"));
    await click(`${first} button:first-child`);
    await until(`${sent}.length === 3`, 'only the first request was retried');
    assert.ok(await js(`JSON.stringify(${sent}[0].args) === JSON.stringify(${sent}[2].args)`), 'same chat, text, file and invitation');
    await select(other);
    assert.ok(await js("!document.querySelector('.failed-send')"));
    await select(original);
    await until(`document.querySelector('${first} button:first-child')?.disabled`, 'the retry stays locked across a remount');
    await js(`${sent}[2].reject(new Error('Retry failed'))`);
    await until(`document.querySelectorAll('.failed-send').length === 2 && !document.querySelector('${first} button:first-child').disabled`, 'the retry left exactly one copy');
    await click('.failed-send:first-child .failed-send-actions .text-button');
    await until("a11yDemo.held.removed.join() === 'file-2' && document.querySelectorAll('.failed-send').length === 1", 'discard unstages only its own file');
    await click('#send');
    await until(`${sent}[3]?.args[1] === 'Current draft' && ${sent}[3].args[2].join() === 'file-3' && !${sent}[3].args[3]`, 'the third draft sends without the earlier invitation or documents');
    await js("document.getElementById('input').focus()");
    await undo();
    assert.equal(await js("document.getElementById('input').value"), '', 'a sent draft has no undo history');
    await click('.failed-send-actions button:nth-child(2)');
    await until("!!document.querySelector('.invited-bots') && document.querySelector('.attachment-chip')?.textContent.includes('file-1.txt')", 'restore recovers the original invitation and document');
    await click('#send');
    await until(`${sent}.length === 5 && JSON.stringify(${sent}[0].args) === JSON.stringify(${sent}[4].args)`, 'restored message keeps its exact original payload');
    // A specialist must also decline replacement for a rejected file-only
    // message, even before the desktop learns that the draft is occupied.
    await select(other);
    const prior = await js("document.getElementById('input').value");
    await compose('');
    await until("orion.chats.list().then(view => !view.chats.find(item => item.active).hasDraft)", 'no earlier draft');
    await js(`a11yDemo.held.setDraft = orion.chats.setDraft;
      orion.chats.setDraft = async (_id, occupied) => occupied;
      orion.chats.submit = async () => { throw new Error('File refused'); }; true`);
    await attach(4);
    await click('#send');
    await until("document.querySelector('.failed-send')?.textContent.includes('file-4.txt') && !document.getElementById('input').value", 'only a failed file remains');
    await click('#start-conversation');
    await until(`document.activeElement?.textContent === 'Cancel' && document.querySelector('#conversation-start-confirm:disabled') &&
      document.getElementById('conversation-start-text').textContent.includes('draft')`, 'the unsent file protects the specialist');
    await check('specialist with an unsent file', { keys: false, required: ['#conversation-start-confirm'] });
    await press('Escape', 27);
    await until("document.activeElement?.id === 'start-conversation' && !!document.querySelector('.failed-send')", 'Cancel keeps the file');
    await click('.failed-send-actions button:nth-child(2)');
    await until("document.querySelector('.attachment-chip')?.textContent.includes('file-4.txt')", 'the file can still be restored');
    await click('.attachment-chip button');
    await js("orion.chats.setDraft = a11yDemo.held.setDraft; true");
    await compose(prior);
    await select(original);
  } finally {
    await js("if (a11yDemo.held.setDraft) orion.chats.setDraft = a11yDemo.held.setDraft; true");
    await js("a11yDemo.held.restore(); true");
  }
}

// Two dropdowns inside Escape-to-close containers. Browsing a list must not
// change a value, close the parent or submit the bookmark editor.
async function checkBookmarkPickers() {
  const filter = "document.querySelector('.browser-bookmark-filter')";
  await js(`${filter}.focus()`);
  await press('ArrowDown', 40);
  await until(`${filter}?.matches(':open') && document.activeElement === ${filter}.selectedOptions[0]`, 'open the bookmark filter on the current choice');
  await press('End', 35);
  await press('Escape', 27);
  await until(`document.activeElement === ${filter} && ${filter}.value === 'all'`, 'Escape leaves the library open and the filter unchanged');
  await press('ArrowDown', 40);
  await press('End', 35);
  await press('Enter', 13);
  await until(`${filter}?.querySelector('selectedcontent').textContent === 'Team 9'
    && document.querySelectorAll('.browser-bookmark').length === 1`, 'the chosen folder filters the list and appears in the button');
  await press('ArrowDown', 40);
  await press('Home', 36);
  await press('Enter', 13);
  await until("document.querySelectorAll('.browser-bookmark').length === 10", 'restore all folders');

  const field = "document.querySelector('#browser-bookmark-editor input[aria-label=Folder]')";
  const list = "document.getElementById('browser-bookmark-folders')";
  await click('[data-bookmark-id=b1] .browser-bookmark-edit');
  await until(`!!${field}`, 'edit the first bookmark');
  await js(`${field}.focus()`);
  await press('ArrowUp', 38);
  await until(`${list}?.querySelector('[aria-selected=true]')?.textContent === 'Team 0'
    && document.getElementById(${field}.getAttribute('aria-activedescendant'))?.textContent === 'Team 9'`, 'browse folders without replacing the draft');
  await check('bookmark folder suggestions', { keys: false });
  await press('Escape', 27);
  await until(`!${list} && document.activeElement === ${field} && ${field}.value === 'Team 0'`, 'dismiss only the suggestions');
  await press('ArrowUp', 38);
  await press('Enter', 13);
  await until(`!${list} && ${field}?.value === 'Team 9'`, 'Enter picks a folder without saving the bookmark');
  await js(`${field}.select()`);
  await window.webContents.insertText('7');
  await until(`${list}?.textContent === 'Team 7'`, 'typing narrows the suggestions');
  await js(`${field}.select()`);
  await window.webContents.insertText('Tea');
  await until(`${list}?.children.length === 10`, 'show the full list of matches');
  await press('Tab');
  await until(`!${list} && ${field}?.value === 'Tea' && document.activeElement.matches('#browser-bookmark-editor .wide input')`, 'Tab keeps a new folder name and moves to the note');
  await press('Escape', 27);
  await until("!document.getElementById('browser-bookmark-editor')", 'cancel the bookmark edit');
}

async function checkBrowserBookmarks() {
  const toggle = "document.getElementById('browser-toggle').click()";
  const address = "document.activeElement.id === 'browser-address'";
  const rows = "document.querySelectorAll('.browser-bookmark').length";
  await js(`a11yDemo.deliver({ type: 'browser-bookmarks', bookmarks: Array.from({ length: 10 }, (_, i) => ({
    id: 'b' + (i + 1), title: 'Supplier ' + i, url: 'https://example.invalid/' + i, folder: 'Team ' + i,
  })) })`);
  await until(`${rows} === 4 && !document.querySelector('.browser-empty .search-field')`, 'only recent bookmarks on the start page');
  await js("document.getElementById('browser-library-toggle').click()");
  await until(`${rows} === 10 && !document.getElementById('browser-address')`, 'the whole collection with a single search field');
  await check('browser bookmarks', { required: ['#browser-library-page', 'select.browser-bookmark-filter'] });
  await checkBookmarkPickers();
  await js("document.querySelector('#browser-library input').focus()");
  await window.webContents.insertText('Supplier 9');
  await until(`${rows} === 1 && document.querySelector('.browser-bookmark').dataset.bookmarkId === 'b10'`, 'search past recent bookmarks');
  await js("a11yDemo.deliver({ type: 'browser-shortcut', action: 'address' })");
  await until(address, 'Ctrl+L goes back to the address');
  await js(toggle);
  await until("!document.getElementById('browser-panel')", 'browser closes');
  await js("a11yDemo.deliver({ type: 'browser-bookmarks', bookmarks: [] }); document.getElementById('input').focus()");
  await js(toggle);
  await until("!!document.getElementById('browser-address')", 'browser reopens');
  await settle();
  if (!await js("document.activeElement.id === 'input'")) throw new Error('An old Ctrl+L took focus from the message box.');
}

// Each title also matches the next query. Filtering the previous result a
// second time would still show it while waiting for this bot's history.
async function checkAddressSuggestions() {
  const field = "document.getElementById('browser-address')";
  const calls = 'window.a11yDemo.calls';
  const results = "document.getElementById('browser-suggest')?.textContent";
  const search = async text => {
    await js(`${field}.focus(); ${field}.select()`);
    await window.webContents.insertText(text);
    await until(`${calls}.last === '${text}'`, 'history for ' + text);
  };
  const answer = (index, title) => js(`${calls}[${index}]([{ title: '${title}', url: 'https://example.invalid/${index}', at: new Date().toISOString() }])`);
  await js("window.a11yDemo.holdRequests('history')");
  try {
    await search('jan');
    await search('feb');
    await answer(1, 'feb report');
    await until(`${results}?.includes('feb report')`, 'new suggestions');
    await answer(0, 'jan feb report');
    await check('browser suggestions', { keys: false });
    if (!await js(`${results}?.includes('feb report') && !${results}?.includes('jan feb report')`)) throw new Error('A late result replaced the current suggestion.');
    await search('report');
    if (await js(`${results}?.includes('feb report') || ${calls}.length !== 3`)) throw new Error('Previous suggestions survived the query change or reloaded on a redraw.');
    await answer(2, 'Latest report');
    await until(`${results}?.includes('Latest report')`, 'last suggestion');
    await press('Escape', 27);
    await until(`!${results}`, 'Escape dismisses suggestions');
  } finally { await js(`${calls}.restore()`); }
}

// A second click can put back the original choice before the first save returns.
async function checkThemeChanges() {
  const calls = 'window.a11yDemo.calls';
  const theme = "document.querySelector('#setting-theme [aria-pressed=true]')?.textContent";
  await js("window.a11yDemo.holdRequests('preferences')");
  try {
    await js("document.querySelector('#setting-theme button:last-child').click()");
    await until(`${calls}.length === 1 && ${theme} === 'Dark'`, 'preview dark theme');
    await js("document.querySelector('#setting-theme button:first-child').click()");
    await until(`${calls}.length === 2 && ${theme} === 'System'`, 'restore system before the first save');
    await js(`${calls}[0]({ theme: 'dark' })`);
    await settle();
    if (await js(`${theme} !== 'System'`)) failures.push('the first save reversed the second theme choice');
    await js(`window.orion.preferences().then(original => ${calls}[1](original))`);
    await until("document.querySelector('.settings-status')?.textContent.includes('Saved')", 'theme saved');
  } finally { await js(`${calls}.restore()`); }
  const motion = "document.getElementById('animate-bots')";
  const wasOn = await js(`${motion}.checked`);
  await js(`${motion}.focus()`);
  for (const enabled of [!wasOn, wasOn]) {
    await press(' ', 32);
    await until(`window.orion.preferences().then(value => value.animateBots === ${enabled} && ${motion}.checked === ${enabled}
      && localStorage.getItem('orion.animateBots') === '${enabled ? 1 : 0}')`, 'motion choice persists with the desktop preferences');
  }
}

// A setting's Help link opens Help by keyboard, and Settings comes back to the
// same page. The desktop smoke test checks the manual's own headings.
async function checkHelpLink() {
  await js("document.querySelector('#settings-automatic-work .settings-link').focus()");
  await press(' ', 32);
  await until("document.querySelector('.help-article')?.textContent.includes('In the app')", 'the Help link opens Help');
  // The demo's stand-in topic lacks the heading, so focus goes to the article.
  await until("document.activeElement === document.querySelector('.help-article')", 'focus follows the Help link');
  await js("document.getElementById('settings').click()");
  await until("!!document.getElementById('settings-panel-behavior')", 'Settings returns to the same page');
}

// A failed read must leave the rule editor locked until the list is known.
// Double-clicking Retry makes one request and never submits a rule.
async function checkRulesRetry() {
  const calls = 'window.a11yDemo.calls';
  const retry = "document.querySelector('#settings-permissions .load-error button')";
  const add = "document.querySelector('#settings-permissions .settings-group-head button')";
  await js("window.a11yDemo.holdRequests('rules')");
  try {
    await js("document.getElementById('settings-tab-permissions').click()");
    await until(`${calls}.length === 1`, 'read saved rules');
    await js(`${calls}[0](null)`);
    await until(`${retry} && ${add}?.disabled`, 'offer a retry before editing rules');
    await check('settings: retry rules', { from: 'place-back', required: ['#settings-permissions .load-error button'] });
    await js(`${retry}.click(); ${retry}.click()`);
    await until(`${calls}.length === 2 && ${retry}?.disabled`, 'one retry in progress');
    await js(`${calls}.restore(); window.orion.permissions().then(value => ${calls}[1](value))`);
    await until(`!${retry} && !${add}.disabled`, 'the loaded list can be edited');
  } finally { await js(`${calls}.restore()`); }
}

async function checkSettingsSearch() {
  const size = window.getContentSize();
  window.setContentSize(320, 430);
  try {
    await until("innerWidth <= 321", 'compact settings');
    const focus = async () => {
      await shortcut(',');
      await until(`document.activeElement.id === 'settings-search'
        && document.activeElement.getBoundingClientRect().top >= document.querySelector('.settings-page').getBoundingClientRect().top`,
        'settings search is focused and visible');
    };
    await focus();
    await window.webContents.insertText('bot animations');
    await until("document.querySelector('.settings-results button')?.textContent.includes('Animate bot avatars')", 'search by phrase');
    await check('settings search', { keys: false });
    await press('Enter', 13);
    await until(`document.activeElement.id === 'animate-bots'
      && document.activeElement.closest('.setting-toggle').getBoundingClientRect().bottom <= innerHeight`, 'jump to motion preferences');
    await js("document.querySelector('.settings-panel').scrollTop = 10000");
    await until(`document.querySelector('.settings-panel').scrollTop > 0
      && document.querySelector('.settings-compact').getBoundingClientRect().top >= document.querySelector('.place-nav').getBoundingClientRect().bottom`,
      'compact navigation stays visible at the bottom');
    // The data page can grow after the transfer section has been focused.
    await js("a11yDemo.holdRequests('storage')");
    try {
      await focus();
      await window.webContents.insertText('import and export');
      await until("document.querySelector('.settings-results button')?.textContent.includes('Import and export')", 'find data transfer');
      await press('Enter', 13);
      const result = "document.activeElement.id === 'settings-transfer-title'";
      await until(`${result} && a11yDemo.calls.length === 1`, 'data transfer before storage loads');
      await js(`a11yDemo.calls.restore(); orion.diagnostics().then(data => a11yDemo.calls[0]({ ...data, dataFolder: 'Long folder name '.repeat(16) }))`);
      await until(`document.getElementById('settings-storage').textContent.includes('Long folder name')
        && ${result} && document.activeElement.getBoundingClientRect().bottom <= innerHeight`, 'result stays in view after storage loads');
    } finally { await js("a11yDemo.calls.restore()"); }
    await focus();
    await window.webContents.insertText('custom tools');
    await until("!!document.querySelector('.settings-results button')", 'find custom tools');
    await press('Enter', 13);
    await until("document.activeElement.id === 'settings-custom-tools-title'", 'search opens the matching section');
    await focus();
    await window.webContents.insertText('token prices');
    await until("document.querySelector('.settings-results button')?.textContent.includes('Token prices')", 'find token prices');
    await press('Enter', 13);
    await until("document.activeElement.id === 'settings-prices-title' && document.querySelector('.settings-more').open", 'search opens the folded section');
    await focus();
    await window.webContents.insertText('dark mode');
    await until("document.querySelector('.settings-results button')?.textContent.includes('Appearance')", 'search again');
    await press('Escape', 27);
    await until("document.activeElement.id === 'settings-search' && !document.activeElement.value", 'clear search');
    await press('Escape', 27);
    await until("!!document.getElementById('input')", 'return to bot from empty search');
  } finally { window.setContentSize(...size); }
  await until("innerWidth > 760", 'restore the main window');
}

// The release guide can open in a wide window and stay open as it narrows.
// A direct jump must return to that topic without a stale spotlight.
async function checkReleaseGuide() {
  const size = window.getContentSize();
  await js("document.getElementById('settings-tab-updates').click()");
  await until("!!document.querySelector('#settings-tour .tour-news')", 'release guide');
  await js("document.querySelector('#settings-tour .tour-news').click()");
  const topic = "document.querySelector('.tour-list li:last-child button')";
  await until(`!!${topic}`, 'selectable release topics');
  await check('release guide', { keys: false });
  window.setContentSize(320, 430);
  try {
    await until(`innerWidth <= 320 && (() => {
      const r = document.querySelector('.tour-card').getBoundingClientRect();
      return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    })()`, 'the whole guide stays in view');
    await js(`${topic}.focus()`);
    await press(' ', 32);
    await until("!!document.querySelector('.tour-back') && document.activeElement?.matches('.tour-next')", 'jump straight to a topic');
    await press('ArrowLeft', 37);
    await until(`${topic} === document.activeElement && !document.querySelector('.tour-spotlight')`, 'Back restores the topic without highlighting the old target');
    await press('Escape', 27);
    await until("!document.querySelector('.tour-layer')", 'close guide');
  } finally { window.setContentSize(...size); }
  await until("innerWidth > 760", 'restore the setup window');
}

async function checkCreation(kind, botId) {
  const saves = 'window.a11yDemo.calls';
  const selector = { task: '.task-dialog[open] .bot-editor', bot: '.bot-editor', memory: 'form[aria-label="Add a memory"]' }[kind];
  const form = `document.querySelector(${JSON.stringify(selector)})`;
  const name = `${form}.querySelector('input')`;
  await js(`window.a11yDemo.holdRequests(${JSON.stringify(kind)}); ${name}.focus(); ${name}.select()`);
  await window.webContents.insertText('Morning review');
  try {
    if (kind === 'memory') {
      await composingKey('Enter');
      await composingKey('Escape');
      assert.equal(await js(`${name}.value`), 'Morning review', 'candidate keys keep the memory draft');
    }
    for (const attempt of [1, 2]) {
      if (kind !== 'bot' && attempt === 1) {
        await js(`${form}.querySelector('textarea').focus()`);
        await window.webContents.insertText('Review the morning list.');
      }
      await js(`${form}.requestSubmit(); ${form}.requestSubmit()`);
      await until(`${name}.matches(':disabled') && !${form}.querySelector('.form-error')`, 'pending save protects the draft');
      await press('Escape', 27);
      if (await js(`${saves}.length !== ${attempt}`)) throw new Error('Repeated submission added a duplicate.');
      if (kind === 'task' && await js(`${saves}.last.botId`) !== botId) throw new Error('A task was sent to the wrong bot.');
      if (kind === 'memory' && await js(`${saves}.last`) !== botId) throw new Error('A memory was sent to the wrong bot.');
      if (kind === 'bot' && !await js(`${saves}.last.schedule === null && ${saves}.last.firstTask === null && ${saves}.last.workMode === 'manual' &&
        ${saves}.last.computer.ownFolder && ${saves}.last.computer.ownBrowser && ${saves}.last.mission.startsWith('Help with requests')`)) {
        throw new Error('A custom bot should start on demand, with default instructions only when left blank.');
      }
      await js(`${saves}[${attempt - 1}]()`);
      await until(`${form}.querySelector('[role=alert]')?.textContent === 'Sample refusal' &&
        ${name}.matches(':enabled') && ${name}.value === 'Morning review'`, 'a failed save keeps the form open for retry');
    }
  } finally { await js(`${saves}.restore()`); }
}

async function click(selector) {
  const node = `document.querySelector(${JSON.stringify(selector)})`;
  await until(`!!${node}`, selector);
  await js(`${node}.click()`);
}

async function checkTaskSources(id) {
  const field = "document.querySelector('.task-dialog textarea')";
  const enter = async text => {
    await js(`${field}.focus(); ${field}.select()`);
    await window.webContents.insertText(text);
  };
  const status = source => `document.querySelector('[data-source="${source}"] dd')?.textContent`;
  const google = '.source-review [aria-label="Review Gmail in Accounts"]';
  await js("window.a11yDemo.sampleAccounts(); window.a11yDemo.updateGoogle({ scheduled: false, granted: ['gmail'] })");
  try {
    await enter('Check my inbox.');
    await until("document.querySelector('.source-review')?.textContent.includes('Sources unknown')", 'an ambiguous inbox does not imply a provider');
    await click('.source-review .text-button');
    await js(`(() => { const select = document.querySelector('.source-picker select');
      select.value = 'gmail'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await click('.source-picker .outline-button');
    await until(`${status('gmail')}?.includes('Available now')`, 'a Gmail-only account is available in chat');
    assert.equal(await js(`${field}.value`), 'Check my inbox.', 'confirming a source for preview preserves the task');
    assert.doesNotMatch(await js("document.querySelector('.source-review').textContent"), /Calendar|Microsoft|Browser/);
    if (id === 'main') {
      await check('Gmail in chat only', { keys: false });
      await click(google);
      await until("!!document.querySelector('.account-dialog:modal #settings-connection-google .account-access')", 'review only the requested account');
      assert.equal(await js("document.querySelectorAll('.account-dialog .app-row').length"), 1);
      await check('task editor · Google account', { keys: false });
      await press('Escape', 27);
      await until(`!document.querySelector('.account-dialog') && ${field}?.value === 'Check my inbox.'`, 'account review preserves the draft');
    }
    await js('window.a11yDemo.updateGoogle({ scheduled: true })');
    await click('.task-sources .text-button');
    await until(`${status('gmail')}?.includes('Available on schedule')`, 'the rechecked Gmail account has scheduled access');
    if (id !== 'main') {
      await enter('Read Gmail and check the supplier website.');
      await until(`${status('browser')}?.includes('background scheduler has no browser') && ${status('browser')}.includes('separate website sign-ins')`,
        'the specialist website needs its own desktop browser');
      assert.match(await js(status('gmail')), /Available on schedule/);
      await check('specialist task · Gmail and browser', { keys: false });
    }
    await js('window.a11yDemo.updateGoogle({ botIds: [] })');
    await click('.task-sources .text-button');
    await until(`${status('gmail')}?.includes('doesn’t have access')`, 'revoked access disappears on recheck');
    assert.doesNotMatch(await js(status('gmail')), /work@example/);
    assert.deepEqual(await js("window.a11yDemo.accountCalls"), [], 'looking at an account does not change or refresh it');
    await enter('Check the working folder.');
    await until("!!document.querySelector('[data-source=folder] button') && !document.querySelector('[data-source=gmail]')",
      'the folder action replaces unrelated account information');
  } finally {
    await js("window.a11yDemo.restoreAccounts()");
    await enter('Review the morning list.');
  }
}

async function checkTaskEditor(id, name) {
  await js("document.getElementById('new-task').focus()");
  await press(' ', 32);
  await until("!!document.querySelector('.task-dialog[open] .when-fields')", 'new task dialog');
  if (await js("document.querySelector('.task-dialog[open] h2').textContent.trim()") !== name) {
    failures.push('new task: the owner does not match the selected bot');
  }
  await check(`new scheduled task for ${name}`, { keys: false });
  await checkTaskSources(id);
  await checkCreation('task', id === 'main' ? null : id);
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]') && document.activeElement.matches('#new-task')", 'Escape returns to the bot’s task list');
}

async function checkPstack(id) {
  const dialog = 'dialog[open] .skill-editor';
  const owners = 'window.a11yDemo.owners';
  await click('main[aria-label=Skills] .add-skill .primary-button');
  await until("document.activeElement.matches('.add-skill [role=menuitem]:first-child')", 'Add skill puts teaching first');
  await check('Add skill menu', { keys: false });
  await press('End', 35);
  await until("document.activeElement.textContent.includes('pstack')", 'pstack import is under Add skill');
  await press(' ', 32);
  await until(`document.querySelector('${dialog} select')?.options.length === 2 && document.querySelector('${dialog} .primary-button')?.disabled`,
    'adding a skill requires a review');
  await js(`(() => { const select = document.querySelector('${dialog} select');
    select.value = 'example'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(`document.querySelector('${dialog} textarea[readonly]')?.value.includes('<strong>exact text</strong>')
    && !document.querySelector('${dialog} .primary-button').disabled && ${owners}.preview === '${id}'`, 'the skill preview shows literal Markdown for the right bot');
  await check('pstack review', { keys: false });
  await js(`document.querySelector('${dialog} .primary-button').focus()`);
  await press(' ', 32);
  await until(`!document.querySelector('dialog[open]') && ${owners}.install?.id === '${id}' && ${owners}.install?.review === 'review'`,
    'adding a skill uses the reviewed version and owner');
}

async function selectBotTab(label) {
  const button = `[...document.querySelectorAll('.bot-sections button')].find(item => item.textContent === ${JSON.stringify(label)})`;
  await js(`${button}.click()`);
  await until(`document.querySelector('.place')?.dataset.place === 'bots' && ${button}?.getAttribute('aria-pressed') === 'true'`,
    `${label} stays selected in bot settings`);
}

// Shared results, a Lab the demo has off. Show it with one published result
// and one this bot reads, then try each control with the keyboard.
async function checkSharedResults(id) {
  await js(`(() => {
    const latest = { version: 2, published: new Date(Date.now() - 7_200_000).toISOString(), expires: new Date(Date.now() - 3_600_000).toISOString() };
    const view = { bots: [{ id: null, name: 'Gizmo' }, { id: '${id}', name: 'This bot' }], tasks: [{ id: '0123abcd', name: 'Weekly check' }], results: [
      { id: 'one', name: 'Weekly figures', publisher: { bot: 'This bot', task: 'Weekly check' }, publishes: true, readers: [null], expiresHours: 24, latest },
      { id: 'two', name: 'Open incidents', publisher: { bot: 'Gizmo', task: null }, publishes: false, readers: ['${id}'], expiresHours: null, latest },
      { id: 'three', name: 'Old figures', publisher: null, publishes: false, readers: ['${id}'], expiresHours: null, latest }] };
    window.a11yLabs = orion.labs;
    orion.labs = async () => ({ blocked: false, labs: [{ id: 'shared-results', on: true }] });
    const answer = () => structuredClone(view);
    Object.assign(orion.sharedResults, { view: async () => answer(),
      versions: async () => ({ name: 'Weekly figures', versions: [2, 1].map(version => ({ ...latest, version, run: null, summary: 'Up 4%.', data: '{ "total": 1200 }', sources: ['Ledger'] })) }),
      setReader: async (_bot, id, reader, on) => { const result = view.results.find(item => item.id === id); result.readers = result.readers.filter(item => item !== reader).concat(on ? [reader] : []); return answer(); },
      remove: async (_bot, id) => { view.results = view.results.filter(item => item.id !== id); return answer(); } });
  })()`);
  await js("document.getElementById('place-back').click()");
  await until("!document.querySelector('.bots-page')", 'leave the settings to load the Lab');
  await botAction(id, 'Bot settings');
  await until("[...document.querySelectorAll('.bot-sections button')].some(item => item.textContent === 'Shared results')", 'the Lab shows its tab');
  await selectBotTab('Shared results');
  await until("!!document.querySelector('.shared-results details')", 'the results load');
  await js("document.querySelector('.shared-results details summary').focus()");
  await press(' ', 32);
  await until("document.querySelector('.shared-results details').open", 'the readers open from the keyboard');
  await check('shared results', { from: 'place-back', required: ['.shared-results .page-actions .primary-button', '.shared-results details summary',
    '.shared-results details input', '.shared-results select', '.shared-results .danger-button'] });
  await js("document.querySelectorAll('.shared-results details input')[1].focus()");
  await press(' ', 32);
  await until("document.querySelector('.shared-results [role=status]').textContent.includes('may read it now') && document.activeElement.matches('.shared-results details input:checked')",
    'choosing a reader saves, is said and keeps the keyboard there');
  await js("document.querySelector('.shared-results .settings-group .outline-button').focus()");
  await press(' ', 32);
  await until("document.querySelector('.shared-result-dialog:modal')?.textContent.includes('Up 4%.')", 'the published content opens');
  await check('shared result content', { keys: false });
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]') && document.activeElement.matches('.shared-results .outline-button')", 'Escape returns to View');
  await js("document.querySelector('.shared-results .page-actions .primary-button').focus()");
  await press(' ', 32);
  await until("document.activeElement.matches('.shared-result-dialog input')", 'a new result starts at its name');
  await check('new shared result', { keys: false });
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]')", 'Escape leaves the new result');
  await js("document.querySelector('.shared-results .danger-button').focus()");
  await press(' ', 32);
  await press(' ', 32);
  await until("!document.querySelector('.shared-results').textContent.includes('Weekly figures') && document.querySelector('.shared-results').contains(document.activeElement)",
    'deleting asks twice and keeps the keyboard in the list');
  await js("orion.labs = window.a11yLabs; delete window.a11yLabs; document.getElementById('place-back').click()");
  await until("!document.querySelector('.bots-page')", 'leave the shared results');
  await botAction(id, 'Bot settings');
  await until("!!document.querySelector('.bot-sections')", 'the bot settings again');
}

// A creation draft may still belong to the window. It must not offer
// Start over on an existing profile, even after switching tabs and saving.
async function checkProfileSave() {
  const calls = 'window.a11yDemo.calls';
  const form = "document.querySelector('.bot-editor')";
  await js("window.a11yDemo.holdRequests('profile')");
  try {
    await click('.bot-editor [type=submit]');
    await until(`${calls}.length === 1`, 'save the profile');
    await js(`window.orion.bots.view().then(view => ${calls}[0](view))`);
    await until(`${form}.querySelector('[role=status]')?.textContent === 'Profile saved.'`, 'the profile save is confirmed');
    assert.equal(await js(`${form}.textContent.includes('Start over')`), false);
    assert.ok(await js(`${form}.querySelector('[role=status]').getBoundingClientRect().top >=
      ${form}.querySelector('.bot-fields').getBoundingClientRect().bottom`), 'the confirmation clears the profile controls');
    await click('.bot-editor [type=submit]');
    await until(`${calls}.length === 2`, 'save the same profile again');
    await js(`${calls}[1]()`);
    await until(`${form}.querySelector('[role=alert]')?.textContent === 'Sample refusal'`, 'the next save was refused');
    assert.equal(await js(`!!${form}.querySelector('[role=status]')`), false, 'a refusal replaces the earlier success');
  } finally { await js(`${calls}.restore()`); }
}

async function checkAppearanceSave() {
  const calls = 'window.a11yDemo.calls';
  await js("window.a11yDemo.holdRequests('preferences')");
  try {
    await click('.avatar-editor [aria-label=Blue]');
    await click('.avatar-editor .primary-button');
    await until(`${calls}.length === 1`, 'the appearance write is pending');
    assert.equal(await js("!!document.querySelector('.avatar-editor [role=status]')"), false, 'wait for the write to succeed');
    await js(`${calls}[0]()`);
    await until("!!document.querySelector('.avatar-editor [role=alert]')", 'a failed appearance save is reported in the editor');
    assert.equal(await js("!!document.querySelector('.toast[role=alert]')"), false, 'only the editor reports its failed save');
    assert.ok(await js("!!document.querySelector('.avatar-editor [aria-label=Blue][aria-pressed=true]')"), 'keep the unsaved choice');
  } finally { await js(`${calls}.restore()`); }
  await click('.avatar-editor .primary-button');
  await until("document.querySelector('.avatar-editor [role=status]')?.textContent === 'Appearance saved.'", 'retry the appearance save');
}

// Possible conflicts and Facts to check on the Memory tab, with two facts the
// demo's own memories do not hold. The tab reads them once, as it opens.
async function addMemoriesToReview() {
  await js(`(() => {
    const { memories, memoryConflicts, memorySourceStates } = orion;
    window.a11yDemo.memories = { memories, memoryConflicts, memorySourceStates };
    const fact = (name, server) => ({ name, description: 'The compliance scanner runs on ' + server, content: 'Read from the server list.', type: 'fact',
      status: 'active', provenance: 'user-explicit', updated: '2026-01-05T10:00:00.000Z', revision: '0'.repeat(64), project: null, application: null,
      replaces: null, replacedBy: null, learnedFrom: null, recheck: true, source: { file: '/work/servers.csv', at: null } });
    orion.memories = async bot => [...await memories(bot), fact('scan-server', 'SCAN01'), fact('scanner-host', 'SCAN02')];
    orion.memoryConflicts = async () => ({ more: false, pairs: [['scan-server', 'scanner-host'].map(name => ({ name, revision: '0'.repeat(64) }))] });
    orion.memorySourceStates = async () => ({ 'scan-server': 'changed', 'scanner-host': 'missing' });
  })()`);
}

async function checkMemoryReviews() {
  try {
    const actions = '.bots-page .memory-status-actions';
    const choose = label => js(`[...document.querySelectorAll('${actions} button')].find(button => button.textContent.startsWith('${label}')).click()`);
    await until(`document.querySelector('${actions}')?.textContent.includes('Possible conflicts (1)')`, 'the conflict is counted');
    await choose('Possible conflicts');
    await until("!!document.querySelector('.bots-page [aria-label=\"Possible conflicts\"] article')", 'the pair is listed');
    await check('Memory · Possible conflicts', { from: 'place-back' });
    await choose('Facts to check');
    await until("document.querySelector('.bots-page [data-memory-name=\"scan-server\"]')?.textContent.includes('Source changed')", 'the changed source is marked');
    await check('Memory · Facts to check', { from: 'place-back' });
  } finally { await js('Object.assign(orion, window.a11yDemo.memories); true'); }
}

async function checkLibraryTabs(id) {
  const main = id === 'main';
  const owner = JSON.stringify(main ? null : id);
  const owners = 'window.a11yDemo.owners';
  await botAction(id, 'Bot settings');
  await until("!!document.querySelector('.bot-sections')", 'the bot settings tabs');
  const profileName = "document.querySelector('.bot-editor .bot-fields input')";
  if (!main) {
    await js(`${profileName}.focus(); ${profileName}.select()`);
    await window.webContents.insertText('Unsaved bot name');
  }
  if (main) await addMemoriesToReview();
  for (const [label, method] of [['Skills', 'skills'], ['Memory', 'memories']]) {
    await js(`delete ${owners}.learning; delete ${owners}.${method}`);
    await selectBotTab(label);
    const panel = `.bots-page section[aria-label="${label}"]`;
    await until(`document.querySelector('${panel}')?.offsetWidth && ${owners}.${method} === ${owner} && ${owners}.learning === ${owner}`,
      `${label} and suggestions belong to the selected bot`);
    assert.equal(await js("document.querySelectorAll('.place main').length"), 1);
    const required = label === 'Skills' ? [panel + ' .page-header .primary-button'] :
      [panel + ' .bot-notebook .page-header .primary-button', panel + ' [aria-label="Relevant facts"] .page-header .primary-button'];
    await check(`${main ? 'Gizmo' : 'specialist'} settings · ${label}`, { from: 'place-back', required });
  }
  if (main) return checkMemoryReviews();
  await click('.bots-page section[aria-label="Relevant facts"] .page-header .primary-button');
  const summary = 'document.querySelector(\'form[aria-label="Add a memory"] input\')';
  await until(`${summary} === document.activeElement`, 'the memory summary receives focus');
  await window.webContents.insertText('Unsaved memory');
  await selectBotTab('Profile');
  assert.equal(await js(`${profileName}.value`), 'Unsaved bot name');
  await checkProfileSave();
  await selectBotTab('Memory');
  assert.equal(await js(`${summary}.value`), 'Unsaved memory');
}

async function checkSkillDrafts(id) {
  const input = "document.getElementById('input')";
  const use = '.failed-send-actions button:first-child';
  const addSkill = async label => {
    await click('main[aria-label=Skills] .add-skill .primary-button');
    const item = `[...document.querySelectorAll('.add-skill [role=menuitem]')].find(button => button.textContent.startsWith('${label}'))`;
    await until(`!!${item}`, label + ' is available in Add skill');
    await js(`${item}.click()`);
  };
  const files = 'window.a11yDemo.files';
  await js('window.a11yDemo.enableAttachments()');
  try {
    await addSkill('Create with guidance');
    await until(`document.querySelector('.bot-item.selected')?.dataset.botId === '${id}'
      && ${input}?.value.startsWith('Unfinished note')
      && document.querySelector('.failed-send-text')?.textContent === '/author-skill '`, 'teaching keeps a specialist’s command separate');
    const note = await js(`${input}.value`);
    assert.ok(!note.includes('/author-skill'));
    assert.deepEqual(await js("[...document.querySelectorAll('.failed-send-actions button')].map(b => b.textContent)"), ['Use command', 'Discard']);
    assert.ok(await js(`document.querySelector('${use}').disabled`));
    await check('Skill command beside a draft', { keys: false });
    await compose('');
    await click(use);
    await until(`${input}.value === '/author-skill ' && !document.querySelector('.failed-send')`, 'using the shortcut only drafts the command');
    await compose('');
    await botAction(id, 'Skills');
    await addSkill('Create with guidance');
    await until(`${input}?.value === '/author-skill '`, 'teaching can use an empty draft directly');
    await compose('');
    await click('#attach');
    await click('#attach-files');
    await until(`${files}.opened`, 'the picker has the specialist’s draft');
    await js(`${files}.picker.resolve([{ id: 'notes', name: 'private.txt', size: 6, kind: 'text' }])`);
    await until("!!document.querySelector('.attachment-chip')", 'only a file is staged');
    await botAction(id, 'Skills');
    await addSkill('Teach from a source');
    await until(`document.querySelector('.failed-send-text')?.textContent === '/learn '
      && ${input}?.value === '' && document.querySelector('${use}').disabled
      && document.querySelector('.attachment-name')?.textContent === 'private.txt'`, 'learning leaves a file-only draft untouched');
    assert.deepEqual(await js(`${files}.sent`), []);
    await send('Check my notes');
    await until(`!document.querySelector('${use}').disabled`, 'the command is ready after sending the original draft');
    await click(use);
    await until(`${input}.value === '/learn ' && !document.querySelector('.attachment-chip')`, 'the command has no file');
    await send('/learn a workflow');
    assert.deepEqual(await js(`${files}.sent.map(({ text, ids }) => [text, ids])`), [['Check my notes', ['notes']], ['/learn a workflow', []]]);
    await botAction(id, 'Skills');
    await addSkill('Teach from a source');
    await until(`${input}?.value === '/learn '`, 'learning can use an empty draft directly');
    // The bot opens before its restored conversation is ready. The last
    // restore and the ready status can both arrive in one render.
    await compose('');
    await botAction(id, 'Skills');
    await js('a11yDemo.holdBotOpen()');
    await addSkill('Create with guidance');
    await js(`orion.chats.list().then(view => {
      a11yDemo.deliver({ type: 'chats:status', ...view, chats: view.chats.map(item =>
        item.id === view.activeChatId ? { ...item, ready: false } : item) });
      a11yDemo.releaseOpen();
    })`);
    await until(`!!${input} && !document.querySelector('.place')`, 'the chat opens while still restoring');
    await nextPaint();
    assert.equal(await js(`${input}.value`), '', 'no command before the chat is ready');
    await js(`orion.chats.list().then(view => {
      a11yDemo.deliver({ type: 'restore-input', chatId: view.activeChatId, text: ${JSON.stringify(note)} });
      a11yDemo.deliver({ type: 'chats:status', ...view });
    })`);
    await until(`${input}.value === ${JSON.stringify(note)} && document.querySelector('.failed-send-text')?.textContent === '/author-skill '`,
      'the restored draft wins and the command stays available separately');
    await click('.failed-send-actions .text-button');
    await until("!document.querySelector('.failed-send')", 'only the shortcut is discarded');
    await botAction(id, 'Skills');
    await click('[data-skill-name=ask_bot] .row-head');
    await click('[data-skill-name=ask_bot] .row-actions button');
    await until(`${input}?.value === ${JSON.stringify(note + '\n\nUse ask_bot to get a second opinion. @')}
      && !!document.querySelector('#suggestions.bot-options') && !document.querySelector('.failed-send')`, 'a prose invitation still appends to the note');
    await compose(note);
  } finally { await js(`${files}.restore()`); }
}

async function checkBotLibraries(id, name) {
  const owners = 'window.a11yDemo.owners';
  await js('window.a11yDemo.watchLibraries()');
  try {
    await checkLibraryTabs(id);
    await checkLibraryTabs('main');
    assert.equal(await js('!!document.querySelector(\'form[aria-label="Add a memory"]\')'), false, 'changing bots clears drafts');
    for (const [label, method] of [['Skills', 'skills'], ['Memory', 'memories']]) {
      await js(`delete ${owners}.learning`);
      await botAction(id, label);
      await until(`document.querySelector('.place-nav h1')?.textContent === ${JSON.stringify(name + ' · ' + label)}
        && ${owners}.${method} === '${id}' && ${owners}.learning === '${id}'`, `${name}’s ${label} and learning suggestions`);
      await check(`${name}’s ${label}`, { from: 'place-back', required: ['.page-header .primary-button'] });
      if (label === 'Skills') {
        await checkPstack(id);
        await checkSkillDrafts(id);
      } else {
        await click('main[aria-label=Memory] [aria-label="Relevant facts"] .page-header .primary-button');
        await until("!!document.querySelector('form[aria-label=\"Add a memory\"]')", 'memory editor');
        await checkCreation('memory', id);
        // Changing the menu owner on the same page must drop this unsaved draft.
        await botAction('main', 'Memory');
        await until(`${owners}.memories === null && ${owners}.learning === null
          && !document.querySelector('form[aria-label="Add a memory"]')`, 'Gizmo’s memory opens without the specialist’s draft');
        await check('Gizmo memory', { from: 'place-back' });
      }
    }
    await js(`delete ${owners}.learning`);
    await botAction('main', 'Skills');
    await until(`${owners}.skills === null && ${owners}.learning === null`, 'Gizmo’s skills load separately');
    await check('Gizmo skills', { from: 'place-back' });
  } finally { await js(`${owners}.restore()`); }
}

// The schedule can update before deletion finishes cleaning up the bot's files.
async function checkBotRemovalRefresh(id, failCleanup, fromTask = false) {
  if (fromTask) {
    await js(`a11yDemo.deliver({ type: 'open-run', jobId: '${id}' })`);
    await until("!!document.querySelector('.bots-page #new-task')", 'the task opens its bot’s settings');
    await settle();
  } else {
    await botAction(id, 'Bot settings');
    await until("!!document.querySelector('.bot-editor')", 'editing the bot to remove');
  }
  await botAction(id, 'Delete');
  await js("a11yDemo.holdRequests('profile')");
  try {
    await click('.delete-bot [type=submit]');
    await until(`a11yDemo.calls.last === '${id}'`, 'removing the selected bot');
    await js(`(async () => {
      const saved = orion.bots.view, view = await saved();
      const updated = { ...view, bots: view.bots.filter(bot => bot.id !== '${id}') };
      orion.bots.view = async () => updated;
      a11yDemo.calls.restoreView = () => { orion.bots.view = saved; };
      a11yDemo.calls.finish = () => a11yDemo.calls[0](${failCleanup} ? null : updated);
      a11yDemo.deliver({ type: 'schedule-changed' });
    })()`);
    await until(`!document.querySelector('${botRow(id)}')`, 'the sidebar updates before the reply');
    assert.ok(await js("!!document.querySelector('dialog[open] .delete-bot[aria-busy=true]')"), 'the review stays open until the reply');
    await js("a11yDemo.calls.finish()");
    if (failCleanup) {
      await until("document.querySelector('.delete-bot .form-error')?.textContent.includes('Sample refusal') && document.querySelector('.delete-bot [type=submit]').disabled",
        'a cleanup error stays visible without offering to remove the bot twice');
      await click('.delete-bot .text-button');
    }
    await until("!document.querySelector('dialog[open], .bots-page') && !!document.querySelector('[data-bot-id=main].selected')",
      'the completed deletion leaves the removed bot’s settings');
  } finally { await js("a11yDemo.calls.restore(); a11yDemo.calls.restoreView?.(); a11yDemo.deliver({ type: 'schedule-changed' })"); }
  await until(`!!document.querySelector('${botRow(id)}')`, 'restore the example bot');
}

async function checkBotProfiles() {
  await click('#new-bot');
  await until("!!document.querySelector('.bot-editor input')", 'the profile loads');
  await until("document.activeElement.matches('.creation-dialog:modal .bot-editor input')", 'bot name takes focus in the dialog');
  assert.ok(await js("document.querySelector('.bot-editor [type=submit]').disabled"), 'a bot needs a name');
  await window.webContents.insertText('Draft bot');
  await js(`(() => {
    const account = orion.connections, apps = account.apps;
    const microsoft = account.status, google = apps.status;
    window.sampleReads = 0;
    account.status = apps.status = () => { sampleReads++; throw new Error('The preview must be offline'); };
    window.restoreSampleAccounts = () => { account.status = microsoft; apps.status = google; };
  })()`);
  try {
    await click('.starter-choice button:last-child');
    await until("!!document.querySelector('.creation-dialog time[datetime]')", 'the paused briefing has a local example time');
    assert.match(await js("document.querySelector('.briefing-sample').textContent"), /Sample data/);
    await check('Morning briefing preview', { from: 'place-back', required: ['.bot-editor textarea', '.when-fields select',
      '.when-fields input[type=time]', '.bot-editor [type=submit]'] });
    await click('.starter-choice button:first-child');
    assert.equal(await js("window.sampleReads"), 0, 'no account status read during preview');
  } finally { await js("restoreSampleAccounts()"); }
  await until("document.querySelector('.bot-editor input')?.value === 'Draft bot'", 'return to the blank draft');
  assert.ok(await js("!document.querySelector('.creation-dialog :is(.avatar-shapes,.avatar-colors,.custom-shape,#bot-own-folder,#bot-own-browser)')"));
  await check('new bot', { from: 'place-back', required: ['.bot-editor input', '.bot-starters button', '.bot-editor textarea', '#bot-work',
    'input[name=specialty]', '.change-appearance', '.bot-editor [type=submit]'] });
  await js("document.querySelector('.change-appearance').focus()");
  await press(' ', 32);
  await until("!!document.querySelector('dialog[open] .avatar-editor')", 'the avatar preview');
  await check('avatar preview', { keys: false });
  await js("document.querySelector('.avatar-dialog .avatar-shapes button').focus()");
  await press('ArrowDown', 40);
  await until("document.activeElement.matches('.avatar-shapes [aria-label=Kite][aria-pressed=true]')", 'arrow keys follow the shape grid');
  await press('Tab');
  await until("document.activeElement.matches('.custom-shape')", 'Tab skips the rest of the shape grid');
  await press(' ', 32);
  await until("document.activeElement.matches('.look-controls select')", 'custom shape starts on its base');
  await press('ArrowDown', 40);
  await until("document.activeElement.matches('.look-controls option:checked') && !!document.activeElement.querySelector('.bot-avatar')", 'preview the current base shape in the dropdown');
  await press('End', 35);
  await press('Escape', 27);
  await until("document.activeElement.matches('.look-controls select:not(:open)')", 'Escape closes the shape list and keeps the dialog open');
  await press('Tab');
  await press('ArrowLeft', 37);
  await until("document.activeElement.matches('input[aria-label=Width]') && document.activeElement.value === '99'", 'fine adjustment by keyboard');
  await check('custom shape', { keys: false });
  await press('Escape', 27);
  await until("document.activeElement.matches('.avatar-dialog .custom-shape')", 'cancel only the shape edit');
  await press('Tab');
  await until("document.activeElement.matches('.avatar-dialog .avatar-colors button')", 'presets follow the shape editor');
  await press('End', 35);
  await until("document.activeElement.matches('.avatar-colors [aria-label=Black][aria-pressed=true]')", 'End selects the last preset');
  assert.equal(await js("document.querySelectorAll('.avatar-dialog .avatar-colors button').length"), 12);
  await press('Escape', 27);
  await until("!document.querySelector('.avatar-dialog[open]') && document.activeElement.matches('.creation-dialog:modal .change-appearance')", 'Escape returns to Change appearance');
  await checkCreation('bot');
  await js("document.querySelector('.bot-editor textarea').focus()");
  await window.webContents.insertText('Track shipments for me.');
  await until("document.getElementById('suggest-specialty')?.checked === false", 'no model request until the user asks');
  await selectOption('bot-work', 'messages');
  await until("document.getElementById('suggest-specialty')?.checked === false", 'custom instructions keep generation off');
  await check('new bot with instructions', { from: 'place-back', required: ['.bot-editor textarea', 'input[name=specialty]', '#suggest-specialty', '.bot-editor [type=submit]'] });
  await js("document.getElementById('suggest-specialty').focus()");
  await press(' ', 32);
  await until("document.getElementById('suggest-specialty').checked", 'request one public label with the keyboard');
  await js("document.querySelector('.bot-editor textarea').focus()");
  await window.webContents.insertText(' Check delays.');
  await until("!document.getElementById('suggest-specialty').checked", 'different instructions require a new choice');
  await click('#place-back');
  const { id, name } = await js("window.orion.bots.view().then(data => data.bots[0])");
  await botAction(id, 'Use as a template');
  await until("!!document.querySelector('.creation-dialog:modal .template-note')", 'preview quiet work preferences');
  await check('use as a template', { from: 'place-back', required: ['.bot-editor input', '.bot-editor textarea',
    'input[name=specialty]', '.bot-editor [type=submit]'] });
  await click('.creation-dialog .editor-actions .text-button');
  await until("!document.querySelector('.creation-dialog')", 'cancel the template');
  await openBotMenu(id);
  await press('End', 35);
  await until(`document.activeElement.matches('${botMenu(id)} [role=menuitem]') && document.activeElement.textContent.trim() === 'Delete'`,
    'Delete is the last specialist action');
  await press(' ', 32);
  await until(`document.querySelector('dialog[open] .delete-bot h2')?.textContent === ${JSON.stringify(`Delete ${name}?`)} && document.activeElement.id === 'delete-bot-browser'`,
    'Delete opens a review without focusing the destructive action');
  await press('Escape', 27);
  await until(`!document.querySelector('dialog[open]') && document.activeElement.matches('${botRow(id)} .chat-open')`,
    'Escape keeps the specialist and returns to its sidebar row');
  await js(`window.a11yDemo.scheduleSpecialist = ${JSON.stringify(id)}`);
  await botAction(id, 'Bot settings');
  await until("document.activeElement.matches('.bot-appearance .preview-button')", 'bot settings opens on the appearance preview');
  assert.ok(await js(`(() => {
    const picker = document.querySelector('.bot-fields > .bot-appearance:first-child .avatar-picker');
    return picker?.checkVisibility() && !picker.closest('details') &&
      picker.getBoundingClientRect().bottom <= document.querySelector('.bot-fields input').getBoundingClientRect().top;
  })()`), 'Appearance is always visible above the bot name');
  const profileSize = window.getContentSize();
  window.setContentSize(520, 800);
  try { await reflow('compact bot settings'); } finally { window.setContentSize(...profileSize); }
  await until("innerWidth > 760", 'restore the bot settings window');
  const folderTab = 'Folder and browser profile';
  // The demo's recorded runs have no tool groups to choose from.
  await js(`(() => {
    const groups = ['documents', 'graph'].map(id => ({ id, title: 'Tools ' + id, about: 'Work with files.', chosen: false, chats: true, runs: true, tokens: 800 }));
    orion.bots.startingTools = async () => ({ groups });
    orion.bots.setStartingTool = async (bot, id, on) => { groups.find(group => group.id === id).chosen = on; return { groups: structuredClone(groups) }; };
  })()`);
  await checkSharedResults(id);
  for (const section of ['Profile', 'Tasks', 'Memory', 'Trackers', 'Starting tools', folderTab]) {
    await selectBotTab(section);
    if (section === 'Starting tools') await until("!!document.getElementById('starting-tool-documents')?.offsetWidth", 'the tool groups load');
    const required = { Profile: ['.bot-appearance .preview-button', '.bot-appearance .avatar-shapes button',
      '.bot-appearance .avatar-colors button', '.bot-editor input', 'input[name=specialty]', '.bot-starters button', '.show-instructions', '.bot-editor textarea'],
      Tasks: ['#new-task'], Memory: ['.bot-notebook .page-header [aria-expanded]', '.bot-notebook .page-header .primary-button',
        '[aria-label="Relevant facts"] .page-header .primary-button'],
      Trackers: ['.trackers .page-actions .outline-button:nth-child(2)', '.trackers .page-actions .primary-button'],
      'Starting tools': ['#starting-tool-documents', '#starting-tool-graph'],
      [folderTab]: ['#bot-own-folder', '#bot-own-browser'] };
    await check('bot ' + section, { from: 'place-back', required: required[section] });
    if (section === 'Starting tools') {
      await js("document.getElementById('starting-tool-graph').focus()");
      await press(' ', 32);
      await until("document.getElementById('starting-tool-graph').checked && document.activeElement.id === 'starting-tool-graph'",
        'choosing a group saves it and keeps the keyboard there');
      assert.match(await js("document.querySelector('#bot-starting-tools [role=status]').textContent"), /about 800 tokens/);
    }
    if (section === folderTab) {
      await js("document.getElementById('bot-own-folder').focus()");
      await press(' ', 32);
      await until("document.getElementById('bot-wait-downloads')?.checked && !!document.querySelector('.next-location')",
        'the folder review waits for downloads by default');
      await check('folder switch review', { from: 'place-back',
        required: ['#bot-own-folder', '#bot-own-browser', '#bot-wait-downloads', '#bot-computer .text-button'] });
      await click('#bot-computer .text-button');
      await until("!document.querySelector('.next-location')", 'cancel the folder switch');
    }
    if (section === 'Profile') {
      await js("document.querySelector('.show-instructions').focus()");
      await press(' ', 32);
      await until("!!document.querySelector('.instruction-history:modal .instruction-comparison')", 'instruction history loads the selected bot');
      await check('instruction history', { keys: false });
      await press('Escape', 27);
      await until("!document.querySelector('dialog[open]') && document.activeElement.matches('.show-instructions')", 'Escape returns to instruction history');
      await js("document.querySelector('.delete-profile').focus()");
      await press(' ', 32);
      await until("document.activeElement.id === 'delete-bot-browser'", 'review starts on the optional switch, away from Delete');
      await press(' ', 32);
      await until("document.getElementById('delete-bot-browser').checked", 'only the separate browser is selected');
      const size = window.getContentSize();
      window.setContentSize(660, 860);
      try { await check('delete bot review', { keys: false }); } finally { window.setContentSize(...size); }
      await press('Escape', 27);
      await until("!document.querySelector('dialog[open]') && document.activeElement.matches('.delete-profile')", 'Escape keeps the bot and returns focus');
    }
    if (section === 'Tasks') {
      try { await checkTaskEditor(id, name); }
      finally { await js('window.a11yDemo.scheduleSpecialist = null'); }
    }
    if (section === 'Trackers') {
      const create = '.trackers .page-actions .primary-button';
      await js(`document.querySelector('${create}').focus()`);
      await press(' ', 32);
      await until("document.activeElement.matches('.tracker-dialog input')", 'the tracker editor opens on its name');
      await check('blank tracker editor', { keys: false });
      await press('Escape', 27);
      await until(`!document.querySelector('.tracker-dialog') && document.activeElement.matches('${create}')`,
        'Escape closes only the tracker editor and returns focus to Blank tracker');
    }
    if (section === 'Memory') {
      await js("document.querySelector('.bot-notebook .page-header .primary-button').focus()");
      await press(' ', 32);
      await until("document.activeElement.matches('.bot-notebook-editor')", 'the notebook editor receives focus');
      await check('notebook editor', { from: 'place-back',
        required: ['.bot-notebook .page-header .segmented button:last-child', '.bot-notebook-editor',
          '.bot-notebook .editor-actions .text-button', '.bot-notebook .editor-actions .primary-button'] });
      await js("document.querySelector('.bot-notebook .page-header .segmented button:last-child').focus()");
      await press(' ', 32);
      await until("document.querySelector('.notebook-content .notebook-notes')?.offsetWidth > 0", 'the draft preview opens');
      await check('notebook preview', { keys: false });
      // Leave focus on a different control if the user moved while saving.
      await js("a11yDemo.holdRequests('profile')");
      try {
        const save = '.bot-notebook .editor-actions .primary-button';
        await js(`document.querySelector('${save}').focus()`);
        await press(' ', 32);
        await until("a11yDemo.calls.length === 1 && !!document.querySelector('.bot-notebook[aria-busy=true]')", 'saving the notebook');
        const preview = '.bot-notebook .page-header .segmented button:last-child';
        await js(`document.querySelector('${preview}').focus(); a11yDemo.calls[0](null)`);
        await until("!!document.querySelector('.notebook-notice [role=alert]')", 'a failed save reports the error');
        await nextPaint();
        assert.ok(await js(`document.activeElement.matches('${preview}')`), 'the save error leaves focus where the user moved it');
      } finally { await js("a11yDemo.calls.restore()"); }
      await js("document.querySelector('.bot-notebook .editor-actions .text-button').focus()");
      await press(' ', 32);
      await until("document.activeElement.matches('.bot-notebook .page-header .primary-button')", 'Cancel returns focus to Edit instructions');
    }
  }
  await checkBotLibraries(id, name);
  await click('#place-back');
  // Leave a creation pending, then save Gizmo’s own look first. Both
  // choices must survive, even when the two completions arrive out of order.
  await click('#new-bot');
  const saves = 'window.a11yDemo.calls';
  const looks = "JSON.parse(localStorage.getItem('orion.botLooks'))";
  await js("window.a11yDemo.holdRequests('bot')");
  try {
    await js("const field = document.querySelector('.creation-dialog .bot-editor input'); field.focus(); field.select()");
    await window.webContents.insertText('Inbox');
    await until("document.querySelector('.bot-editor input').value === 'Inbox'", 'name the new bot');
    await click('.bot-editor button[type=submit]');
    await until(`${saves}.length === 1`, 'pending bot creation');
    await click('#place-back');
    await botAction('main', 'Bot settings');
    await until("!!document.querySelector('.avatar-editor')", 'Gizmo’s profile');
    await check('Gizmo appearance', { from: 'place-back', required: ['.avatar-expressions button', '.avatar-editor .primary-button'] });
    await click('.avatar-editor [aria-label=Yellow]');
    await click('.avatar-editor .primary-button');
    await until(`${looks}?.main?.color > 0`, 'the main appearance is saved');
    const saved = await js(`JSON.stringify(${looks}.main)`);
    await js(`window.orion.bots.view().then(data => ${saves}[0]({ ...data, created: 'bb77cc33' }))`);
    await until(`!!${looks}?.bb77cc33`, 'the earlier bot finishes saving');
    if (await js(`JSON.stringify(${looks}.main)`) !== saved) throw new Error('Late creation lost the newer look.');
    await until(`window.orion.preferences().then(value => JSON.stringify(value.botLooks) === JSON.stringify(${looks}))`,
      'both appearances are saved in transferable preferences');
  } finally { await js(`${saves}.restore()`); }
  await checkAppearanceSave();
  await botAction('main', 'Scheduled tasks');
  await until("!!document.getElementById('new-task')", 'Gizmo’s scheduled tasks');
  await check('Gizmo tasks', { from: 'place-back', required: ['#new-task'] });
  await checkTaskEditor('main', 'Gizmo');
  await js("document.querySelector('.task-shortcuts button').focus()");
  await press(' ', 32);
  const choiceFocused = label => `document.activeElement.matches('.mail-watch-chooser .bot-destination') && document.activeElement.textContent.startsWith('${label}')`;
  await until(choiceFocused('This conversation'), 'watch type receives focus');
  await check('watch mail choices', { keys: false });
  await press(' ', 32);
  await until("!!document.querySelector('.watch-fields select')", 'Outlook conversation picker');
  await js(`(() => {
    const field = document.querySelector('.watch-fields select');
    field.value = 'conversation';
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until("!!document.querySelector('.watch-fields .schedule-preview')", 'check time and maximum checks');
  assert.ok(await js(`(() => {
    const field = document.querySelector('.watch-fields select');
    const title = field.querySelector('selectedcontent').textContent;
    return title === field.selectedOptions[0].textContent && !title.includes(' · ');
  })()`), 'the chosen Outlook thread shows only its subject');
  await check('Outlook reply watch', { keys: false });
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]') && document.activeElement.matches('.task-shortcuts button')", 'Escape returns to the watch shortcut');
  await press(' ', 32);
  await until(choiceFocused('This conversation'), 'choose another watch');
  await press('Tab');
  await until(choiceFocused('New messages matching a filter'), 'tab to filtered messages');
  await press(' ', 32);
  await until("!!document.querySelector('.event-fields .mail-watch-preview')", 'mail filter preview');
  await check('filtered inbox alert', { keys: false });
  await click('.event-response button:last-child');
  await until("!!document.querySelector('.event-fields textarea')", 'task instructions');
  await check('filtered inbox task', { keys: false });
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]') && document.activeElement.matches('.task-shortcuts button')", 'Escape returns from the inbox filter');
  await click('.task-shortcuts button:last-child');
  await until("document.querySelector('.task-dialog textarea')?.value.includes('Decide today')", 'inbox check');
  await check('one-time inbox check', { keys: false });
  await click('#brief-calendar');
  await js(`(() => {
    const field = document.querySelector('.task-dialog .when-fields select');
    field.value = 'daily';
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until("document.querySelector('.task-dialog textarea')?.value.includes('Meeting prep') && !!document.querySelector('.task-dialog input[type=time]')", 'daily brief');
  await check('daily brief schedule', { keys: false });
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]')", 'close brief editor');
  await checkBotRemovalRefresh(id, false);
  await checkBotRemovalRefresh(id, true);
  await checkBotRemovalRefresh(id, true, true);
}

async function selectOption(id, value) {
  await js(`(() => {
    const field = document.getElementById(${JSON.stringify(id)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

// Follow the same keyboard path in setup and in a saved provider.
async function openTroubleshooting(prefix) {
  const summary = `document.getElementById('${prefix}-troubleshooting')`;
  const test = `document.getElementById('${prefix}-test')`;
  const mode = `document.getElementById('${prefix}-tool-mode')`;
  assert.ok(await js(`!${summary}.parentElement.open && !${test}.checkVisibility() && !${mode}.checkVisibility()`),
    'the routine connection form keeps checks and overrides folded');
  await js(`${summary}.focus()`);
  await press(' ', 32);
  await until(`${summary}.parentElement.open && ${test}.checkVisibility() && ${mode}.checkVisibility()`,
    'Space opens the connection diagnostics and override');
}

// The check may finish after a manual choice. Opening a saved provider
// must also preserve that choice when a later check finds native calls.
async function checkSavedBridge() {
  const calls = 'a11yDemo.calls';
  const saves = 'a11yDemo.providerSaves';
  const mode = "document.getElementById('provider-tool-mode')";
  const saved = await js(`${saves}.length`);
  await selectOption('provider-service', 'other');
  await js("document.querySelector('#settings-providers input[placeholder=\"My server\"]').focus()");
  await window.webContents.insertText('Managed gateway');
  for (const [field, value] of [['url', 'https://gateway.invalid/v1'], ['model', 'managed-model'], ['key', 'offline-key']]) {
    await js(`document.getElementById('provider-${field}').focus()`);
    await window.webContents.insertText(value);
  }
  const verify = async (count, choose) => {
    await click('#provider-test');
    await until(`${calls}.last?.model === 'managed-model'`, 'check the specific managed model');
    if (choose) await selectOption('provider-tool-mode', 'bridge');
    await js(`${calls}.at(-1)({ message: 'Native calls passed', reachable: true, auth: 'ok', generation: 'pass', nativeTools: 'pass', toolMode: 'native' })`);
    await until("document.querySelector('.editor .check-detail')?.textContent === 'Native calls passed'", 'native support is visible under Troubleshooting');
    assert.equal(await js(`${mode}.value`), 'bridge', 'the native result leaves the manual bridge selected');
    await click('#settings-providers .editor button[type=submit]');
    await until(`${saves}.length === ${saved + count} && !document.getElementById('provider-service')`, 'Save returns to the provider list');
    assert.equal(await js(`${saves}.at(-1).toolMode`), 'bridge', 'Save sent the requested text bridge');
  };
  const reopen = async () => {
    await js(`[...document.querySelectorAll('.provider-row')].find(row => row.textContent.includes('Managed gateway'))
      .querySelector('.provider-actions .text-button').click()`);
    await until(`${calls}.last?.id === 'a11y-check' && !${calls}.last.model`, 'a saved server refreshes the list with its own credentials');
    await js(`${calls}.at(-1)({ message: 'Listed', reachable: true, auth: 'ok', models: ['managed-model'] })`);
    await until("document.getElementById('provider-model')?.value === 'managed-model' && !document.getElementById('provider-test').disabled", 'the editor reopened the saved provider');
    await openTroubleshooting('provider');
    assert.equal(await js(`${mode}.value`), 'bridge', 'the saved mode is restored on reopen');
  };
  await verify(1, true);
  await reopen();
  await check('saved provider troubleshooting', { from: 'place-back', required: ['#provider-troubleshooting', '#provider-test', '#provider-tool-mode', '#provider-profile'] });
  await verify(2, false);
  assert.equal(await js(`${saves}.at(-1).id`), 'a11y-check', 'Save edited the same provider');
  await reopen();
  await selectOption('provider-tool-mode', '');
  await click('#settings-providers .editor button[type=submit]');
  await until(`${calls}.last?.model === 'managed-model'`, 'returning to automatic checks an unchanged model');
  await js(`${calls}.at(-1)({ message: 'Native calls passed', reachable: true, auth: 'ok', generation: 'pass', nativeTools: 'pass', toolMode: 'native' })`);
  await until(`${saves}.length === ${saved + 3} && ${saves}.at(-1).toolMode === 'native'`, 'explicitly choosing the check result uses native calls');
}

// An older answer must not populate the edited address's status or model choices.
async function checkProviderEdit() {
  await js("document.querySelector('.add-provider')?.click()");
  await until("!!document.getElementById('provider-service')", 'provider editor');
  const services = await js("[...document.querySelectorAll('#provider-service option')].map(item => item.value)");
  if (services.join() !== 'openai,openrouter,anthropic,google,palantir,ollama,lmstudio,other') failures.push(`Unexpected providers: ${services.join()}`);
  await selectOption('provider-service', 'other');
  const address = "document.querySelector('.editor input[type=url]')";
  await until(`!!${address} && !!document.getElementById('provider-service-format')`, 'custom server address and format');
  await js(`${address}.focus()`);
  await window.webContents.insertText('https://first.example/v1');
  const calls = 'window.a11yDemo.calls';
  await js("window.a11yDemo.holdRequests('provider')");
  try {
    await openTroubleshooting('provider');
    await click('#provider-test');
    await until(`${calls}.length === 1 && !!document.querySelector('.editor .check-result')`, 'the check is running');
    await js(`${address}.focus(); ${address}.select()`);
    await window.webContents.insertText('https://second.example/v1');
    await until(`${address}.value === 'https://second.example/v1' && !document.querySelector('.editor .check-result')`, 'the address changed');
    await js(`${calls}[0]({ message: 'Earlier reply', models: ['earlier-model'] })`);
    await settle();
    if (await js("!!document.querySelector('.editor .check-result, .editor select#provider-model')")) failures.push('an earlier provider check reached the edited address');
    await js("document.querySelector('.editor input[type=password]').focus()");
    await window.webContents.insertText('offline-fixture');
    await until(`${calls}.length === 2 && !${calls}.last.model`, 'the completed address and key automatically request models');
    await js(`${calls}[1]({ message: 'Models listed', models: ['sample-a', 'sample-b'] })`);
    await until("!!document.querySelector('select#provider-model option[value=sample-b]')", 'available models appear as choices');
    await check('provider model list', { from: 'place-back', required: ['#provider-service-format', 'select#provider-model'] });
    await selectOption('provider-model', 'sample-b');
    await until(`${calls}.length === 3 && ${calls}.last.model === 'sample-b'`, 'the selected model is checked');
    await js(`${calls}[2]({ message: 'Unavailable', reachable: true, auth: 'ok', kind: 'model_not_found', generation: 'fail' })`);
    await until("!!document.querySelector('.editor .check-result.form-error') && document.querySelector('.editor button[type=submit]').disabled", 'a refused model blocks Save');
    await click('.editor .check-row .text-button');
    await until("document.activeElement.id === 'provider-model'", 'Change model returns focus to the model');
    await selectOption('provider-service', 'ollama');
    await until(`${calls}.length === 4 && !${calls}.last.model && ${calls}.last.apiKey !== 'offline-fixture'`, 'a local provider starts its own discovery');
    await js(`${calls}[3]({ message: 'No models', models: [] })`);
    await until("!!document.querySelector('input#provider-model') && document.querySelector('.editor .check-result')?.textContent === 'No models'",
      'manual model entry is available for an empty list');
    await check('provider manual model ID', { from: 'place-back', required: ['input#provider-model'] });
    // A new connection schedules discovery again. Check a known ID first.
    await selectOption('provider-service', 'other');
    await selectOption('provider-service', 'ollama');
    await js("document.getElementById('provider-model').focus()");
    await window.webContents.insertText('typed-model');
    await click('#provider-test');
    await until(`${calls}.last.model === 'typed-model'`, 'Settings checks the typed model immediately');
    await pause(850);
    assert.equal(await js(`${calls}.length`), 5, 'discovery did not interrupt the manual check in Settings');
    await js(`${calls}[4]({ message: 'Model available', reachable: true, auth: 'ok', generation: 'pass', toolMode: 'bridge' })`);
    await until("document.querySelector('.editor .check-result.form-ok')?.textContent === 'The model replied.' && document.querySelector('.editor .check-detail')?.textContent === 'Model available'",
      'Settings shows the verified result and retains the full diagnostic');
    await checkSavedBridge();
  } finally { await js(`${calls}.restore()`); }
}

// Exercise the real directory links and composer against local account
// views. The file picker and submission never leave the fixture.
async function checkSkillSources() {
  const expense = '[data-optional-skill=expense-report]';
  const inbox = '[data-optional-skill=mail-digest]';
  const details = "document.querySelector('.skill-details')";
  const related = "document.querySelector('.skill-details .related-apps')";
  const library = async () => {
    await click('#nav-apps');
    await until(`document.querySelector('${expense} input')?.disabled === false`, 'the Skills library loads');
  };
  const close = async () => {
    await click('.directory-dialog #place-back');
    await until("!document.querySelector('.directory-dialog')", 'the library closes');
  };
  await press('Tab'); // The demo waits for user input before it permits focus.
  await js("document.getElementById('nav-apps').focus()");
  await press(' ', 32);
  await until(`!!document.querySelector('${expense} .app-row')`, 'the signed-out library loads');
  await click(expense + ' .app-row');
  await until(`${related}?.textContent.includes('Find receipt names')`, 'receipt lookup is labeled before sign-in');
  assert.match(await js(`${details}.textContent`), /Attach files in chat.*Dropbox.*Find receipt names/);
  await nextPaint();
  await js(`document.querySelector('${expense} .related-apps button:last-child').focus()`);
  await press(' ', 32);
  await until("document.activeElement.closest('#settings-connection-dropbox')?.textContent.includes('File contents stay in Dropbox')",
    'name lookup opens the Dropbox permission preview');
  await click('#settings-connection-dropbox .app-row');
  for (const id of ['slack', 'dropbox']) {
    const scope = `document.querySelector('#settings-connection-${id} .app-identity small')`;
    assert.ok(await js(`${scope}.scrollWidth <= ${scope}.clientWidth + 1`), `${id} limits are visible before expanding`);
  }
  await js("document.querySelector('#settings-apps input[type=search]').focus()");
  await window.webContents.insertText('Slack');
  await until("document.querySelectorAll('#settings-apps .app-row').length === 1 && !!document.getElementById('settings-connection-slack')",
    'Slack is found by name');
  assert.match(await js("document.getElementById('settings-connection-slack').textContent"), /public channels the bot has joined/);
  await click('#place-back');
  await until("!document.getElementById('settings-apps')", 'Settings closes');
  await library();
  await js("document.querySelector('.apps-page .app-search input').focus()");
  await window.webContents.insertText('Slack');
  await until("!!document.querySelector('[data-optional-skill=project-update]') && !document.querySelector('[data-optional-skill=mail-digest]')",
    'Slack search excludes Inbox catch-up');
  await close();

  await js(`(() => {
    const { optionalSkills, connections: { apps } } = orion;
    const { status } = apps;
    a11yDemo.mailGrants = ['calendar'];
    apps.status = async () => {
      const data = await status();
      data.apps.find(app => app.id === 'google').connection = { account: 'Sample', granted: a11yDemo.mailGrants };
      return data;
    };
    orion.optionalSkills = async () => ({ enabled: ['expense-report'], conflicts: [] });
    a11yDemo.restoreSkills = () => { apps.status = status; orion.optionalSkills = optionalSkills; };
    a11yDemo.enableAttachments();
  })()`);
  try {
    for (const gmail of [false, true]) {
      if (gmail) await js("a11yDemo.mailGrants = ['gmail']");
      await library();
      await until(`document.querySelector('${expense} input').checked`, 'the sample skill loads');
      await click(inbox + ' .app-row');
      await until(`${related}?.textContent.includes('Outlook mail')`, 'mailbox suggestions open');
      assert.equal(await js(`${details}.textContent.includes('Gmail')`), gmail);
      assert.doesNotMatch(await js(`${details}.textContent`), /Slack|Sample/);
      await click(expense + ' .app-row');
      await until(`!!document.querySelector('${expense} .related-apps')`, 'expense sources open');
      assert.equal(await js(`${details}.textContent.includes('Gmail')`), gmail);
      if (!gmail) await close();
    }
    assert.match(await js(`${details}.textContent`), /Attach files in chat.*Start in chat.*Gmail.*Message text only.*Find receipt names/);
    await check('receipt sources', { keys: false });
    await click(expense + ' .skill-details > div:first-child button');
    await until("document.getElementById('input')?.value.startsWith('/skills run expense-report Match the attached receipts')",
      'the receipt draft opens in chat');
    await click('#attach');
    await click('#attach-files');
    await until('a11yDemo.files.opened', 'the chat offers a file picker');
    await js("a11yDemo.files.picker.resolve([{ id: 'scan', name: 'receipt.png' }, { id: 'card', name: 'statement.pdf' }])");
    await until("document.querySelectorAll('.attachment-chip').length === 2 && !document.getElementById('send').disabled", 'both files are ready');
    assert.equal(await js('a11yDemo.files.sent.length'), 0);
    await click('#send');
    await until("a11yDemo.files.sent.length === 1 && !document.getElementById('input').value", 'the draft is submitted only on request');
    assert.deepEqual(await js('a11yDemo.files.sent[0].ids'), ['scan', 'card']);
  } finally { await js('a11yDemo.files.restore(); a11yDemo.restoreSkills()'); }
}

async function checkSignedInAccounts() {
  const rows = '#settings-apps .app-row';
  await until(`document.querySelectorAll('${rows}').length === 38`, 'the demo loads the app directory');
  for (const id of ['microsoft', 'github', 'slack', 'google']) {
    await click('#settings-connection-' + id + ' .app-row');
    await until(`!!document.querySelector('#settings-connection-${id} .app-details')`, id + ' preview');
    assert.ok(await js("!document.querySelector('.app-details :is(input, select, button, form, textarea)')"),
      'the public demo must never prompt for account credentials');
  }
  assert.equal(await js("document.querySelectorAll('#settings-connection-google .app-details li').length"), 7);
  await check('settings: preview app permissions', { from: 'place-back', required: ['#settings-connection-google button'] });
  await click('#settings-tab-general');
  await until("!document.getElementById('settings-connection-microsoft')", 'the signed-out account list closes');
  await js("window.a11yDemo.sampleAccounts()");
  try {
    await click('#settings-tab-connections');
    await until(`document.getElementById('settings-connection-microsoft')?.textContent.includes('Avery Reed')
      && document.getElementById('settings-connection-github')?.textContent.includes('avery-reed')`, 'signed-in accounts load');
    await check('settings: signed-in accounts', {
      from: 'place-back', required: ['#settings-connection-microsoft button', '#settings-connection-github button'],
    });
    await click('#settings-apps .category-trigger');
    const connected = '#settings-apps .category-picker [value=connected]';
    await until(`document.querySelector('${connected}')?.textContent === 'Connected (3)'`, 'the filter counts accounts alone');
    await click(connected);
    await until(`document.querySelectorAll('${rows}').length === 3`, 'only connected accounts appear');
    for (const id of ['microsoft', 'github']) {
      const app = '#settings-connection-' + id;
      await click(app + ' .app-row');
      await until(`document.querySelector('${app} .app-details')?.textContent.includes('Gizmo, Inbox, Research')`,
        id + ' names the other bots before a sign-out');
    }
    await click('#settings-apps .category-trigger');
    await click('#settings-apps .category-picker [role=menuitemradio]:first-child');
    await until(`document.querySelectorAll('${rows}').length === 38`, 'all apps can be explored');
    const row = '#settings-connection-google';
    await click(row + ' .app-row');
    await click(row + ' .account-access button');
    await click(row + ' .account-bots label:nth-of-type(2) input');
    await until("document.querySelectorAll('.account-choices input').length === 3", 'Gizmo and both specialists are offered');
    assert.ok(await js("document.querySelector('.account-access .wrap-row button').disabled"));
    await click('.account-choices label:nth-child(2) input');
    await until("document.querySelector('.account-impact')?.textContent.includes('Research brief')", 'review names the affected task');
    assert.doesNotMatch(await js("document.querySelector('.account-impact').textContent"), /Inbox summary/);
    assert.deepEqual(await js("window.a11yDemo.accountCalls"), []);
    await check('settings: review selected bot access', { from: 'place-back', required: [
      '.account-bots input[type=radio]:checked', '.account-choices input:checked', '.account-access .wrap-row button',
    ] });
    await click('.account-access .wrap-row button');
    await until("document.querySelector('.account-access')?.textContent.includes('Inbox') && !document.querySelector('.account-choices')",
      'access saved for Inbox only');
    assert.deepEqual(await js("window.a11yDemo.accountCalls"), [['botAccess', 'google', ['aaaaaaaa'], 'a'.repeat(64)]]);
    await click(row + ' .setting-toggle input');
    const review = "document.querySelector('.account-review')";
    await until(`${review}?.textContent.includes('Inbox summary')`, 'the schedule review names only selected owners and tasks');
    assert.doesNotMatch(await js(`${review}.textContent`), /Research/);
    await click('.account-review .primary-button');
    await until(`!${review} && !document.querySelector('${row} .setting-toggle input').checked`, 'the confirmed schedule change takes effect');
    assert.deepEqual(await js("window.a11yDemo.accountCalls"), [['botAccess', 'google', ['aaaaaaaa'], 'a'.repeat(64)], ['scheduled', 'google', false]]);
  } finally { await js("window.a11yDemo.restoreAccounts()"); }
}

// A snapshot from the first save must not reset the second control or
// announce that everything has been saved. A refusal rolls back its own edit.
// Holding the save open catches duplicate submissions before React disables the button.
async function checkSaving() {
  const edits = 'window.a11yDemo.edits';
  const limit = "document.querySelector('[data-setting=MAX_WORKING_CHATS] select')";
  const scheduler = "document.querySelector('[data-setting=SCHEDULER_ENABLED] input')";
  const status = "document.querySelector('.settings-status')";
  const prior = await js(`${scheduler}.checked`);
  const original = await js(`Number(${limit}.value)`);
  const next = original === 2 ? 3 : 2;
  const changeLimit = number => `${limit}.value = ${number}; ${limit}.dispatchEvent(new Event('change', { bubbles: true }))`;
  await js("window.a11yDemo.holdSettings()");
  try {
    await js(`${changeLimit(next)}; ${scheduler}.click()`);
    await until(`${edits}.length === 2 && ${edits}[0].changes.maxWorkingChats === ${next} && ${edits}[1].changes.schedulerEnabled === ${!prior}`, 'two typed settings changes');
    await js(`${edits}[0].save()`);
    await settle();
    if (!await js(`${status}.textContent.includes('Saving') && ${scheduler}.checked === ${!prior}`)) failures.push('the first save lost the pending change');
    await js(`document.querySelector('.settings-page').scrollTop = 10000;
      ${edits}[1].reject(new Error('Sample refusal. ' + 'Long message '.repeat(120)))`);
    await until(`${status}.role === 'alert' && ${scheduler}.checked === ${prior} && Number(${limit}.value) === ${next}`, 'the refused change alone reverts');
    if (!await js(`(() => {
      const note = ${status}, line = document.createRange();
      line.setStart(note.firstChild, 0);
      line.setEnd(note.firstChild, 1);
      const text = line.getBoundingClientRect(), box = note.getBoundingClientRect();
      return text.top >= Math.max(0, box.top) && text.bottom <= Math.min(innerHeight, box.bottom);
    })()`)) failures.push('the start of a Settings error is out of view');
    await js(`${edits}.holdRead(); document.getElementById('nav-help').click()`);
    await until("!document.querySelector('.settings-panel')", 'leaving Settings');
    await js("document.getElementById('settings').click()");
    await until(`${edits}.read && Number(${limit}?.value) === ${next}`, 'returning to the same tab during a delayed refresh');
    await js(changeLimit(original));
    await until(`${edits}.length === 3`, 'restoring the chat limit');
    await js(`${edits}[2].save()`);
    await until(`${status}.textContent.includes('Saved') && Number(${limit}.value) === ${original}`, 'the next save clears the error');
    await js(`${edits}.release()`);
    await settle();
    if (!await js(`Number(${limit}.value) === ${original}`)) failures.push('an old Settings snapshot reversed the latest save');
  } finally {
    await js(`${edits}.restore()`);
  }
}

// Exercise transfer from the keyboard without opening a folder picker,
// reading any files or asking the runtime to restart.
async function checkTransfer() {
  const calls = 'window.a11yDemo.calls';
  const keys = "document.getElementById('export-keys')";
  const result = "document.querySelector('#settings-transfer .transfer-result')";
  const sample = {
    folder: 'Copies/Gizmo setup for another computer', dataFolder: 'Local data', keysIncluded: false,
    categories: [{ label: 'Bots', files: 2 }, { label: 'Desktop preferences', files: 1, conflict: true }],
    notMoved: ['Account sign-ins'], command: 'gizmo import "Copies/Gizmo setup for another computer"', activeTasks: 2,
    commandSchedulingOff: 'gizmo import "Copies/Gizmo setup for another computer" --scheduling-off',
  };
  if (await js(`${keys}.checked`)) failures.push('transfer: API keys are enabled by default');
  for (const [kind, selector] of [['export', '.folder-list button:first-child'], ['preview', '.folder-list button:last-child'], ['import', '.transfer-result .primary-button']]) {
    await js(`window.a11yDemo.holdRequests('${kind}'); document.querySelector('#settings-transfer ${selector}').focus()`);
    try {
      await press(' ', 32);
      await until(`${calls}.length === 1 && ${keys}.disabled`, `one pending transfer request (${kind})`);
      if (kind === 'export') {
        if (await js(`${calls}.last`) !== false) failures.push('transfer: the export did not honor the key setting');
        await js(`${calls}[0](${JSON.stringify(sample)})`);
        await until(`${result}?.role === 'status' && ${result}.textContent.includes('Bots (2 files)')`, 'the completed export is announced');
        await until(`${result}.textContent.includes('Both computers will run these tasks')`, 'the export warns about tasks that are on');
        await check('export summary', { from: 'place-back', required: ['#export-keys', '.transfer-result .page-warning button'] });
      } else if (kind === 'preview') {
        await js(`${calls}[0](${JSON.stringify({ ...sample, id: 'reviewed' })})`);
        await until(`${result}?.textContent.includes('replaces data here') && !${keys}.disabled`, 'import preview identifies existing data');
        await js(`${result}.querySelectorAll('summary').forEach(item => item.click()); true`);
        if (await js("document.getElementById('import-scheduling-off').checked")) failures.push('transfer: scheduling off is chosen by default');
        await js("document.getElementById('import-scheduling-off').click()");
        await until(`${result}.querySelector('.transfer-command code').textContent.endsWith('--scheduling-off')`, 'the terminal command follows the choice');
        await check('import review', { from: 'place-back', required: ['#import-scheduling-off', '.transfer-result .primary-button', '.transfer-result summary'] });
      } else {
        if (await js(`${calls}.last`) !== 'reviewed') failures.push('transfer: import did not identify the reviewed folder');
        await js(`${calls}[0]()`);
        await until(`document.querySelector('#settings-transfer [role=alert]')?.textContent.includes('Sample refusal')
          && !${keys}.disabled && !!${result}`, 'a refused import leaves the review open');
      }
    } finally { await js(`${calls}.restore()`); }
  }
}

// Reverting a pending price is itself an edit. A rejection must not erase
// a new value that hasn't left the input yet.
async function checkTextEdits() {
  const edits = 'window.a11yDemo.edits';
  const field = "document.querySelector('[aria-label=\"Input price\"]')";
  const original = await js(`${field}.value`);
  const type = async (value, leave = true) => {
    await js(`(() => {
      const input = ${field};
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    if (leave) await js(`${field}.blur()`);
  };
  await js("window.a11yDemo.holdSettings()");
  try {
    await type('13.75');
    await type(original);
    await until(`${edits}.length === 2 && ${edits}[1].changes.priceInput === ${JSON.stringify(original)}`, 'revert a pending price');
    await js(`${edits}[0].save(); ${edits}[1].save()`);
    await until("document.querySelector('.settings-status')?.textContent.includes('Saved')", 'price restored');
    await type('5.25');
    await type('3.20', false);
    await js(`${edits}[2].reject(new Error("Sample refusal"))`);
    await settle();
    if (await js(`${field}.value !== '3.20'`)) failures.push('an earlier refusal erased unsent typing');
    await js(`${field}.blur(); ${edits}[3].save()`);
    await type(original);
    await js(`${edits}[4].save()`);
    await until(`${field}.value === ${JSON.stringify(original)} && ${edits}.length === 5`, 'reset test price');
  } finally { await js(`${edits}.restore()`); }
}

const media = forced => window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
  { name: 'prefers-reduced-motion', value: 'reduce' },
  { name: 'forced-colors', value: forced ? 'active' : 'none' },
] });

// Native controls carry the checked state when the system replaces our fills.
async function checkForcedColors(selector) {
  await media(true);
  try {
    await until("matchMedia('(forced-colors: active)').matches", 'high contrast is active');
    const visible = await js(`(() => {
      const controls = [...document.querySelectorAll('${selector}')];
      return controls.length > 0 && controls.every(control => control.checkVisibility({ checkOpacity: true }));
    })()`);
    if (!visible) failures.push(`high contrast: missing ${selector}`);
  } finally {
    await media(false);
  }
}

// Each shortcut starts discovery with its own connection. A refused
// client or an offline server must leave all other routes available.
async function checkNoKeyRoutes() {
  await check('first run: no key', { required: ['#first-run-codex', '#first-run-claude', '#first-run-ollama', '#first-run-lmstudio', '.first-run-copy-button', '#first-run-manual'] });
  assert.deepEqual(await js("[...document.querySelectorAll('.first-run h2')].map(h => h.textContent)"),
    ['Use an existing sign-in', 'Connect a local server', 'Request access']);
  const before = await js('a11yDemo.providerSaves.length');
  await js("a11yDemo.holdRequests('provider')");
  try {
    for (const [service, port] of [['codex'], ['claude'], ['ollama', 11434], ['lmstudio', 1234]]) {
      const index = await js('a11yDemo.calls.length');
      await click(`#first-run-${service}`);
      await until(`a11yDemo.calls.length === ${index + 1}`, `${service} starts discovery`);
      assert.equal(await js("document.getElementById('first-run-service').value"), service);
      assert.ok(await js("!document.querySelector('#first-run-url, #first-run-key') && !document.getElementById('first-run-model').value"));
      const request = await js('a11yDemo.calls.last');
      assert.equal(request.model, '');
      if (port) assert.deepEqual([request.kind, request.apiUrl, request.apiKey], ['api', `http://localhost:${port}/v1`, 'not-needed']);
      else assert.deepEqual([request.kind, 'apiUrl' in request, 'apiKey' in request], [service, false, false]);
      await js(`a11yDemo.calls[${index}]()`);
      await until("document.querySelector('.first-run .check-result')?.textContent === 'Sample refusal'", `${service} is unavailable`);
      if (service === 'codex') await check('first run: sign-in unavailable', { required: ['#first-run-back', '#first-run-settings'] });
      await click('#first-run-back');
      await until("document.querySelector('.first-run')?.dataset.screen === 'no-key'", 'Back returns to the alternatives');
    }
    assert.equal(await js('a11yDemo.calls.length'), 4, 'no other server was queried');
  } finally { await js('a11yDemo.calls.restore()'); }
  await click('.first-run-option summary');
  await check('first run: request access');
  // Stand in for the clipboard before exercising Copy.
  await js("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { a11yDemo.copied = text; } } }); true");
  try {
    await click('.first-run-copy-button');
    await until("a11yDemo.copied === document.getElementById('first-run-request').textContent", 'Copy gives the complete visible request');
    assert.doesNotMatch(await js('a11yDemo.copied'), /sample-key|models\.invalid/);
  } finally { await js('delete navigator.clipboard; delete a11yDemo.copied; true'); }
  await click('#first-run-manual');
  await until(`document.getElementById('first-run-url')?.value === 'https://models.invalid/v1' &&
    document.getElementById('first-run-model').value === 'manual' && !document.getElementById('first-run-key').value`,
    'manual setup still has the original address and model with a blank key');
  await js("document.getElementById('first-run-model').select()");
  await window.webContents.insertText('manual-updated');
  await js("document.getElementById('first-run-key').focus()");
  await window.webContents.insertText('sample-key');
  await click('#first-run-back');
  await until("!!document.getElementById('first-run-request')", 'return to access request');
  assert.equal(await js('a11yDemo.providerSaves.length'), before, 'opening, checking and leaving alternatives saves nothing');
}

async function checkSignedInSetup() {
  await js("a11yDemo.deliver({ type: 'setup-required' }); true");
  await click('#first-run-start');
  await click('#first-run-no-key');
  await js("a11yDemo.holdRequests('provider')");
  try {
    await click('#first-run-codex');
    await until("a11yDemo.calls.last?.kind === 'codex'", 'the existing sign-in is checked');
    await js("a11yDemo.calls[0]({ message: 'Signed in', reachable: true, auth: 'ok', models: ['client-model'] })");
    await until("!!document.querySelector('select#first-run-model option[value=client-model]')", 'the signed-in client lists its models');
    await selectOption('first-run-model', 'client-model');
    await until("a11yDemo.calls.last.model === 'client-model'", 'the client checks the selected model');
    await js("a11yDemo.calls[1]({ message: 'Available', reachable: true, auth: 'ok', generation: 'pass' })");
    await until("!!document.querySelector('.first-run .check-result.form-ok')", 'the client answered');
    await click('#first-run-continue');
    await until("!!document.getElementById('first-run-finish')", 'setup completes with a sign-in');
    const saved = await js("a11yDemo.providerSaves.at(-1)");
    assert.deepEqual([saved.kind, saved.model, saved.hasUrl, saved.hasKey], ['codex', 'client-model', false, false]);
    await click('#first-run-finish');
    await until("!document.querySelector('.first-run') && !!document.getElementById('input')", 'the signed-in client reaches the composer');
  } finally { await js('a11yDemo.calls.restore()'); }
}

async function run() {
  // Reduced motion, which the app supports: nothing is part way through a
  // transition (a theme change, a panel sliding in) when axe measures it.
  // (Sent once the page is there: before that the command never answers.)
  await media(false);
  await until("!!document.getElementById('input') && !document.getElementById('input').disabled && !document.querySelector('.splash')", 'the demo starts');
  await js(`${AXE}\n;true`);
  const editors = () => checkEditors({ window, js, until, press, click, nextPaint, botAction, selectBotTab, failures });
  if (process.argv.includes('--editors')) { await editors(); return; }
  await checkSkillSources();
  await checkQuestionDescriptions();
  await checkNewChat();
  await checkWelcomeCounts();
  await checkSentReferences();
  await checkPaperclipMessages();
  await checkQuestionDrafts();
  await checkBotGroups();
  await checkBotPanel();
  await checkBotHistory();

  // The chat, with a finished reply.
  await send("Remember that I prefer morning meetings and never before 9:00.");
  await until(`${idle} && !!document.querySelector('#messages .turn .answer')`, 'a finished reply');
  await check('chat', { required: ['#start-conversation', '#chat-menu-toggle'] });
  for (const [trigger, button, screen] of [['start-conversation', 'conversation-start-confirm', 'New conversation'],
    ['chat-menu-toggle', 'task-start-confirm', 'Start a new task']]) {
    await click('#' + trigger);
    if (trigger === 'chat-menu-toggle') await click('#new-chat-task');
    await until("document.activeElement?.textContent === 'Cancel'", screen + ' starts on Cancel');
    await check(screen, { keys: false, required: ['#' + button] });
    await press('Escape', 27);
    await until(`document.activeElement?.id === '${trigger}' && !document.getElementById('${button}')`, screen + ' returns focus');
  }
  await checkComposition();
  const summary = "document.querySelector('.turn .message-author button.work-summary')";
  await js(`${summary}.focus(); true`);
  await press(' ', 32);
  await until(`${summary}.getAttribute('aria-expanded') === 'true' && !!document.querySelector('.turn .work-list')`, 'the step summary opens');
  await press(' ', 32);
  await until(`document.activeElement === ${summary} && !document.querySelector('.turn .work-list')`, 'folding the steps keeps focus');
  // The chat's menus open over it, and the Run details drawer beside it.
  for (const [toggle, item, screen] of [['chat-menu-toggle', 'copy-conversation', 'chat: its menu'], ['attach', 'folder-pick', 'chat: the attach menu']]) {
    await js(`document.getElementById('${toggle}').click()`);
    await until(`!!document.getElementById('${item}')`, screen);
    await check(screen, { keys: false });
    // Its items move with the arrow keys, as a menu's do.
    await js(`document.getElementById('${item}').focus(); true`);
    await press('ArrowDown', 40);
    const moved = await js(`[document.activeElement?.id !== '${item}', document.activeElement?.getAttribute('role') ?? '']`);
    if (!moved[0] || !moved[1].startsWith('menuitem')) failures.push(`${screen}: ArrowDown does not move to the next item`);
    await js(`document.getElementById('${toggle}').click()`);
    await until(`document.getElementById('${toggle}').getAttribute('aria-expanded') !== 'true'`, `${screen} closes`);
  }
  await js("document.getElementById('chat-menu-toggle').click()");
  await until("!!document.getElementById('activity-toggle')", 'the menu');
  await js("document.getElementById('activity-toggle').click()");
  await until("document.getElementById('activity')?.hidden === false", 'the Run details drawer');
  await check('activity', { keys: false });
  await js("document.getElementById('input').focus()");
  await press('Escape', 27);
  assert.equal(await js("document.getElementById('activity').hidden"), false, 'Escape in the composer leaves Run details open');
  await js("document.querySelector('#activity [aria-label=\"Close run details\"]').click()");
  await until("document.getElementById('activity')?.hidden !== false", 'the Run details drawer closes');

  await checkDictation();
  await checkAttachments();
  await checkRefusedSideQuestions();

  // Finish this work before asking Gizmo for something else.
  await click('#chat-menu-toggle');
  await click('#settle-chat');
  await until("document.activeElement?.textContent === 'Cancel'", 'Finish starts on Cancel');
  await check('confirm Finish', { keys: false, required: ['#finish-confirm'] });
  await click('#finish-confirm');
  await until("!!document.getElementById('input') && !document.querySelector('#messages .turn')", 'Gizmo is ready again');
  await until("!!document.getElementById('done-undo')", 'Undo appears');
  await check('finished work', { from: 'settings', required: ['#done-undo', '.done-toast [aria-label=Dismiss]'] });
  await js("document.querySelector('.done-toast [aria-label=Dismiss]').click()");
  await until("!document.getElementById('done-undo')", 'the Undo notice closes');
  await send("Clear out last year's build folders under builds.");
  await until("!!document.getElementById('prompt')", 'the approval');
  await check('approval', { keys: false, approval: true });
  await keyboard('approval');
  await click('#new-bot');
  await until("document.activeElement.matches('.creation-dialog input')", 'create a bot while a request waits');
  await window.webContents.insertText('Draft bot');
  await click('.creation-dialog .change-appearance');
  await click('.avatar-dialog [aria-label=Yellow]');
  await click('.avatar-dialog .primary-button');
  await click('.creation-dialog .browser-waiting-bar button');
  await until("document.activeElement.id === 'prompt'", 'View request focuses the approval without answering it');
  await click('#new-bot');
  await until("document.querySelector('.creation-dialog input')?.value === 'Draft bot' && !!document.querySelector('.creation-dialog .setup-face [aria-label^=Yellow]')",
    'viewing the request preserves the unfinished name and color');
  await click('.creation-dialog .editor-actions .text-button');
  await click('#nav-apps');
  await js("a11yDemo.deliver({ type: 'transfer-closing' })");
  await click('.directory-dialog .toast [aria-label=Dismiss]');
  await until("!document.querySelector('.toast')", 'notices can be dismissed inside the directory');
  await click('.directory-dialog .browser-waiting-bar button');
  await until("document.activeElement.id === 'prompt'", 'the app directory returns to the unanswered request');
  await click('#nav-review');
  await until("!!document.querySelector('.review-wait button')", 'the pending approval appears in Needs review');
  await check('waiting now', { keys: false });
  await click('.review-wait button');
  await until("!!document.getElementById('prompt')", 'opening a waiting request leaves it unanswered');
  // Every full-width panel keeps the route to a waiting approval in view.
  const size = window.getContentSize();
  await js("document.getElementById('browser-toggle').click()");
  await until("!!document.getElementById('panel-close')", 'Browser beside the approval');
  await click('#panel-wide');
  await until("!!document.querySelector('.browser-solo .browser-waiting-bar')", 'the browser covers the pending request');
  await shortcut(',');
  await until("!!document.getElementById('settings-search')", 'Settings covers the request');
  await shortcut('j');
  await until("document.activeElement.id === 'prompt' && !!document.getElementById('browser-panel')", 'Ctrl+J focuses the remounted request');
  await nextPaint();
  assert.equal(await js("document.activeElement.id"), 'prompt', 'the request stays focused without selecting an answer');
  await click('#panel-wide');
  await until("!!document.querySelector('.browser-solo .skip-link[href=\"#prompt\"]')", 'the skip link names the hidden request');
  await js("document.querySelector('.skip-link').focus()");
  await press('Enter', 13);
  await until("document.activeElement.id === 'prompt' && !!document.getElementById('prompt').offsetHeight", 'the skip link reveals the question without choosing an answer');
  window.setContentSize(1010, 760);
  const split = "!!document.querySelector('#prompt')?.offsetHeight && !!document.getElementById('panel-close') && !!document.querySelector('#sidebar.collapsed')";
  await until(`innerWidth < 1180 && ${split}`, 'the sidebar makes room when an open panel gets narrower');
  for (const route of ['#panel-chat', '.browser-waiting-bar button']) {
    await js("document.querySelector('.chat-header .show-sidebar').click()");
    await until(`!!document.querySelector('${route}')?.offsetHeight`, `opening the sidebar reveals ${route}`);
    await js(`document.querySelector('${route}').focus()`);
    await press(' ', 32);
    await until(`${split} && document.activeElement.id === 'prompt'`, `${route} brings back the question without selecting an answer`);
  }
  window.setContentSize(...size);
  await until("innerWidth >= 1180 && !document.querySelector('#sidebar.collapsed')", 'the sidebar returns when there is room');
  window.setContentSize(620, 640);
  await until("innerWidth <= 620", 'a narrow workspace');
  await until("!!document.querySelector('.browser-solo .browser-waiting-bar[role=alert]')?.offsetHeight", 'a reminder above the browser');
  await js("document.getElementById('panel-files').click()");
  await until("!!document.getElementById('artifact-panel') && !!document.querySelector('.browser-waiting-bar')?.offsetHeight", 'a reminder above Files');
  await js("document.querySelector('.browser-waiting-bar button').click()");
  await until("!!document.getElementById('prompt')?.offsetHeight && !document.querySelector('.browser-waiting-bar')", 'the unanswered approval is visible again');
  window.setContentSize(...size);
  await until("innerWidth > 760", 'the full workspace');
  await js("document.getElementById('cancel').click()");
  await until(idle, 'the denied run ends');

  // Browser controls without loading any pages or opening a real profile.
  await js("document.getElementById('browser-toggle').click()");
  await until("!!document.getElementById('browser-panel')", 'the Browser panel');
  await check('browser panel', { required: ['#panel-files', '#browser-address', '#browser-library-toggle'] });
  await checkBrowserBookmarks();
  await js("document.getElementById('browser-profile').click()");
  await until("!!document.getElementById('browser-more')", 'profile options');
  await check('browser sign-ins', { required: ['#browser-more .outline-button', '#browser-more .danger-button'] });
  await js("document.getElementById('browser-profile').click()");
  await js(`(async () => {
    const { activeChatId: chatId } = await window.orion.chats.list();
    const tabs = Array.from({ length: 16 }, (_, i) => ({
      id: 't' + (i + 1), title: 'Order ' + i, url: 'https://store.example.invalid/' + i, byAgent: i < 8,
    }));
    tabs[0].zoom = 125;
    tabs[7].handoff = { reason: 'Check the order.', waiting: true };
    window.a11yDemo.deliver({ type: 'browser-state', view: { chatId, tabs, activeTabId: 't1' } });
  })()`);
  await until("!!document.getElementById('browser-attention')", 'the offscreen tab requests help');
  await check('browser waiting tab', { required: ['#browser-attention', '#browser-more-tabs', '#browser-library-toggle'] });
  await checkAddressSuggestions();
  await checkSuggestionChoice({ js, until, press, nextPaint, window });
  await js("window.a11yDemo.deliver({type:'browser-state', view:{tabs:[]}})");
  await checkUnknownHistory({ js, until, click });
  await js("document.getElementById('browser-toggle').click()");
  await until("!document.getElementById('browser-panel')", 'the Browser panel closes');

  // Administrator settings come from the host.
  await js(`window.a11yDemo.policy = { managed: true, disabledTools: ['run_shell'], requireApproval: ['run_remote'],
      disableCustomTools: true, disableScheduledRuns: true };
    window.a11yDemo.deliver({ type: 'schedule-changed' })`);
  await until("!!document.querySelector('.managed-notice summary')", 'the administrator policy');
  await js("document.querySelector('.managed-notice summary').click()");
  await check('Managed by your organization', { from: 'settings', required: ['.managed-notice summary'] });
  await js("window.a11yDemo.policy = null; window.a11yDemo.deliver({ type: 'schedule-changed' })");
  await until("!document.querySelector('.managed-notice')", 'the managed policy sample closes');

  await checkBotProfiles();
  // Only app-wide destinations belong in the sidebar's navigation.
  const places = await js("[...document.querySelectorAll('#places > .place-row, .sidebar-foot .place-row')].map(row => row.id)");
  if (places.join() !== 'nav-review,nav-apps,nav-usage,nav-help,settings') failures.push(`Unexpected sidebar: ${places.join()}`);
  for (const id of places) {
    await js(`document.getElementById(${JSON.stringify(id)}).click()`);
    const place = id.replace(/^nav-/, '');
    await until(`document.querySelector('.place')?.dataset.place === '${place}'`, `${id} opens`);
    if (id !== 'settings') {
      if (id === 'nav-apps') {
        const choice = '[data-optional-skill=windows-server]';
        await until(`document.querySelector('${choice} input')?.disabled === false`, 'optional skills load');
        await checkCategoryPicker();
        assert.equal(await js("document.querySelectorAll('.apps-page :is(#settings-apps, .account-access, .app-setup)').length"), 0);
        await checkSkillBotPicker();
        await click(choice + ' .app-row');
        await check('skills and related apps', { from: 'place-back', required: [
          '.category-trigger', '.skill-bot-trigger', choice + ' .app-row', choice + ' input', choice + ' .related-apps button',
        ] });
        await press('Escape', 27);
        await until("!document.querySelector('.directory-dialog')", 'Escape closes the directory');
        await checkSharedAccounts();
      } else await check(place);
      if (id === 'nav-usage') await checkUsageKeys();
      continue;
    }
    const tabs = await js("[...document.querySelectorAll('.settings-tabs [role=tab]')].map(tab => tab.value)");
    if (tabs.join() !== 'general,models,behavior,connections,permissions,subagents,system,updates,labs') {
      failures.push(`Unexpected Settings sections: ${tabs.join()}`);
    }
    for (const tab of tabs) {
      if (tab === 'permissions') await checkRulesRetry();
      else await click(`#settings-tab-${tab}`);
      await until(`document.getElementById('settings-tab-${tab}')?.getAttribute('aria-selected') === 'true'`, `${tab} opens`);
      await check(`settings: ${tab}`);
      if (tab === 'general') {
        await checkForcedColors('.setting-toggle input');
        await checkThemeChanges();
      }
      if (tab === 'behavior') {
        await checkSaving();
        await checkHelpLink();
      }
      if (tab === 'models') {
        await checkProviderEdit();
        await js("document.querySelector('.settings-more > summary').focus()");
        await press(' ', 32);
        await until("document.querySelector('.settings-more').open", 'Space expands the advanced model settings');
        await check('settings: advanced model settings');
        await checkTextEdits();
      }
      if (tab === 'connections') {
        await checkSignedInAccounts();
        await checkAccountRetry({ js, until, click });
      }
      if (tab === 'system') await checkTransfer();
      if (tab === 'updates') await checkForcedColors('.channel-option input');
    }
  }

  await checkReleaseGuide();
  await checkSettingsSearch();
  await editors();

  // First-run setup: its screens, as a new install shows them.
  await window.webContents.executeJavaScript("window.a11yDemo.deliver({ type: 'setup-required' }); true");
  await until("document.querySelector('.first-run')?.dataset.screen === 'welcome'", 'first-run setup');
  await check('first run: welcome');
  await js("document.getElementById('first-run-start').click()");
  await until("document.querySelector('.first-run')?.dataset.screen === 'connect'", 'the Connect screen');
  await check('first run: connect');
  // Continue immediately after typing a model. Automatic discovery must
  // leave this check alone, even when the service takes longer to answer.
  await js("a11yDemo.holdRequests('provider')");
  try {
    await selectOption('first-run-service', 'ollama');
    await js("document.getElementById('first-run-model').focus()");
    await window.webContents.insertText('typed-model');
    await click('#first-run-continue');
    await until("a11yDemo.calls.last?.model === 'typed-model'", 'Continue checks the typed model');
    assert.ok(await js("document.getElementById('first-run-model').matches(':disabled') && [...document.querySelectorAll('.first-run button')].every(button => button.matches(':disabled'))"),
      'the connection and navigation stay put until the save finishes');
    await pause(850);
    assert.equal(await js("a11yDemo.calls.length"), 1, 'a delayed listing did not replace the model check');
    await js('a11yDemo.calls[0]()');
    await until("document.querySelector('.first-run .check-result')?.textContent === 'Sample refusal'", 'the check result reaches setup');
  } finally { await js('a11yDemo.calls.restore()'); }
  assert.ok(await js("!document.getElementById('first-run-no-key') && !document.getElementById('first-run-key')"), 'Ollama needs no key or key help');
  await selectOption('first-run-service', 'other');
  await js("document.getElementById('first-run-url').focus()");
  await window.webContents.insertText('https://models.invalid/v1');
  await js("document.getElementById('first-run-model').focus()");
  await window.webContents.insertText('manual');
  await js("document.getElementById('first-run-key').focus()");
  await window.webContents.insertText('sample-key');
  await click('#first-run-no-key');
  await until("document.querySelector('.first-run')?.dataset.screen === 'no-key'", 'the no-key screen');
  await checkNoKeyRoutes();
  await js("[...document.querySelectorAll('.first-run button')].find(button => button.textContent === 'Back').click()");
  await until("document.querySelector('.first-run')?.dataset.screen === 'connect'", 'back to Connect');
  assert.ok(await js(`document.getElementById('first-run-service').value === 'other' &&
    document.getElementById('first-run-url').value === 'https://models.invalid/v1' &&
    document.getElementById('first-run-model').value === 'manual-updated' && !document.getElementById('first-run-key').value`),
    'Back keeps the destination and model but clears the secret');
  const calls = 'window.a11yDemo.calls';
  await js("window.a11yDemo.holdRequests('provider')");
  try {
    await click('#first-run-no-key');
    await click('#first-run-ollama');
    await until(`${calls}.length === 1 && !${calls}.last.model`, 'setup lists the local models automatically');
    await js(`${calls}[0]({ message: 'Available', reachable: true, auth: 'ok', models: ['sample-model'] })`);
    await until("!!document.querySelector('select#first-run-model option[value=sample-model]')", 'setup offers the provider’s model');
    await check('first run: choose model', { required: ['select#first-run-model'] });
    await selectOption('first-run-model', 'sample-model');
    await until(`${calls}.length === 2 && ${calls}.last.model === 'sample-model'`, 'setup checks the chosen model');
    await js(`${calls}[1]({ message: 'The listed model is unavailable.', reachable: true, auth: 'ok', kind: 'model_not_found' })`);
    await until("!!document.querySelector('.first-run .check-result.form-error') && document.getElementById('first-run-continue').disabled", 'a listed model that cannot answer does not pass');
    await openTroubleshooting('first-run');
    assert.equal(await js("document.getElementById('first-run-tool-mode').value"), '', 'new connections default to the check result');
    await click('#first-run-test');
    await until(`${calls}.length === 3 && ${calls}.last.model === 'sample-model'`, 'Check again tests the model, not just its listing');
    await js(`${calls}[2]({ message: 'Available', reachable: true, auth: 'ok', generation: 'pass', nativeTools: 'fail', toolMode: 'bridge' })`);
    await until("!document.getElementById('first-run-continue').disabled", 'the model is ready');
    await click('#first-run-continue');
    await until("document.querySelector('.first-run')?.dataset.screen === 'ready'", 'the last screen');
    assert.equal(await js("a11yDemo.providerSaves.at(-1)?.toolMode"), 'bridge', 'setup saves the working text bridge');
    await check('first run: ready', { required: ['#first-run-finish'] });
  } finally { await js(`${calls}.restore()`); }
  await js("a11yDemo.holdRequests('ready')");
  try {
    await click('#first-run-finish');
    await until(`${calls}.length === 1 && document.getElementById('first-run-finish')?.disabled`, 'setup waits for chat startup');
    await js(`${calls}[0]()`);
    await until("document.querySelector('.first-run .form-error')?.textContent === 'Sample refusal' && !document.getElementById('first-run-finish').disabled",
      'a startup error leaves the final screen open for retry');
  } finally { await js(`${calls}.restore()`); }
  await click('#first-run-finish');
  await until("!document.querySelector('.first-run') && !!document.getElementById('input')", 'retry starts the chat');
  await js('a11yDemo.enableAttachments()');
  try {
    await send('Plan my afternoon');
    await until("a11yDemo.files.sent[0]?.text === 'Plan my afternoon'", 'the first message can be sent without choosing a protocol');
  } finally { await js('a11yDemo.files.restore()'); }
  await checkSignedInSetup();
}

runDemo(async view => {
  window = view;
  try { await run(); } catch (error) { failures.push(`the check stopped: ${error.stack ?? error.message}`); }
  if (notes.length) console.log(`\nNoted (moderate or minor, not failing): ${notes.length}\n  ${[...new Set(notes)].join('\n  ')}`);
  if (failures.length) throw new Error(`Accessibility check failed: ${failures.length}\n  ${[...new Set(failures)].join('\n  ')}`);
  console.log(`\nAccessibility check passed: ${screens} screens, no serious or critical issue.`);
});
