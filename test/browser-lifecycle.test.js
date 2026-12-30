// The browser manager's waits (src/desktop/browser-view.js) end when the
// call is stopped or its tab goes: an operation queued behind a tab that is
// loading again, and wait_for download in a tab that closes.
// Runs on the stand-in for Electron (test/helpers/browser-stand-in.js).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { fixtureHome, spyOnFs } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("browser-lifecycle");

const { createBrowserManager, contentsOf, holdNextLoad, settle, skip, StandInWindow } = await standInBrowser();

test("recreating the browser keeps profile ownership until exit without accumulating cleanup listeners", { skip }, async () => {
  const { profileOwnerPath } = await import("../src/browser/profile-owner.js");
  const paths = ["one", "one", "two", "three"].map(name => join(fixture, name));
  let afterFirst, disposed = 0;
  for (const profilePath of paths) {
    const browser = createBrowserManager({ profilePath, screenshots: { prune() {}, dispose() { disposed++; } } });
    try { browser.user.open(""); }
    finally { browser.dispose(); browser.dispose(); }
    assert.equal(existsSync(profileOwnerPath(profilePath)), true, "Chromium still holds the profile after the manager closes");
    afterFirst ??= process.listenerCount("exit");
    assert.equal(process.listenerCount("exit"), afterFirst);
  }
  assert.equal(disposed, paths.length);
});

test("access denied to a browser profile lock is not reported as another window", { skip }, t => {
  const profilePath = join(fixture, "access-denied");
  const browser = createBrowserManager({ profilePath });
  t.after(() => browser.dispose());
  const write = writeFileSync;
  const { spy, restore } = spyOnFs(t, "writeFileSync");
  try {
    spy.mock.mockImplementation((path, ...args) => {
      if (path === `${profilePath}.owner.lock`) throw Object.assign(new Error("private path"), { code: "EPERM" });
      return write(path, ...args);
    });
    assert.throws(() => browser.user.open(""), error => {
      assert.match(error.message, /access.*browser profile/i);
      assert.doesNotMatch(error.message, /private path|another Gizmo|background/i);
      return true;
    });
    assert.equal(existsSync(`${profilePath}.owner`), false);
  } finally { restore(); }
  assert.ok(browser.user.open(""), "the same window can retry after access is restored");
});

test("only the attached window keeps the browser's placement listeners", { skip }, () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "window-listeners") });
  const first = new StandInWindow(), second = new StandInWindow();
  try {
    browser.attachWindow(first);
    browser.attachWindow(second);
    assert.equal(second.listenerCount("show"), 1);
    assert.deepEqual(first.eventNames(), []);
  } finally { browser.dispose(); }
  assert.deepEqual(second.eventNames(), []);
});

test("exiting without disposing a manager releases held profiles and its screenshots", { skip }, async () => {
  const { profileOwnerPath } = await import("../src/browser/profile-owner.js");
  const profile = join(fixture, "exit-profile"), saved = join(fixture, "exit-screenshot");
  const code = `
    import { writeFileSync, unlinkSync, existsSync } from "node:fs";
    import { standInBrowser } from ${JSON.stringify(new URL("./helpers/browser-stand-in.js", import.meta.url).href)};
    import { profileOwnerPath } from ${JSON.stringify(new URL("../src/browser/profile-owner.js", import.meta.url).href)};
    const [profilePath, saved] = process.argv.slice(1);
    const { createBrowserManager } = await standInBrowser();
    const browser = createBrowserManager({ profilePath, screenshots: { dispose: () => unlinkSync(saved) } });
    browser.user.open("");
    if (!existsSync(profileOwnerPath(profilePath))) throw new Error("Missing profile claim");
    writeFileSync(saved, "fixture");
  `;
  const guard = new URL("./helpers/machine-guard.js", import.meta.url).href;
  const child = spawnSync(process.execPath, [`--import=${guard}`, "--input-type=module", "-e", code, profile, saved],
    { encoding: "utf8", timeout: 10_000, windowsHide: true });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.equal(existsSync(profileOwnerPath(profile)), false);
  assert.equal(existsSync(saved), false);
});

// Date.now() moved on by ms while work runs.
async function later(ms, work) {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  try { return await work(); } finally { Date.now = realNow; }
}

// The promise's outcome, or "pending" when it has none within ms.
function within(promise, ms) {
  let timer;
  const limit = new Promise(resolve => { timer = setTimeout(resolve, ms, "pending"); });
  return Promise.race([promise.then((value) => ({ value }), (error) => ({ error })), limit]).finally(() => clearTimeout(timer));
}

test("a second show cannot displace a hand-off still waiting for an answer", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "overlap"), handoffLimitMs: 500 });
  try {
    const tab = (await browser.run("open", { url: "https://handoff.example/" }, {})).tab;
    const first = browser.run("show", { tab, reason: "Sign in", wait: true });
    const second = browser.run("show", { tab, reason: "View the page", wait: false });
    assert.equal((await second).not_executed, true);
    assert.equal(browser.user.handoff(tab, true), true);
    assert.equal((await within(first, 1_000)).value?.handed_back, true);
  } finally { browser.dispose(); }
});

test("a stop while checking for a take-over prevents closing the tab", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "stop-close") });
  try {
    const tab = (await browser.run("open", { url: "https://stop.example/" }, {})).tab;
    const controller = new AbortController();
    const close = browser.run("close_tab", { tab }, { signal: controller.signal });
    controller.abort(new Error("stopped"));
    await assert.rejects(close, /stopped/);
    assert.deepEqual((await browser.run("tabs", {})).tabs.map(item => item.tab), [tab]);
  } finally { browser.dispose(); }
});

test("a stopped operation does not keep waiting for its tab's page to load again", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "queued-cancel"), maxLoadedTabs: 1 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tab = (await browser.run("open", { url: "https://queued.example/" }, a)).tab;
    await later(1_000, () => browser.run("open", { url: "https://other.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    // The page loads again for the operation, and that load never ends.
    const loading = holdNextLoad("https://queued.example/");
    const controller = new AbortController();
    const pressed = later(2_000, () => browser.run("press", { tab, key: "Enter" }, { ...a, signal: controller.signal }));
    await loading;
    controller.abort(new Error("stopped"));
    const outcome = await within(pressed, 1_000);
    assert.notEqual(outcome, "pending", "the stopped call still waits for the load");
    assert.match(outcome.error?.message ?? "", /stopped/);
  } finally { browser.dispose(); }
});

for (const end of ["close", "dispose", "window"]) {
  test(`show stops waiting for a stalled reload on ${end}`, { skip }, async () => {
    const browser = createBrowserManager({ profilePath: join(fixture, `reload-${end}`), maxLoadedTabs: 1 });
    try {
      const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
      const url = "https://reloading.example/";
      const tab = (await browser.run("open", { url }, a)).tab;
      await later(1_000, () => browser.run("open", { url: "https://elsewhere.example/" }, b));
      const loading = holdNextLoad(url);
      const showing = later(2_000, () => browser.run("show", { tab, wait: true, reason: "Sign in" }, a));
      await loading;
      const work = end === "window" ? null : browser.run("press", { tab, key: "Enter" }, a);
      if (end === "close") await browser.run("close_tab", { tab }, a);
      if (end === "dispose") browser.dispose();
      if (end === "window") browser.continueWithoutWindow();
      const outcome = await within(showing, 1_000);
      assert.notEqual(outcome, "pending");
      assert.equal(outcome.value.not_executed, true);
      assert.equal(outcome.value[end === "window" ? "window_closed" : "tab_closed"], true);
      if (work) assert.equal((await within(work, 1_000)).value?.tab_closed, true);
    } finally { browser.dispose(); }
  });
}

test("operations stay one at a time in a tab when a waiting one is stopped", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "queued-order") });
  try {
    const tab = (await browser.run("open", { url: "https://order.example/" }, {})).tab;
    const page = contentsOf("https://order.example/");
    const pressed = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
    const order = [];
    page.onCommand = async (method, params) => {
      if (method !== "Input.dispatchKeyEvent") return {};
      order.push(params.key);
      if (order.length === 1) {
        pressed.resolve();
        await releaseFirst.promise;
      }
      return {};
    };
    const first = browser.run("press", { tab, key: "a" }, {});
    assert.notEqual(await within(pressed.promise, 1_000), "pending", "the first press reached the page");
    const controller = new AbortController();
    const second = browser.run("press", { tab, key: "b" }, { signal: controller.signal });
    const third = browser.run("press", { tab, key: "c" }, {});
    controller.abort(new Error("stopped"));
    const stopped = await within(second, 1_000);
    assert.notEqual(stopped, "pending", "the stopped press waits for the one before it");
    assert.match(stopped.error?.message ?? "", /stopped/);
    await settle(5);
    assert.deepEqual(order, ["a"], "the third press waits for the first, not for the stopped second");
    releaseFirst.resolve();
    assert.equal((await first).ok, true);
    assert.equal((await third).ok, true);
    assert.deepEqual(order, ["a", "a", "c", "c"], "the stopped press sent nothing");
  } finally { browser.dispose(); }
});

test("wait_for download ends when its tab closes, and does not read the page that went", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-closed") });
  try {
    const tab = (await browser.run("open", { url: "https://closing.example/" }, {})).tab;
    const page = contentsOf("https://closing.example/");
    // As Electron's: a destroyed page answers nothing.
    const getURL = page.getURL.bind(page), getTitle = page.getTitle.bind(page);
    page.getURL = () => { if (page.destroyed) throw new TypeError("Object has been destroyed"); return getURL(); };
    page.getTitle = () => { if (page.destroyed) throw new TypeError("Object has been destroyed"); return getTitle(); };
    const waiting = browser.run("wait_for", { tab, download: true, timeout_ms: 3_000 }, {});
    await wait(50);
    page.close();
    const outcome = await within(waiting, 1_000);
    assert.notEqual(outcome, "pending", "the wait goes on after its tab closed");
    assert.equal(outcome.error, undefined, String(outcome.error));
    assert.equal(outcome.value.tab_closed, true, JSON.stringify(outcome.value));
    assert.equal(outcome.value.error, undefined, JSON.stringify(outcome.value));
  } finally { browser.dispose(); }
});

test("closing a tab ends the wait for a navigation even when Chromium never finishes the load", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "closed-load") });
  const controller = new AbortController();
  try {
    const url = "https://navigating.example/";
    const started = holdNextLoad(url);
    const opening = browser.run("open", { url }, { signal: controller.signal });
    await started;
    contentsOf(url).close();
    const outcome = await within(opening, 1_000);
    assert.equal(outcome.value?.tab_closed, true);
  } finally { controller.abort(); browser.dispose(); }
});

test("Stop in the panel releases operations queued behind a stalled restore", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "stop-restore"), maxLoadedTabs: 1 });
  try {
    const url = "https://restored.example/";
    browser.showChat("first");
    const tab = browser.user.open(url);
    await settle(2);
    browser.showChat("other");
    browser.user.open("");
    const loading = holdNextLoad(url);
    browser.showChat("first");
    browser.user.activate(tab);
    await loading;
    const showing = browser.run("show", { tab }, { chat: "first" });
    browser.user.stop(tab);
    assert.equal((await within(showing, 1_000)).value?.ok, true);
  } finally { browser.dispose(); }
});

// A page that answers its setup but never a page-agent call with `busy` in it
// (a page whose own scripts keep it busy).
function busyPage(busy, onWait) {
  return {
    debugger: {
      on() {}, isAttached: () => true, attach() {}, detach() {},
      sendCommand: async (method, params) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "Runtime.evaluate" && params?.contextId && params.expression.includes(`"method":"${busy}"`)) return onWait();
        return { result: { value: { result: {}, nextRef: 1 } } };
      },
    },
    isDestroyed: () => false, isLoadingMainFrame: () => false, getURL: () => "https://busy.example/", getTitle: () => "Busy",
    capturePage: async () => ({ isEmpty: () => false }),
  };
}

test("wait_for respects a short time limit even when the page never answers a poll", async () => {
  const { createPageDriver } = await import("../src/desktop/browser-driver.js");
  const page = Promise.withResolvers();
  const driver = createPageDriver(busyPage("waitState", () => page.promise));
  const outcome = await within(driver.run("wait_for", { text: "Done", timeout_ms: 50 }), 1_000);
  page.reject(new Error("late page error"));
  assert.equal(outcome.value?.timed_out, true);
  assert.equal(outcome.value.satisfied, false);
});

test("a short wait_for can still observe a change after its first poll", async () => {
  const { createPageDriver } = await import("../src/desktop/browser-driver.js");
  let polls = 0;
  const driver = createPageDriver(busyPage("waitState", () => ({ result: { value: { result: { found: ++polls > 1 }, nextRef: 1 } } })));
  const result = await driver.run("wait_for", { text: "Done", timeout_ms: 200 });
  assert.equal(result.satisfied, true);
});

test("a stopped wait_for ends at once, also while the page does not answer", async () => {
  const { createPageDriver } = await import("../src/desktop/browser-driver.js");
  const waitingForPage = Promise.withResolvers();
  const page = Promise.withResolvers();
  const driver = createPageDriver(busyPage("waitState", () => { waitingForPage.resolve(); return page.promise; }));
  const controller = new AbortController();
  const waiting = driver.run("wait_for", { text: "Done", timeout_ms: 15_000 }, controller.signal);
  await waitingForPage.promise;
  controller.abort(new Error("stopped"));
  const outcome = await within(waiting, 1_000);
  page.reject(new Error("late page error"));
  assert.notEqual(outcome, "pending", "the stopped wait still waits for the page's answer");
  assert.match(outcome.error?.message ?? "", /stopped/);
});

test("disposing a busy page releases an outstanding read before its command timeout", async () => {
  const { createPageDriver } = await import("../src/desktop/browser-driver.js");
  const started = Promise.withResolvers(), page = Promise.withResolvers();
  const driver = createPageDriver(busyPage("read", () => { started.resolve(); return page.promise; }));
  const read = driver.run("read", {});
  await started.promise;
  driver.dispose();
  const outcome = await within(read, 1_000);
  page.reject(new Error("late page error"));
  assert.equal(outcome.value?.tab_closed, true);
  assert.equal(outcome.value?.not_executed, true);
});
