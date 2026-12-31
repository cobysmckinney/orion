// Building a frame's model requests, and fitting the conversation to them.
//   buildTurnRequest(frame)         the messages and tools of the next request,
//                                   compacted when needed (any frame)
//   rootRequestContext(turn)        the conversation's request inputs: context
//                                   categories, memory index, turn notes
//   compactRootHistory(turn, ...)   compacts the conversation to the budget
//   applyCompaction(history, ...)   puts a compaction in place and reports it
//   summarizeForCompaction(turn, d) the model's summary of dropped turns
// A subagent brings its own request context (src/agent/subagents.js).
import { compactHistory, exceedsStorage, fitRequestHistory, leanResults, measureRequest, requestSizer, summarizeHistory, summaryPrompt, SUMMARY_MAX_TOKENS } from "../context.js";
import { describeContextBudget } from "../context-window.js";
import { addRequestExtras, buildRequestMessages, mergeConsecutiveUserMessages } from "../protocol.js";
import { readOnlyCheck } from "../tool-definitions.js";
import { memorySnapshot, memorySnapshotHolds, memoryChangesText, memoryView, prepareMemorySearch } from "../memory.js";
import { featureContextCategories, featureTurnNotes, featureMemoryNotes, featureObservationKey } from "../features/index.js";
import { botKnowledge } from "../bot-knowledge.js";
import { stubStaleObservations } from "../stale-observations.js";
import { imageMessagePath } from "../agent-tools.js";
import { LEARN_NOTE_TITLE, learnStandards } from "../learning/from-source.js";
import { cappedTuning } from "./output-cap.js";
import { sideUsageRecorder } from "./side-request.js";
import { unresolvedStepNotes } from "./unresolved-steps.js";
import { createBackgroundCompaction } from "./background-compaction.js";

// Use the same allowance when probing a board, choosing request-only
// previews and deciding whether to compact earlier turns.
const requestLimit = turn => turn.tunables.maxContextChars - (turn.replyReserve ?? 0);

// Sent in place of a screenshot that does not fit the request.
export const OMITTED_IMAGE_NOTE = "The image from the previous step could not be attached: the request is at its size limit. " +
  "You have not seen it; rely on text results.";

// Learning keeps the original goal and its corrections separately. Look up
// memories and skill hints for the latest correction that was actually saved.
const latestUserText = turn => turn.current?.lastUpdate?.text ?? turn.userText ?? "";

// A request carries one image from tools (#795): the latest. Each earlier
// one is a line that says where it is, to reopen with view_image.
export function latestImageOnly(pending) {
  if (pending.length <= 1) return pending;
  const earlier = pending.slice(0, -1).map((message) => {
    const caption = Array.isArray(message.content) ? message.content.find((part) => part?.type === "text")?.text ?? "" : "";
    const path = imageMessagePath(message);
    return { role: "user", content: `${caption ? `${caption} ` : ""}That image is not attached: a request carries only the latest one.` +
      (path ? ` To see it again, call view_image with ${JSON.stringify(path)}.` : "") };
  });
  return [...earlier, pending.at(-1)];
}

export function installRequestBuilder(ctx) {
  const { ui, callApi, activeSkills, telemetry } = ctx;
  const warnedImages = new WeakSet();
  const background = createBackgroundCompaction(ctx);
  // A scheduled request shows the model more than the task. Only the
  // assignment itself can supply a project's name, an app or a topic.
  const memoryQuery = turn => turn.current?.lastUpdate?.text ?? ctx.dependencies?.scheduledPrompt ?? turn.userText ?? "";

  // The memory index for this conversation's request prefix, taken once and
  // kept until the prefix changes anyway: a new or resumed conversation (a
  // different history array) or a compaction (applyCompaction clears it).
  // Memories added meanwhile are listed at the end of the request instead.
  // An entry it lists that was edited, replaced, deleted or moved to another
  // scope (here, in another window or by hand) would go on being sent as
  // current, so the next request takes a new index.
  function conversationMemory() {
    const view = memoryView();
    const botId = botKnowledge().id;
    if (ctx.memorySnapshot?.conversation !== ctx.conversation || ctx.memorySnapshot?.botId !== botId ||
        !memorySnapshotHolds(ctx.memorySnapshot, view.memories)) {
      ctx.memorySnapshot = { conversation: ctx.conversation, botId, ...memorySnapshot(view.memories) };
    }
    return { ...view, index: ctx.memorySnapshot.text, changes: memoryChangesText(ctx.memorySnapshot, view.memories) };
  }

  // Notes that change from turn to turn go to the end of the request with the
  // turn context, so they never alter the long, cacheable prefix.
  function volatileNotes(turn, memory) {
    const userText = latestUserText(turn);
    if (!turn.notes) {
      turn.notes = featureTurnNotes(ctx.featureStates, { userText, skills: ctx.userSkills, access: ctx.featureAccess() });
      // Said once, in the first turn after the user changed the chat's folder.
      const folderNote = ctx.takeDirectoryNote();
      if (folderNote) turn.notes["Working folder changed"] = folderNote;
    }
    // Either the saved facts or the user's question may have changed.
    // Preserve one-shot reminders while refreshing only the recall notes.
    if (turn.memoryGeneration !== memory.generation) {
      turn.sentMemories = new Map();
      turn.memoryNotes = featureMemoryNotes(ctx.featureStates, { userText: memoryQuery(turn), skills: ctx.userSkills, memories: memory.memories,
        onRecall: (name, stamp) => turn.sentMemories.set(name, stamp) });
      turn.memoryGeneration = memory.generation;
    }
    const notes = { ...turn.notes, ...turn.memoryNotes };
    if (turn.boardNote) notes["Bot board"] = turn.boardNote();
    if (turn.invitationHint && !turn.omitInvitations && !turn.finalRound && !turn.verificationFollowUp) {
      notes["Bot invitations"] = turn.invitationHint;
    }
    // A /learn task (and a /continue of it) carries its standards here, where
    // compaction of a long run cannot drop them.
    const learningSource = ctx.learningSource();
    if (learningSource) notes[LEARN_NOTE_TITLE] = learnStandards(learningSource);
    if (ctx.latestTaskUpdate?.status === 'applied' && ctx.latestTaskUpdate.taskId === ctx.activeTaskEvidence?.taskId) {
      notes['Task correction (continuation note)'] = `An update was applied. Current correction: ${ctx.latestTaskUpdate.text.slice(0, 500)}${ctx.latestTaskUpdate.text.length > 500 ? ' [note abbreviated; consult saved task history before acting]' : ''}. Do not replay earlier proposed actions.`;
    }
    return [...Object.entries(notes).filter(([, text]) => text && String(text).trim()).map(([name, text]) => `\n${name.toUpperCase()}\n${text}`),
      // What the task left unresolved, from Gizmo's record (#794).
      ...unresolvedStepNotes(turn.taskEvidence, { mode: turn.mode, plan: ctx.plan })];
  }

  // The conversation's request inputs: the client context categories, the
  // turn state, and a builder that protects an applied task correction.
  function rootRequestContext(turn) {
    const { mode, tunables } = turn;
    // The turn's provider and tool mode stay the same until it ends.
    const profile = turn.modelProfile ??= ctx.requestProfile(mode, tunables);
    const memory = conversationMemory();
    const categories = { "Tool approval": ctx.approvalPolicy(),
      ...(ctx.resumeNotice ? { "Resumed history": ctx.resumeNotice } : {}) };
    categories.Memory = "Saved memories about the user (read one with memory_search):\n" + memory.index;
    // Feature blocks (schedules, hosts) are read once per turn:
    // not every round, and another chat's change does not alter the prefix
    // mid-turn (#532).
    Object.assign(categories, turn.featureContext ??= featureContextCategories(ctx.featureAccess()));
    const notes = volatileNotes(turn, memory);
    if (memory.changes) notes.push(`\n${memory.changes}`);
    const turnState = { now: new Date(), plan: ctx.plan, taskNotes: ctx.taskNotes, activeSkills: [...activeSkills], currentImages: turn.currentImages,
      toolGroups: turn.toolset.activeGroups(), notes,
      onSelectedSkills: (names) => { turn.sentSkills = names; for (const name of names) turn.selectedSkills?.add(name); } };
    const build = (items, probe = false) => {
      // Correction metadata is host-owned. A compacted summary may omit or
      // paraphrase it; reserve the exact text in the budget and reattach only
      // when its user message is no longer in the request history.
      const correction = ctx.latestTaskUpdate?.status === 'applied' && ctx.latestTaskUpdate.taskId === ctx.activeTaskEvidence?.taskId
        ? ctx.latestTaskUpdate.text : null;
      const protectedItems = correction && !items.some(item => item.role === 'user' && item.content === correction)
        ? [...items, { role: 'user', content: correction }] : items;
      // Superseded observations (an older snapshot of a browser tab) go as
      // stubs where the profile's cache allows (#795). Earlier tasks' tool
      // results go shortened, and so do this task's results outside its
      // working set.
      const taskStart = protectedItems.indexOf(turn.startMessage);
      const observed = stubStaleObservations(protectedItems, taskStart,
        { key: featureObservationKey, mode: profile.observationStubs, oldResultChars: tunables.oldResultChars });
      const lean = leanResults(observed, taskStart, tunables, readOnlyCheck(turn.toolset.definitions));
      // taskStart: where the task's workflows are sent once (#792).
      return buildRequestMessages({ history: lean, profile, skills: ctx.userSkills,
        toolDefinitions: turn.toolset.definitions, categories,
        turnState: probe ? { ...turnState, onSelectedSkills: undefined } : turnState, taskStart });
    };
    return { build };
  }

  async function compactRootHistory(turn, buildMessages, measuredTools) {
    const { history, tunables } = turn;
    const summarize = tunables.compaction === "model" && !background.pending ? (dropped) => summarizeForCompaction(turn, dropped) : null;
    // Storage pressure or a large tool burst can overtake preparation.
    // Never run a second summary for the same history.
    background.reset();
    let compaction;
    try {
      compaction = await compactHistory(history, buildMessages, measuredTools, requestLimit(turn), tunables.keepRecentMessages, summarize, turn.storage,
        readOnlyCheck(turn.toolset.definitions));
    } catch (error) {
      throw explainBudget(error, tunables.contextBudget);
    }
    ctx.checkTurn(turn);
    if (compaction) applyCompaction(history, compaction);
  }

  // A budget that comes from an assumed or detected window says so, since
  // MAX_CONTEXT_CHARS alone would point at the wrong setting.
  function explainBudget(error, budget) {
    if (error?.name === "AbortError" || !budget?.tokens || budget.source === "CONTEXT_TOKENS" || budget.source === "model") return error;
    error.message += `\n${describeContextBudget(budget, ctx.currentModel())}` +
      (budget.source === "unknown" ? "" : " Set the model's window with /context window <tokens> if it is larger.");
    return error;
  }

  async function prepareRequestMemory(turn) {
    await prepareMemorySearch(memoryQuery(turn), turn.signal);
    ctx.checkTurn(turn);
  }

  async function firstRequestRoom(turn, target) {
    if (!turn.memoryGeneration) await prepareRequestMemory(turn);
    return rootRequestRoom(turn, turn.history, target);
  }

  // Probe the real layout, including this platform's tools and attachments.
  // A projected tool batch belongs to the active turn. Only older turns
  // may be summarized here, without changing history or calling a model.
  function rootRequestRoom(turn, history, target) {
    // The lead can invite another guest after an earlier tool batch.
    // Probe the same request-only receipts the real request can use.
    if (turn.resultPreviews) history = history.map(item => turn.resultPreviews.get(item) ?? item);
    const { build } = rootRequestContext(turn);
    const tools = turn.mode === "native" ? turn.toolset.requestTools().provider : null;
    const room = items => requestLimit(turn) - measureRequest(build(items, true), tools).chars;
    const current = room(history);
    const start = history.indexOf(turn.userMessage);
    if (current >= target || start <= 0) return current;
    const summary = { role: "user", content: summarizeHistory(history.slice(0, start)) };
    return Math.max(current, room([summary, ...history.slice(start)]));
  }

  // Measure the outgoing layout, including any merged bridge messages. Only
  // the required text notice can affect compaction, never a screenshot or
  // the optional paths for reopening earlier images.
  async function buildTurnRequest(turn) {
    const { history, mode, tunables } = turn;
    const limit = requestLimit(turn);
    if (turn.depth === 0 && !turn.memoryGeneration) await prepareRequestMemory(turn);
    // An earlier round may have run out of space for the guest list.
    if (turn.invitationHint) turn.omitInvitations = false;
    let context = turn.requestContext();
    let previews;
    const build = (items, probe) => context.build(previews ? items.map(item => previews.get(item) ?? item) : items, probe);
    // Loaded tool groups can change between rounds, so this is per request.
    const providerTools = turn.toolset.requestTools().provider;
    const measuredTools = mode === "native" ? providerTools : null;
    const pending = latestImageOnly(turn.pendingImages);
    const note = { role: "user", content: OMITTED_IMAGE_NOTE };
    const measure = (messages, omitted = false) => ({ messages, omitted, ...measureRequest(messages, measuredTools) });
    function withExtras(messages, extras) {
      const combined = addRequestExtras(messages, extras, turn.modelProfile);
      return mode === "bridge" ? mergeConsecutiveUserMessages(combined) : combined;
    }
    function outgoing(items = history, probe = false) {
      const messages = build(items, probe);
      if (!pending.length) return measure(messages);
      const attached = measure(withExtras(messages, pending));
      if (attached.chars <= limit) return attached;
      if (pending.length > 1) {
        const earlier = measure(withExtras(messages, [...pending.slice(0, -1), note]), true);
        if (earlier.chars <= limit) return earlier;
      }
      return measure(withExtras(messages, [note]), true);
    }
    // The guest list is optional. Try each new layout with it, including
    // after compaction, but drop it before shortening history or omitting
    // an image. Actual posts and decisions stay in every layout.
    function fitInvitations(items, refresh = false) {
      if (refresh || turn.omitInvitations) {
        turn.omitInvitations = false;
        context = turn.requestContext();
      }
      let request = outgoing(items);
      // Try the full exchange first. Only this outgoing request uses the
      // shorter copies, including any measurements made during compaction.
      if (!previews && turn.resultPreviews && (request.omitted || request.chars > limit)) {
        previews = turn.resultPreviews;
        request = outgoing(items);
      }
      const fits = request.chars <= limit;
      if (!turn.invitationHint || (fits && !request.omitted)) return request;
      const withGuests = context;
      turn.omitInvitations = true;
      context = turn.requestContext();
      const smaller = outgoing(items);
      // If neither layout can carry the image, the omission notice
      // already fits beside the list. Dropping the list gains nothing.
      if (fits && smaller.omitted) {
        turn.omitInvitations = false;
        context = withGuests;
        return request;
      }
      return smaller;
    }
    const storagePressure = turn.storage && exceedsStorage(history, turn.storage);
    const active = storagePressure ? null : background.open(turn);
    let items = active?.view ?? history;
    let request = fitInvitations(items);
    if (active && request.chars >= active.limits.apply) {
      const next = background.adopt(turn, active.limits, request.chars, candidate => outgoing(candidate, true).chars);
      if (next) {
        items = next;
        request = fitInvitations(next);
      }
    }
    // A frame whose history is saved (turn.storage) also compacts before the
    // saved conversation reaches its own limits.
    if (request.chars > limit || storagePressure) {
      const requiredText = items => pending.length ? withExtras(build(items), [note]) : build(items);
      await turn.compact(requiredText, measuredTools);
      // A summary may have waited on the model while the user forgot or
      // changed a memory. Rebuild the index and excerpts before sending.
      request = fitInvitations(history, turn.depth === 0);
      // If the new context grew, fit it synchronously so there is no second
      // wait on the model between reading the memories and building the request.
      if (turn.depth === 0 && request.chars > limit) {
        let fitted;
        try {
          fitted = fitRequestHistory(history, requiredText, measuredTools, limit, tunables.keepRecentMessages,
            turn.storage, readOnlyCheck(turn.toolset.definitions));
        } catch (error) {
          throw explainBudget(error, tunables.contextBudget);
        }
        if (fitted) applyCompaction(history, { ...fitted, mode: "deterministic" });
        request = fitInvitations(history);
      }
    } else if (active && request.chars >= active.limits.prepare && !background.pending) {
      // Start only after a successful foreground reply. A rejected request,
      // an idle restored chat and a side question never launch paid work.
      const historyAtRequest = items.slice();
      request.prepare = () => {
        let size;
        background.prepare(turn, historyAtRequest, active.limits, candidate => (size ??= requestSizer(measuredTools))(build(candidate, true)));
      };
    }
    if (request.omitted && !warnedImages.has(turn.pendingImages)) {
      warnedImages.add(turn.pendingImages);
      turn.sink.activity("Screenshot omitted because the complete request exceeded MAX_CONTEXT_CHARS; text results remain available.", "warning");
    }
    ctx.recordContextRequest(turn, build, measuredTools, background.project);
    turn.onRequest?.();
    // Images cost tokens unrelated to their characters, so only text-only
    // requests calibrate the characters-per-token ratio.
    return { messages: request.messages, providerTools, textChars: request.images ? null : request.chars, prepare: request.prepare };
  }

  function applyCompaction(history, compaction) {
    history.splice(0, history.length, ...compaction.history);
    // The prefix changed anyway: take a fresh memory index with it.
    ctx.memorySnapshot = null;
    if (compaction.dropCount || compaction.folded) ctx.noteCompaction();
    if (compaction.forStorage) ui.activity("The saved conversation was nearing its size limit, so earlier turns were compacted to keep it saving.");
    if (compaction.summaryError) ui.activity(`Model summary failed; used the deterministic record instead: ${compaction.summaryError.message}`, "warning");
    if (compaction.shortened) ui.activity(`Shortened ${compaction.shortened} earlier tool results in the current task to fit MAX_CONTEXT_CHARS.`);
    if (compaction.folded) ui.activity(`Summarized ${compaction.folded} earlier messages of the current task to fit MAX_CONTEXT_CHARS.`);
    if (compaction.dropCount) ui.activity(`Context compacted (${compaction.mode} summary): ${compaction.dropCount} messages; ${compaction.charsBefore} -> ${compaction.charsAfter} characters`);
    telemetry.compacted({ kind: compaction.mode, dropped: compaction.dropCount, chars_before: compaction.charsBefore, chars_after: compaction.charsAfter });
  }

  // Asks the model to summarize turns that are about to be dropped. No tools
  // are offered and nothing is shown in the conversation. The summary's
  // length is bounded where the endpoint accepts a bound (not on the Codex
  // and Claude Code sign-in runtimes, which would refuse the request).
  async function summarizeForCompaction(turn, dropped) {
    ui.setState("Summarizing earlier conversation", true);
    const { tunables } = turn;
    const options = ctx.apiOptions(turn.current, tunables);
    const recordUsage = sideUsageRecorder(ctx, tunables);
    const reply = await callApi([{ role: "user", content: summaryPrompt(dropped, tunables.maxContextChars) }], () => {}, turn.signal,
      { ...options, tuning: cappedTuning(options.tuning, SUMMARY_MAX_TOKENS, ctx.selection),
        mode: "bridge", tools: [], onRejectedUsage: recordUsage });
    recordUsage(reply.usage);
    ctx.checkCurrent(turn.current);
    ui.setState("Waiting for response", true);
    return reply.text;
  }

  return { buildTurnRequest, rootRequestContext, firstRequestRoom, rootRequestRoom, compactRootHistory,
    resetBackgroundCompaction: background.reset, cancelBackgroundCompaction: background.cancel };
}
