// What the window shows in its main area, worked out from plain values so it
// can be tested without React: the place a request opens, and which chat a
// new conversation or a command may use. The right panel's rules are in
// panel-view.js; useWorkspaceLayout (workspace-layout.js) holds the state.
import { isPlace } from './nav-view.js';
import { hasDraftFiles } from './composer-input.js';

// Return null when a navigation target isn't available.
export function placeToShow(target) {
  return isPlace(target) ? target : null;
}

// Resuming a conversation can reuse a blank Gizmo session. A draft, including
// a staged file, stays attached to its original session.
export function reusableChat({ chats, list, selectedChatId }, draft) {
  const current = chats[selectedChatId];
  const listed = list.find(item => item.id === selectedChatId);
  if (!current || current.entries.length || current.busy || current.prompt || current.restoreInput || current.failedSends?.length) return null;
  return listed?.botId || listed?.sessionId || listed?.customTitle || draft?.text?.trim() || hasDraftFiles(draft) ? null : current;
}

// Skills can use attachments. Keep the shortcut in the chat's unsent
// messages until it can have the editor (and its own files) to itself.
export function heldSkillCommand(text, conversation, draft) {
  if (!draft?.text && !hasDraftFiles(draft) && !draft?.dictating) return null;
  return { kind: 'command', text, attachments: [], conversation };
}

// A task name can contain a real bot handle. The mention parser treats a
// quoted line as data, including when the user sends the draft unchanged.
export function reviewDraft(task, started, sessionId) {
  const name = task.replace(/\s+/g, ' ').trim();
  const source = sessionId ? `\n\nRead saved run ${sessionId}.` :
    ' If you cannot find the report, ask me for it.';
  return `Review the scheduled run from ${started}.\n> ${name}\n\nWhat succeeded and what still needs attention? Do not repeat or change anything yet.${source}`;
}

export function reviewDraftProblem(chat, summary, draft, action = 'drafting a review') {
  if (chat.busy || chat.prompt || summary.background || summary.status === 'awaiting_approval') {
    return 'This chat is busy. Finish its current work before ' + action + '.';
  }
  if (chat.continuation && !chat.continuation.manual) {
    return 'This chat is continuing a task. Finish it or choose “Start a new task instead” before ' + action + '.';
  }
  if (chat.restoreInput || draft?.text?.trim() || hasDraftFiles(draft)) {
    return 'Your existing draft is still here. Send or clear it before ' + action + '.';
  }
  return '';
}

// A chat that can run a command now: the shown one if it is idle, otherwise
// the first idle one listed. undefined when every chat is busy or asking.
export function idleChatId({ chats, list, selectedChatId }) {
  const idle = id => chats[id] && !chats[id].busy && !chats[id].prompt;
  return idle(selectedChatId) ? selectedChatId : list.find(item => idle(item.id))?.id;
}
