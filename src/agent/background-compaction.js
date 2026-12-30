// A chat's saved messages stay authoritative. Only the request builder sees
// this shorter view, and only at a request boundary. A late reply never edits
// history, the visible transcript or a recovery checkpoint.
import { isDeepStrictEqual } from "node:util";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { charsPerTokenEstimate } from "../context-window.js";
import { MIN_CONTEXT_CHARS } from "../constants.js";
import { isRealUserMessage, measureRequest, modelSummaryMessage, startOfRecentWindow,
  summarizeHistory, summaryPrompt, SUMMARY_MAX_TOKENS } from "../context.js";
import { botKnowledge } from "../bot-knowledge.js";
import { workspaceDirectory } from "../workspace.js";
import { memoryView } from "../memory.js";
import { cappedTuning } from "./output-cap.js";
import { sideUsageRecorder } from "./side-request.js";
import { backgroundRoute, withBackgroundModel } from "./background-model.js";

// The threshold is a preference, separate from the provider window. Its
// resolved character limit already reserves room for output and accounts for
// any smaller endpoint. Do not speculate at the minimum character floor.
export function compactionThresholds(tunables, ratio) {
  const { backgroundCompaction, autoCompactTokens, maxContextChars, contextBudget } = tunables;
  if (!backgroundCompaction || !autoCompactTokens || maxContextChars <= MIN_CONTEXT_CHARS ||
      !contextBudget || contextBudget.source === "unknown") return null;
  const perToken = charsPerTokenEstimate(ratio);
  const usable = Math.floor(maxContextChars / perToken);
  const apply = Math.min(autoCompactTokens, Math.floor(usable * 0.9));
  const prepare = apply - Math.min(25_000, Math.floor(apply * 0.1));
  return { prepare: Math.floor(prepare * perToken), apply: Math.floor(apply * perToken) };
}

// Plan a complete prefix, leaving room for growth between preparation and
// use. Each size check rebuilds a full prompt, so yield between probes.
// The final request is measured again against the current, possibly different,
// layout and window. A poor estimate can only skip this optimization.
export async function planSummary(items, protectedStart, keepRecent, target, measure, signal) {
  const last = Math.min(protectedStart, startOfRecentWindow(items, keepRecent));
  const cuts = [];
  for (let i = 1; i <= last; i++) if (isRealUserMessage(items[i])) cuts.push(i);
  let low = 0, high = cuts.length - 1, best = null;
  while (low <= high) {
    await yieldToHost(undefined, { signal });
    const mid = (low + high) >> 1;
    const cut = cuts[mid];
    const record = { role: "user", content: summarizeHistory(items.slice(0, cut)) };
    if (measure([record, ...items.slice(cut)]) <= target) {
      best = { cut, record };
      high = mid - 1;
    } else low = mid + 1;
  }
  return best;
}

// Only apply to the same model, permissions, bot and working directory.
function route(ctx) {
  const model = backgroundRoute(ctx);
  const identity = JSON.stringify([model.identity, ctx.toolMode, ctx.approvalPolicy(), botKnowledge().id, workspaceDirectory()]);
  return { identity, model };
}

// Most content is immutable text that can be shared. Copy nested state
// (tool calls, attachments) so an in-place edit also invalidates the job.
const snapshot = entry => Object.values(entry).some(value => value && typeof value === "object")
  ? structuredClone(entry) : { ...entry };

function prefixHolds(prefix, history) {
  return prefix.length < history.length && isRealUserMessage(history[prefix.length]) &&
    prefix.every((entry, i) => isDeepStrictEqual(entry, history[i]));
}

export function createBackgroundCompaction(ctx) {
  let applied = null, job = null;

  function cancel() {
    const pending = job;
    job = null;
    pending?.controller.abort();
  }

  function reset() {
    cancel();
    applied = null;
  }

  function valid(entry, turn) {
    return entry.history === turn.history && entry.generation === ctx.generation &&
      entry.memory === turn.memoryGeneration && entry.mode === turn.tunables.compaction &&
      entry.threshold === turn.tunables.autoCompactTokens && prefixHolds(entry.prefix, turn.history) &&
      entry.keepRecent === turn.tunables.keepRecentMessages &&
      entry.prefix.length <= turn.history.indexOf(turn.startMessage) &&
      entry.identity === turn.compactionRoute.identity;
  }

  // An applied prefix stays fixed across rounds and later turns. A new
  // summary can include it plus additional *completed* turns.
  function project(history) {
    return applied && applied.history === history && prefixHolds(applied.prefix, history)
      ? [applied.message, ...history.slice(applied.prefix.length)] : history;
  }

  function open(turn) {
    const { history, tunables } = turn;
    if (turn.depth !== 0 || !turn.userMessage || history !== ctx.conversation) return null;
    const limits = compactionThresholds(tunables, ctx.usage.charsPerToken);
    if (!limits || ctx.isHeadless() || ctx.dependencies.readOnly) { reset(); return null; }
    if (applied || job) turn.compactionRoute = route(ctx);
    if (applied && !valid(applied, turn)) reset();
    if (job && !valid(job, turn)) cancel();
    return { limits, view: project(history) };
  }

  function adopt(turn, limits, chars, measure) {
    if (!job?.message || chars < limits.apply) return null;
    const candidate = job;
    job = null;
    const items = [candidate.message, ...turn.history.slice(candidate.prefix.length)];
    let after = measure(items);
    if (after > limits.apply * 0.8 && candidate.kind === "model") {
      items[0] = candidate.message = candidate.record;
      candidate.kind = "deterministic";
      after = measure(items);
    }
    if (after > limits.apply * 0.8) return null;
    applied = candidate;
    ctx.noteCompaction();
    ctx.telemetry.compacted({ kind: candidate.kind, dropped: candidate.prefix.length, chars_before: chars, chars_after: after,
      prepare_ms: candidate.duration, retries: candidate.retries });
    ctx.ui.activity("Using a prepared summary of earlier turns. The saved conversation is unchanged.", "detail");
    return items;
  }

  async function modelRecord(candidate, dropped, tunables, recordUsage) {
    const { signal } = candidate.controller;
    const { model, identity } = route(ctx);
    // A local sign-in runtime can own a single running session. Leave it
    // available for the user and prepare the plain record there.
    if (model.kind !== "api" || identity !== candidate.identity ||
        memoryView().generation !== candidate.memory) return null;
    return withBackgroundModel(ctx, model, signal, async () => {
      const messages = [{ role: "user", content: summaryPrompt(dropped, tunables.maxContextChars) }];
      if (measureRequest(messages).chars > tunables.maxContextChars) return null;
      const reply = await ctx.callApi(messages, () => {}, signal, {
        mode: "bridge", tools: [], runtimeSession: ctx.runtimeSessions,
        tuning: cappedTuning(tunables, SUMMARY_MAX_TOKENS, ctx.selection),
        timeoutMs: tunables.requestTimeoutMs, retries: tunables.requestRetries,
        onRejectedUsage: recordUsage,
        onRetry: ({ attempt }) => { if (attempt) candidate.retries++; },
      });
      recordUsage(reply?.usage);
      if (signal.aborted || typeof reply?.text !== "string" || !reply.text.trim() ||
          reply.text.length > tunables.maxContextChars || reply.toolCalls?.length) return null;
      return modelSummaryMessage(reply.text, dropped);
    }, { optional: true });
  }

  // Called after the foreground model has answered. The candidate owns its
  // own signal. Stop, replacement and shutdown invalidate even a provider
  // which returns a result after cancellation.
  function prepare(turn, view, limits, measure) {
    if (job || ctx.closed || turn.signal.aborted || turn.history !== ctx.conversation) return;
    const start = view.indexOf(turn.startMessage);
    if (start <= 0 || startOfRecentWindow(view, turn.tunables.keepRecentMessages) <= 0) return;
    const { tunables, history } = turn;
    const started = Date.now();
    const previous = applied;
    const scope = turn.compactionRoute ??= route(ctx);
    // Planning yields. Capture the originating turn's usage tracker before
    // a new request can start or the conversation can be replaced.
    const recordUsage = tunables.compaction === "model" ? sideUsageRecorder(ctx, tunables) : null;
    const candidate = job = { history, generation: ctx.generation, identity: scope.identity,
      memory: turn.memoryGeneration, threshold: tunables.autoCompactTokens, mode: tunables.compaction, retries: 0,
      keepRecent: tunables.keepRecentMessages,
      controller: new AbortController(), prefix: history.slice(0, history.indexOf(turn.startMessage)).map(snapshot) };
    const { signal } = candidate.controller;
    const current = () => job === candidate && !ctx.closed && !signal.aborted &&
      ctx.conversation === history && prefixHolds(candidate.prefix, history);
    const items = view.slice();
    async function build() {
      await yieldToHost(undefined, { signal });
      if (measure(items.slice(start)) >= limits.apply * 0.4) return;
      const plan = await planSummary(items, start, tunables.keepRecentMessages, limits.apply * 0.4, measure, signal);
      if (!plan || !current()) return;
      const end = plan.cut + (previous ? previous.prefix.length - 1 : 0);
      candidate.prefix = candidate.prefix.slice(0, end);
      let message;
      if (tunables.compaction === "model") {
        try { message = await modelRecord(candidate, items.slice(0, plan.cut), tunables, recordUsage); }
        catch { /* The deterministic record remains available. */ }
      }
      if (!current()) return;
      candidate.record = plan.record;
      candidate.duration = Date.now() - started;
      candidate.kind = message ? "model" : "deterministic";
      candidate.message = message ?? plan.record;
    }
    build().catch(() => {}).finally(() => {
      if (job === candidate && !candidate.message) job = null;
    });
  }

  return { reset, cancel, open, project, adopt, prepare, get pending() { return Boolean(job); } };
}
