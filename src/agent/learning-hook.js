// Connects the agent to feature modules that act after a request ends (the
// learning loop in src/learning/): what the task did, a side model call on
// the same provider and model, and the notice path back to the chat.
import { changeReply, learnedAction } from "./reply-record.js";
import { releasedReplyWriter } from "../sessions.js";
import { notifyRequestFinished, runFeatureAction } from "../features/index.js";
import { isRoutineReply, looksLikeCorrection } from "../learning/digest.js";
import { notebookDirectionsOnly } from "../learning/corrections.js";
import { isCompleted } from "../outcomes.js";
import { readTunables } from "../config.js";
import { isKnowledgeWrite } from "../task-evidence.js";
import { sideRequest } from "./side-request.js";
import { backgroundRoute, withBackgroundModel } from "./background-model.js";

const MAX_TOOL_LOG = 200;

export function installLearningHook(ctx) {
  const { ui } = ctx;

  const callModel = (prompt, signal, options) => sideRequest(prompt, signal, options, ctx);

  function notify(notice) {
    if (ctx.closed || ui.closed) return;
    if (typeof ui.learned === "function") ui.learned(notice);
    else ui.message("SYSTEM", notice.text);
  }

  // Records one tool call of the running turn (names and arguments stay in
  // memory only; the learning digest redacts them before any model call).
  function recordToolCall(turn, tool, result, failed, summary) {
    if (!turn || turn.toolLog.length >= MAX_TOOL_LOG) return;
    // A tool already left this lesson for review. Don't ask a background
    // reviewer to suggest the same change a second time.
    if (!failed && isKnowledgeWrite(tool.name) &&
        ["memory_suggested", "notebook_suggested", "skill_suggested"].includes(result?.action)) turn.suggested = true;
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
    const botChat = runFeatureAction(ctx.featureStates, "currentBotId");
    return { userText: turn.userText, toolLog: turn.toolLog, corrections, usedSkills,
      // The digest's correction cues can include the original request
      // out of order. Preserve the applied sequence for specialist chats.
      ...(botChat && { appliedUpdates: turn.appliedUpdates, notebookDirectionsOnly: notebookDirectionsOnly(ctx, turn) }),
      replyId: turn.replyRecord?.id, feedback: turn.feedback,
      reviewCorrection: !!turn.reviewedDirection || !!turn.suggested || !!current.knowledgeDeclined || ctx.knowledgeHolds.length > 0,
      finalText: finalReply(turn.history, Math.max(0, start)) };
  }

  function baseEvent() {
    return { conversationId: ctx.conversationId, skills: ctx.userSkills, headless: ctx.isHeadless(),
      reviewBudget: () => ctx.applyContextBudget(readTunables().tunables).chars,
      callModel, notify, activity: (text, level) => { if (!ctx.closed) ui.activity(text, level); } };
  }

  // This side request gets its own two short prompts. Do not retain the
  // turn, transcript, task digest or board posts in the idle timer.
  function offerTeamChat(board, replyId, initialMode) {
    const { chatId, conversationId } = ctx;
    const route = backgroundRoute(ctx);
    // A new foreground request preempts the idle exchange. It does not
    // invalidate the previous reply while its counts wait for the lock.
    const canRecord = () => !ctx.closed && ctx.conversationId === conversationId &&
      !ctx.knowledgeHolds.length && ctx.replyRecords.some(reply => reply.id === replyId && !reply.feedback) &&
      backgroundRoute(ctx).identity === route.identity;
    ctx.dependencies.teamChats.offer({
      chatId, board, initialMode, policy: ctx.dependencies.machinePolicy, canRecord,
      current: () => !ctx.operation && canRecord(),
      withModel: (signal, run) => withBackgroundModel(ctx, route, signal, () => run(callModel)),
    });
  }

  function requestFinished(request, current, outcome) {
    // Scheduled reflection can update memories and skills. A read-only
    // task saves only its run records, independently of this hook.
    if (ctx.dependencies.readOnly || ctx.dependencies.disableLearning) return;
    // A /learn task writes its skills itself; a continuation of it (/continue
    // is an ordinary turn) is not reviewed for more.
    const info = request.kind === "turn" && !ctx.learningSource() ? turnInfo(current) : null;
    if (!info) return;
    const event = baseEvent();
    const { recoveryId } = ctx;
    const review = { conversationId: event.conversationId };
    // There is one learner per agent. Register only a review which
    // actually starts. A later refusal in its own conversation cancels
    // it permanently, even if the user switches away and back.
    const watchReview = () => {
      ctx.learningReview = review;
      return () => { if (ctx.learningReview === review) ctx.learningReview = null; };
    };
    const sameChat = () => event.conversationId === ctx.conversationId;
    let recordReleased;
    const canLearn = () => {
      if (ctx.closed || ctx.learningReview !== review || ctx.dependencies.learningEligible?.() === false) return false;
      if (sameChat()) return !ctx.knowledgeHolds.length && !ctx.operation?.turn?.reviewedDirection &&
        !ctx.replyRecords.some(reply => reply.id === info.replyId && reply.feedback);
      // /new released the original chat. Verify it still exists and is
      // eligible before applying a proposal. Deletion must win the race.
      try { recordReleased = releasedReplyWriter(recoveryId, event.conversationId, info.replyId); }
      catch { return false; }
      return !!recordReleased;
    };
    const recordNotice = notice => {
      if (ctx.closed) return;
      const action = learnedAction(notice);
      if (!sameChat()) {
        if (action && recordReleased) {
          try { recordReleased(action); }
          catch { /* The original checkpoint may have been removed. Never write to the new chat. */ }
        }
        return;
      }
      if (action) changeReply(ctx, info.replyId, { action });
      notify(notice);
    };
    // A specialist's idle timer outlives the foreground review. It must
    // not take that review's slot or follow the agent to another chat.
    // A hold that let the user's own directions into the queue does not stop
    // their review. Any hold added since then does.
    const allowed = info.notebookDirectionsOnly ? ctx.knowledgeHolds : [];
    const canReviewChat = () => !ctx.closed && sameChat() && ctx.knowledgeHolds.every(key => allowed.includes(key)) &&
      !ctx.replyRecords.some(reply => reply.id === info.replyId && reply.feedback);
    const initial = current.turn.learning;
    notifyRequestFinished(ctx.featureStates, ctx.agentId, { ...event, watchReview, canLearn, canReviewChat,
      initialMode: initial?.mode, scheduledAtStart: initial?.scheduled, policy: ctx.dependencies.machinePolicy,
      notify: recordNotice, kind: request.kind, outcome, info,
      // A manual curator pass and all foreground requests bypass this slot.
      callModel: (prompt, signal, options) => withBackgroundModel(ctx, backgroundRoute(ctx), signal,
        () => callModel(prompt, signal, options)) });
    const { turn } = current;
    if (ctx.dependencies.teamChats && ctx.chatId && request.userMessage && !event.headless && !turn.independent &&
        !current.lastUpdate && !info.reviewCorrection && !info.feedback && isCompleted(outcome) &&
        (!turn.boardNote || turn.teamTask)) {
      offerTeamChat(turn.teamTask && { ...turn.teamTask, partial: outcome === "Partial" }, info.replyId, initial?.mode);
    }
  }

  return { requestFinished, recordToolCall, learningEvent: baseEvent };
}
