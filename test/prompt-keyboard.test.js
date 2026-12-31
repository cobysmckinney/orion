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
const NAME = "jane", PASSWORD = "not-a-real-password";
const WHO = [
  { who: "top page, site", embedded: false, proxy: false }, { who: "frame, site", embedded: true, proxy: false },
  { who: "top page, proxy", embedded: false, proxy: true }, { who: "frame, proxy", embedded: true, proxy: true },
];

// The window: the browser manager, the rule, and what BrowserPanel.jsx does
// with both. focus: what has the keyboard as far as the system knows.
async function openWindow(browser, { embedded, proxy }) {
  let time = 1_000_000, focus = "gizmo", shown = [], panel = true, facts = null, used = false, chat = "chat-aaaaaaaaaaaa";
  const refused = proxy ? 407 : 401;
  browser.showChat(chat);
  browser.attachWindow(new StandInWindow());
  const keyboard = createPromptKeyboard({ now: () => time, focusPage: (id) => { if (browser.user.focusPage(id)) focus = "page"; } });
  const w = {
    keyboard, browser,
    // A turn of the panel: prompts that went, what is on display, then focus.
    sync() {
      const view = browserViewOf(browser.view());
      const tab = panel ? view.tabs.find(({ id }) => id === view.activeTabId) : null;
      const prompts = [["dialog", tab?.dialog], ["certificate", tab?.certificate], ["sign-in", tab?.signIn]].filter(([, prompt]) => prompt)
        .map(([kind, prompt]) => ({ id: `${tab.id}:${prompt.id}`, wire: prompt.id, tab: tab.id, kind, newPage: prompt.newPage }));
      for (const gone of shown.filter(({ id }) => !prompts.some((each) => each.id === id))) {
        keyboard.promptLeft(gone.id, { ...gone, engaged: focus === "prompt" && used });
        if (focus === "prompt") focus = "gizmo";
      }
      const next = panel ? { tab: tab?.id ?? null, prompts: prompts.map(({ id }) => id), sent: tab?.signInSent ?? "", commits: tab?.commits ?? 0 } : null;
      if (JSON.stringify(next) !== JSON.stringify(facts)) keyboard.show(next);
      facts = next;
      if (focus === "gizmo" && prompts.some(({ id }) => !shown.some((each) => each.id === id))) { focus = "prompt"; used = false; }
      shown = prompts;
      return w;
    },
    display(on = true) { browser.user.setBounds(on ? { x: 0, y: 0, width: 600, height: 400 } : null); keyboard.displayed(on); return w.sync(); },
    pass(ms) { time += ms; return w; },
    // What the user does.
    click(where) { keyboard.release(); focus = where; used = true; return w.sync(); },
    key(key, extra) {
      const verdict = keyboard.key({ key, code: "", ...extra }, { inControl: focus !== "body" });
      used = true;
      if (verdict === "land") focus = shown.length ? "prompt" : "gizmo";
      return verdict;
    },
    shortcut(key, work, extra) { assert.equal(w.key(key, { ctrlKey: true, ...extra }), "pass"); focus = shown.length ? focus : "gizmo"; work(); return w.sync(); },
    async answer(name = NAME) {
      const [{ id, wire, tab, kind, newPage }] = shown;
      if (kind === "sign-in") { keyboard.answered(id, name === null ? "cancelled" : "sent", { newPage }); browser.user.signIn(tab, wire, name, name === null ? "" : PASSWORD); }
      else if (kind === "certificate") { keyboard.answered(id, "loads"); browser.user.chooseCertificate(tab, wire, null); }
      else { keyboard.answered(id, "answered"); await browser.user.answerDialog(tab, wire, true); }
      await settle(2);
      return w.sync();
    },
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
    ask(details = {}, url = PORTAL) {
      app.emit("login", { preventDefault() {} }, w.contents, { url, firstAuthAttempt: true, isMainFrame: !embedded, isRequestForNavigation: true, ...details },
        { isProxy: proxy, scheme: "basic", host: proxy ? "proxy.example" : new URL(url).hostname, port: 443, realm: "r" }, () => {});
      return w.sync();
    },
    refuse: () => w.ask({ firstAuthAttempt: false }),
    reply(statusCode = 200, url = PORTAL) { requestEvents.onResponseStarted({ webContentsId: w.contents.id, url, statusCode }); return w.sync(); },
    refusedFor: (url) => w.reply(refused, url),
    redirect(redirectURL) { requestEvents.onBeforeRedirect({ webContentsId: w.contents.id, url: PORTAL, redirectURL, statusCode: 302 }); return w.sync(); },
    fail(url = PORTAL) { requestEvents.onErrorOccurred({ webContentsId: w.contents.id, url }); return w.sync(); },
    commit(url = PORTAL) { w.contents.emit("did-navigate", {}, url, 200); return w.sync(); },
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
    // The one place that has the keyboard now.
    place: () => (focus === "page" ? "page" : keyboard.held() ? "nowhere" : focus),
  };
  w.tab = browser.user.open(OPENER);
  w.contents = created.at(-1);
  w.contents.onCommand = async (_method, params) => { w.token ??= /"([a-f0-9]{24})"/.exec(params?.source ?? "")?.[1]; return {}; };
  await settle(4);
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
  ["replaced in one go by a page's question", (w) => { typing(w); requestEvents.onErrorOccurred({ webContentsId: w.contents.id, url: PORTAL }); w.dialog(); }, "nowhere"],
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
  ["redirected to another request", async (w) => { await answered(w); w.redirect("https://portal.example/again").ask({}, "https://portal.example/again"); }, "nowhere"],
  ["redirected, then refused there", async (w) => { await answered(w); w.redirect("https://portal.example/again").refusedFor("https://portal.example/again"); }, "nowhere"],
  ["sent, and the load fails", async (w) => { await answered(w); w.fail(); }, "nowhere"],

  ["accepted, the page not there yet", async (w) => { await answered(w); w.reply(); }, { top: "gizmo", frame: "page" }],
  ["accepted, and the page before it goes on within itself", async (w) => { await answered(w); w.reply().pushState(); }, { top: "gizmo", frame: "page" }],
  ["accepted, and the page is there", async (w) => { await answered(w); w.reply().commit(); }, "page"],
  ["accepted by way of a redirect", async (w) => { await answered(w); w.redirect("https://portal.example/in").reply(200, "https://portal.example/in").commit(); }, "page"],
  ["accepted while the user typed on", async (w) => { await answered(w); w.key("x"); w.reply().commit(); }, "nowhere"],
  ["accepted, and another request follows", async (w) => { await answered(w); w.reply().ask({}, "https://third.example/"); }, { top: "prompt", frame: null }],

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
      const browser = createBrowserManager({ profilePath: join(fixture, `${who.who}-${index}`), computerForChat: () => null });
      try {
        focused.length = 0;
        const w = await openWindow(browser, who);
        const quiet = ["sent, no reply yet"].includes(what);
        await act(w);
        assert.equal(w.place(), place, what);
        assert.equal(focused.includes("page"), place === "page" && !what.includes("types in the page"), `${what}: whether a page was given the keyboard`);
        assert.equal(Boolean(w.keyboard.notice()), place === "nowhere" && !quiet, `${what}: says so exactly when keys go nowhere`);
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
  const browser = createBrowserManager({ profilePath: join(fixture, "guard"), computerForChat: () => null });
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
