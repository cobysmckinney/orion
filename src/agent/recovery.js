// Session state snapshots and crash-recovery checkpoints. A checkpoint saves
// the conversation and task state atomically at tool and turn boundaries so a
// crash never presents a possibly-run operation as not executed.
import { saveRecovery, saveRecoveryAsync, releaseRecovery, recoveryIsCurrent, sessionExists } from "../sessions.js";
import { toolResultMessage } from "../protocol.js";
import { reportIncident } from "../incidents.js";
import { createTaskEvidence, savedKnowledgeHolds } from "../task-evidence.js";
import { forgetTaskPermissions } from "../approval-scopes.js";
import { featureSessionFields, pickFeatureSessionFields, restoreFeatureSessionFields } from "../features/index.js";
import { normalizeTaskNotes } from "../task-notes.js";
import { recoveryReplies } from "./reply-record.js";
import { RECOVERY_BOUNDARY } from "../context.js";
import { createWorkerQueue } from "../worker-queue.js";

// Share cleanup across chats. Many can start or close together. A release
// during a scan requests at most one further pass. Ownership itself always
// changes immediately, even if shutdown leaves cleanup to the next launch.
const prune = createWorkerQueue(new URL("../session-cleanup-worker.js", import.meta.url),
  { label: "Recovery cleanup", timeoutMs: 120_000, cooperative: true, scoped: false });
let scheduled = null, running = null;
function queueCleanup() {
  scheduled ??= new Promise(resolve => {
    const timer = setTimeout(resolve, 500);
    timer.unref();
  }).then(() => running?.catch(() => {})).then(() => {
    scheduled = null;
    return running = prune(null);
  });
  return scheduled;
}

export function installRecovery(ctx) {
  const { ui, dependencies, recoveryOwner, activeSkills } = ctx;

  function scheduleRecoveryCleanup() {
    queueCleanup().catch(error => {
      if (!ctx.closed) ui.activity(`Recovery cleanup failed: ${error.message}`, "warning");
    });
  }

  function releaseCheckpoint() {
    // /new and quit may arrive while the final write is waiting for disk.
    // Place that last state before relinquishing ownership. saveOrder makes
    // the outstanding writer discard its temporary file when it catches up.
    if (ctx.operation?.finishing) checkpoint();
    try { releaseRecovery(ctx.recoveryId, recoveryOwner, scheduleRecoveryCleanup); }
    catch (err) { ui.activity(`Recovery release failed: ${err.message}`, "warning"); }
  }

  // The conversation's own fields in a session record, from the live chat.
  // The one list of them: savedSessionState copies the same keys from a
  // saved session, so a field added here reaches both.
  function conversationFields(messages = ctx.conversation) {
    // Count from the end of this exact snapshot (including pending results).
    // Restoring an older session can prepend a summary before the checkpoint.
    const start = messages.indexOf(ctx.taskStartMessage);
    // Earlier readers reject extra fields inside taskUpdate. Keep the
    // reference for an unread question beside it until it joins history.
    const { quote, ...update } = ctx.latestTaskUpdate ?? {};
    const pendingQuote = update.status === "received" ? quote : undefined;
    return { toolMode: ctx.toolMode, conversationId: ctx.conversationId, lastPostId: ctx.lastPostId, plan: ctx.plan, activeSkills: [...activeSkills],
      taskEvidence: ctx.activeTaskEvidence?.snapshot() ?? null, taskUpdate: ctx.latestTaskUpdate ? update : null, pendingQuote, taskWorkspace: ctx.taskWorkspace, openTask: ctx.openTask,
      taskStart: ctx.activeTaskEvidence && start >= 0 ? { taskId: ctx.activeTaskEvidence.taskId, fromEnd: messages.length - start } : null,
      replyRecords: ctx.replyRecords, outputFiles: ctx.outputFiles, botHandoff: ctx.botHandoff, knowledgeHolds: [...ctx.knowledgeHolds],
      toolGroups: ctx.getActiveToolGroups(), taskNotes: ctx.taskNotes, directory: ctx.workspace.directory };
  }

  function sessionState(messages = ctx.conversation) {
    return { messages, model: ctx.currentModel(), approvalMode: ctx.currentMode(), ...conversationFields(messages), ...featureSessionFields(ctx.featureStates),
      ...conversationDetails(ctx.conversationTitle, ctx.conversationKept) };
  }

  // The record /resume checkpoints for a saved session before it switches to
  // it: the saved conversation's fields with these messages and the current
  // model and approval policy. A pre-switch checkpoint must never revive
  // an old policy from a saved conversation.
  function savedSessionState(saved, messages, pendingWorkspace) {
    const fields = Object.fromEntries(Object.keys(conversationFields()).map((key) => [key, saved[key]]));
    return { messages, model: ctx.currentModel(), approvalMode: ctx.currentMode(), ...fields, ...pickFeatureSessionFields(saved),
      ...conversationDetails(saved.customTitle === true ? saved.title : null, saved.kept, pendingWorkspace) };
  }

  // Preserve the old workspace until the user chooses. Pinning the chat,
  // receiving a bot report or quitting again doesn't accept a new folder.
  // Otherwise serializeSession records the current workspace as usual.
  function conversationDetails(title, kept, pendingWorkspace = ctx.pendingWorkspace) {
    return { kept: kept === true, ...(title ? { title, customTitle: true } : {}),
      ...(pendingWorkspace !== null ? { workspace: pendingWorkspace } : {}) };
  }

  function restoreTaskState(session, pendingWorkspace = null) {
    const saved = session ?? {};
    // /new and a successful /resume have replaced the history. Release the
    // old request builder (including images) before the meter is read again.
    ctx.contextStats = null;
    ctx.memorySnapshot = null;
    ctx.taskStartMessage = null;
    // The old save marks also hold the last message and reply records.
    recorded = null;
    kept = null;
    forgetTaskPermissions(ctx.activeTaskEvidence);
    ctx.replyRecords = saved.replyRecords ?? [];
    ctx.outputFiles = saved.outputFiles ?? [];
    ctx.botHandoff = saved.botHandoff ?? null;
    ctx.knowledgeHolds = savedKnowledgeHolds(saved.knowledgeHolds, ctx.replyRecords, saved.taskEvidence);
    ctx.sourceLocations.clear();
    ctx.pendingWorkspace = pendingWorkspace;
    ctx.activeTaskEvidence = saved.taskEvidence ? createTaskEvidence(saved.taskEvidence.taskId, saved.taskEvidence) : null;
    // Per-task feature state (the batch ledger) is kept only for its task.
    restoreFeatureSessionFields(ctx.featureStates, saved, ctx.activeTaskEvidence?.taskId);
    ctx.taskWorkspace = saved.taskWorkspace?.taskId === ctx.activeTaskEvidence?.taskId ? saved.taskWorkspace : null;
    ctx.plan = ctx.taskWorkspace?.plan ?? (ctx.activeTaskEvidence ? [] : (Array.isArray(saved.plan) ? saved.plan : []));
    activeSkills.clear();
    for (const name of ctx.taskWorkspace?.methods.map(method => method.name) ?? (ctx.activeTaskEvidence ? [] : (saved.activeSkills ?? []))) activeSkills.add(name);
    ctx.queuedImages = [];
    ctx.taskNotes = normalizeTaskNotes(saved.taskNotes);
    ctx.latestTaskUpdate = saved.pendingQuote ? { ...saved.taskUpdate, quote: saved.pendingQuote } : saved.taskUpdate ?? null;
    ctx.lastPostId = saved.lastPostId ?? null;
    // Loaded tool groups belong to the conversation: kept on resume, cleared on /new.
    ctx.setToolGroups(saved.toolGroups ?? []);
    // A note about a changed working folder belonged to the old conversation.
    ctx.directoryNote = "";
    ctx.conversationTitle = saved.customTitle === true && typeof saved.title === "string" ? saved.title : null;
    ctx.conversationKept = saved.kept === true;
    ui.setPlan?.(ctx.plan);
    // Whether the next plain message continues the saved task (none after /new).
    ctx.restoreOpenTask(saved);
  }

  function checkpointFailed(err) {
    // One conflict can fail every tool and turn checkpoint in this request.
    // Keep checking and recording each failure, but show the warning once.
    const conflict = err.code === "ESTALE";
    if (!conflict || !ctx.operation?.recoveryConflict) {
      const help = conflict && !ctx.isHeadless() ? " Use /save when the task stops to keep a separate copy of this chat." : "";
      ui.message("RECOVERY ERROR", `${err.message}\nGizmo can’t make changes until it saves progress.${help}`);
    }
    if (ctx.operation) ctx.operation.recoveryConflict = conflict;
    ui.activity(`Recovery checkpoint failed: ${err.message}`, "warning");
    reportIncident("recovery_checkpoint_failed", { error: err, phase: "checkpoint" });
    return false;
  }

  // A scheduled or bot run's checkpoint names its job, like the session the
  // run saves (src/scheduler.js). Its job can then prune any checkpoint
  // left behind when the process was interrupted.
  function recoveryState(messages, pending) {
    const state = sessionState(messages);
    state.replyRecords = recoveryReplies(ctx, pending);
    return dependencies.scheduledJob
      ? { ...state, scheduled: dependencies.scheduledJob, scheduledBot: dependencies.scheduledBot, automaticRun: dependencies.automaticRun } : state;
  }

  // Only a successful, complete checkpoint can stand in for a save at quit.
  let recorded = null;
  // Remember which copy advanced, even if the next checkpoint fails.
  let latestId = null;
  function noteCheckpoint(id, saved) {
    if (ctx.closed || saved?.superseded || (saved?.previousId ?? id) !== ctx.recoveryId) return;
    // Only switch once the same snapshot is safely in place. The desktop
    // must reopen it even if this turn never reaches its final checkpoint.
    if (saved?.previousId) ctx.recoveryId = saved.id;
    if (ctx.operation) ctx.operation.recoveryConflict = false;
    const switched = saved?.previousId || (latestId && latestId !== ctx.recoveryId);
    latestId = ctx.recoveryId;
    if (switched) {
      try { dependencies.onReopenSessionChanged?.(); } catch { /* the checkpoint itself succeeded */ }
    }
  }

  function checkpoint(messages = ctx.conversation) {
    recorded = null;
    try {
      const id = ctx.recoveryId;
      const saved = (dependencies.saveRecovery ?? saveRecovery)(recoveryState(messages), id, recoveryOwner, { allowNewId: true });
      noteCheckpoint(id, saved);
      recorded = saveMark(ctx.recoveryId, messages);
      return true;
    } catch (err) { return checkpointFailed(err); }
  }

  // The same checkpoint for the tool rounds of a running task, where it
  // happens most: the state is taken now, and the write does not hold the
  // thread (src/sessions.js saveRecoveryAsync). Resolves true once the record
  // is on disk, false when it could not be saved. A saveRecovery supplied by
  // the host (dependencies) is used as it is.
  async function checkpointAsync(messages = ctx.conversation, { complete = false, pending } = {}) {
    // A tool-round snapshot can include pending results. Only a successful
    // end-of-turn write can stand in for a save at quit.
    recorded = null;
    const id = ctx.recoveryId, generation = ctx.generation;
    const stillHere = () => id === ctx.recoveryId && generation === ctx.generation && !ctx.closed;
    try {
      const state = recoveryState(messages, pending);
      const mark = complete ? saveMark(id, messages) : null;
      const saved = await (dependencies.saveRecovery ?? saveRecoveryAsync)(state, id, recoveryOwner, { allowNewId: true });
      if (!stillHere() || saved?.superseded) return true;
      noteCheckpoint(id, saved);
      if (mark) {
        // A rename, pin or edit to an earlier reply can arrive during the
        // write. Only acknowledge a snapshot that still matches the chat.
        if (!unchangedSince(mark, ctx.conversation)) return checkpoint();
        recorded = { ...mark, id: ctx.recoveryId };
      }
      return true;
    } catch (err) { return stillHere() && checkpointFailed(err); }
  }

  // Snapshot-only uncertainty: pending operations are never presented as known
  // not-executed after a crash that might have happened during their dispatch.
  function pendingSnapshot(history, tools, resultStart, nextIndex, mode) {
    const snapshot = history.slice();
    for (let index = nextIndex; index < tools.length; index++) {
      snapshot[resultStart + index] = toolResultMessage(tools[index], {
        error: `${RECOVERY_BOUNDARY} execution outcome unconfirmed. This operation may or may not have run. Inspect state before retrying; do not replay saved requests.`,
        outcome_unknown: true,
      }, mode);
    }
    return snapshot;
  }

  // Resolves whether the checkpoint was saved; awaited before any dispatch.
  function checkpointTools(history, tools, resultStart, nextIndex, mode) {
    return checkpointAsync(pendingSnapshot(history, tools, resultStart, nextIndex, mode), { pending: tools.slice(nextIndex) });
  }

  // A manual save or resumed session can still be reopened if a later
  // checkpoint fails or has been removed.
  let kept = null;
  // These can change between turns, without adding a message: in particular
  // /task new closes a task and /scope-drop changes its open actions.
  const detailsKey = () => JSON.stringify({ ...conversationDetails(ctx.conversationTitle, ctx.conversationKept),
    directory: ctx.workspace.directory, toolMode: ctx.toolMode, openTask: ctx.openTask, handoff: ctx.botHandoff?.replyId,
    unresolved: ctx.activeTaskEvidence?.unresolved().map(action => action.id),
    approvalMode: ctx.currentMode(), updateStatus: ctx.latestTaskUpdate?.status });
  function saveMark(id, messages) {
    // Reply edits and learning decisions replace their arrays. Compare by
    // identity so a late Undo is caught without serializing every receipt.
    return { id, conversationId: ctx.conversationId, count: messages.length, last: messages.at(-1), details: detailsKey(),
      replyRecords: ctx.replyRecords, outputFiles: ctx.outputFiles, knowledgeHolds: ctx.knowledgeHolds };
  }
  function noteConversationSaved(id, { checkpointed = false } = {}) {
    kept = id ? saveMark(id, ctx.conversation) : null;
    latestId = checkpointed ? ctx.recoveryId : id;
  }
  const keptSave = () => (kept?.conversationId === ctx.conversationId && sessionExists(kept.id) ? kept : null);
  const unchangedSince = (save, messages) => save.count === messages.length && save.last === messages.at(-1) &&
    save.replyRecords === ctx.replyRecords && save.outputFiles === ctx.outputFiles &&
    save.knowledgeHolds === ctx.knowledgeHolds && save.details === detailsKey();

  // At quit reuse a complete checkpoint if it still holds this conversation.
  function persistConversation({ unsavedOnly = false } = {}) {
    return persistIdle(ctx.conversation, unsavedOnly);
  }

  // A host post passes the proposed messages so the chat is saved before
  // the report is shown or marked delivered.
  function persistIdle(messages, unsavedOnly = false) {
    if (!messages.length || ctx.operation) return null;
    if (unsavedOnly && recorded?.id === ctx.recoveryId && recorded.conversationId === ctx.conversationId &&
        unchangedSince(recorded, messages) && recoveryIsCurrent(ctx.recoveryId, recoveryOwner)) return ctx.recoveryId;
    return checkpoint(messages) ? ctx.recoveryId : null;
  }

  // Names the conversation (title: a name, or null for its first message) or
  // keeps it in History (kept: boolean), and saves it at once when it is idle
  // so History shows the change; a running task's next checkpoint carries it.
  // Returns the session it was saved as, or null.
  function updateConversation({ title, kept: keep } = {}) {
    if (title !== undefined) ctx.conversationTitle = title;
    if (keep !== undefined) ctx.conversationKept = keep === true;
    return persistConversation();
  }

  // Before the first save the recovery id still names the expected file.
  function reopenSessionId() {
    if (!ctx.conversation.length) return null;
    const save = keptSave();
    return save && (latestId === save.id || !sessionExists(ctx.recoveryId)) ? save.id : ctx.recoveryId;
  }

  return { persistConversation, persistIdle, updateConversation, noteConversationSaved, reopenSessionId, releaseCheckpoint, scheduleRecoveryCleanup,
    sessionState, savedSessionState, restoreTaskState, checkpoint, checkpointAsync, checkpointTools };
}
