// What the Copy actions put on the clipboard: the source Markdown of a reply,
// and a whole conversation as Markdown (the user's messages and the answers,
// not the work steps, reasoning or notices). Pure; unit-tested in Node.
import { splitTurn } from './turns.js';
import { FOLLOW_UP, isReplyRole } from '../../ui-roles.js';
import { BRAND } from './brand.js';

const joinTexts = entries => entries.map(entry => String(entry.text ?? '').trim()).filter(Boolean).join('\n\n');

// A reply's answer: the text after its last step or reasoning block.
export function replyMarkdown(entries) {
  return joinTexts(splitTurn(entries ?? []).answer.filter(entry => isReplyRole(entry.role)));
}

// Roles outside a run that are part of the conversation, and how they are headed.
const SPEAKERS = { YOU: 'You', HISTORY: 'You', 'RUN REPORT': 'Run report' };

function messageMarkdown(group, author) {
  if (group.turnId) {
    const answer = replyMarkdown(group.entries);
    return answer && `### ${author}\n\n${answer}`;
  }
  const entry = group.entry ?? {};
  const speaker = isReplyRole(entry.role) || entry.role === FOLLOW_UP ? author : SPEAKERS[entry.role];
  const text = String(entry.text ?? '').trim();
  return speaker && text ? `### ${speaker}\n\n${text}` : '';
}

// Stop at the first message. Notices and unfinished work alone can't be copied.
export function hasConversationMessages(groups) {
  return groups.some(group => messageMarkdown(group, BRAND));
}

// groups: the chat's turn groups (chat.groups). author: who replies.
export function conversationMarkdown(groups, { author = BRAND } = {}) {
  return (groups ?? []).map(group => messageMarkdown(group, author)).filter(Boolean).join('\n\n');
}
