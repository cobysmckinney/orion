// Connects the agent to feature modules that act after a request ends (the
// learning loop in src/learning/): what the task did, a side model call on
// the same provider and model, and the notice path back to the chat.
import { changeReply } from "./reply-record.js";
import { readTunables } from "../config.js";
import { notifyRequestFinished } from "../features/index.js";
import { isRoutineReply, looksLikeCorrection } from "../learning/digest.js";
import { cappedTuning } from "./output-cap.js";

const MAX_TOOL_LOG = 200;

export function installLearningHook(ctx) {
  const { ui } = ctx;

  // One side request: no tools, nothing shown, output bounded where the
  // endpoint accepts a bound (src/agent/output-cap.js). Uses the agent's own
  // model client and runtime session (no second HTTP client).
  async function callModel(prompt, signal, { maxTokens = 2_000 } = {}) {
    const { tunables } = readTunables();
    const recordUsage = ctx.usage.forRequest({ prices: tunables.prices, model: ctx.currentModel() });
    const reply = await ctx.callApi([{ role: "user", content: prompt }], () => {}, signal, {
      mode: "bridge", tools: [],
      tuning: cappedTuning(tunables, maxTokens, ctx.selection),
      timeoutMs: tunables.requestTimeoutMs, retries: tunables.requestRetries, runtimeSession: ctx.runtimeSessions,
    });
    if (recordUsage(reply?.usage)) ctx.publishUsage();
    return reply;
  }

  function notify(notice) {
    if (ctx.closed || ui.closed) return;
    if (typeof ui.learned === "function") ui.learned(notice);
    else ui.message("SYSTEM", notice.text);
  }

  // Records one tool call of the running turn (names and arguments stay in
  // memory only; the learning digest redacts them before any model call).
  function recordToolCall(turn, tool, result, failed, summary) {
    if (!turn || turn.toolLog.length >= MAX_TOOL_LOG) return;
    turn.toolLog.push({ name: tool.name, args: tool.args, failed, error: failed ? String(summary ?? "").slice(0, 400) : "" });
  }

  function finalReply(history, start) {
    for (let index = history.length - 1; index >= start; index--) {
      const message = history[index];
      if (message?.role === "assistant" && typeof message.content === "string" && message.content.trim()) return message.content;
    }
    return "";
  }

  function turnInfo(current) {
    const turn = current.turn;
    if (!turn) return null;
    const corrections = [];
    if (current.lastUpdate?.text && !isRoutineReply(current.lastUpdate.text)) corrections.push(current.lastUpdate.text);
    if (looksLikeCorrection(turn.userText)) corrections.push(turn.userText);
    // Skills loaded with use_skill, plus personal skills the request sent in
    // full because the task named or triggered them (src/protocol.js).
    const find = (name) => ctx.userSkills.find((skill) => skill.name.toLowerCase() === String(name).toLowerCase());
    const selected = [...(turn.selectedSkills ?? [])].filter((name) => find(name) && !find(name).builtIn);
    const usedSkills = [...new Set([...ctx.activeSkills, ...selected,
      ...turn.toolLog.filter((call) => call.name === "use_skill" && !call.failed).map((call) => String(call.args?.name ?? ""))]
      .map((name) => find(name)?.name).filter(Boolean))];
    // Found by identity: a compaction during the turn moves every index.
    const start = turn.history.indexOf(turn.userMessage);
    return { userText: turn.userText, toolLog: turn.toolLog, corrections, usedSkills,
      replyId: turn.replyRecord?.id, feedback: turn.feedback,
      reviewCorrection: !!turn.reviewedDirection || !!current.knowledgeDeclined || ctx.knowledgeHolds.length > 0,
      finalText: finalReply(turn.history, Math.max(0, start)) };
  }

  function baseEvent() {
    return { conversationId: ctx.conversationId, skills: ctx.userSkills, headless: ctx.isHeadless(),
      callModel, notify, activity: (text, level) => { if (!ctx.closed) ui.activity(text, level); } };
  }

  function requestFinished(request, current, outcome) {
    // Scheduled reflection can update memories and skills. A read-only
    // task saves only its run records, independently of this hook.
    if (ctx.dependencies.readOnly) return;
    // A /learn task writes its skills itself; a continuation of it (/continue
    // is an ordinary turn) is not reviewed for more.
    const info = request.kind === "turn" && !ctx.learningSource() ? turnInfo(current) : null;
    if (!info) return;
    const event = baseEvent();
    const recordNotice = notice => {
      if (event.conversationId !== ctx.conversationId || ctx.closed) return;
      if (notice.status === "applied") changeReply(ctx, info.replyId, { learned: notice });
      notify(notice);
    };
    // A new privacy decision replaces the hold list. Even a later undo
    // or approval cannot give an older background review permission.
    const holds = ctx.knowledgeHolds;
    const canLearn = () => !ctx.closed && ctx.conversationId === event.conversationId &&
      ctx.knowledgeHolds === holds && !ctx.operation?.turn?.reviewedDirection &&
      !ctx.replyRecords.some(reply => reply.id === info.replyId && reply.feedback);
    notifyRequestFinished(ctx.featureStates, ctx.agentId, { ...event, canLearn, notify: recordNotice, kind: request.kind, outcome, info });
  }

  return { requestFinished, recordToolCall, learningEvent: baseEvent };
}
