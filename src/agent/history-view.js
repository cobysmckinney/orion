// What a resumed conversation shows. The saved history holds everything the
// model needs (host results, client notes, bridge requests); the reader gets
// what they said, what Gizmo answered and any warnings that still apply.
import { isHostResultMessage, isRealUserMessage, PROTOCOL_ERROR_PREFIX, RECOVERY_BOUNDARY, SUMMARY_PREFIX, startsWithMarker } from "../context.js";
import { createResponseView } from "../ui-helpers.js";
import { replySummary } from "../reply-records.js";
import { postedArtifact, postedLabel } from "./host-posts.js";
import { taskSource, taskSources } from "../task-sources.js";
import { messageBeforeAttachments } from "../attachment-path.js";

const SUMMARY_NOTE = "Earlier messages in this conversation were summarized to save space.";

// Older sessions may have a separate summary before the saved messages.
export function restoredMessages(saved) {
  return saved.summary ? [{ role: "user", content: `${SUMMARY_PREFIX}\n${saved.summary}` }, ...saved.messages] : saved.messages;
}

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

// A later provider switch can change the session's mode. A saved bridge
// result or protocol correction still identifies the reply it followed.
const bridgeResponse = message => isHostResultMessage(message) || (message?.role === "user" &&
  typeof message.content === "string" && startsWithMarker(message.content.trimStart(), PROTOCOL_ERROR_PREFIX));

export const attachmentName = file => typeof file?.name === "string"
  ? file.name.replace(/[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]+/gu, " ").split(/[\\/]/).at(-1).trim().slice(0, 240).toWellFormed() : "";

// Keep the complete display text for copying and terminal readers. The
// desktop also needs to distinguish typed paperclips from real attachments.
export function userMessageView(prompt, attachments) {
  const attachmentNames = Array.isArray(attachments) ? attachments.map(attachmentName).filter(Boolean) : [];
  if (!attachmentNames.length) return { text: prompt, attachmentNames };
  const text = prompt + "\n\n" + attachmentNames.map(name => "📎 " + name).join("\n");
  return { text, prompt, attachmentNames };
}

// The entries to show for a restored history, oldest first: { role, text, sources? }.
// HISTORY is the user's own message and Gizmo a reply; TOOL HISTORY (results,
// client notes, the compaction summary) is diagnostic detail. A message the
// host placed appears under its label, without its note.
export function historyEntries(conversation, { bridge = false, replies = [] } = {}) {
  const entries = [];
  // Only the last visible answer belongs to a receipt. Intermediate prose,
  // posted reports and the hidden operation results are not separate turns.
  const byTime = new Map(replies.map(reply => [reply.updates.at(-1) ?? reply.sentAt, reply]));
  // Rebuild source links from the host's saved tool replies. Neither
  // persisted messages nor the text sent to the model need markup.
  const calls = new Map();
  const sources = [];
  let receipt, answer;
  function finishExchange() {
    if (answer && sources.length) answer.sources = taskSources(sources);
    if (receipt) {
      if (answer) answer.receipt = replySummary(receipt);
      else if (receipt.actions.length || receipt.sources.length) {
        entries.push({ role: "SYSTEM", text: receipt.outcome + " · No final answer was recorded.", receipt: replySummary(receipt) });
      }
      receipt = null;
    }
    sources.length = 0;
    calls.clear();
    answer = null;
  }
  for (let index = 0; index < conversation.length; index++) {
    const message = conversation[index];
    const content = typeof message.content === "string" ? message.content : "";
    const posted = postedAfter(message, conversation[index + 1]);
    // A follow-up can replace an in-flight reply after its report was read.
    // Keep that evidence for the revised answer, as the live turn does.
    if (posted || isSummary(message) || (isRealUserMessage(message) && message.follow_up !== true)) finishExchange();
    if (posted) {
      const artifactId = postedArtifact(message);
      entries.push({ role: postedLabel(message), text: posted.content || "", ...(artifactId && { artifactId }) });
      index++;
    } else if (isSummary(message)) {
      entries.push({ role: "SYSTEM", text: SUMMARY_NOTE }, { role: "TOOL HISTORY", text: content });
    } else if (isRealUserMessage(message)) {
      receipt = byTime.get(message.sent_at);
      answer = null;
      const view = userMessageView(messageBeforeAttachments(message), message.attachments);
      if (view.text.trim()) entries.push({ role: "HISTORY", ...view });
    } else if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        if (call.function?.name === "read_scheduled_result") calls.set(call.id, call.function.name);
      }
      const text = replyProse(content, bridge || bridgeResponse(conversation[index + 1]));
      if (text) {
        answer = { role: "ORION", text };
        entries.push(answer);
      }
    } else if (content.trim()) {
      if (calls.has(message.tool_call_id) || content.includes("Requested operation: read_scheduled_result")) {
        const saved = savedResult(message, calls);
        const source = taskSource(saved?.name, saved?.result);
        if (source) { sources.push(source); answer = null; }
      }
      entries.push({ role: "TOOL HISTORY", text: content });
    }
  }
  finishExchange();
  return entries;
}

const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const parsed = (text) => { try { const value = JSON.parse(text); return value && typeof value === "object" ? value : null; } catch { return null; } };

// A saved result as { name, result }, or null: a native tool message (named
// by its call) or a bridge host result (which names its operation).
function savedResult(message, callNames) {
  if (message.role === "tool") return { name: callNames.get(message.tool_call_id), result: parsed(message.content) };
  if (!isHostResultMessage(message)) return null;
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

// An ordinary resume is silent. Keep warnings about interrupted operations
// and changes that could affect the next request.
// interrupted: interruptedOperations of the conversation.
export function resumeSummary({ savedModel, currentModel, savedWorkspace, foreignWorkspace, toolMode, previousToolMode, interrupted = [] }) {
  const lines = [];
  if (interrupted.length) {
    const several = interrupted.length > 1;
    lines.push(`Outcome unknown: ${listed(interrupted)} ${several ? "were" : "was"} still running when Gizmo closed. Check before trying again; Gizmo does not repeat ${several ? "them" : "it"}.`);
  }
  if (savedModel && savedModel !== currentModel) lines.push(`Saved with ${savedModel}. You’re still using ${currentModel}.`);
  if (foreignWorkspace) lines.push(`It was saved in ${savedWorkspace || "an unknown folder"}, so its file paths and results may not apply here.`);
  if (toolMode !== previousToolMode) lines.push(`Tool mode for this conversation: ${toolMode}.`);
  return lines.join("\n");
}

// A read-only preview shows the same conversation and interrupted operations.
// Diagnostics and settings changes belong to the actual resume.
export function showHistory(ui, conversation, { bridge, replies, preview = false, ...settings }) {
  const history = historyEntries(conversation, { bridge, replies });
  const entries = preview ? history.filter(entry => entry.role !== "TOOL HISTORY") : history;
  if (ui.restoreMessages) ui.restoreMessages(entries);
  else for (const entry of entries) {
    const { role, text, ...options } = entry;
    ui.message(role, text, entry.sources || entry.receipt || entry.artifactId || entry.attachmentNames ? options : undefined);
  }
  const notice = resumeSummary({ ...settings, interrupted: interruptedOperations(conversation) });
  if (notice) ui.message("SESSION", notice);
  return entries.length;
}
