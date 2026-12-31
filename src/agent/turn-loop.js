// The engine's model-round loop.
//
// runRounds(frame) drives one run of the model: build the request (compact
// when needed), stream the reply, parse its tool calls, recover from protocol
// errors, and hand the calls to tool-dispatch.js. It knows nothing about
// whose run it is. A frame (the `turn` object) brings:
//   history, mode, signal, tunables     the run's own conversation and limits
//   toolset                             definitions, registry, loaded groups
//   sink                                where its steps and status are shown
//   views                               how streamed text and reasoning show
//   requestContext() / compact()        how its requests are built and fit
//   storage                             the limits of a saved history (root only)
//   policy                              what happens at the run's decision points
//   checkpointTools(), taskEvidence     recovery and effects (a subagent's own record, kept with the root's);
//                                       checkpointTools resolves whether the save worked
//   pace                                its turn at the provider, for guests that work side by side (guest-pace.js)
// The user's turn is the root frame (src/agent/root-frame.js). A subagent is
// a child frame running this same loop inside a delegate_task call
// (src/agent/subagents.js), so every rule here applies to both. Requests are
// built by src/agent/request-builder.js, their budget by
// src/agent/context-budget.js.
import { CONFIG_PATH } from "../constants.js";
import { PROTOCOL_ERROR_PREFIX } from "../context.js";
import { awaitWithSignal } from "../tool-results.js";
import { prepareToolCalls, BridgeProtocolError, toolResultMessage, storableAssistantMessage } from "../protocol.js";
import { yieldToEventLoop } from "./tool-dispatch.js";
import { adoptStatedLimit } from "./context-budget.js";

const MAX_PROTOCOL_RETRIES = 3;

// A revised task starts fresh for both consecutive calls and longer cycles.
export function repetitionState() {
  return { repeat: null, recentCalls: [], failureStop: "" };
}

// Per-run state every frame starts with.
export function frameState() {
  return {
    ...repetitionState(),
    pendingImages: [],
    protocolRetries: 0,
    ranTools: false,
    clarifiedAccess: false,
    verificationFollowUp: false,
  };
}

export function installTurnLoop(ctx) {
  const { ui, callApi, runtimeSessions, telemetry, usage, publishUsage, isCurrent } = ctx;
  const checkTurn = (turn) => ctx.checkTurn(turn);

  // sink: where retry and routing notes go (a subagent's own sink, or the UI).
  function apiOptions(current, tunables, sink = ui, signal = current.controller.signal) {
    const active = () => isCurrent(current) && !signal.aborted;
    return {
      mode: ctx.toolMode,
      tuning: tunables,
      timeoutMs: tunables.requestTimeoutMs,
      retries: tunables.requestRetries,
      runtimeSession: runtimeSessions,
      // A balanced request keeps its model rounds on one provider.
      affinity: current,
      onUsage: (usage) => { if (active()) sink.activity(`Usage: ${JSON.stringify(usage)}`, "detail"); },
      onRetry: ({ attempt, maxRetries, delay, reason }) => {
        if (active()) sink.activity(attempt ? `Retry ${attempt}/${maxRetries} in ${delay}ms: ${reason}` : `Waiting ${Math.ceil(delay / 1000)}s: ${reason}`, "warning");
      },
      // Routing notes from the balancer (a slow provider, a second one asked).
      onNotice: (text) => { if (active()) sink.activity(text); },
    };
  }

  // ---------------------------------------------------------- the loop --

  // The frame's own work (building requests, model replies) counts against
  // the request's deadline (src/agent/request.js); while its tool calls run,
  // they count instead (src/agent/tool-dispatch.js).
  async function runRounds(turn) {
    const deadline = turn.current.deadline;
    let release = deadline?.work();
    const work = {
      pause() { release?.(); release = null; },
      resume() { release ??= deadline?.work(); },
    };
    try { return await runFrameRounds(turn, work); } finally { work.pause(); }
  }

  async function runFrameRounds(turn, work) {
    const { current, policy, sink } = turn;
    for (let round = 0; round <= turn.maxRounds(); round++) {
      checkTurn(turn);
      const view = turn.views.response();
      const thinking = turn.views.thinking();
      let committed = false;
      let reply;

      try {
        sink.setState("Waiting for response", true);
        // Every frame shares the request's deadline. Even the lead's first
        // reply can already be the wrap-up after the invited bots have run.
        const atLimit = (round > 0 || turn.depth > 0) && round === turn.maxRounds();
        if (!turn.lastRoundOptions && (atLimit || current.deadline?.expired)) {
          turn.finalRound = atLimit ? "rounds" : "deadline";
          if (turn.finalRound === "deadline") sink.activity(`The request used its ${current.deadline.minutes}-minute time budget (REQUEST_DEADLINE_MS); asking for a wrap-up.`, "warning");
          turn.lastRoundOptions = policy.onLastRound?.(turn, turn.finalRound) ?? {};
        }
        const buildingAt = Date.now();
        let request = await ctx.buildTurnRequest(turn);
        const recordUsage = usage.forRequest({ prices: turn.tunables.prices, model: turn.modelName ?? ctx.currentModel() });
        const requestedAt = Date.now();
        const timing = { requestedAt, buildMs: requestedAt - buildingAt,
          startToModelMs: turn.depth === 0 && round === 0 ? requestedAt - current.startedAt : undefined };
        // Loading tools and building a request can yield to the window.
        // A pause received there must precede even the first model call.
        const send = () => {
          if (current.pauseRequested) policy.interrupt?.(turn, round);
          return requestReply(turn, request, view, thinking, timing, recordUsage);
        };
        try {
          reply = await send();
        } catch (error) {
          // A provider that refuses Gizmo's system or developer message
          // gets the instructions as user text: built again, sent once more.
          if (!ctx.adoptUserInstructions(turn, error, request.messages, turn.apiOverrides?.selection ?? ctx.selection)) throw error;
          checkTurn(turn);
          const rebuildingAt = Date.now();
          request = await ctx.buildTurnRequest(turn);
          timing.buildMs += Date.now() - rebuildingAt;
          reply = await send();
        }
        // A subagent on another model must not calibrate the chat model's
        // characters-per-token ratio.
        const recorded = recordUsage(reply.usage, turn.modelName ? null : request.textChars);
        if (recorded) {
          ctx.recordPromptTokens(turn, recorded);
          publishUsage();
        }
        turn.onReply?.(reply);

        checkTurn(turn);
        if (policy.interrupt?.(turn, round)) {
          view.discard();
          continue;
        }
        const tools = prepareToolCalls(reply, turn.mode, turn.toolset.definitions, { collectInvalid: turn.mode === "native" });
        // A frame may fix the arguments its calls run with (a subagent's
        // one-off run_shell) before anything judges or records them.
        policy.prepareCalls?.(turn, tools);
        telemetry.replyReceived({ round, durationMs: Date.now() - requestedAt, chars: reply.text.length,
          toolCalls: tools.length, usage: reply.usage, timing });
        if (tools.length && (round === turn.maxRounds() || turn.finalRound) && !policy.acceptsLastCalls?.(tools, turn, reply)) {
          throw turn.finalRound === "deadline" ? budgetError(turn) : policy.roundLimitError(turn);
        }
        if (tools.length) await yieldToEventLoop();
        checkTurn(turn);
        if (policy.interrupt?.(turn, round)) {
          view.discard();
          continue;
        }
        // A short, tool-free reply can be a question for another frame.
        // The policy held its text back. Do not publish or save it as an
        // answer, or count the parent's work while the other frame runs.
        const handoff = !tools.length && policy.takeReply?.(turn, reply, round);
        if (handoff) {
          // The policy owns this complete reply even if the handoff is
          // cancelled. Never replay it as incomplete streamed text.
          committed = true;
          turn.protocolRetries = 0;
          work.pause();
          try { await handoff(); } finally { work.resume(); }
          checkTurn(turn);
          policy.interrupt?.(turn, round);
          continue;
        }
        // A policy can add a note after a final answer. The answer itself, and
        // a completion signal that came with it, stay as the model gave them.
        const noted = policy.noteAnswer?.(turn, reply, tools);
        view.finish(noted ? noted.answer : reply.text, tools.length > 0, Boolean(noted));
        if (noted) {
          const note = "\n\n" + noted.note;
          view.append(note);
          const rest = reply.text.startsWith(noted.answer) ? reply.text.slice(noted.answer.length) : null;
          const content = rest === null ? reply.text + note : noted.answer + note + rest;
          reply = { ...reply, text: content, message: { ...reply.message, content } };
        }
        turn.history.push(storableAssistantMessage(reply.message));
        committed = true;
        if (tools.some((tool) => tool.invalid)) {
          answerInvalidNativeCalls(turn, tools, round);
          continue;
        }
        // Only a committed reply can trigger optional work. A failed
        // preparation must never turn that reply into a failed request.
        try { request.prepare?.(); } catch { /* The hard budget still applies. */ }
        turn.protocolRetries = 0;
        // The images sent with this request have now been answered. A reply
        // that was discarded or sent back for correction above leaves them
        // pending, so the repeated round still carries them.
        turn.pendingImages = [];

        if (!tools.length) {
          const next = await policy.onFinal(turn, reply, round);
          if (next?.continue) continue;
          return next?.value;
        }
        // A frame may take some calls itself (a subagent's submit_report,
        // the root's mark_done with its final reply).
        const handled = policy.onCalls?.(turn, tools, round, reply);
        if (handled?.done) return handled.value;
        if (handled?.continue) continue;
        turn.ranTools = true;
        // The prose that came with these calls: an approval quotes it as the
        // model's own reason, apart from what the call will do (tool-dispatch.js).
        turn.roundText = typeof reply.text === "string" ? reply.text : "";
        if (thinking.started) {
          sink.activity("Reasoning trace received (/thinking shows reasoning)", "detail");
        }
        work.pause();
        try { await ctx.runToolCalls(turn, tools); } finally { work.resume(); }
        policy.afterTools?.(turn, round);
        if (turn.failureStop) throw new Error(turn.failureStop);
        checkTurn(turn);
      } catch (caught) {
        let err = caught;
        if (err instanceof BridgeProtocolError && turn.mode === "bridge" && isCurrent(current) && !committed && reply) {
          if (turn.finalRound === "deadline") err = budgetError(turn);
          else if (round >= turn.maxRounds()) err = policy.roundLimitError(turn);
          else if (retryAfterProtocolError(turn, err, reply)) continue;
          else err = new Error(
            `${err.message}\nStopped after ${MAX_PROTOCOL_RETRIES} consecutive malformed host requests. ` +
            "Send another message to continue.",
          );
        }
        if (!committed && isCurrent(current)) {
          view.discard();
        }
        throw err;
      }
    }
    return undefined;
  }

  // Native calls with malformed JSON or schema violations: the reply is kept
  // and each call is answered with an error result (none run), so the model
  // can correct them within the protocol retry budget.
  function answerInvalidNativeCalls(turn, tools, round) {
    for (const tool of tools) {
      turn.history.push(toolResultMessage(tool, {
        error: tool.invalid ? `${tool.invalid} Resend a corrected call.` : "Not executed: another call in this reply was malformed. Resend it if still needed.",
        not_executed: true,
      }, turn.mode));
    }
    turn.protocolRetries++;
    const problem = tools.find((tool) => tool.invalid).invalid;
    if (turn.finalRound === "deadline") throw budgetError(turn);
    if (round >= turn.maxRounds()) throw turn.policy.roundLimitError(turn);
    if (turn.protocolRetries > MAX_PROTOCOL_RETRIES) {
      throw new Error(`${problem}\nStopped after ${MAX_PROTOCOL_RETRIES} consecutive malformed tool calls. Send another message to continue.`);
    }
    turn.sink.activity(`Malformed tool call, asking for a correction (${turn.protocolRetries}/${MAX_PROTOCOL_RETRIES}): ${problem}`, "warning");
  }

  // The wrap-up after the time budget still asked for tools. A frame may
  // name its own error (policy.deadlineError: a subagent's ends it stopped).
  function budgetError(turn) {
    return turn.policy.deadlineError?.(turn) ?? deadlineError(turn.current);
  }

  function deadlineError(current) {
    return new Error(`Stopped: the request used its ${current.deadline?.minutes ?? ""}-minute time budget (REQUEST_DEADLINE_MS in ${CONFIG_PATH}) ` +
      "and the model still asked for tools instead of wrapping up. Nothing more ran. Send a message to continue this task.");
  }

  // Streams one model reply into the frame's response and reasoning views.
  // Deltas that arrive after the request was replaced or cancelled are ignored.
  function requestReply(turn, { messages, providerTools }, view, thinking, timing, recordUsage) {
    const { current, signal, sink } = turn;
    // What the status line says while the reply is heard from.
    let phase = "Waiting for response";
    let warned = false;
    const accept = (delta, state) => {
      if (!delta || !isCurrent(current) || signal.aborted) return false;
      // Reasoning can precede the first answer chunk. Once the answer
      // starts, later reasoning must not move the status back to Thinking.
      if (phase !== state && phase !== "Streaming") {
        phase = state;
        sink.setState(phase, true);
      }
      return true;
    };
    // A provider that sends nothing: the live status line says so, and says
    // what it said before once the provider is heard from again (#777).
    const silent = (silence) => {
      if (!isCurrent(current) || signal.aborted) return;
      if (!silence) { sink.setState(phase, true); return; }
      const text = `No response from ${silence.provider} for ${silence.seconds} s`;
      sink.setState(text, true);
      if (!warned) sink.activity(text, "warning");
      warned = true;
    };
    checkTurn(turn);
    const request = (onRateLimit) => callApi(messages, (delta) => {
      if (accept(delta, "Streaming")) {
        timing.firstTextMs ??= Date.now() - timing.requestedAt;
        view.write(delta);
      }
    }, signal, {
      ...apiOptions(current, turn.tunables, sink, signal),
      // A subagent keeps its rounds on one provider of its own, and may run
      // on its own model (src/agent/subagents.js).
      ...(turn.affinity ? { affinity: turn.affinity } : {}),
      ...(turn.apiOverrides ?? {}),
      ...(turn.lastRoundOptions ?? {}),
      mode: turn.mode,
      tools: providerTools,
      // Only a completed reply calibrates the context window.
      onRejectedUsage: (reported) => { if (!signal.aborted && isCurrent(current) && recordUsage(reported)) publishUsage(); },
      onProvider: (label) => { if (isCurrent(current) && !signal.aborted) sink.processingProvider?.(label); },
      onSilence: silent,
      onRateLimit,
      onReasoning: (delta) => {
        if (accept(delta, "Thinking")) thinking.write(delta);
      },
    });
    const send = (onRateLimit) => {
      turn.policy.beforeRequest?.(turn);
      return request(onRateLimit);
    };
    // Guests that work side by side may have to wait for each other first.
    const pending = turn.pace ? turn.pace(send, { signal,
      onWait: () => sink.activity("The provider is limiting requests. Waiting for the other bots.", "warning") }) : send();
    // A child may be stopped while the rest of the request continues.
    // Detach a late model reply, never an action being recorded by dispatch.
    return (turn.depth ? awaitWithSignal(pending, signal) : pending).then((reply) => {
      // Balanced requests name the provider that answered.
      if (reply?.provider && isCurrent(current)) sink.activity(`Answered by ${reply.provider}`);
      return reply;
    }, (error) => { throw adoptStatedLimit(error); });
  }

  // Feeds a malformed bridge request back to the model for correction.
  // Called only when another round is allowed.
  function retryAfterProtocolError(turn, err, reply) {
    turn.protocolRetries++;
    if (turn.protocolRetries > MAX_PROTOCOL_RETRIES) return false;
    // Not discarded: the malformed reply and a corrective note are saved to
    // history, so any prose already shown for it is accurate, not incomplete.
    turn.history.push(reply.message);
    turn.history.push({
      role: "user",
      content:
        `${PROTOCOL_ERROR_PREFIX}\n` +
        `${err.message}\n\n` +
        "Nothing executed. Resend corrected host requests: one gizmo: NAME({JSON}) " +
        "line per operation, using only listed operations, with no other text.",
    });
    turn.sink.activity(`Bridge protocol error, retrying (${turn.protocolRetries}/${MAX_PROTOCOL_RETRIES}): ${err.message}`, "warning");
    return true;
  }

  return { apiOptions, runRounds };
}
