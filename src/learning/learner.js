// The learning loop for one agent (one desktop chat, the REPL, or a
// scheduled run). After each finished request it records skill usage and,
// for a qualifying task, runs ONE background reflection model call whose
// validated proposal is applied, queued or dropped. Reflections of one agent
// never overlap, are bounded per day, and are cancelled when the agent quits.
import { setImmediate as yieldToHost } from "node:timers/promises";
import { recordDiagnostic } from "../diagnostics.js";
import { botKnowledge } from "../bot-knowledge.js";
import { readLearningConfig, reflectionSlotAvailable, takeReflectionSlot, lastCurated, learningGuard, learningMode } from "./state.js";
import { qualifyTurn, buildDigest, resolvedFailures, workCalls, MAX_REVIEW_MEMORIES } from "./digest.js";
import { reflectionPrompt, parseReflection, reviewChars, configuredReviewBudget } from "./reflect.js";
import { applyProposal } from "./apply.js";
import { recordSkillUse } from "./skill-store.js";
import { runCurator } from "./curator.js";
import { memoryView, prepareMemorySearch } from "../memory.js";
import { isCompleted, isFailure } from "../outcomes.js";
import { addsTaskProgress } from "../task-notes.js";

export const REFLECTION_MAX_TOKENS = 2_000;
const WEEK_MS = 7 * 86_400_000;
const QUEUE_FULL = "Learning: the suggestion queue is full. Review pending suggestions in Skills or Memory to make room.";

// Every reflection or curator pass in this process. learningIdle is for
// tests only: shutdown waits for a chat's own learner (the learning
// feature's `settle` hook) or ends it (`disposeState`).
const inflight = new Set();
// Chats sharing a bot should not start a second comparison while the first
// is waiting on the model and has yet to record its completion.
const curating = new Set();
export function learningIdle() { return Promise.allSettled([...inflight]).then(() => undefined); }
function track(promise) {
  inflight.add(promise);
  promise.finally(() => inflight.delete(promise)).catch(() => {});
  return promise;
}

// A skill that was used in a task that finished well counts as a success;
// one whose task failed, or whose steps failed and were never fixed, as a
// failure. Stopped tasks say nothing about the skill.
function skillOutcome(info) {
  if (isFailure(info.outcome)) return false;
  if (!isCompleted(info.outcome)) return null;
  const calls = workCalls(info.toolLog);
  // A text-only task can use a skill. A log of bookkeeping alone gives
  // no evidence that the attempted work succeeded.
  if (info.toolLog?.length && !calls.length) return null;
  const failed = calls.filter(call => call.failed).length;
  return !failed || failed === resolvedFailures(calls).length;
}

function recordUsage(info) {
  if (!info.usedSkills?.length) return;
  const outcome = skillOutcome(info);
  if (outcome === null) return;
  for (const name of new Set(info.usedSkills)) {
    try { recordSkillUse(name, outcome, { replyId: info.replyId }); } catch (error) { recordDiagnostic("learning_stats_failed", { error }); }
  }
}

function activeMemories(priorMemoryNames) {
  try {
    const { memories, generation } = memoryView({ reserveNames: priorMemoryNames });
    return { memories, generation };
  } catch (error) { recordDiagnostic("learning_memories_failed", { error }); return { memories: [] }; }
}

// A cancelled command may only show "cancelled", and the weekly pass
// otherwise has no reply. Say what is already waiting for review.
function reportPartialCuration(event, result) {
  if (!event.notify) return event.activity(result.text);
  if (result.suggested) {
    event.notify({ kind: "curator", status: "queued", action: "curated", name: "", version: null, text: result.text });
  } else if (result.deferred || result.duplicates) event.activity?.(result.text);
}

function focusLines(info, reason) {
  const lines = [];
  if (reason === "explicit") lines.push("The user asked Gizmo to remember how to do this: prefer create_skill or update_skill.");
  if (reason === "correction") lines.push("The user corrected Gizmo during this task: capture the corrected approach.");
  if (info.usedSkills?.length && resolvedFailures(info.toolLog).length) {
    const names = info.usedSkills.join(", ");
    lines.push(`${names.length <= 500 ? "The skill(s) " + names : "Skills"} were used and steps failed before being fixed. If a personal skill's ` +
      "instructions caused or missed this, return update_skill for it with the corrected step or a new pitfall.");
  }
  return lines;
}

// Keep the generation and the checks for applying a reply, without retaining
// the memory bodies while the review waits for the provider.
function prepareReflection(info, skills, reason, limit, { memories, generation }) {
  const usedSkillContents = skills.filter(skill => info.usedSkills?.includes(skill.name));
  const reviewedMemories = new Map();
  const seenSkills = [];
  const instructions = reflectionPrompt("", { focus: focusLines(info, reason) });
  const digest = buildDigest(info, { skills, usedSkillContents, memories,
    reviewedMemories, seenSkills, maxChars: limit - reviewChars(instructions) });
  return { prompt: instructions + digest, generation, reviewedMemories, seenSkills };
}

// options.readConfig: settings source (tests).
export function createLearner({ readConfig = readLearningConfig } = {}) {
  const state = { running: null, controller: null, turnsSinceMemory: 0, nudged: false, closed: false };

  async function reflect(event, info, reason, initialMode) {
    const controller = new AbortController();
    state.controller = controller;
    const started = Date.now();
    let dispatched = false;
    try {
      // A concurrent Forget must not free a name for this review. Keep
      // reserving names across slices, including those hidden from recall.
      const priorMemoryNames = new Set();
      let view = activeMemories(priorMemoryNames);
      for (let pass = 0; view.memories.length > MAX_REVIEW_MEMORIES; pass++) {
        // After two edits, defer instead of ranking an unprepared list
        // synchronously or chasing a moving target indefinitely.
        if (pass === 2) return null;
        const { memories, generation } = view;
        await yieldToHost(undefined, { signal: controller.signal });
        await prepareMemorySearch(info.userText, controller.signal, { candidates: memories });
        controller.signal.throwIfAborted();
        const current = readConfig();
        if (current.mode === "off" || (info.headless && !current.scheduled) || event.canLearn?.() === false) return null;
        if (current.mode === "suggest") initialMode = "suggest";
        view = activeMemories(priorMemoryNames);
        if (view.generation === generation) break;
      }
      const reviewBudget = event.reviewBudget ?? configuredReviewBudget;
      const limit = reviewBudget();
      const { prompt, generation, reviewedMemories, seenSkills } =
        prepareReflection(info, event.skills ?? [], reason, limit, view);
      view = null;
      const chars = reviewChars(prompt);
      if (!generation || chars > limit) return null;
      // The provider may have been busy in another chat. Recheck the
      // prepared request before sending any old memory text or taking a slot.
      const send = () => {
        controller.signal.throwIfAborted();
        const current = readConfig();
        if (current.mode === "off" || (info.headless && !current.scheduled) || event.canLearn?.() === false) return null;
        if (generation !== memoryView().generation || chars > reviewBudget()) return null;
        controller.signal.throwIfAborted();
        if (current.mode === "suggest") initialMode = "suggest";
        if (!takeReflectionSlot(current.dailyLimit)) {
          recordDiagnostic("learning_skipped", { kind: "daily_limit" });
          return null;
        }
        dispatched = true;
        return event.callModel(prompt, controller.signal, { maxTokens: REFLECTION_MAX_TOKENS });
      };
      const reply = await (event.withModel ? event.withModel(controller.signal, send) : send());
      controller.signal.throwIfAborted();
      if (!reply) return null;
      if (event.canLearn?.() === false) return { status: "skipped", reasons: ["user_review"] };
      const proposal = parseReflection(reply?.text);
      if (info.headless && addsTaskProgress(proposal.memory?.content)) return { status: "skipped", reasons: ["task_progress"] };
      // Like curation, a review may lose permission while it runs, never gain it.
      const replaces = proposal.memory?.replaces;
      // The digest shows the index, never the complete memory. Even an
      // update under a new name would retire facts the reviewer could not see.
      const readMode = learningGuard({ initial: replaces || proposal.memory?.valid_through ? "suggest" : initialMode, readConfig, scheduled: info.headless,
        eligible: () => !state.closed && !controller.signal.aborted && event.canLearn?.() !== false });
      const mode = readMode();
      if (mode === "off") return { status: "skipped", reasons: ["off"] };
      const result = applyProposal(proposal, { mode, readMode, policy: event.policy, sessionId: event.conversationId ?? "", skills: event.skills ?? [],
        priorMemoryNames, reviewedMemories, seenSkills });
      recordDiagnostic("learning_reflection", { kind: reason, action: proposal.action, outcome: result.status, mode,
        tool_calls: workCalls(info.toolLog).length, duration_ms: Date.now() - started });
      if (result.status === "applied" || result.status === "queued") {
        event.notify?.({ kind: result.kind, status: result.status, action: result.action ?? result.mode ?? "", name: result.name,
          version: result.version ?? null, suggestionId: result.suggestionId ?? null, text: result.text });
      } else if (result.status === "deferred") {
        event.activity?.(QUEUE_FULL);
      } else if (result.status === "rejected") {
        event.activity?.(`Learning: proposal rejected (${result.reasons.join(", ")}).`);
      }
      return result;
    } catch (error) {
      if (controller.signal.aborted) return null;
      recordDiagnostic("learning_reflection_failed", { kind: reason, error });
      event.activity?.("Learning: the background review failed; nothing was changed.");
      return dispatched ? { status: "failed" } : null;
    } finally {
      if (state.controller === controller) state.controller = null;
    }
  }

  async function curate(event, config, signal, weekly) {
    const owner = botKnowledge().id;
    if (curating.has(owner)) {
      if (weekly) return null;
      throw new Error("A skill review is already running for this bot. Try again in a moment.");
    }
    curating.add(owner);
    try {
      const result = await runCurator({ skills: event.skills ?? [], mode: config.mode, signal, withModel: event.withModel,
        readDailyLimit: () => readConfig().dailyLimit,
        reviewBudget: event.reviewBudget,
        // /skills curate shows a returned result itself, also one cut short by
        // turning Learning off. Only an error leaves it nothing to show.
        onPartial: event.notify || event.activity
          ? result => { if (weekly || !result.interrupted) reportPartialCuration(event, result); } : undefined,
        readMode: () => {
          const latest = readConfig();
          if (weekly && !latest.curateWeekly || event.headless && !latest.scheduled) return "off";
          return event.canLearn?.() === false ? "off" : latest.mode;
        },
        callModel: (prompt, signal) => event.callModel(prompt, signal, { maxTokens: REFLECTION_MAX_TOKENS * 2 }) });
      if (!result) {
        recordDiagnostic("learning_skipped", { kind: "daily_limit" });
        if (weekly) return null;
        throw new Error(`Today's learning limit (${config.dailyLimit} reviews, LEARNING_DAILY_LIMIT) is reached. Try again tomorrow.`);
      }
      recordDiagnostic("learning_curator", { mode: config.mode, rounds: result.requests, count: result.suggested, items: result.unused.length });
      return result;
    } finally { curating.delete(owner); }
  }

  async function maybeCurate(event, config) {
    if (!config.curateWeekly || config.mode === "off" || (event.headless && !config.scheduled) || Date.now() - lastCurated() < WEEK_MS) return null;
    const controller = new AbortController();
    state.controller = controller;
    try {
      const result = await curate(event, config, controller.signal, true);
      // onPartial already reported what was queued before permission was withdrawn.
      if (result?.interrupted) return result;
      if (result?.suggested) {
        // Even automatic mode only proposes merges and archives.
        event.notify?.({ kind: "curator", status: "queued", action: "curated", name: "", version: null, text: result.text });
      } else if (result?.deferred) event.activity?.(QUEUE_FULL);
      return result;
    } catch (error) {
      recordDiagnostic("learning_curator_failed", { error });
      return null;
    } finally { if (state.controller === controller) state.controller = null; }
  }

  // event: { kind, outcome, headless, info, conversationId, skills,
  //          withModel(signal, run), callModel(prompt, signal, { maxTokens }), notify(notice), activity(text) }
  // Returns { started, reason } at once; the reflection runs in the background.
  function onRequestFinished(event) {
    if (state.closed || event.kind !== "turn") return { started: false, reason: "not_a_task" };
    const info = { ...event.info, kind: event.kind, outcome: event.outcome, headless: Boolean(event.headless) };
    if (!info.reviewCorrection || workCalls(info.toolLog).length) recordUsage(info);
    if ((info.toolLog ?? []).some((call) => call.name === "memory_save" && !call.failed)) { state.turnsSinceMemory = 0; state.nudged = false; }
    else state.turnsSinceMemory++;
    const config = readConfig();
    const initial = learningMode(event.initialMode ?? "auto", config.mode);
    if (initial === "off") return { started: false, reason: "off" };
    if (info.headless && event.scheduledAtStart === false) return { started: false, reason: "scheduled" };
    if (info.feedback) {
      try { recordSkillUse(info.feedback.name, false, { correct: info.feedback.replyId }); }
      catch (error) { recordDiagnostic("learning_stats_failed", { error }); }
    }
    if (info.reviewCorrection) return { started: false, reason: "user_review" };
    const { qualifies, reason } = qualifyTurn(info, config);
    if (!qualifies) {
      if (reason !== "trivial" && reason !== "not_a_task") recordDiagnostic("learning_skipped", { kind: reason });
      return { started: false, reason };
    }
    if (state.running) { recordDiagnostic("learning_skipped", { kind: "busy" }); return { started: false, reason: "busy" }; }
    if (!reflectionSlotAvailable(config.dailyLimit)) {
      recordDiagnostic("learning_skipped", { kind: "daily_limit" });
      return { started: false, reason: "daily_limit" };
    }
    const unwatch = event.watchReview?.();
    const run = (async () => {
      try {
        const review = await reflect(event, info, reason, initial);
        if (review && !state.closed && event.canLearn?.() !== false) await maybeCurate(event, readConfig());
      } finally {
        state.running = null;
        unwatch?.();
      }
    })();
    state.running = track(run);
    return { started: true, reason };
  }

  // A direct save would bypass the suggestion queue. Only Auto gets this
  // reminder, once after N turns without a memory_save.
  function turnNotes() {
    const { nudgeEvery, mode } = readConfig();
    if (mode !== "auto" || !nudgeEvery || state.turnsSinceMemory < nudgeEvery || state.nudged) return {};
    state.nudged = true;
    return { "Memory note": "If this conversation has revealed durable facts about the user, their systems or their preferences " +
      "that are not yet saved, save them with memory_save (never secrets). Otherwise ignore this note." };
  }

  // A curator pass on demand (/skills curate). Shares the reflection limit.
  async function curateNow(event) {
    const config = readConfig();
    if (state.running) throw new Error("A learning review is still running in this chat. Try again in a moment.");
    const controller = new AbortController();
    state.controller = controller;
    // Either the request's own stop or cancel() (the chat quitting) ends it.
    const signal = event.signal ? AbortSignal.any([event.signal, controller.signal]) : controller.signal;
    const run = curate(event, config, signal, false).finally(() => {
      state.running = null;
      if (state.controller === controller) state.controller = null;
    });
    state.running = track(run);
    return run;
  }

  function cancel() { state.controller?.abort(new DOMException("Learning review cancelled.", "AbortError")); }
  function close() { state.closed = true; cancel(); }
  const idle = () => state.running ?? Promise.resolve();

  return { onRequestFinished, turnNotes, curateNow, cancel, close, idle, state };
}
