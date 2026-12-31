// The desktop's sign-ins stage (#1607): npm run test:desktop:sign-ins.
//
// Signs in to a local website in the real app's own browser
// (test/desktop-sign-ins-driver.js), ends the app in a different way each
// time and starts it again. The website's own log is the proof: whether the
// first page a new process loads arrives with the old cookie.
//   setting off            quit                              still signed in
//   setting on             quit                              signed out
//                          the process tree killed           signed out
//                          Restart to update                 signed out
//                          a chat finishes without a window  signed out
//                          quit again before that chat ends  signed out
//                          a page and a worker that go on    signed out
//                          storing cookies as Gizmo quits, and
//                          a site's sign-in prompt still open (#1606)
//   setting off again      quit                              still signed in
// It also reads the profile's files: after a kill the session is still
// there, after every other end it is gone before the next start.
// Never touches the user's own data folder or browser.
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { removeTreeSync } from '../src/core/remove-tree.js';
import { createProgressReporter, resolveElectronExecutable } from '../src/desktop/launch.js';
import { windowsSystemTool } from '../src/windows-system.js';

const DRIVER = fileURLToPath(new URL('./desktop-sign-ins-driver.js', import.meta.url));
const PHASE_TIMEOUT_MS = 90_000;
// Unlike anything Chromium writes, so a search of the profile finds only it.
const SESSION = 'gizmo-canary-session', STORED = 'gizmo-canary-storage';

// Told to, the worker stores a cookie again and again.
const WORKER = `self.addEventListener('fetch', () => {});
self.addEventListener('message', event => event.waitUntil((async () => {
  for (;;) await cookieStore.set({ name: 'worker', value: '${SESSION}', expires: Date.now() + 86_400_000 });
})()));`;

// The website and, under /v1, the model. visits: what "/" was asked with.
// asks: the credentials "/ask" got, null for none.
function startSite() {
  const visits = [], asks = [];
  let release = () => {};
  const page = (response, body, headers = {}) => { response.writeHead(200, { 'Content-Type': 'text/html', ...headers }); response.end(`<!doctype html>${body}`); };
  const server = createServer((request, response) => {
    request.resume();
    const { pathname } = new URL(request.url, 'http://site');
    if (pathname === '/v1/models') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ data: [{ id: 'fixture' }] })); return; }
    if (pathname.startsWith('/v1/')) {
      release = () => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      };
      return;
    }
    if (pathname === '/worker.js') { response.writeHead(200, { 'Content-Type': 'text/javascript' }); response.end(WORKER); return; }
    if (pathname === '/stuck') {
      page(response, `<title>Starting</title><script>
        const worker = navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready);
        worker.then(({ active }) => { active.postMessage('go on'); document.title = 'Ready'; setTimeout(() => { for (;;) document.cookie = 'page=${SESSION}; Max-Age=86400'; }, 300); });
      </script>`);
      return;
    }
    if (pathname === '/ask') {
      asks.push(request.headers.authorization ?? null);
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="left open"', 'Content-Type': 'text/html' });
      response.end('<!doctype html><title>Refused</title>');
      return;
    }
    if (pathname === '/login') {
      page(response, `<title>Signing in</title><script>
        localStorage.setItem('token', '${STORED}');
        navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => { document.title = 'Ready'; });
      </script>`, { 'Set-Cookie': `session=${SESSION}; Max-Age=86400; Path=/; HttpOnly` });
      return;
    }
    if (pathname === '/') {
      visits.push((request.headers.cookie ?? '').includes(SESSION));
      page(response, `<title>Loading</title><script>
        navigator.serviceWorker.getRegistrations().then(list => {
          document.title = 'Seen ' + JSON.stringify({ stored: localStorage.getItem('token') !== null, workers: list.length });
        });
      </script>`);
      return;
    }
    response.writeHead(404); response.end();
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, visits, asks, address: `http://127.0.0.1:${server.address().port}`, answer: () => release() })));
}

// Ends a process and every process it started, at once, as a crash would.
function killTree(pid) {
  if (process.platform !== 'win32') { process.kill(-pid, 'SIGKILL'); return; }
  const result = spawnSync(windowsSystemTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`taskkill failed: ${result.stderr || result.stdout}`);
}

// One start of the app. Lines the driver prints as "SIGN-INS {json}" are its messages.
function startPhase(executable, phase, env, cwd) {
  const child = spawn(executable, [DRIVER, `--phase=${JSON.stringify(phase)}`], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const messages = new Map(), waiting = new Map(), output = [];
  const keep = line => { output.push(line); if (output.length > 200) output.shift(); };
  createInterface({ input: child.stderr }).on('line', keep);
  createInterface({ input: child.stdout }).on('line', line => {
    keep(line);
    const match = /^SIGN-INS (\{.*\})$/.exec(line.trim());
    if (!match) return;
    const message = JSON.parse(match[1]);
    messages.set(message.type, message);
    waiting.get(message.type)?.(message);
  });
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { killTree(child.pid); } catch { /* keep the timeout as the failure */ }
      reject(new Error(`The phase timed out: ${JSON.stringify(phase)}\n${output.join('\n')}`));
    }, PHASE_TIMEOUT_MS);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); resolve(code); });
  });
  exited.catch(() => { /* reported by whoever waits */ });
  const fail = why => new Error(`${why} in ${JSON.stringify(phase)}: ${messages.get('failed')?.message ?? ''}\n${output.join('\n')}`);
  return {
    child, exited, messages,
    wait: type => messages.has(type) ? messages.get(type) : Promise.race([new Promise(resolve => waiting.set(type, resolve)),
      exited.then(code => { throw fail(`Exit ${code} before "${type}"`); })]),
    async finished() {
      const code = await exited;
      if (code !== 0 || messages.has('failed')) throw fail(`Exit ${code}`);
    },
  };
}

// Whether any file of the profile still holds what the website stored.
// running: the app has it open, and Chromium keeps its cookie file to itself.
function holdsSession(folder, { running = false } = {}) {
  let entries = [];
  try { entries = readdirSync(folder, { recursive: true, withFileTypes: true }); } catch { return false; }
  return entries.filter(entry => entry.isFile()).some(entry => {
    let data;
    try { data = readFileSync(join(entry.parentPath, entry.name)); }
    catch (error) { if (running && ['EBUSY', 'ENOENT'].includes(error.code)) return false; throw error; }
    return [SESSION, STORED].some(text => data.includes(text) || data.includes(Buffer.from(text, 'utf16le')));
  });
}

// What the app recorded about clearing, oldest first.
const clearings = dataDir => readdirSync(join(dataDir, 'logs')).sort()
  .flatMap(name => readFileSync(join(dataDir, 'logs', name), 'utf8').split('\n'))
  .filter(line => line.includes('browser_sign_ins_cleared')).map(line => { const { phase, outcome } = JSON.parse(line); return `${phase} ${outcome}`; });

async function runSignInsSmoke() {
  const executable = await resolveElectronExecutable({ report: createProgressReporter() });
  const fixture = mkdtempSync(join(tmpdir(), 'orion-sign-ins-smoke-'));
  const dataDir = join(fixture, '.edith'), profile = join(dataDir, 'browser');
  const site = await startSite();
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config'), `API_URL=${site.address}/v1\nAPI_KEY=smoke-fixture\nMODEL=fixture\nTOOL_MODE=native\nON_CLOSE=background\n`);
  const env = { ...process.env, ORION_SIGN_INS_FIXTURE: fixture, ORION_SIGN_INS_SITE: site.address, HOME: fixture, USERPROFILE: fixture };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ORION_HOME', 'WINGMAN_HOME', 'API_URL', 'API_KEY', 'MODEL', 'NODE_TEST_CONTEXT', 'EDITH_LOG']) delete env[key];

  // Starts the app, loads the website first of all, and says what it found.
  async function start(name, { signedIn, ...phase }) {
    const before = site.visits.length;
    const run = startPhase(executable, phase, env, fixture);
    const { seen } = await run.wait('looked');
    assert.equal(site.visits[before], signedIn, `${name}: the first page was loaded ${signedIn ? 'without' : 'with'} the old session`);
    assert.deepEqual(seen, { stored: signedIn, workers: signedIn ? 1 : 0 }, `${name}: site storage and service workers`);
    return run;
  }
  try {
    await (await start('first start', { signedIn: false, signIn: true, end: 'quit' })).finished();
    assert.equal(holdsSession(profile), true, 'the check can find a session on the disk');
    // Off: nothing changes. Turned on, it changes nothing before the quit.
    await (await start('after a quit with the setting off', { signedIn: true, set: true, look: true, end: 'quit' })).finished();
    assert.equal(site.visits.at(-1), true, 'turning it on does not sign out at once');
    assert.equal(holdsSession(profile), false, 'after a quit');

    const killed = await start('after a quit', { signedIn: false, signIn: true, end: 'wait' });
    await killed.wait('ready-to-kill');
    killTree(killed.child.pid);
    await killed.exited;
    assert.equal(holdsSession(profile), true, 'the killed process could not clear anything');

    const restarted = await start('after a kill', { signedIn: false, signIn: true, end: 'update' });
    assert.equal((await restarted.wait('new-release')).cleared, true, 'cleared before the new release starts');
    await restarted.finished();
    assert.equal(holdsSession(profile), false, 'after a restart for an update');

    const background = await start('after a restart for an update', { signedIn: false, signIn: true, end: 'background' });
    await background.wait('window-closed');
    assert.equal(holdsSession(profile, { running: true }), true, 'the chat that works on still has its sign-ins');
    site.answer();
    await background.finished();
    assert.equal(holdsSession(profile), false, 'after the last chat finished');

    const impatient = await start('after a finish in the background', { signedIn: false, signIn: true, end: 'quit-again' });
    await impatient.finished();
    assert.equal(holdsSession(profile), false, 'after a quit while a chat was still at work without a window');

    const stuck = await start('after a second quit', { signedIn: false, signIn: true, stuck: true, ask: true, end: 'quit' });
    const { at } = await stuck.wait('asking');
    await stuck.finished();
    assert.ok(Date.now() - at < 15_000, 'an open sign-in prompt does not hold up the quit');
    assert.deepEqual(site.asks, [null], 'the prompt was not answered');
    assert.equal(stuck.messages.has('page-focused'), false, 'no page got the keyboard as Gizmo quit');
    assert.equal(holdsSession(profile), false, 'after a quit with a page and a worker that go on');
    assert.equal(clearings(dataDir).at(-1), 'quit cleared', 'recorded');

    await (await start('after a quit with a stuck page', { signedIn: false, set: false, signIn: true, end: 'quit' })).finished();
    await (await start('after a quit with the setting off again', { signedIn: true, end: 'quit' })).finished();
    console.log('Desktop sign-ins smoke passed: kept with the setting off; gone after a quit, a kill, a restart for an update, a finish in the background, a quit before that and a quit with a stuck page and an open sign-in prompt, before any page loaded.');
  } finally {
    site.server.closeAllConnections();
    site.server.close();
    try { removeTreeSync(fixture, { maxRetries: 10, retryDelay: 200 }); } catch { /* Windows may still hold a file */ }
  }
}

runSignInsSmoke().catch(error => { console.error(error); process.exitCode = 1; });
