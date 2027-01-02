// Tells the user when a chat needs them while Gizmo is not in front: a chat
// starts waiting for an approval, answer or browser input, or a task ends (also a task that
// ends after the window closed and this process finished it alone).
// A failure behind a page or a whole-window panel also gets a notice.
//
// It flashes the taskbar entry and raises one notification per chat per run,
// with the chat's title and how the task ended: never reply or prompt text.
// Bots' unattended runs never reach here (the scheduler notifies for them).
// Independent of Electron; src/desktop/main.js supplies:
//   attending()   the window is on screen and focused
//   flash()       flashes the taskbar entry (only while there is a window)
//   notify({ title, body, chatId })   one OS notification
//   enabled()     Settings, General: "Tell me when a chat needs me"
//   windowless()  this process finishes chats after its window closed

import { isFailure } from "../outcomes.js";
import { chatEnd, CHAT_ENDINGS } from "./chat-outcome.js";

const APPROVAL = "awaiting_approval";

// A stop after the window closed can have its own reason.
export function outcomeText(outcome, reason = null) {
  if (reason === "needs_answer") return "Stopped: it needs your answer. Open Gizmo to continue.";
  const words = CHAT_ENDINGS[reason === "stopped" ? "stopped" : chatEnd(outcome)];
  return words.notice?.(outcome) ?? words.shown;
}

const promptText = (promptKind) => (promptKind && promptKind !== "confirm" ? "Needs your answer." : "Needs your approval.");
const BROWSER_NEEDS = Object.freeze({ certificate: "Needs you to choose a certificate in the Browser panel.",
  "sign-in": "Needs you to sign in to a site in the Browser panel." });
const titleOf = (title) => (typeof title === "string" && title.trim() ? title.trim().slice(0, 80) : "Gizmo");

export function createAttentionNotifier({ attending, flash, notify, enabled = () => true, windowless = () => false }) {
  // Chats already notified in their current run, until it ends or the user
  // comes back to the window.
  const notified = new Set();
  let previous = new Map();

  const safely = (action) => { try { return action(); } catch { return undefined; } };
  const away = () => !safely(attending);
  const on = () => safely(enabled) !== false;

  function raise(chatId, title, body) {
    if (notified.has(chatId)) return;
    notified.add(chatId);
    safely(() => notify({ title: titleOf(title), body, chatId }));
  }

  return {
    // Only the chat title and the kind of help, never a site's address,
    // the hand-off prompt, a certificate's details or a sign-in.
    browser({ chatId, title, kind }) {
      if (notified.has(chatId) || !on() || safely(windowless) || !away()) return;
      safely(flash);
      raise(chatId, title, BROWSER_NEEDS[kind] ?? "Needs you in the Browser panel.");
    },
    // Every chats:status view: a chat that has just started waiting on the user.
    status(view) {
      const items = Array.isArray(view?.chats) ? view.chats : [];
      const started = items.filter((item) => item.status === APPROVAL && previous.get(item.id) !== APPROVAL);
      previous = new Map(items.map((item) => [item.id, item.status]));
      // Without a window a prompt stops the task instead; its end is reported.
      if (!started.length || !on() || safely(windowless) || !away()) return;
      safely(flash);
      for (const item of started) raise(item.id, item.title, promptText(item.promptKind));
    },
    // A chat's task started or ended (the chat manager's onRun).
    run(event) {
      if (!event || typeof event.chatId !== "string") return;
      if (event.type === "start") { notified.delete(event.chatId); return; }
      if (event.type !== "finished") return;
      const alreadyTold = notified.has(event.chatId);
      notified.delete(event.chatId);
      if (!on()) return;
      if (event.background) { raise(event.chatId, event.title, outcomeText(event.outcome, event.reason)); return; }
      if (away()) safely(flash);
      else if (!event.covered || !event.outcome || !isFailure(event.outcome)) return;
      // One notification per run: a run that already asked for an approval
      // while the user was away does not notify again for its end.
      if (!alreadyTold) raise(event.chatId, event.title, outcomeText(event.outcome));
      notified.delete(event.chatId);
    },
    // The window came to the front: the user has seen what waits.
    focused() { notified.clear(); },
  };
}
