// What the main process tears down when Gizmo quits: the scheduler, the
// browser, the artifact view, the power blocker, feature background work.
//
// app.quit() from outside the close path (the macOS Dock's Quit, logging out)
// raises before-quit before the window's close handler asks what to do with
// working chats. The user may still cancel, or keep the chats working without
// the window, so nothing is torn down while that window is open and no quit
// has been decided (#499). The close path ends with app.quit() once the window
// is gone, and that quit runs the teardown.
//
// decided(): true once the window is gone, closing, or a quit must stop
// everything.
// lastly(): work the process must not end before, such as clearing website
// sign-ins (#1607), or null when there is none. Whoever asked for the quit, it
// is held back until that work settles, and then asked for again: once, so
// the work must have a time limit of its own.
export function createQuitTeardown({ app, decided, lastly = () => null, onError = () => {} }) {
  // All services share the same decision. A cancelled quit leaves every
  // callback in place for the next attempt, in registration order.
  const callbacks = [];
  let waiting = false, waited = false;
  app.on("before-quit", event => {
    if (!decided()) return;
    // A forced quit can raise before-quit again after the window closes.
    // Each service gets one chance, even if a previous service failed.
    for (const teardown of callbacks.splice(0)) {
      try { Promise.resolve(teardown()).catch(onError); }
      catch (error) { onError(error); }
    }
    if (waited) return;
    const work = waiting || lastly();
    if (!work) return;
    event.preventDefault();
    if (waiting) return;
    waiting = true;
    work.catch(onError).then(() => { waited = true; app.quit(); });
  });
  return teardown => { callbacks.push(teardown); };
}

// Whether the system is signing out or shutting down. That can be cancelled
// without a word to anyone, so it counts for a while only.
const SESSION_ENDS_MS = 2 * 60_000;
export function createSessionEnd({ now = () => performance.now() } = {}) {
  let since = -Infinity;
  return { begin: () => { since = now(); }, ending: () => now() - since < SESSION_ENDS_MS };
}

// Whether a quit was asked for from outside the window (the macOS Dock's
// Quit, logging out): closing the window then quits instead of keeping
// Gizmo in the tray (src/desktop/tray-host.js). reset(): the close it
// started was cancelled, so a later close may go to the tray again.
export function trackQuitRequests(app) {
  let asked = false;
  app.on("before-quit", () => { asked = true; });
  return { asked: () => asked, reset: () => { asked = false; } };
}
