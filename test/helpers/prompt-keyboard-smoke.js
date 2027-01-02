// Part of npm run test:desktop -- --sign-in: who has the keyboard after a
// prompt of a page's, in the real window (the whole table is in
// test/prompt-keyboard.test.js). Keys go where the system would send them: to
// the page that was given the keyboard last, else to Gizmo's window. With
// --os-focus the system's own focus is compared with that.
import assert from 'node:assert/strict';
import { NAME, PASSWORD, signInServer } from './browser-sign-in-smoke.js';

const MAC = process.platform === 'darwin';
const COMMAND = MAC ? 'meta' : 'control';
// How long Tab still counts as typing (prompt-keyboard.js), and a little more.
const PAUSE_MS = 1_900;
const HELD = /Click, or pause and press Tab\.$/;

export async function checkPromptKeyboard({ app, BrowserWindow, ipcMain, window, webContents, osFocus, session, profile, js, until, click, shot, browserState, selectedChat }) {
  const server = await signInServer();
  const { at, state } = server, site = session.fromPath(profile);
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const call = (name, ...args) => js(`window.orion.browser.${name}(${args.map(value => JSON.stringify(value)).join(', ')})`);
  const prompt = "document.querySelector('.browser-sign-in')";
  const value = selector => js(`document.querySelector(${JSON.stringify(selector)})?.value ?? ''`);
  const notice = () => js("document.getElementById('held-keys')?.textContent ?? 'none on the page'");

  const openPanel = async () => {
    if (!await js("!!document.querySelector('#browser-address')")) await click('#browser-toggle');
    await until("!!document.querySelector('#browser-address')");
  };

  // Who has the keyboard: a page's contents, or null for Gizmo's window.
  let owner = null;
  const given = contents => {
    owner = contents === window.webContents ? null : contents;
    if (!osFocus) void js(`document.hasFocus = () => ${owner === null}; 1`);
  };
  const watched = new Map();
  const watch = contents => {
    if (watched.has(contents)) return;
    const focus = contents.focus;
    watched.set(contents, true);
    contents.focus = function () { given(contents); return focus.call(this); };
  };
  // Whether Gizmo's window is the one in use. Without --os-focus it says so itself.
  if (!osFocus) window.isFocused = () => true;
  // A click in a page: the system puts its focus there. (A made-up mouse event
  // does not, and a window nobody uses may not say so.)
  const clickInPage = async page => {
    let told = false;
    page.once('focus', () => { told = true; });
    page.focus();
    await pause(100);
    if (!told && !osFocus) page.emit('focus');
    await pause(100);
  };
  const onCreated = (_event, contents) => watch(contents);
  app.on('web-contents-created', onCreated);
  webContents.getAllWebContents().forEach(watch);
  // Times another program had the system's focus: then it says nothing about Gizmo.
  let elsewhere = 0;
  const checkOwner = async what => {
    if (!osFocus) return;
    for (let i = 0; i < 40 && (owner ?? window.webContents).isFocused() !== true; i++) await pause(25);
    if (!window.isFocused()) { elsewhere++; return; }
    const focused = webContents.getAllWebContents().filter(each => each.isFocused()).map(each => (each === window.webContents ? 'Gizmo' : each.getURL()));
    assert.deepEqual(focused, [owner ? owner.getURL() : 'Gizmo'], `${what}: the system agrees who has the keyboard`);
  };

  const press = async (keyCode, modifiers = []) => {
    const target = owner && !owner.isDestroyed() ? owner : window.webContents;
    const text = !modifiers.some(each => each !== 'shift') && !['Tab', 'PageDown'].includes(keyCode);
    for (const type of ['keyDown', ...(text ? ['char'] : []), 'keyUp']) target.sendInputEvent({ type, modifiers, keyCode: type === 'char' ? { Enter: '\r' }[keyCode] ?? keyCode : keyCode });
  };
  const write = async text => { for (const key of text) await press(key); };
  // A real click on something in Gizmo's window, scrolled to where it is out of
  // view. holdMs: how long the button is down.
  const clickOn = async (selector, holdMs = 0) => {
    await until(`!!document.querySelector(${JSON.stringify(selector)})`);
    const { x, y, hit } = await js(`(node => {
      node.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const box = node.getBoundingClientRect(), x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
      return { x, y, hit: node.contains(document.elementFromPoint(x, y)) };
    })(document.querySelector(${JSON.stringify(selector)}))`);
    assert.equal(hit, true, `${selector} can be clicked`);
    if (osFocus) window.focus();
    window.webContents.focus();
    for (const type of ['mouseDown', 'mouseUp']) {
      window.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
      if (type === 'mouseDown') await pause(holdMs);
    }
  };
  const inPage = (page, code) => page.executeJavaScript(`{ ${code}; 1 }`, true);
  const loaded = async url => {
    for (let i = 0; i < 400; i++) {
      const page = webContents.getAllWebContents().find(each => each.getURL() === url && !each.isLoadingMainFrame());
      if (page) return page;
      await pause(25);
    }
    throw new Error(`Not loaded: ${url}`);
  };
  const RECORD = "window.keys = ''; addEventListener('keydown', event => { keys += event.key; }, true)";

  let opened = 0;
  // A page of somebody's, on its own in the browser, that writes down every key.
  const opener = async () => {
    const { tabs } = await browserState();
    for (const { id } of tabs) await call('close', id);
    await js("document.activeElement?.blur(); 1");
    const url = at('bank.sign-in.test', `/opener-${opened++}`);
    const tab = await call('open', url);
    const page = await loaded(url);
    await inPage(page, RECORD);
    await until(`document.querySelector('.browser-tab.selected') && !${prompt}`);
    // The frame's own call: a page's waits while the next one is on its way.
    return { page, tab, keys: () => page.mainFrame.executeJavaScript('window.keys') };
  };
  const ask = (page, url, frame) => inPage(page, frame
    ? `const f = document.createElement('iframe'); f.id = 'asks'; f.src = ${JSON.stringify(url)}; document.body.append(f)`
    : `location.href = ${JSON.stringify(url)}`);
  const fill = async (name, password) => {
    await until(`${prompt}?.querySelector('button[type=submit]')?.getAttribute('aria-disabled') === 'false'`);
    await clickOn('.browser-sign-in input');
    await until(`document.activeElement === ${prompt}.querySelector('input')`);
    await write(name);
    await press('Tab');
    await write(password);
    await until(`${prompt}.querySelectorAll('input')[1].value === ${JSON.stringify(password)}`);
  };

  // As small as on a CI runner: a prompt has to be scrolled there.
  const size = window.getContentSize();
  window.setContentSize(1008, 681);
  try {
    await openPanel();
    // A name and password are refused, and typed again without a click.
    for (const proxy of [false, true]) for (const frame of [false, true]) {
      const what = `${frame ? 'frame' : 'top page'}, ${proxy ? 'proxy' : 'site'}`;
      await site.setProxy({ mode: 'direct' });
      await site.clearAuthCache();
      const { page, keys } = await opener();
      if (proxy) await site.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${server.port}` });
      const url = proxy ? `http://behind.sign-in.test/${opened}` : at('basic.sign-in.test');
      await ask(page, url, frame);
      await fill(NAME, 'wrong');
      await press('Enter');
      // Once also before the site replies.
      if (frame && !proxy) await write('ab');
      await until(`!!${prompt}?.querySelector('.browser-sign-in-refused')`);
      await pause(200);
      await write(NAME);
      await press('Tab');
      await write(PASSWORD);
      await press('Enter');
      await pause(700);
      assert.equal(await keys(), '', `${what}: the page behind the prompt received nothing`);
      assert.equal(await js(`${prompt}.contains(document.activeElement)`), true, `${what}: the new prompt's card has the keyboard`);
      assert.equal(await js(`[...${prompt}.querySelectorAll('input')].map(input => input.value).join()`), ',', `${what}: nor did the new prompt`);
      assert.match(await notice(), HELD, `${what}: and it is said`);
      assert.equal(await js("(rect => rect.height > 10 && rect.width > 100)(document.getElementById('held-keys').getBoundingClientRect())"), true, `${what}: and it can be seen`);
      await checkOwner(what);
      if (!proxy) await shot(`browser-keys-held-${frame ? 'frame' : 'page'}`);
      // Two unhurried Tabs lead back into the prompt.
      await pause(PAUSE_MS);
      await press('Tab');
      await until("/^Pause, then press Tab again/.test(document.getElementById('held-keys').textContent)");
      await pause(PAUSE_MS);
      await press('Tab');
      await until("document.getElementById('held-keys').textContent === ''");
      assert.equal(await js(`${prompt}.contains(document.activeElement)`), true, `${what}: the keyboard is in the prompt`);
      // Taken: now the page has it, and not the one before.
      await fill(NAME, PASSWORD);
      assert.equal(owner, null, what);
      await press('Enter');
      for (let i = 0; i < 200 && !owner; i++) await pause(25);
      assert.equal(owner?.getURL(), frame ? page.getURL() : url, `${what}: the page has the keyboard once the site let the user in`);
      if (frame) assert.equal(await keys(), '', what);
      assert.equal(await notice(), '', what);
      await checkOwner(`${what}, let in`);
    }
    await site.setProxy({ mode: 'direct' });

    // While the site takes its time to refuse, the page sends requests of its own
    // to the same address, which get through.
    const others = "for (const init of [{ headers: { 'x-requested-with': '1' } }, { method: 'HEAD' }]) fetch(URL_, { credentials: 'omit', cache: 'no-store', ...init }).catch(() => {})";
    for (const frame of [false, true]) {
      const what = `${frame ? 'frame' : 'top page'}, other requests get through`;
      await site.clearAuthCache();
      const { page, keys } = await opener();
      const url = at('slow.sign-in.test', '/ask');
      state.others = 0;
      await ask(page, url, frame);
      for (const [index, wrong] of ['wrong', 'wrong again'].entries()) {
        await fill(NAME, wrong);
        await press('Enter');
        await until(`!${prompt}`);
        await page.mainFrame.executeJavaScript(`{ ${others.replaceAll('URL_', JSON.stringify(url))}; 1 }`, true);
        for (let i = 0; i < 40 && state.others < 3 * (index + 1); i++) await pause(25);
        assert.equal(state.others, 3 * (index + 1), `${what}: the preflight, GET and HEAD were answered`);
        await until(`!!${prompt}?.querySelector('.browser-sign-in-refused')`);
        await pause(200);
        await write(PASSWORD);
        await pause(200);
        assert.equal(await keys(), '', `${what}: the page received nothing`);
        assert.match(await notice(), HELD, what);
        await checkOwner(what);
      }
      await fill(NAME, 'wrong');
      await press('Enter');
      await pause(1_700);
      assert.equal(await js(`!!${prompt}`), false, `${what}: three tries are the limit`);
      assert.equal(owner, null, what);
    }

    // The first click counts, also while the panel says that keys do nothing.
    {
      await site.clearAuthCache();
      const { page } = await opener();
      await ask(page, at('basic.sign-in.test'), true);
      await fill(NAME, 'wrong');
      await press('Enter');
      await until(`!!${prompt}?.querySelector('.browser-sign-in-refused')`);
      await until(`${prompt}.querySelector('button[type=submit]').getAttribute('aria-disabled') === 'false'`);
      await write('x');
      assert.match(await notice(), HELD);
      await clickOn('.browser-sign-in .outline-button', 120);
      await until(`!${prompt}`);
      await until("document.getElementById('held-keys').textContent === ''");
    }

    // The user's click in the page ends what was held, and what the panel said.
    {
      const what = 'a click in the page after the prompt went';
      await site.clearAuthCache();
      const { page, keys } = await opener();
      await ask(page, at('basic.sign-in.test'), true);
      await fill('ha', 'half');
      await inPage(page, "document.getElementById('asks').remove()");
      await until("/is gone/.test(document.getElementById('held-keys').textContent)");
      // Nothing the page does counts as one.
      await inPage(page, "window.focus(); document.getElementById('secret').focus(); window.open('about:blank')?.close(); const d = document.createElement('dialog'); document.body.append(d); d.showModal(); d.close()");
      await pause(300);
      const { tabs } = await browserState();
      for (const { id, url } of tabs) if (url !== page.getURL()) await call('close', id);
      assert.match(await notice(), HELD, 'the page cannot end it by itself');
      await clickInPage(page);
      assert.equal(await notice(), '', `${what}: nothing says that keys are ignored`);
      await press('k');
      await pause(100);
      assert.equal(await keys(), 'k', `${what}: and they are not`);
      await checkOwner(what);
    }
    {
      const what = 'Sign in, a click in the page, then refused';
      const { page, keys } = await opener();
      await ask(page, at('slow.sign-in.test', '/ask'), true);
      await fill(NAME, 'wrong');
      await press('Enter');
      await until(`!${prompt}`);
      await clickInPage(page);
      await until(`!!${prompt}?.querySelector('.browser-sign-in-refused')`);
      assert.equal(await notice(), '', what);
      await press('k');
      await pause(100);
      assert.equal(await keys(), 'k', what);
      assert.equal(await js(`${prompt}.querySelector('input').value`), '', what);
    }

    // A slow page is there while the user is in another program.
    {
      const what = 'another program in front';
      await site.clearAuthCache();
      await opener();
      await clickOn('#browser-address');
      await until("document.activeElement?.id === 'browser-address'");
      await js("document.querySelector('#browser-address').select()");
      const url = at('bank.sign-in.test', '/late');
      await write(url);
      await press('Enter');
      const other = osFocus ? new BrowserWindow({ width: 300, height: 200 }) : null;
      if (other) other.focus(); else window.isFocused = () => false;
      await loaded(url);
      await pause(400);
      assert.equal(owner, null, `${what}: the page is not given the keyboard`);
      assert.equal(window.isFocused(), false, `${what}: and stays in front`);
      other?.destroy();
      if (osFocus) window.focus(); else { window.isFocused = () => true; await js("dispatchEvent(new Event('focus')); 1"); }
      for (let i = 0; i < 80 && !owner; i++) await pause(25);
      assert.equal(owner?.getURL(), url, `${what}: the page has it once the user is back`);
      await checkOwner(what);
    }

    // The user leaves half way through a password, with each shortcut.
    const first = await selectedChat();
    if (await js("document.querySelectorAll('[data-bot-id]').length") < 2) {
      await js("window.orion.bots.create({ name: 'Second', mission: 'Wait.', schedule: null }).then(() => 1)");
      await until("document.querySelectorAll('[data-bot-id]').length > 1");
    }
    const leave = {
      'a new tab': [['T', [COMMAND]], '#browser-address'],
      'the next bot': [['Tab', ['control']], '#input'],
      'a bot by number': [['2', [COMMAND]], '#input'],
      'closing the panel': [['W', [COMMAND]], '#input'],
      'the panel’s own shortcut': [['B', [COMMAND, 'shift']], '#input'],
    };
    for (const [what, [[key, modifiers], field]] of Object.entries(leave)) for (const frame of [false, true]) {
      await site.clearAuthCache();
      await js(`window.orion.chats.activate(${JSON.stringify(first)}).then(() => 1)`);
      await until("!!document.querySelector('#browser-toggle')");
      await openPanel();
      const { page } = await opener();
      await ask(page, at('basic.sign-in.test'), frame);
      await fill('ha', 'half');
      await press(key, modifiers);
      await until(`!${prompt}`);
      await pause(300);
      assert.equal(await notice(), '', `${what}: nothing says that keys are ignored`);
      if (!await js(`document.activeElement === document.querySelector('${field}')`)) await js(`document.querySelector('${field}').focus()`);
      await press('z');
      await until(`/z$/.test(document.querySelector('${field}').value)`);
      await js(`document.querySelector('${field}').select()`);
      for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode: 'Backspace' });
      await until(`document.querySelector('${field}').value === ''`);
      await checkOwner(what);
    }
    await js(`window.orion.chats.activate(${JSON.stringify(first)}).then(() => 1)`);
    await openPanel();

    // A typed address: the page gets the keyboard, once it is there.
    const addresses = {
      'the start page': async () => { for (const { id } of (await browserState()).tabs) await call('close', id); },
      'a blank tab': async () => { await opener(); await call('open', ''); await until("document.querySelector('#browser-address').value === ''"); },
      'another page': async () => { await opener(); },
    };
    for (const [what, prepare] of Object.entries(addresses)) {
      await prepare();
      await pause(200);
      await clickOn('#browser-address');
      await until("document.activeElement?.id === 'browser-address'");
      await js("document.querySelector('#browser-address').select()");
      const url = at('bank.sign-in.test', `/typed-${opened++}`);
      await write(url);
      await until(`document.querySelector('#browser-address').value.startsWith(${JSON.stringify(url)})`);
      assert.equal(owner, null, `${what}: Gizmo has it while the address is typed`);
      await press('Enter');
      for (let i = 0; i < 200 && !owner; i++) await pause(25);
      assert.equal(owner?.getURL(), url, `${what}: the typed page has the keyboard`);
      await checkOwner(what);
      await inPage(owner, "document.getElementById('secret').focus()");
      await press('k');
      await pause(100);
      assert.equal(await owner.executeJavaScript("document.getElementById('secret').value"), 'k', what);
    }

    // The page takes the prompt away: that is said, and can be seen.
    const { page, keys } = await opener();
    await ask(page, at('random.sign-in.test'), true);
    await fill('ha', 'half');
    await inPage(page, "document.getElementById('asks').remove()");
    await until(`!${prompt}`);
    assert.equal(await notice(), 'The sign-in request is gone. Click, or pause and press Tab.');
    assert.equal(await js("document.getElementById('held-keys').getAttribute('role')"), 'alert');
    await write('way');
    assert.equal(await keys(), '');
    await shot('browser-prompt-gone');
    await clickOn('#browser-address');
    await until("document.getElementById('held-keys').textContent === ''");
    await write('q');
    await until("/q$/.test(document.querySelector('#browser-address').value)");

    // Gizmo's window is loaded again half way through a password.
    {
      const what = 'the window loaded again';
      const { page } = await opener();
      await ask(page, at('basic.sign-in.test'), true);
      await fill('ha', 'half');
      const again = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
      // The window hears of the browser late: its message box is there first.
      const channel = 'orion:browser:state', answer = ipcMain._invokeHandlers.get(channel);
      let tell;
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (...asked) => new Promise(resolve => { tell = () => resolve(answer(...asked)); }));
      try {
        window.webContents.reload();
        await again;
        if (!osFocus) await js('document.hasFocus = () => true; 1');
        await until("!!document.getElementById('input')");
        await pause(300);
        assert.notEqual(await js('document.activeElement?.id'), 'input', `${what}: the message box waits to know`);
        await write('way');
        assert.equal(await value('#input'), '', `${what}: nothing is typed before it knows`);
        tell();
      } finally {
        ipcMain.removeHandler(channel);
        ipcMain._invokeHandlers.set(channel, answer);
      }
      await until(`!!${prompt}`);
      await pause(300);
      assert.notEqual(await js('document.activeElement?.id'), 'input', `${what}: the message box does not take the keyboard`);
      await write('way');
      await pause(100);
      assert.deepEqual([await value('#input'), await value('.browser-sign-in input')], ['', ''], `${what}: the rest is typed nowhere`);
      for (const { id } of (await browserState()).tabs) await call('close', id);
      // Without a prompt it does.
      const bare = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
      window.webContents.reload();
      await bare;
      await until("!!document.getElementById('input')");
      if (await js("!document.querySelector('#browser-address')")) await until("document.activeElement?.id === 'input'");
      await pause(500);
    }
    if (elsewhere) console.log(`Another program had the system's focus at ${elsewhere} of the checks; they were skipped.`);
    // Nobody else uses a CI runner.
    if (process.env.CI) assert.equal(elsewhere, 0);
  } finally {
    if (!osFocus) delete window.isFocused;
    window.setContentSize(...size);
    app.off('web-contents-created', onCreated);
    for (const contents of watched.keys()) if (!contents.isDestroyed()) delete contents.focus;
    await js('delete document.hasFocus; 1');
    await site.setProxy({ mode: 'direct' }).catch(() => {});
    server.close();
  }
}
