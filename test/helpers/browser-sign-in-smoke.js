// npm run test:desktop -- --sign-in. Sign-in in Gizmo's browser (#1606)
// against servers on 127.0.0.1: every test name below resolves there, and
// the browser goes to no real proxy. Hosts that may be offered the Windows
// account never send the second NTLM message, so no response is ever
// computed from the real account: the first message, which holds no secret,
// already says that Chromium would sign in.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { createServer as createSocketServer } from 'node:net';

export const NAME = 'jane-1606', PASSWORD = 'made-up-password-1606';
const PRIVATE = /made-up-password-1606|jane-1606/;
const LISTED = 'portal.sign-in.test', SINGLE = 'gizmosignin';
const UNLISTED = [SINGLE, 'sub.portal.sign-in.test', 'evilportal.sign-in.test', 'portal.sign-in.test.other.sign-in.test', 'portal.sign-in.test.', 'sign-in.test'];

// Before Electron is ready.
export function useSignInHosts(app) {
  app.commandLine.appendSwitch('host-resolver-rules', ['asks-*.test', 'sign-in.test', '*.sign-in.test', '*.sign-in.test.', SINGLE].map(name => `MAP ${name} 127.0.0.1`).join(','));
}

const md5 = value => createHash('md5').update(value).digest('hex');
function digestAccepted(header) {
  const field = name => new RegExp(`\\b${name}="?([^",]+)"?`).exec(header)?.[1] ?? '';
  const secret = md5(`${NAME}:digest:${PASSWORD}`);
  return field('response') === md5([secret, field('nonce'), field('nc'), field('cnonce'), field('qop'), md5(`GET:${field('uri')}`)].join(':'));
}

// The server's half of NTLM, enough for Chromium to answer it.
function ntlmChallenge() {
  const target = Buffer.from('FIXTURE', 'utf16le');
  const pair = (id, value) => { const head = Buffer.alloc(4); head.writeUInt16LE(id, 0); head.writeUInt16LE(value.length, 2); return Buffer.concat([head, value]); };
  const info = Buffer.concat([pair(2, target), pair(1, target), Buffer.alloc(4)]);
  const head = Buffer.alloc(56);
  head.write('NTLMSSP\0', 0, 'latin1');
  head.writeUInt32LE(2, 8);
  head.writeUInt16LE(target.length, 12); head.writeUInt16LE(target.length, 14); head.writeUInt32LE(56, 16);
  head.writeUInt32LE(0xa08a8205, 20);
  Buffer.from('0123456789abcdef', 'hex').copy(head, 24);
  head.writeUInt16LE(info.length, 40); head.writeUInt16LE(info.length, 42); head.writeUInt32LE(56 + target.length, 44);
  Buffer.from([10, 0, 0, 0, 0, 0, 0, 15]).copy(head, 48);
  return Buffer.concat([head, target, info]).toString('base64');
}
const ntlmMessage = header => Buffer.from(header.split(' ')[1] ?? '', 'base64');
const ntlmUser = message => message.subarray(message.readUInt32LE(40), message.readUInt32LE(40) + message.readUInt16LE(36)).toString('utf16le');

// seen: { host, kind, user } of every request that carried a sign-in.
export async function signInServer() {
  const seen = [];
  const state = { typed: false };
  const basic = `Basic ${Buffer.from(`${NAME}:${PASSWORD}`).toString('base64')}`;
  const server = createServer((request, response) => {
    const answer = (status, body = '', headers = {}) => { response.writeHead(status, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(body), ...headers }); response.end(body); };
    // A site takes a moment to refuse a password, in which keys go somewhere.
    const refuse = (sent, ...reply) => (sent ? setTimeout(answer, 200, ...reply) : answer(...reply));
    const url = new URL(request.url, `http://${request.headers.host}`);
    const host = request.headers.host.replace(/:\d+$/, '');
    if (request.url.startsWith('http://')) {
      const header = request.headers['proxy-authorization'];
      if (header) seen.push({ host: 'proxy', kind: header.split(' ')[0] });
      return header === basic ? answer(200, '<title>Through the proxy</title>') : refuse(header, 407, 'proxy', { 'Proxy-Authenticate': 'Basic realm="proxy"' });
    }
    const to = url.searchParams.get('to');
    if (to) return answer(302, '', { Location: to });
    const header = request.headers.authorization ?? '';
    const kind = header.split(' ')[0];
    if (header) seen.push({ host, kind });
    // A site that takes its time to refuse, and lets other requests through.
    if (host === 'slow.sign-in.test') {
      const open = { 'Access-Control-Allow-Origin': request.headers.origin ?? '*', 'Access-Control-Allow-Headers': 'x-requested-with', 'Cache-Control': 'no-store' };
      if (request.method !== 'GET' || request.headers['x-requested-with']) {
        state.others = (state.others ?? 0) + 1;
        return answer(request.method === 'OPTIONS' ? 204 : 200, '', open);
      }
      const reply = () => (header === basic ? answer(200, '<title>Slow in</title>', open) : answer(401, '<title>Slow out</title>', { ...open, 'WWW-Authenticate': 'Basic realm="slow"' }));
      return header ? setTimeout(reply, 1_200) : reply();
    }
    // A page that is long in coming.
    if (url.pathname === '/late') return setTimeout(answer, 900, 200, '<title>Late</title>');
    if (host === 'news.sign-in.test') return answer(200, `<title>News</title><iframe src="http://frame.sign-in.test:${server.address().port}/"></iframe>`);
    if (url.pathname === '/no-content') return answer(204);
    if (host.startsWith('asks-')) return answer(200, `<title>Asks</title><script>setTimeout(() => ${host.startsWith('asks-prompt') ? "prompt('More?')" : "confirm('Sure?')"}, 50)</script>`);
    if (['bank.sign-in.test', 'plain-a.sign-in.test', 'plain-b.sign-in.test'].includes(host)) return answer(200, '<title>Bank</title><input id="secret" type="password">');
    if (host === 'random.sign-in.test' || host.startsWith('evil!')) return answer(401, '<title>Random out</title>', { 'WWW-Authenticate': `Basic realm="${Math.random()}"` });
    if (['basic.sign-in.test', 'frame.sign-in.test'].includes(host)) {
      return header === basic ? answer(200, '<title>Basic in</title>') : refuse(header, 401, '<title>Basic out</title>', { 'WWW-Authenticate': 'Basic realm="basic"' });
    }
    if (host === 'digest.sign-in.test') {
      return digestAccepted(header) ? answer(200, '<title>Digest in</title>')
        : answer(401, '<title>Digest out</title>', { 'WWW-Authenticate': 'Digest realm="digest", nonce="n1606", qop="auth", algorithm=MD5' });
    }
    if (host === 'ntlm.sign-in.test' && kind === 'NTLM' && state.typed) {
      const message = ntlmMessage(header);
      if (message.readUInt32LE(8) === 1) return answer(401, '', { 'WWW-Authenticate': `NTLM ${ntlmChallenge()}` });
      seen.at(-1).user = ntlmUser(message);
      return answer(200, '<title>NTLM in</title>');
    }
    // An offer ends here: no second message, so no response to a challenge.
    return header ? answer(403, `<title>Offered ${host}</title>`) : answer(401, `<title>Refused ${host}</title>`, { 'WWW-Authenticate': url.pathname === '/negotiate' ? 'Negotiate' : 'NTLM' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { seen, state, port, at: (host, path = '/') => `http://${host}:${port}${path}`, close: () => { server.closeAllConnections(); server.close(); } };
}

// https and http on one port: the first byte says which. seen: the protocol
// and path of every request that carried a sign-in.
async function twoProtocolServer() {
  const seen = [];
  const handler = protocol => (request, response) => {
    const url = new URL(request.url, `${protocol}://${request.headers.host}`);
    const to = url.searchParams.get('to');
    if (to) { response.writeHead(302, { Location: to }); return response.end(); }
    if (request.headers.authorization) seen.push(`${protocol} ${url.pathname}`);
    response.writeHead(request.headers.authorization ? 200 : 401, { 'Content-Type': 'text/html', 'WWW-Authenticate': 'Basic realm="same"' });
    response.end('<title>Both</title>');
  };
  const pem = name => readFileSync(new URL(`../fixtures/tls/test-only-${name}.pem`, import.meta.url));
  const secure = createSecureServer({ cert: pem('cert'), key: pem('key') }, handler('https'));
  const plain = createServer(handler('http'));
  const sockets = new Set();
  const server = createSocketServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket)).on('error', () => {});
    socket.once('data', chunk => {
      socket.pause();
      socket.unshift(chunk);
      (chunk[0] === 0x16 ? secure : plain).emit('connection', socket);
      process.nextTick(() => socket.resume());
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const at = (protocol, path) => `${protocol}://both.sign-in.test:${server.address().port}${path}`;
  return { seen, at, close: () => { for (const socket of sockets) socket.destroy(); server.close(); } };
}

export async function checkSignIn({ app, window, webContents, osFocus, session, profile, js, until, click, shot, browserState, browserHost, selectedChat, heldReply }) {
  const { diagnosticEvents } = await import('../../src/diagnostics.js');
  const server = await signInServer();
  const { seen, state, at } = server;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const call = (name, ...args) => js(`window.orion.browser.${name}(${args.map(value => JSON.stringify(value)).join(', ')})`);
  const refusal = (name, ...args) => js(`window.orion.browser.${name}(${args.map(value => JSON.stringify(value)).join(', ')}).then(() => 'accepted', error => error.message)`);
  const prompt = "document.querySelector('.browser-sign-in')";
  const text = selector => js(`${prompt}?.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
  const type = (name, password) => js(`(() => { const [n, p] = ${prompt}.querySelectorAll('input'); n.value = ${JSON.stringify(name)}; p.value = ${JSON.stringify(password)}; })()`);
  const armed = () => until(`${prompt}?.querySelector('button[type=submit]')?.getAttribute('aria-disabled') === 'false'`);
  const answer = async (name, password) => { await armed(); await type(name, password); await js(`${prompt}.querySelector('button[type=submit]').click()`); };
  const cancel = async () => { await js(`${prompt}.querySelector('.outline-button').click()`); await until(`!${prompt}`); };
  const titled = title => until(`document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === ${JSON.stringify(title)}`);

  await click('#browser-toggle');
  const tab = await call('open', '');
  await until("!!document.querySelector('.browser-tab')");
  const site = session.fromPath(profile);
  await site.setProxy({ mode: 'direct' });
  // Where a page ends up: signed in by itself ("offered"), or asked ("prompt").
  // Every case starts with nothing remembered.
  const visit = async url => {
    await site.clearAuthCache();
    seen.length = 0;
    await call('navigate', tab, url);
    for (let i = 0; i < 400; i++) {
      const { title, signIn, loading } = (await browserState()).tabs.find(item => item.id === tab);
      if (seen.length && !loading) return { offered: seen[0].host, title };
      if (signIn) { await until(`!!${prompt}`); return { prompt: signIn.site }; }
      await pause(25);
    }
    throw new Error(`Neither signed in nor asked: ${url}`);
  };
  // Kerberos and its zones are Windows'. Elsewhere Negotiate needs a system
  // library and may never ask, so only NTLM is checked there.
  const schemes = process.platform === 'win32' ? ['/', '/negotiate'] : ['/'];
  // The page at an address, once it has loaded.
  const loaded = async url => {
    for (let i = 0; i < 400; i++) {
      const page = webContents.getAllWebContents().find(each => each.getURL() === url && !each.isLoadingMainFrame());
      if (page) return page;
      await pause(25);
    }
    throw new Error(`Not loaded: ${url}`);
  };
  // As a scheduled run opens a page: in a tab of its own, with nobody there.
  const openInRun = async (run, url) => {
    try { return await browserHost().run('open', { url }, { run, unattended: true }); } finally { browserHost().endRun(run); }
  };
  const site1 = host => `${host}:${server.port}`;

  try {
    // Nobody is on the list. A single-word name is in Windows' intranet
    // zone, where Chromium would sign in by itself.
    for (const path of schemes) for (const host of [SINGLE, 'localhost', LISTED]) {
      assert.deepEqual(await visit(at(host, path)), { prompt: site1(host) }, `${host}${path} is not offered the Windows account`);
    }
    if (process.platform === 'win32') {
      assert.match(await refusal('addSignInHost', '*.sign-in.test'), /one exact host name/);
      assert.deepEqual(await call('addSignInHost', LISTED), { available: true, managed: false, hosts: [LISTED] });
      const checkList = async () => {
        for (const path of schemes) assert.equal((await visit(at(LISTED, path))).offered, LISTED, 'the listed host signs in by itself');
        for (const host of UNLISTED) assert.deepEqual(await visit(at(host)), { prompt: site1(host) }, `${host} is not on the list`);
        // Redirects: only the listed host is offered the account, either way.
        assert.deepEqual(await visit(at(LISTED, `/?to=${encodeURIComponent(at('other.sign-in.test'))}`)), { prompt: site1('other.sign-in.test') });
        assert.equal((await visit(at('other.sign-in.test', `/?to=${encodeURIComponent(at(LISTED))}`))).offered, LISTED);
      };
      await checkList();
      // Chromium's network service restarts: still nobody else, and the list is back.
      const service = app.getAppMetrics().find(process => process.serviceName === 'network.mojom.NetworkService');
      const gone = new Promise(resolve => app.on('child-process-gone', (_event, details) => { if (details.serviceName === 'network.mojom.NetworkService') resolve(); }));
      process.kill(service.pid);
      await gone;
      await pause(300);
      await checkList();
      await call('removeSignInHost', LISTED);
      assert.deepEqual(await visit(at(LISTED)), { prompt: site1(LISTED) }, 'a removed host is asked for a name and password');
    }

    // Basic: refused once, then accepted. The panel names the site and warns.
    assert.deepEqual(await visit(at('basic.sign-in.test')), { prompt: site1('basic.sign-in.test') });
    assert.equal(await text('.browser-sign-in-asks'), `${site1('basic.sign-in.test')} asks you to sign in`);
    assert.match(await text('.browser-sign-in-warning'), /not encrypted/);
    assert.equal(await js(`${prompt}.querySelectorAll('input')[1].type`), 'password');
    await shot('browser-sign-in');
    const host = browserHost(), chat = { chat: await selectedChat() };
    const told = JSON.stringify(await host.run('wait_for', { tab, text: 'Basic in', timeout: 1 }, chat));
    assert.match(told, /asks the user to sign in/);
    await answer(NAME, 'wrong');
    await until(`!!${prompt}?.querySelector('.browser-sign-in-refused')`);
    await answer(NAME, PASSWORD);
    await titled('Basic in');
    const after = [told, JSON.stringify(await host.run('snapshot', { tab }, chat)), JSON.stringify(await host.run('tabs', {}, chat)), JSON.stringify(await browserState()),
      JSON.stringify(diagnosticEvents()), await js('document.documentElement.outerHTML')];
    for (const place of after) assert.doesNotMatch(place, PRIVATE, 'the name and password went only to the site');
    // A scheduled run that stopped at the prompt goes on after the user signed
    // in: in a tab of its own, the site takes it without asking (#1609).
    await site.clearAuthCache();
    const stopped = await openInRun('run-1606-a', at('basic.sign-in.test'));
    assert.deepEqual([stopped.sign_in_request?.site, stopped.sign_in_request?.origin], [site1('basic.sign-in.test'), new URL(at('basic.sign-in.test')).origin]);
    await call('navigate', tab, stopped.sign_in_request.origin);
    await until(`!!${prompt}`);
    await answer(NAME, PASSWORD);
    await titled('Basic in');
    const continued = await openInRun('run-1606-b', at('basic.sign-in.test'));
    assert.deepEqual([continued.sign_in_request, continued.title], [undefined, 'Basic in'], 'the run is signed in');
    // Clearing browsing data signs out here too.
    await call('clearData');
    await call('reload', tab);
    await until(`!!${prompt}`);
    await cancel();
    await titled('Basic out');

    assert.deepEqual(await visit(at('digest.sign-in.test')), { prompt: site1('digest.sign-in.test') });
    await answer(NAME, PASSWORD);
    await titled('Digest in');

    assert.deepEqual(await visit(at('ntlm.sign-in.test')), { prompt: site1('ntlm.sign-in.test') });
    state.typed = true;
    await answer(NAME, PASSWORD);
    await titled('NTLM in');
    assert.equal(seen.at(-1).user, NAME, 'the typed account, not the Windows one');

    // A frame of another site names both.
    await call('navigate', tab, at('news.sign-in.test'));
    await until(`${prompt}?.textContent.includes('Part of the page on news.sign-in.test asks')`);
    assert.equal(await text('.browser-sign-in-asks'), `${site1('frame.sign-in.test')} asks you to sign in`);
    await cancel();

    // Another site's frame asks while the user types a password in the page:
    // the keyboard stays there, and nothing in Gizmo's window has it.
    await call('navigate', tab, at('bank.sign-in.test'));
    await titled('Bank');
    const page = webContents.getAllWebContents().find(each => each.getURL() === at('bank.sign-in.test'));
    const addFrame = host => page.executeJavaScript(`{ window.added = document.createElement('iframe'); added.src = ${JSON.stringify(at(host))}; document.body.append(added); 1 }`);
    await page.executeJavaScript("document.getElementById('secret').focus()");
    await js("document.getElementById('input').focus()");
    if (osFocus) { window.focus(); page.focus(); }
    let moved = 0;
    const focusWindow = window.webContents.focus;
    window.webContents.focus = function () { moved++; return focusWindow.call(this); };
    try {
      await addFrame('evil!.sign-in.test');
      await until(`!!${prompt}`);
      assert.equal(await text('.browser-sign-in-asks'), `${site1('evil%21.sign-in.test')} asks you to sign in`, 'who asks is always named');
      assert.match(await js("[...document.querySelectorAll('[role=alert]')].map(node => node.textContent).join()"), /evil%21\.sign-in\.test:\d+ asks you to sign in\. Answer below/, 'screen readers are told');
      await armed();
      assert.equal(moved, 0, 'a frame that asks does not move the keyboard');
      if (osFocus) assert.deepEqual([page.isFocused(), window.webContents.isFocused()], [true, false], 'the page still has the keyboard');
      assert.equal(await js(`${prompt}.contains(document.activeElement)`), false, 'nor does the prompt take it');
      await shot('browser-sign-in-frame');
      // The keyboard reaches the prompt without a mouse.
      page.sendInputEvent({ type: 'keyDown', keyCode: 'L', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
      await until("document.activeElement?.id === 'browser-address'");
      // The prompt goes with the frame.
      await page.executeJavaScript('added.remove()');
      await until(`!${prompt}`);
      // Three tries, whatever area the server names each time.
      await call('reload', tab);
      let asked = 0;
      await addFrame('random.sign-in.test');
      for (; asked < 10; asked++) {
        for (let i = 0; i < 40 && !await js(`!!${prompt}`); i++) await pause(25);
        if (!await js(`!!${prompt}`)) break;
        const before = await js(`${prompt}.querySelector('input').id`);
        await answer(NAME, 'wrong');
        await until(`${prompt}?.querySelector('input').id !== ${JSON.stringify(before)}`);
      }
      assert.equal(asked, 3, 'the tab stops asking');
      // A page dialog leaves the keyboard alone too, and Ctrl+L still works.
      moved = 0;
      const answered = page.executeJavaScript("confirm('Leave?')");
      await until("!!document.querySelector('.browser-dialog')");
      assert.equal(moved, 0, 'a dialog does not move the keyboard');
      await js("document.getElementById('input').focus()");
      page.sendInputEvent({ type: 'keyDown', keyCode: 'L', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
      await until("document.activeElement?.id === 'browser-address'");
      await until("document.querySelector('.browser-dialog button[type=submit]')?.getAttribute('aria-disabled') === 'false'");
      await js("document.querySelector('.browser-dialog button[type=submit]').click()");
      assert.equal(await answered, true);
    } finally { delete window.webContents.focus; }

    // One host and port over https and http: each asks for itself, and only
    // the http one warns. A password for one is never sent to the other.
    const both = await twoProtocolServer();
    site.setCertificateVerifyProc((request, done) => done(request.hostname === 'both.sign-in.test' ? 0 : -3));
    try {
      const onPage = async (url, code, where = tab) => { await call('navigate', where, url); const page = await loaded(url); await page.executeJavaScript(`{ ${code}; 1 }`); return page; };
      for (const order of [['https', 'http'], ['http', 'https']]) {
        await site.clearAuthCache();
        both.seen.length = 0;
        await onPage(at('bank.sign-in.test'), `window.frames1 = ${JSON.stringify(order.map(protocol => both.at(protocol, '/ok/a')))}.map((src, index) => setTimeout(() => { const f = document.createElement('iframe'); f.src = src; document.body.append(f); }, index * 200))`);
        await until(`!!${prompt}`);
        await pause(500);
        for (const [index, protocol] of order.entries()) {
          await armed();
          assert.equal(/not encrypted/.test(await text('.browser-sign-in-warning')), protocol === 'http', `${protocol} of ${order}`);
          const before = await js(`${prompt}.querySelector('input').id`);
          await answer(NAME, PASSWORD);
          await until(`${prompt}?.querySelector('input').id !== ${JSON.stringify(before)}`);
          for (let i = 0; i < 80 && both.seen.length <= index; i++) await pause(25);
          await pause(150);
          assert.deepEqual(both.seen, order.slice(0, index + 1).map(each => `${each} /ok/a`));
        }
      }
      // A redirect from https to http warns as http.
      await site.clearAuthCache();
      await call('navigate', tab, both.at('https', `/?to=${encodeURIComponent(both.at('http', '/plain'))}`));
      await until(`!!${prompt}`);
      assert.match(await text('.browser-sign-in-warning'), /not encrypted/);
      await cancel();
      // Two tabs wait at one address: closing one leaves the other's prompt.
      // Uncached, as Chromium's cache would let the second load wait for the first.
      const addTwinFrame = async (host, where) => {
        const page = await onPage(at(host), '', where);
        await page.debugger.sendCommand('Network.setCacheDisabled', { cacheDisabled: true });
        await page.executeJavaScript(`{ const f = document.createElement('iframe'); f.src = ${JSON.stringify(both.at('https', '/twin'))}; document.body.append(f); 1 }`);
      };
      await addTwinFrame('plain-a.sign-in.test', tab);
      await until(`!!${prompt}`);
      const twin = await call('open', '');
      await addTwinFrame('plain-b.sign-in.test', twin);
      await until(`!!${prompt}`);
      await call('close', twin);
      await pause(500);
      assert.equal((await browserState()).tabs.find(each => each.id === tab).signIn?.site, new URL(both.at('https', '/')).host, 'the other tab still asks');
      await js(`window.orion.browser.activate(${JSON.stringify(tab)})`);
      await until(`!!${prompt}`);
      await cancel();
    } finally {
      site.setCertificateVerifyProc(null);
      both.close();
    }

    // The page swaps one kind of prompt for another in the middle of typing:
    // the new one's card has the keyboard, and keys answer nothing.
    await js("document.hasFocus = () => true; 1");
    try {
      // Sites of their own: a page that holds a dialog blocks its process.
      let visits = 0;
      const askForCertificate = page => {
        app.emit('select-client-certificate', { preventDefault() {} }, page, 'card.sign-in.test:443', [{ subject: { commonName: 'JANE' }, issuer: { commonName: 'CA' }, serialNumber: '0A', validExpiry: 4102444800, data: 'x' }], () => { answeredCertificates++; });
      };
      let answeredCertificates = 0;
      const kinds = {
        'sign-in': { card: '.browser-sign-in', show: () => call('navigate', tab, at('random.sign-in.test', `/${visits++}`)) },
        prompt: { card: '.browser-dialog:not(.browser-sign-in):not(.browser-certificate)', show: () => call('navigate', tab, at(`asks-prompt${visits++ % 2}.test`)) },
        confirm: { card: '.browser-dialog:not(.browser-sign-in):not(.browser-certificate)', show: () => call('navigate', tab, at(`asks-confirm${visits++ % 2}.test`)) },
        certificate: { card: '.browser-certificate', show: async () => {
          const url = at(visits++ % 2 ? 'plain-a.sign-in.test' : 'plain-b.sign-in.test');
          await call('navigate', tab, url);
          askForCertificate(await loaded(url));
        } },
      };
      const waiting = async () => { const { signIn, dialog, certificate: held } = (await browserState()).tabs.find(each => each.id === tab); return JSON.stringify([signIn?.id, dialog?.id, held?.id]); };
      const press = async (keyCode, modifiers = []) => {
        for (const type of ['keyDown', ...(keyCode === 'Tab' ? [] : ['char']), 'keyUp']) window.webContents.sendInputEvent({ type, modifiers, keyCode: type === 'char' ? { Enter: '\r', Space: ' ' }[keyCode] ?? keyCode : keyCode });
      };
      // How long Tab still counts as typing (prompt-keyboard.js), and a little more.
      const PAUSE_MS = 1_900;
      const typedInto = card => js(`document.querySelector('${card} input:not([type=radio])')?.value ?? ''`);
      const onWhoAsks = card => js(`document.activeElement === document.querySelector('${card} form > p') || [document.activeElement.tagName, document.activeElement.className, document.activeElement.id].join()`);
      for (const from of Object.keys(kinds)) for (const to of Object.keys(kinds)) {
        await call('navigate', tab, at('bank.sign-in.test'));
        await until("!document.querySelector('.browser-dialog')");
        await loaded(at('bank.sign-in.test'));
        await kinds[from].show();
        await until(`!!document.querySelector('${kinds[from].card}')`);
        await js(`{ const old = document.querySelector('${kinds[from].card}'); old.dataset.old = 1; (old.querySelector('input') ?? old.querySelector('button')).focus(); }`);
        await kinds[to].show();
        if (to === 'sign-in' && ['prompt', 'confirm'].includes(from)) {
          // The old page and its dialog stay until the new one answers: both
          // cards are shown. The keyboard stays in the field, or goes from the
          // button to the new card.
          await until(`!!${prompt}`);
          await pause(100);
          assert.equal(await js(from === 'prompt' ? "!!document.activeElement.closest('[data-old]')" : `document.activeElement === ${prompt}`), true, `${from} beside ${to}`);
          continue;
        }
        await until(`!!document.querySelector('${kinds[to].card}:not([data-old])') && !document.querySelector('[data-old]')`);
        const before = await waiting();
        const focus = () => js("(node => node === document.body ? '' : node.className || node.id || node.tagName)(document.activeElement)");
        for (let i = 0; i < 40 && !await focus(); i++) await pause(25);
        assert.match(await focus(), /^browser-dialog/, `${from} to ${to}: the card has the keyboard`);
        for (const key of ['x', 'Enter', 'Space']) await press(key);
        // Also once its buttons accept input.
        await until(`document.querySelector('${kinds[to].card} button[type=submit]')?.getAttribute('aria-disabled') === 'false'`);
        for (const key of ['x', 'Enter', 'Space']) await press(key);
        await pause(100);
        assert.equal(await waiting(), before, `${from} to ${to}: no key answers it`);
        assert.equal(await typedInto(kinds[to].card), '', `${from} to ${to}: nor types into it`);
        // Tab is the usual key after a user name: once, twice, backwards.
        for (const tabs of [[[]], [[], []], [['shift']]]) {
          for (const modifiers of tabs) await press('Tab', modifiers);
          for (const key of ['S', 'Enter', 'Space']) await press(key);
          await pause(60);
          assert.deepEqual([await waiting(), await typedInto(kinds[to].card)], [before, ''], `${from} to ${to}: Tab does not lead into it`);
        }
        // After a pause it goes to who asks, where keys do nothing either.
        await pause(PAUSE_MS);
        for (const key of ['Tab', 'Tab', 'S', 'Enter', 'Space']) await press(key);
        await pause(60);
        assert.equal(await onWhoAsks(kinds[to].card), true, `${from} to ${to}: the first Tab lands on who asks`);
        assert.deepEqual([await waiting(), await typedInto(kinds[to].card)], [before, ''], `${from} to ${to}: and answers nothing`);
      }
      // The same prompt is reached by the keyboard alone, with a pause between.
      await pause(PAUSE_MS);
      await press('Tab');
      await press('Tab');
      await pause(60);
      assert.equal(await js("!!document.activeElement.closest('.browser-dialog-actions, .browser-certificate-list')"), true, 'two more go on to its controls');
      assert.equal(answeredCertificates, 0);

      // The prompt goes with its tab or frame, and something of Gizmo's would
      // take the keyboard: a blank tab's address bar, or the message box when
      // a reply ends. The rest of the password is typed nowhere.
      const bank = at('bank.sign-in.test');
      const field = id => js(`document.getElementById('${id}')?.value ?? ''`);
      const startTyping = async () => {
        await until(`!!${prompt}`);
        // A click, as a user starts: it also ends what an earlier prompt held.
        const { x, y } = await js(`(({ x, y, width, height }) => ({ x: Math.round(x + width / 2), y: Math.round(y + height / 2) }))(${prompt}.querySelector('input').getBoundingClientRect())`);
        for (const type of ['mouseDown', 'mouseUp']) window.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
        await until(`document.activeElement === ${prompt}.querySelector('input')`);
        for (const key of ['H', 'A']) await press(key);
        await until(`${prompt}.querySelector('input').value.toLowerCase() === 'ha'`);
        if (osFocus) { window.focus(); window.webContents.focus(); }
      };
      const keepTyping = async name => {
        await pause(150);
        if (osFocus) assert.equal(webContents.getAllWebContents().some(each => each !== window.webContents && each.isFocused()), false, `${name}: no page got the keyboard`);
        const chat = await js("document.querySelectorAll('.turn').length"), tabs = (await browserState()).tabs.map(each => each.url);
        for (const key of ['R', 'E', 'Tab', 'S', 'T']) await press(key);
        await pause(100);
        assert.match(await js("document.getElementById('held-keys')?.textContent ?? ''"), /is gone\. Click, or pause and press Tab\.$/, `${name}: and it says so`);
        // Before Enter, so a failure here sends nothing anywhere.
        assert.deepEqual([await field('browser-address').then(value => /res?t?$/i.test(value)), await field('input'), await typedInto('.browser-dialog')], [false, '', ''], `${name}: typed nowhere`);
        await press('Enter');
        await pause(150);
        assert.deepEqual([await js("document.querySelectorAll('.turn').length"), (await browserState()).tabs.map(each => each.url)], [chat, tabs], `${name}: Enter sends nothing`);
        // A shortcut is meant for Gizmo: the keyboard works again.
        await press('J', [process.platform === 'darwin' ? 'meta' : 'control']);
        await until("document.activeElement?.id === 'input'");
        await press('Z');
        await until("/^z$/i.test(document.getElementById('input').value)");
        await press('Backspace');
        await until("document.getElementById('input').value === ''");
      };
      const freshPage = async () => {
        for (const each of (await browserState()).tabs) if (each.id !== tab) await call('close', each.id);
        await js(`window.orion.browser.activate(${JSON.stringify(tab)})`);
        await call('navigate', tab, bank);
        await until("!document.querySelector('.browser-dialog')");
        return loaded(bank);
      };
      const inPage = (page, code) => page.executeJavaScript(`{ ${code}; 1 }`, true);
      const asking = JSON.stringify(at('random.sign-in.test', '/popup'));
      const cases = {
        'a popup closes itself beside a blank tab': async page => {
          await inPage(page, `window.popup = window.open(${asking})`);
          await until(`!!${prompt}`);
          const asker = (await browserState()).activeTabId;
          await call('open', '');
          await js(`window.orion.browser.activate(${JSON.stringify(asker)})`);
          await startTyping();
          await inPage(page, 'popup.close()');
        },
        'a popup without content, then one that asks and closes': async page => {
          await inPage(page, `window.open(${JSON.stringify(at('bank.sign-in.test', '/no-content'))})`);
          await pause(300);
          await inPage(page, `window.popup = window.open(${asking})`);
          await startTyping();
          await inPage(page, 'popup.close()');
        },
        'the page opens a blank tab': async page => {
          await inPage(page, `{ const f = document.createElement('iframe'); f.src = ${asking}; document.body.append(f); }`);
          await startTyping();
          await inPage(page, "window.open('about:blank')");
        },
        'the page goes on to another one': async page => {
          await inPage(page, `{ const f = document.createElement('iframe'); f.src = ${asking}; document.body.append(f); }`);
          await startTyping();
          await inPage(page, `location.href = ${JSON.stringify(at('plain-a.sign-in.test', '/next'))}`);
          await loaded(at('plain-a.sign-in.test', '/next'));
        },
        'the frame goes as a reply ends': async page => {
          const endReply = await heldReply();
          await inPage(page, `{ const f = document.createElement('iframe'); f.id = 'asks'; f.src = ${asking}; document.body.append(f); }`);
          await startTyping();
          await inPage(page, "document.getElementById('asks').remove()");
          await until(`!${prompt}`);
          await endReply();
        },
      };
      for (const [name, act] of Object.entries(cases)) {
        await act(await freshPage());
        await until(`!${prompt}`);
        await keepTyping(name);
      }
      await freshPage();

      // Two frames ask at one address, for a new area each time: only the
      // prompt of the one that goes is closed.
      const page = await loaded(bank);
      await inPage(page, `window.frames2 = [1, 2].map(() => { const f = document.createElement('iframe'); f.src = ${asking}; document.body.append(f); return f; })`);
      await until(`!!${prompt}`);
      await pause(500);
      const first = await js(`${prompt}.querySelector('input').id`);
      await inPage(page, 'frames2[1].remove()');
      await pause(300);
      assert.equal(await js(`${prompt}?.querySelector('input').id`), first, "the first frame's prompt stays");
      await inPage(page, 'frames2[0].remove()');
      await until(`!${prompt}`);
    } finally { await js('delete document.hasFocus; 1'); }

    await site.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${server.port}` });
    assert.equal((await openInRun('run-1606-c', 'http://behind.sign-in.test/')).sign_in_request?.proxy, `127.0.0.1:${server.port}`);
    assert.deepEqual(await visit('http://behind.sign-in.test/'), { prompt: `127.0.0.1:${server.port}` });
    assert.match(await text('.browser-sign-in-asks'), /^The proxy 127\.0\.0\.1:\d+ asks/);
    await answer(NAME, PASSWORD);
    await titled('Through the proxy');
    assert.deepEqual(seen, [{ host: 'proxy', kind: 'Basic' }]);
    const through = await openInRun('run-1606-d', 'http://behind.sign-in.test/');
    assert.deepEqual([through.sign_in_request, through.title], [undefined, 'Through the proxy'], 'a run goes through it too');
  } finally {
    await site.setProxy({ mode: 'direct' }).catch(() => {});
    server.close();
  }

  // The options: the list on Windows, and what it refuses.
  await js("document.querySelector('[aria-controls=browser-more]').click()");
  await until("!!document.getElementById('browser-more')");
  if (process.platform === 'win32') {
    await until("!!document.querySelector('.windows-sign-in input')");
    await shot('browser-windows-sign-in');
  }
  await call('close', tab);
}
