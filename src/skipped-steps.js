// The steps an unattended run skipped because they need the user's approval,
// kept so the user can still approve them (Needs review): a flagged shell
// command, a Microsoft 365 request that always asks.
//
// Like review-proposals.js, the store holds no request: only digests that
// bind a ticket to the task, its instructions, the run and this account. The
// step itself is read back from the run's saved conversation and must match
// the digest the host took when it refused the call. Approving opens a chat
// with the task's bot and sends exactly that call through the ordinary
// dispatch, where the usual approval asks. Nothing runs from a ticket alone.
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { SCHEDULE_RUNS_DIR } from './constants.js';
import { defineStore, jsonObjectParser } from './core/store.js';
import { isBotId, isBotJob, ownerOf } from './bot-tasks.js';
import { botKnowledge } from './bot-knowledge.js';
import { machinePolicy, readMachinePolicy, toolDisabled } from './machine-policy.js';
import { canonicalPath, shellFolder } from './paths.js';
import { workspaceDirectory } from './workspace.js';
import { findJob } from './schedule.js';
import { listRunStems, readRun, runStem, runStartedOf, RUNS_KEPT_PER_JOB } from './run-records.js';
import { reviewed } from './run-issues.js';
import { loadSession } from './sessions.js';
import { canonicalJson } from './tool-results.js';
import { prepareToolCalls } from './protocol.js';
import { denialKey } from './task-evidence.js';
import { accountStamp, currentSlot, hidden, instructions, isDenied, issueRequest, rememberDenial, withdrawRequest } from './review-proposals.js';

// A task that runs on weekdays leaves its Friday question over the weekend.
const LIFE = 7 * 24 * 60 * 60 * 1000;
const STEPS_PER_RUN = 10;
const MAX_STEPS = RUNS_KEPT_PER_JOB * STEPS_PER_RUN;
// A longer request is for a chat, not a list.
const MAX_REQUEST_CHARS = 8000;
const SAVED_TOOLS = ['run_shell', 'graph_request'];
const terminal = ['completed', 'denied', 'blocked', 'failed', 'uncertain'];
const stale = () => new Error('This step changed or is no longer available. Refresh Needs review and check the result.');
const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
const newTicket = () => randomBytes(8).toString('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const parseObject = jsonObjectParser('Invalid skipped steps.');
const live = new Set();

function validItem(item) {
  return Boolean(runStartedOf(item?.stem)) && /^[a-f0-9]{16}$/.test(item.ticket) && isDigest(item.key) && isDigest(item.binding) && isDigest(item.scope)
    && ['ready', 'checking', ...terminal].includes(item.state);
}

// One record per task, in its reports' folder and removed with it. Without a
// backup, so a damaged one never brings back a step already decided.
function steps(id) {
  if (!isBotId(id)) throw stale();
  return defineStore({
    name: 'skipped-steps', path: join(SCHEDULE_RUNS_DIR, id, '.skipped-steps'), kind: 'record',
    empty: () => ({ items: [] }),
    parse(text) {
      const value = parseObject(text);
      if (!Array.isArray(value.items) || value.items.length > MAX_STEPS || !value.items.every(validItem)) throw stale();
      return value;
    },
  });
}

const folderKey = path => canonicalPath(path);
const callKey = ({ name, args }) => digest([name, args]);

function eligibleJob(job) {
  return Boolean(job?.created_at) && isBotId(job.id) && !(job.kind && !isBotJob(job));
}

function allowed(name) {
  return ![machinePolicy(), readMachinePolicy()].some(policy => policy.disableScheduledRuns || toolDisabled(name, policy));
}

// On Windows a run's commands share one PowerShell session, so a variable may
// come from an earlier one. The step runs again on its own: a command is kept
// only if every variable in it is PowerShell's own or set before it on the
// command ("$d = 'x'; ...").
const OWN_VARIABLES = /^(?:_|psitem|true|false|null|home|env:(?:userprofile|temp|tmp|appdata|localappdata|programdata|programfiles|systemroot|windir|systemdrive|computername|username))$/i;
export function standsAlone(command) {
  if (/\$[?^$]/.test(command)) return false;
  const known = new Set();
  for (const statement of command.split(/[;\r\n]+/)) {
    const [assignment, target] = /^\s*\$([a-z_]\w*)\s*=(?!=)/i.exec(statement) ?? ['', ''];
    const names = [...statement.slice(assignment.length).matchAll(/\$\{?([\w:]+)|(?<![\w"'])@([a-z_]\w*)/gi)].map(match => (match[1] ?? match[2]).toLowerCase());
    if (names.some(name => !OWN_VARIABLES.test(name) && !known.has(name))) return false;
    if (target) known.add(target.toLowerCase());
  }
  return true;
}

// Called by the host where it refuses a call for want of an approval. Returns
// the call's digest, or null for one that could not be repeated as it was: in
// a shell session whose folder changed since the run began or that may hold
// a variable it uses, or too long. location is undefined without a session.
export function captureStep(job, tool, { workspace, location } = {}) {
  try {
    if (!eligibleJob(job) || !SAVED_TOOLS.includes(tool.name) || botKnowledge().id !== ownerOf(job) || !workspace || !job.workspace ||
        folderKey(workspace) !== folderKey(job.workspace) || canonicalJson(tool.args ?? {}).length > MAX_REQUEST_CHARS) return null;
    if (tool.name === 'run_shell' && !tool.args.cwd?.trim() && location !== undefined &&
        (!location || folderKey(location) !== folderKey(workspace))) return null;
    if (tool.name === 'run_shell' && location !== undefined && !standsAlone(tool.args.command)) return null;
    return callKey(tool);
  } catch { return null; }
}

function runSession(job, sessionId) {
  const session = loadSession(sessionId);
  if (!session || session.id !== sessionId || session.scheduled !== job.id || session.scheduledBot !== ownerOf(job) ||
      (session.directory ?? session.workspace) !== job.workspace) throw stale();
  return session;
}

// The saved calls by digest. A call that compaction removed is not there.
function savedCalls(session) {
  const calls = new Map();
  for (const message of session.messages) {
    if (message.role !== 'assistant') continue;
    let tools = [];
    try { tools = prepareToolCalls({ message, text: message.content ?? '' }, session.toolMode); } catch { /* not a call */ }
    for (const { name, args } of tools) if (SAVED_TOOLS.includes(name)) calls.set(callKey({ name, args }), { name, args });
  }
  return calls;
}

// The call as it is sent again: a shell command says the folder it ran in,
// and on Windows runs outside the chat's own PowerShell session.
function sentCall({ name, args }, workspace) {
  if (name !== 'run_shell') return { name, args };
  return { name, args: { ...args, cwd: shellFolder(args.cwd?.trim() || workspace, workspace), ...(process.platform === 'win32' && { fresh: true }) } };
}

const bindingOf = (job, stem, sessionId, key) => digest([accountStamp(), instructions(job), stem, sessionId, key]);

export async function saveSteps(job, started, sessionId, keys) {
  if (!keys.length) return;
  try {
    const calls = savedCalls(runSession(job, sessionId));
    const stem = runStem(started);
    const kept = [...new Set(keys)].filter(key => calls.has(key)).slice(0, STEPS_PER_RUN);
    if (!kept.length) return;
    await steps(job.id).updateAsync(value => {
      const retained = new Set(listRunStems(job.id).slice(0, RUNS_KEPT_PER_JOB));
      if (!retained.has(stem) || value.items.some(item => item.stem === stem)) return;
      const added = kept.map(key => ({ stem, ticket: newTicket(), key, binding: bindingOf(job, stem, sessionId, key), scope: instructions(job), state: 'ready' }));
      return { ...value, items: [...added, ...value.items.filter(item => retained.has(item.stem))].slice(0, MAX_STEPS) };
    });
  } catch { /* The report still says that a step was skipped. */ }
}

// Only the latest run's steps can be approved: the next run of a task that
// still needs one skips it again, and an older one would do it twice.
function displayState(job, { stem, ticket, state, scope }, latest) {
  if (state === 'checking') return live.has(ticket) ? 'checking' : 'uncertain';
  if (state !== 'ready') return state;
  const started = Date.parse(runStartedOf(stem)), now = Date.now();
  if (now >= started + LIFE) return 'expired';
  return now >= started && scope === instructions(job) && currentSlot(job, stem, latest) ? 'ready' : 'stale';
}

function check(job, item, history) {
  const { stem, key } = item;
  if (!eligibleJob(job) || displayState(job, { ...item, state: 'ready' }, listRunStems(job.id)[0]) !== 'ready' || hidden(history, job, stem)) throw stale();
  const run = readRun(job.id, stem, { requireRecord: true });
  const owner = ownerOf(job);
  const bot = owner ? findJob(owner) : null;
  if (!run?.session || run.workspace !== job.workspace || owner && (!isBotJob(bot) || !bot.enabled) ||
      bindingOf(job, stem, run.session, key) !== item.binding) throw stale();
  const call = savedCalls(runSession(job, run.session)).get(key);
  if (!call || !allowed(call.name)) throw stale();
  const sent = sentCall(call, job.workspace);
  if (isDenied(job, denialKey(sent.name, sent.args))) throw stale();
  return sent;
}

// How many steps of each run still wait. Opens no conversation.
export function readySteps(job) {
  const counts = new Map();
  try {
    const { items } = steps(job.id).read();
    const latest = items.length ? listRunStems(job.id)[0] : null;
    for (const item of items) if (displayState(job, item, latest) === 'ready') counts.set(item.stem, (counts.get(item.stem) ?? 0) + 1);
  } catch { /* none can be approved */ }
  return counts;
}

function preview({ name, args }) {
  if (name === 'run_shell') return { kind: name, text: args.command, folder: args.cwd };
  const message = args.body?.message ?? args.body ?? {};
  const to = [message.toRecipients, args.body?.toRecipients, message.attendees].find(Array.isArray) ?? [];
  const people = to.map(entry => entry?.emailAddress?.address).filter(address => typeof address === 'string');
  return { kind: name, text: [[String(args.method ?? 'GET').toUpperCase(), args.path].filter(Boolean).join(' '),
    people.length && `To: ${people.join(', ')}`, typeof message.subject === 'string' && `Subject: ${message.subject}`].filter(Boolean).join('\n') };
}

// What a step that was decided or can no longer be approved was.
function decidedPreview(job, item, calls) {
  const call = calls().get(item.key);
  return call ? preview(sentCall(call, job.workspace)) : {};
}

export function stepViews(job, stem) {
  try {
    const items = steps(job.id).read().items.filter(item => item.stem === stem);
    const latest = items.length ? listRunStems(job.id)[0] : null;
    const history = reviewed.read();
    let saved;
    const calls = () => {
      try { return saved ??= savedCalls(runSession(job, readRun(job.id, stem, { requireRecord: true }).session)); }
      catch { return saved = new Map(); }
    };
    return items.map(item => {
      const state = displayState(job, item, latest);
      if (state !== 'ready') return { state, ...decidedPreview(job, item, calls) };
      try {
        return { state, ticket: item.ticket, ...preview(check(job, item, history)),
          expiresAt: new Date(Date.parse(runStartedOf(stem)) + LIFE).toISOString() };
      } catch { return { state: 'stale', ...decidedPreview(job, item, calls) }; }
    });
  } catch { return []; }
}

// Dismissing the issue ends an open approval and any button already shown;
// Undo offers the steps nobody opened again.
export function invalidateSteps(job, stem) {
  if (!isBotId(job.id) || !runStartedOf(stem)) return;
  const store = steps(job.id);
  const open = item => item.stem === stem && ['ready', 'checking'].includes(item.state);
  if (!store.read().items.some(open)) return;
  store.update(value => {
    for (const item of value.items.filter(open)) {
      if (item.state === 'ready') item.ticket = newTicket();
      else item.state = 'blocked';
    }
    return value;
  }, { waitMs: 0 });
}

export function isStepTicket(job, stem, ticket) {
  try { return steps(job.id).read().items.some(item => item.stem === stem && item.ticket === ticket); } catch { return false; }
}

// Spent before the chat opens: an interrupted step is never offered again,
// since it may have run.
export async function claimStep(job, stem, ticket) {
  const store = steps(job.id);
  let call;
  await reviewed.updateAsync(history => {
    store.update(value => {
      const item = value.items.find(entry => entry.stem === stem && entry.ticket === ticket);
      if (item?.state !== 'ready') throw stale();
      call = check(findJob(job.id), item, history);
      item.state = 'checking';
      return value;
    }, { waitMs: 0 });
  });
  const owner = ownerOf(job);
  const claimed = canonicalJson(call);
  // Everything again when the call is dispatched: while the approval was open
  // the task may have changed or run again, and its new run has its own copy.
  function stillValid({ name, args }) {
    try {
      if (canonicalJson({ name, args }) !== claimed || botKnowledge().id !== owner || folderKey(workspaceDirectory()) !== folderKey(job.workspace)) return false;
      const item = store.read().items.find(entry => entry.stem === stem && entry.ticket === ticket);
      return item?.state === 'checking' && canonicalJson(check(findJob(job.id), item, reviewed.read())) === claimed;
    } catch { return false; }
  }
  const request = Object.freeze({ step: call, owner, workspace: job.workspace, stillValid });
  issueRequest(request);
  live.add(ticket);
  async function settle(state) {
    const unused = withdrawRequest(request);
    try {
      if (state === 'denied') await rememberDenial(job, denialKey(call.name, call.args));
      await store.updateAsync(value => {
        const item = value.items.find(entry => entry.stem === stem && entry.ticket === ticket);
        if (item?.state !== 'checking') return;
        // A chat that was busy never took the step: offer it again.
        if (unused && state === 'unavailable') { item.ticket = newTicket(); item.state = 'ready'; }
        else item.state = terminal.includes(state) ? state : 'uncertain';
        return value;
      });
    } finally { live.delete(ticket); }
  }
  return { request, settle };
}
