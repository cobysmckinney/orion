// One completed exchange, scoped to its conversation. A returning bot
// gets its own previous work, never a transcript, a tool result or another
// bot's brief. A handoff describes work. It cannot authorize an invitation.
import { MAIN_BOT_IDENTITY, MAX_INVITES } from "./bot-mentions.js";
import { isBotId } from "./bot-tasks.js";
import { isSuccess } from "./outcomes.js";
import { containsSecret } from "./learning/redact.js";

export const MAX_BOT_POST = 6_000;
const MAX_BRIEF = 2_000;
const main = MAIN_BOT_IDENTITY.id;
const validId = id => id === main || isBotId(id);
const identity = ({ id, name, handle }) => ({ id, name, handle });
const safeText = (text, max) => typeof text === "string" && text.length <= max && !!text.trim() && !containsSecret(text);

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
    const { id, name, handle, request, work, partial } = member ?? {};
    if (!validId(id) || seen.has(id) || !safeText(name, 120) || !safeText(handle, 100) ||
        !/^[\p{L}\p{M}\p{N}_~-]+$/u.test(handle)) return null;
    if (direct === true) {
      if (members.length !== 1 || id === main || id !== leadId) return null;
      checked.push(identity(member));
    } else {
      if (id === value.leadId || !safeText(work, MAX_BOT_POST) || (request !== undefined && !safeText(request, MAX_BRIEF))) return null;
      checked.push({ ...identity(member), ...(request && { request }), work, ...(partial === true && { partial: true }) });
    }
    seen.add(id);
  }
  if (value.authorId && (!seen.has(value.authorId) || direct)) return null;
  return { replyId, leadId: value.leadId, members: checked, ...(direct && { direct: true }),
    ...(value.authorId && { authorId: value.authorId }) };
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
  // if they fit, without truncating a draft to fit a short clarification.
  const used = posts.findLast(post => delivered(post, answer));
  const pair = posts.join("\n\n");
  const longer = posts[0].length > posts.at(-1).length ? posts[0] : posts.at(-1);
  return { ...member, work: used ?? (pair.length <= MAX_BOT_POST ? pair : longer) };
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

export function completedHandoff(board, replyId, answer) {
  if (!answer?.trim()) return null;
  const leadId = board.lead.id;
  const normalized = normalize(answer);
  const members = [...board.work.values()].map(item => lastWork(item, normalized));
  if (!members.length) {
    if (board.members.length || leadId === main || !safeText(answer, MAX_BOT_POST)) return null;
    return { replyId, leadId, direct: true, members: [identity(board.lead)] };
  }
  const matches = members.length === 1 ? members : members.filter(item => delivered(item.work, normalized));
  // Leads sometimes introduce or reformat a draft. If the visible
  // answer doesn't settle authorship, prefer the one assigned author
  // over any helpers they consulted. A shared assignment stays shared.
  const authors = matches.length === 1 ? matches : members.filter(item => board.assigned.has(item.id));
  return { replyId, leadId, members, ...(authors.length === 1 && { authorId: authors[0].id }) };
}

// A direct answer can be used only through a deliberate choice in a
// different chat, and goes back to its author. Never take arbitrary
// message text from a renderer, a tool or a saved handoff field.
export function directContribution(member, answer) {
  return safeText(answer, MAX_BOT_POST) ? { ...identity(member), work: answer } : null;
}
