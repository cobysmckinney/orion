// Whether the window is in front of the user: visible, not minimized, and
// focused. A window another program's covers, or that sits behind it, is not
// (owner decision, #825 round 5). window: an Electron BrowserWindow or null.
export function windowInFront(window) {
  try { return Boolean(window && !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused()); }
  catch { return false; }
}

// A successful mark_done reply offers the person a shortcut to Finish.
// Its sequence number identifies that reply for the lifetime of the chat.
// No navigation or window event can accept it. The choice is checked again
// at confirmation, including decisions that arrived in the browser meanwhile.
export function createModelDone({ enabled, blocked, browserWaiting }) {
  function finished(chat, done) {
    chat.doneSignal = done && !chat.botId && !chat.agent?.kept && enabled() ? chat.seq : null;
  }

  function cancel(chat) {
    chat.doneSignal = null;
  }

  function accepts(chat, suggestion) {
    if (!chat.doneSignal || suggestion !== chat.doneSignal || blocked(chat) || !enabled()) return false;
    try { return !browserWaiting().includes(chat.id); } catch { return false; }
  }

  return { finished, cancel, accepts };
}
