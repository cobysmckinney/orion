// Gizmo's browser manager (src/desktop/browser-view.js): which tabs, windows
// and downloads belong to whom, and tabs that end without being closed here.
// The manager runs on a stand-in for Electron, just enough for its tabs to
// exist; pages themselves are exercised in the real app by test/desktop-smoke.js.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("browser-tabs");

const { createBrowserManager, StandInWindow, contentsOf, created, removed, holdNextLoad, app, sessionEvents, settle, skip } = await standInBrowser();
const tabCount = (browser) => browser.view().tabs.length;
const panel = { x: 0, y: 0, width: 500, height: 300 };

// What a page's window.open gets, for the window Electron would create.
async function pageOpens(contents, url) {
  const answer = contents.openHandler({ url });
  assert.equal(answer.action, "allow");
  const opened = answer.createWindow({});
  await settle(2);
  return opened;
}

// Date.now() moved on by ms while work runs.
async function later(ms, work) {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  try { return await work(); } finally { Date.now = realNow; }
}

test("closing a tab before its first document is ready cancels pending navigation", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-early-close") });
  try {
    const first = browser.user.open("https://early.example/");
    browser.user.close(first);
    const second = browser.user.open("");
    const page = created.at(-1);
    const finish = page.close.bind(page);
    page.close = () => {}; // The tab closes before Chromium finishes destroying the page.
    browser.user.navigate(second, "https://late.example/");
    browser.user.close(second);
    await settle(2);
    finish();
    assert.equal(page.getURL(), "about:blank");
    assert.equal(tabCount(browser), 0);
  } finally { browser.dispose(); }
});

test("Reopen keeps a pending address even if the first attempt hits the loaded tab limit", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-early-reopen"), maxLoadedTabs: 1 });
  try {
    browser.user.close(browser.user.open("https://reopen.example/"));
    const blank = browser.user.open("");
    assert.throws(() => browser.user.reopen(), /Close a tab first/);
    browser.user.close(blank);
    assert.ok(browser.user.reopen());
    await settle(2);
    assert.equal(browser.view().tabs[0].url, "https://reopen.example/");
    assert.equal(browser.user.reopen(), null);
  } finally { browser.dispose(); }
});

test("Stop cancels even a navigation still waiting for its first document", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-early-stop") });
  try {
    const tab = browser.user.open("https://stopped.example/");
    browser.user.stop(tab);
    await settle(2);
    assert.equal(browser.view().tabs[0].url, "about:blank");
    assert.equal(browser.view().tabs[0].loading, false);
    browser.user.navigate(tab, "https://later.example/");
    await settle();
    assert.equal(browser.view().tabs[0].url, "https://later.example/");
  } finally { browser.dispose(); }
});

test("unloading a tab before its first document is ready keeps its address for the right chat", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-early-unload"), maxLoadedTabs: 1 });
  try {
    browser.showChat("chat-aaaaaaaaaaaa");
    const first = browser.user.open("https://early.example/");
    const page = created.at(-1);
    browser.showChat("chat-bbbbbbbbbbbb");
    const other = browser.user.open("https://other.example/");
    await settle(2);
    assert.equal(page.isDestroyed(), true);
    assert.deepEqual(browser.waitingChats(), [], "neither tab has to be waiting");
    assert.equal(browser.hasTabs("chat-aaaaaaaaaaaa"), true, "an unloaded tab still belongs to its chat");
    assert.equal(browser.hasTabs("chat-bbbbbbbbbbbb"), true);
    assert.equal(browser.hasTabs("chat-cccccccccccc"), false);
    assert.equal(downloadFrom(page, "late.csv").prevented, true);
    browser.showChat("chat-aaaaaaaaaaaa");
    browser.user.activate(first);
    await settle(2);
    assert.equal(browser.view().tabs[0].unloaded, false);
    assert.equal(browser.view().tabs[0].url, "https://early.example/");
    browser.showChat("chat-bbbbbbbbbbbb");
    await settle(2);
    browser.endChat("chat-aaaaaaaaaaaa");
    assert.equal(browser.hasTabs("chat-aaaaaaaaaaaa"), false);
    assert.equal(browser.hasTabs("chat-bbbbbbbbbbbb"), true);
    assert.equal(browser.view().activeTabId, other);
    assert.equal(browser.view().tabs[0].url, "https://other.example/");
  } finally { browser.dispose(); }
});

test("a window a run's page opens long after its last action is still the run's (#515)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-515") });
  try {
    const userTab = browser.user.open("https://news.example/");
    await settle(2);
    const run = "run-515";
    const opened = await browser.run("open", { url: "https://sso.example/start" }, { run });
    assert.equal(opened.ok, true);
    // A slow sign-in popup, well after the run's last action.
    const popup = await later(60_000, () => pageOpens(contentsOf("https://sso.example/start"), "https://sso.example/popup"));
    const popupTab = (await browser.run("tabs", {}, { run })).tabs.find((tab) => tab.tab !== opened.tab);
    assert.ok(popupTab, "the run sees the popup");
    assert.equal(popupTab.opened_by, "Gizmo");
    assert.equal(browser.view().activeTabId, userTab, "the popup does not take the user's panel");
    assert.deepEqual((await browser.run("tabs", {})).tabs.map((tab) => tab.tab), [userTab], "the chats do not see the run's tabs");
    browser.endRun(run);
    assert.equal(popup.isDestroyed(), true, "it closes with the run");
    assert.equal(tabCount(browser), 1);
    // The user's own tab: what its page opens long after Gizmo acted there is the user's.
    await browser.run("press", { tab: userTab, key: "Tab" }, {});
    await later(60_000, () => pageOpens(contentsOf("https://news.example/"), "https://news.example/story"));
    const story = (await browser.run("tabs", {})).tabs.find((tab) => tab.tab !== userTab);
    assert.equal(story?.opened_by, "the user");
  } finally { browser.dispose(); }
});

// A download as Electron's will-download hands it over.
function downloadFrom(contents, name, overrides = {}) {
  const item = Object.assign(new EventEmitter(), {
    getFilename: () => name, getTotalBytes: () => 10, getReceivedBytes: () => 10, setSavePath(path) { this.path = path; },
    cancels: 0, cancel() { this.cancels++; this.emit("done", {}, "cancelled"); },
    ...overrides,
  });
  sessionEvents.emit("will-download", { preventDefault() { item.prevented = true; } }, item, contents);
  return item;
}

test("reload, back and forward report main-frame load failures, even after a delay", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "history-failure") });
  try {
    const url = "https://history.example/current";
    const { tab } = await browser.run("open", { url });
    const page = contentsOf(url);
    await page.loadURL("https://history.example/next");
    await page.loadURL("https://history.example/last");
    const history = page.navigationHistory;
    history.goToIndex(2);
    const fail = () => {
      page.emit("did-start-navigation", { isMainFrame: true, url });
      setTimeout(() => page.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", url, true), 240);
    };
    page.reload = history.goBack = history.goForward = fail;
    for (const operation of ["reload", "back", "forward"]) {
      const result = await browser.run(operation, { tab, snapshot: true }, { signal: AbortSignal.timeout(2_000) });
      assert.equal(result.ok, undefined, operation);
      assert.match(result.error, /ERR_NAME_NOT_RESOLVED/);
      assert.equal(result.page, undefined);
      assert.equal(result.page_note, undefined);
      assert.equal(browser.view().tabs[0].failed.error, "ERR_NAME_NOT_RESOLVED");
    }
    history.goBack = () => page.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", url, true);
    const aborted = await browser.run("back", { tab, snapshot: true }, { signal: AbortSignal.timeout(1_000) });
    assert.match(aborted.error, /ERR_ABORTED/);
    assert.equal(aborted.outcome_unknown, true);
    assert.equal(aborted.page, undefined);
    // A failed subframe and the previous attempt's error do not block a
    // later, confirmed history traversal within the same document.
    history.goForward = () => {
      page.emit("did-start-navigation", { isMainFrame: true, url });
      page.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", url, false);
      page.url += "#result";
      page.emit("did-navigate-in-page", {}, page.url, true);
    };
    const next = await browser.run("forward", { tab }, { signal: AbortSignal.timeout(1_000) });
    assert.deepEqual([next.ok, next.navigated, next.url], [true, true, page.url]);
  } finally { browser.dispose(); }
});

for (const operation of ["navigate", "reload"]) {
  test(`an outgoing document's history change cannot confirm a pending ${operation}`, { skip }, async t => {
    const browser = createBrowserManager({ profilePath: join(fixture, `old-history-${operation}`) });
    t.after(() => browser.dispose());
    const old = "https://previous.example/current";
    const { tab } = await browser.run("open", { url: old });
    const page = contentsOf(old);
    const target = operation === "navigate" ? "https://new.example/" : old;
    const started = Promise.withResolvers(), loading = Promise.withResolvers();
    const address = operation === "navigate" ? { url: target } : {};
    page.loadURL = page.reload = () => {
      page.emit("did-start-navigation", { isMainFrame: true, url: target });
      page.url = old + "#progress";
      page.emit("did-navigate-in-page", {}, page.url, true);
      started.resolve();
      if (operation === "navigate") return loading.promise;
    };
    const pending = browser.run(operation, { tab, ...address, snapshot: true }, { signal: AbortSignal.timeout(2_000) });
    await started.promise;
    // Allow the old page's ordinary settling delay to pass before the
    // pending main-frame load fails. It must never supply an outline.
    await wait(250);
    page.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", target, true);
    if (operation === "navigate") loading.reject(Object.assign(new Error("offline"), { code: "ERR_NAME_NOT_RESOLVED" }));
    const result = await pending;
    assert.equal(result.ok, undefined);
    assert.match(result.error, /ERR_NAME_NOT_RESOLVED/);
    assert.equal(result.page, undefined);
    assert.equal(result.page_note, undefined);
    assert.equal(browser.view().tabs[0].failed.url, target);
  });
}

test("a stopped load's late commit cannot complete a later navigation", { skip }, async t => {
  const browser = createBrowserManager({ profilePath: join(fixture, "late-navigation") });
  t.after(() => browser.dispose());
  const { tab } = await browser.run("open", { url: "https://steps.example/" });
  const navigate = url => browser.run("navigate", { tab, url, snapshot: true }, { signal: AbortSignal.timeout(2_000) });
  const first = "https://steps.example/first", second = "https://steps.example/second";
  const starting = holdNextLoad(first);
  const stopped = navigate(first);
  const old = await starting;
  browser.user.stop(tab);
  assert.match((await stopped).error, /stopped/i);
  const next = holdNextLoad(second);
  const pending = navigate(second);
  const current = await next;
  old.resolve();
  await wait(250);
  current.reject(Object.assign(new Error("offline"), { code: "ERR_NAME_NOT_RESOLVED" }));
  const result = await pending;
  assert.equal(result.ok, undefined);
  assert.match(result.error, /ERR_NAME_NOT_RESOLVED/);
  assert.equal(result.page, undefined);
  assert.equal(result.page_note, undefined);
});

test("an explicit fragment navigation can still finish through its own load promise", { skip }, async t => {
  const browser = createBrowserManager({ profilePath: join(fixture, "fragment-load") });
  t.after(() => browser.dispose());
  const url = "https://fragment.example/";
  const { tab } = await browser.run("open", { url });
  const page = contentsOf(url);
  page.loadURL = async target => {
    page.url = target;
    page.emit("did-navigate-in-page", {}, target, true);
  };
  const result = await browser.run("navigate", { tab, url: url + "#details" }, { signal: AbortSignal.timeout(1_000) });
  assert.equal(result.ok && result.url, url + "#details");
});

test("panel Stop ends a pending navigation even when the load promise never answers", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "navigation-stop") });
  try {
    const url = "https://stop.example/start";
    const { tab } = await browser.run("open", { url });
    const page = contentsOf(url);
    const started = Promise.withResolvers(), loading = Promise.withResolvers();
    page.loadURL = () => { started.resolve(); return loading.promise; };
    const pending = browser.run("navigate", { tab, url: "https://stop.example/slow", snapshot: true }, { signal: AbortSignal.timeout(1_500) });
    await started.promise;
    browser.user.stop(tab);
    const result = await pending;
    assert.equal(result.ok, undefined);
    assert.equal(result.page, undefined);
    assert.equal(result.url, url);
    assert.match(result.error, /stopped/i);
    // Neither the Stop nor a late result from the old operation applies to this one.
    page.reload = () => {
      loading.reject(Object.assign(new Error("late failure"), { code: "ERR_FAILED" }));
      setImmediate(() => page.emit("did-navigate", {}, url, 200));
    };
    assert.equal((await browser.run("reload", { tab }, { signal: AbortSignal.timeout(1_000) })).ok, true);

    // Stop can also come after commit, as the driver waits for loading to end.
    const settling = Promise.withResolvers();
    page.isLoadingMainFrame = () => { settling.resolve(); return true; };
    page.reload = () => page.emit("did-navigate", {}, url, 200);
    const reload = browser.run("reload", { tab, snapshot: true }, { signal: AbortSignal.timeout(1_500) });
    await settling.promise;
    browser.user.stop(tab);
    const stopped = await reload;
    assert.equal(stopped.ok, undefined);
    assert.match(stopped.error, /stopped/i);
    assert.equal(stopped.page, undefined);
  } finally { browser.dispose(); }
});

test("an abort succeeds only with a confirmed redirect or this tab's download", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "navigation-download") });
  try {
    const url = "https://export.example/start";
    const { tab } = await browser.run("open", { url });
    const page = contentsOf(url);
    const other = "https://other.example/";
    browser.user.open(other);
    await settle(3);
    const navigate = () => browser.run("navigate", { tab, url: "https://export.example/report", snapshot: true }, { signal: AbortSignal.timeout(1_500) });
    const abort = action => async () => {
      page.emit("did-fail-load", {}, -3, "ERR_ABORTED", url, true);
      setImmediate(action);
      throw Object.assign(new Error("aborted"), { code: "ERR_ABORTED" });
    };
    page.loadURL = abort(() => downloadFrom(contentsOf(other), "other.pdf").emit("done", {}, "completed"));
    const failed = await navigate();
    assert.equal(failed.ok, undefined);
    assert.equal(failed.outcome_unknown, true);
    assert.equal(failed.downloads, undefined);
    assert.match(failed.error, /ERR_ABORTED/);
    page.loadURL = abort(() => downloadFrom(page, "report.csv").emit("done", {}, "completed"));
    const downloaded = await navigate();
    assert.equal(downloaded.ok, true);
    assert.equal(downloaded.downloads[0].name, "report.csv");
    assert.match(downloaded.note, /download/i);
    assert.equal(downloaded.page, undefined);
    assert.equal(downloaded.page_note, undefined, "the previous document was never outlined");
    page.loadURL = abort(() => {
      page.url = "https://export.example/redirect";
      page.emit("did-navigate", {}, page.url, 200);
    });
    const redirected = await navigate();
    assert.deepEqual([redirected.ok, redirected.url], [true, "https://export.example/redirect"]);
  } finally { browser.dispose(); }
});

test("a folder switch waits only for downloads in the chosen chat and can abandon the wait", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "switch-folders") });
  try {
    browser.showChat("one");
    browser.user.open("https://one.example/");
    browser.showChat("two");
    browser.user.open("https://two.example/");
    await settle(2);
    const one = contentsOf("https://one.example/");
    const first = downloadFrom(one, "first.txt");
    const other = downloadFrom(contentsOf("https://two.example/"), "other.txt");
    assert.equal(browser.downloading("one"), true);
    const cancel = new AbortController();
    const abandoned = browser.waitForDownloads("one", cancel.signal);
    cancel.abort();
    await assert.rejects(abandoned, { name: "AbortError" });
    assert.equal(first.cancels, 0);
    assert.equal(first.listenerCount("done"), 1, "only the download's own completion handler remains");

    let finished = false;
    const waiting = browser.waitForDownloads("one").then(() => { finished = true; });
    const second = downloadFrom(one, "second.txt");
    first.emit("done", {}, "completed");
    await settle(2);
    assert.equal(finished, false, "include a later download in the same chat");
    second.emit("done", {}, "completed");
    await waiting;
    assert.equal(browser.downloading("one"), false);
    assert.equal(browser.downloading("two"), true);
    browser.endChat("one");
    assert.equal(other.cancels, 0);
    other.emit("done", {}, "completed");
  } finally { browser.dispose(); }
});

test("only downloads from the operation's own tab, or a tab it opened, are its own (#516)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-516") });
  try {
    const mine = (await browser.run("open", { url: "https://bank.example/" }, {})).tab;
    const users = browser.user.open("https://payroll.example/");
    await settle(2);
    const own = contentsOf("https://bank.example/");
    // The user's download in their own tab, while Gizmo presses a key in its tab.
    const once = (start) => { let started = false; return async (method) => { if (method === "Input.dispatchKeyEvent" && !started) { started = true; start(); } return {}; }; };
    own.onCommand = once(() => downloadFrom(contentsOf("https://payroll.example/"), "payslip.pdf"));
    const pressed = await browser.run("press", { tab: mine, key: "Enter" }, {});
    assert.equal(pressed.ok, true);
    assert.equal(pressed.downloads, undefined, "the user's download is not Gizmo's result");
    assert.equal(JSON.stringify(pressed).includes("payslip"), false);
    // A download from Gizmo's own tab is.
    own.onCommand = once(() => downloadFrom(own, "statement.pdf").emit("done", {}, "completed"));
    const second = await browser.run("press", { tab: mine, key: "Enter" }, {});
    assert.deepEqual(second.downloads.map((entry) => entry.name), ["statement.pdf"]);
    // wait_for download in Gizmo's tab does not wait on the user's download.
    const waited = await browser.run("wait_for", { tab: mine, download: true, timeout_ms: 300 }, {});
    assert.equal(waited.download.name, "statement.pdf");
    assert.ok(users);
  } finally { browser.dispose(); }
});

// Keep Enter in flight until finish() releases its DevTools reply. This
// puts each popup and will-download on a known side of each action (#1127).
function downloadRace(t, name, options = {}) {
  const browser = createBrowserManager({ profilePath: join(fixture, `download-${name}`), ...options });
  t.after(() => browser.dispose());
  const caller = { chat: "exports" };
  browser.showChat(caller.chat);
  const open = label => {
    const url = `https://${label}.example/`;
    const tab = browser.user.open(url);
    return { tab, contents: created.at(-1) };
  };
  const press = tab => browser.run("press", { tab, key: "Enter" }, caller);
  const wait = (tab, timeout_ms = 30) => browser.run("wait_for", { tab, download: true, timeout_ms }, caller);
  async function start({ tab, contents }) {
    const reached = Promise.withResolvers(), release = Promise.withResolvers();
    contents.onCommand = async (method, params) => {
      if (method === "Input.dispatchKeyEvent" && params.type === "keyDown") {
        reached.resolve();
        await release.promise;
      }
      return {};
    };
    const result = press(tab);
    assert.equal(await Promise.race([reached.promise, result]), undefined, "Enter reached the page");
    return () => { release.resolve(); return result; };
  }
  return { browser, caller, open, press, wait, start };
}

for (const first of ["opener", "other"]) {
  test(`only the action that opened a popup reports and waits for its PDF (${first} finishes first)`, { skip }, async t => {
    const { browser, open, wait, start } = downloadRace(t, first);
    const a = open("a"), b = open("b");
    const finishA = await start(a), finishB = await start(b);
    const popup = await pageOpens(a.contents, "https://a.example/report");
    const popupTab = browser.view().activeTabId;
    downloadFrom(popup, "report.pdf").emit("done", {}, "completed");
    let own, other;
    if (first === "opener") { own = await finishA(); other = await finishB(); }
    else { other = await finishB(); own = await finishA(); }
    assert.deepEqual(own.downloads.map(entry => entry.name), ["report.pdf"]);
    assert.match(own.downloads_note, /report.pdf.*extract_document/);
    assert.deepEqual(own.opened_tabs.map(entry => entry.tab), [popupTab]);
    assert.deepEqual([other.downloads, other.downloads_note, other.opened_tabs], [undefined, undefined, undefined]);
    const [mine, theirs] = await Promise.all([wait(a.tab), wait(b.tab)]);
    assert.deepEqual([mine.satisfied, mine.download.name], [true, "report.pdf"]);
    assert.deepEqual([theirs.timed_out, theirs.download], [true, undefined]);
  });
}

test("a new user tab's PDF stays in the chat list and out of both overlapping actions and waits", { skip }, async t => {
  const { browser, caller, open, wait, start } = downloadRace(t, "manual");
  const a = open("a"), b = open("b");
  const finishA = await start(a), finishB = await start(b);
  const manual = open("manual");
  await settle(2);
  downloadFrom(manual.contents, "private.pdf").emit("done", {}, "completed");
  for (const result of await Promise.all([finishA(), finishB()])) {
    assert.equal(result.ok, true);
    assert.deepEqual([result.downloads, result.downloads_note], [undefined, undefined]);
    assert.doesNotMatch(JSON.stringify(result), /private.pdf/);
  }
  for (const result of await Promise.all([wait(a.tab), wait(b.tab)])) {
    assert.deepEqual([result.timed_out, result.download], [true, undefined]);
  }
  const { downloads } = await browser.run("downloads", {}, caller);
  assert.deepEqual(downloads.map(entry => [entry.tab, entry.name]), [[manual.tab, "private.pdf"]]);
  assert.equal(browser.view().downloads[0].byAgent, false);
});

test("a popup download can start after both actions and finish while its opener waits", { skip }, async t => {
  const { browser, caller, open, wait, start } = downloadRace(t, "late");
  const a = open("a"), b = open("b");
  const finishA = await start(a), finishB = await start(b);
  const popup = await pageOpens(a.contents, "https://a.example/slow");
  const popupTab = browser.view().activeTabId;
  for (const result of await Promise.all([finishA(), finishB()])) assert.equal(result.downloads, undefined);
  const item = await later(60_000, () => downloadFrom(popup, "late.pdf"));
  const pending = await wait(a.tab);
  assert.deepEqual([pending.satisfied, pending.download?.state, pending.download?.path], [false, "progressing", undefined]);
  const mine = wait(a.tab, 150), theirs = wait(b.tab, 150);
  await settle(2);
  item.emit("done", {}, "completed");
  const result = await mine;
  assert.deepEqual([result.satisfied, result.download.name, result.download.path], [true, "late.pdf", item.path]);
  assert.equal((await theirs).timed_out, true);
  assert.equal((await wait(popupTab)).download.name, "late.pdf", "the actual source can also wait for its file");
  assert.equal((await browser.run("downloads", {}, caller)).downloads[0].tab, popupTab);
  assert.equal(browser.view().downloads[0].byAgent, true);
});

test("a queued action cannot collect a file that started before it ran", { skip }, async t => {
  const { open, wait, start, press } = downloadRace(t, "queued");
  const a = open("a");
  const finish = await start(a);
  const queued = press(a.tab);
  await settle(2);
  downloadFrom(a.contents, "first.pdf").emit("done", {}, "completed");
  assert.equal((await finish()).downloads[0].name, "first.pdf");
  assert.equal((await queued).downloads, undefined);
  assert.equal((await wait(a.tab)).timed_out, true);
});

test("an action inside a popup owns its next file without changing the one already in flight", { skip }, async t => {
  const { browser, open, wait, start } = downloadRace(t, "popup-action");
  const a = open("a");
  const finishA = await start(a);
  const popup = await pageOpens(a.contents, "https://a.example/export");
  const tab = browser.view().activeTabId;
  const original = downloadFrom(popup, "original.csv");
  const finishPopup = await start({ tab, contents: popup });
  downloadFrom(popup, "next.csv").emit("done", {}, "completed");
  const [opener, child] = await Promise.all([finishA(), finishPopup()]);
  assert.deepEqual(opener.downloads.map(entry => entry.name), ["original.csv"]);
  assert.deepEqual(child.downloads.map(entry => entry.name), ["next.csv"]);
  assert.equal((await wait(tab)).download.name, "next.csv");
  popup.close();
  original.emit("done", {}, "completed");
  assert.equal((await wait(a.tab)).download.name, "original.csv", "completion survives the popup closing");
});

test("a delayed popup transfer keeps both pages loaded until it ends", { skip }, async t => {
  const { browser, open, wait, start } = downloadRace(t, "loaded", { maxLoadedTabs: 2 });
  const a = open("a");
  const finish = await start(a);
  const popup = await pageOpens(a.contents, "https://a.example/export");
  await finish();
  const item = downloadFrom(popup, "slow.csv");
  browser.showChat("elsewhere");
  assert.throws(() => open("elsewhere"), /in use/);
  assert.deepEqual([a.contents.isDestroyed(), popup.isDestroyed()], [false, false]);
  item.emit("done", {}, "completed");
  assert.equal((await wait(a.tab)).download.name, "slow.csv");
  assert.ok(open("elsewhere").tab, "the pages can unload after completion");
});

test("a late popup from an earlier action cannot serve a newer action in the same tab", { skip }, async t => {
  const { browser, open, wait, start } = downloadRace(t, "earlier");
  const a = open("a");
  const finishFirst = await start(a);
  const pending = a.contents.openHandler({ url: "https://a.example/first" });
  assert.equal(pending.action, "allow");
  await finishFirst();
  const finishSecond = await start(a);
  const popup = pending.createWindow({});
  await settle(2);
  const popupTab = browser.view().activeTabId;
  downloadFrom(popup, "earlier.pdf").emit("done", {}, "completed");
  const second = await finishSecond();
  assert.deepEqual([second.downloads, second.opened_tabs], [undefined, undefined]);
  assert.equal((await wait(a.tab)).timed_out, true);
  assert.equal((await wait(popupTab)).download.name, "earlier.pdf");
});

test("an interrupted action still reports its downloads and popups, never the user's next file", { skip }, async t => {
  const { browser, open, wait, start, press } = downloadRace(t, "interrupted");
  const a = open("a");
  const finish = await start(a);
  const popup = await pageOpens(a.contents, "https://a.example/export");
  const popupTab = browser.view().activeTabId;
  const item = downloadFrom(popup, "started.pdf");
  assert.equal(browser.user.takeOver(a.tab), true);
  downloadFrom(a.contents, "personal.pdf").emit("done", {}, "completed");
  browser.user.handBack(a.tab);
  const interrupted = await finish();
  assert.equal(interrupted.outcome_unknown, true);
  assert.deepEqual(interrupted.opened_tabs?.map(tab => tab.tab), [popupTab]);
  assert.deepEqual(interrupted.downloads?.map(file => file.name), ["started.pdf"]);
  assert.match(interrupted.downloads_note, /Still downloading/);
  assert.doesNotMatch(JSON.stringify(interrupted), /personal.pdf/);
  item.emit("done", {}, "completed");
  assert.equal((await wait(a.tab)).download?.name, "started.pdf");
  a.contents.onCommand = async () => ({});
  await press(a.tab);
  assert.equal((await wait(a.tab)).timed_out, true, "a new action ends the association");
});

test("taking over a popup ends its connection to the opener's download wait", { skip }, async t => {
  const { browser, open, wait, start } = downloadRace(t, "takeover");
  const a = open("a");
  const finish = await start(a);
  const popup = await pageOpens(a.contents, "https://a.example/manual");
  const popupTab = browser.view().activeTabId;
  assert.equal(browser.user.takeOver(popupTab), true);
  downloadFrom(popup, "manual.pdf").emit("done", {}, "completed");
  assert.equal((await finish()).downloads, undefined);
  assert.equal(browser.view().downloads[0].byAgent, false);
  assert.equal((await wait(a.tab)).timed_out, true);
});

test("handing a tab back cannot make a manual download from before the action current again", { skip }, async t => {
  const { browser, open, wait, press } = downloadRace(t, "handback");
  const a = open("a");
  await settle(2);
  downloadFrom(a.contents, "old.csv").emit("done", {}, "completed");
  assert.equal((await wait(a.tab)).download.name, "old.csv");
  await press(a.tab);
  browser.user.takeOver(a.tab);
  browser.user.handBack(a.tab);
  assert.equal((await wait(a.tab)).timed_out, true);
});

test("wait_for download after a second action cannot return the first action's file", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-wait") });
  const caller = { chat: "export" };
  try {
    const url = "https://export.example/";
    const { tab } = await browser.run("open", { url }, caller);
    const contents = contentsOf(url);
    const wait = () => browser.run("wait_for", { tab, download: true, timeout_ms: 300 }, caller);
    downloadFrom(contents, "first.csv").emit("done", {}, "completed");
    assert.equal((await wait()).download.name, "first.csv");
    await browser.run("press", { tab, key: "Enter" }, caller);
    const pending = await wait();
    assert.equal(pending.timed_out, true);
    assert.equal(pending.download, undefined);
    const second = downloadFrom(contents, "second.csv");
    const progressing = await wait();
    assert.equal(progressing.download.name, "second.csv");
    assert.equal(progressing.satisfied, false);
    const finishing = browser.run("wait_for", { tab, download: true, timeout_ms: 150 }, caller);
    await settle(2);
    second.emit("done", {}, "completed");
    assert.equal((await finishing).satisfied, true, "a download can finish inside a shorter wait than one poll");
    await browser.run("tabs", {}, caller);
    assert.equal((await wait()).download.name, "second.csv");
    assert.deepEqual((await browser.run("downloads", {}, caller)).downloads.map(item => item.name), ["second.csv", "first.csv"]);
  } finally { browser.dispose(); }
});

test("a rejected download destination reaches the action, wait and owning chat's list (#1263)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-refused"),
    computerForChat: chat => chat === "missing" ? { folder: join(fixture, "absent-bot-folder") } : null });
  try {
    for (const chat of ["refused", "missing"]) {
      browser.showChat(chat);
      const url = `https://${chat}.example/`;
      const { tab } = await browser.run("open", { url }, { chat });
      const contents = contentsOf(url);
      const first = chat === "refused" && downloadFrom(contents, "first.csv");
      if (first) first.emit("done", {}, "completed");
      let item, attempts = 0;
      contents.onCommand = async method => {
        if (method === "Input.dispatchKeyEvent" && !item) {
          item = downloadFrom(contents, "../report.csv", {
            setSavePath(path) { attempts++; throw new Error(`private reason at ${path}`); },
          });
        }
        return {};
      };
      const action = await browser.run("press", { tab, key: "Enter" }, { chat });
      assert.equal(item.prevented, true);
      assert.equal(attempts, first ? 1 : 0, "an unavailable bot folder never falls back to another destination");
      assert.equal(item.listenerCount("done"), 0);
      assert.equal(action.downloads?.length, 1);
      const [failed] = action.downloads;
      assert.equal(failed.name, "report.csv");
      assert.equal(failed.state, "interrupted");
      assert.equal(failed.bytes, 0);
      assert.match(failed.error, /destination|folder/i);
      assert.doesNotMatch(failed.error, /private reason|absent-bot-folder|report\.csv/);
      assert.equal("path" in failed, false);
      assert.equal(action.downloads_note, undefined);
      const waited = await browser.run("wait_for", { tab, download: true, timeout_ms: 1 }, { chat });
      assert.equal(waited.satisfied, true);
      assert.deepEqual(waited.download, failed);
      assert.equal(waited.note, undefined);
      const { downloads } = await browser.run("downloads", {}, { chat });
      assert.deepEqual(downloads[0], { ...failed, tab });
      assert.equal(downloads.length, first ? 2 : 1);
      if (first) assert.equal(downloads[1].path, first.path);
      const [shown] = browser.view().downloads;
      assert.equal(shown.state, failed.state);
      assert.equal(browser.user.cancelDownload(shown.id), false);
      assert.throws(() => browser.user.showDownload(shown.id), /not available/);
    }
    assert.deepEqual((await browser.run("downloads", {}, { chat: "another" })).downloads, []);
  } finally { browser.dispose(); }
});

test("a rejected popup download stays with its opener's action even while another tab is busy", { skip }, async t => {
  const { browser, caller, open, wait, start } = downloadRace(t, "rejected-popup");
  const opener = open("export"), other = open("other");
  const finish = await start(opener), finishOther = await start(other);
  const popup = await pageOpens(opener.contents, "https://export.example/report");
  const popupTab = browser.view().activeTabId;
  const item = downloadFrom(popup, "report.csv", { setSavePath() { throw new Error("private reason"); } });
  assert.equal(item.prevented, true);
  assert.equal((await finishOther()).downloads, undefined);
  const [failed] = (await finish()).downloads;
  assert.equal(failed.state, "interrupted");
  assert.match(failed.error, /destination/);
  assert.equal("path" in failed, false);
  assert.deepEqual((await wait(opener.tab)).download, failed);
  assert.deepEqual((await wait(popupTab)).download, failed);
  assert.equal((await wait(other.tab)).download, undefined);
  assert.deepEqual((await browser.run("downloads", {}, caller)).downloads, [{ ...failed, tab: popupTab }]);
});

for (const active of [18, 19, 20]) for (const rejected of [false, true]) {
  test(`a rejected popup survives a second ${rejected ? "rejection" : "download"} with ${active} transfers active (#1263)`, { skip }, async t => {
    const { browser, caller, open, wait, start } = downloadRace(t, `busy-${active}-${rejected}`);
    const busy = open("busy"), opener = open("export"), other = open("other");
    for (let i = 0; i < active; i++) downloadFrom(busy.contents, `active-${i}.csv`);
    const finish = await start(opener), finishOther = await start(other);
    const popup = await pageOpens(opener.contents, "https://export.example/report");
    const popupTab = browser.view().activeTabId;
    const refuse = { setSavePath(path) { throw new Error(`private reason at ${path}`); } };
    assert.equal(downloadFrom(popup, "report.csv", refuse).prevented, true);
    const second = downloadFrom(other.contents, "other.csv", rejected ? refuse : {});
    if (rejected) assert.equal(second.prevented, true);
    else second.emit("done", {}, "completed");
    const [own, theirs] = await Promise.all([finish(), finishOther()]);
    const [fromOpener, fromPopup, fromOther] = await Promise.all([wait(opener.tab), wait(popupTab), wait(other.tab)]);
    assert.deepEqual([own.downloads?.[0]?.state, fromOpener.satisfied, fromPopup.satisfied], ["interrupted", true, true]);
    assert.deepEqual(own.downloads.map(item => item.name), ["report.csv"]);
    const [failed] = own.downloads;
    assert.match(failed.error, /destination/);
    assert.doesNotMatch(failed.error, /private reason|report\.csv/);
    assert.equal("path" in failed, false);
    assert.equal(own.downloads_note, undefined);
    assert.deepEqual(fromOpener.download, failed);
    assert.deepEqual(fromPopup.download, failed);
    assert.deepEqual(theirs.downloads.map(item => item.name), ["other.csv"]);
    const [otherFile] = theirs.downloads;
    assert.equal(fromOther.satisfied, true);
    assert.deepEqual(fromOther.download, otherFile);
    if (rejected) assert.deepEqual(otherFile, { ...failed, name: "other.csv" });
    else {
      assert.equal(otherFile.state, "completed");
      assert.ok(second.path);
      assert.equal(otherFile.path, second.path);
      assert.match(theirs.downloads_note, /other\.csv.*extract_document/);
    }
    const { downloads } = await browser.run("downloads", {}, caller);
    assert.deepEqual(downloads.slice(0, 2), [{ ...otherFile, tab: other.tab }, { ...failed, tab: popupTab }]);
    assert.equal(downloads.filter(item => item.state === "progressing").length, active);
    assert.deepEqual((await browser.run("downloads", {}, { chat: "another" })).downloads, []);
    assert.ok(browser.view().downloads.every(item => !("path" in item) && !("finishOrder" in item)));
  });
}

for (const prior of [false, true]) {
  test(`a rejected popup survives 20 later finishes${prior ? ", including its own earlier file" : ""} (#1263)`, { skip }, async t => {
    const { browser, caller, open, wait, start } = downloadRace(t, `evicted-${prior}`);
    const busy = open("busy"), opener = open("export"), other = open("other");
    const finish = await start(opener), finishOther = await start(other);
    const pending = Array.from({ length: prior ? 18 : 19 }, (_, i) => downloadFrom(busy.contents, `busy-${i}.csv`));
    const popup = await pageOpens(opener.contents, "https://export.example/report");
    const popupTab = browser.view().activeTabId;
    const earlier = prior && downloadFrom(popup, "prior.csv");
    const failed = downloadFrom(popup, "report.csv", { setSavePath() { throw new Error("private reason"); } });
    assert.equal(failed.prevented, true);
    for (const item of pending) item.emit("done", {}, "completed");
    const otherFile = downloadFrom(other.contents, "other.csv");
    otherFile.emit("done", {}, "completed");
    if (earlier) earlier.emit("done", {}, "completed");
    const [own, theirs] = await Promise.all([finish(), finishOther()]);
    const [fromOpener, fromPopup, fromOther] = await Promise.all([wait(opener.tab), wait(popupTab), wait(other.tab)]);
    const { downloads } = await browser.run("downloads", {}, caller);
    assert.equal(downloads.length, 20);
    assert.ok(downloads.every(item => item.state === "completed"));
    assert.deepEqual(browser.view().downloads.map(item => item.name), downloads.map(item => item.name));
    assert.deepEqual(theirs.downloads.map(item => item.name), ["other.csv"]);
    assert.equal(fromOther.download.path, otherFile.path);
    assert.deepEqual([own.downloads?.[0]?.name, fromOpener.download?.name, fromPopup.download?.name],
      ["report.csv", "report.csv", "report.csv"]);
    assert.deepEqual(own.downloads.map(item => item.name), prior ? ["report.csv", "prior.csv"] : ["report.csv"]);
    const [report] = own.downloads;
    assert.equal(report.state, "interrupted");
    assert.match(report.error, /destination/);
    assert.doesNotMatch(report.error, /private reason/);
    assert.equal("path" in report, false);
    if (earlier) assert.equal(own.downloads[1].path, earlier.path);
    for (const result of [fromOpener, fromPopup]) {
      assert.equal(result.satisfied, true);
      assert.deepEqual(result.download, report);
      assert.equal(result.note, undefined);
    }
  });
}

test("an action reports its newest 20 starts, and each popup can still wait for its own file (#1263)", { skip }, async t => {
  const { browser, open, wait, start } = downloadRace(t, "multiple-sources");
  const opener = open("export");
  const finish = await start(opener);
  const first = await pageOpens(opener.contents, "https://export.example/first");
  const firstTab = browser.view().activeTabId;
  const second = await pageOpens(opener.contents, "https://export.example/second");
  const secondTab = browser.view().activeTabId;
  const original = downloadFrom(first, "original.csv");
  original.emit("done", {}, "completed");
  const files = Array.from({ length: 21 }, (_, index) => downloadFrom(second, `part-${index}.csv`));
  for (const file of files.toReversed()) file.emit("done", {}, "completed");
  const result = await finish();
  assert.ok(files.every(file => file.path));
  assert.deepEqual(result.downloads.map(item => item.path), files.slice(1).reverse().map(file => file.path));
  assert.doesNotMatch(result.downloads_note, /original\.csv|part-0\.csv/);
  assert.equal(browser.view().downloads.length, 20);
  assert.equal((await wait(firstTab)).download.path, original.path);
  assert.equal((await wait(secondTab)).download.path, files.at(-1).path);
  assert.equal((await wait(opener.tab)).download.path, files.at(-1).path);
});

test("a late popup file survives closing the popup and history turning over during a wait (#1263)", { skip }, async t => {
  const { browser, open, wait, start } = downloadRace(t, "late-after-eviction");
  const opener = open("export"), busy = open("busy");
  const finish = await start(opener);
  const popup = await pageOpens(opener.contents, "https://export.example/late");
  assert.equal((await finish()).downloads, undefined);
  const late = downloadFrom(popup, "late.csv");
  const pending = wait(opener.tab, 150);
  await settle(2);
  popup.close();
  late.emit("done", {}, "completed");
  for (let i = 0; i < 20; i++) downloadFrom(busy.contents, `other-${i}.csv`).emit("done", {}, "completed");
  assert.equal(browser.view().downloads.some(item => item.name === "late.csv"), false);
  const result = await pending;
  assert.equal(result.satisfied, true);
  assert.equal(result.download.path, late.path);
  assert.equal((await wait(opener.tab)).download.path, late.path);
});

test("closing a chat retires an outstanding action's files even if the chat id is reused (#1263)", { skip }, async t => {
  const { browser, caller, open, wait, start } = downloadRace(t, "profile-reset");
  const old = open("old");
  const finish = await start(old);
  downloadFrom(old.contents, "old.csv").emit("done", {}, "completed");
  browser.endChat(caller.chat);
  const fresh = open("fresh");
  const current = downloadFrom(fresh.contents, "fresh.csv");
  current.emit("done", {}, "completed");
  const result = await finish();
  assert.equal(result.downloads, undefined);
  assert.equal(result.downloads_note, undefined);
  assert.equal((await wait(fresh.tab)).download.path, current.path);
  assert.deepEqual(browser.view().downloads.map(item => item.name), ["fresh.csv"]);
});

for (const end of ["chat", "run", "dispose"]) {
  test(`a pending download wait drops its result when its scope ends (${end}, #1263)`, { skip }, async t => {
    const { browser } = downloadRace(t, `retire-${end}`);
    const caller = end === "run" ? { run: "work" } : { chat: "exports" };
    const url = "https://ending.example/";
    const { tab } = await browser.run("open", { url }, caller);
    const item = downloadFrom(contentsOf(url), "ending.csv");
    const pending = browser.run("wait_for", { tab, download: true, timeout_ms: 150 }, caller);
    await settle(2);
    if (end === "run") browser.endRun(caller.run);
    else if (end === "chat") browser.endChat(caller.chat);
    else browser.dispose();
    const result = await pending;
    assert.equal(item.cancels, 1);
    assert.equal(result.tab_closed, true);
    assert.equal(result.download, undefined);
  });
}

test("download history bounds finished items without losing a slow file as it finishes (#1263)", { skip }, async t => {
  const { browser, caller, open, wait } = downloadRace(t, "bounded-history");
  const slow = open("slow"), busy = open("busy");
  const first = downloadFrom(slow.contents, "slow.csv");
  const pending = downloadFrom(busy.contents, "pending.csv");
  const list = async () => (await browser.run("downloads", {}, caller)).downloads;
  for (let i = 0; i < 21; i++) {
    downloadFrom(busy.contents, `refused-${i}.csv`, { setSavePath() { throw new Error("refused"); } });
  }
  const recent = Array.from({ length: 20 }, (_, index) => `refused-${20 - index}.csv`);
  assert.deepEqual((await list()).map(item => item.name), [...recent, "pending.csv", "slow.csv"]);
  first.emit("done", {}, "completed");
  const waited = await wait(slow.tab);
  assert.equal(waited.satisfied, true);
  assert.equal(waited.download.path, first.path);
  assert.deepEqual((await list()).map(item => item.name), [...recent.slice(0, 19), "pending.csv", "slow.csv"]);
  const cancel = browser.view().downloads.find(item => item.name === "pending.csv");
  assert.equal(browser.user.cancelDownload(cancel.id), true);
  assert.equal(pending.cancels, 1);
  const remaining = await list();
  assert.deepEqual(remaining.map(item => item.name), [...recent.slice(0, 18), "pending.csv", "slow.csv"]);
  assert.deepEqual(remaining.filter(item => "path" in item).map(item => item.path), [first.path]);
  assert.equal((await wait(busy.tab)).download.name, "refused-20.csv", "wait follows start order even after a late cancellation");
});

test("the downloads list only gives a path for a completed file (#1263)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-paths") });
  try {
    const url = "https://files.example/";
    const { tab } = await browser.run("open", { url });
    const contents = contentsOf(url);
    for (const state of ["progressing", "cancelled", "interrupted", "completed"]) {
      const item = downloadFrom(contents, `${state}.csv`);
      if (state !== "progressing") item.emit("done", {}, state);
      const [listed] = (await browser.run("downloads", {})).downloads;
      assert.equal(listed.tab, tab);
      assert.equal(listed.state, state);
      if (state === "completed") assert.equal(listed.path, item.path);
      else assert.equal("path" in listed, false, state);
    }
  } finally { browser.dispose(); }
});

test("a full list of ongoing downloads still records a late destination failure (#1263)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-busy") });
  try {
    const url = "https://busy.example/";
    const { tab } = await browser.run("open", { url });
    const contents = contentsOf(url);
    for (let i = 0; i < 20; i++) downloadFrom(contents, `active-${i}.csv`);
    await browser.run("press", { tab, key: "Enter" });
    const refused = downloadFrom(contents, "late.csv", { setSavePath() { throw new Error("refused"); } });
    assert.equal(refused.prevented, true);
    const waited = await browser.run("wait_for", { tab, download: true, timeout_ms: 1 });
    assert.equal(waited.satisfied, true);
    assert.equal(waited.download.name, "late.csv");
    assert.match(waited.download.error, /destination/);
    assert.equal(browser.view().downloads.filter(item => item.state === "progressing").length, 20);
  } finally { browser.dispose(); }
});

test("closing a chat or ending a run stops only its unfinished downloads, including a late start", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-lifetime") });
  try {
    const start = async (label, caller) => {
      const url = `https://${label}.example/file`;
      await browser.run("open", { url }, caller);
      return downloadFrom(contentsOf(url), `${label}.pdf`);
    };
    const finished = await start("ready", { chat: "a" });
    finished.emit("done", {}, "completed");
    const first = await start("first", { chat: "a" });
    const second = await start("second", { chat: "b" });
    const run = await start("run", { run: "work" });
    assert.deepEqual(browser.downloadingChats().sort(), ["a", "b"]);
    const source = contentsOf("https://run.example/file");
    browser.endRun("work");
    assert.deepEqual([first.cancels, second.cancels, run.cancels], [0, 0, 1]);
    const late = downloadFrom(source, "late.pdf");
    assert.equal(late.prevented, true);
    assert.equal(late.path, undefined);
    browser.endChat("a", { closed: false });
    assert.equal(first.cancels, 0, "Done chats can reopen");
    browser.endChat("a");
    assert.deepEqual(browser.downloadingChats(), ["b"]);
    assert.deepEqual([first.cancels, second.cancels, finished.cancels], [1, 0, 0]);
    assert.deepEqual((await browser.run("downloads", {}, { chat: "a" })).downloads, [], "a new profile starts with an empty list");
    assert.equal(downloadFrom(undefined, "unowned.pdf").prevented, true);
    assert.deepEqual((await browser.run("downloads", {})).downloads, [], "unowned and late events leave no download record");
    browser.endChat("b");
    assert.equal(second.cancels, 1);
  } finally { browser.dispose(); }
});

test("a cancelled open leaves no tab, and a tab its page closes leaves the window (#578)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-578") });
  try {
    const before = tabCount(browser);
    const controller = new AbortController();
    const loading = holdNextLoad("https://slow.example/");
    const pending = browser.run("open", { url: "https://slow.example/" }, { signal: controller.signal });
    await loading;
    controller.abort(new Error("Stopped."));
    await assert.rejects(pending, /Stopped/);
    assert.equal(tabCount(browser), before, "the half-opened tab is closed");

    // A sign-in popup closes itself: its view leaves the window that held it.
    const opened = await browser.run("open", { url: "https://login.example/" }, {});
    const contents = contentsOf("https://login.example/");
    removed.length = 0;
    contents.close();
    assert.equal(removed.length, 1, "the view is taken out of its window");
    assert.equal((await browser.run("tabs", {})).tabs.some((tab) => tab.tab === opened.tab), false);
  } finally { browser.dispose(); }
});

test("an action that fails once its input was sent is reported as of unknown effect (#482)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-482") });
  try {
    const tab = (await browser.run("open", { url: "https://shop.example/" }, {})).tab;
    contentsOf("https://shop.example/").onCommand = async (method) => {
      if (method === "Input.dispatchKeyEvent") throw new Error("The page did not respond in time.");
      return {};
    };
    const result = await browser.run("press", { tab, key: "Enter" }, {});
    assert.equal(result.outcome_unknown, true);
    assert.equal(result.not_executed, undefined);
    assert.match(result.error, /did not respond in time.*not known whether the page received it/);
  } finally { browser.dispose(); }
});

test("a rejected dialog answer is uncertain to the agent and an error in the panel", { skip }, async () => {
  const { DIALOG_PATH } = await import("../src/browser/page-dialogs.js");
  const browser = createBrowserManager({ profilePath: join(fixture, "dialog-delivery") });
  try {
    const tab = browser.user.open("https://shop.example/");
    const page = created.at(-1);
    let token;
    page.onCommand = async (method, params) => {
      if (method === "Page.addScriptToEvaluateOnNewDocument") token = /"([a-f0-9]{24})"/.exec(params.source)[1];
      if (method === "Fetch.fulfillRequest") throw new Error("private debugger details");
      return {};
    };
    await settle(3);
    const question = encodeURIComponent(JSON.stringify({ type: "prompt", message: "Name?" }));
    const url = `https://shop.example${DIALOG_PATH}${token}?d=${question}`;
    page.debugger.emit("message", {}, "Fetch.requestPaused", { requestId: "first", request: { url } });
    const { id } = browser.view().tabs[0].dialog;
    const result = await browser.run("dialog", { tab, accept: true, text: "private answer", snapshot: true }, { dialogId: id });
    assert.equal(result.outcome_unknown, true);
    assert.equal(result.ok, undefined);
    assert.equal(result.answered, undefined);
    assert.equal(result.page, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    await assert.rejects(browser.user.answerDialog(tab, id, true), /dialog answer/i);
    assert.equal(browser.view().tabs[0].dialog.id, id);
  } finally { browser.dispose(); }
});

test("bookmarking a tab keeps the page's whole address, not the shortened one a result shows", { skip }, async () => {
  const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
  const bookmarks = createBookmarkStore({ path: join(fixture, "bookmarks-long.json") });
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-long"), bookmarks });
  try {
    const long = `https://reports.example/view?state=${"a".repeat(3_000)}`;
    const tab = (await browser.run("open", { url: "https://reports.example/" }, {})).tab;
    contentsOf("https://reports.example/").url = long;
    const saved = await browser.run("bookmark", { tab }, {});
    assert.equal(saved.ok, true);
    assert.equal(saved.bookmark.url, long);
    assert.equal(bookmarks.list()[0].url, long);
  } finally { browser.dispose(); }
});

test("a refusal for another caller's tab names the tab that was asked for (#660)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-660") });
  try {
    const runs = (await browser.run("open", { url: "https://run.example/" }, { run: "run-660" })).tab;
    const chats = (await browser.run("open", { url: "https://chat.example/" }, {})).tab;
    const refusal = (tab) => new RegExp(`^There is no tab ${tab}\\. Use operation tabs`);
    const fromChat = await browser.run("read", { tab: runs }, {});
    assert.equal(fromChat.not_executed, true);
    assert.match(fromChat.error, refusal(runs));
    assert.match((await browser.run("read", { tab: chats }, { run: "run-660" })).error, refusal(chats));
    // The same words as for a tab that does not exist: the refusal does not say the tab is another's.
    assert.match((await browser.run("read", { tab: "t999" }, {})).error, refusal("t999"));
  } finally { browser.dispose(); }
});

// --- Each chat's own browser (#808) and its limits (#810) -------------------

test("two chats each see, list and act on only their own tabs; the other's id is refused unsent (#808)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-808") });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tabA = (await browser.run("open", { url: "https://bank.example/" }, a)).tab;
    const tabB = (await browser.run("open", { url: "https://mail.example/" }, b)).tab;
    assert.deepEqual((await browser.run("tabs", {}, a)).tabs.map((tab) => tab.tab), [tabA]);
    assert.deepEqual((await browser.run("tabs", {}, b)).tabs.map((tab) => tab.tab), [tabB]);
    assert.equal((await browser.run("status", {}, a)).tabs, 1);
    assert.equal((await browser.run("status", {}, a)).max_tabs, 8);
    // Neither sees the other's, and a caller without a chat sees neither.
    assert.deepEqual((await browser.run("tabs", {})).tabs, []);
    // Chat B asks for chat A's tab: refused before anything reaches the page.
    const bank = contentsOf("https://bank.example/");
    const sent = [];
    bank.onCommand = async (method) => { sent.push(method); return {}; };
    for (const [operation, args] of [["read", {}], ["click", { x: 5, y: 5 }], ["type", { ref: "e1", text: "secret" }], ["close_tab", {}], ["show", {}]]) {
      const refused = await browser.run(operation, { ...args, tab: tabA }, b);
      assert.equal(refused.not_executed, true, operation);
      assert.match(refused.error, new RegExp(`^There is no tab ${tabA}\\.`), operation);
    }
    assert.deepEqual(sent, [], "nothing was sent to chat A's page");
    assert.equal(bank.isDestroyed(), false);
    // An approval prompt in chat B never names chat A's page.
    assert.equal(await browser.describe("click", { tab: tabA, ref: "e1" }, b), "Click e1 (not on the page now)");
    assert.match(await browser.describe("close_tab", { tab: tabA }, a), /Page: Page at bank\.example — https:\/\/bank\.example\//);
    // Runs still see only their own tabs, and close them when they end.
    const runTab = (await browser.run("open", { url: "https://run.example/" }, { run: "run-808" })).tab;
    assert.deepEqual((await browser.run("tabs", {}, { run: "run-808" })).tabs.map((tab) => tab.tab), [runTab]);
    assert.equal((await browser.run("read", { tab: tabA }, { run: "run-808" })).not_executed, true);
    assert.equal((await browser.run("read", { tab: runTab }, a)).not_executed, true);
    browser.endRun("run-808");
    assert.equal(contentsOf("https://run.example/").isDestroyed(), true);
    assert.deepEqual((await browser.run("tabs", {}, a)).tabs.map((tab) => tab.tab), [tabA]);
  } finally { browser.dispose(); }
});

test("a page's popup belongs to its opener's chat, and an open in a chat out of view does not take the panel (#808)", { skip }, async () => {
  const events = [];
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-808-popup"), send: (event) => events.push(event) });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    browser.showChat(a.chat);
    const tabA = (await browser.run("open", { url: "https://sso.example/start" }, a)).tab;
    await browser.run("press", { tab: tabA, key: "Enter" }, a);
    await pageOpens(contentsOf("https://sso.example/start"), "https://sso.example/popup");
    const listedA = (await browser.run("tabs", {}, a)).tabs;
    assert.equal(listedA.length, 2, "the popup is chat A's");
    assert.equal((await browser.run("tabs", {}, b)).tabs.length, 0, "chat B does not see it");
    // Chat B opens a page while the user looks at chat A: no browser-show, and the panel keeps chat A's tabs.
    const shownBefore = events.filter((event) => event.type === "browser-show").length;
    const panelBefore = browser.view().activeTabId;
    const opened = await browser.run("open", { url: "https://other.example/" }, b);
    assert.equal(events.filter((event) => event.type === "browser-show").length, shownBefore);
    assert.equal(browser.view().activeTabId, panelBefore);
    assert.deepEqual(browser.view().tabs.map((tab) => tab.id).sort(), listedA.map((tab) => tab.tab).sort());
    const shown = await browser.run("show", { tab: opened.tab }, b);
    assert.equal(shown.ok, true);
    assert.match(shown.note, /when they return to this bot/);
    assert.equal(events.filter((event) => event.type === "browser-show").length, shownBefore, "show does not take the panel from chat A");
    // The user switches to chat B: the panel has chat B's tab, shown.
    browser.showChat(b.chat);
    assert.deepEqual(browser.view().tabs.map((tab) => tab.id), [opened.tab]);
    assert.equal(browser.view().activeTabId, opened.tab);
  } finally { browser.dispose(); }
});

test("the user's tabs belong to the chat in view, and the panel cannot act on another chat's tab (#808)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-808-user") });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    browser.showChat(a.chat);
    const mine = browser.user.open("https://news-808.example/");
    for (let i = 0; i < 50 && !contentsOf("https://news-808.example/"); i++) await settle();
    assert.deepEqual((await browser.run("tabs", {}, a)).tabs.map((tab) => [tab.tab, tab.opened_by]), [[mine, "the user"]]);
    assert.deepEqual((await browser.run("tabs", {}, b)).tabs, []);
    browser.showChat(b.chat);
    assert.deepEqual(browser.view().tabs, [], "chat B's panel is empty");
    assert.equal(browser.view().activeTabId, null);
    for (const action of ["activate", "close", "reload", "stop"]) assert.throws(() => browser.user[action](mine), /not open for this bot/, action);
    assert.throws(() => browser.user.navigate(mine, "https://evil.example/"), /not open for this bot/);
    assert.equal(contentsOf("https://news-808.example/").isDestroyed(), false);
    // A tab closed in chat A is not reopened in chat B.
    browser.showChat(a.chat);
    browser.user.close(mine);
    browser.showChat(b.chat);
    assert.equal(browser.user.reopen(), null);
    browser.showChat(a.chat);
    assert.ok(browser.user.reopen());
  } finally { browser.dispose(); }
});

test("a chat out of view whose browser needs the user is listed as waiting, the panel stays, and only that chat in view can answer (#809)", { skip }, async () => {
  const events = [];
  const requests = [];
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-809-waiting"), send: (event) => events.push(event),
    onHandoff: request => requests.push(request) });
  const lastState = () => events.findLast((event) => event.type === "browser-state")?.view;
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    browser.showChat(a.chat);
    const tabA = (await browser.run("open", { url: "https://news-809.example/" }, a)).tab;
    const tabB = (await browser.run("open", { url: "https://portal-809.example/" }, b)).tab;
    assert.deepEqual(browser.view().waiting, [], "nothing waits yet");
    // Chat B hands its tab to the user while chat A is in view: B is listed, nothing moves.
    const shownBefore = events.filter((event) => event.type === "browser-show").length;
    const handOff = browser.run("show", { tab: tabB, reason: "Sign in", wait: true }, b);
    await settle();
    assert.deepEqual(lastState().waiting, [{ chat: b.chat, kind: "handoff" }]);
    const since = lastState().waitingTabs[0].since;
    assert.ok(Number.isSafeInteger(since));
    assert.deepEqual(browser.view().waitingTabs, [{ chat: b.chat, tab: tabB, kind: "handoff", since }]);
    assert.deepEqual(requests, [{ chatId: b.chat, kind: "handoff" }]);
    assert.equal(events.filter((event) => event.type === "browser-show").length, shownBefore, "the panel does not jump to chat B");
    assert.deepEqual(browser.view().tabs.map((tab) => tab.id), [tabA], "the panel keeps chat A's tabs");
    // A certificate request in chat B: listed too (the hand-off comes first for that chat).
    const portal = contentsOf("https://portal-809.example/");
    let answered = null;
    app.emit("select-client-certificate", { preventDefault() {} }, portal, "https://portal-809.example/", [{ subjectName: "Card", issuerName: "CA" }], (chosen) => { answered = chosen ?? "none"; });
    assert.deepEqual(browser.view().waiting, [{ chat: b.chat, kind: "certificate" }]);
    assert.deepEqual(browser.view().waitingTabs.map(({ since, ...rest }) => rest), [{ chat: b.chat, tab: tabB, kind: "certificate" }]);
    assert.deepEqual(requests[1], { chatId: b.chat, kind: "certificate" }, "no site, certificate or prompt details");
    // From chat A's panel, chat B's tab cannot be answered, handed back or taken over by its id.
    assert.throws(() => browser.user.handoff(tabB, true), /not open for this bot/);
    assert.throws(() => browser.user.takeOver(tabB), /not open for this bot/);
    assert.throws(() => browser.user.handBack(tabB, ""), /not open for this bot/);
    assert.throws(() => browser.user.chooseCertificate(tabB, "c1", 0), /not open for this bot/);
    await assert.rejects(browser.user.answerDialog(tabB, 1, true), /not open for this bot/);
    assert.equal(answered, null, "no certificate was chosen for the user");
    // The user views chat B: its tab is the panel's, with the request; they answer there.
    browser.showChat(b.chat);
    const shown = browser.view().tabs.find((tab) => tab.id === tabB);
    assert.equal(browser.view().activeTabId, tabB);
    assert.ok(shown.certificate, "the panel shows the certificate request");
    browser.user.chooseCertificate(tabB, shown.certificate.id, null);
    assert.equal(answered, "none");
    assert.equal(browser.user.handoff(tabB, true), true);
    assert.equal((await handOff).handed_back, true);
    assert.deepEqual(browser.view().waiting, [], "nothing waits any more");
    assert.deepEqual(browser.view().waitingTabs, []);
  } finally { browser.dispose(); }
});

test("a chat at its tab limit gets a refusal that lists its own tabs (#810)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-cap"), maxChatTabs: 2 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const first = (await browser.run("open", { url: "https://one.example/" }, a)).tab;
    const second = (await browser.run("open", { url: "https://two.example/" }, a)).tab;
    const before = created.length;
    const refused = await browser.run("open", { url: "https://three.example/" }, a);
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /Gizmo has 2 tabs open for this bot, the most allowed\..*close_tab.*Nothing was opened/);
    assert.deepEqual(refused.tabs.map((tab) => tab.tab), [first, second]);
    assert.equal(created.length, before, "no page was made");
    assert.equal((await browser.run("status", {}, a)).max_tabs, 2);
    // Another chat still has room of its own.
    assert.equal((await browser.run("open", { url: "https://four.example/" }, b)).ok, true);
    // A page in the full chat cannot open a tab either; the next result says why.
    const answer = contentsOf("https://one.example/").openHandler({ url: "https://popup.example/" });
    assert.equal(answer.action, "deny");
    const next = await browser.run("press", { tab: first, key: "Tab" }, a);
    assert.match(next.page_requests_refused.join(" "), /Gizmo already has 2 tabs open here/);
  } finally { browser.dispose(); }
});

test("the user's own tabs are never refused by the chat's limit and do not count toward Gizmo's (#810)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-user-cap") });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" };
    browser.showChat(a.chat);
    // The user opens 9 tabs by hand: every one opens.
    const users = Array.from({ length: 9 }, (_, index) => browser.user.open(`https://user-${index}.example/`));
    assert.equal(new Set(users).size, 9);
    let status = await browser.run("status", {}, a);
    assert.deepEqual([status.tabs, status.opened_by_orion, status.max_tabs], [9, 0, 8]);
    // Gizmo still opens its own 8 beside them; its 9th is refused, with every tab of the chat listed.
    for (let index = 0; index < 8; index++) assert.equal((await browser.run("open", { url: `https://agent-${index}.example/` }, a)).ok, true, `Gizmo's tab ${index + 1}`);
    const refused = await browser.run("open", { url: "https://agent-8.example/" }, a);
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /Gizmo has 8 tabs open for this bot/);
    assert.equal(refused.tabs.length, 17);
    // The user can still open a tab of their own.
    assert.ok(browser.user.open("https://user-9.example/"));
    status = await browser.run("status", {}, a);
    assert.deepEqual([status.tabs, status.opened_by_orion], [18, 8]);
  } finally { browser.dispose(); }
});

test("past the loaded limit an idle chat's least recently used tab stays unloaded until selected (#810)", { skip }, async () => {
  const working = new Set();
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-unload"), maxLoadedTabs: 3, chatWorking: (id) => working.has(id) });
  try {
    const idle = { chat: "chat-aaaaaaaaaaaa" }, busy = { chat: "chat-bbbbbbbbbbbb" }, shown = { chat: "chat-cccccccccccc" };
    working.add(busy.chat);
    browser.attachWindow(new StandInWindow());
    browser.user.setBounds(panel);
    browser.showChat(shown.chat);
    const old = (await browser.run("open", { url: "https://old.example/" }, idle)).tab;
    const newer = (await later(1_000, () => browser.run("open", { url: "https://newer.example/" }, idle))).tab;
    const busyTab = (await browser.run("open", { url: "https://busy.example/" }, busy)).tab;
    const oldPage = contentsOf("https://old.example/");
    // The 4th loaded page: the idle chat's oldest tab goes, not the working chat's.
    await later(2_000, () => browser.run("open", { url: "https://mine.example/" }, shown));
    assert.equal(oldPage.isDestroyed(), true, "the idle chat's least recently used page is unloaded");
    assert.equal(contentsOf("https://newer.example/").isDestroyed(), false);
    assert.equal(contentsOf("https://busy.example/").isDestroyed(), false, "a working chat's tabs are never unloaded");
    // The tab is still the idle chat's, with its address.
    const listed = (await browser.run("tabs", {}, idle)).tabs.find((tab) => tab.tab === old);
    assert.deepEqual([listed.url, listed.unloaded], ["https://old.example/", true]);
    assert.equal((await browser.run("status", {}, idle)).tabs, 2);
    // The panel shows the newer tab. Only selecting the old one restores it.
    const pages = created.length;
    browser.showChat(idle.chat);
    await settle(2);
    assert.equal(browser.view().activeTabId, newer);
    assert.equal(browser.view().tabs.find(tab => tab.id === old).unloaded, true);
    assert.equal(created.length, pages);
    browser.user.activate(old);
    await settle(2);
    assert.equal(created.length, pages + 1);
    const reloaded = contentsOf("https://old.example/");
    assert.notEqual(reloaded, oldPage);
    assert.equal(reloaded.isDestroyed(), false);
    assert.equal(browser.view().tabs.find((tab) => tab.id === old).url, "https://old.example/");
    // Nothing idle out of view is left to unload: the busy chat and the chat in view keep theirs.
    working.add(shown.chat);
    browser.showChat(busy.chat);
    assert.equal(contentsOf("https://busy.example/").isDestroyed(), false);
    assert.ok(busyTab);
  } finally { browser.dispose(); }
});

test("switching chats behind a closed panel creates no pages and reopening restores the selected tab once (#1266)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "hidden-panel"), maxLoadedTabs: 1 });
  const window = new StandInWindow();
  const placements = [];
  window.contentView.addChildView = view => { view.setBounds = bounds => placements.push(bounds); };
  browser.attachWindow(window);
  try {
    browser.showChat("first");
    const first = browser.user.open("https://first.example/");
    await settle(2);
    browser.showChat("second");
    const second = browser.user.open("https://second.example/");
    await settle(2);
    const pages = created.length;
    for (const chat of ["first", "second", "first", "second", "first"]) {
      browser.showChat(chat);
      await settle(2);
      assert.equal(browser.view().activeTabId, chat === "first" ? first : second);
      assert.equal(created.length, pages);
    }
    assert.equal(browser.view().tabs[0].unloaded, true);
    browser.user.setBounds(panel);
    assert.deepEqual(placements, [panel], "one placement pass on opening");
    browser.user.setBounds({ ...panel, width: 600 });
    await settle(3);
    browser.user.setBounds(panel);
    assert.equal(created.length, pages + 1);
    assert.equal(created.at(-1).getURL(), "https://first.example/");
    assert.equal(browser.view().tabs[0].unloaded, false);
    placements.length = 0;
    browser.showChat("second");
    await settle(3);
    assert.deepEqual(placements, [panel], "one placement pass on switching");
    assert.equal(created.length, pages + 2);
    assert.equal(created.at(-1).getURL(), "https://second.example/");
    browser.user.setBounds(null);
    browser.showChat("first");
    assert.equal(created.length, pages + 2, "closing the panel stops automatic restores again");
  } finally { browser.dispose(); }
});

for (const close of ["tab", "chat", "window"]) {
  test(`restoring a window and then closing a ${close} only loads the pages displayed (#1266)`, { skip }, async () => {
    const browser = createBrowserManager({ profilePath: join(fixture, `restore-window-${close}`), maxLoadedTabs: 2 });
    const window = new StandInWindow();
    browser.attachWindow(window);
    try {
      browser.showChat("first");
      const selected = browser.user.open("https://selected.example/");
      const next = browser.user.open("https://next.example/");
      browser.user.activate(selected);
      await settle(2);
      browser.showChat("other");
      browser.user.open("");
      browser.user.open("");
      const pages = created.length;
      window.isMinimized = () => true;
      browser.user.setBounds(panel);
      browser.showChat("first");
      assert.deepEqual(browser.view().tabs.map(tab => tab.unloaded), [true, true]);
      window.isMinimized = () => false;
      window.emit("restore");
      await settle(3);
      assert.equal(created.length, pages + 1);
      assert.equal(created.at(-1).getURL(), "https://selected.example/");
      if (close === "tab") {
        browser.user.close(selected);
        await settle(3);
        assert.equal(browser.view().activeTabId, next);
        assert.equal(created.length, pages + 2);
        assert.equal(created.at(-1).getURL(), "https://next.example/");
      } else {
        if (close === "chat") browser.endChat("first");
        else browser.continueWithoutWindow();
        assert.equal(created.length, pages + 1, "no fallback while closing all tabs");
      }
    } finally { browser.dispose(); }
  });
}

test("a tab's refs cannot name different controls when its page is unloaded and restored", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "restore-refs"), maxLoadedTabs: 1 });
  const caller = { chat: "restore" }, url = "https://restore.example/";
  const outline = async (tab) => {
    contentsOf(url).onCommand = async (method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.evaluate" && params.expression.includes('"method":"outline"')) {
        const first = Number(/"firstRef":(\d+)/.exec(params.expression)[1]);
        return { result: { value: { result: { lines: [`[e${first}] button`] }, nextRef: first + 1 } } };
      }
      return {};
    };
    return (await browser.run("snapshot", { tab }, caller)).content;
  };
  try {
    browser.showChat(caller.chat);
    const tab = browser.user.open(url);
    await settle(3);
    assert.equal(await outline(tab), "[e1] button");
    const old = contentsOf(url);
    browser.showChat("other");
    browser.user.open("");
    assert.equal(old.isDestroyed(), true);
    browser.showChat(caller.chat);
    browser.user.activate(tab);
    await settle(3);
    assert.equal(await outline(tab), "[e2] button");
  } finally { browser.dispose(); }
});

test("events from an unloaded page cannot change the restored tab or open a new one", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "restore-late"), maxLoadedTabs: 1 });
  let finish;
  try {
    browser.showChat("restore");
    const url = "https://current.example/", late = "https://late.example/";
    const tab = browser.user.open(url);
    await settle(3);
    const old = contentsOf(url);
    finish = old.close.bind(old);
    old.close = () => {}; // The old page has yet to send destroyed.
    browser.showChat("other");
    browser.user.open("");
    browser.showChat("restore");
    browser.user.activate(tab);
    await settle(3);
    assert.notEqual(contentsOf(url), old);
    const history = browser.user.history({});
    old.emit("did-navigate", {}, late, 503);
    old.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", late, true);
    assert.equal(browser.view().tabs[0].failed, null);
    assert.deepEqual(browser.user.history({}), history);
    assert.equal(old.openHandler({ url: late }).action, "deny");
  } finally { finish?.(); browser.dispose(); }
});

test("a background page cannot unload its own opener to make room for a popup", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "popup-opener"), maxLoadedTabs: 1 });
  try {
    browser.showChat("first");
    browser.user.open("https://opener.example/");
    await settle(3);
    const opener = contentsOf("https://opener.example/");
    browser.showChat("other");
    assert.equal(opener.openHandler({ url: "https://popup.example/" }).action, "deny");
    assert.equal(opener.isDestroyed(), false);
  } finally { browser.dispose(); }
});

test("an operation waiting for its tab to connect keeps it loaded", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "pending-open"), maxLoadedTabs: 1 });
  try {
    const [first, second] = await Promise.all([
      browser.run("open", { url: "https://first.example/" }, { chat: "first" }),
      browser.run("open", { url: "https://second.example/" }, { chat: "second" }),
    ]);
    assert.equal(first.url, "https://first.example/");
    assert.equal(second.not_executed, true);
    assert.match(second.error, /in use/);
  } finally { browser.dispose(); }
});

test("an agent's call on an unloaded tab loads it first, and a held dialog keeps a tab loaded (#810)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-wake"), maxLoadedTabs: 1 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tab = (await browser.run("open", { url: "https://a.example/" }, a)).tab;
    await later(1_000, () => browser.run("open", { url: "https://b.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const read = await later(2_000, () => browser.run("press", { tab, key: "Tab" }, a));
    assert.equal(read.ok, true);
    assert.equal(contentsOf("https://a.example/").isDestroyed(), false, "the call loaded its tab again");
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, undefined);
  } finally { browser.dispose(); }
});

test("bookmarking an unloaded tab saves its address without loading it (#995)", { skip }, async () => {
  const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
  const bookmarks = createBookmarkStore({ path: join(fixture, "bookmarks-995.json") });
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-995-bookmark"), maxLoadedTabs: 1, bookmarks });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tab = (await browser.run("open", { url: "https://a-995.example/page" }, a)).tab;
    await later(1_000, () => browser.run("open", { url: "https://b-995.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const pages = created.length;
    const saved = await later(2_000, () => browser.run("bookmark", { tab }, a));
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.bookmark.url, "https://a-995.example/page");
    assert.equal(saved.bookmark.title, "Page at a-995.example");
    await browser.user.updateBookmark(saved.bookmark.id, { title: "Weekly orders" });
    const noted = await browser.run("bookmark", { tab, note: "Review" }, a);
    assert.equal(noted.bookmark.title, "Weekly orders");
    assert.equal(bookmarks.get(saved.bookmark.id).title, "Weekly orders");
    assert.equal(bookmarks.list()[0].url, "https://a-995.example/page");
    assert.equal(created.length, pages, "no page was made for it");
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true, "the tab stays unloaded");
    // Loading again, before its reload lands: the address it kept, not the blank page's.
    bookmarks.remove(bookmarks.list()[0].id);
    browser.showChat(a.chat);
    browser.user.activate(tab);
    assert.equal(browser.view().tabs[0].unloaded, false);
    const again = await browser.run("bookmark", { tab }, a);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.bookmark.url, "https://a-995.example/page");
    assert.equal(again.bookmark.title, "Page at a-995.example");
  } finally { browser.dispose(); }
});

test("showing an unloaded tab waits for its page before saying where it is (#995)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-995-show"), maxLoadedTabs: 1 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tab = (await browser.run("open", { url: "https://a-995.example/show" }, a)).tab;
    await later(1_000, () => browser.run("open", { url: "https://b-995.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const shown = await later(2_000, () => browser.run("show", { tab }, a));
    assert.equal(shown.ok, true, JSON.stringify(shown));
    assert.equal(shown.url, "https://a-995.example/show");

    // With wait: the reload is not the user navigating.
    await later(3_000, () => browser.run("open", { url: "https://c-995.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const handOff = later(4_000, () => browser.run("show", { tab, reason: "Sign in", wait: true }, a));
    await settle(3);
    browser.showChat(a.chat);
    assert.equal(browser.user.handoff(tab, true), true);
    const back = await handOff;
    assert.equal(back.handed_back, true, JSON.stringify(back));
    assert.equal(back.url, "https://a-995.example/show");
    assert.equal(back.navigated, false);

    // Stopped while the page loads again: the call is cancelled.
    browser.showChat(b.chat);
    await later(5_000, () => browser.run("open", { url: "https://d-995.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const controller = new AbortController();
    const loading = holdNextLoad("https://a-995.example/show");
    const stopped = browser.run("show", { tab }, { ...a, signal: controller.signal });
    await loading;
    controller.abort(new Error("stopped"));
    await assert.rejects(stopped, /stopped/);
  } finally { browser.dispose(); }
});

test("settling or closing a chat closes its tabs, loaded or not, with no page left (#810)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-end"), maxLoadedTabs: 2 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    browser.showChat(a.chat);
    const userTab = browser.user.open("https://user.example/");
    for (let i = 0; i < 50 && !contentsOf("https://user.example/"); i++) await settle();
    await later(1_000, () => browser.run("open", { url: "https://agent.example/" }, a));
    browser.showChat(b.chat);
    await later(2_000, () => browser.run("open", { url: "https://b-end.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs.filter((tab) => tab.unloaded).length, 1, "one of chat A's tabs is unloaded");
    browser.endChat(a.chat);
    assert.deepEqual((await browser.run("tabs", {}, a)).tabs, []);
    assert.equal(contentsOf("https://user.example/")?.isDestroyed() ?? true, true);
    assert.equal(contentsOf("https://agent.example/").isDestroyed(), true);
    assert.equal(contentsOf("https://b-end.example/").isDestroyed(), false, "chat B's tab stays");
    browser.showChat(a.chat);
    assert.deepEqual(browser.view().tabs, []);
    assert.equal(browser.user.reopen(), null, "a settled chat's tabs are not offered to reopen");
    assert.ok(userTab);
  } finally { browser.dispose(); }
});

test("a certificate request from anything but a live tab gets no certificate, also while its pages close (#907)", { skip }, async () => {
  const listeners = () => app.listenerCount("select-client-certificate");
  const before = listeners();
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-907-certificates") });
  const card = [{ subjectName: "Card", issuerName: "CA" }];
  const ask = (contents) => {
    const asked = { prevented: false, answers: [] };
    app.emit("select-client-certificate", { preventDefault() { asked.prevented = true; } }, contents, "https://portal-907.example/", card,
      (...chosen) => asked.answers.push(chosen));
    return asked;
  };
  const none = { prevented: true, answers: [[]] };
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" };
    const closedTab = (await browser.run("open", { url: "https://closed-907.example/" }, a)).tab;
    await browser.run("open", { url: "https://open-907.example/" }, a);
    const closing = contentsOf("https://closed-907.example/"), open = contentsOf("https://open-907.example/");
    // Pages close in their own time, as Electron's do.
    const finish = [];
    for (const contents of [closing, open]) contents.close = () => finish.push(() => { contents.destroyed = true; contents.emit("destroyed"); });
    await browser.run("close_tab", { tab: closedTab }, a);
    assert.deepEqual(ask(closing), none, "a tab just closed");
    assert.deepEqual(ask({}), none, "contents that are not the browser's");
    browser.dispose();
    assert.deepEqual(ask(open), none, "while Gizmo quits");
    finish.shift()();
    assert.deepEqual(ask(open), none, "a page is still closing");
    finish.shift()();
    assert.equal(listeners(), before, "the listener goes once every page is gone");
  } finally { browser.dispose(); }
});

test("an upload's approval names every file by its full path (#907)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-907-upload") });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" };
    const tab = (await browser.run("open", { url: "https://upload-907.example/" }, a)).tab;
    const files = [join(fixture, ".aws", "credentials"), join(fixture, "project", "credentials")];
    const text = await browser.describe("upload", { tab, ref: "e2", files }, a);
    assert.match(text, /^Attach 2 files to /);
    for (const file of files) assert.ok(text.split("\n").includes(file), `${file} is on its own line`);
  } finally { browser.dispose(); }
});

test("the page of an unloaded tab gets no certificate while it closes (#907)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-907-unloaded"), maxLoadedTabs: 1 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    await browser.run("open", { url: "https://unloaded-907.example/" }, a);
    const contents = contentsOf("https://unloaded-907.example/");
    contents.close = () => {};
    browser.showChat(b.chat);
    await browser.run("open", { url: "https://other-907.example/" }, b);
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const answers = [];
    app.emit("select-client-certificate", { preventDefault() {} }, contents, "https://unloaded-907.example/", [{ subjectName: "Card", issuerName: "CA" }],
      (...chosen) => answers.push(chosen));
    assert.deepEqual(answers, [[]]);
    assert.equal(browser.view().waiting.length, 0, "nothing waits on the user for it");
    contents.destroyed = true; contents.emit("destroyed");
  } finally { browser.dispose(); }
});
