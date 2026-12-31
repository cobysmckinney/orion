// A stand-in for Electron, just enough for Gizmo's browser manager
// (src/desktop/browser-view.js) to have tabs, windows, menus and downloads in
// a plain Node test. test/desktop-smoke.js exercises real pages.
//
//   const browser = await standInBrowser();   // once per test file
//   browser.createBrowserManager(...)         // the real manager
//   browser.contentsOf(url)                   // a tab's stand-in page
//
// Set HOME before calling it: the manager's modules read the home folder
// when they load. skip is a reason to skip when this Node cannot stand in.
import { EventEmitter } from "node:events";
import module from "node:module";
import { setImmediate as nextTurn, setTimeout as wait } from "node:timers/promises";

const stalled = new Map();
const removed = [];
// Who was given the keyboard: "page" or "window" (Gizmo's own).
const focused = [];

class StandInContents extends EventEmitter {
  static next = 1;
  constructor() {
    super();
    this.id = StandInContents.next++;
    this.url = "about:blank";
    this.destroyed = false;
    this.zoomFactor = 1;
    this.reloads = [];
    this.entries = [{ url: "about:blank", title: "" }];
    this.active = 0;
    const self = this;
    this.navigationHistory = {
      canGoBack: () => self.active > 0, canGoForward: () => self.active < self.entries.length - 1,
      getAllEntries: () => self.entries.map((entry) => ({ ...entry })), getActiveIndex: () => self.active,
      getEntryAtIndex: (index) => self.entries[index], goToIndex(index) { self.active = index; self.url = self.entries[index].url; },
      goBack() { self.active--; }, goForward() { self.active++; },
    };
    // What the page's DevTools connection answers: (method, params) => result.
    this.onCommand = async () => ({});
    this.debugger = Object.assign(new EventEmitter(), {
      isAttached: () => true, attach() {}, detach() {}, sendCommand: (method, params) => this.onCommand(method, params),
    });
  }
  once(name, handler) { if (name === "dom-ready") { setImmediate(handler); return this; } return super.once(name, handler); }
  // A load: the page's address and title change, and it navigates (as Electron says it did).
  async loadURL(url) {
    this.url = url;
    const hold = stalled.get(url);
    if (hold) {
      stalled.delete(url);
      await new Promise((resolve, reject) => hold({ resolve, reject }));
    }
    if (url !== "about:blank") {
      this.entries = [...this.entries.slice(0, this.active + 1), { url, title: `Page at ${new URL(url).host}` }];
      this.active = this.entries.length - 1;
      // A navigation commits before loadURL resolves. Otherwise waking
      // a sleeping tab looks like the user navigated during a handoff.
      await nextTurn();
      if (!this.destroyed) this.emit("did-navigate", {}, url, 200);
    }
  }
  setWindowOpenHandler(handler) { this.openHandler = handler; }
  setBackgroundThrottling() {}
  setAudioMuted(muted) { this.muted = muted; }
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit("destroyed"); }
  getURL() { return this.url; }
  getTitle() { return this.entries[this.active]?.title ?? ""; }
  isLoadingMainFrame() { return false; }
  getZoomFactor() { return this.zoomFactor; }
  setZoomFactor(factor) { this.zoomFactor = factor; }
  setZoomLevel(level) { this.zoomLevel = level; }
  reload() { this.reloads.push("reload"); }
  reloadIgnoringCache() { this.reloads.push("fresh"); }
  stop() {}
  focus() { focused.push("page"); this.emit("focus"); }
}

class StandInWindow extends EventEmitter {
  constructor(options) {
    super();
    this.webContents = StandInWindow.createContents(options);
  }
  static createContents() { return { focus() { focused.push("window"); } }; }
  contentView = { addChildView() {}, removeChildView(view) { removed.push(view); } };
  isDestroyed() { return false; }
  isVisible() { return true; }
  isMinimized() { return false; }
  isFocused() { return true; }
  destroy() {}
}

let installed = null;

export async function standInBrowser() {
  if (installed) return installed;
  const sessionEvents = new EventEmitter();
  const cleared = [];
  const signInLists = [];
  // The listeners for a load's end, by webRequest event.
  const requestEvents = {};
  const standInSession = {
    getUserAgent: () => "Mozilla/5.0 Electron/1.0", setUserAgent() {},
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
    on: (name, handler) => sessionEvents.on(name, handler), off: (name, handler) => sessionEvents.off(name, handler),
    webRequest: { onBeforeRequest() {}, ...Object.fromEntries(["onSendHeaders", "onCompleted", "onErrorOccurred", "onBeforeRedirect", "onResponseStarted"].map((name) => [name, (listener) => { requestEvents[name] = listener; }])) },
    clearStorageData: async (options) => { cleared.push(options?.storages?.join() ?? "storage"); }, clearCache: async () => { cleared.push("cache"); },
    closeAllConnections: async () => { cleared.push("connections"); }, clearAuthCache: async () => { cleared.push("sign-ins"); }, cookies: { get: async () => [], flushStore: async () => { cleared.push("flush"); } },
    // What Chromium was told: the hosts that get the Windows account.
    allowNTLMCredentialsForDomains: (hosts) => { signInLists.push(hosts); },
  };
  const created = [];
  const menus = [];
  const Menu = { buildFromTemplate: (template) => ({ popup: () => { menus.push(template); } }) };
  const app = Object.assign(new EventEmitter(), { getPath: () => process.env.HOME });
  const dialog = {
    file: null,
    async showOpenDialog() { return { canceled: !dialog.file, filePaths: dialog.file ? [dialog.file] : [] }; },
  };
  globalThis.__orionBrowserStandIn = {
    app, BrowserWindow: StandInWindow, dialog, shell: {}, Menu, clipboard: {},
    WebContentsView: class {
      constructor(options) {
        this.webContents = Object.assign(new StandInContents(), { options });
        created.push(this.webContents);
        // Electron releases the view's reference when its page goes away.
        this.webContents.once("destroyed", () => { this.webContents = undefined; });
      }
      setBounds() {}
    },
    session: {
      fromPath: () => standInSession,
      fromPartition: () => ({
        ...standInSession, setProxy: async () => {},
        protocol: { handle(_scheme, handler) { this.handler = handler; } },
      }),
    },
  };
  const canStandIn = typeof module.registerHooks === "function";
  if (canStandIn) {
    const ELECTRON_URL = "orion-test:electron-browser-stand-in";
    module.registerHooks({
      resolve: (specifier, context, next) => (specifier === "electron" ? { url: ELECTRON_URL, shortCircuit: true } : next(specifier, context)),
      load: (url, context, next) => (url === ELECTRON_URL
        ? { format: "module", shortCircuit: true, source: "export const { app, BrowserWindow, WebContentsView, Menu, clipboard, dialog, session, shell } = globalThis.__orionBrowserStandIn;" }
        : next(url, context)),
    });
  }
  const { createBrowserManager } = canStandIn ? await import("../../src/desktop/browser-view.js") : {};
  installed = {
    createBrowserManager, StandInWindow, app, created, removed, menus, dialog, sessionEvents, cleared, signInLists, requestEvents, focused,
    // Resolve when the next load starts. Leave it pending unless the test finishes it.
    holdNextLoad: url => new Promise(resolve => stalled.set(url, resolve)),
    skip: !canStandIn && "needs module.registerHooks",
    // The newest stand-in page at an address.
    contentsOf: (url) => created.findLast((each) => each.getURL() === url),
    async settle(turns = 1) { for (let i = 0; i < turns; i++) await nextTurn(); },
    // Long enough for the manager's coalesced publish (80 ms).
    published: () => wait(120),
  };
  return installed;
}
