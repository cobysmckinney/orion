// The desktop main process's lifecycle pieces that run without Electron: the
// quit teardown guard (#499), on-demand saved conversation reads (#527), the reasoning
// flag's one owner (#502), and the order main.js does things in (#500, #537).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createQuitTeardown, createSessionEnd } from "../src/desktop/quit-teardown.js";
import { crashLoop } from "../src/desktop/renderer-errors.js";
import { createDesktopUI } from "../src/desktop/ui.js";
import { combineFollowUps, validateTaskCorrection } from "../src/desktop/task-update.js";
import { beginLaunch, closeLaunch, HEALTHY_AFTER_MS, markLaunchHealthy, readLaunchRecord, UNHEALTHY_STARTS } from "../src/update/boot-guard.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const mainSource = readFileSync(new URL("../src/desktop/main.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("a quit that may still be cancelled tears nothing down; the decided quit does (#499)", () => {
  const app = new EventEmitter();
  let decided = false, torn = 0;
  const onQuit = createQuitTeardown({ app, decided: () => decided });
  onQuit(() => { torn++; });
  // The Dock's Quit: before-quit first, then the window asks and may be cancelled.
  app.emit("before-quit");
  assert.equal(torn, 0);
  // The window closed (or a stop-everything quit): the next quit tears down.
  decided = true;
  app.emit("before-quit");
  assert.equal(torn, 1);
});

test("quit cleanup uses one listener and keeps registration order across a cancelled quit", () => {
  const app = new EventEmitter();
  const calls = [];
  let decided = false;
  const onQuit = createQuitTeardown({ app, decided: () => decided });
  const ids = Array.from({ length: 18 }, (_, i) => i);
  for (const id of ids) onQuit(() => calls.push(id));
  assert.equal(app.listenerCount("before-quit"), 1);
  app.emit("before-quit");
  assert.deepEqual(calls, []);
  decided = true;
  app.emit("before-quit");
  assert.deepEqual(calls, ids);
});

test("a failed teardown is reported without skipping or repeating other cleanup", async () => {
  const app = new EventEmitter();
  const calls = [], errors = [];
  const onQuit = createQuitTeardown({ app, decided: () => true, onError: error => errors.push(error.message) });
  onQuit(() => { calls.push("one"); throw new Error("cannot clean up"); });
  onQuit(() => calls.push("two"));
  onQuit(async () => { throw new Error("late failure"); });
  app.emit("before-quit");
  app.emit("before-quit");
  await Promise.resolve();
  assert.deepEqual(calls, ["one", "two"]);
  assert.deepEqual(errors, ["cannot clean up", "late failure"]);
});

test("a quit waits once for the work that must be done first, whoever asks and however often (#1607)", async () => {
  const app = new EventEmitter(), work = Promise.withResolvers();
  let decided = false, asked = 0, ended = 0;
  app.quit = () => {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    app.emit("before-quit", event);
    if (!event.defaultPrevented) ended++;
  };
  createQuitTeardown({ app, decided: () => decided, lastly: () => { asked++; return work.promise; } });
  app.quit();
  assert.deepEqual([asked, ended], [0, 1], "an open window decides for itself");
  decided = true;
  app.quit();
  app.quit();
  assert.deepEqual([asked, ended], [1, 1]);
  work.reject(new Error("a failure does not keep Gizmo open"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([asked, ended], [1, 2]);
  app.quit();
  assert.deepEqual([asked, ended], [1, 3], "never held twice");

  // Nothing to wait for: the quit goes on, and is asked for once.
  const idle = Object.assign(new EventEmitter(), { quit: () => assert.fail("asked to quit again") });
  createQuitTeardown({ app: idle, decided: () => true, lastly: () => null });
  idle.emit("before-quit", { preventDefault: () => assert.fail("held") });
});

test("a sign-out that was cancelled is forgotten after two minutes (#1607)", () => {
  let at = 5;
  const session = createSessionEnd({ now: () => at });
  assert.equal(session.ending(), false);
  session.begin();
  at += 119_000;
  assert.equal(session.ending(), true);
  at += 2_000;
  assert.equal(session.ending(), false, "a later quit waits for the clearing again");
  session.begin();
  assert.equal(session.ending(), true);
});

test("main.js registers no before-quit teardown outside the guard (#499)", () => {
  assert.doesNotMatch(mainSource, /app\.on\('before-quit'/);
  for (const teardown of ["scheduler.stop()", "browser.dispose()", "artifacts.dispose()", "power.dispose()", "startFeatureBackground()"]) {
    assert.ok(mainSource.split("\n").some((line) => line.includes("onQuit(") && line.includes(teardown)), teardown);
  }
});

test("chat and scheduler changes update the wake lock without waiting for a poll", () => {
  assert.match(mainSource, /onStatus: view => \{ power\?\.notifyBusyChanged\(\);/);
  assert.match(mainSource, /onRunStateChange: \(\) => power\?\.notifyBusyChanged\(\)/);
  assert.match(mainSource, /isBusy: \(\) => scheduler\.runInFlight \|\| chats\.anyWorking\(\)/);
});

test("opening or saving a chat does not publish a global list of saved conversations", () => {
  assert.doesNotMatch(mainSource, /sendSessions|type: 'sessions'|handle\('sessions',/);
  assert.match(mainSource, /conversations: \{ history: \(\) => sessionList\(\) \}/);
});

test("the Bots view reads only the scheduler's status, not the whole schedule (#527)", () => {
  const source = readFileSync(new URL("../src/desktop/bots-data.js", import.meta.url), "utf8");
  assert.match(source, /schedulerView\(\)/);
  assert.doesNotMatch(source, /scheduleView\(\)/);
});

test("the reasoning box and /thinking change one flag (#502)", () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const visible = () => events.filter((event) => event.type === "reasoning-visible").at(-1)?.visible;
  assert.equal(ui.setReasoningVisible(true), true);
  assert.equal(visible(), true);
  // /thinking after ticking the box hides it, as the user expects.
  ui.toggleCollapsed();
  assert.equal(visible(), false);
});

test("a crashed renderer's replacement does not inherit the native panels (#500)", () => {
  const handler = mainSource.slice(mainSource.indexOf("'render-process-gone'"));
  assert.ok(handler.indexOf("hideNativePanels();") < handler.indexOf("window.loadURL(page)"));
  assert.match(mainSource, /function hideNativePanels\(\) \{\n.*browser\?\.user\.setBounds\(null\).*\n.*artifacts\?\.user\.setBounds\(null\); artifacts\?\.user\.clear\(\)/);
});

// Run main's ready, crash and quit handlers with an isolated launch record.
// Each start gets a new host and window, sharing only the boot records.
function rendererLaunches(t) {
  const dataDir = temporaryFolder("gizmo-renderer-health-", t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const record = () => readLaunchRecord("desktop", { dataDir });
  let pid = 100;
  function start() {
    const release = { install: dataDir, commit: "bbbbbbbbbbbb", dataDir, pid: ++pid };
    beginLaunch("desktop", { ...release, parentPid: 1, isAlive: () => false });
    const app = new EventEmitter(), webContents = new EventEmitter(), loaded = [];
    let ready;
    const host = {
      app, window: { webContents, isDestroyed: () => false, loadURL: async url => { loaded.push(url); } },
      LAUNCHED_RELEASE: release, HEALTHY_AFTER_MS, markLaunchHealthy, setTimeout, clearTimeout,
      closeLaunchRecord: () => closeLaunch("desktop", release),
      handle(name, handler) { if (name === "ready") ready = handler; },
      markLaunch() {}, chats: { start() {} }, autoDoneTimer: true, restoreAfterRestart: () => null,
      page: "desktop", crashPage: "crash", crashLoop, closing: false, hideNativePanels() {},
      reportIncident() {}, pruneDumpsSoon() {}, recordDiagnostic() {}, listDebugPacks: () => [],
    };
    const part = (from, to) => {
      const start = mainSource.indexOf(from), end = mainSource.indexOf(to, start);
      assert.ok(start >= 0 && end > start, from);
      return mainSource.slice(start, end);
    };
    runInNewContext([
      part("markLaunch('main_started');", "const shownNotifications ="),
      part("handle('ready',", "handle('chats:list',"),
      part("const recentCrashes =", "window.webContents.on('will-navigate'"),
    ].join("\n"), host);
    return { ready, loaded,
      gone(reason = "crashed", closing = false) { host.closing = closing; webContents.emit("render-process-gone", {}, { reason }); },
      quit() { app.emit("will-quit"); app.emit("quit"); } };
  }
  return { start, record };
}

test("the 30-second health check starts again when a replacement renderer mounts", t => {
  const { start, record } = rendererLaunches(t);
  const window = start();
  window.ready();
  t.mock.timers.tick(28_000);
  window.gone();
  t.mock.timers.tick(1_000);
  window.ready();
  t.mock.timers.tick(1_000);
  assert.equal(record().healthy, false, "the crashed renderer's deadline has passed");
  window.ready(); // A duplicate ready does not start the clock again.
  t.mock.timers.tick(28_999);
  assert.equal(record().healthyAt, null);
  t.mock.timers.tick(1);
  assert.equal(record().healthy, true);
  assert.equal(record().healthyAt, new Date().toISOString());
});

test("neither waiting on the crash page nor quitting it clears the failed start", t => {
  const { start, record } = rendererLaunches(t);
  const failed = start();
  for (let crash = 0; crash < 3; crash++) {
    failed.ready();
    t.mock.timers.tick(1_000);
    failed.gone();
  }
  assert.deepEqual(failed.loaded, ["desktop", "desktop", "crash"]);
  t.mock.timers.tick(HEALTHY_AFTER_MS);
  assert.equal(record().healthy, false);
  failed.quit();
  assert.ok(record().closedAt);
  assert.equal(record().healthyAt, null);
  const recovered = start();
  assert.equal(record().attempts, UNHEALTHY_STARTS);
  recovered.ready();
  t.mock.timers.tick(HEALTHY_AFTER_MS);
  assert.equal(record().healthy, true);
  recovered.quit();
  start();
  assert.equal(record().attempts, 1);
});

test("a renderer crash during close cancels health, while a clean quit after mounting still counts", t => {
  const { start, record } = rendererLaunches(t);
  const failed = start();
  failed.ready();
  failed.gone("killed", true);
  assert.deepEqual(failed.loaded, []);
  failed.quit();
  assert.equal(record().healthy, false);
  t.mock.timers.tick(HEALTHY_AFTER_MS);
  assert.equal(record().healthyAt, null);
  const clean = start();
  clean.ready();
  clean.gone("clean-exit", true);
  clean.quit();
  assert.equal(record().healthy, true);
});

test("the page starts loading before the chats, scheduler and handlers are set up (#537)", () => {
  const ready = mainSource.slice(mainSource.indexOf("app.whenReady().then("));
  const load = ready.indexOf("window.loadURL(page)");
  for (const later of ["createChats()", "startScheduler(", "installChatHandlers()", "installAppIdentity()"]) {
    assert.ok(load >= 0 && load < ready.indexOf(later), later);
  }
  assert.ok(ready.indexOf("await loaded") < ready.indexOf("installAppIdentity()"), "the shortcut refresh waits for the page");
});

// #775, #776: the tray host (src/desktop/tray-host.js holds the decisions).
test("the tray host restarts into an update only by Restart to update's own path, hidden, and never with the window shown", () => {
  // The hidden host's restart is updates.restart(): the active release starts
  // through the launcher and its boot guard, as after a click on Restart.
  assert.match(mainSource, /restart: \(\) => \{\n\s+relaunchHidden = true;[\s\S]*?updates\.restart\(\);/);
  assert.match(mainSource, /const RESIDENT_BY_CHOICE = TRAY && startsResident\(\);/);
  assert.match(mainSource, /residentByChoice: \(\) => RESIDENT_BY_CHOICE,/);
  assert.match(mainSource, /relaunchCommand\(\{ node, root: installRoot\(PACKAGE_ROOT\), hidden: relaunchHidden, residentByChoice: RESIDENT_BY_CHOICE \}\)/);
  assert.equal(mainSource.match(/relaunchHidden = true/g).length, 1, "only the hidden host's restart starts the new release hidden");
  // The check only ever acts while the window is hidden in the tray.
  assert.match(mainSource, /hidden: \(\) => inTray && !closing && !stopEverything && !confirmingQuit,/);
  // A hidden start shows the window only when the user opens it.
  assert.match(mainSource, /if \(inTray\) \{ restoreMaximized = maximized; return; \}/);
  // Until then a resize or a tray quit must not overwrite the deferred maximized state.
  assert.match(mainSource, /window\.once\('show', \(\) => \{\s+windowState\.track\(window\);\s+window\.on\('close', \(\) => windowState\.saveNow\(window\)\);/);
  // Closing decides with closeOutcome before anything is torn down.
  const order = ["const outcome = closeOutcome(", "if (outcome === 'tray')", "enterTray({ explain: true });",
    "return;", "chats.prepareQuit()", "closing = true;"].map(step => closeWindowSource.indexOf(step));
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), `in order: ${order}`);
});

test("Quit from the tray stops the run in progress and waits for the scheduler lock and gives up the background scheduler's place before the window closes", () => {
  assert.match(mainSource, /stopEverything = true;[\s\S]{0,120}scheduler\.stop\(\{ endRun: true \}\);\n\s+await scheduler\.idle\(\{ timeoutMs: 10_000 \}\);\n\s+await resident\.release\(\);\n\s+if \(window && !window\.isDestroyed\(\)\) window\.close\(\);/);
});

// #914: the close paths. Restart to update starts the new release only once
// this one has let go of what they would share, and never also starts the
// background scheduler; a close while hidden in the tray takes the tray icon
// and the background scheduler's place with it.
const closeWindowSource = mainSource.slice(mainSource.indexOf("const closeWindow = async choice => {"), mainSource.indexOf("app.on('window-all-closed'"));
const continueSource = mainSource.slice(mainSource.indexOf("const continueInBackground = "), mainSource.indexOf("let choosing = false"));

test("dictation ends on a forced exit and before background work or a restart, but stays available in the tray", () => {
  const stop = closeWindowSource.indexOf("dictation.dispose();");
  assert.ok(stop > closeWindowSource.indexOf("closing = true;") && stop < closeWindowSource.indexOf("continueInBackground("));
  assert.match(mainSource, /function exitApp\(code = 0\) \{\s+dictation\?\.dispose\(\);/);
  assert.match(mainSource, /sendEvent\(\{ type: 'dictation-stop' \}\);\s+if \(window && !window\.isDestroyed\(\)\) window\.hide\(\);/);
  assert.match(mainSource, /allowed: \(\) => !inTray && !closing && Boolean\(dictation\?\.installed\(\)\)/);
});

test("a full quit waits for setup export cleanup and cancels any pending restart", () => {
  const windowClose = mainSource.slice(mainSource.indexOf("let choosing = false"));
  const wait = windowClose.indexOf("transfers.whenIdle().then(");
  assert.ok(wait >= 0 && wait < windowClose.indexOf("if (stopEverything) { closeWindow('stop')"));
  assert.match(windowClose, /sendEvent\(\{ type: 'transfer-closing' \}\)/);
  assert.match(mainSource, /relaunchPending = \(\) => relaunchRequested && !stopEverything/);
});

// Exercise the registered callbacks with a stand-in window, without
// starting Electron, the scheduler or the rest of the desktop.
function closeListener(options) {
  const start = mainSource.indexOf("let choosing = false");
  const window = new EventEmitter();
  window.isDestroyed = () => false;
  const end = mainSource.indexOf("const closeWindow =", start);
  runInNewContext(mainSource.slice(start, end), { window, closing: false, stopEverything: false, savingRestartDraft: false, transfers: {}, ...options });
  return window;
}

test("a repeated native close cannot destroy the window while shutdown is saving chats", () => {
  const transfers = { busy: false, pending: false };
  const window = closeListener({ closing: true, transfers });
  let prevented = 0;
  const close = () => window.emit("close", { preventDefault() { prevented++; } });
  close();
  transfers.pending = true;
  close();
  assert.equal(prevented, 2);
});

test("a failed close prompt leaves the window open and permits a retry", async () => {
  let attempts = 0, reset = 0;
  const choices = [], notices = [];
  const window = closeListener({
    closeChoice: async () => { if (++attempts === 1) throw new Error("no dialog"); return "stop"; },
    closeWindow: choice => choices.push(choice), quitRequests: { reset() { reset++; } },
    recordDiagnostic() {}, globalActivity: text => notices.push(text),
  });
  const close = async () => { window.emit("close", { preventDefault() {} }); await new Promise(resolve => setImmediate(resolve)); };
  await close();
  assert.deepEqual(choices, []);
  assert.equal(reset, 1);
  assert.match(notices[0], /stayed open/);
  await close();
  assert.deepEqual(choices, ["stop"]);
});

test("a request refused during shutdown cannot look like an accepted message", () => {
  const start = mainSource.indexOf("function handle(name, handler) {");
  const frame = { url: "orion" }, sender = { mainFrame: frame };
  let receive, calls = 0;
  const host = {
    ipcMain: { handle(_name, run) { receive = run; } }, CHANNEL_PREFIX: "", methodForChannel: () => ({}), checkArguments: () => [],
    window: { isDestroyed: () => false, webContents: sender }, page: frame.url, transfers: {},
    closing: false, relaunchRequested: false, stopEverything: false,
  };
  runInNewContext(mainSource.slice(start, mainSource.indexOf("\n}", start) + 2), host);
  host.handle("chats:submit", () => { calls++; });
  const send = () => receive({ sender, senderFrame: frame });
  send();
  for (const flag of ["closing", "relaunchRequested", "stopEverything"]) {
    host[flag] = true;
    assert.throws(send, /closing/);
    host[flag] = false;
  }
  host.transfers.pending = true;
  assert.throws(send, /closing/);
  assert.equal(calls, 1);
});

test("a different task's identical correction cannot acknowledge a refused follow-up", async () => {
  const start = mainSource.indexOf("function installChatHandlers() {");
  const handlers = new Map();
  const snapshot = { taskEvidence: { taskId: "current" }, taskUpdate: { taskId: "previous", text: "check again", status: "applied" } };
  const agent = { busy: true, sessionSnapshot: () => snapshot };
  const chats = { get: () => ({ agent }), updateTask() {} };
  const host = { chats, handle: (name, fn) => handlers.set(name, fn), orderedSettingsWriter: fn => fn, combineFollowUps, validateTaskCorrection };
  runInNewContext(mainSource.slice(start, mainSource.indexOf("\n}", start) + 2), host);
  host.installChatHandlers();
  const send = () => handlers.get("chats:task-update")("chat", "current", "check again");
  assert.equal(await send(), false);
  chats.updateTask = (_chatId, taskId, text) => { snapshot.taskUpdate = { taskId, text, status: "received" }; };
  assert.equal(await send(), true);
});

test("Restart to update starts the new window after this one's chats, scheduler lock, tray place and browser are let go (#914)", () => {
  const finish = closeWindowSource.slice(closeWindowSource.indexOf("const finish = async chatsClosed => {"));
  const order = ["await scheduler.idle({ timeoutMs: 10_000 })", "await trayClosed;", "await browser.quit();", "artifacts.dispose();", "await transfers.finish(", "startNewWindow();", "window.destroy();"]
    .map((step) => finish.indexOf(step));
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), `in order: ${order}`);
  assert.match(closeWindowSource, /chats\.quitAll\(\{ timeoutMs: 15_000 \}\)\.then\(finish, finish\)/);
  assert.equal(closeWindowSource.split("startNewWindow();").length - 1, 1, "the new window starts only from finish, after quitAll");
});

test("every way the desktop ends clears the sign-ins set to go at quit, before it exits or restarts (#1607)", () => {
  const clearing = "browser?.quit()).then(exit)";
  const quit = mainSource.slice(mainSource.indexOf("const quitGracefully = ")), forced = mainSource.slice(mainSource.lastIndexOf("stopEverything = true;\n    const exit = () => exitApp(0);"));
  for (const source of [quit, forced]) assert.ok(source.indexOf(clearing) > 0 && source.indexOf(clearing) < 600, "a quit while chats finish in the background, and a forced one");
  assert.match(mainSource, /window\.on\('session-end', \(\) => \{[^}]*sessionEnd\.begin\(\);[^}]*browser\?\.quit\(\);/);
  // Any other quit, whoever asks for it, but never against a sign-out.
  assert.match(mainSource, /lastly: \(\) => \(sessionEnd\.ending\(\) \? null : browser\?\.quit\(\)\)/);
  const drained = continueSource.slice(continueSource.indexOf("Promise.all([drained.promise, scheduler.idle({ timeoutMs: null }), trayClosed])"));
  const order = ["await browser.quit();", "startNewWindow();"].map(step => drained.indexOf(step));
  assert.ok(order[0] > 0 && order[1] > order[0], `when the background work is done: ${order}`);
  // Nothing ends the browser without it, except the last quit's own teardown.
  assert.equal(mainSource.match(/browser\??\.dispose\(\)/g).length, 1);
});

test("Restart to update does not also start the background scheduler (#914)", () => {
  for (const source of [closeWindowSource, continueSource]) {
    assert.match(source, /if \(!relaunching\) handOverScheduler\(\);/);
    assert.doesNotMatch(source.replace(/if \(!relaunching\) handOverScheduler\(\);/g, ""), /handOverScheduler\(\)/);
  }
  assert.match(closeWindowSource, /const relaunching = relaunchPending\(\);[\s\S]*continueInBackground\(\{ relaunching, trayClosed \}\)/);
});

test("a close while hidden in the tray takes the tray icon and the background scheduler's place with it (#914)", () => {
  assert.match(mainSource, /function closeTray\(\) \{\n\s+inTray = false;\n\s+trayIcon\?\.destroy\(\);\n\s+hostCheck\?\.reset\(\);\n\s+return resident\.release\(\);\n\}/);
  // Before either way of closing: finishing chats in the background, or quitting.
  const tray = closeWindowSource.indexOf("const trayClosed = closeTray();");
  assert.ok(tray > closeWindowSource.indexOf("closing = true;") && tray < closeWindowSource.indexOf("continueInBackground("));
});
