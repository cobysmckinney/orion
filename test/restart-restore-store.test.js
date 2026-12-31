// Restart to update while a chat works (#998). The restore (the open chat
// and its unsent text) goes through the main process, which keeps it in a
// file of its own and gives it to the next window once. Restart waits while
// a chat works, and a close that still ends up finishing chats in the
// background starts the new release only once they are done.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { restartRestoreOf, saveRestartRestore, takeRestartRestore, restartWaitsMessage, RESTORE_MAX_AGE_MS, MAX_RESTORE_TEXT, RESTART_RESTORE_PATH }
  from "../src/desktop/restart-restore-store.js";
import { CONFIG_DIR } from "../src/constants.js";
import { methodForChannel } from "../src/desktop/ipc/index.js";
import { checkArguments } from "../src/desktop/ipc/contract.js";
import { saveRestartRestore as saveInWindow, restoreToApply, RESTART_RESTORE_KEY } from "../src/desktop/renderer/restart-restore.js";
import { createStore, receiveEvents, unsentInput, hydrate, pendingRestore } from "../src/desktop/renderer/chat-store.js";

const fixture = mkdtempSync(join(tmpdir(), "orion-restart-restore-"));
after(() => removeTreeSync(fixture));
const NOW = Date.parse("2026-12-13T10:00:00Z");
const CHAT = "chat-00000000000a";
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the restore is kept in the data folder, in a file of its own", () => {
  assert.equal(RESTART_RESTORE_PATH, join(CONFIG_DIR, "desktop-restart.json"));
});

test("main takes only a restore it can bring back: a chat id and bounded text", () => {
  assert.deepEqual(restartRestoreOf({ chatId: CHAT, text: "half a thought" }), { chatId: CHAT, text: "half a thought" });
  assert.deepEqual(restartRestoreOf({ chatId: CHAT }), { chatId: CHAT, text: "" });
  assert.deepEqual(restartRestoreOf({ chatId: CHAT, text: "x", extra: "dropped" }), { chatId: CHAT, text: "x" });
  for (const bad of [null, "chat", [], { chatId: "../../etc" }, { chatId: CHAT, text: 5 }, { chatId: CHAT, text: "x".repeat(MAX_RESTORE_TEXT + 1) }]) {
    assert.equal(restartRestoreOf(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
});

test("Restart's restore crosses IPC checked, and only its own fields travel", () => {
  for (const channel of ["update-restart", "update-retry"]) {
    const check = (...args) => checkArguments(methodForChannel(channel), args);
    assert.deepEqual(check(), [null], "nothing handed over");
    assert.deepEqual(check(null), [null]);
    assert.deepEqual(check({ chatId: CHAT, text: "draft", sneaky: true }), [{ chatId: CHAT, text: "draft" }]);
    assert.throws(() => check({ chatId: "chat-x", text: "" }), /^Error: Invalid restart request\.$/);
    assert.throws(() => check({ chatId: CHAT }), /^Error: Invalid restart request\.$/);
    assert.throws(() => check({ chatId: CHAT, text: "x".repeat(MAX_RESTORE_TEXT + 1) }), /^Error: Invalid restart request\.$/);
    for (const bad of [{ mode: "other" }, { mode: null }, { review: 1 }, { review: "skip" }]) {
      const record = { chatId: CHAT, text: "draft", ...bad };
      assert.throws(() => check(record), /Invalid restart request/);
      assert.equal(restartRestoreOf(record), null);
    }
  }
});

test("the next process takes the restore once, and not when it is stale or damaged", async () => {
  const path = join(fixture, "once.json");
  assert.equal(await saveRestartRestore({ chatId: CHAT, text: "half a thought" }, { path, now: NOW }), true);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { chatId: CHAT, text: "half a thought", at: NOW });
  assert.deepEqual(takeRestartRestore({ path, now: NOW + 5000 }), { chatId: CHAT, text: "half a thought" });
  assert.equal(existsSync(path), false, "taking it removes the file");
  assert.equal(takeRestartRestore({ path, now: NOW + 6000 }), null, "once");

  // Nothing valid to save: no file.
  assert.equal(await saveRestartRestore({ chatId: null, text: "x" }, { path, now: NOW }), false);
  assert.equal(existsSync(path), false);

  // A restart that did not happen within a day is not brought back later, nor one from the future.
  await saveRestartRestore({ chatId: CHAT, text: "old" }, { path, now: NOW });
  assert.equal(takeRestartRestore({ path, now: NOW + RESTORE_MAX_AGE_MS + 1 }), null);
  assert.equal(existsSync(path), false, "a stale one is removed too");
  await saveRestartRestore({ chatId: CHAT, text: "later" }, { path, now: NOW + 10 * 60_000 });
  assert.equal(takeRestartRestore({ path, now: NOW }), null);

  // What a damaged or forged file holds is never handed to the window.
  for (const bad of ["{not json", "[]", JSON.stringify({ chatId: "x", text: "", at: NOW }), JSON.stringify({ chatId: CHAT, text: "x" })]) {
    writeFileSync(path, bad);
    assert.equal(takeRestartRestore({ path, now: NOW }), null, bad);
    assert.equal(existsSync(path), false, bad);
  }
});

test("Restart waits for working chats and scheduled runs, including bots", () => {
  assert.equal(restartWaitsMessage(0, false), null);
  assert.match(restartWaitsMessage(0, true), /scheduled task is running/);
  assert.match(restartWaitsMessage(1, true), /scheduled task and other work/);
  assert.equal(restartWaitsMessage(1), "One task is still in progress. Finish or stop all work before restarting.");
  assert.equal(restartWaitsMessage(3), "3 tasks are still in progress. Finish or stop all work before restarting.");
});

test("a capped draft keeps whole characters in both restart copies", () => {
  for (const room of [0, 1, 2, 3]) {
    const saved = new Map();
    const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
    const prefix = "a".repeat(MAX_RESTORE_TEXT - room);
    const handed = saveInWindow({ chatId: CHAT, text: prefix + "🌟字!" }, storage, NOW);
    const expected = prefix + ["", "", "🌟", "🌟字"][room];
    for (const draft of [handed, restoreToApply(null, storage, NOW)]) {
      assert.equal(draft.text.isWellFormed(), true);
      assert.ok(draft.text === expected);
    }
  }
});

test("the window hands main the restore, and the next window prefers main's and clears its own", () => {
  const saved = new Map();
  const storage = { getItem: (key) => (saved.has(key) ? saved.get(key) : null), setItem: (key, value) => saved.set(key, value) };
  assert.deepEqual(saveInWindow({ chatId: CHAT, text: "draft" }, storage, NOW), { chatId: CHAT, text: "draft" });
  assert.equal(saveInWindow({ chatId: null, text: "draft" }, storage, NOW), null, "no chat open: nothing to hand over");
  // Main's copy wins; the window's own is taken so it never comes back later.
  assert.deepEqual(restoreToApply({ chatId: "chat-00000000000b", text: "from main" }, storage, NOW + 1000), { chatId: "chat-00000000000b", text: "from main" });
  assert.equal(saved.get(RESTART_RESTORE_KEY), "");
  // A restart from a release before #998 hands nothing to main: the window's own copy is used.
  saveInWindow({ chatId: CHAT, text: "draft" }, storage, NOW);
  assert.deepEqual(restoreToApply(null, storage, NOW + 1000), { chatId: CHAT, text: "draft" });
  assert.equal(restoreToApply(null, storage, NOW + 2000), null);
});

test("Restart and Try again keep the destination and require review of missing files, even without text", async () => {
  const saved = new Map();
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const file = { id: "temporary", name: "notes.pdf" };
  const nearLimit = "x".repeat(MAX_RESTORE_TEXT - 1);
  for (const channel of ["update-restart", "update-retry"]) {
    const check = value => checkArguments(methodForChannel(channel), [value])[0];
    for (const [draft, result] of [
      [{ text: "Read", mode: "queue", attachments: [file] }, { text: "Read", mode: "queue", review: "files" }],
      [{ text: nearLimit + "🌟", mode: "queue", attachments: [file] }, { text: nearLimit, mode: "queue", review: "files" }],
      [{ text: "Ask", mode: "side" }, { text: "Ask", mode: "side" }],
      [{ text: "", mode: "update", attachments: [file] }, { text: "", review: "files" }],
      [{ text: "", mode: null, staging: { queueEmptyDraft: true, ready: Promise.resolve([file]) } },
        { text: "", mode: "queue", review: "files" }],
      [{ text: "Pending", mode: null, staging: { queueEmptyDraft: true, ready: Promise.resolve([file]) } },
        { text: "Pending", review: "files" }],
      [{ text: "Pending", mode: "queue", staging: { queueEmptyDraft: false, ready: Promise.resolve([file]) } },
        { text: "Pending", mode: "queue", review: "files" }],
      [{ text: "No destination chosen", mode: null, addressed: "new" }, { text: "No destination chosen" }],
      [{ text: "Follow up", choice: "previous-reply" }, { text: "Follow up", review: "destination" }],
      [{ text: "Update", addressed: "previous-turn" }, { text: "Update", review: "destination" }],
    ]) {
      const expected = { chatId: CHAT, ...result };
      const handed = saveInWindow({ chatId: CHAT, ...draft }, storage, NOW);
      assert.deepEqual(handed, expected);
      assert.deepEqual(JSON.parse(saved.get(RESTART_RESTORE_KEY)), { ...expected, at: NOW });
      assert.deepEqual(restoreToApply(null, storage, NOW), expected, "storage fallback");
      assert.equal(restoreToApply(null, storage, NOW), null);
      // Preload and main both shape the argument. No staged ID, file name or other field crosses.
      const checked = check(check({ ...handed, attachments: [file], extra: true }));
      assert.deepEqual(checked, expected);
      const path = join(fixture, channel + ".json");
      assert.equal(await saveRestartRestore(checked, { path, now: NOW }), true);
      saveInWindow({ chatId: CHAT, text: "stale copy" }, storage, NOW);
      const restored = restoreToApply(takeRestartRestore({ path, now: NOW }), storage, NOW);
      assert.deepEqual(restored, expected);
      assert.equal(restoreToApply(takeRestartRestore({ path, now: NOW }), storage, NOW), null);
      let store = receiveEvents(createStore(), [{ type: "chats:status", activeChatId: CHAT, chats: [{ id: CHAT }] }]);
      store = unsentInput(store, CHAT, restored.text, 123, [], restored);
      store = hydrate(store, CHAT, { seq: 0, events: [] });
      const pending = pendingRestore(store.chats[CHAT]);
      assert.deepEqual(pending, { ...result, nonce: 123, ifEmpty: true });
      assert.deepEqual(saveInWindow({ chatId: CHAT, ...pending }, storage, NOW), expected, "another restart still requires review");
    }
  }
});

for (const timing of ["before", "after"]) {
  test(`a follow-up returned ${timing} the snapshot leaves a file-only restart draft awaiting review`, () => {
    const initial = receiveEvents(createStore(), [{ type: "chats:status", activeChatId: CHAT, chats: [{ id: CHAT }] }]);
    const review = { mode: "queue", review: "files" };
    const restore = store => unsentInput(store, CHAT, "", 99, [], review);
    const load = store => hydrate(store, CHAT, { seq: 0, events: [] });
    const cancel = store => receiveEvents(store, [
      { type: "follow-up", chatId: CHAT, seq: 1, status: "queued", text: "Check the dates" },
      { type: "follow-up", chatId: CHAT, seq: 2, status: "cancelled" },
    ]);
    const store = timing === "before" ? load(cancel(restore(initial))) : cancel(restore(load(initial)));
    const chat = store.chats[CHAT];
    assert.deepEqual(pendingRestore(chat), { ...review, text: "", nonce: 99, ifEmpty: true });
    assert.deepEqual(chat.failedSends.map(item => [item.kind, item.text]), [["update", "Check the dates"]]);
  });
}

// main.js needs Electron: the order it does things in is checked in its source.
const main = source("src/desktop/main.js");
const between = (start, end) => main.slice(main.indexOf(start), main.indexOf(end, main.indexOf(start)));

test("Restart and Try again wait while a chat works, and hand main the restore", () => {
  const gate = between("function restartFromWindow(scheduler, restore, start) {", "\n}\n");
  assert.match(gate, /const wait = restartWaitsMessage\(chats\.runningTasks\(\)\.length, scheduler\.runInFlight\);\n\s+if \(wait\) throw new Error\(wait\);/);
  assert.ok(gate.indexOf("throw") < gate.indexOf("start()"), "refused before anything restarts");
  assert.match(main, /handle\('update-restart', restore => restartFromWindow\(scheduler, restore, \(\) => updates\.restart\(\)\)\);/);
  assert.match(main, /handle\('update-retry', restore => restartFromWindow\(scheduler, restore, \(\) => updates\.retryRelease\(\)\)\);/);
  // The restore is written before the window closes.
  const restart = between("function restartIntoUpdate(scheduler) {", "\n}\n");
  assert.match(restart, /scheduler\.stop\(\);[\s\S]+saveRestartRestore/);
  assert.match(restart, /saveRestartRestore\(restore\)\.catch\(.*\)\.finally\(close\);/);
});

test("the next window gets the restore once, from ready(), for a chat that is open", () => {
  assert.match(main, /return \{ activeChatId, restore: restoreAfterRestart\(\) \};/);
  const once = between("function restoreAfterRestart() {", "\n}\n");
  assert.match(once, /if \(restoreTaken\) return null;\n\s+restoreTaken = true;\n\s+const restore = takeRestartRestore\(\);/);
  assert.match(once, /chats\.list\(\)\.chats\.some\(item => item\.id === restore\.chatId\)/);
  const app = source("src/desktop/renderer/App.jsx");
  assert.match(app, /const \{ activeChatId, restore: handed \} = await api\.ready\(\);/);
  assert.match(app, /const restore = restoreToApply\(handed\);/);
  assert.match(app, /return saveRestartRestore\(\{ \.\.\.handlers\.savedDraft\(chatId\), chatId \}\);/);
  assert.match(app, /handlers\.restoreUnsent\(restore\)/);
  assert.match(app, /beforeRestart: prepareRestart/);
  // The sidebar, fallback and Settings use the same actions (update-line.test.js).
  assert.equal(app.match(/(?:update=\{update\}|\{\.\.\.update\})/g)?.length, 3);
});

test("the window's storage is flushed before the new release starts", () => {
  const start = between("function startNewWindow() {", "\n}\n");
  const flush = start.indexOf("session.defaultSession.flushStorageData();");
  assert.ok(flush > start.indexOf("if (!relaunchPending()) return;") && flush < start.indexOf("spawn("), "after the check, before the spawn");
});

test("a background restart waits for chats, the scheduler and the tray claim before launching once", async () => {
  const background = between("const continueInBackground = ", "window.on('close', event => {");
  for (const last of ["chats", "scheduler", "tray"]) {
    const events = [], idle = Promise.withResolvers(), tray = Promise.withResolvers();
    const done = { scheduler: idle.resolve, tray: tray.resolve };
    const close = runInNewContext(background + "\ncontinueInBackground", {
      inBackground: false, scheduler: { stop() {}, idle: () => idle.promise },
      chats: { drain: ({ onDone }) => { done.chats = onDone; return 1; } },
      app: { releaseSingleInstanceLock: () => assert.fail("released before startNewWindow"), quit: () => events.push("quit") },
      // Its sign-ins may have to be cleared first (#1607), which takes a moment.
      browser: { continueWithoutWindow() {}, quit: async () => { await null; events.push("browser"); } },
      artifacts: { dispose: () => events.push("artifacts") }, window: { destroy() {} }, recordDiagnostic() {},
      startNewWindow: () => events.push("restart"), handOverScheduler: () => assert.fail("two schedulers"),
    });
    close({ relaunching: true, trayClosed: tray.promise });
    for (const name of Object.keys(done)) if (name !== last) done[name]();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, [], `still waiting for ${last}`);
    done[last]();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ["browser", "artifacts", "restart", "quit"]);
  }
});
