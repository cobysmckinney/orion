// Run the desktop's close callbacks with a stand-in Electron and a real
// scheduler and store. A scheduled child is held until it finishes or Quit
// asks it to stop. No provider, browser or other process is used.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import { setImmediate as turn } from "node:timers/promises";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { scheduledChild } from "./helpers/scheduler-child.js";

const { workspace } = agentFixture("scheduled-desktop");
const { CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { final } = await import("./helpers/model-replies.js");
const { loadSession } = await import("../src/sessions.js");
const { createChatManager } = await import("../src/desktop/chats.js");
const { createDesktopTransfers } = await import("../src/desktop/data-move.js");
const { restartWaitsMessage } = await import("../src/desktop/restart-restore-store.js");
const { saveConfig, saveConfigAsync, readTunables, readSavedConfig } = await import("../src/config.js");
const { desktopSettingsChanges, changesNeedIdleChats, orderedSettingsWriter } = await import("../src/desktop/settings.js");
const { withSearchKeyOwner } = await import("../src/search-key.js");
const { reviewMissedItems } = await import("../src/desktop/missed-items.js");
const { installAutomationHandlers } = await import("../src/desktop/automation-handlers.js");
const { eventTarget } = await import("../src/event-sources.js");
const { armEventTask, checkEventTask, eventDefinition } = await import("../src/event-triggers.js");
const { startScheduler, schedulerStatus } = await import("../src/scheduler.js");
const { LOCK_PATH } = await import("../src/scheduler-lock.js");
const { addJob, findJob, readJobs, setJobEnabled, queueJobRun, SCHEDULING_PAUSED } = await import("../src/schedule.js");
const { createBot } = await import("../src/bots.js");
const { jobActionFromDesktop, scheduleView } = await import("../src/desktop/data.js");
const { botActionFromDesktop, botsView } = await import("../src/desktop/bots-data.js");
const { closeOutcome, createHostCheck, hasScheduledWork, quitPromptOptions, trayPlace } = await import("../src/desktop/tray-host.js");
const { closePromptOptions, closePromptAnswer, onCloseSetting } = await import("../src/desktop/close-prompt.js");
const { trackQuitRequests } = await import("../src/desktop/quit-teardown.js");
beforeEach(() => removeTree(CONFIG_DIR));

const source = readFileSync(new URL("../src/desktop/main.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function between(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
}

for (const control of ["tray", "Settings", "Tasks"]) {
  test(`${control} confirms missed file actions before resuming, even with the main window hidden`, async () => {
    const folder = join(workspace, control);
    mkdirSync(folder);
    const write = file => writeFileSync(join(folder, file), "private contents");
    const job = await armEventTask(eventDefinition(eventTarget({ source: "file", folder }),
      { source: "file", name: "Intake", action: "run", filter: ".pdf", prompt: "Process new deliveries." }, "auto"));
    const handlers = new Map(), prompts = [];
    const host = {
      handle: (channel, fn) => handlers.set(channel, fn), window: {}, inTray: control === "tray",
      readTunables, saveConfigAsync, readSavedConfig, reviewMissedItems, withSearchKeyOwner, orderedSettingsWriter, desktopSettingsChanges, changesNeedIdleChats,
      saveSettings: null, assertIdle() {}, settingsSnapshot: () => readTunables().tunables, chats: { afterSettingsChange() {} },
      sendEvent() {}, trayIcon: { refresh() {}, explain() {} }, recordDiagnostic: () => assert.fail("Tray error"),
      dialog: { showMessageBox: async (...args) => {
        assert.equal(args.length, host.inTray ? 1 : 2);
        if (!host.inTray) assert.equal(args[0], host.window);
        const options = args.at(-1);
        prompts.push(options);
        if (prompts.length === 1) return { response: options.cancelId };
        if (prompts.length === 3) return { response: options.buttons.indexOf("Review missed items") };
        if (prompts.length === 4) return { response: options.buttons.indexOf("Include listed files") };
        write("during-confirmation.pdf");
        return { response: options.defaultId };
      } },
    };
    runInNewContext([
      between("const schedulingPaused =", "// The tray icon, its menu"),
      between("async function togglePause()", "// Quit stops every chat"),
      between("const writeSettings = orderedSettingsWriter(", "// Providers, load balancing"),
    ].join("\n"), host);
    installAutomationHandlers({ handle: host.handle, reviewMissed: host.reviewMissed, withBackground: view => view });
    const toggle = enabled => control === "tray" ? host.togglePause()
      : control === "Settings" ? handlers.get("save-settings")({ schedulerEnabled: enabled })
        : handlers.get("schedule-action")(job.id, enabled ? "resume" : "pause");
    const active = () => findJob(job.id).enabled && readTunables().tunables.schedulerEnabled;
    await toggle(false);
    assert.equal(active(), false);
    write("waiting.pdf");
    await toggle(true);
    assert.equal(active(), false);
    assert.equal(prompts.length, 1);
    assert.deepEqual(Array.from(prompts[0].buttons), ["Resume from now", "Review missed items", "Cancel"]);
    assert.equal(prompts[0].defaultId, 0);
    assert.match(prompts[0].message, /Resume.*Intake/);
    assert.match(prompts[0].detail, /1 file is waiting/);
    assert.doesNotMatch(prompts[0].detail, /private contents/);
    await toggle(true);
    assert.equal(active(), true);
    write("after.pdf");
    const poll = () => checkEventTask(findJob(job.id));
    assert.equal((await poll()).quiet, true);
    const match = await poll();
    assert.match(match.context, /after\.pdf/);
    assert.doesNotMatch(match.context, /waiting\.pdf|during-confirmation\.pdf/);
    assert.equal((await poll()).quiet, true);
    await toggle(false);
    write("approved.pdf");
    await toggle(true);
    assert.deepEqual(prompts[3].buttons, ["Resume from now", "Include listed files", "Cancel"]);
    assert.match(prompts[3].message, /Review missed items.*Intake/);
    assert.match(prompts[3].detail, /approved\.pdf/);
    assert.doesNotMatch(prompts[3].detail, /after\.pdf|waiting\.pdf|private contents/);
    const afterCooldown = () => checkEventTask(findJob(job.id), { now: () => Date.now() + 300000 });
    assert.equal((await afterCooldown()).quiet, true);
    assert.match((await afterCooldown()).context, /approved\.pdf/);
  });
}

function desktop(scheduler, tray) {
  const app = new EventEmitter(), window = new EventEmitter(), calls = [], prompts = [];
  app.releaseSingleInstanceLock = () => calls.push("released");
  app.quit = () => calls.push("quit");
  app.getAppMetrics = () => [{ pid: 42 }];
  window.close = () => window.emit("close", { preventDefault() {} });
  window.destroy = () => { calls.push("destroy"); app.emit("window-all-closed"); };
  window.isDestroyed = () => calls.includes("destroy");
  window.isMinimized = () => false;
  const host = {
    app, window, scheduler, calls, prompts, response: 1, TRAY: tray,
    inTray: false, closing: false, stopEverything: false, inBackground: false, relaunchRequested: false,
    restoreForNextWindow: null, savingRestartDraft: false, relaunchHidden: false, restartWaitsMessage,
    createHostCheck: options => createHostCheck({ ...options, settleMs: 0 }),
    STARTED_HIDDEN: false, RESIDENT_BY_CHOICE: false,
    saveRestartRestore: async restore => { host.draft = restore; },
    quitRequests: trackQuitRequests(app), closeOutcome, quitPromptOptions, closePromptOptions, closePromptAnswer, onCloseSetting, trayPlace,
    chats: { anyTaskRunning: () => false, runningTasks: () => [], windowLeft() {},
      prepareQuit: () => true, drain({ onDone }) { onDone(); return 0; }, quitAll: async () => true },
    dialog: { showMessageBox: async (...args) => { prompts.push(args.at(-1)); return { response: host.response }; },
      showErrorBox: (_title, message) => prompts.push({ message }) },
    enterTray: () => { host.inTray = true; calls.push("tray"); }, closeTray: async () => {},
    scheduledWorkExists: () => hasScheduledWork(readJobs()), relaunchPending: () => host.relaunchRequested && !host.stopEverything,
    startNewWindow() { if (host.relaunchPending()) calls.push("launch"); },
    resident: { release: async () => calls.push("released tray") },
    browser: { continueWithoutWindow: () => calls.push("windowless"), quit: async () => {} },
    artifacts: { dispose() {} }, dictation: { dispose() {} }, updates: { dispose() {} },
    transfers: { whenIdle: async () => {} }, flushLedger() {}, autoDoneTimer: null, clearInterval, recordDiagnostic() {},
    handOverScheduler: () => calls.push("handover"), readSavedConfig: () => ({ ON_CLOSE: "stop" }),
    globalActivity: text => assert.fail(text), exitApp: () => calls.push("exit"),
    events: [], sendEvent: event => host.events.push(event),
    handle: (_name, handler) => { host.forceQuit = handler; },
  };
  runInNewContext([
    between("function restartIntoUpdate(scheduler) {", "// Whether closing this window starts"),
    between("let confirmingQuit = false;", "// The page that placed"),
    between("async function quitFromTray(", "const checking = setInterval("),
    between("handle('force-quit'", "window.once('ready-to-show'"),
  ].join("\n"), host);
  return host;
}

// The real manager and agent own the chat throughout a refused shutdown.
// Only storage fails, after the first turn. The scheduler and launcher
// record every irreversible step.
async function desktopWithChat(t, failure, { tray = false, reply = async () => final("Saved.") } = {}) {
  saveConfig({ RECOVERY_ENABLED: "0" });
  const scheduler = { runInFlight: false, runTokens: [], get runCount() { return this.runTokens.length; },
    stop: t.mock.fn(), idle: async () => true };
  const host = desktop(scheduler, tray);
  const store = { load: () => null, save: data => { host.saved = data; } };
  const manager = createChatManager({
    createAgent, send() {}, store, agentDependencies: { executeLlmCall: reply, loadCustomTools: async () => [] },
  });
  host.chats = manager;
  t.after(() => manager.quitAll({ timeoutMs: 2_000 }));
  const id = manager.start();
  await manager.get(id).startPromise;
  await manager.submit(id, "Keep this request").done;
  const chat = manager.get(id);
  const broken = failure === "conversation" ? t.mock.method(chat.agent, "persistConversation", () => null)
    : t.mock.method(store, "save", () => { throw new Error("cannot save the list"); });
  const restore = () => broken.mock.restore();
  const restart = draft => host.restartFromWindow(scheduler, draft, () => host.restartIntoUpdate(scheduler));
  return { host, manager, id, chat, restore, restart, store };
}

for (const failure of ["conversation", "list"]) {
  for (const action of ["quit", "restart"]) {
    test(`a failed ${failure} save keeps the window and chat usable until a successful ${action} retry`, async t => {
      const { host, manager, id, chat, restore, restart, store } = await desktopWithChat(t, failure);
      const draft = { chatId: id, text: "Still typing" };
      const previousList = host.saved;
      if (action === "restart") assert.throws(() => restart(draft), /save/i);
      else host.window.close();
      await turn();
      assert.deepEqual(host.calls, []);
      assert.equal(host.scheduler.stop.mock.callCount(), 0);
      assert.equal(host.relaunchRequested, false);
      assert.equal(host.closing, false);
      assert.equal(host.draft, undefined);
      assert.equal(host.saved, previousList, "a failed save must not replace the last usable list");
      assert.equal(chat.ui.closed, false);
      assert.equal(manager.activeChatId, id);
      if (action === "quit") {
        assert.equal(host.prompts.length, 1);
        const prompt = host.prompts[0];
        assert.match(prompt.message, /save/i);
        assert.equal(prompt.buttons[prompt.cancelId], "Cancel");
        assert.notEqual(prompt.defaultId, prompt.buttons.indexOf("Quit without saving"));
      }
      await manager.submit(id, "Added after the failure").done;
      restore();
      const saved = t.mock.method(chat.agent, "persistConversation");
      const listed = t.mock.method(store, "save");
      if (action === "restart") restart(draft);
      else host.window.close();
      await turn();
      assert.equal(saved.mock.callCount(), 1, "cleanup must use the checked save");
      assert.equal(listed.mock.callCount(), 1);
      assert.equal(chat.ui.closed, true);
      const latest = loadSession(host.saved.chats.find(item => item.id === id).sessionId);
      assert.ok(latest.messages.some(message => message.content === "Added after the failure"));
      assert.equal(host.calls.filter(call => call === "destroy").length, 1);
      assert.equal(host.calls.filter(call => call === "launch").length, Number(action === "restart"));
      assert.deepEqual(host.draft, action === "restart" ? draft : undefined);
    });
  }
}

test("Retry repeats a failed save in place and a second close cannot race the warning", async t => {
  const { host, chat, restore } = await desktopWithChat(t, "list");
  const answer = Promise.withResolvers();
  const ask = t.mock.method(host.dialog, "showMessageBox", () => answer.promise);
  ask.mock.mockImplementationOnce(async () => ({ response: 0 }));
  host.window.close();
  await turn();
  host.window.close();
  assert.equal(await host.forceQuit(), false);
  await turn();
  assert.equal(ask.mock.callCount(), 2);
  assert.equal(chat.ui.closed, false);
  assert.deepEqual(host.calls, []);
  restore();
  answer.resolve({ response: 0 });
  await turn();
  assert.equal(chat.ui.closed, true);
  assert.deepEqual(host.calls, ["handover", "destroy", "quit"]);
});

test("only an explicit Quit without saving can discard a failed save", async t => {
  const { host, chat } = await desktopWithChat(t, "conversation");
  host.app.emit("before-quit");
  host.response = 2;
  host.window.close();
  await turn();
  assert.equal(host.prompts[0].buttons[host.response], "Quit without saving");
  assert.equal(chat.ui.closed, true);
  assert.deepEqual(host.calls, ["handover", "destroy", "quit"]);
});

test("a second scheduled run starting during the save warning keeps the app open", async t => {
  const { host, chat, restore } = await desktopWithChat(t, "conversation");
  host.scheduler.runInFlight = true;
  host.scheduler.runTokens = [Symbol()];
  host.app.emit("before-quit");
  host.dialog.showMessageBox = async (_window, options) => {
    if (!options.buttons.includes("Quit without saving")) return { response: 0 };
    host.scheduler.runTokens = [...host.scheduler.runTokens, Symbol()];
    return { response: 2 };
  };
  try {
    host.window.close();
    await turn();
    assert.equal(host.scheduler.runCount, 2);
    assert.equal(chat.ui.closed, false);
    assert.equal(host.scheduler.stop.mock.callCount(), 0);
    assert.match(host.prompts[0].message, /new task/);
    assert.deepEqual(host.calls, []);
  } finally { restore(); }
});

// Two ordinary bots in one scheduler tick share a queue. Exactly one run
// is active on either side of the handoff, even though it is a different run.
async function queuedBots(t) {
  const runs = ["First", "Second"].map((name, index) => {
    const job = createBot({ name, mission: "Check.", workspace });
    queueJobRun(job.id);
    return { id: job.id, pid: 4242 + index, started: Promise.withResolvers(), finish: Promise.withResolvers() };
  });
  const [first, second] = runs, killed = [];
  const scheduler = startScheduler({ role: "desktop", intervalMs: 60_000,
    runJob: async (job, { onSpawn }) => {
      const run = runs.find(item => item.id === job.id);
      const exit = scheduledChild(run.pid, onSpawn);
      run.started.resolve();
      await run.finish.promise;
      exit();
      return { outcome: "Finished", quiet: true };
    },
    killRun: async pid => {
      killed.push(pid);
      runs.find(item => item.pid === pid).finish.resolve();
      return true;
    },
  });
  const tick = scheduler.tick();
  t.after(async () => {
    scheduler.stop();
    for (const run of runs) run.finish.resolve();
    await tick;
    await scheduler.idle();
  });
  await first.started.promise;
  assert.equal(scheduler.runCount, 1);
  async function advance() {
    first.finish.resolve();
    await second.started.promise;
    assert.equal(findJob(first.id).last_status, "Finished");
    assert.equal(findJob(second.id).last_status, "running");
    assert.equal(scheduler.runCount, 1);
  }
  async function finish() {
    second.finish.resolve();
    await tick;
    assert.equal(findJob(second.id).last_status, "Finished");
  }
  return { scheduler, killed, advance, finish };
}

for (const [response, button] of ["Retry", "Cancel", "Quit without saving"].entries()) {
  test(`${button} at a failed save cannot stop a replacement scheduled run`, async t => {
    const { host, manager, id, chat, restore } = await desktopWithChat(t, "conversation");
    const runs = await queuedBots(t);
    host.scheduler = runs.scheduler;
    const answer = Promise.withResolvers();
    host.dialog.showMessageBox = async (_window, options) => {
      host.prompts.push(options);
      return host.prompts.length === 1 ? { response: 0 } : answer.promise;
    };
    host.app.emit("before-quit");
    host.window.close();
    await turn();
    assert.match(host.prompts[0].message, /scheduled task/);
    assert.equal(host.prompts[1].buttons[response], button);
    await runs.advance();
    if (button === "Retry") restore();
    answer.resolve({ response });
    await turn();
    assert.deepEqual(runs.killed, []);
    assert.deepEqual(host.calls, []);
    assert.equal(host.quitRequests.asked(), false);
    assert.equal(chat.ui.closed, false);
    assert.equal(host.scheduler.runCount, 1);
    if (button === "Cancel") assert.equal(host.prompts.length, 2);
    else assert.match(host.prompts[2].message, /new task/);
    if (button !== "Retry") restore();
    await manager.submit(id, "Still working").done;
    await runs.finish();
  });
}

test("a replacement run that already finished does not block a successful save retry", async t => {
  const { host, chat, restore } = await desktopWithChat(t, "list");
  const runs = await queuedBots(t);
  host.scheduler = runs.scheduler;
  host.dialog.showMessageBox = async (_window, options) => {
    if (options.buttons.includes("Quit without saving")) {
      await runs.advance();
      await runs.finish();
      restore();
    }
    return { response: 0 };
  };
  assert.equal(await host.forceQuit(), true);
  await runs.scheduler.idle();
  await turn();
  assert.deepEqual(runs.killed, []);
  assert.equal(chat.ui.closed, true);
  assert.deepEqual(host.calls, ["exit"]);
});

test("an explicit Quit confirmation cannot stop a replacement scheduled run", async t => {
  const runs = await queuedBots(t);
  const host = desktop(runs.scheduler, true);
  host.inTray = true;
  host.dialog.showMessageBox = async options => {
    assert.match(options.message, /scheduled task/);
    await runs.advance();
    return { response: 0 };
  };
  await host.quitFromTray();
  assert.deepEqual(runs.killed, []);
  assert.deepEqual(host.calls, []);
  assert.equal(host.stopEverything, false);
  assert.match(host.prompts[0].message, /new task/);
  await runs.finish();
});

test("Stop work and quit asks again for a replacement scheduled run", async t => {
  const runs = await queuedBots(t);
  const host = desktop(runs.scheduler, false);
  host.chats.anyTaskRunning = () => true;
  host.chats.runningTasks = () => [{ id: "working", title: "Chat" }];
  host.dialog.showMessageBox = async (_window, options) => {
    host.prompts.push(options);
    if (host.prompts.length === 1) await runs.advance();
    return { response: 1 }; // Stop the original work, then cancel the new confirmation.
  };
  assert.equal(await host.closeChoice(), null);
  assert.equal(host.prompts.length, 2);
  assert.match(host.prompts[1].detail, /scheduled tasks/);
  assert.deepEqual(runs.killed, []);
  await runs.finish();
});

test("a task started during the save warning cannot be discarded by an earlier quit", async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let first = true;
  const { host, manager, chat, restore, restart } = await desktopWithChat(t, "list", { reply: async () => {
    if (first) first = false;
    else { started.resolve(); await release.promise; }
    return final("Saved.");
  } });
  const answer = Promise.withResolvers();
  host.dialog.showMessageBox = () => answer.promise;
  host.window.close();
  await turn();
  const live = manager.create();
  await manager.get(live.id).startPromise;
  const task = manager.submit(live.id, "Started during the warning");
  try {
    await started.promise;
    assert.throws(() => restart(null), /Finish or stop/);
    answer.resolve({ response: 2 });
    await turn();
    assert.equal(manager.anyTaskRunning(), true);
    assert.equal(chat.ui.closed, false);
    assert.deepEqual(host.calls, []);
    assert.equal(host.scheduler.stop.mock.callCount(), 0);
    assert.match(host.prompts[0].message, /new task/);
  } finally {
    restore();
    release.resolve();
    await task.done;
  }
});

test("a hidden host retries a failed save without asking or abandoning a staged update", async t => {
  const { host, chat, restore } = await desktopWithChat(t, "conversation", { tray: true });
  let ready = false;
  host.updates.view = () => ({ ready });
  host.updates.restart = () => host.restartIntoUpdate(host.scheduler);
  host.scheduler.runInFlight = true;
  host.window.close();
  await turn();
  assert.deepEqual(host.calls, ["tray"]);
  assert.equal(chat.agent.persistConversation.mock.callCount(), 0);
  host.scheduler.runInFlight = false;
  assert.equal(host.hostCheck.check(), "quit");
  ready = true;
  // The hidden window first confirms that no draft would be lost (#1166).
  const restartHidden = () => {
    assert.equal(host.hostCheck.check(), null);
    const { type, request } = host.events.at(-1);
    assert.equal(type, "tray-restart");
    host.hostCheck.allowRestart(request);
  };
  restartHidden();
  await turn();
  assert.equal(host.relaunchHidden, false);
  assert.equal(chat.ui.closed, false);
  assert.deepEqual(host.calls, ["tray"]);
  assert.equal(host.scheduler.stop.mock.callCount(), 0);
  assert.deepEqual(host.prompts, []);
  restore();
  restartHidden();
  assert.equal(host.events.length, 2, "a refused save asks the window again");
  await turn();
  assert.equal(host.relaunchHidden, true);
  assert.deepEqual(host.calls, ["tray", "launch", "destroy", "quit"]);
});

test("a refused close keeps file copies running and only an accepted one cancels them (#1103, #1155)", async t => {
  const { manager, chat, restore } = await desktopWithChat(t, "conversation");
  const { signal } = chat.attachmentController;
  assert.equal(manager.prepareQuit(), false);
  assert.equal(signal.aborted, false);
  restore();
  assert.equal(manager.prepareQuit(), true);
  assert.equal(signal.aborted, true);
});

test("a pending restart at the close callback cannot fall through to interactive discard", async t => {
  const { host, chat, restore, restart } = await desktopWithChat(t, "conversation");
  host.relaunchRequested = host.relaunchHidden = host.inTray = true;
  host.response = 2;
  host.window.close();
  await turn();
  assert.equal(host.relaunchRequested, false);
  assert.equal(host.relaunchHidden, false);
  assert.deepEqual(host.prompts, []);
  assert.deepEqual(host.calls, []);
  assert.equal(chat.ui.closed, false);
  restore();
  restart(null);
  await turn();
  assert.deepEqual(host.calls, ["launch", "destroy", "quit"]);
});

test("a failed import restart clears the pending review and imports only after a fresh review and clean save", async t => {
  const { host, restore, restart } = await desktopWithChat(t, "list");
  const actions = [];
  const transfers = host.transfers = createDesktopTransfers({
    choose: async () => "chosen", confirm: async () => true, checkReady() {}, restart: () => restart(null),
    run: async ({ kind }) => {
      actions.push(kind);
      if (kind === "preview") return { view: { folder: "chosen", categories: [] }, review: {} };
      if (kind === "import") return { redo: [] };
    },
  });
  const review = await transfers.preview();
  await assert.rejects(transfers.apply(review.id), /save/);
  assert.equal(transfers.pending, false);
  assert.deepEqual(actions, ["preview", "check"]);
  assert.deepEqual(host.calls, []);
  assert.deepEqual(host.prompts, []);
  restore();
  await assert.rejects(transfers.apply(review.id), /Review/);
  assert.equal(await transfers.apply((await transfers.preview()).id), true);
  await turn();
  assert.deepEqual(actions, ["preview", "check", "preview", "check", "import"]);
  assert.deepEqual(host.calls, ["launch", "destroy", "quit"]);
});

test("a repeated native close waits for the accepted restart's draft", async t => {
  const { host, restore, restart, id } = await desktopWithChat(t, "conversation");
  const draft = Promise.withResolvers();
  host.saveRestartRestore = () => draft.promise;
  restore();
  restart({ chatId: id, text: "Still typing" });
  host.window.close();
  await turn();
  assert.deepEqual(host.calls, []);
  draft.resolve(true);
  await turn();
  assert.deepEqual(host.calls, ["launch", "destroy", "quit"]);
});

test("a failure releasing chats after a successful save still blocks the new process", async t => {
  const { host, chat, restore, restart } = await desktopWithChat(t, "list");
  restore();
  const quit = t.mock.method(chat.agent, "quit", async () => { throw new Error("release failed"); });
  try {
    restart(null);
    await turn();
    assert.deepEqual(host.calls, ["destroy", "quit"]);
    assert.match(host.prompts[0].message, /could not finish closing/);
  } finally { quit.mock.restore(); }
});

async function activeRun(t, once = false) {
  const started = Promise.withResolvers(), finish = Promise.withResolvers(), killed = [];
  // Create an already due one-off, then let the scheduler use the real
  // clock so its lease heartbeat and the file system agree.
  if (once) t.mock.timers.enable({ apis: ["Date"], now: new Date(2021, 0, 4, 7).getTime() });
  const job = once ? addJob({ name: "One time", schedule: "at 2021-01-04 08:00", prompt: "Check.", workspace })
    : createBot({ name: "On demand", mission: "Check.", workspace });
  if (once) t.mock.timers.reset();
  else queueJobRun(job.id);
  const scheduler = startScheduler({ role: "desktop", intervalMs: 60_000,
    runJob: async (_job, { onSpawn }) => {
      const exit = scheduledChild(4242, onSpawn);
      started.resolve();
      await finish.promise;
      exit();
      return { outcome: "Finished", quiet: true };
    },
    killRun: async pid => { killed.push(pid); finish.resolve(); return true; },
  });
  const ticking = scheduler.tick();
  t.after(async () => { finish.resolve(); scheduler.stop(); await ticking; await scheduler.idle(); });
  await started.promise;
  assert.equal(scheduler.runInFlight, true);
  assert.equal(findJob(job.id).next_run_at, null);
  return { scheduler, job, killed, async end() { finish.resolve(); await ticking; await turn(); } };
}

test("cancelling a failed save leaves a scheduled run intact even after agreeing to stop it", async t => {
  const { host, chat, restore } = await desktopWithChat(t, "list");
  const run = await activeRun(t);
  host.scheduler = run.scheduler;
  const ask = t.mock.method(host.dialog, "showMessageBox");
  ask.mock.mockImplementationOnce(async () => ({ response: 0 }));
  assert.equal(await host.forceQuit(), false);
  assert.equal(ask.mock.callCount(), 2);
  assert.equal(chat.ui.closed, false);
  assert.equal(run.scheduler.runInFlight, true);
  assert.deepEqual(run.killed, []);
  assert.deepEqual(host.calls, []);
  restore();
  host.response = 0;
  assert.equal(await host.forceQuit(), true);
  await run.end();
  assert.deepEqual(run.killed, [4242]);
  assert.equal(chat.ui.closed, true);
  assert.deepEqual(host.calls, ["exit"]);
});

test("a windowless desktop stays alive for its last one-off even when chat drain finishes at once", async t => {
  const run = await activeRun(t, true);
  const host = desktop(run.scheduler, false);
  host.window.close();
  await turn();
  assert.deepEqual(host.calls, ["handover", "released", "windowless", "destroy"]);
  assert.equal(schedulerStatus().self, true);
  // Simulate a long run. The scheduler must keep touching its lock even
  // though the closed window will never take another job.
  utimesSync(LOCK_PATH, 1, 1);
  await run.scheduler.tick();
  assert.equal(schedulerStatus().self, true);
  assert.equal(await run.scheduler.idle({ timeoutMs: 10 }), false);
  assert.ok(!host.calls.includes("quit"));
  await run.end();
  assert.equal(host.calls.at(-1), "quit");
  assert.equal(schedulerStatus().running, false);
  assert.deepEqual(run.killed, []);
  assert.equal(findJob(run.job.id).last_status, "Finished");
});

test("the last on-demand run keeps the tray alive, Cancel leaves it alone and Quit never replays it", async t => {
  const run = await activeRun(t);
  const host = desktop(run.scheduler, true);
  host.window.close();
  await turn();
  assert.deepEqual(host.calls, ["tray"]);
  await Promise.all([host.quitFromTray(), host.quitFromTray()]);
  assert.equal(host.prompts.length, 1);
  assert.match(host.prompts[0].message, /scheduled task/);
  assert.equal(host.prompts[0].defaultId, host.prompts[0].cancelId);
  assert.deepEqual(host.calls, ["tray"]);
  assert.equal(run.scheduler.runInFlight, true);
  host.response = 0;
  await host.quitFromTray();
  await run.end();
  assert.deepEqual(run.killed, [4242]);
  assert.ok(host.calls.indexOf("released tray") < host.calls.indexOf("destroy"));
  assert.equal(host.calls.at(-1), "quit");
  assert.equal(findJob(run.job.id).last_status, "Interrupted");
  let starts = 0;
  const next = startScheduler({ runJob: async () => { starts++; return { outcome: "Finished" }; } });
  try { await next.tick(); } finally { next.stop(); await next.idle(); }
  assert.equal(starts, 0);
});

test("Dock Quit and Force quit permit cancellation even with no working chat", async t => {
  const run = await activeRun(t);
  const host = desktop(run.scheduler, true);
  host.app.emit("before-quit");
  host.window.close();
  await turn();
  assert.equal(host.quitRequests.asked(), false);
  assert.equal(await host.forceQuit(), false);
  assert.deepEqual(host.calls, []);
  assert.equal(run.scheduler.runInFlight, true);
  assert.equal(host.prompts.length, 2);
  host.response = 0;
  host.app.emit("before-quit");
  host.window.close();
  await turn();
  await run.end();
  assert.deepEqual(run.killed, [4242]);
  assert.equal(host.calls.at(-1), "quit");
  assert.equal(findJob(run.job.id).last_status, "Interrupted");
});

test("confirmed Force quit lets the scheduler record the interruption before exit", async t => {
  const run = await activeRun(t);
  const host = desktop(run.scheduler, false);
  host.response = 0;
  assert.equal(await host.forceQuit(), true);
  await run.end();
  assert.equal(host.prompts.length, 1);
  assert.deepEqual(run.killed, [4242]);
  assert.equal(findJob(run.job.id).last_status, "Interrupted");
  assert.equal(schedulerStatus().running, false);
  assert.deepEqual(host.calls, ["exit"]);
});

test("a run starting while the chat question was open gets a separate chance to cancel", async () => {
  const scheduler = { runInFlight: false, get runTokens() { return this.runInFlight ? ["task"] : []; } };
  const host = desktop(scheduler, true);
  host.chats.anyTaskRunning = () => true;
  host.chats.runningTasks = () => [{ title: "Chat" }];
  host.readSavedConfig = () => ({ ON_CLOSE: "ask" });
  host.dialog.showMessageBox = async (_window, options) => {
    host.prompts.push(options);
    scheduler.runInFlight = true;
    return { response: 1 }; // Stop the chat, then cancel Quit.
  };
  host.window.close();
  await turn();
  assert.equal(host.prompts.length, 2);
  assert.match(host.prompts[1].detail, /scheduled tasks/);
  assert.deepEqual(host.calls, []);
});

test("a saved stop-on-close preference for chats alone cannot cancel a scheduled task", async t => {
  const run = await activeRun(t);
  const host = desktop(run.scheduler, true);
  host.chats.anyTaskRunning = () => true;
  host.chats.runningTasks = () => [{ title: "Chat" }];
  host.response = 2;
  host.window.close();
  await turn();
  assert.match(host.prompts[0].detail, /scheduled task/);
  assert.deepEqual(host.calls, []);
  await run.end();
  assert.deepEqual(run.killed, []);
});

test("global pause refuses Run now for tasks and bots without queuing a later surprise", async () => {
  const task = addJob({ name: "Check", schedule: "every 1h", prompt: "Check.", workspace });
  const bot = createBot({ name: "Bot", mission: "Check.", workspace });
  setJobEnabled(task.id, false);
  const before = readJobs();
  // The desktop yields before taking the schedule lock. The global
  // switch can change after the initial check, before the write.
  const pending = jobActionFromDesktop(task.id, "run");
  saveConfig({ SCHEDULER_ENABLED: "0" });
  await assert.rejects(pending, /turned off.*Settings/);
  await assert.rejects(jobActionFromDesktop(task.id, "run"), /turned off.*Settings/);
  await assert.rejects(botActionFromDesktop(bot.id, "run"), /turned off.*Settings/);
  assert.throws(() => queueJobRun(task.id), /turned off.*Settings/);
  assert.deepEqual(readJobs(), before);
  const { markup } = await import("./fixtures/renderer-components.js");
  const { RunControls } = await import("../src/desktop/renderer/ScheduleParts.jsx");
  const withBackground = runInNewContext(between("async function withBackground(", "\n}") + "\n}\nwithBackground",
    { backgroundStatus: async () => ({}), SCHEDULING_PAUSED, app: { getPath: name => "fixture " + name } });
  for (const view of [scheduleView(), botsView()]) {
    const { jobs, bots, downloadsFolder } = await withBackground(view);
    assert.equal(downloadsFolder, bots && "fixture downloads");
    const item = (jobs ?? bots)[0];
    const html = markup(RunControls, { item });
    assert.match(html, /<button[^>]*disabled=""[^>]*title="Scheduled tasks are turned off/);
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*title="Resume schedule"/);
  }
  const starts = [];
  const loop = startScheduler({ runJob: async job => { starts.push(job.id); return { outcome: "Finished", quiet: true }; } });
  try {
    saveConfig({ SCHEDULER_ENABLED: "1" });
    await loop.tick();
    assert.deepEqual(starts, []);
    const { jobs: [item] } = await withBackground(scheduleView());
    assert.doesNotMatch(markup(RunControls, { item }), /disabled=""/);
    await jobActionFromDesktop(task.id, "run");
    await loop.tick();
    await loop.tick();
    assert.deepEqual(starts, [task.id]);
    assert.equal(findJob(task.id).enabled, false);
  } finally { loop.stop(); await loop.idle(); }
});
