// A checklist never supplies a new opportunity. For the latest exchange
// only, narrow the existing one to the individual lines the user accepted.
// Reconstruct evidence from the reply. Edited list titles stay private.
import { replyProse } from "../agent/history-view.js";
import { unansweredPostsStart } from "../agent/host-posts.js";
import { DAY, REVIEW_HORIZON } from "../agent/outreach.js";
import { openWorkStore, workTitle } from "../open-work.js";
import { fingerprint, ownerKey } from "./outreach-sources.js";
import { lastCheck } from "./outreach-state.js";

export function workFor(bot, saved = openWorkStore(bot.id).read()) {
  return saved.owner === ownerKey(bot) ? saved : { ...saved, owner: ownerKey(bot), items: [], retired: [] };
}

// Offer short visible bullets and numbered steps, or a short prose reply.
// Never mine code blocks, checked boxes, tool calls, reports or host posts.
export function suggestedLines(messages, exchange) {
  const reply = messages[unansweredPostsStart(messages) - 1];
  if (reply?.role !== "assistant" || reply.tool_calls?.length || typeof reply.content !== "string" || reply.content.length > 16_000) return [];
  const text = replyProse(reply.content, true);
  const lines = [];
  let fence = "", listed = false;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    const match = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+(.+)$/.exec(line);
    if (!match) continue;
    listed = true;
    if (/^\[[xX]\]/.test(match[1])) continue;
    const title = workTitle(match[1].replace(/^\[ \]\s*/, "").replaceAll("**", ""));
    if (title && !/[<>]/.test(title)) lines.push(title);
    if (lines.length === 12) break;
  }
  if (!listed && !fence && !/[<>]|^#/.test(text)) {
    const title = workTitle(text);
    if (title) lines.push(title);
  }
  return lines.map((title, index) => ({ title, key: fingerprint(exchange, text, index) }));
}

export const workKey = (owner, id) => fingerprint(owner, "work", id);

export function canLink(checks, reason, now) {
  const check = lastCheck(checks, reason);
  return check ? Boolean(check.next && now - check.observed <= REVIEW_HORIZON) : now - reason.observed <= DAY;
}

const covers = (list, key) => list.items.some(item => item.source?.exchange === key) ||
  list.retired.some(source => source.exchange === key);

export function workReasons(bot, chat, reason) {
  if (!reason) return [];
  const list = workFor(bot);
  if (!covers(list, reason.key)) return [reason];
  const lines = suggestedLines(chat.agent.conversation, reason.key);
  const reasons = [];
  for (const item of list.items) {
    if (!item.linked || item.source.exchange !== reason.key) continue;
    const line = lines.find(row => row.key === item.source.suggestion);
    if (line) reasons.push({ ...reason, key: workKey(reason.owner, item.id), exchangeKey: reason.key,
      source: "accepted reply suggestion", evidence: line.title });
  }
  return reasons;
}

// Recheck under the final write lock. A new link also supersedes a
// whole-exchange decision that was in flight when the UI accepted it.
export function stillLinked(bot, reason) {
  const list = workFor(bot);
  if (!reason.exchangeKey) return !covers(list, reason.key);
  return list.items.some(item => item.linked && item.source.exchange === reason.exchangeKey &&
    workKey(reason.owner, item.id) === reason.key);
}
