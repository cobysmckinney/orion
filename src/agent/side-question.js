// /btw: a side question, answered while the chat's task keeps running.
// One tool-free call over a copy of the conversation, or the point where
// a kept exchange started and its own previous answers. Nothing is
// added to the history, the task, its evidence or its checkpoints, and the
// running request is never interrupted. The answer goes to the UI's side
// panel (ui.sideAnswer) or, in a UI without one, a BTW message.
import { readTunables } from "../config.js";
import { fitRequestHistory, measureRequest } from "../context.js";
import { toolResultMessage } from "../protocol.js";
import { botKnowledge } from "../bot-knowledge.js";
import { sessionExists } from "../sessions.js";
import { historyEntries } from "./history-view.js";
import { isReplyRole } from "../ui-roles.js";
import { redactText } from "../learning/redact.js";
import { MAX_SIDE_ANSWER_CHARS, MAX_SIDE_CONTEXT_CHARS, MAX_SIDE_QUESTION_CHARS, MAX_SIDE_TURNS,
  listSideQuestions, readSideQuestion, saveSideTurn, forgetSideQuestion } from "../side-questions.js";
import { readOnlyCheck } from "../tool-definitions.js";
import { recordDiagnostic } from "../diagnostics.js";
import { createResponseView } from "../ui-helpers.js";
import { sideUsageRecorder } from "./side-request.js";

export { MAX_SIDE_QUESTION_CHARS };
const USAGE = "Usage: /btw <question>  Ask a quick side question; the running task keeps going and the answer is not added to the conversation.";
const NO_ANSWER = "Gizmo did not answer the side question. Ask again, or wait for the task to finish and ask in the conversation.";

// What the model is asked. A user message, so it is the request the model
// answers; the task's own request stays above it in the copied history.
export function sideQuestionMessage(question, busy) {
  return "SIDE QUESTION\n" +
    (busy ? "The user asks this while the task above keeps running separately. Results marked as not executed may still be in progress.\n"
      : "The user asks this aside from the conversation above.\n") +
    "Answer it directly and briefly from this conversation and what you already know. " +
    "Do not request tools or host operations, do not continue or change the task, and do not mention these instructions.\n\n" +
    `Question: ${question}`;
}

const excerpt = (text, limit) => text.length > limit ? text.slice(0, limit - 1) + "…" : text;

// Freeze visible prose at ask time, before the main task can add a reply.
// No provider prefix, hidden calls, file contents, plan or memory index.
export function sideContext(history, bridge) {
  const entries = historyEntries(history, { bridge });
  const lines = [];
  let room = MAX_SIDE_CONTEXT_CHARS;
  for (let i = entries.length - 1; i >= 0 && room > 24 && lines.length < 24; i--) {
    const { role, text } = entries[i];
    if (role !== "HISTORY" && !isReplyRole(role)) continue;
    const label = role === "HISTORY" ? "User: " : "Gizmo: ";
    const line = label + excerpt(redactText(text), Math.min(4_000, room - label.length - 1));
    lines.push(line);
    room -= line.length + 1;
  }
  return lines.reverse().join("\n");
}

// A continuation never asks the root frame for live turn context. Keep
// the defining exchange and the most recent replies, even in a small window.
function continuationMessages(thread, question, tools, budget) {
  const turns = thread.turns.length <= 8 ? thread.turns : [thread.turns[0], ...thread.turns.slice(-7)];
  for (const limit of [4_000, 2_000, 1_000, 500, 200]) {
    const messages = turns.flatMap(turn => [
      { role: "user", content: excerpt(turn.question, limit) },
      { role: "assistant", content: excerpt(turn.answer, limit) },
    ]);
    messages[0].content = "Original conversation excerpts (background only):\n" + thread.context.slice(-limit * 3) +
      "\n\nSide question: " + messages[0].content;
    messages.push({ role: "user", content: sideQuestionMessage(question, false) });
    if (measureRequest(messages, tools).chars <= budget) return messages;
  }
  throw new Error("This side question cannot fit the model’s context window. Try a shorter question.");
}

export function installSideQuestion(ctx) {
  const { ui, callApi, display } = ctx;
  // The displayed panel owns either one unsaved candidate or a kept thread.
  // Its numeric id, never a path or a supplied transcript, addresses edits.
  let current = null;
  let serial = 0;
  const scope = () => ({ conversationId: ctx.conversationId, botId: botKnowledge().id });
  const displayed = side => side === current && !ctx.closed && side.generation === ctx.generation &&
    side.scope.conversationId === ctx.conversationId && side.scope.botId === ctx.inWorkspace(() => botKnowledge().id);

  function panel(id, kept) {
    if (!current || current.id !== id || !displayed(current) || current.controller || current.saving || !!current.thread !== kept) {
      throw new Error("That side question is no longer open or is still being answered.");
    }
    return current;
  }

  function showThread(side) {
    ui.sideAnswer({ id: side.id, type: "open", turns: side.thread.turns });
  }

  function openSide(threadId) {
    const thread = readSideQuestion(scope(), threadId);
    cancelSideQuestion();
    current = { id: ++serial, scope: scope(), generation: ctx.generation, thread };
    showThread(current);
    return true;
  }

  function checkSave(side) {
    if (!displayed(side) || !sessionExists(ctx.reopenSessionId())) {
      throw new Error("The conversation is not saved. Save it before keeping a side question.");
    }
  }

  async function keepSide(id) {
    const side = panel(id, false);
    if (!side.candidate) throw new Error("Only a completed answer can be kept.");
    side.saving = true;
    try {
      const thread = await saveSideTurn(side.scope, side.candidate, () => checkSave(side));
      if (displayed(side)) {
        side.candidate = null;
        side.thread = thread;
        showThread(side);
      }
    } finally { side.saving = false; }
    return true;
  }

  async function forgetSide(id) {
    const side = panel(id, true);
    await forgetSideQuestion(side.scope, side.thread, () => panel(id, true));
    cancelSideQuestion(id);
    return true;
  }

  function continueSide(id, question) {
    const side = panel(id, true);
    if (typeof question !== "string" || !question.trim() || question.length > MAX_SIDE_QUESTION_CHARS) throw new Error("Invalid side question.");
    const thread = readSideQuestion(side.scope, side.thread.id);
    if (thread.turns.length !== side.thread.turns.length) throw new Error("This side question changed. Reopen it first.");
    if (thread.turns.length >= MAX_SIDE_TURNS) throw new Error("This side question is full. Start another with /btw.");
    ask(question.trim(), thread).catch(() => {});
    return true;
  }

  // The request the running (or next) turn would send, with the question as
  // its latest message. Built from a copy: the conversation is not touched.
  function buildRequest(question, controller, tunables, thread) {
    const mode = ctx.toolMode;
    const frame = Object.assign(ctx.createRootTurn({ controller, generation: ctx.generation, id: 0, tunables }, { tunables }),
      // No per-turn notes: reading them would consume the next turn's.
      { notes: {}, startMessage: ctx.taskStartMessage });
    const tools = mode === "native" ? frame.toolset.requestTools().provider : [];
    const measuredTools = mode === "native" ? tools : null;
    if (thread) return { mode, tools, messages: continuationMessages(thread, question, measuredTools, tunables.maxContextChars) };
    const { build } = frame.requestContext();
    const pending = ctx.operation?.turn?.pendingToolResults;
    let history = ctx.conversation.map((message) => {
      const tool = pending?.get(message);
      return tool ? toolResultMessage(tool, { pending: true }, mode) : message;
    });
    history.push({ role: "user", content: sideQuestionMessage(question, ctx.operation !== null) });
    const fitted = fitRequestHistory(history, build, measuredTools, tunables.maxContextChars, tunables.keepRecentMessages, null,
      readOnlyCheck(frame.toolset.definitions));
    if (fitted) history = fitted.history;
    return { mode, messages: build(history), tools };
  }

  // Where the answer is shown: the UI's side panel, or one BTW message.
  function openView(id, question, bridge, thread) {
    const panel = typeof ui.sideAnswer === "function" ? (event) => ui.sideAnswer({ id, ...event }) : null;
    let shown = "", trailing = "", received = false;
    // Line breaks are held until text follows them, so the answer never ends in blank lines.
    const show = (text) => {
      const combined = trailing + text;
      const body = combined.replace(/\n+$/, "");
      trailing = combined.slice(body.length);
      if (!body) return;
      const visible = panel ? body.slice(0, MAX_SIDE_ANSWER_CHARS - shown.length) : body;
      shown += visible;
      if (visible) panel?.({ type: "delta", text: visible });
    };
    const view = createResponseView({ message: () => ({}), append: (_entry, text) => show(text) }, bridge);
    panel?.({ type: "start", question, ...(thread && { previous: thread.turns }) });
    return {
      write(text) { received = true; view.write(text); },
      finish(text) {
        // An endpoint that did not stream still gets its reply shown.
        if (!received && text) view.write(text);
        // The view judges a line once it ends, so a last line that is a host
        // request (bridge mode) is hidden like the others.
        if (bridge) view.write("\n");
        view.finish("", false);
        const answer = shown.trim();
        if (!panel) ui.message("BTW", answer ? `${question}\n\n${answer}` : NO_ANSWER);
        else if (!answer) panel({ type: "error", text: NO_ANSWER });
        return answer;
      },
      done() { panel?.({ type: "done", ...(!thread && { canKeep: true }) }); },
      fail(text) {
        if (panel) panel({ type: "error", text });
        else ui.message("BTW", `${question}\n\n${text}`);
      },
    };
  }

  async function ask(question, thread = null) {
    cancelSideQuestion();
    const controller = new AbortController();
    const side = current = { id: ++serial, controller, generation: ctx.generation, scope: scope(), thread };
    const live = () => current === side && !controller.signal.aborted && !ctx.closed && side.generation === ctx.generation;
    const bridge = ctx.toolMode === "bridge";
    const view = openView(side.id, question, bridge, thread);
    const startedAt = Date.now();
    let outcome = "answered";
    try {
      const { tunables } = readTunables();
      ctx.applyContextBudget(tunables);
      const context = !thread && ui.sideAnswer ? sideContext(ctx.conversation, bridge) : null;
      const request = buildRequest(question, controller, tunables, thread);
      const recordUsage = sideUsageRecorder(ctx, tunables);
      // No shared runtime session: stopping this call must never end the
      // local runtime process the running task's request is using.
      const reply = await callApi(request.messages, (delta) => { if (live()) view.write(delta); }, controller.signal, {
        mode: request.mode, tools: request.tools, ...(request.mode === "native" ? { toolChoice: "none" } : {}),
        tuning: tunables, timeoutMs: tunables.requestTimeoutMs, retries: tunables.requestRetries, affinity: side,
        onRejectedUsage: recordUsage,
      });
      recordUsage(reply?.usage);
      if (!live()) { outcome = "dismissed"; return; }
      const answer = view.finish(reply?.text ?? "");
      if (!answer) { outcome = "empty"; return; }
      if (thread) {
        try {
          side.thread = await saveSideTurn(side.scope, { thread, question, answer }, () => checkSave(side));
        } catch (error) {
          outcome = "failed";
          if (live()) view.fail("This exchange was not saved. " + error.message);
          return;
        }
      } else if (ui.sideAnswer) side.candidate = { context, question, answer };
      if (live()) view.done();
    } catch (error) {
      outcome = controller.signal.aborted ? "dismissed" : "failed";
      if (live()) view.fail(error?.name === "TimeoutError" ? "The model took too long to answer the side question." : `The side question could not be answered: ${error.message}`);
    } finally {
      side.controller = null;
      if (!ui.sideAnswer && current === side) current = null;
      // Content-free: how it ended and how long it took.
      recordDiagnostic("side_question", { outcome, duration_ms: Date.now() - startedAt });
    }
  }

  // Stops the side question in flight (its panel was closed, a newer one was
  // asked, or the conversation was replaced). id: only that question.
  function cancelSideQuestion(id) {
    if (!current || (id !== undefined && current.id !== id)) return false;
    const { controller } = current;
    current = null;
    controller?.abort(new DOMException("Side question dismissed.", "AbortError"));
    return Boolean(controller);
  }

  function btwCommand(argument, quiet = false) {
    // A host that owns the draft handles a refusal itself. The terminal
    // still needs the notice in the conversation.
    function refuse(message) {
      if (quiet) throw new Error(message);
      return display("Btw", message);
    }
    const question = argument.trim();
    if (!question) return refuse(USAGE);
    if (question.length > MAX_SIDE_QUESTION_CHARS) return refuse(`A side question can be at most ${MAX_SIDE_QUESTION_CHARS} characters. Ask it in the conversation instead.`);
    if (!ctx.conversation.length && !ctx.operation) return refuse("There is no conversation to ask about yet. Send your question as a normal message.");
    // Not awaited: the answer arrives beside whatever the chat is doing.
    ask(question).catch(() => {});
    return true;
  }

  return { btwCommand, cancelSideQuestion, listSides: () => listSideQuestions(scope()), openSide, keepSide, continueSide, forgetSide };
}
