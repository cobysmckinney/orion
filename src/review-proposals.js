// An unattended run can leave a *reference* to one proposed change.
// Nothing in this store is a tool request. Reconstruct an eligible creation
// from the original action receipt, only after binding it back to
// the same job, user, machine, workspace, directory and saved run.
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, lstatSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { SCHEDULE_RUNS_DIR } from './constants.js';
import { defineStore, jsonObjectParser } from './core/store.js';
import { isBotId, isBotJob, ownerOf } from './bot-tasks.js';
import { botKnowledge } from './bot-knowledge.js';
import { plainLine } from './approval-wording.js';
import { decideApproval, loadApprovalRules } from './approvals.js';
import { machinePolicy, readMachinePolicy, toolDisabled } from './machine-policy.js';
import { canonicalPath, describeProtection, resolveAbsPath } from './paths.js';
import { workspaceDirectory } from './workspace.js';
import { findJob, jobRunMode } from './schedule.js';
import { listRunStems, readRun, runStem, runStartedOf, RUNS_KEPT_PER_JOB } from './run-records.js';
import { reviewed, reviewId } from './run-issues.js';
import { loadSession } from './sessions.js';
import { canonicalJson } from './tool-results.js';
import { prepareToolCalls } from './protocol.js';
import { denialKey, MAX_DENIALS } from './task-evidence.js';
import { safeDirection } from './learning/corrections.js';

const LIFE = 24 * 60 * 60 * 1000;
const terminal = ['completed', 'denied', 'blocked', 'failed', 'uncertain'];
const stale = () => new Error('This review changed or is no longer available. Refresh Needs review and check the result.');
const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
const newTicket = () => randomBytes(8).toString('hex');
const live = new Set();
const issued = new WeakSet();
const parseObject = jsonObjectParser('Invalid review decisions.');

// One record per job, retained with its reports. A damaged/missing record
// can never restore an earlier unspent ticket (no config backup). Old
// readers enumerate only the .md and .json reports.
function decisions(id) {
  if (!isBotId(id)) throw stale();
  return defineStore({
    name: 'run-decisions', path: join(SCHEDULE_RUNS_DIR, id, '.review-actions'), kind: 'record',
    empty: () => ({ items: [] }),
    parse(text) {
      const value = parseObject(text);
      if (!Array.isArray(value.items) || value.items.length > RUNS_KEPT_PER_JOB ||
          value.items.some(item => !runStartedOf(item?.stem) || !/^[a-f0-9]{16}$/.test(item.ticket) ||
            !/^[a-f0-9]{64}$/.test(item.binding) || !['ready', 'checking', 'invalidated', ...terminal].includes(item.state)) ||
          new Set(value.items.map(item => item.stem)).size !== value.items.length) throw stale();
      if (value.denials && (!/^[a-f0-9]{64}$/.test(value.denials.scope) || !Array.isArray(value.denials.keys) ||
          value.denials.keys.length > MAX_DENIALS || !value.denials.keys.every(key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)))) throw stale();
      return value;
    },
  });
}

// A refusal concerns the operation across runs of these instructions.
// A later time, a mode switch and a newly worded note aren't new direction.
// Keep only operation hashes, independently of report rotation.
const direction = job => digest([job.id, job.created_at, ownerOf(job), job.workspace, job.prompt]);
const refusal = ({ target, text }) => denialKey(text === null ? 'make_directory' : 'edit_file', { path: target });
function refusalKeys(job, value) {
  return value.denials?.scope === direction(job) ? value.denials.keys : [];
}

export function priorDenials(job) {
  if (!job?.created_at || !isBotId(job.id)) return null;
  const keys = refusalKeys(job, decisions(job.id).read());
  return keys.length ? new Set(keys) : null;
}

// What binds a saved decision to this account on this computer. No account
// strings leave the digest.
export function accountStamp() {
  const { uid, gid, homedir, username } = userInfo();
  return digest([hostname(), uid, gid, homedir, username]);
}

// The user's refusal of one operation holds for a task until its
// instructions change (also for src/skipped-steps.js).
export { direction as instructions };
export const isDenied = (job, key) => refusalKeys(job, decisions(job.id).read()).includes(key);
export async function rememberDenial(job, key) {
  await decisions(job.id).updateAsync(value => {
    // A full list refuses every call of the task: forget the oldest instead.
    const keys = [...new Set([...refusalKeys(job, value), key])].slice(1 - MAX_DENIALS);
    return { ...value, denials: { scope: direction(job), keys } };
  });
}

function identity(job) {
  const owner = ownerOf(job);
  const bot = owner ? findJob(owner) : null;
  if (owner && (!isBotJob(bot) || !bot.created_at || !bot.enabled)) throw stale();
  const { uid, gid, homedir, username } = userInfo();
  // No account strings or task text leave this digest.
  return digest({
    machine: hostname(), uid, gid, homedir, username, owner,
    bot: bot && [bot.created_at, bot.name, bot.prompt, bot.workspace, bot.computer, bot.approval_mode],
    job: [job.id, job.created_at, job.name, job.prompt, job.schedule, job.workspace, job.approval_mode,
      job.kind, job.scope, job.enabled, job.disabled_reason, job.last_run_at, job.next_run_at],
  });
}

function directoryStamp(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw stale();
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mode, stat.uid, stat.gid].map(String);
}

const local = path => typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}/.test(path) &&
  plainLine(path, 380) === path && !/[*?]/.test(path);
const folded = path => process.platform === 'win32' ? path.toLowerCase() : path;

// Only an absent leaf in an existing writable directory. Refuse network
// paths, links, hidden names, device names, streams and truncated displays.
// A new parent or a change of permissions invalidates the earlier proposal.
function destination(workspace, target) {
  if (!local(workspace) || !local(target) || resolve(workspace) === parse(workspace).root ||
      canonicalPath(workspace) !== folded(resolve(workspace)) || canonicalPath(target) !== folded(resolve(target))) throw stale();
  const part = relative(workspace, target);
  if (!part || isAbsolute(part) || part.split(sep).some(name => !/^[\p{L}\p{N}_-][\p{L}\p{N} ._()-]{0,99}$/u.test(name) ||
      /[. ]$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name))) throw stale();
  const parent = dirname(target);
  const stamps = [];
  for (let path = parent; ; path = dirname(path)) {
    stamps.push(directoryStamp(path));
    if (folded(path) === folded(resolve(workspace))) break;
    if (dirname(path) === path) throw stale();
  }
  if (describeProtection(target) || lstatSync(target, { throwIfNoEntry: false })) throw stale();
  accessSync(parent, constants.W_OK | constants.X_OK);
  return digest([folded(resolve(workspace)), folded(resolve(target)), stamps]);
}

// Only plain, short, non-sensitive notes. No document bodies, templates,
// executable files, rich text or permissions from an earlier exchange.
const note = (target, text) => /\.txt$/i.test(target) && safeDirection(text) && text.trim() &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|https?:|(?:www\.|[<>])|\b(?:private|credential|security code|authorization|bearer|account number|passphrase)\b/i.test(text);
function proposedText(tool, target) {
  const { name, args } = tool;
  if (name === 'make_directory' && Object.keys(args).length === 1) return null;
  if (name !== 'edit_file' || Object.keys(args).length !== 3 || args.old_str !== '' || !note(target, args.new_str)) throw stale();
  return args.new_str;
}

function operation(target, text) {
  return text === null ? { name: 'make_directory', args: { path: target } }
    : { name: 'edit_file', args: { path: target, old_str: '', new_str: text } };
}

function fingerprint(job, started, actionId, target, text) {
  if (!job?.created_at || !isBotId(job.id) || job.scope || (job.kind && !isBotJob(job)) || !actionId ||
      !job.enabled && job.disabled_reason !== 'completed') throw stale();
  const state = destination(job.workspace, target);
  const tool = operation(target, text);
  if (text !== null && !note(target, text)) throw stale();
  for (const policy of [machinePolicy(), readMachinePolicy()]) {
    if (policy.disableScheduledRuns || toolDisabled(tool.name, policy) || policy.requireApproval.includes(tool.name)) throw stale();
  }
  const { rules, warnings } = loadApprovalRules();
  if (warnings.length || decideApproval(tool, { workspace: job.workspace, confirmTools: jobRunMode(job) === 'ask', rules }).decision === 'deny') throw stale();
  // Keep case in the binding. A case-sensitive Windows folder can contain
  // two leaves that compare equal in the generic task evidence.
  const fields = [started, actionId, identity(job), state, resolve(target)];
  if (text !== null) fields.push(tool.name, text);
  return digest(fields);
}

// Called only on the host's ordinary unattended approval branch. A tool
// returning a plausible-looking result cannot issue a ticket.
export function captureProposal(job, started, tool, { actionId, workspace }) {
  try {
    if (!job || !['make_directory', 'edit_file'].includes(tool.name) || typeof tool.args?.path !== 'string' || /^[\\/]{2}/.test(tool.args.path) || botKnowledge().id !== ownerOf(job) ||
        !local(workspace) || !local(job.workspace) || folded(resolve(workspace)) !== folded(resolve(job.workspace))) return null;
    const target = resolveAbsPath(tool.args.path);
    return fingerprint(job, started, actionId, target, proposedText(tool, target));
  } catch { return null; }
}

// Read only the single original create request from the saved session.
// Its exact text must match the host's captured digest. Compacted, missing
// or ambiguous input gets no ticket, even if the model describes it again.
function originalCreation(session, action, workspace) {
  let proposed = null;
  for (const message of session.messages) {
    if (message.role !== 'assistant') continue;
    if (!message.tool_calls?.length && !message.content?.includes(action.name)) continue;
    const tools = prepareToolCalls({ message, text: message.content ?? '' }, session.toolMode);
    for (const tool of tools) {
      if (tool.name !== action.name) continue;
      if (proposed || typeof tool.args?.path !== 'string') throw stale();
      const target = resolve(workspace, tool.args.path);
      if (folded(target) !== action.target) throw stale();
      proposed = { ...action, target, text: proposedText(tool, target) };
    }
  }
  if (!proposed) throw stale();
  return proposed;
}

function receipt(job, sessionId) {
  const session = loadSession(sessionId);
  const owner = ownerOf(job);
  const task = session?.taskEvidence;
  if (session?.id !== sessionId || session.scheduled !== job.id || session.scheduledBot !== owner ||
      session.botChat && session.botChat !== owner || (session.directory ?? session.workspace) !== job.workspace ||
      task?.actions?.length !== 1 || task.archived?.length || task.subrecords?.length || task.droppedUnresolved ||
      task.excludedActionIds?.length || task.denials?.length) throw stale();
  const action = task.actions[0];
  if (!['make_directory', 'edit_file'].includes(action.name) || action.state !== 'not_executed' ||
      action.approvalStatus !== 'skipped' || !local(action.target)) throw stale();
  return originalCreation(session, action, job.workspace);
}

export async function saveProposal(job, started, sessionId, captured) {
  if (!captured) return;
  try {
    // Do not advertise a continuation for a partial sequence or a run
    // whose receipt no longer matches the step that actually asked.
    const action = receipt(job, sessionId);
    if (fingerprint(job, started, action.id, action.target, action.text) !== captured) return;
    const stem = runStem(started);
    await decisions(job.id).updateAsync(value => {
      const retained = new Set(listRunStems(job.id).slice(0, RUNS_KEPT_PER_JOB));
      if (!retained.has(stem) || value.items.some(item => item.stem === stem)) return;
      const keys = refusalKeys(job, value);
      const denied = keys.length >= MAX_DENIALS || keys.includes(refusal(action));
      const item = { stem, ticket: newTicket(), binding: digest([sessionId, captured]), state: denied ? 'denied' : 'ready' };
      return { ...value, items: [item, ...value.items.filter(old => retained.has(old.stem))].slice(0, RUNS_KEPT_PER_JOB) };
    });
  } catch { /* A report stays reviewable even when no ticket can be saved. */ }
}

export function hidden(history, job, stem) {
  return history.ids.includes(reviewId(job, stem)) || history.expired?.some(row => row.jobId === job.id && row.rows.some(run => run.stem === stem));
}

export function currentSlot(job, stem, latest) {
  return job && job.last_status !== 'running' && !job.child_pid && !job.run_now_at && stem === latest;
}

function check(job, item, history) {
  const { stem } = item;
  const started = runStartedOf(stem);
  const now = Date.now();
  const expires = Date.parse(started) + LIFE;
  if (!job || !started || now < Date.parse(started) || now >= expires ||
      !currentSlot(job, stem, listRunStems(job.id)[0]) || hidden(history, job, stem)) throw stale();
  const run = readRun(job.id, stem, { requireRecord: true });
  if (!run?.session || !['Finished', 'Blocked', 'Partial', 'Verified'].includes(run.outcome) ||
      !Number.isFinite(Date.parse(run.finished)) || run.finished < started || Date.parse(run.finished) > now ||
      run.errors.length || run.coverage?.partial || run.coverage?.gaps || run.approval?.refused !== 1 ||
      run.review?.skipped !== 1 || run.review.blocked || run.review.denied || run.review.uncertain ||
      run.review.steps?.[0]?.status !== 'skipped' ||
      run.approval.mode !== jobRunMode(job) || run.workspace !== job.workspace ||
      job.last_session && job.last_session !== run.session) throw stale();
  const action = receipt(job, run.session);
  if (run.review.steps[0].kind !== action.name ||
      digest([run.session, fingerprint(job, started, action.id, action.target, action.text)]) !== item.binding) throw stale();
  return { owner: ownerOf(job), workspace: job.workspace, target: action.target, text: action.text,
    ...(run.review.lastSkipped?.kind === action.name && { skippedReason: run.review.lastSkipped.reason }),
    started, actionId: action.id, expiresAt: new Date(expires).toISOString() };
}

function displayState(job, { stem, ticket, state }, latest) {
  if (state === 'checking' || state === 'invalidated') return live.has(ticket) ? 'checking' : 'uncertain';
  if (state !== 'ready') return state;
  const started = Date.parse(runStartedOf(stem));
  const now = Date.now();
  if (now >= started + LIFE) return 'expired';
  return now >= started && currentSlot(job, stem, latest) ? 'ready' : 'stale';
}

// The list never opens a saved conversation. Detailed revalidation happens
// when opened, under the claim lock, and again before the actual handler.
export function reviewStates(job) {
  try {
    const { items } = decisions(job.id).read();
    const latest = items.some(item => item.state === 'ready') && listRunStems(job.id)[0];
    return new Map(items.map(item => [item.stem, displayState(job, item, latest)]));
  } catch { return new Map(); }
}

export function proposalView(job, stem) {
  try {
    const item = decisions(job.id).read().items.find(entry => entry.stem === stem);
    if (!item) return null;
    const state = displayState(job, item, stem);
    if (state !== 'ready') return { state };
    const { target, text, expiresAt } = check(job, item, reviewed.read());
    const preview = text === null ? { folder: basename(target) } : { filename: basename(target), text };
    return { state: 'ready', ticket: item.ticket, ...preview, parent: dirname(target), expiresAt };
  } catch { return { state: 'stale' }; }
}

// Called under the acknowledgement lock. Undo can restore the issue, but
// cannot make an old button valid again or resurrect a consumed decision.
export function invalidateTicket(job, stem) {
  if (!isBotId(job.id) || !runStartedOf(stem)) return;
  const store = decisions(job.id);
  if (!store.read().items.some(item => item.stem === stem && ['ready', 'checking'].includes(item.state))) return;
  store.update(value => {
    const item = value.items.find(entry => entry.stem === stem);
    if (item?.state === 'ready') item.ticket = newTicket();
    else if (item?.state === 'checking') item.state = 'invalidated';
    else return;
    return value;
  }, { waitMs: 0 });
}

// Only a new leaf in the same parent can be reviewed. Check the original
// and the edited destination independently, before claiming and again at
// dispatch. Edits live only for this one decision.
function revise(job, proposal, edit) {
  if (edit === undefined) return proposal;
  const file = proposal.text !== null;
  if (!edit || typeof edit !== 'object' || Array.isArray(edit) || Object.keys(edit).length !== (file ? 2 : 1) ||
      !Object.hasOwn(edit, 'name') || typeof edit.name !== 'string' || edit.name.length > 100 ||
      !edit.name.trim() || /[\\/:\0]/.test(edit.name) || file && !Object.hasOwn(edit, 'text')) throw stale();
  const target = join(dirname(proposal.target), edit.name);
  const text = file ? edit.text : null;
  if (dirname(target) !== dirname(proposal.target) || basename(target) !== edit.name ||
      file && !note(target, text)) throw stale();
  const binding = fingerprint(job, proposal.started, proposal.actionId, target, text);
  return { ...proposal, target, text, binding };
}

// Consume before opening a chat. A crash, even after creation but before
// the result was recorded, can never make the same action eligible again.
export async function claimProposal(job, stem, ticket, edit) {
  const store = decisions(job.id);
  let proposal, declined;
  await reviewed.updateAsync(history => {
    store.update(value => {
      const item = value.items.find(entry => entry.stem === stem && entry.ticket === ticket);
      if (item?.state !== 'ready') throw stale();
      const current = findJob(job.id);
      if (!current || reviewId(current, stem) !== reviewId(job, stem)) throw stale();
      const original = check(current, item, history);
      proposal = revise(current, original, edit);
      declined = new Set([refusal(original), refusal(proposal)]);
      const keys = refusalKeys(current, value);
      if (keys.length >= MAX_DENIALS || keys.some(key => declined.has(key))) throw stale();
      item.state = 'checking';
      return value;
    }, { waitMs: 0 });
  });
  function stillValid(tool) {
    try {
      if (tool.args.path !== proposal.target || proposedText(tool, proposal.target) !== proposal.text || botKnowledge().id !== proposal.owner ||
          folded(resolve(workspaceDirectory())) !== folded(resolve(proposal.workspace))) return false;
      const current = store.read().items.find(entry => entry.stem === stem && entry.ticket === ticket);
      if (current?.state !== 'checking') return false;
      const latest = findJob(job.id);
      const validated = revise(latest, check(latest, current, reviewed.read()), edit);
      return validated.target === proposal.target && validated.text === proposal.text && validated.binding === proposal.binding;
    } catch { return false; }
  }
  const request = Object.freeze({ ...proposal, stillValid });
  issued.add(request);
  live.add(ticket);
  async function settle(state) {
    const unused = issued.delete(request);
    try {
      await store.updateAsync(value => {
        const item = value.items.find(entry => entry.stem === stem && entry.ticket === ticket);
        if (!['checking', 'invalidated'].includes(item?.state)) return;
        // A busy chat can refuse before accepting the request. Only that
        // path can offer a fresh preview, never a denied or dispatched step.
        if (unused && state === 'unavailable' && item.state === 'checking') {
          item.ticket = newTicket();
          item.state = 'ready';
        } else item.state = terminal.includes(state) ? state : 'uncertain';
        if (item.state === 'denied') {
          const keys = [...new Set([...refusalKeys(job, value), ...declined])].slice(0, MAX_DENIALS);
          value.denials = { scope: direction(job), keys };
        }
        return value;
      });
    } finally { live.delete(ticket); }
  }
  return { request, settle };
}

// An internal object from this process, never data from the renderer.
export const consumeProposal = request => issued.delete(request);
export const issueRequest = request => { issued.add(request); };
export { consumeProposal as withdrawRequest };
