// Who has the keyboard around a prompt a web page causes (#1606): every way
// into and out of one, as a table. The rule (src/desktop/renderer/
// prompt-keyboard.js) runs against the real browser manager with a stand-in
// for Electron; the panel's part is a few lines below. The real window is
// checked by test/helpers/prompt-keyboard-smoke.js.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("prompt-keyboard");
const { createBrowserManager, app, created, settle, skip, requestEvents, focused, StandInWindow } = await standInBrowser();
const { createPromptKeyboard, TYPING_WINDOW_MS } = await import("../src/desktop/renderer/prompt-keyboard.js");
const { browserViewOf } = await import("../src/desktop/renderer/browser-panel-view.js");
const { DIALOG_PATH } = await import("../src/browser/page-dialogs.js");

const OPENER = "https://opener.example/", PORTAL = "https://portal.example/", PAUSE = TYPING_WINDOW_MS;
let nextRequest = 1;
const NAME = "jane", PASSWORD = "not-a-real-password";
const WHO = [
  { who: "top page, site", embedded: false, proxy: false }, { who: "frame, site", embedded: true, proxy: false },
  { who: "top page, proxy", embedded: false, proxy: true }, { who: "frame, proxy", embedded: true, proxy: true },
];

function openBrowser(name) {
  let heard = () => {};
  const browser = createBrowserManager({ profilePath: join(fixture, name), computerForChat: () => null, send: (event) => heard(event) });
  return Object.assign(browser, { onSend(listener) { heard = listener; } });
}

// The window: the browser manager, the rule, and what BrowserPanel.jsx does
// with both. focus: what has the keyboard as far as the system knows.
async function openWindow(browser, { embedded, proxy }) {
  // asks: the id of the request that asks. dom: what the panel itself has focused,
  // also while the page has the keyboard. front: Gizmo's window is the one in use.
  let asks = 0, dom = "gizmo", front = true, loading = false;
  let time = 1_000_000, focus = "gizmo", shown = [], panel = true, facts = null, used = false, chat = "chat-aaaaaaaaaaaa";
  const refused = proxy ? 407 : 401;
  browser.showChat(chat);
  const window = new StandInWindow();
  window.isFocused = () => front;
  browser.attachWindow(window);
  const keyboard = createPromptKeyboard({ now: () => time, focusPage: (id, done) => done(browser.user.focusPage(id)) });
  browser.onSend((event) => { if (event.type === "browser-page-focus") { if (event.focused) focus = "page"; keyboard.pageFocused(event.focused); } });
  const sent = (url) => requestEvents.onSendHeaders({ id: asks, webContentsId: w.contents.id, url });
  // The user is in Gizmo's window: in the prompt, or elsewhere.
  const at = (where) => { focus = dom = where; };
  const w = {
    keyboard, browser,
    // A turn of the panel: prompts that went, what is on display, then focus.
    sync() {
      const view = browserViewOf(browser.view());
      const tab = panel ? view.tabs.find(({ id }) => id === view.activeTabId) : null;
      const prompts = [["dialog", tab?.dialog], ["certificate", tab?.certificate], ["sign-in", tab?.signIn]].filter(([, prompt]) => prompt)
        .map(([kind, prompt]) => ({ id: `${tab.id}:${prompt.id}`, wire: prompt.id, tab: tab.id, kind, newPage: prompt.newPage }));
      for (const gone of shown.filter(({ id }) => !prompts.some((each) => each.id === id))) {
        keyboard.promptLeft(gone.id, { ...gone, engaged: dom === "prompt" && used });
        if (focus === "prompt") focus = "gizmo";
        if (dom === "prompt") dom = "gizmo";
      }
      const next = panel ? { tab: tab?.id ?? null, prompts: prompts.map(({ id }) => id), sent: tab?.signInSent ?? "", commits: tab?.commits ?? 0, loading: tab?.loading === true } : null;
      if (JSON.stringify(next) !== JSON.stringify(facts)) keyboard.show(next);
      facts = next;
      if (focus === "gizmo" && prompts.some(({ id }) => !shown.some((each) => each.id === id))) { at("prompt"); used = false; }
      shown = prompts;
      return w;
    },
    display(on = true) { browser.user.setBounds(on ? { x: 0, y: 0, width: 600, height: 400 } : null); keyboard.displayed(on); return w.sync(); },
    pass(ms) { time += ms; return w; },
    // What the user does.
    click(where) {
      if (where === "page") w.contents.emit("focus");
      else { if (focus === "page") { w.contents.emit("blur"); keyboard.windowFocused(); } keyboard.release(); at(where); }
      used = true;
      return w.sync();
    },
    // The keyboard comes to the prompt without a click or a key.
    moved() { at("prompt"); used = true; return w; },
    // Another program comes in front of Gizmo, or goes.
    inFront(value) { front = value; if (front && focus !== "page") keyboard.windowFocused(); return w.sync(); },
    key(key, extra) {
      const verdict = keyboard.key({ key, code: "", ...extra }, { inControl: focus !== "body" });
      used = true;
      if (verdict === "land") at(shown.length ? "prompt" : "gizmo");
      return verdict;
    },
    shortcut(key, work, extra) { assert.equal(w.key(key, { ctrlKey: true, ...extra }), "pass"); if (!shown.length) at("gizmo"); work(); return w.sync(); },
    async answer(name = NAME) {
      const [{ id, wire, tab, kind, newPage }] = shown;
      if (kind === "sign-in") { keyboard.answered(id, name === null ? "cancelled" : "sent", { newPage }); browser.user.signIn(tab, wire, name, name === null ? "" : PASSWORD); }
      else if (kind === "certificate") { keyboard.answered(id, "loads"); browser.user.chooseCertificate(tab, wire, null); }
      else { keyboard.answered(id, "answered"); await browser.user.answerDialog(tab, wire, true); }
      await settle(2);
      return w.sync();
    },
    back() { w.contents.entries.push({ url: `${OPENER}#x`, title: "" }); w.contents.active = 2; keyboard.expectPage(facts.tab); browser.user.back(facts.tab); return w.sync(); },
    start(url = PORTAL) { loading = true; w.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url }); return w.sync(); },
    async typeAddress(url, { covered = false, loads = true } = {}) {
      w.click("gizmo");
      if (covered) w.display(false);
      const tab = facts.tab;
      keyboard.expectPage(tab);
      browser.user.navigate(tab, url);
      if (loads) await settle(4);
      return w.sync();
    },
    // What the site or the page does.
    ask(details = {}, url = PORTAL, { goesOn = details.firstAuthAttempt === false } = {}) {
      if (!goesOn) { asks = nextRequest++; sent(url); }
      if (!embedded) loading = true;
      app.emit("login", { preventDefault() {} }, w.contents, { url, firstAuthAttempt: true, isMainFrame: !embedded, isRequestForNavigation: true, ...details },
        { isProxy: proxy, scheme: "basic", host: proxy ? "proxy.example" : new URL(url).hostname, port: 443, realm: "r" }, () => {});
      return w.sync();
    },
    refuse: () => w.ask({ firstAuthAttempt: false }),
    reply(statusCode = 200, url = PORTAL) { requestEvents.onResponseStarted({ id: asks, webContentsId: w.contents.id, url, statusCode }); return w.sync(); },
    // Another request of the page's to the same address. Returns its reply.
    other() {
      const request = { id: nextRequest++, webContentsId: w.contents.id, url: PORTAL };
      requestEvents.onSendHeaders(request);
      return (statusCode) => { requestEvents.onResponseStarted({ ...request, statusCode }); requestEvents.onCompleted({ ...request, statusCode }); return w.sync(); };
    },
    refusedFor: (url) => w.reply(refused, url),
    redirect(redirectURL) { requestEvents.onBeforeRedirect({ id: asks, webContentsId: w.contents.id, url: PORTAL, redirectURL, statusCode: 302 }); sent(redirectURL); return w.sync(); },
    fail(url = PORTAL) { requestEvents.onErrorOccurred({ id: asks, webContentsId: w.contents.id, url }); return w.sync(); },
    // The load turned out to be a download, or had no content.
    noPage() { loading = false; w.contents.emit("did-stop-loading"); return w.sync(); },
    commit(url = PORTAL) { loading = false; w.contents.emit("did-navigate", {}, url, 200); return w.sync(); },
    pushState() { w.contents.emit("did-navigate-in-page", {}, `${OPENER}#x`, true); return w.sync(); },
    leavePage() { w.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://next.example/" }); return w.sync(); },
    certificate() { app.emit("select-client-certificate", { preventDefault() {} }, w.contents, PORTAL, [], () => {}); return w.sync(); },
    dialog() {
      w.contents.debugger.emit("message", {}, "Fetch.requestPaused", { requestId: "1",
        request: { url: `${OPENER.slice(0, -1)}${DIALOG_PATH}${w.token}?d=${encodeURIComponent(JSON.stringify({ type: "confirm", message: "Sure?" }))}` } });
      return w.sync();
    },
    showBot(id) { chat = id; browser.showChat(id); return w.sync(); },
    openTab(url = "https://other.example/") { return browser.user.open(url); },
    panel(on) { panel = on; if (!on) browser.user.setBounds(null); return w.sync(); },
    // The request that asked ended, and the panel has not heard of it yet.
    gone() { requestEvents.onErrorOccurred({ id: asks, webContentsId: w.contents.id, url: PORTAL }); },
    signIn: () => browserViewOf(browser.view()).tabs.find(({ id }) => id === w.tab).signIn,
    // The one place that has the keyboard now.
    place: () => (focus === "page" ? "page" : keyboard.held() ? "nowhere" : focus),
  };
  w.tab = browser.user.open(OPENER);
  w.contents = created.at(-1);
  w.contents.isLoadingMainFrame = () => loading;
  w.contents.onCommand = async (_method, params) => { w.token ??= /"([a-f0-9]{24})"/.exec(params?.source ?? "")?.[1]; return {}; };
  await settle(4);
  w.start(OPENER);
  loading = false;
  w.display();
  return w;
}

// The user is in the prompt, half way through a password.
const typing = (w) => { w.ask().click("prompt"); w.key("R"); };
const answered = async (w) => { typing(w); await w.answer(); };

// [what happens, how, who has the keyboard then (or by who asks)]
const TABLE = [
  ["prompt shown while Gizmo's window has the keyboard", (w) => w.ask(), "prompt"],
  ["prompt shown while the user types in the page", (w) => w.click("page").ask(), "page"],
  ["prompt shown for a typed address", async (w) => { await w.typeAddress(PORTAL, { loads: false }); w.ask(); }, "prompt"],
  ["user types in the prompt", typing, "prompt"],

  ["replaced by the page", (w) => { typing(w); w.fail().ask({}, "https://third.example/"); }, "nowhere"],
  ["replaced in one go by a page's question", (w) => { typing(w); w.gone(); w.dialog(); }, "nowhere"],
  ["replaced, then clicked", (w) => { typing(w); w.fail().ask({}, "https://third.example/").click("prompt"); }, "prompt"],

  ["sent, no reply yet", answered, "nowhere"],
  ["refused", async (w) => { await answered(w); w.refuse(); }, "nowhere"],
  ["refused, typed again without a click", async (w) => { await answered(w); w.refuse(); for (const key of ["j", "Tab", "p", "Enter"]) assert.equal(w.key(key), "drop"); }, "nowhere"],
  ["refused, then clicked", async (w) => { await answered(w); w.refuse().click("prompt"); }, "prompt"],
  ["refused, then two unhurried Tabs", async (w) => {
    await answered(w); w.refuse();
    assert.equal(w.key("Tab"), "drop");
    assert.deepEqual([w.pass(PAUSE).key("Tab"), w.key("Tab"), w.pass(PAUSE).key("Tab")], ["land", "drop", "pass"]);
  }, "prompt"],
  ["refused, sent again and accepted", async (w) => { await answered(w); w.refuse().click("prompt"); await w.answer(); w.reply().commit(); }, "page"],
  ["refused for good", async (w) => { await answered(w); w.refusedFor(); }, "nowhere"],
  ["redirected to another request", async (w) => { await answered(w); w.redirect("https://portal.example/again").ask({ firstAuthAttempt: false }, "https://portal.example/again"); }, "nowhere"],
  // Electron may call that its first attempt or not.
  ...[true, false].map((firstAuthAttempt) => [`redirected to another request, and let in there (first attempt: ${firstAuthAttempt})`, async (w) => {
    await answered(w); w.redirect("https://portal.example/again").ask({ firstAuthAttempt }, "https://portal.example/again", { goesOn: true }).click("prompt");
    await w.answer(); w.reply().commit();
  }, "page"]),
  ["refused, and another request of the page's to that address is let in", async (w) => { await answered(w); w.other()(200); w.refuse(); }, "nowhere"],
  ["accepted, but it is not sure which request asked", async (w) => { const other = w.other(); await answered(w); other(200); w.reply().commit(); }, "nowhere"],
  ["redirected, then refused there", async (w) => { await answered(w); w.redirect("https://portal.example/again").refusedFor("https://portal.example/again"); }, "nowhere"],
  ["sent, and the load fails", async (w) => { await answered(w); w.fail(); }, "nowhere"],

  ["accepted, the page not there yet", async (w) => { await answered(w); w.reply(); }, { top: "gizmo", frame: "page" }],
  ["accepted, and the page before it goes on within itself", async (w) => { await answered(w); w.reply().pushState(); }, { top: "gizmo", frame: "page" }],
  ["accepted, and the page is there", async (w) => { await answered(w); w.reply().commit(); }, "page"],
  ["accepted by way of a redirect", async (w) => { await answered(w); w.redirect("https://portal.example/in").reply(200, "https://portal.example/in").commit(); }, "page"],
  ["accepted while the user typed on", async (w) => { await answered(w); w.key("x"); w.reply().commit(); }, "nowhere"],
  ["accepted, and another request follows", async (w) => { await answered(w); w.reply().ask({}, "https://third.example/"); }, { top: "prompt", frame: null }],

  ["accepted, a download, and the page before it goes on to another", async (w) => { await answered(w); w.reply().noPage().commit("https://next.example/"); }, { top: "gizmo", frame: "page" }],
  ["accepted while another program is in front", async (w) => { await answered(w); w.inFront(false).reply().commit(); }, "gizmo"],
  ["accepted while another program is in front, and back", async (w) => { await answered(w); w.inFront(false).reply().commit().inFront(true); }, "page"],
  ["no reply, and the user goes back in the same page", async (w) => { await answered(w); w.click("gizmo"); w.back().pushState(); }, { top: null, frame: "gizmo" }],
  ["no reply, back in the same page, then it is refused for good", async (w) => { await answered(w); w.click("gizmo"); w.back().pushState().refusedFor(); }, { top: null, frame: "page" }],

  ["cancelled by the page, then a click in the page", (w) => { typing(w); w.fail().click("page"); }, "page"],
  ["sent, then a click in the page", async (w) => { await answered(w); w.click("page"); }, "page"],
  ["sent, a click in the page, then refused", async (w) => { await answered(w); w.key("x"); w.click("page").refuse(); }, "page"],
  ["a click from the prompt into the page, then cancelled by the page", (w) => { typing(w); w.click("page").fail(); }, "page"],
  ["the page lost the keyboard to the prompt, which it then cancels", (w) => { w.click("page").ask().contents.emit("blur"); w.moved().fail(); }, "nowhere"],
  ["the same, by way of another tab", (w) => { w.click("page").openTab(); w.sync().browser.user.activate(w.tab); w.sync().ask().moved().fail(); }, "nowhere"],
  ["a click in the page, which goes on to another and asks", (w) => { w.click("page").contents.emit("blur"); w.contents.emit("focus"); w.commit().ask().fail(); }, "page"],
  ["the same, but back in the prompt before", (w) => { typing(w); w.click("page").click("prompt").fail(); }, "nowhere"],

  ["cancelled by the user", async (w) => { typing(w); await w.answer(null); }, "gizmo"],
  ["cancelled by the user, and the page loads", async (w) => { typing(w); await w.answer(null); w.commit(); }, "gizmo"],
  ["cancelled by the page", (w) => { typing(w); w.fail(); }, "nowhere"],
  ["cancelled by the page, not in use", (w) => { w.ask().click("gizmo").fail(); }, "gizmo"],
  ["cancelled by a navigation of the page's", (w) => { typing(w); w.leavePage(); }, "nowhere"],
  ["sent, and the page navigates", async (w) => { await answered(w); w.leavePage(); }, "nowhere"],
  ["cancelled by the page, then a shortcut", (w) => { typing(w); w.fail().shortcut("j", () => {}); }, "gizmo"],

  ["tab closed by the page", (w) => { typing(w); w.browser.user.close(w.tab); w.sync(); }, "nowhere"],
  ["tab closed by the user (Ctrl+W)", (w) => { typing(w); w.shortcut("w", () => w.browser.user.close(w.tab)); }, "gizmo"],
  ["another tab opened by the page", (w) => { typing(w); w.openTab(); w.sync(); }, "nowhere"],
  ["sent, and another tab opened by the page", async (w) => { await answered(w); w.openTab(); w.sync(); }, "nowhere"],
  ["new tab (Ctrl+T)", (w) => { typing(w); w.shortcut("t", () => w.openTab("")); }, "gizmo"],
  ["next tab (Ctrl+Page Down)", (w) => { const other = w.openTab(); w.browser.user.activate(w.tab); typing(w.sync()); w.shortcut("PageDown", () => w.browser.user.activate(other)); }, "gizmo"],
  ["a text size shortcut does not leave", (w) => { typing(w); w.shortcut("=", () => w.openTab()); }, "nowhere"],
  ["a shortcut long before does not either", (w) => { typing(w); w.shortcut("j", () => {}).pass(10_000); w.openTab(); w.sync(); }, "nowhere"],
  ["nor one before the user went on in the prompt", (w) => { typing(w); w.shortcut("j", () => {}).click("prompt"); w.openTab(); w.sync(); }, "nowhere"],
  ["also by the keyboard", (w) => { typing(w); w.shortcut("j", () => {}); w.key("s"); w.openTab(); w.sync(); }, "nowhere"],
  ["bot switched by itself", (w) => { typing(w); w.showBot("chat-bbbbbbbbbbbb"); }, "nowhere"],
  ["bot switched by the user (Ctrl+2)", (w) => { typing(w); w.shortcut("2", () => w.showBot("chat-bbbbbbbbbbbb")); }, "gizmo"],
  ["next bot (Ctrl+Tab)", (w) => { typing(w); w.shortcut("Tab", () => w.showBot("chat-bbbbbbbbbbbb")); }, "gizmo"],
  ["panel closed by itself", (w) => { typing(w); w.panel(false); }, "nowhere"],
  ["panel closed by the user (Ctrl+Shift+B)", (w) => { typing(w); w.shortcut("B", () => w.panel(false), { shiftKey: true }); }, "gizmo"],

  ["page's question answered", async (w) => { w.dialog().click("prompt"); await w.answer(); }, "page"],
  ["certificate chosen", async (w) => { w.certificate().click("prompt"); await w.answer(); }, "gizmo"],
  ["certificate chosen, and the page is there", async (w) => { w.certificate().click("prompt"); await w.answer(); w.commit(); }, "page"],
  ["certificate chosen, and a sign-in follows", async (w) => { w.certificate().click("prompt"); await w.answer(); w.ask().commit(); }, "prompt"],

  ["typed address", (w) => w.typeAddress("https://typed.example/"), "page"],
  ["typed address, page covered by the suggestions", (w) => w.typeAddress("https://typed.example/", { covered: true }), "gizmo"],
  ["typed address, page uncovered later", async (w) => { await w.typeAddress("https://typed.example/", { covered: true }); w.display(); }, "page"],
  ["typed address, a request before the page is uncovered", async (w) => { await w.typeAddress("https://typed.example/", { covered: true }); w.ask().display(); }, "prompt"],
  ["typed address, user types elsewhere before it is uncovered", async (w) => { await w.typeAddress("https://typed.example/", { covered: true }); w.key("x"); w.display(); }, "gizmo"],
  ["typed address, a request comes and goes before the page is there", async (w) => { await w.typeAddress(PORTAL, { loads: false }); w.ask().fail().commit(); }, "gizmo"],
  ["typed address while another program is in front", async (w) => { await w.typeAddress("https://typed.example/", { loads: false }); w.inFront(false); await settle(4); w.sync(); }, "gizmo"],
  ["typed address of a download, and the page goes on to another", async (w) => { await w.typeAddress(PORTAL, { loads: false }); w.start().noPage().commit("https://next.example/"); }, "gizmo"],
  ["typed address from the start page", async (w) => {
    w.click("gizmo");
    const opened = w.keyboard.expectPage(null), tab = w.openTab("https://typed.example/");
    opened(tab); w.sync();
    await settle(4);
    w.sync();
  }, "page"],
];

for (const who of WHO) {
  test(`the keyboard is in one place after every way out of a prompt: ${who.who}`, { skip }, async () => {
    for (const [index, [what, act, expected]] of TABLE.entries()) {
      const place = typeof expected === "string" ? expected
        : expected[who.embedded ? "frame" : "top"];
      if (place === null) continue;
      const browser = openBrowser(`${who.who}-${index}`);
      try {
        focused.length = 0;
        const w = await openWindow(browser, who);
        const quiet = what === "sent, no reply yet", told = what === "no reply, and the user goes back in the same page";
        await act(w);
        assert.equal(w.place(), place, what);
        assert.equal(focused.includes("page"), place === "page" && !what.includes("types in the page") && !what.includes("click in the page") && !what.includes("into the page"), `${what}: whether a page was given the keyboard`);
        assert.equal(Boolean(w.keyboard.notice()), (place === "nowhere" && !quiet) || told, `${what}: says so exactly when keys go nowhere`);
        if (place === "nowhere") {
          assert.equal(w.key("x"), "drop", what);
          assert.match(w.keyboard.notice(), /Click, or pause and press Tab\.$/, what);
          assert.equal(w.click("gizmo").key("x"), "pass", `${what}: a click ends it`);
          assert.equal(w.keyboard.notice(), "", what);
        }
      } finally { browser.dispose(); }
    }
  });
}

test("the page is refused the keyboard while anything waits in it, whoever asks", { skip }, async () => {
  const browser = openBrowser("guard");
  try {
    const w = await openWindow(browser, WHO[0]);
    assert.equal(browser.user.focusPage(w.tab), true);
    w.ask();
    assert.equal(browser.user.focusPage(w.tab), false, "a prompt");
    w.click("prompt");
    await w.answer();
    assert.equal(browser.user.focusPage(w.tab), false, "a password on its way");
    w.reply();
    assert.equal(browser.user.focusPage(w.tab), true);
    w.certificate();
    assert.equal(browser.user.focusPage(w.tab), false, "a certificate");
    browser.user.setBounds(null);
    assert.equal(browser.user.focusPage(w.tab), false, "not on display");
  } finally { browser.dispose(); }
});

test("the line about held keys stays in place until the mouse button is up", { skip }, async () => {
  const browser = openBrowser("pressing");
  try {
    for (const end of ["pressed", "key", "pageFocused"]) {
      const w = await openWindow(browser, WHO[0]);
      typing(w);
      w.fail();
      const told = w.keyboard.notice();
      assert.match(told, /is gone/);
      w.keyboard.press();
      assert.deepEqual([w.keyboard.held(), w.keyboard.notice()], [false, told], "keys work at once, and nothing moves under the mouse");
      if (end === "key") w.key("x"); else w.keyboard[end]();
      assert.equal(w.keyboard.notice(), "", end);
    }
  } finally { browser.dispose(); }
});

// While a site takes its time to refuse, a page can send requests of its own to
// the same address that get another reply: a preflight, HEAD, or GET without the
// name and password (measured on 44.4.5).
test("another request to the same address never counts as the reply", { skip }, async () => {
  for (const who of WHO) for (const early of [false, true]) for (const [method, statusCode] of [["OPTIONS", 204], ["HEAD", 200], ["GET", 200]]) {
    const what = `${who.who}, ${method} sent ${early ? "before the site asked" : "after the answer"}`;
    const browser = openBrowser(what);
    try {
      focused.length = 0;
      const w = await openWindow(browser, who);
      const before = early ? w.other() : null;
      w.ask();
      for (let tries = 1; tries <= 3; tries++) {
        assert.equal(w.signIn().refused, tries > 1, `${what}: the prompt says that the last one was not accepted`);
        w.click("prompt").key("R");
        await w.answer();
        (tries === 1 && before ? before : w.other())(statusCode);
        assert.equal(w.place(), "nowhere", what);
        w.refuse();
        assert.equal(w.place(), "nowhere", what);
      }
      assert.equal(w.signIn(), null, `${what}: three tries are the limit`);
      assert.deepEqual(focused, [], `${what}: no page got the keyboard`);
    } finally { browser.dispose(); }
  }
});

test("a window that is loaded again hears of a prompt before anything takes the keyboard", () => {
  const told = [];
  const rule = createPromptKeyboard();
  rule.whenStarted((...args) => told.push(["first", ...args]));
  rule.whenStarted(() => told.push(["taken back"]))();
  assert.deepEqual(told, [], "not known yet");
  rule.show({ tab: "t1", prompts: ["t1:s1"], sent: "", commits: 1 });
  rule.started();
  rule.whenStarted((...args) => told.push(["later", ...args]));
  assert.deepEqual(told, [["first", true, true], ["later", true, false]]);
});
