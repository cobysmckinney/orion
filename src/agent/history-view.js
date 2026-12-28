// What a resumed conversation shows. The saved history holds everything the
// model needs (host results, client notes, bridge requests); the reader gets
// what they said, what Gizmo answered, and one short line about the resume.
import { HOST_RESULT_PREFIX, isRealUserMessage, RECOVERY_BOUNDARY, SUMMARY_PREFIX, startsWithMarker } from "../context.js";
import { createResponseView } from "../ui-helpers.js";
import { replySummary } from "../reply-records.js";
import { postedLabel } from "./host-posts.js";

const SUMMARY_NOTE = "Earlier messages in this conversation were summarized to save space.";

// The part of a saved reply the user saw: in bridge mode, its prose without
// the host requests it ended with.
export function replyProse(content, bridge) {
  if (typeof content !== "string") return "";
  if (!bridge) return content.trim();
  let shown = "";
  const view = createResponseView({ message: () => ({}), append: (_entry, text) => { shown += text; } }, true);
  // The view judges a line once it ends, so the last one is ended too.
  view.write(`${content}\n`);
  view.finish(content, false);
  return shown.trim();
}

const isSummary = (message) => message.role === "user" && typeof message.content === "string" &&
  startsWithMarker(message.content.trimStart(), SUMMARY_PREFIX);

// The message a host post placed after `note` (src/agent/host-posts.js), or null.
const postedAfter = (note, next) => (postedLabel(note) && next?.role === "assistant" && !next.tool_calls ? next : null);

// The entries to show for a restored history, oldest first: { role, text }.
// HISTORY is the user's own message and Gizmo a reply; TOOL HISTORY (results,
// client notes, the compaction summary) is diagnostic detail. A message the
// host placed appears under its label, without its note.
export function historyEntries(conversation, { bridge = false, replies = [] } = {}) {
  const entries = [];
  // Only the last visible answer belongs to a receipt. Intermediate prose,
  // posted reports and the hidden operation results are not separate turns.
  const byTime = new Map(replies.map(reply => [reply.updates.at(-1) ?? reply.sentAt, reply]));
  let receipt, answer;
  const attach = () => {
    if (!receipt) return;
    if (answer) answer.receipt = replySummary(receipt);
    else if (receipt.actions.length || receipt.sources.length) {
      entries.push({ role: "SYSTEM", text: receipt.outcome + " · No final answer was recorded.", receipt: replySummary(receipt) });
    }
  };
  for (let index = 0; index < conversation.length; index++) {
    const message = conversation[index];
    const content = typeof message.content === "string" ? message.content : "";
    const posted = postedAfter(message, conversation[index + 1]);
    if (posted) {
      entries.push({ role: postedLabel(message), text: posted.content || "" });
      index++;
    } else if (isSummary(message)) {
      entries.push({ role: "SYSTEM", text: SUMMARY_NOTE }, { role: "TOOL HISTORY", text: content });
    } else if (isRealUserMessage(message)) {
      attach();
      receipt = byTime.get(message.sent_at);
      answer = null;
      if (content.trim()) entries.push({ role: "HISTORY", text: content });
    } else if (message.role === "assistant") {
      const text = replyProse(content, bridge);
      if (text) entries.push(answer = { role: "ORION", text });
    } else if (content.trim()) {
      entries.push({ role: "TOOL HISTORY", text: content });
    }
  }
  attach();
  return entries;
}

const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const parsed = (text) => { try { const value = JSON.parse(text); return value && typeof value === "object" ? value : null; } catch { return null; } };

// A saved result as { name, result }, or null: a native tool message (named
// by its call) or a bridge host result (which names its operation).
function savedResult(message, callNames) {
  if (message.role === "tool") return { name: callNames.get(message.tool_call_id), result: parsed(message.content) };
  if (message.role !== "user" || typeof message.content !== "string" || !startsWithMarker(message.content.trimStart(), HOST_RESULT_PREFIX)) return null;
  const name = /^Requested operation: (.+)$/m.exec(message.content)?.[1];
  return { name, result: parsed(/^Result: (.*)$/m.exec(message.content)?.[1] ?? "") };
}

// The operations the last turn still had running when its process ended
// (Gizmo killed, a crash, a power cut): their saved result is the
// recovery boundary, so whether they ran is unknown. Tool names only, in
// order, each once; never their arguments.
export function interruptedOperations(conversation) {
  const start = Math.max(0, conversation.findLastIndex(isRealUserMessage));
  const callNames = new Map();
  const names = [];
  for (const message of conversation.slice(start)) {
    for (const call of message.role === "assistant" ? message.tool_calls ?? [] : []) callNames.set(call.id, call.function?.name);
    const saved = savedResult(message, callNames);
    if (saved?.result?.outcome_unknown !== true || !String(saved.result.error ?? "").startsWith(RECOVERY_BOUNDARY)) continue;
    const name = TOOL_NAME.test(saved.name ?? "") ? saved.name : "an operation";
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);

// The one notice a resume leaves in the conversation. Lines after the first
// appear only when they tell the user something they need to know.
// interrupted: interruptedOperations of the conversation.
export function resumeSummary({ savedModel, currentModel, savedWorkspace, foreignWorkspace, toolMode, previousToolMode, interrupted = [] }) {
  const lines = ["Conversation resumed. Nothing from it was run again."];
  if (interrupted.length) {
    const several = interrupted.length > 1;
    lines.push(`Outcome unknown: ${listed(interrupted)} ${several ? "were" : "was"} still running when Gizmo closed. Check before trying again; Gizmo does not repeat ${several ? "them" : "it"}.`);
  }
  if (savedModel && savedModel !== currentModel) lines.push(`Saved with ${savedModel}. You’re still using ${currentModel}.`);
  if (foreignWorkspace) lines.push(`It was saved in ${savedWorkspace || "an unknown folder"}, so its file paths and results may not apply here.`);
  if (toolMode !== previousToolMode) lines.push(`Tool mode for this conversation: ${toolMode}.`);
  return lines.join("\n");
}
