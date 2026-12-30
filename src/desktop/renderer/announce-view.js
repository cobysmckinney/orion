// The window's one polite live region (#759) announces a chat starting,
// a request for the user's answer and the task's outcome. Individual
// phases ("Waiting for response", a tool's approval) show in the status line
// and the sidebar rows, where a screen reader finds them, and are not spoken
// as they change. The chat in view is spoken of plainly ("Finished."), any
// other chat by its title ("Inbox digest finished."). A chat starting out of
// view (a bot's run) is not announced; it is announced when it needs the
// user or ends.
import { chatEnd, CHAT_ENDINGS } from '../chat-outcome.js';
import { chatStatusView, chatTitle } from './chat-store.js';

const BUSY = new Set(['working', 'awaiting_approval']);

// Each chat's state as the live region compares it: its status (with the
// browser's waits, as the sidebar shows them) and its last outcome.
export function announceStates(list) {
  const states = new Map();
  for (const summary of Array.isArray(list) ? list : []) {
    if (typeof summary?.id !== 'string') continue;
    states.set(summary.id, { status: chatStatusView(summary).status, outcome: summary.outcome ?? null, title: chatTitle(summary) });
  }
  return states;
}

const SENTENCES = {
  ...CHAT_ENDINGS,
  started: { shown: 'Started.', other: null },
  answer: { shown: 'Needs your answer.', other: title => `${title} needs your answer.` },
};

// What changed for one chat that is worth saying, or null.
export function chatChange(before, after) {
  const was = before?.status ?? 'idle';
  const now = after.status;
  if (now === 'awaiting_approval') return was === 'awaiting_approval' ? null : 'answer';
  if (now === 'working') return BUSY.has(was) ? null : 'started';
  if (BUSY.has(was)) return chatEnd(after.outcome, now);
  if (now === 'error' && was !== 'error') return 'failed';
  return null;
}

// The sentence to speak for the change from `previous` (announceStates of
// the last list, or null before the first) to `list`, and the states to
// keep for the next. The first list is only remembered: what was already
// so when the window opened is not announced.
export function announcement(previous, list, selectedChatId) {
  const states = announceStates(list);
  if (!previous) return { states, text: '' };
  const sentences = [];
  for (const [id, after] of states) {
    const change = chatChange(previous.get(id), after);
    if (!change) continue;
    const words = SENTENCES[change];
    const sentence = id === selectedChatId ? words.shown : words.other?.(after.title);
    if (sentence) sentences.push(sentence);
  }
  return { states, text: sentences.join(' ') };
}
