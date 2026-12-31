// HTTP and proxy sign-in requests of the browser's tabs, waiting for the user
// in the Browser panel (src/browser/http-sign-in.js, #1606). A name and
// password pass through answer() to Electron's callback; nothing here keeps,
// logs or reports them. Chromium remembers a sign-in in memory for the
// profile until Gizmo closes or the browsing data is cleared.
import { checkSignInAnswer, signInAsker, signInKey } from "../browser/http-sign-in.js";

// Prompts one tab may have waiting; a later one is cancelled.
export const MAX_SIGN_IN_REQUESTS = 8;
// Refused or cancelled answers to the same place before a tab stops asking,
// until the user reloads it or opens an address there.
export const MAX_SIGN_IN_TRIES = 3;
// Loads that one prompt may answer (a page's images from the same place).
const MAX_JOINED = 100;

// tabOf(contents): the live tab showing that page, or null.
// asked(tab): a tab has its first request. changed(): the panel is redrawn.
export function createSignInRequests({ app, tabOf, asked, changed, record }) {
  let nextRequest = 1;

  function settle(request, ...credentials) {
    for (const callback of request.callbacks.splice(0)) {
      try { callback(...credentials); } catch { /* the load that asked is gone */ }
    }
  }

  function onLogin(event, contents, details, info, callback) {
    const tab = tabOf(contents);
    // Not one of the browser's live tabs: Electron cancels it by itself.
    if (!tab) return;
    event.preventDefault();
    const key = signInKey(info);
    // The tries that failed. A new request after a password was sent means
    // that password was taken; one that is asked again means it was not.
    const last = tab.signInTries.get(key);
    const refused = details?.firstAuthAttempt === false;
    if (last?.sent && !refused) tab.signInTries.delete(key);
    if ((tab.signInTries.get(key)?.count ?? 0) >= MAX_SIGN_IN_TRIES) {
      record("browser_sign_in", { kind: "limit" });
      callback();
      return;
    }
    const waiting = tab.signInRequests.find((request) => request.key === key);
    if (waiting && waiting.callbacks.length < MAX_JOINED) { waiting.callbacks.push(callback); return; }
    if (waiting || tab.signInRequests.length >= MAX_SIGN_IN_REQUESTS) { callback(); return; }
    record("browser_sign_in", { kind: "asked" });
    tab.signInRequests.push({ id: `s${nextRequest++}`, key, callbacks: [callback], refused, ...signInAsker(details, info, contents.getURL()) });
    if (tab.signInRequests.length === 1) asked(tab);
    changed();
  }
  app.on("login", onLogin);

  return {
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
      const [request] = tab.signInRequests.splice(position, 1);
      const sent = name !== null;
      tab.signInTries.set(request.key, { sent, count: (tab.signInTries.get(request.key)?.count ?? 0) + 1 });
      settle(request, ...(sent ? [name, password] : []));
      record("browser_sign_in", { kind: sent ? "answered" : "cancelled" });
      changed();
      return true;
    },
    // The load that asked is gone: its requests are cancelled.
    drop(tab) {
      if (!tab.signInRequests.length) return;
      for (const request of tab.signInRequests.splice(0)) settle(request);
      changed();
    },
    // The user loads the tab again: it may ask again.
    allowAgain: (tab) => tab.signInTries.clear(),
    dispose: () => app.off("login", onLogin),
  };
}
