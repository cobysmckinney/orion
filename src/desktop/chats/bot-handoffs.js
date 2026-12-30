// A source is the last completed reply in one open chat. An idle chat
// never needs to be opened, searched or started to offer a handoff.
import { MAIN_BOT_IDENTITY, MAX_INVITES } from "../../bot-mentions.js";
import { directContribution, retryMembers } from "../../bot-handoff.js";
import { replyProse } from "../../agent/history-view.js";
import { isRealUserMessage } from "../../context.js";

function available(chat) {
  if (!chat?.agent?.ready || chat.closing || chat.starting || chat.submitting || chat.agent.busy ||
      chat.background || chat.workspaceMismatch || chat.ui.prompting) return null;
  const handoff = chat.agent.botHandoff;
  return handoff?.leadId === (chat.botId ?? MAIN_BOT_IDENTITY.id) ? handoff : null;
}

export function handoffSummary(chat) {
  const handoff = available(chat);
  if (!handoff) return {};
  const { replyId, authorId, authorIds, direct, members, team } = handoff;
  const retryIds = retryMembers(handoff).map(member => member.id);
  return { handoff: { replyId, authorId, authorIds, direct, team,
    ...(retryIds.length && { retryIds }),
    members: members.map(({ id, name, handle }) => ({ id, name, handle })) } };
}

// A direct chat holds the answer once, in its history. Resolve the end
// of that exact exchange, even after an acknowledgement or failed turn.
function directAnswer(messages, sentAt) {
  if (!sentAt) return null;
  const start = messages.findLastIndex(item => item.sent_at === sentAt && isRealUserMessage(item));
  if (start < 0) return null;
  let end = start + 1;
  while (end < messages.length && !isRealUserMessage(messages[end])) end++;
  return messages[end - 1];
}

// The desktop Retry button sends bare /continue. The same contributors
// can return, with fresh permission to share their own work. If sharing
// never happened, the lead can still consult the earlier contributors.
// Never make the rest of the roster available through a command.
function retryBoard(chat, bots) {
  const last = available(chat);
  if (!last?.retryAfter) return null;
  const previous = retryMembers(last);
  const text = "Try again.";
  const board = previous.length ? bots.continuingBots(text, chat.botId, previous) : bots.invitationOptions(text, chat.botId);
  if (!board) return null;
  const candidates = previous.length ? [] : board.candidates.filter(bot => last.members.some(member =>
    member.id === bot.id && member.name === bot.name && member.handle === bot.handle && (!member.revision || member.revision === bot.revision)));
  if (!last.direct && !previous.length && !candidates.length) return null;
  return { ...board, candidates, retryHandoff: last, resume: true, ...(!previous.length && { lastContributors: last }) };
}

// Only opaque ids can cross the bridge. Resolve them here, before
// accepting the draft or consuming its files. A stale selection cannot
// silently switch to the latest reply, a namesake or the lead alone.
export function draftBoard(chats, bots, chat, text, invitees, selection, attached = false, assignments) {
  const ids = invitees ?? [];
  if (assignments !== undefined && !ids.length) throw new Error("Invite a group before assigning duties.");
  if (selection === undefined) {
    if (ids.length) return bots.invitedBots(text, chat.botId, ids, assignments);
    if (!attached && text.trim() === "/continue") return retryBoard(chat, bots);
    const board = bots?.invitationOptions?.(text, chat.botId);
    const last = board && available(chat);
    // A lead can recognize a subtler follow-up in context, in any
    // language. Only this chat's contributors are eligible, and the
    // lead must still use a normal, permission-checked invitation.
    if (last) board.lastContributors = last;
    return board;
  }
  if (selection === "solo" && !ids.length && !text.trimStart().startsWith("/")) {
    // A private edit in the writer's own chat can still be retried.
    const last = available(chat);
    const board = last?.direct && bots.invitationOptions(text, chat.botId, true);
    return board ? { ...board, candidates: [], lastContributors: last } : null;
  }
  if (selection === "named" && ids.length) {
    // A renamed author no longer matches the draft it wrote, so it starts
    // fresh. Say so instead of letting it revise something it never saw.
    const board = bots.invitedBots(text, chat.botId, ids, assignments);
    const authors = available(chat)?.members ?? [];
    return { ...board, candidates: [], withoutWork: board.members.filter(({ id }) => authors.some(author => author.id === id)).map(member => member.handle) };
  }
  if (!text.trim() || text.trimStart().startsWith("/") ||
      (ids.length && (selection?.chatId !== chat.id || !selection.botIds?.every(id => ids.includes(id))))) {
    throw new Error("Check the bot invitations in this message.");
  }
  const source = chats.get(selection?.chatId);
  const handoff = available(source);
  const selected = selection?.botIds;
  const changed = () => new Error("That work is no longer available. Restore the message and choose who should help.");
  if (!handoff || handoff.replyId !== selection.replyId || !Array.isArray(selected) || !selected.length ||
      selected.length > MAX_INVITES || new Set(selected).size !== selected.length) throw changed();
  const previous = selected.map(id => handoff.members.find(member => member.id === id));
  if (previous.some(member => !member)) throw changed();
  if (ids.length) {
    // Explicit mentions still decide the entire guest list. Reuse only
    // the contributions marked in the composer for this same chat.
    const board = bots.invitedBots(text, chat.botId, ids, assignments);
    if (previous.some(prior => !board.members.some(member => member.id === prior.id &&
      member.handle === prior.handle && member.name === prior.name && (!prior.revision || prior.revision === member.revision)))) throw changed();
    return { ...board, candidates: [], previous, retryHandoff: handoff };
  }
  if (handoff.direct) {
    const answer = directAnswer(source.agent.conversation, handoff.sentAt);
    if (source === chat || answer?.role !== "assistant" || answer.tool_calls?.length) throw changed();
    previous[0] = directContribution(previous[0], replyProse(answer.content, source.agent.toolMode === "bridge"));
    if (!previous[0]) throw changed();
  }
  const board = bots.continuingBots(text, chat.botId, previous);
  if (source === chat) board.retryHandoff = handoff;
  else {
    const resolve = board.approvedMember;
    const stillAvailable = () => chats.get(source.id) === source && available(source) === handoff;
    const current = board.memberCurrent;
    board.approvedMember = target => stillAvailable() ? resolve(target) : null;
    board.memberCurrent = target => stillAvailable() && (!current || current(target));
  }
  return board;
}
