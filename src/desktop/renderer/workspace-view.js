// What the window shows in its main area, worked out from plain values so it
// can be tested without React: the place a request opens, and whether a chat
// can be reused to resume a conversation. The right panel's rules are in
// panel-view.js; useWorkspaceLayout (workspace-layout.js) holds the state.
import { isPlace } from './nav-view.js';
import { hasDraftFiles, hasUnsent } from './composer-input.js';
import { plainLine } from '../../approval-wording.js';
import { skippedApproval, skippedExplanation } from '../../run-review-facts.js';

// Return null when a navigation target isn't available.
export function placeToShow(target) {
  return isPlace(target) ? target : null;
}

// Resuming a conversation can reuse a blank Gizmo session. A draft, including
// a staged file, stays attached to its original session.
export function reusableChat({ chats, list, selectedChatId }, draft) {
  const current = chats[selectedChatId];
  const listed = list.find(item => item.id === selectedChatId);
  if (!current || current.entries.length || current.busy || current.prompt || current.restoreInput || current.failedSends?.length ||
      current.artifacts?.length || current.continuation || current.side || current.followUp || hasUnsent(draft)) return null;
  return !listed || listed.botId || listed.sessionId || listed.customTitle || listed.settled || listed.kept || listed.background ||
    listed.hasDraft || listed.hasTabs || listed.browserWait || listed.browserPaused || listed.pending || listed.admin ||
    listed.workspaceMismatch || listed.unseen || listed.answering || ['working', 'awaiting_approval'].includes(listed.status) ? null : current;
}

// Skills can use attachments. Keep the shortcut in the chat's unsent
// messages until it can have the editor (and its own files) to itself.
export function heldSkillCommand(text, conversation, draft) {
  if (!draft?.text && !draft?.quote && !hasDraftFiles(draft) && !draft?.dictating) return null;
  return { kind: 'command', text, attachments: [], conversation };
}

// A task or bot name can contain a real bot handle. The mention parser
// treats quoted lines as data. Keep the exact run even without a session.
export function reviewDraft(run) {
  const { owner, bot, taskId, task, started } = run.source;
  const info = skippedApproval(run);
  const explanation = skippedExplanation(plainLine(bot, 100), info);
  const question = info?.lastSkipped
    ? 'Check whether that step is still unfinished. If so, suggest how to finish just that step. Leave completed work alone.'
    : 'What succeeded and what still needs attention?';
  const source = run.sessionId ? `Read saved run ${run.sessionId}.` : 'If you cannot find the report, ask me for it.';
  return [`Review the saved run from ${started} (bot ${owner}, task ${taskId}).`, `> ${plainLine(task, 200)}`,
    ...(explanation ? [`> ${explanation}`] : []), '', `${question} Do not repeat or change anything yet.`, '', source].join('\n');
}

export function reviewDraftProblem(chat, summary, draft, action = 'drafting a review') {
  if (chat.busy || chat.prompt || summary.background || summary.status === 'awaiting_approval') {
    return 'This chat is busy. Finish its current work before ' + action + '.';
  }
  if (chat.continuation && !chat.continuation.manual) {
    return 'This chat is continuing a task. Finish it or choose “Start a new task instead” before ' + action + '.';
  }
  if (chat.restoreInput || chat.failedSends?.length || hasUnsent(draft)) {
    return 'Your existing draft is still here. Send or clear it before ' + action + '.';
  }
  return '';
}
