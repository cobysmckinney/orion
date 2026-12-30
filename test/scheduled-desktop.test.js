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
const { closeOutcome, hasScheduledWork, quitPromptOptions, trayPlace } = await import("../src/desktop/tray-host.js");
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
      assertIdle() {}, settingsSnapshot: () => readTunables().tunables, chats: { afterSettingsChange() {} },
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
      between("handle('save-settings'", "// Providers, load balancing"),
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
  window.close = () => window.emit("close", { preventDefault() {} });
  window.destroy = () => { calls.push("destroy"); app.emit("window-all-closed"); };
  window.isDestroyed = () => calls.includes("destroy");
  window.isMinimized = () => false;
  const host = {
    app, window, scheduler, calls, prompts, response: 1, TRAY: tray,
    inTray: false, closing: false, stopEverything: false, inBackground: false, relaunchRequested: false,
    quitRequests: trackQuitRequests(app), closeOutcome, quitPromptOptions, closePromptOptions, closePromptAnswer, onCloseSetting, trayPlace,
    chats: { anyTaskRunning: () => false, runningTasks: () => [], windowLeft() {},
      drain({ onDone }) { onDone(); return 0; }, quitAll: async () => true },
    dialog: { showMessageBox: async (...args) => { prompts.push(args.at(-1)); return { response: host.response }; } },
    enterTray: () => { host.inTray = true; calls.push("tray"); }, closeTray: async () => {},
    scheduledWorkExists: () => hasScheduledWork(readJobs()), relaunchPending: () => false, startNewWindow() {},
    resident: { release: async () => calls.push("released tray") },
    browser: { continueWithoutWindow: () => calls.push("windowless"), dispose() {} },
    artifacts: { dispose() {} }, dictation: { dispose() {} }, updates: { dispose() {} },
    transfers: { whenIdle: async () => {} }, autoDoneTimer: null, clearInterval, recordDiagnostic() {},
    handOverScheduler: () => calls.push("handover"), readSavedConfig: () => ({ ON_CLOSE: "stop" }),
    globalActivity: text => assert.fail(text), exitApp: () => calls.push("exit"),
    handle: (_name, handler) => { host.forceQuit = handler; },
  };
  runInNewContext([
    between("let confirmingQuit = false;", "// The page that placed"),
    between("async function quitFromTray(", "// Hidden with nothing working"),
    between("handle('force-quit'", "window.once('ready-to-show'"),
  ].join("\n"), host);
  return host;
}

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
  const scheduler = { runInFlight: false, get runCount() { return Number(this.runInFlight); } };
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
