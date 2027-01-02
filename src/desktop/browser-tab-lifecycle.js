// The loaded-page budget of Gizmo's browser. The manager owns the tab list,
// its chat scopes, and the connections. Here an idle tab can release a page
// without closing the tab, and later open it again behind its normal queue.
import { isWebUrl } from "../browser/operations.js";
import { recordDiagnostic } from "../diagnostics.js";
import { notExecuted } from "../tool-results.js";

export const BLANK = "about:blank";

// One per connected view. Waking a tab or clearing its profile can reload
// several pages at once. Only the navigation we start in this view (including
// its redirects) should leave the visit list and the chat's timeline alone.
export function createPageRestoration(contents, onVisit) {
  let pending = null;
  return {
    restorePage(url) {
      pending = { url: url ?? contents.getURL(), started: false };
      return url ? contents.loadURL(url) : contents.reload();
    },
    started(url) {
      if (!pending || url === BLANK) return;
      // A second start, even to the same address, interrupts the reload.
      if (pending.started || url !== pending.url) pending = null;
      else pending.started = true;
    },
    failed(url) {
      if (pending?.url === url) pending = null;
    },
    navigated(url) {
      if (url === BLANK) return;
      // Without a start event only the original address is a match.
      const restored = pending?.started || pending?.url === url;
      pending = null;
      if (!restored) onVisit(url);
    },
  };
}

// Takes a tab's view out of the window that holds it.
export function detachView(tab) {
  const host = tab.host;
  tab.host = null;
  if (!host || host.isDestroyed()) return;
  try { host.contentView.removeChildView(tab.view); } catch { /* the window is going */ }
}

export function createTabLifecycle({ tabs, downloads, maxLoadedTabs, restoreTimeoutMs = 20_000, viewScope, chatWorking, livePage, reconnect, publishSoon }) {
  // A pending address belongs only to the page that was opening when it
  // was requested. A tab woken after unloading has a different page.
  async function loadWhenReady(tab, url, restore = null) {
    const view = tab.view;
    const reloading = tab.reloading;
    const pending = restore ?? { url };
    tab.pendingAddress = pending;
    let loaded = false;
    try {
      await tab.ready;
      if (tab.pendingAddress !== pending || !livePage(tab, view)) return;
      if (reloading) pending.landing = Promise.withResolvers();
      if (restore) await tab.restorePage(url);
      else await view.webContents.loadURL(url);
      loaded = true;
    } catch (error) {
      // A redirect may commit on either side of the original load's
      // rejection. Wait for a main-frame result, still bounded by wake.
      if (pending.landing && tab.pendingAddress === pending && (error?.code === "ERR_ABORTED" || error?.errno === -3)) {
        loaded = (await Promise.race([pending.landing.promise, reloading.loaded.promise])) === true;
      }
    }
    // A new address entered in the panel takes over the restore queue.
    // Only that address can release it, even if the old load settles last.
    if (tab.pendingAddress !== pending) return;
    tab.pendingAddress = null;
    if (!reloading || tab.reloading !== reloading || !livePage(tab, view)) return;
    if (!loaded) {
      tab.opening = false;
      publishSoon();
    }
    reloading.loaded.resolve(loaded ? undefined : notExecuted("The page could not be restored. Navigate to it again.", { tab: tab.id }));
  }

  const loadedCount = () => [...tabs.values()].filter((tab) => !tab.unloaded && !tab.view.webContents.isDestroyed()).length;
  const downloading = (tab) => downloads.some((entry) => entry.state === "progressing" && (entry.tab === tab.id || entry.action?.tab === tab.id));

  // A tab that may be unloaded: of a chat out of view that is not working,
  // and with nothing waiting in it. A run's tabs and the chat in view's never are.
  function unloadable(tab) {
    if (tab.unloaded || tab.run || tab.view.webContents.isDestroyed() || tab.scope === viewScope()) return false;
    if (tab.scope.startsWith("chat:") && chatWorking(tab.scope.slice(5))) return false;
    return !tab.pendingOperations && !tab.connecting && !tab.reloading && !tab.handoff && !tab.takenOver && !tab.certificateRequests.length && !tab.signInRequests.length && !tab.driver.pendingDialog() && !downloading(tab);
  }

  // Makes room for one more loaded page: unloads the least recently used
  // tabs that may be unloaded. False when none may be and there is no room.
  function makeRoom(opener = null) {
    let loaded = loadedCount();
    while (loaded >= maxLoadedTabs) {
      const oldest = [...tabs.values()].filter(tab => tab !== opener && unloadable(tab)).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!oldest) return false;
      unload(oldest);
      loaded--;
    }
    return true;
  }

  // Closes a tab's page but keeps the tab: its address and title stay, and
  // it loads again when used or displayed. What the page held
  // (typed text, its place in the page) is gone, which is why only idle
  // chats' tabs with nothing waiting in them are unloaded.
  function unload(tab) {
    const contents = tab.view.webContents;
    const url = tab.pendingAddress?.url || tab.loadError?.url || contents.getURL();
    tab.pendingAddress = null;
    tab.unloaded = { url: isWebUrl(url) ? url : BLANK, title: String(contents.getTitle() || "").slice(0, 200) };
    tab.loadError = null; tab.crashed = false; tab.opening = false;
    tab.driver.dispose();
    detachView(tab);
    try { contents.close({ waitForBeforeUnload: false }); } catch { /* already gone */ }
    recordDiagnostic("browser_tab_unloaded", { count: loadedCount() });
  }

  // True when the caller has a new view to place. What is asked of the tab
  // waits for the load (its queue). Past the loaded limit it still loads: a
  // tab in use or in view must work, and the next tab opened makes room.
  function wake(tab) {
    tab.usedAt = Date.now();
    if (!tab.unloaded) return false;
    const { url, title } = tab.unloaded;
    makeRoom();
    tab.unloaded = null;
    reconnect(tab);
    const contents = tab.view.webContents;
    contents.loadURL(BLANK).catch(() => {});
    if (url !== BLANK) {
      tab.opening = true;
      // The page can disappear without its load settling. Closing the tab
      // releases the queue too. Losing just the window ends only a show:
      // background work still needs the page to finish loading (#995).
      const reloading = { url, title, loaded: Promise.withResolvers(), show: Promise.withResolvers() };
      tab.reloading = reloading;
      const timer = setTimeout(() => {
        reloading.loaded.resolve(notExecuted("Restoring the page timed out. Navigate to it again.", { tab: tab.id, timed_out: true }));
        // Never stop a newer navigation. If preparation is still in
        // progress this also prevents the expired restore from starting.
        if (tab.pendingAddress !== reloading || !livePage(tab)) return;
        tab.pendingAddress = null;
        tab.opening = false;
        try { contents.stop(); } catch { /* the page went away */ }
        publishSoon();
      }, restoreTimeoutMs);
      tab.queue = reloading.loaded.promise.then(failure => {
        clearTimeout(timer);
        // Every call queued during this restore keeps its own reference
        // to it. The next call after it ends gets a fresh chance.
        reloading.failure = failure;
        reloading.show.resolve();
        if (tab.reloading === reloading) tab.reloading = null;
      });
      void loadWhenReady(tab, url, reloading);
    }
    publishSoon();
    return true;
  }

  return { makeRoom, wake, loadWhenReady };
}
