// HTTP and proxy sign-in requests of the browser's tabs, waiting for the user
// in the Browser panel (src/browser/http-sign-in.js, #1606). A name and
// password pass through answer() to Electron's callback; nothing here keeps,
// logs or reports them. Chromium remembers a sign-in in memory for the
// profile until Gizmo closes or the browsing data is cleared.
import { checkSignInAnswer, signInAsker, signInKey, signInTriesKey } from "../browser/http-sign-in.js";

// Prompts one tab may have waiting; a later one is cancelled.
export const MAX_SIGN_IN_REQUESTS = 8;
// Refused or cancelled answers to the same host (or to frames of other sites,
// together) before a tab stops asking, until the user reloads it or enters an
// address there.
export const MAX_SIGN_IN_TRIES = 3;
// Loads that one prompt may answer (a page's images from the same place).
const MAX_JOINED = 100;

// liveTabs(): the tabs with a page.
// asked(tab): a tab has its first request. changed(): the panel is redrawn.
export function createSignInRequests({ app, liveTabs, asked, changed, record }) {
  let nextRequest = 1;
  // The tab showing the page with that webContents id.
  const tabOf = (id) => (id === undefined ? undefined : liveTabs().find((tab) => tab.view.webContents.id === id));

  function settle(loads, ...credentials) {
    for (const { callback } of loads) {
      try { callback(...credentials); } catch { /* the load that asked is gone */ }
    }
  }

  const triesOf = (tab, key) => tab.signInTries.get(key)?.count ?? 0;

  function onLogin(event, contents, details, info, callback) {
    const tab = tabOf(contents?.id);
    // Not one of the browser's live tabs: Electron cancels it by itself.
    if (!tab) return;
    event.preventDefault();
    const pageUrl = contents.getURL();
    const asker = signInAsker(details, info, pageUrl);
    const triesKey = signInTriesKey(details, info, pageUrl);
    // Nobody types a password for someone the prompt cannot name.
    const refusal = !asker.site ? "unnamed" : triesOf(tab, triesKey) >= MAX_SIGN_IN_TRIES ? "limit" : null;
    if (refusal) { record("browser_sign_in", { kind: refusal }); callback(); return; }
    const key = signInKey(info);
    const load = { url: details?.url, callback };
    const waiting = tab.signInRequests.find((request) => request.key === key);
    if (waiting && waiting.loads.length < MAX_JOINED) { waiting.loads.push(load); return; }
    if (waiting || tab.signInRequests.length >= MAX_SIGN_IN_REQUESTS) { callback(); return; }
    record("browser_sign_in", { kind: "asked" });
    // The same load asks again after a password was sent: it was not taken.
    const refused = details?.firstAuthAttempt === false && tab.signInTries.get(triesKey)?.sent === true;
    tab.signInRequests.push({ id: `s${nextRequest++}`, key, triesKey, loads: [load], refused, ...asker });
    if (tab.signInRequests.length === 1) asked(tab);
    changed();
  }
  app.on("login", onLogin);

  // A load ended without an answer (its frame or image was removed, or it was
  // aborted): the prompt goes with the last load it was for. Electron no longer
  // knows the page of a frame that is gone: then every tab waiting at that
  // address is meant, as a request cancelled in vain only has to be made again.
  function loadGone({ webContentsId, url }) {
    for (const tab of webContentsId === undefined ? liveTabs() : [tabOf(webContentsId)]) if (tab) endLoad(tab, url);
  }
  function endLoad(tab, url) {
    const request = tab.signInRequests.find(({ loads }) => loads.some((load) => load.url === url));
    if (!request) return;
    settle(request.loads.splice(request.loads.findIndex((load) => load.url === url), 1));
    if (request.loads.length) return;
    tab.signInRequests.splice(tab.signInRequests.indexOf(request), 1);
    changed();
  }

  // The answer to a load that a password was sent for. Only this says the
  // password was taken: a server can ask again in as many ways as it likes.
  function loadAnswered({ webContentsId, url, statusCode }) {
    const tab = tabOf(webContentsId);
    const sent = tab?.signInSent.get(url);
    if (!sent) return;
    tab.signInSent.delete(url);
    if (statusCode !== (sent.proxy ? 407 : 401)) tab.signInTries.delete(sent.triesKey);
  }

  return {
    // Follows the loads of a profile's session.
    watch(browserSession) {
      browserSession.webRequest.onErrorOccurred(loadGone);
      browserSession.webRequest.onBeforeRedirect(loadAnswered);
      browserSession.webRequest.onResponseStarted(loadAnswered);
    },
    // The oldest request of a tab, as the panel shows it; null when none waits.
    view(tab) {
      const request = tab.signInRequests[0];
      if (!request) return null;
      const { id, site, proxy, embedded, page, encrypted, refused } = request;
      return { id, site, proxy, embedded, page, encrypted, refused };
    },
    // The user's answer; a null name cancels. False when it no longer waits.
    answer(tab, requestId, name, password) {
      checkSignInAnswer(requestId, name, password);
      const position = tab.signInRequests.findIndex((request) => request.id === requestId);
      if (position < 0) return false;
      const [{ triesKey, proxy, loads }] = tab.signInRequests.splice(position, 1);
      const sent = name !== null;
      tab.signInTries.set(triesKey, { sent, count: triesOf(tab, triesKey) + 1 });
      if (sent) for (const { url } of loads) tab.signInSent.set(url, { triesKey, proxy });
      settle(loads, ...(sent ? [name, password] : []));
      // Prompts already waiting do not get past the limit either.
      if (triesOf(tab, triesKey) >= MAX_SIGN_IN_TRIES) {
        const over = tab.signInRequests.filter((request) => request.triesKey === triesKey);
        tab.signInRequests = tab.signInRequests.filter((request) => request.triesKey !== triesKey);
        for (const request of over) settle(request.loads);
      }
      record("browser_sign_in", { kind: sent ? "answered" : "cancelled" });
      changed();
      return true;
    },
    // The load that asked is gone: its requests are cancelled.
    drop(tab) {
      tab.signInSent.clear();
      if (!tab.signInRequests.length) return;
      for (const request of tab.signInRequests.splice(0)) settle(request.loads);
      changed();
    },
    // The user loads the tab again: it may ask again.
    allowAgain: (tab) => tab.signInTries.clear(),
    dispose: () => app.off("login", onLogin),
  };
}
