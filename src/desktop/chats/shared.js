// Small pieces the chat manager (src/desktop/chats.js) shares with its bot
// reports and background handoff.
import { discardStagedAttachments } from "../../attachments.js";

// The outcome a chat shows (as `error`) when what it finished needs the user.
export const NEEDS_ATTENTION = "Needs attention";

// Staging belongs to the chat. A task finishing without a window can still
// accept its files, so discard the leftovers when that chat actually quits.
// A synchronous failure must not prevent other agents from quitting too.
export async function quitChat(chat) {
  if (chat.staged?.size) discardStagedAttachments(chat.staged);
  return chat.agent.quit();
}

// Waits for a promise at most ms; its failure is ignored.
export function bounded(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); });
  return Promise.race([Promise.resolve(promise).catch(() => {}), timeout]).finally(() => clearTimeout(timer));
}
