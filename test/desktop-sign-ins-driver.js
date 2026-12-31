// One start of the desktop app for the sign-ins stage (test/desktop-sign-ins-smoke.js
// starts it with the desktop runtime and reads what it prints). It loads the
// website first, then does what --phase says, a JSON object:
//   set      turn "Clear website sign-ins when Gizmo quits" on or off
//   signIn   sign in to the website, and have Chromium write it to the disk
//   look     load the website once more
//   end      quit; wait (to be killed); update (Restart to update, which
//            starts nothing here); background (a chat finishes without the
//            window); quit-again (asked to quit once more before it has)
//   stuck    open a page and a worker that never stop storing cookies
//   ask      open a page that asks for a name and password, and leave it asking
import { app, BrowserWindow, session, webContents } from 'electron';
import childProcess from 'node:child_process';
import module, { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useDesktopFixture } from '../scripts/desktop-fixture.js';
import { setEnv } from '../src/env-names.js';

const phase = JSON.parse(process.argv.find(arg => arg.startsWith('--phase='))?.slice('--phase='.length) ?? 'null');
const { ORION_SIGN_INS_FIXTURE: fixture, ORION_SIGN_INS_SITE: site } = process.env;
const say = (type, fields = {}) => console.log(`SIGN-INS ${JSON.stringify({ type, ...fields })}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what) {
  for (let i = 0; i < 800; i++) { const value = await check(); if (value) return value; await sleep(25); }
  throw new Error(`Timed out: ${what}`);
}

// Restart to update needs a release that is waiting. Say there is one, as
// after a release that did not start, and catch the start of its process.
function pretendRelease() {
  const from = 'const fallback = () => fallbackInEffect(packageRoot, records);';
  module.registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/src/desktop/updates.js')) return loaded;
    const source = Buffer.from(loaded.source).toString('utf8');
    if (!source.includes(from)) throw new Error('src/desktop/updates.js no longer decides the fallback this way.');
    return { ...loaded, source: source.replace(from, "const fallback = () => ({ from: { version: '27.1.1', commit: 'a'.repeat(40) } });") };
  } });
  setEnv(process.env, 'NODE', process.execPath);
  const { spawn } = childProcess;
  childProcess.spawn = (command, args, ...rest) => {
    if (!args?.includes('desktop')) return spawn(command, args, ...rest);
    import('../src/diagnostics.js').then(({ diagnosticEvents }) => say('new-release', {
      cleared: diagnosticEvents().some(({ event, phase: when, outcome }) => event === 'browser_sign_ins_cleared' && when === 'quit' && outcome === 'cleared') }));
    return { unref() {} };
  };
}

async function drive() {
  if (!fixture || !site || !phase) throw new Error('Run this through test/desktop-sign-ins-smoke.js.');
  os.homedir = () => fixture;
  if (phase.end === 'update') pretendRelease();
  syncBuiltinESMExports();
  useDesktopFixture(app, fixture);
  // On macOS Chromium's network process may write only below Electron's own
  // data folder, so the browser's cookies would never reach the disk and
  // there would be nothing to clear (so already before #1607).
  if (process.platform === 'darwin') app.setPath('sessionData', fixture);
  const root = fileURLToPath(new URL('../', import.meta.url));
  const { launchRelease } = await import('../src/update/boot-guard.js');
  await launchRelease(['electron', join(root, 'src', 'main.js'), 'desktop'], { packageRoot: root, start: () => import('../src/desktop/main.js') });
  await app.whenReady();
  const window = await until(() => BrowserWindow.getAllWindows()[0], 'the window');
  if (window.webContents.isLoading()) await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
  window.webContents.setBackgroundThrottling(false);
  const js = code => window.webContents.executeJavaScript(code);
  await until(() => js("!!document.getElementById('input') && !!document.querySelector('#bots-list [data-bot-id=main].selected')"), 'the composer');
  const chat = await until(() => js("window.orion.chats.list().then(view => view.activeId ?? view.chats[0]?.id ?? null)"), 'a chat');

  // Opens an address in Gizmo's browser and waits for the page's title.
  async function visit(path, title) {
    await js(`window.orion.browser.open(${JSON.stringify(site + path)}, ${JSON.stringify(chat)})`);
    const contents = await until(() => webContents.getAllWebContents().findLast(each => !each.isDestroyed() && each.getURL() === site + path), `a tab at ${path}`);
    return until(() => title.exec(contents.getTitle()), `the page at ${path}`);
  }
  const look = async () => JSON.parse((await visit('/', /^Seen (.*)$/))[1]);

  say('looked', { seen: await look() });
  if (phase.set !== undefined) {
    const { on } = await js(`window.orion.browser.setClearOnQuit(${phase.set}, ${JSON.stringify(chat)}, false)`);
    if (on !== phase.set) throw new Error('The setting was not saved.');
  }
  if (phase.signIn) {
    await visit('/login', /^Ready$/);
    const profile = session.fromPath(join(fixture, '.edith', 'browser'));
    await profile.cookies.flushStore();
    profile.flushStorageData();
    await sleep(500);
  }
  if (phase.look) await look();
  if (phase.end === 'wait') { say('ready-to-kill'); return; }
  if (phase.end === 'update') { await js('window.orion.updates.retry().catch(error => { throw new Error(error.message); })'); return; }
  const prompted = () => until(() => js("!!document.querySelector('.browser-sign-in')"), 'the sign-in prompt');
  let asking;
  if (phase.ask) {
    // First, and by another name: the stuck page and worker hold up what is asked after them.
    await js("document.getElementById('browser-toggle').click()");
    asking = await js(`window.orion.browser.open(${JSON.stringify(site.replace('127.0.0.1', 'localhost') + '/ask')}, ${JSON.stringify(chat)})`);
    await prompted();
  }
  if (phase.stuck) { await visit('/stuck', /^Ready$/); await sleep(1_000); }
  if (phase.ask) {
    await js(`window.orion.browser.activate(${JSON.stringify(asking)})`);
    await prompted();
    for (const contents of webContents.getAllWebContents()) if (contents !== window.webContents) contents.on('focus', () => say('page-focused'));
    say('asking', { at: Date.now() });
  }
  if (phase.end === 'background' || phase.end === 'quit-again') {
    await js(`window.orion.chats.submit(${JSON.stringify(chat)}, 'Take your time')`);
    await until(() => js("!!document.querySelector('.turn-active')"), 'the chat at work');
    window.once('closed', () => {
      if (phase.end === 'background') setTimeout(say, 1_000, 'window-closed');
      else setTimeout(() => app.quit(), 800);
    });
  }
  app.quit();
}

drive().catch(error => { say('failed', { message: String(error?.stack ?? error) }); app.exit(1); });
