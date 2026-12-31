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

// The address to open to be asked again. A proxy's is of a site behind it.
const originOf = (url) => (URL.canParse(url) && /^https?:$/.test(new URL(url).protocol) ? new URL(url).origin : null);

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

  // Loads in flight by the request's id: the page each is in, its address, and
  // whether it has asked. Electron says neither which request asks nor, once a
  // frame or tab is gone, which page a request was in.
  const inFlight = new Map();
  // The request behind a sign-in event: the first at that address that has not
  // asked yet, or, when it asks again, one that has and no longer waits.
  function requestAsking(tab, pageId, url, again) {
    const waiting = new Set(tab.signInRequests.flatMap(({ loads }) => loads.map((load) => load.id)));
    for (const [id, load] of inFlight) {
      if (load.pageId !== pageId || load.url !== url || load.asked !== again || waiting.has(id)) continue;
      load.asked = true;
      return id;
    }
    return undefined;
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
    // The same load asks again after a password was sent: it was not taken.
    const shown = { ...asker, refused: details?.firstAuthAttempt === false && tab.signInTries.get(triesKey)?.sent === true };
    const key = signInKey(shown, info);
    // The tab goes on to another page once this is answered.
    const newPage = details?.isMainFrame === true && details?.isRequestForNavigation === true;
    const load = { id: requestAsking(tab, contents.id, details?.url, details?.firstAuthAttempt === false), url: details?.url, callback, newPage };
    const waiting = tab.signInRequests.find((request) => request.key === key);
    if (waiting && waiting.loads.length < MAX_JOINED) { waiting.loads.push(load); return; }
    if (waiting || tab.signInRequests.length >= MAX_SIGN_IN_REQUESTS) { callback(); return; }
    record("browser_sign_in", { kind: "asked" });
    if (!tab.signInSent.size) tab.signInOutcome = "";
    tab.signInRequests.push({ id: `s${nextRequest++}`, key, triesKey, loads: [load], shown, origin: originOf(details?.url) });
    if (tab.signInRequests.length === 1) asked(tab);
    changed();
  }
  app.on("login", onLogin);

  // A load ended without an answer (its frame or image was removed, or it was
  // aborted): the prompt goes with the last load it was for.
  function loadGone(tab, id, url) {
    const gone = (load) => (load.id === undefined ? load.url === url : load.id === id);
    const request = tab?.signInRequests.find(({ loads }) => loads.some(gone));
    if (!request) return;
    settle(request.loads.splice(request.loads.findIndex(gone), 1));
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
    const taken = statusCode !== (sent.proxy ? 407 : 401);
    if (taken) tab.signInTries.delete(sent.triesKey);
    ended(tab, url, taken);
  }
  // A load that a password was sent for came to an end. Once the last one
  // did, the tab's outcome says whether the site took it.
  function ended(tab, url, taken) {
    if (!tab?.signInSent.has(url)) return;
    tab.signInSent.delete(url);
    if (!taken) tab.signInOutcome = "";
    if (tab.signInSent.size) return;
    tab.signInOutcome = taken && tab.signInOutcome ? "accepted" : "";
    changed();
  }
  // A redirect takes the password as far as the count of tries goes. Whether
  // the user is through shows only where it leads: that may ask again.
  function redirected(details) {
    const tab = tabOf(details.webContentsId), sent = tab?.signInSent.get(details.url);
    if (!sent) return;
    tab.signInTries.delete(sent.triesKey);
    tab.signInSent.delete(details.url);
    tab.signInSent.set(details.redirectURL, sent);
  }

  return {
    // Follows the loads of a profile's session. Ids are unique across sessions.
    watch(browserSession) {
      browserSession.webRequest.onSendHeaders(({ id, webContentsId, url }) => {
        const load = inFlight.get(id);
        // The same request goes on after a password or a redirect.
        if (load) load.url = url;
        else if (webContentsId !== undefined) inFlight.set(id, { pageId: webContentsId, url, asked: false });
      });
      browserSession.webRequest.onCompleted(({ id }) => { inFlight.delete(id); });
      browserSession.webRequest.onErrorOccurred(({ id, webContentsId, url }) => {
        const tab = tabOf(webContentsId ?? inFlight.get(id)?.pageId);
        loadGone(tab, id, url);
        ended(tab, url, false);
        inFlight.delete(id);
      });
      browserSession.webRequest.onBeforeRedirect(redirected);
      browserSession.webRequest.onResponseStarted(loadAnswered);
    },
    // The oldest request of a tab, as the panel shows it; null when none waits.
    view(tab) {
      const request = tab.signInRequests[0];
      if (!request) return null;
      return { id: request.id, ...request.shown, newPage: request.loads.some((load) => load.newPage) };
    },
    // What became of the user's last answer: "sent" while the site has not
    // replied, "accepted" once it let them in, "" otherwise.
    outcome: (tab) => (tab.signInSent.size ? "sent" : tab.signInOutcome),
    // The user's answer; a null name cancels. False when it no longer waits.
    answer(tab, requestId, name, password) {
      checkSignInAnswer(requestId, name, password);
      const position = tab.signInRequests.findIndex((request) => request.id === requestId);
      if (position < 0) return false;
      const [{ triesKey, shown: { proxy }, loads }] = tab.signInRequests.splice(position, 1);
      const sent = name !== null;
      tab.signInTries.set(triesKey, { sent, count: triesOf(tab, triesKey) + 1 });
      if (sent) {
        for (const { url } of loads) tab.signInSent.set(url, { triesKey, proxy });
        tab.signInOutcome = "sent";
      }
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
      const told = tab.signInOutcome;
      tab.signInSent.clear();
      tab.signInOutcome = "";
      if (!tab.signInRequests.length) { if (told) changed(); return; }
      for (const request of tab.signInRequests.splice(0)) settle(request.loads);
      changed();
    },
    // The user loads the tab again: it may ask again.
    allowAgain: (tab) => tab.signInTries.clear(),
    dispose: () => app.off("login", onLogin),
  };
}
