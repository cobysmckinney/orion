// One completed exchange, scoped to its conversation. A returning bot
// gets its own previous work, never a transcript, a tool result or another
// bot's brief. A handoff describes work. It cannot authorize an invitation.
import { isBotRetry, MAIN_BOT_IDENTITY, MAX_INVITES } from "./bot-mentions.js";
import { isBotId } from "./bot-tasks.js";
import { isSuccess } from "./outcomes.js";
import { containsSecret } from "./learning/redact.js";
import { isToolResultMessage } from "./context.js";
import { isHostRequestStart } from "./host-requests.js";

export const MAX_BOT_POST = 6_000;
const MAX_BRIEF = 2_000;
const main = MAIN_BOT_IDENTITY.id;
const validId = id => id === main || isBotId(id);
const identity = ({ id, name, handle, revision }) => ({ id, name, handle, ...(revision && { revision }) });
const safeText = (text, max) => typeof text === "string" && text.length <= max && !!text.trim() && !containsSecret(text);

// Older readers interpret team as every member. Only write that flag
// when every contributor really did write the draft.
function authorship(authorIds, count) {
  if (!authorIds.length) return {};
  if (authorIds.length === 1) return { authorIds, authorId: authorIds[0] };
  return { authorIds, ...(authorIds.length === count && { team: true }) };
}

// Check optional metadata on the way to disk and back. Do not make a
// conversation unreadable if its handoff is damaged or belongs to an
// older turn. A direct chat needs no second copy of its visible answer.
export function savedBotHandoff(value, reply, leadId) {
  const { members, replyId, direct } = value ?? {};
  if (!reply || !replyId || reply.id !== replyId || !(isSuccess(reply.outcome) || (!direct && reply.outcome === "Partial")) ||
      value.leadId !== (leadId ?? main) ||
      (direct !== undefined && direct !== true) || (value.authorId !== undefined && !validId(value.authorId)) ||
      !Array.isArray(members) || !members.length || members.length > MAX_INVITES) return null;
  const seen = new Set();
  const checked = [];
  for (const member of members) {
    const { id, name, handle, request, work, partial, retryRequest } = member ?? {};
    if (!validId(id) || seen.has(id) || (member.revision !== undefined &&
        (typeof member.revision !== "string" || !/^[a-f0-9]{64}$/.test(member.revision))) || !safeText(name, 120) || !safeText(handle, 100) ||
        !/^[\p{L}\p{M}\p{N}_~-]+$/u.test(handle)) return null;
    if (direct === true) {
      if (members.length !== 1 || id === main || id !== leadId) return null;
      checked.push(identity(member));
    } else {
      if (id === value.leadId || !safeText(work, MAX_BOT_POST) || (request !== undefined && !safeText(request, MAX_BRIEF))) return null;
      checked.push({ ...identity(member), ...(request && { request }), work, ...(partial === true && { partial: true }),
        ...(value.retryAfter && member.retrySelected === true && { retrySelected: true }),
        ...(value.retryAfter && safeText(retryRequest, MAX_BRIEF) && { retryRequest }) });
    }
    seen.add(id);
  }
  const ids = value.authorIds === undefined ? (value.authorId ? [value.authorId] : []) : value.authorIds;
  if (!Array.isArray(ids) || (value.authorIds !== undefined && !ids.length) || ids.length > checked.length ||
      (direct && ids.length) || new Set(ids).size !== ids.length || ids.some(id => !seen.has(id)) ||
      (value.authorId && (ids.length !== 1 || ids[0] !== value.authorId))) return null;
  return { replyId, leadId: value.leadId, members: checked, ...(direct && { direct: true, sentAt: reply.updates.at(-1) ?? reply.sentAt }),
    ...authorship([...ids], checked.length) };
}

// Prefer a single author when the lead used their draft. A supporting
// fact or the last person to speak need not be the author. If more than
// one contribution fits, keep the team together.
const normalize = text => text.replace(/^>\s?/gm, "").replaceAll("**", "").replace(/\s+/g, " ").trim().toLowerCase();

function delivered(work, answer) {
  const text = normalize(work);
  return text === answer || (text.length >= 60 && answer.includes(text));
}

function lastWork({ posts, ...member }, answer) {
  // A follow-up through ask_bot might replace a draft or just clarify
  // one fact. Prefer the version the lead delivered. Otherwise keep both
  // if they fit, falling back to the newest complete version.
  const used = posts.findLast(post => delivered(post, answer));
  const pair = posts.join("\n\n");
  return { ...member, work: used ?? (pair.length <= MAX_BOT_POST ? pair : posts.at(-1)) };
}

// Called only with the shareable composer text, before files or browser
// notes were added. Retain the original assignment through successive edits.
export function recordContribution(board, member, post) {
  const { id } = member;
  // A real draft with a caveat (e.g. a date to confirm) is precisely
  // what the next message can fix. Never save an excerpt as that draft.
  if (post.truncated || !["complete", "partial"].includes(post.status) || !safeText(post.message, MAX_BOT_POST)) return;
  const prior = board.previous?.find(item => item.id === id);
  const request = prior?.request ?? board.text;
  const posts = board.work.get(id)?.posts ?? [];
  posts.push(post.message);
  board.work.set(id, { ...identity(member), ...(safeText(request, MAX_BRIEF) && { request }), posts,
    ...(post.status === "partial" && { partial: true }) });
}

// A short answer to a supporting question ("Friday") doesn't establish
// authorship of a much longer reply. Prefer an explicit return or a
// substantial contribution, regardless of the request's language.
function assignedAuthor(board, member, answer) {
  return board.assigned.has(member.id) && (board.previous?.some(prior => prior.id === member.id) ||
    normalize(member.work).length * 2 >= answer.length);
}

export function completedHandoff(board, replyId, answer) {
  if (!answer?.trim()) return null;
  const leadId = board.lead.id;
  const normalized = normalize(answer);
  const members = [...board.work.values()].map(item => lastWork(item, normalized));
  if (!members.length) {
    if (board.members.length || leadId === main || !safeText(answer, MAX_BOT_POST)) return null;
    return { replyId, leadId, direct: true, members: [identity(board.lead)] };
  }
  const matches = members.filter(item => delivered(item.work, normalized));
  // Include guests who only asked a question in the broadcast count.
  // A large board can return only to a single delivered draft.
  if (board.inviteAll && board.members.length > MAX_INVITES) {
    if (matches.length !== 1) return null;
    return { replyId, leadId, members: matches, ...authorship([matches[0].id], 1) };
  }
  // Leads sometimes introduce or reformat a draft. If the visible
  // answer doesn't settle authorship, keep the assigned writers apart
  // from any helpers they consulted.
  const authors = matches.length ? matches : members.filter(item => assignedAuthor(board, item, normalized));
  return { replyId, leadId, members, ...authorship(authors.map(item => item.id), members.length) };
}

// “Try again” after a provider error needs the edit as well as the
// delivered draft. Only return a direction to the same bot that received
// it in this chat. The previous work never comes from the failed attempt.
export function retryDirection(board, member) {
  if (board.retryHandoff?.retryAfter && isBotRetry(board.text)) return member.retryRequest;
}

// A selected contributor can become unavailable before receiving the edit.
// Older handoffs identify only the recipients who received it.
export function retryMembers(handoff) {
  return handoff.retryAfter ? handoff.members.filter(member => member.retrySelected || member.retryRequest) : [];
}

// Walk back over complete lookup rounds only. A change, uncertain action,
// host note or unrelated answer ends the chain. Session readers can check
// the host's receipts without loading the agent's tool registry.
export function beforeRevisionLookups(messages, end, reply) {
  if (!isToolResultMessage(messages[end - 1])) return end;
  if (reply.more || reply.actions.some(action => action.state !== "failed")) return -1;
  while (isToolResultMessage(messages[end - 1])) {
    const last = end;
    const role = messages[end - 1].role;
    while (messages[end - 1]?.role === role && isToolResultMessage(messages[end - 1])) end--;
    const request = messages[end - 1];
    if (request?.role !== "assistant") return -1;
    const count = role === "tool" ? request.tool_calls?.length
      : request.content?.split(/\r?\n/).filter(isHostRequestStart).length;
    if (count !== last - end) return -1;
    end--;
  }
  return end;
}

// Only a standalone acknowledgement may be skipped when looking back
// for the last actual work. A new request after "thanks" starts a turn.
export function acknowledgesWork(text) {
  if (typeof text !== "string" || text.length > 100) return false;
  const words = text.trim().toLowerCase().replace(/[,.! ]+/g, " ").trim();
  return /^(?:(?:great|perfect|awesome|lovely) )?(?:thanks(?: a lot| so much)?|thank you(?: so much)?)(?: (?:that(?:'s|’s| is| looks| sounds)? )?(?:great|perfect|good|awesome|lovely))?$/.test(words);
}

export function acknowledgedHandoff(last, replyId) {
  const { retryAfter, ...prior } = last;
  return { ...prior, acknowledgedBy: replyId };
}

export function failedHandoff(board, replyId) {
  const last = board.retryHandoff ?? board.lastContributors;
  // A new assignment to a familiar bot must never turn into an edit
  // of its old draft just because the lead failed to answer.
  if (!last || (board.members.length && !board.contacted.size)) return null;
  const { acknowledgedBy, ...source } = last;
  const members = last.members.map(member => {
    const { retrySelected, retryRequest, ...prior } = member;
    const contacted = board.contacted.has(member.id);
    if (!contacted && !board.previous?.some(selected => selected.id === member.id)) return prior;
    const request = retryDirection(board, member) ?? (contacted ? board.text : undefined);
    return { ...prior, retrySelected: true, ...(safeText(request, MAX_BRIEF) && { retryRequest: request }) };
  });
  return { ...source, members, retryAfter: replyId };
}

// A direct answer can be used only through a deliberate choice in a
// different chat, and goes back to its author. Never take arbitrary
// message text from a renderer, a tool or a saved handoff field.
export function directContribution(member, answer) {
  return safeText(answer, MAX_BOT_POST) ? { ...identity(member), work: answer } : null;
}
