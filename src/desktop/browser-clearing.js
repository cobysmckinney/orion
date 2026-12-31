// When a browser profile set to clear its website sign-ins at quit is
// cleared (#1607; the choice and the files: src/browser/clear-on-quit.js).
//
// - As Gizmo quits, also once chats have finished in the background or for an
//   update: through Chromium, for the profiles this process opened. That has
//   a time limit, and Windows or a crash can end the process first.
// - So a process never relies on it. Before it first opens such a profile it
//   sets aside every file there, and a page can load only after that. When
//   that fails the browser stays closed and says so.
// - Soon after the start the same is done for the profiles nobody uses, so
//   the sign-ins of a run that was killed do not stay on the disk.
//
// Another Gizmo process that has the browser open is never disturbed: it
// holds the claim (src/browser/profile-owner.js) and clears when it quits. A
// scheduled run uses the desktop's own browser, and the desktop quits only
// when the run is over. A run that waits for a sign-in (src/waiting-runs.js)
// does not hold clearing back: the setting always wins, and the user signs in
// again before Continue. Needs review says so.
//
// Cleared: cookies, site storage, service workers and the cache. HTTP
// sign-ins and certificate choices are only in Chromium's memory and end with
// the process in any case. Bookmarks, downloads and Gizmo's list of visited
// pages stay.
import { clearsOnQuit, profileFolder, profileHoldsData, profileKeys, profilesToClear, removeSetAside, setClearsOnQuit, setProfileAside } from "../browser/clear-on-quit.js";
import { recordDiagnostic } from "../diagnostics.js";
import { PageRefusal } from "./browser-driver.js";

// The longest quitting waits for it. Past that, the next start clears.
export const CLEAR_LIMIT_MS = 3_000;

const NOT_CHECKED = "Gizmo could not check whether this browser's sign-ins must be cleared first, so it did not open it. Try again in a moment.";
const NOT_CLEARED = "This browser is set to clear its sign-ins when Gizmo quits, and the last ones could not be cleared yet, so it was not opened. " +
  "Try again in a moment. If this continues, restart the computer.";
const LINK_HELP = "Put a regular folder back, or turn off clearing sign-ins in the browser's options.";

// The profiles this process must not clear by their files, by folder:
// "open" (Chromium has it until the process exits, whatever becomes of its
// manager) or "chosen" (turned on here: what is there is cleared at quit).
const inUse = new Map();

// claim(): takes the profiles for this process until it exits, or throws.
// borrow(work): runs work while no other process may open them; undefined
// without running it when one has.
export function createProfileClearing({ root, claim, borrow }) {
  const stateOf = (key) => inUse.get(profileFolder(root, key));
  const remember = (key, state) => inUse.set(profileFolder(root, key), state);
  const record = (phase, outcome, error) => recordDiagnostic("browser_sign_ins_cleared", { phase, outcome, ...(error && { error }) });

  const removeSoon = (key) => removeSetAside(root, key).catch((error) => record("start", "failed", error));

  // Called with the claim held, right before Chromium opens the profile.
  function beforeOpen(key) {
    if (!stateOf(key)) {
      let clear;
      try { clear = clearsOnQuit(key); }
      catch (error) { record("start", "failed", error); throw new PageRefusal(NOT_CHECKED); }
      if (clear) {
        try { setProfileAside(root, key); }
        catch (error) { record("start", "failed", error); throw new PageRefusal(error.link ? `${error.message} ${LINK_HELP}` : NOT_CLEARED); }
        removeSoon(key);
      }
    }
    remember(key, "open");
  }

  // Clears a profile this process has not opened. False: another one has it.
  const clearUnopened = (key) => borrow(() => { setProfileAside(root, key); return true; }) === true;

  async function tidy() {
    let keys = [];
    try { keys = profilesToClear(); } catch (error) { record("start", "failed", error); }
    for (const key of keys) {
      try { if (!stateOf(key)) clearUnopened(key); } catch (error) { record("start", "failed", error); }
    }
    for (const key of profileKeys(root)) await removeSoon(key);
  }

  async function set(key, on) {
    if (clearsOnQuit(key) === on) return;
    if (on) {
      // Throws for a folder Gizmo may not clear, before anything is saved.
      profileHoldsData(root, key, { opened: true });
      await setClearsOnQuit(key, true);
      // What is there now goes at the next quit, not before. While another
      // process has the profile, that is that one's quit.
      if (!stateOf(key)) { try { claim(); remember(key, "chosen"); } catch { /* see above */ } }
      return;
    }
    // Left by a run that was killed while the setting was on: still cleared.
    if (!stateOf(key)) {
      try { clearUnopened(key); }
      catch (error) {
        record("start", "failed", error);
        if (!error.link) throw new Error("The sign-ins from before could not be cleared yet, so the setting stays on. Try again in a moment.");
      }
      await removeSoon(key);
    }
    await setClearsOnQuit(key, false);
  }

  // on: the choice. pending: data that should be gone is still on the disk.
  function view(key) {
    const on = clearsOnQuit(key);
    let pending;
    try { pending = profileHoldsData(root, key, { opened: !on || Boolean(stateOf(key)) }); } catch { pending = on; }
    return { on, pending };
  }

  async function clearSession(session) {
    // Nothing still loading may store a cookie after they are cleared.
    await session.closeAllConnections();
    await session.clearStorageData();
    await session.clearCache();
    await session.clearAuthCache();
    await session.cookies.flushStore();
  }

  async function clearAtQuit(key, sessions) {
    if (sessions.has(key)) { await clearSession(sessions.get(key)); return; }
    clearUnopened(key);
    await removeSetAside(root, key);
  }

  // sessions: the profiles this process opened, by key. pagesClosed: settles
  // once their pages are gone. Never rejects and never outlasts limitMs.
  async function atQuit(sessions, { pagesClosed = null, limitMs = CLEAR_LIMIT_MS } = {}) {
    let keys;
    try { keys = profilesToClear(); } catch (error) { record("quit", "failed", error); return; }
    if (!keys.length) return;
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, limitMs, null); });
    const work = Promise.resolve(pagesClosed).then(() => Promise.allSettled(keys.map((key) => clearAtQuit(key, sessions))));
    const results = await Promise.race([work, limit]);
    clearTimeout(timer);
    const failed = results?.find((result) => result.status === "rejected");
    record("quit", !results ? "late" : failed ? "failed" : "cleared", failed?.reason);
  }

  return { beforeOpen, tidy, set, view, atQuit };
}
