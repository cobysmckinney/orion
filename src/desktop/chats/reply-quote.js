// A quote is an offset into one completed reply, never free-form instructions
// or a renderer-supplied copy of the answer. Look up its receipt in this chat.
import { createHash } from "node:crypto";
import { isRealUserMessage } from "../../context.js";
import { isCompleted } from "../../outcomes.js";
import { postedLabel } from "../../agent/host-posts.js";
import { replyProse } from "../../agent/history-view.js";
import { renderedMarkdown } from "../markdown.js";
import { CHECKS } from "../ipc/contract.js";

function completedAnswer(agent, id) {
  const receipt = agent.sessionSnapshot().replyRecords?.find(item => item.id === id);
  if (!isCompleted(receipt?.outcome)) return "";
  const sentAt = receipt.updates.at(-1) ?? receipt.sentAt;
  const history = agent.conversation;
  const start = history.findLastIndex(item => item.sent_at === sentAt && isRealUserMessage(item));
  if (start < 0) return "";
  // A follow-up belongs to the same receipt. Only its final answer counts,
  // never intermediate tool prose, a posted report or a later exchange.
  let answer;
  for (let index = start + 1; index < history.length; index++) {
    const item = history[index];
    if (isRealUserMessage(item) || postedLabel(item)) break;
    if (item.role === "assistant") answer = item;
  }
  if (!answer || answer.tool_calls?.length) return "";
  return replyProse(answer.content, agent.toolMode === "bridge");
}

export function checkReplyQuote(agent, quote) {
  if (quote === undefined) return;
  const changed = () => new Error("The quoted reply changed or is no longer in this conversation. Remove the quote or select the passage again.");
  if (!CHECKS.replyQuote(quote) || quote.conversationId !== agent.conversationId) throw changed();
  const answer = completedAnswer(agent, quote.replyId);
  if (!answer || createHash("sha256").update(answer).digest("hex") !== quote.digest) throw changed();
  const visible = renderedMarkdown(answer);
  if (visible.slice(quote.start, quote.start + quote.text.length) !== quote.text) throw changed();
}
