// Sign-in in Gizmo's browser (#1606): which hosts may use the Windows
// account, and the prompt for a site or proxy that asks for a name and
// password. Chromium's own part is checked in the real app by
// test/helpers/browser-sign-in-smoke.js.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { markup } from "./fixtures/renderer-components.js";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("browser-sign-in");
const { createBrowserManager, contentsOf, app, created, settle, skip, signInLists, cleared, requestEvents, focused, StandInWindow } = await standInBrowser();
const { signInHost, MAX_SIGN_IN_HOSTS } = await import("../src/browser/sign-in-host.js");
const { DIALOG_PATH } = await import("../src/browser/page-dialogs.js");
const signIn = await import("../src/browser/windows-sign-in.js");
const { signInAsker, checkSignInAnswer, signInWaitNote } = await import("../src/browser/http-sign-in.js");
const { MAX_SIGN_IN_TRIES, MAX_SIGN_IN_REQUESTS } = await import("../src/desktop/browser-sign-in.js");
const { parseMachinePolicy } = await import("../src/machine-policy.js");
const { hardenRendererProcesses } = await import("../src/desktop/page-hardening.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { browserViewOf, promptAnnouncement, signInText } = await import("../src/desktop/renderer/browser-panel-view.js");
const { SignInSites } = await import("../src/desktop/renderer/WindowsSignInSites.jsx");
const { ManagedNotice } = await import("../src/desktop/renderer/ManagedNotice.jsx");

const windows = { policy: { managed: false }, platform: "win32" };
const NAME = "jane-1606", PASSWORD = "not-a-real-password-1606";

// A challenge as Electron reports it. Returns what became of it.
function challenge(contents, { url, info = {}, details = {} }) {
  const asked = { prevented: false, answers: [] };
  const { hostname, port, protocol } = new URL(url);
  app.emit("login", { preventDefault() { asked.prevented = true; } }, contents,
    { url, firstAuthAttempt: true, isMainFrame: true, isRequestForNavigation: true, ...details },
    { isProxy: false, scheme: "basic", host: hostname, port: Number(port) || (protocol === "https:" ? 443 : 80), realm: "r", ...info },
    (...answer) => asked.answers.push(answer));
  return asked;
}
// What became of a load, as the session's webRequest reports it.
const ended = (name, contents, url, details = {}) => requestEvents[name]({ webContentsId: contents.id, url, ...details });
const frame = { isMainFrame: false };
async function openTab(browser, url) {
  const id = browser.user.open(url);
  await settle(2);
  return { id, contents: contentsOf(url), shown: () => browser.view().tabs.find((tab) => tab.id === id).signIn };
}
async function withBrowser(name, work, options) {
  const browser = createBrowserManager({ profilePath: join(fixture, name), ...options });
  try { return await work(browser); } finally { browser.dispose(); }
}

test("only one exact host name is accepted for Windows sign-in", () => {
  for (const [typed, host] of [["intranet", "intranet"], [" Portal.Example.COM ", "portal.example.com"], ["file_server", "file_server"], ["xn--bcher-kva.example", "xn--bcher-kva.example"]]) {
    assert.equal(signInHost(typed), host);
  }
  for (const refused of ["*", "*.example.com", "*example.com", ".example.com", "example.com.", "example..com", "https://portal.example.com", "portal.example.com/", "portal.example.com/path",
    "portal.example.com:8080", "a.example,b.example", "a.example;b.example", "a b", "<local>", "user@example.com", "10.0.0.1", "10.1", "0x7f000001", "[::1]", "::1", "bücher.example",
    "-a.example", "a".repeat(64), `${"a.".repeat(127)}aa`, "", " ", null, 7, ["intranet"]]) {
    assert.equal(signInHost(refused), null, JSON.stringify(refused));
  }
});

test("the user's list starts empty, holds exact hosts and is only for Windows", async () => {
  assert.deepEqual(signIn.signInHostsView(windows), { available: true, managed: false, hosts: [] });
  await assert.rejects(signIn.addSignInHost("*", windows), /one exact host name/);
  assert.equal(existsSync(signIn.SIGN_IN_HOSTS_PATH), false, "a refused entry saves nothing");
  await signIn.addSignInHost("Portal.example.com", windows);
  assert.deepEqual((await signIn.addSignInHost("intranet", windows)).hosts, ["intranet", "portal.example.com"]);
  assert.deepEqual((await signIn.removeSignInHost("intranet", windows)).hosts, ["portal.example.com"]);
  assert.deepEqual(signIn.signInHostsView({ ...windows, platform: "linux" }), { available: false, managed: false, hosts: [] });
  await assert.rejects(signIn.addSignInHost("intranet", { ...windows, platform: "linux" }), /only on Windows/);
  // A file changed by hand cannot name more than the panel could.
  writeFileSync(signIn.SIGN_IN_HOSTS_PATH, JSON.stringify({ version: 1, hosts: ["*", ".example.com", "a.example,*", "ok.example", 3], later: true }));
  assert.deepEqual(signIn.signInHostsView(windows).hosts, ["ok.example"]);
  await signIn.addSignInHost("intranet", windows);
  assert.equal(JSON.parse(readFileSync(signIn.SIGN_IN_HOSTS_PATH, "utf8")).later, true, "fields of a newer release stay");
  // Damaged: nobody, not an earlier list.
  writeFileSync(signIn.SIGN_IN_HOSTS_PATH, "{");
  assert.deepEqual(signIn.signInHostsView(windows).hosts, []);
  assert.equal(existsSync(`${signIn.SIGN_IN_HOSTS_PATH}.bak`), false);
});

test("the administrator's list replaces the user's, even when it is empty", async () => {
  await signIn.addSignInHost("mine.example", windows);
  const policy = parseMachinePolicy({ version: 1, windowsSignInHosts: ["Portal.example.com", "portal.example.com", "intranet"] });
  assert.deepEqual(signIn.signInHostsView({ ...windows, policy }), { available: true, managed: true, hosts: ["portal.example.com", "intranet"] });
  for (const change of [signIn.addSignInHost, signIn.removeSignInHost]) await assert.rejects(change("mine.example", { ...windows, policy }), /administrator chooses/);
  assert.deepEqual(signIn.signInHostsView({ ...windows, policy: parseMachinePolicy({ version: 1, windowsSignInHosts: [] }) }).hosts, []);
  assert.deepEqual(signIn.signInHostsView({ ...windows, policy: parseMachinePolicy({ version: 1 }) }).hosts, ["mine.example"], "left out: the user chooses");
  for (const value of ["intranet", null, ["*"], [".example.com"], ["https://a.example/"], ["10.0.0.1"], [null], Array(MAX_SIGN_IN_HOSTS + 1).fill("a.example")]) {
    const broken = parseMachinePolicy({ version: 1, windowsSignInHosts: value });
    assert.equal(broken.invalid, true, JSON.stringify(value));
    assert.deepEqual(signIn.signInHostsView({ ...windows, policy: broken }), { available: true, managed: true, hosts: [] });
  }
  assert.match(markup(ManagedNotice, { policy }), /Windows sign-in in Gizmo’s browser<\/strong> · portal\.example\.com, intranet/);
  const managed = markup(SignInSites, { view: signIn.signInHostsView({ ...windows, policy }) });
  assert.match(managed, /administrator chooses/);
  assert.doesNotMatch(managed, /<(form|input|button)/, "nothing to change");
  assert.match(markup(SignInSites, { view: { available: true, managed: false, hosts: ["intranet"] } }), /aria-label="Remove intranet"/);
  assert.equal(markup(SignInSites, { view: { available: false, managed: false, hosts: [] } }), "");
  await signIn.removeSignInHost("mine.example", windows);
});

// An empty list makes Chromium use Windows' zones, which sign in to every
// single-word host without asking.
test("Chromium is never given an empty list", { skip }, async () => {
  const given = [];
  const session = { allowNTLMCredentialsForDomains: (list) => given.push(list) };
  signIn.applySignInHosts(session, { hosts: [] });
  signIn.applySignInHosts(session, { hosts: ["intranet"] });
  assert.match(given[0], /^[0-9a-f-]{36}\.invalid$/);
  assert.equal(given[1], `${given[0]},intranet`);
  const switches = [];
  hardenRendererProcesses({ isReady: () => false, enableSandbox() {}, commandLine: { getSwitchValue: () => "", appendSwitch: (...each) => switches.push(each) } });
  assert.deepEqual(switches.at(-1), ["auth-server-whitelist", given[0]], "set before Electron is ready");

  await withBrowser("lists", async (browser) => {
    signInLists.length = 0;
    await openTab(browser, "https://lists.example/");
    assert.deepEqual(signInLists, [given[0]], "set before the profile's first page");
    app.emit("child-process-gone", {}, { type: "Utility", serviceName: "audio.mojom.AudioService" });
    await settle(2);
    assert.equal(signInLists.length, 1);
    app.emit("child-process-gone", {}, { type: "Utility", serviceName: "network.mojom.NetworkService" });
    await settle(2);
    assert.equal(signInLists.length, 2, "set again when Chromium's network service restarts");
  });
});

test("clearing browsing data also forgets names and passwords", { skip }, () => withBrowser("clearing", async (browser) => {
  await openTab(browser, "https://clearing.example/");
  cleared.length = 0;
  await browser.user.clearData();
  assert.deepEqual(cleared, ["storage", "cache", "sign-ins", "connections"]);
}));

test("a sign-in waits for the user, and what they type reaches only the site", { skip }, () => withBrowser("prompt", async (browser) => {
  const url = "http://portal.example:8080/";
  const tab = await openTab(browser, url);
  const seen = [];
  const before = diagnosticEvents().length;
  const asked = challenge(tab.contents, { url });
  assert.deepEqual([asked.prevented, asked.answers], [true, []], "held, not cancelled by Electron");
  const shown = tab.shown();
  assert.deepEqual(shown, { id: shown.id, site: "portal.example:8080", proxy: false, embedded: false, page: "", encrypted: false, refused: false, newPage: true });

  // What the model gets: that the site asks, and that only the user can answer.
  const result = await browser.run("press", { tab: tab.id, key: "Tab" }, {});
  assert.deepEqual(result.sign_in_request, { site: "portal.example:8080", origin: "http://portal.example:8080", answered_by: "the user" });
  assert.match(result.note, /^portal\.example:8080 asks the user to sign in\. Only the user can, in the Browser panel/);
  assert.equal((await browser.run("tabs", {}, {})).tabs[0].waiting_for_user, "sign-in");
  seen.push(result);

  assert.throws(() => browser.user.signIn(tab.id, "c1", NAME, PASSWORD), (error) => /Invalid sign-in request/.test(error.message) && !error.message.includes(PASSWORD));
  assert.throws(() => browser.user.signIn(tab.id, shown.id, " ", PASSWORD), /Enter a user name/);
  assert.throws(() => browser.user.signIn(tab.id, shown.id, NAME, `${PASSWORD}\r\nX: y`), (error) => !error.message.includes(PASSWORD));
  assert.equal(asked.answers.length, 0);
  const other = await openTab(browser, "http://portal.example:8080/other");
  assert.equal(browser.user.signIn(other.id, shown.id, NAME, PASSWORD), false, "another tab has no such request");
  assert.equal(browser.user.signIn(tab.id, shown.id, NAME, PASSWORD), true);
  seen.push(browser.view());
  assert.deepEqual(asked.answers, [[NAME, PASSWORD]]);
  assert.equal(browser.user.signIn(tab.id, shown.id, NAME, PASSWORD), false, "answered once");
  assert.equal(tab.shown(), null);
  seen.push(await browser.run("press", { tab: tab.id, key: "Tab" }, {}), await browser.run("tabs", {}, {}), browser.view(), diagnosticEvents().slice(before));
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(`${NAME}|${PASSWORD}`));
  assert.ok(diagnosticEvents().slice(before).some((event) => JSON.stringify(event).includes("browser_sign_in")));
  assert.doesNotMatch(JSON.stringify(diagnosticEvents().slice(before)), /portal\.example/, "diagnostics do not name the site");
}));

test("Cancel, a new address, Stop and closing the tab cancel the request", { skip }, () => withBrowser("cancel", async (browser) => {
  const url = "https://cancel.example/";
  const tab = await openTab(browser, url);
  const ends = {
    cancel: () => browser.user.signIn(tab.id, tab.shown().id, null, ""),
    navigation: () => tab.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://next.example/" }),
    stop: () => browser.user.stop(tab.id),
    close: () => browser.user.close(tab.id),
  };
  for (const [name, end] of Object.entries(ends)) {
    const asked = challenge(tab.contents, { url, info: { realm: name } });
    assert.ok(tab.shown(), name);
    end();
    assert.deepEqual(asked.answers, [[]], name);
  }
  // Not one of the browser's live tabs: left to Electron, which cancels it.
  const late = challenge(tab.contents, { url });
  assert.deepEqual([late.prevented, late.answers], [false, []]);
}));

test("one prompt answers a page's identical requests, and a tab stops asking after repeated failures", { skip }, () => withBrowser("limit", async (browser) => {
  const url = "https://limit.example/";
  const tab = await openTab(browser, url);
  const images = [1, 2, 3].map(() => challenge(tab.contents, { url }));
  browser.user.signIn(tab.id, tab.shown().id, NAME, PASSWORD);
  assert.deepEqual(images.map((asked) => asked.answers), Array(3).fill([[NAME, PASSWORD]]));
  assert.equal(tab.shown(), null, "one prompt for all three");

  // The realm is the server's to choose, and changes nothing.
  const refused = { url, details: { firstAuthAttempt: false } };
  for (let tries = 1; tries < MAX_SIGN_IN_TRIES; tries++) {
    challenge(tab.contents, { ...refused, info: { realm: `random ${tries}` } });
    assert.equal(tab.shown().refused, true, "says the last one was not accepted");
    browser.user.signIn(tab.id, tab.shown().id, NAME, PASSWORD);
  }
  assert.deepEqual(challenge(tab.contents, { ...refused, info: { realm: "random" } }).answers, [[]], "cancelled without another prompt");
  assert.deepEqual(challenge(tab.contents, { url, info: { realm: "new load" } }).answers, [[]], "a load that never got its answer is no proof either");
  assert.equal(tab.shown(), null);
  // Another host, or another port of this one, has its own count.
  for (const elsewhere of ["https://other.example/", "https://limit.example:8443/"]) {
    assert.deepEqual(challenge(tab.contents, { url: elsewhere }).answers, [], elsewhere);
    browser.user.signIn(tab.id, tab.shown().id, null, "");
  }
  // A page that loads itself again and again cannot keep asking after Cancel.
  browser.user.reload(tab.id);
  for (let tries = 0; tries < MAX_SIGN_IN_TRIES; tries++) {
    challenge(tab.contents, { url });
    assert.ok(tab.shown(), "the user's reload lets it ask again");
    browser.user.signIn(tab.id, tab.shown().id, null, "");
  }
  assert.deepEqual(challenge(tab.contents, { url }).answers, [[]]);
  // A password the site took is not a failure: signing in again later still asks.
  browser.user.reload(tab.id);
  let id = 100;
  for (const [answered, statusCode] of [["onResponseStarted", 200], ["onBeforeRedirect", 302], ["onResponseStarted", 404], ["onResponseStarted", 200]]) {
    ended("onSendHeaders", tab.contents, url, { id: ++id });
    challenge(tab.contents, { url });
    browser.user.signIn(tab.id, tab.shown().id, NAME, PASSWORD);
    ended(answered, tab.contents, url, { id, statusCode });
    ended("onCompleted", tab.contents, url, { id });
  }
  for (let tries = 0; tries < MAX_SIGN_IN_TRIES; tries++) {
    ended("onSendHeaders", tab.contents, url, { id: ++id });
    challenge(tab.contents, { url });
    browser.user.signIn(tab.id, tab.shown().id, NAME, PASSWORD);
    ended("onResponseStarted", tab.contents, url, { id, statusCode: 401 });
    ended("onCompleted", tab.contents, url, { id });
  }
  assert.deepEqual(challenge(tab.contents, { url }).answers, [[]], "a 401 is one");
  browser.user.reload(tab.id);
  const many = Array.from({ length: MAX_SIGN_IN_REQUESTS + 1 }, (_, index) => challenge(tab.contents, { url, info: { realm: `area ${index}` } }));
  assert.deepEqual(many.map((asked) => asked.answers.length), [...Array(MAX_SIGN_IN_REQUESTS).fill(0), 1]);
  for (let tries = 0; tries < MAX_SIGN_IN_TRIES; tries++) browser.user.signIn(tab.id, tab.shown().id, null, "");
  assert.equal(tab.shown(), null, "those already waiting do not get past the limit");
  assert.ok(many.every((asked) => asked.answers.length === 1));
}));

test("frames of other sites share one limit in a tab, whatever hosts they use", { skip }, () => withBrowser("frames", async (browser) => {
  const tab = await openTab(browser, "https://news.example/");
  const ask = (host) => challenge(tab.contents, { url: `https://${host}/`, details: frame });
  for (let tries = 0; tries < MAX_SIGN_IN_TRIES; tries++) {
    assert.deepEqual(ask(`r${tries}.ads.example`).answers, []);
    browser.user.signIn(tab.id, tab.shown().id, null, "");
  }
  assert.deepEqual(ask("r9.ads.example").answers, [[]]);
  assert.deepEqual(ask("news.example").answers, [], "the page's own site still asks");
}));

test("one answer never reaches another host, port or proxy", { skip }, () => withBrowser("keys", async (browser) => {
  const url = "https://keys.example/";
  const tab = await openTab(browser, url);
  const first = challenge(tab.contents, { url, details: frame });
  const others = [{ host: "evil.example" }, { port: 8443 }, { isProxy: true }, { realm: "other" }, { scheme: "digest" }].map((info) => challenge(tab.contents, { url, info, details: frame }));
  browser.user.signIn(tab.id, tab.shown().id, NAME, PASSWORD);
  assert.deepEqual(first.answers, [[NAME, PASSWORD]]);
  assert.deepEqual(others.map((asked) => asked.answers), Array(5).fill([]));
}));

// Reproduced in Electron: http://host:443 joined the prompt of https://host.
test("requests the prompt would show differently never share an answer", { skip }, () => withBrowser("shown", async (browser) => {
  // Not port 443: the prompt leaves it out for https only, which would differ too.
  const secure = { url: "https://def.example:8443/ok/a", details: frame };
  const plain = { url: "http://def.example:8443/ok/b", details: frame };
  for (const [first, second, warned] of [[secure, plain, [false, true]], [plain, secure, [true, false]]]) {
    const tab = await openTab(browser, "https://news.example/");
    const asked = [first, second].map((each) => challenge(tab.contents, each));
    for (const [index, warning] of warned.entries()) {
      assert.equal(signInText(tab.shown()).warning !== "", warning);
      browser.user.signIn(tab.id, tab.shown().id, NAME, PASSWORD);
      assert.deepEqual(asked.map(({ answers }) => answers.length), index ? [1, 1] : [1, 0]);
    }
    browser.user.close(tab.id);
  }
  // Every word of the prompt: a frame or the page itself, and "not accepted".
  for (const [name, details] of [["frame", frame], ["again", { firstAuthAttempt: false }]]) {
    const url = `https://${name}.example/`;
    const tab = await openTab(browser, url);
    challenge(tab.contents, { url });
    browser.user.signIn(tab.id, tab.shown().id, NAME, "wrong");
    challenge(tab.contents, { url });
    const other = challenge(tab.contents, { url, details });
    browser.user.signIn(tab.id, tab.shown().id, NAME, PASSWORD);
    assert.deepEqual(other.answers, [], name);
    assert.ok(tab.shown().embedded || tab.shown().refused, name);
  }
}));

test("a prompt goes when the frame or image that asked is gone", { skip }, () => withBrowser("gone", async (browser) => {
  const tab = await openTab(browser, "https://news.example/");
  const [a, b] = ["https://ads.example/a", "https://ads.example/b"];
  const asked = [a, b].map((url) => challenge(tab.contents, { url, details: frame }));
  ended("onErrorOccurred", { id: 999_999 }, a);
  ended("onErrorOccurred", tab.contents, "https://ads.example/other");
  ended("onErrorOccurred", tab.contents, a);
  assert.ok(tab.shown(), "one of the two still waits");
  ended("onErrorOccurred", tab.contents, b);
  assert.equal(tab.shown(), null);
  assert.deepEqual(asked.map(({ answers }) => answers), [[[]], [[]]]);
  // Electron does not name the page of a frame that is already gone, only the
  // request. Another tab waiting at the same address keeps its prompt.
  const twin = await openTab(browser, "https://news.example/twin");
  const waiting = [[tab, 1], [twin, 2]].map(([each, id]) => {
    ended("onSendHeaders", each.contents, a, { id });
    return challenge(each.contents, { url: a, details: frame });
  });
  ended("onErrorOccurred", { id: undefined }, a, { id: 3 });
  assert.ok(tab.shown() && twin.shown(), "a load nobody knows");
  ended("onErrorOccurred", { id: undefined }, a, { id: 1 });
  assert.equal(tab.shown(), null);
  assert.ok(twin.shown());
  ended("onSendHeaders", tab.contents, a, { id: 4 });
  challenge(tab.contents, { url: a, details: frame });
  browser.user.close(tab.id);
  ended("onErrorOccurred", { id: undefined }, a, { id: 4 });
  assert.deepEqual([twin.shown() !== null, waiting[1].answers], [true, []], "closing a tab leaves its twin's prompt alone");
}));

test("two frames at one address each keep their own prompt", { skip }, () => withBrowser("same-address", async (browser) => {
  const url = "https://ads.example/new-area";
  const tab = await openTab(browser, "https://news.example/");
  const ask = (id, realm, details) => {
    ended("onSendHeaders", tab.contents, url, { id });
    return challenge(tab.contents, { url, info: { realm }, details: { ...frame, ...details } });
  };
  const [first, second] = [ask(11, "one"), ask(12, "two")];
  const shown = tab.shown().id;
  ended("onErrorOccurred", { id: undefined }, url, { id: 12 });
  assert.deepEqual([tab.shown()?.id, first.answers, second.answers], [shown, [], [[]]], "the second frame was removed");
  // Refused, it asks again under the same id, before or after a third asks.
  browser.user.signIn(tab.id, shown, NAME, "wrong");
  const third = ask(13, "three");
  const again = ask(11, "four", { firstAuthAttempt: false });
  ended("onErrorOccurred", { id: undefined }, url, { id: 11 });
  assert.deepEqual([third.answers, again.answers], [[], [[]]]);
  assert.ok(tab.shown());
}));

// Any frame can ask. With the keyboard moved, the rest of a password typed in
// the page would go to whoever asked, or into the message box.
test("nothing a page causes moves the keyboard to Gizmo's window", { skip }, () => withBrowser("keyboard", async (browser) => {
  browser.attachWindow(new StandInWindow());
  browser.user.setBounds({ x: 0, y: 0, width: 600, height: 400 });
  const id = browser.user.open("https://bank.example/");
  const contents = created.at(-1);
  let token;
  contents.onCommand = async (_method, params) => { token ??= /"([a-f0-9]{24})"/.exec(params?.source ?? "")?.[1]; return {}; };
  await settle(3);
  focused.length = 0;
  challenge(contents, { url: "https://evil.example/", details: frame });
  app.emit("select-client-certificate", { preventDefault() {} }, contents, "https://bank.example/", [], () => {});
  contents.debugger.emit("message", {}, "Fetch.requestPaused", { requestId: "1",
    request: { url: `https://bank.example${DIALOG_PATH}${token}?d=${encodeURIComponent(JSON.stringify({ type: "confirm", message: "Sure?" }))}` } });
  await settle(2);
  const shown = browser.view().tabs.find((tab) => tab.id === id);
  assert.deepEqual([shown.signIn.site, shown.certificate.site, shown.dialog.message], ["evil.example", "bank.example", "Sure?"]);
  assert.deepEqual(focused, []);
  // Measured in the pinned Electron: without this, a page that loads takes it.
  assert.equal(contents.options?.webPreferences?.focusOnNavigation ?? "not recorded", false);
  browser.user.reload(id);
  browser.user.navigate(id, "https://typed.example/");
  await settle(3);
  assert.deepEqual(focused, [], "nor does a load by itself: the panel asks for it (prompt-keyboard.test.js)");
}));

test("a tab that waits for a sign-in stays loaded, and its page is not waited for", { skip }, () => withBrowser("waiting", async (browser) => {
  browser.showChat("chat-aaaaaaaaaaaa");
  const url = "https://waits.example/";
  const tab = await openTab(browser, url);
  const asked = challenge(tab.contents, { url });
  const idle = await openTab(browser, "https://idle.example/");
  browser.showChat("chat-bbbbbbbbbbbb");
  await openTab(browser, "https://third.example/");
  assert.deepEqual([tab.contents.destroyed, idle.contents.destroyed], [false, true], "the idle one made room");
  assert.deepEqual(asked.answers, []);
}, { maxLoadedTabs: 2, computerForChat: () => null }));

test("a waiting sign-in holds the page driver", { skip }, () => withBrowser("driver", async (browser) => {
  const url = "https://held.example/";
  const tab = await openTab(browser, url);
  tab.contents.isLoadingMainFrame = () => true;
  challenge(tab.contents, { url });
  const told = await Promise.race([browser.run("press", { tab: tab.id, key: "Tab" }, {}), wait(3_000, null, { ref: false })]);
  assert.match(told?.note ?? "still waiting for the page", /asks the user to sign in/);
}));

test("closing Gizmo cancels what still waits", { skip }, async () => {
  let asked;
  await withBrowser("closing", async (browser) => {
    const tab = await openTab(browser, "https://closing.example/last");
    asked = challenge(tab.contents, { url: "https://closing.example/last" });
    // Chromium can report the page gone only after the tabs are.
    tab.contents.close = () => {};
  });
  assert.deepEqual(asked.answers, [[]]);
});

test("a change to the list applies at once, and only a removed site is signed out", { skip: skip || (process.platform !== "win32" && "the list is only for Windows") }, () => withBrowser("changes", async (browser) => {
  await openTab(browser, "https://changes.example/");
  signInLists.length = 0; cleared.length = 0;
  await browser.user.addSignInHost("changes.example");
  assert.match(signInLists.at(-1), /,changes\.example(?:,|$)/);
  assert.deepEqual(cleared, [], "adding a host breaks no connection");
  await browser.user.removeSignInHost("changes.example");
  assert.doesNotMatch(signInLists.at(-1), /changes\.example/);
  assert.deepEqual(cleared, ["sign-ins", "connections"]);
}));

test("whoever asks is named, or nobody is asked", { skip }, () => withBrowser("names", async (browser) => {
  const main = { url: "https://x.example/", isMainFrame: true, isRequestForNavigation: true };
  for (const [host, shown] of [["bank!.example", "bank%21.example"], ["e(v)il.example", "e%28v%29il.example"], ["a%20b.example", "a%20b.example"], ["a_b.example", "a_b.example"], ["[::1]", "[::1]"], ["bücher.example", "b%C3%BCcher.example"]]) {
    const asker = signInAsker(main, { host, port: 443 }, "");
    assert.equal(asker.site, shown);
    assert.ok(signInText(asker).asks.startsWith(`${shown} asks`));
    assert.ok(signInWaitNote(asker).startsWith(`${shown} asks`));
  }
  assert.equal(signInAsker({ ...main, isMainFrame: false }, { host: "a.example", port: 443 }, "https://bank!.example/").page, "bank%21.example");
  const tab = await openTab(browser, "https://names.example/");
  for (const host of ["", undefined, `${"a".repeat(300)}.example`, `${"!".repeat(100)}.example`]) {
    assert.deepEqual(challenge(tab.contents, { url: "https://names.example/", info: { host } }).answers, [[]], String(host));
  }
  assert.equal(tab.shown(), null);
  assert.equal(browserViewOf({ tabs: [{ id: "t1", signIn: { id: "s1", site: "" } }] }).tabs[0].signIn, null);
  assert.equal(promptAnnouncement({ url: "", signIn: { site: "a.example" } }), "a.example asks you to sign in. Answer below the address bar in the Browser panel.");
  assert.equal(promptAnnouncement({ url: "" }), "");
}));

test("the prompt names a frame of another site, a proxy and a connection that is not encrypted", () => {
  const info = { isProxy: false, host: "ads.example", port: 443 };
  const main = { url: "https://ads.example/", isMainFrame: true, isRequestForNavigation: true };
  const frame = { url: "https://ads.example/f", isMainFrame: false, isRequestForNavigation: true };
  assert.deepEqual(signInAsker(main, info, "https://old.example/"), { site: "ads.example", proxy: false, embedded: false, page: "", encrypted: true });
  assert.deepEqual(signInAsker(frame, info, "https://news.example/a"), { site: "ads.example", proxy: false, embedded: true, page: "news.example", encrypted: true });
  assert.equal(signInAsker({ ...frame, isMainFrame: true, isRequestForNavigation: false }, info, "https://news.example/").page, "news.example", "an image in the page");
  const proxy = signInAsker(main, { isProxy: true, host: "proxy.example", port: 8080 }, "");
  assert.deepEqual(proxy, { site: "proxy.example:8080", proxy: true, embedded: false, page: "", encrypted: false });

  assert.deepEqual(signInText(signInAsker(frame, info, "https://news.example/a")),
    { asks: "ads.example asks you to sign in", where: "Part of the page on news.example asks, not news.example itself.", warning: "" });
  assert.match(signInText(proxy).asks, /^The proxy proxy\.example:8080 asks/);
  assert.match(signInText(proxy).warning, /may not be encrypted/);
  assert.match(signInText(signInAsker({ ...main, url: "http://ads.example/" }, { ...info, port: 80 }, "")).warning, /not encrypted/);
  assert.throws(() => checkSignInAnswer("s1", "a".repeat(257), ""), /user name/);
  // The renderer shows only a well-formed request, and treats what is missing as unsafe.
  const view = browserViewOf({ tabs: [{ id: "t1", signIn: { id: "s1", site: "a.example" } }, { id: "t2", signIn: { id: "c1", site: "a.example" } }],
    waiting: [{ chat: "chat-0123456789ab", kind: "sign-in" }] });
  assert.deepEqual(view.tabs.map((tab) => tab.signIn), [{ id: "s1", site: "a.example", page: "", proxy: false, embedded: false, encrypted: false, refused: false, newPage: false }, null]);
  assert.equal(view.waiting[0].kind, "sign-in");
});

test("nobody is there to sign in: an unattended run, or a closed window, reports the site", { skip }, () => withBrowser("unattended", async (browser) => {
  const url = "https://nightly.example/";
  const run = { run: "run-1", unattended: true };
  const opened = await browser.run("open", { url }, run);
  const asked = challenge(contentsOf(url), { url });
  const told = await browser.run("press", { tab: opened.tab, key: "Tab" }, run);
  assert.equal(told.sign_in_request.site, "nightly.example");
  assert.match(told.note, /^nightly\.example asks the user to sign in, and nobody is watching this unattended run.*end the run and report which site needs the user/);
  assert.deepEqual(browser.view().waiting, [], "a run's tab never asks in the panel");
  browser.endRun("run-1");
  assert.deepEqual(asked.answers, [[]]);
  // A proxy is not a site.
  const behind = await browser.run("open", { url: "https://behind.example/" }, { run: "run-2", unattended: true });
  challenge(contentsOf("https://behind.example/"), { url: "https://behind.example/", info: { isProxy: true, host: "proxy.example", port: 8080 } });
  const proxied = await browser.run("press", { tab: behind.tab, key: "Tab" }, { run: "run-2", unattended: true });
  assert.deepEqual(proxied.sign_in_request, { proxy: "proxy.example:8080", origin: "https://behind.example", answered_by: "the user" });
  const handed = await browser.run("show", { tab: behind.tab, reason: "Sign in", wait: true }, { run: "run-2", unattended: true });
  assert.deepEqual(handed.sign_in_request, proxied.sign_in_request, "handing the tab over names who asks too");
  assert.match(proxied.note, /^The network's proxy proxy\.example:8080 asks the user to sign in.*report which proxy needs the user/);
  assert.doesNotMatch(proxied.note, /\bsite\b/);

  const tab = await openTab(browser, "https://later.example/");
  await browser.run("press", { tab: tab.id, key: "Tab" }, {});
  browser.continueWithoutWindow();
  challenge(tab.contents, { url: "https://later.example/" });
  assert.match((await browser.run("press", { tab: tab.id, key: "Tab" }, {})).note, /later\.example asks the user to sign in, and Gizmo's window is closed/);
}));

// The browser's quit waits for the profiles that clear their sign-ins (#1607).
// The window may still be open then: Windows is signing out.
test("a waiting prompt does not hold up a quit, and nothing gets the keyboard then", { skip }, async () => {
  const { setClearsOnQuit } = await import("../src/browser/clear-on-quit.js");
  const sent = [];
  await setClearsOnQuit(null, true);
  try {
    await withBrowser("quitting", async (browser) => {
      browser.attachWindow(new StandInWindow());
      browser.user.setBounds({ x: 0, y: 0, width: 600, height: 400 });
      const waiting = await openTab(browser, "https://waits.example/");
      const asked = challenge(waiting.contents, { url: "https://waits.example/" });
      const answered = await openTab(browser, "https://answered.example/");
      const replied = challenge(answered.contents, { url: "https://answered.example/" });
      browser.user.signIn(answered.id, answered.shown().id, NAME, PASSWORD);
      const tab = await openTab(browser, "https://quiet.example/");
      assert.equal(browser.user.focusPage(tab.id), true, "before the quit it can be given");
      await settle(2);
      [focused.length, sent.length] = [0, 0];
      const pages = created.filter((contents) => !contents.isDestroyed());
      const began = performance.now(), quit = browser.quit();
      assert.deepEqual(asked.answers, [[]], "cancelled at once, without a name or password");
      assert.deepEqual(replied.answers, [[NAME, PASSWORD]]);
      const late = challenge(answered.contents, { url: "https://answered.example/", details: { firstAuthAttempt: false } });
      ended("onErrorOccurred", waiting.contents, "https://waits.example/");
      for (const contents of pages) { contents.emit("render-process-gone", {}, { reason: "killed" }); contents.emit("focus"); }
      for (const { id } of [waiting, answered, tab]) assert.throws(() => browser.user.focusPage(id), /tab/i);
      assert.throws(() => browser.user.signIn(waiting.id, "s1", NAME, PASSWORD), /tab/i);
      await quit;
      assert.ok(performance.now() - began < 1_000, "nothing waits for the user");
      assert.deepEqual([late.prevented, late.answers], [false, []], "Electron cancels a later one");
      assert.deepEqual(focused, []);
      assert.deepEqual(sent.filter(({ type }) => type === "browser-page-focus"), []);
    }, { send: (event) => sent.push(event) });
  } finally { await setClearsOnQuit(null, false); }
});

test("a chat out of view is marked, and only its own panel can answer", { skip }, async () => {
  const requests = [];
  await withBrowser("chats", async (browser) => {
    browser.attachWindow(new StandInWindow());
    const [a, b] = ["chat-aaaaaaaaaaaa", "chat-bbbbbbbbbbbb"];
    browser.showChat(b);
    const tab = await openTab(browser, "https://two.example/");
    browser.showChat(a);
    const asked = challenge(tab.contents, { url: "https://two.example/" });
    assert.deepEqual(browser.view().waiting, [{ chat: b, kind: "sign-in" }]);
    assert.deepEqual(requests, [{ chatId: b, kind: "sign-in" }], "no site or sign-in details");
    assert.throws(() => browser.user.signIn(tab.id, "s1", NAME, PASSWORD), /not open for this bot/);
    assert.deepEqual(asked.answers, []);
  }, { onHandoff: (request) => requests.push(request), computerForChat: () => null });
});
