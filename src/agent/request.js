// The lifecycle of one request (a user turn, /continue, /author-skill,
// /models or /tools test): the operation record, its whole-request
// deadline, telemetry and usage, error reporting, and the final checkpoint.
import { randomUUID } from "node:crypto";
import { readTunables } from "../config.js";
import { finishReplyRecord } from "./reply-record.js";
import { taskOutcome } from "../task-evidence.js";
import { checkWrittenFiles } from "./written-files.js";
import { reportIncident } from "../incidents.js";
import { recordDiagnostic } from "../diagnostics.js";
import { partialOutcome, isSuccess } from "../outcomes.js";

export class TaskPaused extends Error {
  constructor() {
    super("Task paused. Actions already started may have taken effect. Resume when you’re ready.");
  }
}

// How long a step may still run once the deadline has passed before the
// request is aborted (a tool or model call that never returns).
export const DEADLINE_GRACE_MS = 5 * 60_000;

// A request's time budget (REQUEST_DEADLINE_MS), counted only while Gizmo
// works. work() marks a unit of work in flight (a frame's model round, a
// tool call; src/agent/turn-loop.js, src/agent/tool-dispatch.js) and hold()
// a prompt waiting on the user (an approval, a plan, ask_user); each returns
// its release. The clock stops only while every unit in flight is waiting on
// a prompt: a subagent still working beside an open prompt keeps it running
// (#392). When the budget is used up, `expired` turns true, new tool calls
// stop and the engine wraps up at its next round boundary.
// Only if the request is still running graceMs of working time later is it
// aborted.
export function createRequestDeadline(controller, deadlineMs, { graceMs = Math.min(DEADLINE_GRACE_MS, deadlineMs), now = () => performance.now() } = {}) {
  const minutes = Math.max(1, Math.round(deadlineMs / 60_000));
  let remaining = deadlineMs, since = 0, holds = 0, working = 0, paused = false, timer = null, expired = false, done = false;
  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (done || paused) return;
    since = now();
    timer = setTimeout(fire, Math.max(0, Math.ceil(remaining)));
    timer.unref?.();
  }
  function fire() {
    if (!expired) {
      // A late timer (for example after sleep) must still give the engine
      // the full grace period from when it first knows to wrap up.
      expired = true;
      remaining = graceMs;
      schedule();
      return;
    }
    done = true;
    controller.abort(new DOMException(`The request passed its ${minutes}-minute deadline (REQUEST_DEADLINE_MS) and a step ` +
      "still had not finished; inspect any in-flight action before retrying.", "TimeoutError"));
  }
  // Stops or restarts the clock after a count changed.
  function update() {
    const waiting = holds > 0 && holds >= working;
    if (waiting === paused) return;
    if (waiting) remaining -= now() - since;
    paused = waiting;
    schedule();
  }
  // Counts one more of a kind until its release (called at most once).
  function track(change) {
    if (done) return () => {};
    change(1);
    update();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      change(-1);
      if (!done) update();
    };
  }
  schedule();
  return {
    minutes,
    get expired() {
      // Synchronous work can run past the budget before the timer gets a
      // turn. Start the same grace period here if we notice that first.
      if (!done && !expired && (paused ? 0 : now() - since) >= remaining) fire();
      return expired;
    },
    hold: () => track((step) => { holds += step; }),
    work: () => track((step) => { working += step; }),
    clear() { done = true; clearTimeout(timer); timer = null; },
  };
}

// Whether the deadline, not a person, aborted the request (fire, above): a
// step never returned. Nobody stopped that run, so it does not end "Stopped".
const endedByDeadline = (signal) => signal.reason?.name === "TimeoutError";

// How a task turn ended, from its evidence. A subagent that did not report
// complete leaves part of the task undone (src/agent/root-frame.js). This is
// the one outcome the terminal, the desktop chat and a scheduled run's
// report all show. A request the round limit or the time budget wrapped up
// (cutShort) stopped because a limit was reached, not because the work was
// done: it is Partial at best, unless the wrap-up reply itself marked the
// request finished (mark_done, #911).
function taskTurnOutcome(current, evidence) {
  // A reviewed step ends without a final reply of the model's own.
  if (evidence && !current.needsVerification) checkWrittenFiles(evidence);
  // A reply about something else is finished, whatever an earlier one left
  // open (root-frame.js). The task itself stays open (noteTaskOutcome).
  const outcome = current.leftOpen ? "Finished" : current.needsVerification ? current.evidenceOutcome : taskOutcome(evidence);
  if ((current.skillSaveBlocked || current.unexecutedRequest) && outcome !== "Unknown") return "Blocked";
  // Internal knowledge maintenance need not create a task effect. An
  // explicitly declined save still needs continuity and cannot be marked
  // done or release dependent work as if the user had approved it.
  if (current.knowledgeDeclined && isSuccess(outcome)) return outcome === "Verified" ? "Partial" : "Blocked";
  const cutShort = Boolean(current.cutShort) && current.doneSignal !== true;
  return current.helpersPartial || current.incompleteGuests?.size || cutShort ? partialOutcome(outcome) : outcome;
}

export function installRequests(ctx) {
  const { ui, telemetry, usage, display, isCurrent } = ctx;

  // Only one request runs at a time. Returns true when this one was refused;
  // refused plain text goes back to the input so it is not lost.
  function refuseWhenBusy(raw, isCommand) {
    if (!ctx.operation) return false;
    display("Busy", "A request is active. Use /stop to cancel it and keep earlier messages. Use /new to clear the active message history.");
    if (!isCommand) ui.restoreInput(raw);
    return true;
  }

  function beginOperation() {
    const controller = new AbortController();
    const current = {
      controller,
      generation: ctx.generation,
      id: ++ctx.requestNumber,
      cancelSource: null,
      startedAt: Date.now(),
    };
    ctx.operation = current;
    return current;
  }

  function failureDetail(current, err, cancelled) {
    if (cancelled) return `Request cancelled via ${current.cancelSource}.`;
    // The deadline and the model's idle timeout each say what ran out.
    if (err.name === "TimeoutError") return err.message || "The request exceeded its timeout.";
    if (err.name === "AbortError") return "The connection was interrupted.";
    if (err.failureKind === "tool_call_rejected" && current.turn && !ctx.isHeadless()) {
      const hint = current.turn.mode === "native"
        ? "Send /tools bridge by itself, then send /continue."
        : "The text bridge is already on. Try a smaller step or choose another model.";
      return `${err.message} ${hint}`;
    }
    return err.message;
  }

  // Whether the failed turn had run a tool, or continues a task that did:
  // only then can there be earlier completed edits to speak of.
  function somethingRan(current) {
    const turn = current.turn;
    if (!turn) return false;
    if (turn.ranTools) return true;
    try { return (turn.taskEvidence?.records?.() ?? []).some((record) => record.snapshot().actions.length > 0); } catch { return true; }
  }

  // pausedUntil: the task will continue by itself then (quota-pause.js).
  async function reportFailure(current, err, request, pausedUntil = null) {
    const cancelled = current.controller.signal.aborted && current.cancelSource !== null;
    if (!cancelled && !pausedUntil) reportIncident("request_failed", { error: err, phase: request.kind });
    const detail = failureDetail(current, err, cancelled);
    if (ui.viewMode === "splash") {
      await ui.notice(cancelled ? "Cancelled" : "Request error", detail);
    } else {
      // A chat turn that failed (not one that was stopped, or that pauses
      // until its quota resets) can be tried again: /continue picks the task
      // up through the ordinary request path, with its own retries.
      const retry = !cancelled && !pausedUntil && request.kind === "turn";
      ui.message(cancelled ? "CANCELLED" : "ERROR", detail + (request.userMessage && somethingRan(current) ? "\nIncomplete replies are not saved or executed. Earlier completed edits are not undone." : ""),
        ...(retry ? [{ retry: true }] : []));
    }
    if (pausedUntil) ui.message("SYSTEM", ctx.pauseNotice(pausedUntil));
    ui.activity(`Request ${current.id}: ${detail}`, cancelled || pausedUntil ? "info" : "error");
  }

  // A checkpoint failure must never prevent the operation from ending.
  async function checkpointAfter(current) {
    current.finishing = true;
    const start = Date.now();
    try { await ctx.checkpointAsync(ctx.conversation, { complete: true }); }
    catch (err) { ui.activity(`Request ${current.id}: recovery checkpoint not saved: ${err.message}`, "warning"); }
    // Keep the common fast save free of additional logging.
    const duration = Date.now() - start;
    if (duration >= 16) recordDiagnostic("checkpoint_wait", { request: current.id, duration_ms: duration });
  }

  // request: { kind, state, run(current), taskTurn, checkpointAfter, userMessage, linkedTaskId }
  //   kind: telemetry/incident label ("turn", "models", "tool_test", "author_skill", "learn").
  //   taskTurn: the outcome comes from the task's evidence.
  //   checkpointAfter: save recovery when the request ends.
  //   userMessage: a plain user message (adds the incomplete-reply note).
  async function startRequest(request) {
    // This request has passed input checks and takes over the chat. An
    // automatic continuation already consumed its own timer.
    ctx.cancelPendingResume({ announce: true });
    // Only a continuation will read the paused task's follow-up. A new
    // task or a maintenance request also ends with a desktop "finished"
    // event, which would otherwise return that text after unrelated work.
    const returned = !request.linkedTaskId && ctx.openTask?.outcome === "Paused" &&
      typeof ui.followUp === "function" && ctx.cancelUnreadFollowUp();
    const current = beginOperation();
    const { controller } = current;
    // A continuation reuses the task id, but only this run may accept a
    // pause from the window. Reviews and maintenance commands cannot pause.
    // Nor can a saved comparison: an ordinary reply couldn't pick it up.
    if (request.taskTurn && !["review", "comparison"].includes(request.kind) && !ctx.isHeadless()) current.pauseId = randomUUID();
    ui.beginRun?.({ pauseId: current.pauseId });
    let outcome = "Finished";
    let receipt;
    let failure;
    let quotaPause;
    telemetry.requestStarted(current.id, ctx.toolMode, request.kind);
    usage.startTurn();
    ui.activity(`Request ${current.id} started · ${ctx.currentModel()} (${ctx.toolMode} tools)`);
    ui.setState(request.state, true);

    try {
      // Inside the try: a config that cannot be read fails this request and
      // the finally still ends the operation, so the chat does not stay busy.
      current.deadline = createRequestDeadline(controller, readTunables().tunables.requestDeadlineMs);
      await request.run(current);
      if (isCurrent(current)) {
        if (request.taskTurn) outcome = taskTurnOutcome(current, ctx.activeTaskEvidence);
        ui.activity(`Request ${current.id} finished in ${((Date.now() - current.startedAt) / 1000).toFixed(1)}s`);
      }
    } catch (err) {
      if (err instanceof TaskPaused && current.pauseRequested && !controller.signal.aborted && isCurrent(current)) {
        // A deliberate pause releases the live request. Only a user can
        // start the next turn. Recovery keeps the same task and evidence.
        outcome = "Paused";
        ui.message("SYSTEM", err.message);
        return;
      }
      // Only a quota pause with a known reset may continue by itself.
      if (!current.pauseRequested && !controller.signal.aborted && isCurrent(current)) quotaPause = ctx.pauseForQuota(err, request);
      outcome = controller.signal.aborted && !endedByDeadline(controller.signal) ? "Stopped" : quotaPause ? "Paused" : "Needs attention";
      failure = err;
      if (isCurrent(current)) await reportFailure(current, err, request, quotaPause?.at);
    } finally {
      current.deadline?.clear();
      telemetry.requestFinished(outcome, failure);
      if (isCurrent(current)) {
        // Whether the chat's next plain message continues this task.
        if (request.taskTurn || current.turn) ctx.noteTaskOutcome(current.leftOpen && isSuccess(outcome) ? current.leftOpen : outcome);
        // A host with a follow-up composer hands unread text back when the
        // run ends. Other hosts keep it for /continue, as after a crash.
        if (outcome !== "Paused" && typeof ui.followUp === "function") ctx.cancelUnreadFollowUp(request.linkedTaskId);
        try {
          if (current.turn?.disputedGroupWork) await current.turn.disputedGroupWork;
          receipt = finishReplyRecord(ctx, current, outcome);
          const failed = Boolean(failure) && outcome === "Needs attention";
          if (receipt && current.turn.finishBoard && (isSuccess(outcome) || outcome === "Partial" || failed)) {
            ctx.botHandoff = current.turn.finishBoard(ctx.replyRecords.at(-1), failed);
          }
        } catch { ui.activity("Some reply details could not be saved.", "warning"); }
        if (request.checkpointAfter || returned) await checkpointAfter(current);
      }
      // A quit or /new during the final save owns the new UI state.
      if (isCurrent(current)) {
        ctx.operation = null;
        ui.setState("Ready");
        // done: the model marked the work finished and the request ended as a
        // success (src/agent/mark-done.js); the desktop decides the rest.
        const evidence = (request.taskTurn || current.turn) && ctx.activeTaskEvidence;
        const hasActions = evidence && evidence.records().some(record => record.actions.length || record.archived.length);
        ui.endRun?.(outcome, {
          ...(current.doneSignal === true && isSuccess(outcome) && !current.leftOpen && { done: true }),
          ...(hasActions && { hasActions: true }),
          ...(receipt && typeof ui.replyChanged === "function" && { receipt }),
        });
        for (const notice of current.turn?.afterReplyNotices ?? []) ui.message("SYSTEM", notice);
        ui.focusInput();
        quotaPause?.schedule(controller.signal);
      }
      // Background work after the request (the learning loop); never awaited.
      if (!ctx.closed && current.generation === ctx.generation) {
        try { ctx.requestFinished(request, current, outcome); } catch { /* best effort */ }
      }
    }
  }

  return { refuseWhenBusy, startRequest };
}
