import { stillWaiting } from "./edit-intent.js";
import { canonicalEntryPath, canonicalName, canonicalPath, currentCanonicalPath, resolveAbsPath } from './paths.js';
import { artifactDestination } from './artifacts/create.js';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, normalize } from 'node:path';
import { toolOperationKey, toolResultState } from './tool-results.js';
import { MAX_TASK_TEXT_CHARS as MAX_OBJECTIVE_CHARS } from './message-input.js';

const FILE_OBSERVATIONS = new Set(['read_file', 'file_info']);
const TRANSFERS = new Set(['move_path', 'copy_path']);
const PATH_TOOLS = new Set(['edit_file', 'delete_path', 'make_directory', ...TRANSFERS]);
const FILE_OUTPUTS = new Set([...TRANSFERS, 'write_document', 'create_artifact']);
// edit_document reads one file and writes another (args.destination). Its
// receipts have no requestHash: a release that does not know the tool
// refuses the whole record over one.
const FILE_MUTATIONS = new Set([...PATH_TOOLS, ...FILE_OUTPUTS, 'edit_document']);
// Actions of the computer tool (removed in 27.1) and their screen observations
// (kind computer_state or computer_verified) are only ever restored from a
// task saved by 6.4 or earlier: nothing records new ones.
// Read-only calls that keep Gizmo's own notes and look at nothing.
export const BOOKKEEPING_TOOLS = new Set(['update_plan', 'task_notes', 'use_skill', 'load_tools']);
// file_info on a path that is not there: a definite answer about the target.
const confirmsAbsence = result => result.exists === false && /ENOENT/.test(String(result.error));
// Untargeted actions (run_shell, custom tools, memory_save, ...) are matched
// by their exact operation. Only a digest is kept: sessions never store arguments.
const operationHash = (name, args) => createHash('sha256').update(toolOperationKey({ name, args })).digest('hex');
// Do not let another frame, a cosmetic argument change or an automatic
// continuation reopen a decision. Keep only hashes, never a second copy
// of a command, a file body, recipients or a model's explanation.
export function denialKey(name, args = {}) {
  if (PATH_TOOLS.has(name)) {
    const target = args.path ?? args.file_path ?? args.source;
    if (typeof target === 'string') return operationHash(name, {
      path: fileTarget(target) ?? target,
      ...(typeof args.destination === 'string' && { destination: fileTarget(args.destination) ?? args.destination }),
    });
  }
  if (name === 'run_shell') {
    return operationHash('run_shell', { command: String(args.command ?? '').trim(), cwd: fileTarget(args.cwd || '.') });
  }
  return operationHash(name, args);
}
// A denial holds this whole file against reworded retries until the user's
// next message (src/agent/refusal-review.js). Ignore descriptions,
// preconditions and spelling variations of the same path.
export function refusalKeys(name, args, targets) {
  // Labels, categories and provenance can change without changing the
  // preference. Hold the content too, but only an exact proposal is
  // eligible for a requested retry. No text is added to the session.
  if (name === 'memory_save' && typeof args?.content === 'string') {
    const content = args.content.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
    return { keys: [denialKey(name, args)], equivalent: operationHash('memory-content', { content }) };
  }
  if (name !== 'edit_file' || typeof args?.new_str !== 'string' || typeof args.path !== 'string') {
    return { keys: (targets?.length ? targets : [args]).map(target => denialKey(name, target)) };
  }
  const lines = text => text.replace(/\r\n/g, '\n');
  const path = fileTarget(args.path) ?? args.path;
  const old = typeof args.old_str === 'string' ? lines(args.old_str) : '';
  const editTarget = operationHash(name, { path });
  const change = operationHash(name, { path, old, next: lines(args.new_str), all: args.replace_all === true });
  return { keys: [change, editTarget], editTarget, selection: old ? operationHash(name, { path, old }) : null };
}
export const MAX_DENIALS = 256;
const knowledgeWrites = new Set(['memory_save', 'save_skill', 'update_skill', 'bot_notebook']);
export const isKnowledgeWrite = name => knowledgeWrites.has(name);

// The same information can be proposed as a memory, notebook or skill
// under a different name. Pause implicit writes in this conversation
// until the user approves the specific draft. Only keys travel with the
// session. Temporary directions and unresolved offers use the reply ID.
export const correctionKey = id => operationHash('correction', { id });
// A multi-line instruction or named sender can rule out an editable
// memory suggestion without the user having restricted their bot's task.
export const uneditableKey = id => operationHash('uneditable', { id });
export const temporaryKey = id => operationHash('one-off', { id });
export const reviewKey = id => operationHash('unconfirmed', { id });
export function savedKnowledgeHolds(value, replies = [], evidence = null) {
  if (value === undefined) {
    // Older chats kept only action outcomes and cannot identify a rejected
    // tool's draft. Do not infer consent from a later unrelated success.
    if (evidence?.knowledgeHeld || evidence?.learningRefusal ||
        replies.some(reply => reply.actions.some(action => action.state === 'denied' && isKnowledgeWrite(action.tool)))) {
      return ['review'];
    }
    return replies.filter(reply => reply.correction === 'offered' || reply.correction === 'dismissed' ||
      reply.actions.some(action => action.library && action.undoneAt)).map(reply => correctionKey(reply.id));
  }
  // Dropping an old decision on overflow or damage could restore automatic writes.
  if (!Array.isArray(value) || value.length > MAX_DENIALS || !value.every(revision)) return ['review'];
  return [...new Set(value)];
}

// Only a new decision in the originating conversation revokes its
// background review. Switching to another conversation is not a refusal.
export function stopLearningReview(ctx) {
  if (ctx.learningReview?.conversationId === ctx.conversationId) ctx.learningReview = null;
}

export function holdKnowledge(ctx, key) {
  stopLearningReview(ctx);
  if (!ctx.knowledgeHolds.includes(key)) ctx.knowledgeHolds = savedKnowledgeHolds([...ctx.knowledgeHolds, key]);
}

export function releaseKnowledge(ctx, key) {
  ctx.knowledgeHolds = ctx.knowledgeHolds.filter(held => held !== key);
}

const approvalStatuses = new Set(['skipped', 'denied', 'blocked']);
const inspectionHash = key => typeof key === 'string' && key ? createHash('sha256').update(key).digest('hex') : null;

// Whether a host check can ever verify this action: a file write with a
// returned revision. A computer action from a 6.4 task cannot be checked
// any more.
export function isVerifiable(action) {
  return FILE_MUTATIONS.has(action?.name) && Boolean(action.expectedRevision);
}
const revision = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;
const safeFileUri = uri => typeof uri === 'string' && uri.length <= 4096 && isAbsolute(uri) &&
  normalize(uri) === uri && !/[\x00-\x1f\x7f]/.test(uri);
const safeRecordUri = uri => {
  if (typeof uri !== 'string' || uri.length > 2048 || !/^https:\/\/[^\s?#%]+\/[^\s?#%]+$/.test(uri)) return false;
  try { const url = new URL(uri); return url.href === uri && !url.username && !url.password && !url.search && !url.hash; }
  catch { return false; }
};
function validArtifact(artifact, action) {
  return artifact && artifact.version === 1 && artifact.sourceActionId === action.id &&
    artifact.privacy === 'private' && revision(artifact.revision) &&
    typeof artifact.observedAt === 'string' && !Number.isNaN(Date.parse(artifact.observedAt)) &&
    (artifact.kind === 'file' && action.name === 'edit_file' && safeFileUri(artifact.uri) &&
      artifact.uri === action.target && artifact.revision === action.expectedRevision ||
      artifact.kind === 'saved_record' && action.name !== 'computer' && !FILE_MUTATIONS.has(action.name) &&
      safeRecordUri(artifact.uri));
}
const copyArtifact = artifact => ({ version: 1, sourceActionId: artifact.sourceActionId, kind: artifact.kind,
  uri: artifact.uri, revision: artifact.revision, observedAt: artifact.observedAt, privacy: 'private' });
// The limits of a saved record (validTaskEvidence). The live record never
// holds more: a path too long to store names no target, and the objective is
// cut where the record is created. A record that cannot be saved fails every
// checkpoint, which refuses every later change in the task.
const MAX_TARGET_CHARS = 4096;
function fileTarget(value, canonicalize = canonicalPath) {
  if (typeof value !== 'string' || !value.length) return null;
  const target = canonicalize(resolveAbsPath(value));
  return target.length <= MAX_TARGET_CHARS ? target : null;
}

// Windows paths are compared in lower case. Keep the file's own name beside
// such a target, only to show it (#1572). Records without it, and readers
// that do not know it (6.4), show the target's name.
const lastPart = path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
function ownName(item) {
  const { fileName, target } = item;
  return typeof fileName === 'string' && typeof target === 'string' && fileName !== lastPart(target) &&
    fileName.toLowerCase() === lastPart(target).toLowerCase() ? { fileName } : null;
}
function namedTarget(value, entry = false) {
  const target = fileTarget(value, entry ? canonicalEntryPath : canonicalPath);
  if (!target || process.platform !== 'win32') return { target };
  const path = resolveAbsPath(value);
  return { target, ...ownName({ target, fileName: entry ? basename(path) : canonicalName(path) }) };
}

// A move renames the entry itself, even when it is a link. Resolve parent
// folders only, so both endpoints keep their identity after the move.
// A writer's receipt names the final file (including a generated suffix).
function actionPaths(name, args, result = {}, pending) {
  if (TRANSFERS.has(name)) {
    const source = fileTarget(result.source ?? args.source, canonicalEntryPath);
    const named = namedTarget(result.destination ?? args.destination, true);
    return source && named.target ? { source, ...named } : { target: null };
  }
  if (name === 'create_artifact' && !result.path && args.type) {
    // Do not choose a new name if the proposed file may now exist.
    if (pending) return { target: pending.target };
    try { return namedTarget(artifactDestination(args).path); }
    catch { return { target: null }; } // A malformed request or inaccessible folder.
  }
  if (FILE_OUTPUTS.has(name)) return namedTarget(result.path ?? args.path);
  if (name === 'edit_document') return namedTarget(result.path ?? args.destination);
  return PATH_TOOLS.has(name) ? namedTarget(args.path ?? args.file_path ?? result.path) : { target: null };
}

// Older receipts for these tools have just the argument digest. Keep it
// alongside the resolved paths so an exact retry can still be recognized
// across an upgrade. Older readers allow operationHash only on null targets.
function actionIdentity(name, args, result, pending) {
  const paths = actionPaths(name, args, result, pending);
  // The name was read before the call ran: a deleted file has none left.
  if (pending && paths.target !== null && pending.target === paths.target) {
    delete paths.fileName;
    Object.assign(paths, ownName(pending));
  }
  if (paths.target !== null && !FILE_OUTPUTS.has(name)) return paths;
  const hash = pending?.requestHash ?? pending?.operationHash ?? operationHash(name, args);
  return paths.target === null ? { ...paths, operationHash: hash } : { ...paths, requestHash: hash };
}

function validFileIdentity(item) {
  return (item.source === undefined || TRANSFERS.has(item.name) && item.target !== null &&
    typeof item.source === 'string' && isAbsolute(item.source) && item.source.length <= MAX_TARGET_CHARS) &&
    (item.requestHash === undefined || FILE_OUTPUTS.has(item.name) && item.target !== null && revision(item.requestHash));
}
const fileIdentityFields = item => ({
  ...ownName(item),
  ...(item.source && { source: item.source }),
  ...(item.requestHash && { requestHash: item.requestHash }),
});
const storedObjective = value => typeof value === 'string' && value.trim() ? value.slice(0, MAX_OBJECTIVE_CHARS) : undefined;
const ACTION_STATES = new Set(['not_executed', 'failed', 'outcome_unknown', 'submitted', 'verified']);

// Only the display history rolls. An older obligation keeps its identity
// until settled, including an unknown effect's retry guard. Bound that
// extra session data separately and refuse a new change before losing one.
// Keep the latest MAX_SUBRECORDS helper records unless more have pending
// work, up to the saved record limit (startChild).
const MAX_ACTIONS = 100;
const MAX_PENDING_ACTIONS = 512;
const MAX_ARCHIVED = 100;
const MAX_SUBRECORDS = 20;
const MAX_SAVED_SUBRECORDS = 64;
const countOf = value => Number.isSafeInteger(value) && value >= 0;

// An unresolved action is one of three kinds:
//   open        it failed, did not run, or its effect is unknown; or it ran
//               and a host check could verify it but has not yet;
//   unchecked   it ran successfully and nothing can verify it (a shell
//               command, memory_save, notify, a custom tool, a delete or
//               move): done, but not independently checked;
// (verified actions are resolved). Only open actions keep a task from
// finishing; unchecked ones never make it Verified.
export const isUnchecked = action => action.state === 'submitted' && !isVerifiable(action);

// A failed or refused action that a later call of the same tool on the same
// target then carried out (a shell script fixed and run again, an edit
// redone) was retried: the record keeps it, but it no longer holds the task
// open. Untargeted tools (run_shell, custom tools) match by tool alone, since
// a corrected command never repeats the failed one's exact text.
const serialOf = action => Number(String(action.id).slice(String(action.id).lastIndexOf(':') + 1));
// Whether `later` was recorded after `action`. Within one record the serial
// says so. Between two records of one task (the task's own and a subagent's)
// the time each result was recorded does: those times never repeat within a
// task (stamp, in createTaskEvidence). Older archives may have the result
// time only on the artifact. A later read proves nothing about write order.
function cameAfter(later, action, sameRecord) {
  if (sameRecord) return serialOf(later) > serialOf(action);
  const at = later.observedAt ?? later.artifact?.observedAt;
  return Date.parse(at) > Date.parse(action.observedAt);
}
const RETRIED_STATES = new Set(['failed', 'not_executed']);
const LATER_SETTLED_STATES = new Set(['submitted', 'verified']);
const canSettle = action => RETRIED_STATES.has(action.state) ||
  (action.state === 'submitted' && Boolean(action.target) && isVerifiable(action));
// These tools multiplex unrelated requests and destinations. For example,
// updating an inbox category cannot settle a denied send. Their receipts
// already carry an operation digest, so no addresses or bodies are needed.
// Keep matching receipts for retired tools in existing work records.
const MATCH_OPERATION = new Set(['graph_request', 'run_remote', 'script_run', 'open_remote_desktop',
  'change_snapshot', 'change_apply', 'change_rollback', 'change_verify', 'memory_save', 'memory_delete']);
function sameOperation(action, later) {
  if (later.name !== action.name) return false;
  if (MATCH_OPERATION.has(action.name) || (FILE_MUTATIONS.has(action.name) && !action.target)) {
    return Boolean(action.operationHash && action.operationHash === (later.operationHash ?? later.requestHash));
  }
  return later.target === action.target &&
    (!TRANSFERS.has(action.name) || Boolean(action.source && action.source === later.source));
}
// archived: the record's verified actions no longer in `actions`. A retry
// that was verified and archived still settles the attempt before it.
export function wasRetried(action, actions, archived = [], sameRecord = true) {
  if (!RETRIED_STATES.has(action.state)) return false;
  if (sameRecord && action.settledBy === 'self') return true;
  if (stillWaiting(action.id)) return false;
  return [...actions, ...archived].some(later => LATER_SETTLED_STATES.has(later.state ?? 'verified') &&
    sameOperation(action, later) && cameAfter(later, action, sameRecord));
}
// An edit that left the file as it was (edit_file answers "unchanged"): the
// call settled, so it still retries a failed attempt, but it wrote nothing.
// It replaces no earlier change, no read verifies it, and it leaves nothing
// to check.
const wroteNothing = action => action.unchanged === true;
// A file change that a later successful change to the same file replaced
// (an edit, then another edit): the file never holds its revision again, so
// no read can verify it. The later change carries the obligation. Archived
// actions were verified.
export function wasSuperseded(action, actions, archived = [], sameRecord = true) {
  if (action.state !== 'submitted' || !FILE_MUTATIONS.has(action.name) || !action.target) return false;
  if (sameRecord && action.settledBy === 'self') return true;
  return [...actions, ...archived].some(later => FILE_MUTATIONS.has(later.name) && later.target === action.target &&
    LATER_SETTLED_STATES.has(later.state ?? 'verified') && !wroteNothing(later) && cameAfter(later, action, sameRecord));
}
// The task's record and its subagents' records: a task is judged by all of
// them. A retry or a replacement counts in whichever of them it was made:
// the task's failed edit is settled by a subagent's later edit of the same
// file, and the other way round.
const recordsOf = evidence => evidence.records?.() ?? [evidence];
const ownUnresolved = record => record.ownUnresolved?.() ?? record.unresolved();
// Both a live record and its saved form keep pending receipts apart from
// the last 100 actions. Exclusions in the older list still guard retries.
export const recordedActions = record => record.pendingActions?.length ? [...record.pendingActions, ...record.actions] : record.actions;
export function unresolvedReceipts(record, excludedIds = record.excludedActionIds) {
  const excluded = new Set(excludedIds);
  return recordedActions(record).filter(item => item.state !== 'verified' && !wroteNothing(item) &&
    !item.excluded && !excluded.has(item.id));
}
const settledIn = (action, record, sameRecord) => {
  if (action.state === 'outcome_unknown') return false;
  if (action.settledBy) return true;
  const actions = recordedActions(record);
  return wasRetried(action, actions, record.archived, sameRecord) || wasSuperseded(action, actions, record.archived, sameRecord);
};
export function openActions(evidence) {
  const records = recordsOf(evidence);
  return records.flatMap(record => ownUnresolved(record).filter(action => !isUnchecked(action) &&
    !records.some(other => settledIn(action, other, other === record))));
}
export const uncheckedActions = evidence => recordsOf(evidence).flatMap(record => ownUnresolved(record).filter(isUnchecked));

export function taskOutcome(evidence) {
  const open = openActions(evidence);
  if (open.some(action => action.state === 'outcome_unknown')) return 'Unknown';
  if (open.some(action => action.state === 'failed' || action.state === 'not_executed')) return 'Blocked';
  if (open.length) return 'Partial';
  if (uncheckedActions(evidence).length) return 'Finished';
  const records = recordsOf(evidence);
  // Older unchecked successes and receipts dropped by earlier versions
  // cannot support a claim that everything was verified.
  if (records.some(record => record.droppedUnresolved?.() > 0)) return 'Finished';
  return records.some(record => record.actions.some(action => action.state === 'verified') || record.snapshot?.().verifiedCount > 0)
    ? 'Verified' : 'Finished';
}

// How a changing call's result ended, in Gizmo's words, from the result
// itself (never from the model's reply): denied, did not run, effect
// unknown, failed with its exit code, or null when it ran.
function resultEnding(result, state) {
  if (state === 'not_executed' && result.approval_status === 'skipped') return 'skipped, nobody to ask';
  if (state === 'not_executed' && result.approval_status === 'blocked') return 'blocked by policy';
  if (state === 'not_executed') return result.denied ? 'denied, nothing ran' : 'did not run';
  if (state === 'outcome_unknown') return 'effect unknown';
  if (state !== 'failed') return null;
  return typeof result.exit_code === 'number' && result.exit_code !== 0 ? `failed (exit ${result.exit_code})` : 'failed';
}

// What an action was, for the user: its tool and target, never its arguments.
// A file is named by its file name; a command by its kind.
export function describeAction(action) {
  const target = typeof action?.target === 'string' ? action.target : '';
  const name = String(action?.name ?? 'action');
  if (name === 'run_shell') return 'a shell command';
  if (FILE_MUTATIONS.has(name) && target) return `${name} on ${ownName(action)?.fileName ?? lastPart(target)}`;
  if (name === 'computer') {
    const place = target.startsWith('window:') ? ` in window ${target.slice(7, 40)}` : target.startsWith('browser:') ? ' in a browser tab'
      : target === 'clipboard' ? ' on the clipboard' : '';
    return `${action.operation ? `computer ${action.operation}` : 'a computer action'}${place}`;
  }
  return name;
}

// "a, b and 2 more": at most `limit` descriptions.
export function describeActions(actions, limit = 3) {
  const names = actions.slice(0, limit).map(describeAction);
  const more = actions.length - names.length;
  if (more > 0) return `${names.join(', ')} and ${more} more`;
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? '';
}

// Count the rolling archive once. A denial is reported separately and is
// never an attempted change. Receipts from helpers belong to this task too.
export function taskActionCounts(task) {
  let attempted = 0, verified = 0;
  function visit(record) {
    const archived = record.verifiedCount ?? record.archived?.length ?? 0;
    verified += archived;
    attempted += archived;
    for (const action of recordedActions(record)) {
      if (action.state === 'not_executed' || action.excluded || record.excludedActionIds?.includes(action.id)) continue;
      attempted++;
      if (action.state === 'verified') verified++;
    }
    for (const helper of record.subrecords ?? []) visit(helper);
  }
  visit(task);
  return { attempted, verified };
}

// Report only host IDs/states. Targets, revisions and predicates remain in the
// private session record, never in notifications or run-log summaries.
export function taskReceiptReport(task) {
  const verified = [...(task.archived ?? []).map(item => item.id),
    ...task.actions.filter(item => item.state === 'verified').map(item => item.id)];
  const unresolved = unresolvedReceipts(task);
  const legacy = (task.verifiedCount ?? 0) - (task.archived?.length ?? 0);
  const dropped = task.droppedUnresolved ?? 0;
  const own = `task ${task.taskId}; verified ${verified.length + Math.max(0, legacy)}${verified.length ? ` [verified ${verified.join(', ')}]` : ''}` +
    `${legacy > 0 ? ` (${legacy} older receipts no longer listed)` : ''}; ` +
    `unresolved ${unresolved.length ? unresolved.slice(0, MAX_ACTIONS).map(item => `${item.id} (${item.state})`).join(', ') : 'none'}` +
    `${unresolved.length > MAX_ACTIONS ? ` and ${unresolved.length - MAX_ACTIONS} more` : ''}` +
    `${dropped > 0 ? ` (${dropped} older unresolved receipts dropped)` : ''}`;
  return [own, ...(task.subrecords ?? []).map(record => `subagent ${taskReceiptReport(record)}`)].join(' | ');
}

// Fail closed on malformed or future records. Sessions keep only bounded,
// host-authored metadata, never tool arguments or file contents.
export function validTaskEvidence(value) {
  if (!value || value.version !== 1 || typeof value.taskId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(value.taskId) ||
      !Array.isArray(value.actions) || value.actions.length > MAX_ACTIONS || !Array.isArray(value.observations) || value.observations.length > 100 ||
      (value.pendingActions !== undefined && (!Array.isArray(value.pendingActions) || value.pendingActions.length > MAX_PENDING_ACTIONS ||
        !countOf(value.nextSerial)))) return null;
  const actions = [];
  // Check both lists together so neither can reuse a live or archived id.
  for (const action of [...value.actions, ...(value.pendingActions ?? [])]) {
    const pending = actions.length >= value.actions.length;
    if (!action || typeof action.id !== 'string' || !action.id.startsWith(`${value.taskId}:`) ||
        typeof action.name !== 'string' || !/^[a-zA-Z0-9_]{1,64}$/.test(action.name) ||
        !ACTION_STATES.has(action.state) || (action.target !== null && (typeof action.target !== 'string' || action.target.length > MAX_TARGET_CHARS)) ||
        (action.expectedRevision !== null && !revision(action.expectedRevision)) || typeof action.observedAt !== 'string' ||
        (action.expectedPredicateHash !== undefined && (!revision(action.expectedPredicateHash) || action.name !== 'computer' ||
          !action.target?.startsWith('window:') || typeof action.operation !== 'string' || action.operation.length > 64)) ||
        !validFileIdentity(action) || (action.operationHash !== undefined && (!revision(action.operationHash) || action.target !== null)) ||
        (action.inspectionHash !== undefined && (!revision(action.inspectionHash) || action.target !== null || action.state !== 'outcome_unknown')) ||
        (action.settledBy !== undefined && (pending || !canSettle(action) ||
          (action.settledBy !== 'self' && action.settledBy !== 'other'))) ||
        (action.unchanged !== undefined && (action.unchanged !== true || action.name !== 'edit_file' ||
          action.state !== 'submitted' || action.expectedRevision !== null)) ||
        (action.inspectedAt !== undefined && (action.state !== 'outcome_unknown' || typeof action.inspectedAt !== 'string' ||
          action.inspectedAt.length > 40 || Number.isNaN(Date.parse(action.inspectedAt)))) ||
        (pending && (!/^[1-9]\d{0,15}$/.test(action.id.slice(value.taskId.length + 1)) ||
          action.state === 'verified' || isUnchecked(action) || action.artifact !== undefined ||
          action.observedAt.length > 40 || Number.isNaN(Date.parse(action.observedAt)) ||
          (action.excluded !== undefined && (action.excluded !== true || action.state !== 'outcome_unknown' || action.inspectedAt)))) ||
        (action.artifact !== undefined && (action.state !== 'submitted' && action.state !== 'verified' ||
          !validArtifact(action.artifact, action) || action.artifact.observedAt !== action.observedAt))) return null;
    actions.push({ id: action.id, name: action.name, target: action.target, state: action.state,
      expectedRevision: action.expectedRevision, observedAt: action.observedAt, ...fileIdentityFields(action),
      ...(action.state === 'not_executed' && approvalStatuses.has(action.approvalStatus) && { approvalStatus: action.approvalStatus }),
      ...(action.expectedPredicateHash ? { expectedPredicateHash: action.expectedPredicateHash, operation: action.operation } : {}),
      ...(action.operationHash ? { operationHash: action.operationHash } : {}),
      ...(action.inspectionHash ? { inspectionHash: action.inspectionHash } : {}),
      ...(action.inspectedAt ? { inspectedAt: action.inspectedAt } : {}),
      ...(action.settledBy && { settledBy: action.settledBy }),
      ...(pending && action.excluded && { excluded: true }),
      ...(action.unchanged ? { unchanged: true } : {}),
      ...(action.artifact ? { artifact: copyArtifact(action.artifact) } : {}),
      ...(action.state === 'verified' && action.verification ? { verification: action.verification } : {}) });
  }
  // Verification claims must never be accepted from malformed provenance.
  if (actions.some(action => action.state === 'verified' && (action.name === 'computer'
    ? !action.expectedPredicateHash || action.verification?.predicate !== 'cua_verify_state' ||
      action.verification.observation?.kind !== 'computer_verified' ||
      action.verification.observation?.actionId !== action.id ||
      action.verification.observation?.target !== action.target ||
      action.verification.observation?.predicateHash !== action.expectedPredicateHash
    : !FILE_MUTATIONS.has(action.name) || !action.expectedRevision || !action.verification ||
      action.verification.predicate !== 'revision_equal' || action.verification.observation?.target !== action.target ||
      action.verification.observation?.revision !== action.expectedRevision))) return null;
  const observations = value.observations.filter(item => item && (item.target === null || typeof item.target === 'string' && item.target.length <= MAX_TARGET_CHARS) &&
    (item.revision === null || revision(item.revision)) && typeof item.observedAt === 'string' &&
    (item.kind === undefined || (item.kind === 'computer_state' && item.revision === null &&
      (item.actionId === null || typeof item.actionId === 'string' && actions.some(action =>
        action.id === item.actionId && action.name === 'computer' && action.target === item.target))) ||
      (item.kind === 'computer_verified' && item.revision === null && revision(item.predicateHash) &&
        actions.some(action => action.id === item.actionId && action.name === 'computer' &&
          action.target === item.target && action.expectedPredicateHash === item.predicateHash)))).map(item =>
    ({ target: item.target, revision: item.revision, observedAt: item.observedAt,
      ...(item.kind ? { kind: item.kind, actionId: item.actionId } : {}),
      ...(item.kind === 'computer_verified' ? { predicateHash: item.predicateHash } : {}) }));
  if (observations.length !== value.observations.length) return null;
  if (actions.some(action => action.state === 'verified' && !observations.some(observation =>
    observation.target === action.target && observation.observedAt === action.verification.observation.observedAt &&
    observation.observedAt >= action.observedAt && (action.name === 'computer'
      ? observation.kind === 'computer_verified' && observation.actionId === action.id &&
        observation.predicateHash === action.expectedPredicateHash
      : observation.revision === action.expectedRevision)))) return null;
  const nextSerial = value.nextSerial ?? actions.length;
  const verifiedCount = value.verifiedCount ?? 0;
  const archived = value.archived ?? [];
  if (!Array.isArray(archived) || archived.length > MAX_ARCHIVED || archived.some(item =>
    !item || typeof item.id !== 'string' || !/^\d+$/.test(item.id.slice(value.taskId.length + 1)) ||
    !item.id.startsWith(`${value.taskId}:`) || Number(item.id.slice(value.taskId.length + 1)) > nextSerial ||
    !['revision_equal', 'cua_verify_state'].includes(item.predicate) ||
    typeof item.name !== 'string' || !/^[a-zA-Z0-9_]{1,64}$/.test(item.name) ||
    (item.target !== null && (typeof item.target !== 'string' || item.target.length > MAX_TARGET_CHARS)) ||
    !validFileIdentity(item) || typeof item.verifiedAt !== 'string' ||
    (item.observedAt !== undefined && (typeof item.observedAt !== 'string' || item.observedAt.length > 40 ||
      !(Date.parse(item.observedAt) <= Date.parse(item.verifiedAt)) ||
      (item.artifact && item.artifact.observedAt !== item.observedAt))) ||
    (item.predicate === 'revision_equal' ? !FILE_MUTATIONS.has(item.name) || !revision(item.expectedRevision)
      : item.name !== 'computer' || !item.target?.startsWith('window:') || !revision(item.expectedPredicateHash)) ||
    (item.artifact !== undefined && (!validArtifact(item.artifact, { ...item, expectedRevision: item.expectedRevision }) ||
      item.artifact.observedAt > item.verifiedAt))) ||
    new Set(archived.map(item => item.id)).size !== archived.length ||
    archived.some(item => actions.some(action => action.id === item.id)) || archived.length > verifiedCount) return null;
  if (!Number.isSafeInteger(nextSerial) || nextSerial < actions.length ||
      !Number.isSafeInteger(verifiedCount) || verifiedCount < 0 ||
      actions.some(action => !/^\d+$/.test(action.id.slice(value.taskId.length + 1)) ||
        Number(action.id.slice(value.taskId.length + 1)) > nextSerial) ||
      new Set(actions.map(action => action.id)).size !== actions.length) return null;
  const pendingActions = actions.splice(value.actions.length);
  const objective = value.objective;
  const excludedActionIds = value.excludedActionIds ?? [];
  if (objective !== undefined && (typeof objective !== 'string' || !objective.trim() || objective.length > MAX_OBJECTIVE_CHARS) ||
      !Array.isArray(excludedActionIds) || excludedActionIds.length > MAX_ACTIONS ||
      new Set(excludedActionIds).size !== excludedActionIds.length ||
      excludedActionIds.some(id => typeof id !== 'string' || !actions.some(action => action.id === id))) return null;
  const droppedUnresolved = value.droppedUnresolved ?? 0;
  const nextChild = value.nextChild ?? 0;
  if (!countOf(droppedUnresolved) || !countOf(nextChild)) return null;
  // Subagent records: one level deep, each a valid record of its own.
  let subrecords;
  if (value.subrecords !== undefined) {
    if (!Array.isArray(value.subrecords) || value.subrecords.length > MAX_SAVED_SUBRECORDS ||
        value.subrecords.some(item => item?.subrecords !== undefined)) return null;
    subrecords = value.subrecords.map(validTaskEvidence);
    const ids = subrecords.map(item => item?.taskId);
    if (subrecords.some(item => !item) || ids.includes(value.taskId) || new Set(ids).size !== ids.length ||
        nextChild < subrecords.length) return null;
  }
  if (value.denials !== undefined && (!Array.isArray(value.denials) || value.denials.length > MAX_DENIALS || !value.denials.every(revision))) return null;
  const last = value.lastRefusal;
  if (last !== undefined && (!Array.isArray(last) || last.length > MAX_DENIALS || !last.every(key => value.denials?.includes(key)))) return null;
  return { version: 1, taskId: value.taskId, actions, observations,
    ...(pendingActions.length && { pendingActions }),
    ...(value.denials?.length && { denials: [...value.denials] }),
    ...(value.lastRefusal && { lastRefusal: [...value.lastRefusal] }),
    ...(value.lastRefusal?.length && value.learningRefusal === true && { learningRefusal: true }),
    ...(value.denials?.length && value.knowledgeHeld === true && { knowledgeHeld: true }),
    ...(value.archived !== undefined ? { archived: archived.map(item => ({ id: item.id, name: item.name, target: item.target,
      ...(item.observedAt && { observedAt: item.observedAt }),
      verifiedAt: item.verifiedAt, predicate: item.predicate, ...fileIdentityFields(item),
      ...(item.artifact ? { artifact: copyArtifact(item.artifact) } : {}),
      ...(item.predicate === 'revision_equal' ? { expectedRevision: item.expectedRevision } : { expectedPredicateHash: item.expectedPredicateHash }) })) } : {}),
    ...(objective !== undefined ? { objective } : {}),
    ...(value.excludedActionIds !== undefined ? { excludedActionIds } : {}),
    ...(value.nextSerial !== undefined ? { nextSerial } : {}),
    ...(value.verifiedCount !== undefined ? { verifiedCount } : {}),
    ...(value.droppedUnresolved !== undefined ? { droppedUnresolved } : {}),
    ...(value.nextChild !== undefined ? { nextChild } : {}),
    ...(subrecords !== undefined ? { subrecords } : {}) };
}

// Host-authored observations never inherit a model's assertion of completion.
// family: the task's record and its subagents' records (startChild). Each
// keeps its own actions; a look at a target is noted in all of them, and an
// action whose effect is unknown (or still running) in any of them holds back
// the same change everywhere.
// A saved record's file targets in today's canonical spelling: one saved
// before the data folder moved names it by its old real path (#765).
// Every copy of a target maps the same way, so what the record ties together
// stays tied.
function withCurrentTargets(record) {
  if (!record) return record;
  const map = (target) => {
    const next = currentCanonicalPath(target);
    return typeof next === 'string' && next.length <= MAX_TARGET_CHARS ? next : target;
  };
  const retarget = (item) => ({ ...item, target: map(item.target),
    ...(item.source && { source: map(item.source) }),
    ...(item.verification?.observation ? { verification: { ...item.verification, observation: { ...item.verification.observation, target: map(item.verification.observation.target) } } } : {}) });
  return { ...record, actions: record.actions.map(retarget), observations: record.observations.map(retarget),
    ...(record.pendingActions && { pendingActions: record.pendingActions.map(retarget) }),
    ...(record.archived ? { archived: record.archived.map(retarget) } : {}) };
}

export function createTaskEvidence(taskId, saved = null, objective = undefined, family = null) {
  const restored = withCurrentTargets(validTaskEvidence(saved));
  const own = restored?.taskId === taskId ? restored : null;
  const actions = own ? own.actions : [];
  const pendingActions = own?.pendingActions ?? [];
  const observations = own ? own.observations : [];
  let serial = own?.nextSerial ?? actions.length;
  let verifiedCount = own?.verifiedCount ?? 0;
  let droppedUnresolved = own?.droppedUnresolved ?? 0;
  const archived = own?.archived ?? [];
  const taskObjective = own?.objective ?? storedObjective(objective);
  const excludedActionIds = own?.excludedActionIds ?? [];
  const isRoot = family === null;
  const denials = new Set(own?.denials);
  // One prompt can cover multiple targets. "Ask me again" refers to that
  // decision, never to all the other refusals in a long-running task.
  let lastRefusal = own?.lastRefusal ?? (denials.size === 1 ? [...denials] : []);
  // This bit restricts replacement drafts during a retry. It cannot
  // grant access, and needs no operation, name or content in the session.
  let learningRefusal = own?.learningRefusal === true;
  // The last prompt can change. A later file decision must not reopen a
  // knowledge write under a different name or with a rewritten body.
  let knowledgeHeld = learningRefusal || own?.knowledgeHeld === true;
  family ??= { children: [], live: new Set(), nextChild: own?.nextChild ?? 0, clock: 0 };
  // Resume after the last result in every record. A rapid restart can
  // otherwise give a retry the same timestamp as the worker's failure.
  if (own) for (const item of [...pendingActions, ...actions, ...observations, ...archived]) {
    const at = item.verifiedAt ?? item.observedAt;
    const time = Date.parse(at);
    if (time > family.clock && /^\d{4}-/.test(at)) family.clock = time;
  }
  const familyRecords = () => [family.root, ...family.children];
  // The time a result is recorded. Never the same twice within one task, so
  // results in different records of it can be put in order (cameAfter).
  const stamp = () => new Date(family.clock = Math.max(Date.now(), family.clock + 1)).toISOString();
  // What the host saw of each action's call, for the turn context's list of
  // unresolved steps (src/agent/unresolved-steps.js): the call's id and how
  // its result ended. Kept in memory only, never in the saved record, so a
  // record restored from a checkpoint lists its actions without them.
  const callNotes = new Map();
  function compact(list = actions) {
    // Retain unresolved obligations, not unbounded completed history. A count
    // records retired verified receipts without pretending they can be replayed.
    for (let i = list.length - 1; i >= 0; i--) {
      const action = list[i];
      if (action.state === 'verified' && !excludedActionIds.includes(action.id) && observations.some(observation =>
        observation.target === action.target && observation.observedAt === action.verification?.observation?.observedAt &&
        (action.name === 'computer' ? observation.kind === 'computer_verified' && observation.actionId === action.id
          : observation.revision === action.expectedRevision))) {
        list.splice(i, 1);
        archived.push({ id: action.id, name: action.name, target: action.target, ...fileIdentityFields(action),
          observedAt: action.observedAt, verifiedAt: action.verification.observation.observedAt, predicate: action.verification.predicate,
          ...(action.artifact ? { artifact: action.artifact } : {}),
          ...(action.name === 'computer' ? { expectedPredicateHash: action.expectedPredicateHash }
            : { expectedRevision: action.expectedRevision }) });
        verifiedCount++;
      }
    }
    archived.sort((a, b) => Number(a.id.slice(taskId.length + 1)) - Number(b.id.slice(taskId.length + 1)));
    // The archive rolls too; verifiedCount still counts what it let go.
    if (archived.length > MAX_ARCHIVED) retainSettlements(archived.splice(0, archived.length - MAX_ARCHIVED));
    pruneObservations();
  }
  // Observations nothing retained refers to any more.
  function pruneObservations() {
    const referenced = new Set(actions.filter(action => action.state === 'verified').map(action => action.verification?.observation?.observedAt));
    for (let i = observations.length - 1; i >= 0; i--) if (observations[i].kind !== 'computer_state' && !referenced.has(observations[i].observedAt)) observations.splice(i, 1);
    // A plain screen state outlives the action it followed: once that action
    // is archived the reference names nothing in `actions`, and a saved record
    // with a dangling reference is refused whole (validTaskEvidence).
    const retained = new Set(actions.map(action => action.id));
    for (const observation of observations) {
      if (observation.kind === 'computer_state' && observation.actionId !== null && !retained.has(observation.actionId)) observation.actionId = null;
    }
  }
  // Removing an unknown from scope stops counting it toward completion.
  // Until inspection it still guards the same operation against a retry.
  function needsRetention(action) {
    if (action.state === 'outcome_unknown' && !action.inspectedAt) return true;
    return action.state !== 'verified' && !isUnchecked(action) && !excludedActionIds.includes(action.id) &&
      !familyRecords().some(record => settledIn(action, record, record === ledger));
  }
  // Make room before dispatch. A running call stays in the recent list
  // until it returns. If the separate list is full we can still rotate
  // completed work, but must never evict a pending receipt to make room.
  function reserve() {
    if (actions.length < MAX_ACTIONS) return;
    compact();
    while (actions.length >= MAX_ACTIONS) {
      const oldest = actions.findIndex(action => !busy(action.id) && (pendingActions.length < MAX_PENDING_ACTIONS || !needsRetention(action)));
      if (oldest < 0) throw new Error('Task evidence capacity reached: resolve the earlier changes before starting another. Nothing more was dispatched.');
      drop(oldest);
    }
    pruneObservations();
  }
  function drop(index) {
    const action = actions[index];
    if (LATER_SETTLED_STATES.has(action.state)) retainSettlements([action]);
    const excluded = excludedActionIds.indexOf(action.id);
    if (needsRetention(action)) {
      // Keep only the receipt. The artifact repeats the path and revision,
      // and the per-call display note belongs to the recent history.
      const { artifact: _artifact, ...receipt } = action;
      if (excluded >= 0) receipt.excluded = true;
      pendingActions.push(receipt);
    } else if (action.state === 'verified') verifiedCount++;
    else if (excluded < 0 && isUnchecked(action) && !wroteNothing(action)) droppedUnresolved++;
    actions.splice(index, 1);
    if (excluded >= 0) excludedActionIds.splice(excluded, 1);
    callNotes.delete(action.id);
  }
  // Before a successful call leaves the history, remember what it settled.
  // Keep each attempt's original result for the history. A helper's report
  // can credit only its own retries, even when another record settled it.
  function retainSettlements(retiring, owner = ledger) {
    if (!retiring.length) return;
    for (const record of familyRecords()) {
      const same = record === owner;
      for (const action of record.actions) {
        if (!canSettle(action) || action.settledBy === 'self') continue;
        if (wasRetried(action, retiring, [], same) || wasSuperseded(action, retiring, [], same)) {
          action.settledBy = same ? 'self' : 'other';
        }
      }
    }
  }
  // A successful retry or replacement in any frame settles the earlier
  // obligation permanently, even after the retry itself rolls out.
  function settlePending(action) {
    const later = [action];
    for (const record of familyRecords()) {
      const pending = record.pendingActions;
      for (let i = pending.length - 1; i >= 0; i--) {
        if (wasRetried(pending[i], later, [], record === ledger) ||
            wasSuperseded(pending[i], later, [], record === ledger)) pending.splice(i, 1);
      }
    }
  }
  // The saved record holds at most 100 observations: plain screen states go
  // first, then observations no retained verification refers to.
  function trimObservations() {
    while (observations.length > 100) {
      const firstComputer = observations.findIndex(item => item.kind === 'computer_state');
      if (firstComputer < 0) { compact(); break; }
      observations.splice(firstComputer, 1);
    }
  }
  // "Inspect, then retry": a successful look at an unknown action's target is
  // noted on the action, and unknownFor then lets a matching call through.
  // The receipt stays outcome_unknown: looking proves nothing about the effect.
  // A look taken while the call is still running (begun here, result not yet
  // recorded) says nothing about its result and is not noted.
  const inFlight = new Set();
  // Calls dispatched whose handler has not returned yet (untilReturned). A
  // call that was stopped or ran past its deadline is recorded as unknown at
  // once, but a tool that ignores the stop can still be working: until it
  // returns it counts as running, so a look taken meanwhile does not release
  // it and the same change is not sent a second time beside it. Kept in
  // memory only: a restarted Gizmo has no handler left running.
  const unreturned = new Set();
  const busy = id => inFlight.has(id) || unreturned.has(id);
  function noteInspection(inspects, observedAt) {
    for (const action of recordedActions(ledger)) {
      if (action.state === 'outcome_unknown' && !action.inspectedAt && !busy(action.id) && inspects(action)) action.inspectedAt = observedAt;
    }
    for (let i = pendingActions.length - 1; i >= 0; i--) {
      if (pendingActions[i].excluded && pendingActions[i].inspectedAt) pendingActions.splice(i, 1);
    }
  }
  // A current value can attest only the latest eligible write to a target.
  // It cannot prove that earlier writes ever took effect.
  // A refusal never reached the file. An uncertain write still might have.
  // Only observations linked to a retained verification are persisted.
  function attest(target, observedRevision, observedAt) {
    const action = recordedActions(ledger).findLast(item => item.target === target &&
      item.state !== 'not_executed' && !wroteNothing(item));
    if (action?.state !== 'submitted' || action.settledBy || action.expectedRevision !== observedRevision) return;
    const observation = { target, revision: observedRevision, observedAt };
    action.state = 'verified';
    action.verification = { observation, predicate: 'revision_equal' };
    observations.push(observation);
    if (pendingActions.includes(action)) compact(pendingActions);
    else trimObservations();
  }
  const ledger = {
    taskId,
    denials,
    get learningRefusal() { return learningRefusal; },
    get knowledgeHeld() { return knowledgeHeld; },
    recordRefusal(keys, name) {
      for (const key of keys) if (denials.size < MAX_DENIALS) denials.add(key);
      lastRefusal = [...new Set(keys)].filter(key => denials.has(key));
      learningRefusal = lastRefusal.length > 0 && isKnowledgeWrite(name);
      knowledgeHeld ||= learningRefusal;
    },
    refusedProposal() { return new Set(lastRefusal); },
    // The user was asked again and said yes: the usual rules apply from here.
    withdrawRefusal(keys) {
      for (const key of keys) denials.delete(key);
      lastRefusal = lastRefusal.filter(key => denials.has(key));
    },
    objective: taskObjective,
    actions,
    pendingActions,
    observations,
    archived,
    snapshot() {
      if (actions.length > 90) compact();
      return { version: 1, taskId, actions, observations, archived, nextSerial: serial, verifiedCount,
        ...(pendingActions.length && { pendingActions: pendingActions.map(item => ({ ...item })) }),
        ...(denials.size && { denials: [...denials] }),
        ...(denials.size && { lastRefusal: [...lastRefusal] }),
        ...(learningRefusal && { learningRefusal }),
        ...(knowledgeHeld && !learningRefusal && { knowledgeHeld }),
        ...(taskObjective !== undefined ? { objective: taskObjective } : {}), excludedActionIds: [...excludedActionIds],
        ...(droppedUnresolved ? { droppedUnresolved } : {}),
        ...(isRoot && family.nextChild ? { nextChild: family.nextChild, subrecords: family.children.map(child => child.snapshot()) } : {}) };
    },
    // This record and, for the task's own record, its subagents' records.
    records() { return isRoot ? familyRecords() : [ledger]; },
    droppedUnresolved() { return droppedUnresolved; },
    // A helper can close while a timed-out call is still working. Keep its
    // record for duplicate checks and recovery until the handler returns
    // and its outstanding changes have been reconciled.
    hasPendingCalls() { return inFlight.size > 0 || unreturned.size > 0; },
    canRetire() { return !ledger.hasPendingCalls() && !pendingActions.length && !actions.some(needsRetention); },
    startChild() {
      if (!isRoot) return family.root.startChild();
      for (let i = 0; family.children.length >= MAX_SUBRECORDS && i < family.children.length;) {
        const old = family.children[i];
        if (family.live.has(old) || !old.canRetire()) { i++; continue; }
        family.children.splice(i, 1);
        retainSettlements([...old.actions, ...old.archived], old);
        droppedUnresolved += old.ownUnresolved().filter(isUnchecked).length + old.droppedUnresolved();
        verifiedCount += old.snapshot().verifiedCount + old.actions.filter(action => action.state === 'verified').length;
      }
      if (family.children.length >= MAX_SAVED_SUBRECORDS) {
        throw new Error('Task evidence capacity reached: resolve the earlier changes before starting another subagent.');
      }
      const child = createTaskEvidence(`${taskId.slice(0, 50)}-s${++family.nextChild}`, null, undefined, family);
      family.children.push(child);
      family.live.add(child);
      return child;
    },
    // The subagent run this record belongs to has ended.
    close() { family.live.delete(ledger); },
    exclude(actionId) {
      const index = pendingActions.findIndex(item => item.id === actionId);
      if (index >= 0) {
        const action = pendingActions[index];
        if (action.excluded) return false;
        if (action.state === 'outcome_unknown' && !action.inspectedAt) pendingActions[index] = { ...action, excluded: true };
        else pendingActions.splice(index, 1);
        return true;
      }
      const action = actions.find(item => item.id === actionId);
      if (!action) return isRoot && family.children.some(child => child.exclude(actionId));
      if (action.state === 'verified' || excludedActionIds.includes(actionId)) return false;
      excludedActionIds.push(actionId);
      return true;
    },
    begin(name, args = {}, inspectionKey = null) {
      reserve();
      const action = { id: `${taskId}:${++serial}`, name, ...actionIdentity(name, args),
        state: 'outcome_unknown', expectedRevision: null, observedAt: stamp() };
      const key = inspectionHash(inspectionKey);
      if (action.target === null && key) action.inspectionHash = key;
      actions.push(action);
      inFlight.add(action.id);
      return action;
    },
    // A look, recorded in every record of the task: a subagent's read can
    // verify the task's change, and the other way round.
    observe(name, args = {}, result = {}, observedAt = stamp(), inspected = null) {
      {
        const state = toolResultState(result, { name, args });
        const observed = state === 'submitted' && result.complete !== false;
        const absent = state === 'failed' && result.complete !== false && confirmsAbsence(result);
        if (FILE_OBSERVATIONS.has(name) && (observed || absent)) {
          const path = args.filename ?? args.path ?? args.file_path;
          const target = fileTarget(path);
          let entry;
          if (target) noteInspection(item => TRANSFERS.has(item.name)
            ? item.target !== null && item.target === (entry ??= fileTarget(path, canonicalEntryPath))
            : FILE_MUTATIONS.has(item.name) && item.target === target, observedAt);
        }
        // A feature can identify the resource a call acted on. A read of
        // something unrelated then leaves the retry block in place.
        if (observed && !BOOKKEEPING_TOOLS.has(name)) {
          noteInspection(item => item.target === null && (!item.inspectionHash || item.inspectionHash === inspected), observedAt);
        }
        if (FILE_OBSERVATIONS.has(name) && observed) {
          const target = fileTarget(args.filename ?? args.path ?? args.file_path);
          const observedRevision = revision(result.revision);
          if (target && observedRevision) attest(target, observedRevision, observedAt);
        }
        return null;
      }
    },
    // Gizmo's own look at a file it wrote (src/agent/written-files.js). Unlike
    // a read by the model it releases no unknown effect for a retry.
    attestRevision(target, observedRevision) {
      const observedAt = stamp();
      if (revision(observedRevision)) for (const record of familyRecords()) record.attestOwn(target, observedRevision, observedAt);
    },
    attestOwn: attest,
    // A failed attempt whose work was then done another way.
    settle(actionId) {
      if (!ledger.ownsAction(actionId) && !pendingActions.some(action => action.id === actionId)) {
        return isRoot && family.children.some(child => child.settle(actionId));
      }
      const waiting = pendingActions.findIndex(action => action.id === actionId);
      if (waiting >= 0) pendingActions.splice(waiting, 1);
      else {
        const action = actions.find(item => item.id === actionId);
        if (!RETRIED_STATES.has(action.state)) return false;
        action.settledBy = 'self';
      }
      return true;
    },
    // callId: the model's id of the call, when it has one (callNotes).
    record(name, args = {}, result = {}, effect = 'read-only', actionId = null, callId = null, inspectionKey = null) {
      const observedAt = stamp();
      if (effect === 'read-only') {
        const inspected = inspectionHash(inspectionKey);
        for (const record of familyRecords()) record.observe(name, args, result, observedAt, inspected);
        return null;
      }
      const state = toolResultState(result);
      const existing = actionId ? actions.find(item => item.id === actionId && item.name === name) : null;
      if (!existing) reserve();
      const action = existing ?? { id: `${taskId}:${++serial}` };
      const identity = actionIdentity(name, args, result, existing);
      const { target } = identity;
      delete action.source;
      delete action.fileName;
      delete action.requestHash;
      delete action.operationHash;
      Object.assign(action, { name, ...identity, state, expectedRevision: revision(result.revision), observedAt });
      if (state === 'not_executed' && approvalStatuses.has(result.approval_status)) action.approvalStatus = result.approval_status;
      delete action.artifact;
      // Only an unknown action carries an inspection mark (validTaskEvidence).
      delete action.inspectedAt;
      if (state !== 'outcome_unknown' || target !== null) delete action.inspectionHash;
      else if (!action.inspectionHash && inspectionKey) action.inspectionHash = inspectionHash(inspectionKey);
      if (name === 'edit_file' && state === 'submitted' && result.action === 'unchanged' && !action.expectedRevision) action.unchanged = true;
      inFlight.delete(action.id);
      if (state === 'submitted') {
        const candidate = name === 'edit_file' && target && revision(result.revision)
          ? { version: 1, sourceActionId: action.id, kind: 'file', uri: target,
            revision: result.revision, observedAt, privacy: 'private' }
          : result.artifact?.kind === 'saved_record' ? {
            version: 1, sourceActionId: action.id, kind: 'saved_record', uri: result.artifact.uri,
            revision: result.artifact.revision, observedAt, privacy: 'private' } : null;
        if (candidate && validArtifact(candidate, action)) action.artifact = candidate;
      }
      if (!existing) actions.push(action);
      if (state === 'submitted') settlePending(action);
      callNotes.set(action.id, { callId: typeof callId === 'string' ? callId.slice(0, 64) : null, ending: resultEnding(result, state) });
      return action;
    },
    // What the host saw of an action's call (callNotes), in any record of
    // the task; null for one restored from a saved record.
    callNote(actionId) {
      for (const record of familyRecords()) {
        const note = record.ownCallNote(actionId);
        if (note) return note;
      }
      return null;
    },
    ownCallNote(actionId) { return callNotes.get(actionId) ?? null; },
    ownUnresolved() { return unresolvedReceipts(ledger, excludedActionIds); },
    unresolved() { return ledger.records().flatMap(record => record.ownUnresolved()); },
    // An earlier matching action, in any record of the task, whose effect is
    // unknown. One still running (another subagent's call in flight) is not
    // unknown: see runningFor.
    unknownFor(name, args = {}) {
      return firstMatch(record => record.matchingOwn(name, args, 'unknown'));
    },
    // A matching action begun and not yet recorded: the same change running
    // now in a parallel subagent.
    runningFor(name, args = {}) {
      return firstMatch(record => record.matchingOwn(name, args, 'running'));
    },
    matchingOwn(name, args, kind) {
      return matching(name, args, kind === 'running' ? action => busy(action.id)
        : action => !busy(action.id) && !action.inspectedAt);
    },
    // The handler of an action's call has been started: until `call`
    // settles, the action counts as running in whichever record of the task
    // holds it (unreturned), even once its result was recorded.
    untilReturned(actionId, call) {
      const record = familyRecords().find(item => item.ownsAction(actionId));
      if (!record || !call || typeof call.then !== 'function') return false;
      record.holdUntil(actionId, call);
      return true;
    },
    ownsAction(actionId) { return actions.some(action => action.id === actionId); },
    holdUntil(actionId, call) {
      unreturned.add(actionId);
      const release = () => { unreturned.delete(actionId); };
      Promise.resolve(call).then(release, release);
    },
    // An action whose result is recorded although its call has not returned:
    // it was stopped, or ran past its deadline, and the tool kept working.
    stillReturning(actionId) {
      return familyRecords().some(record => record.ownStillReturning(actionId));
    },
    ownStillReturning(actionId) { return unreturned.has(actionId) && !inFlight.has(actionId); },
    // An action begun for a call that was then refused before dispatch (a
    // feature's bind hook): the call stays out of the record.
    discard(actionId) {
      if (!inFlight.delete(actionId)) return false;
      const index = actions.findIndex(action => action.id === actionId);
      if (index >= 0 && actions[index].state === 'outcome_unknown') actions.splice(index, 1);
      return true;
    },
  };
  if (isRoot) {
    family.root = ledger;
    for (const saved of own?.subrecords ?? []) family.children.push(createTaskEvidence(saved.taskId, saved, undefined, family));
  }
  return ledger;
  function firstMatch(find) {
    for (const record of familyRecords()) {
      const found = find(record);
      if (found) return found;
    }
    return null;
  }
  function matching(name, args, accept) {
    let paths, hash;
    return recordedActions(ledger).find(action => {
      if (action.state !== 'outcome_unknown' || action.name !== name || !accept(action)) return false;
      // A legacy unknown without a target or digest still blocks by name.
      if (action.target === null) return !action.operationHash || action.operationHash === (hash ??= operationHash(name, args));
      // If the first save happened, an automatic name may now get a suffix.
      if (name === 'create_artifact' && action.requestHash === (hash ??= operationHash(name, args))) return true;
      paths ??= actionPaths(name, args);
      return action.target === paths.target && (!action.source || action.source === paths.source);
    }) ?? null;
  }
}
