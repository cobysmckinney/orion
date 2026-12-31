// A run's notification, raised by the desktop app so that a click opens the
// run. It is reported as shown only once the system says so: Windows may
// report a failure after show() has returned.

// How long the system is given to say it was shown or failed. One that says
// nothing is taken to have shown it.
const CONFIRM_MS = 5_000;

// Notification: Electron's. onClick(event): the notification of `event` was
// clicked. fallback({ title, message }): the run's own kind of notification,
// without the click, for one the system did not show.
export function createRunNotices({ Notification, onClick, fallback, confirmMs = CONFIRM_MS }) {
  const shown = new Set(); // kept referenced, so that a click still arrives

  function show({ title, message }, event) {
    const notice = new Notification({ title, body: message });
    shown.add(notice);
    const forget = () => shown.delete(notice);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ ok: true, unconfirmed: true }), confirmMs);
      timer.unref?.();
      const settle = result => { clearTimeout(timer); resolve(result); };
      notice.on("click", () => { forget(); settle({ ok: true }); onClick(event); });
      notice.on("close", forget);
      notice.on("show", () => settle({ ok: true }));
      notice.on("failed", () => {
        forget();
        settle(Promise.resolve().then(() => fallback({ title, message })).catch(error => ({ error: error.message })));
      });
      notice.show();
    });
  }

  return { show };
}
