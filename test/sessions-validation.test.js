import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";

const { root: fixture, workspace } = fixtureHome("sessions-validation", { workspace: true });
Object.assign(process.env, { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture-current", TOOL_MODE: "native" });
const { CONFIG_DIR, CONFIG_PATH, SESSION_DIR, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES } = await import("../src/constants.js");
const sessions = await import("../src/sessions.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { readTunables } = await import("../src/config.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
fs.mkdirSync(CONFIG_DIR);
const configText = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture-current\nTOOL_MODE=native\n";
function config(extra = "") { fs.writeFileSync(CONFIG_PATH, configText + extra); }
beforeEach(() => {
  removeTree(SESSION_DIR);
  config(); process.env.TOOL_MODE = "native";
});
function state(messages = [{ role: "user", content: "fixture task" }]) { return { messages, model: "saved-model", toolMode: "native" }; }
function callMessage(...ids) {
  return { role: "assistant", content: null, tool_calls: ids.map((id) => ({ id, type: "function", function: { name: "fixture_tool", arguments: "{}" }, extra_content: { signature: `signed-${id}` } })) };
}
function paired() {
  return [{ role: "user", content: "fixture task" }, callMessage("a", "b"),
    { role: "tool", tool_call_id: "a", content: '{"ok":true}' },
    { role: "tool", tool_call_id: "b", content: '{"outcome_unknown":true}' }];
}
function rawSession(id, payload) {
  sessions.ensureSessionDir(); fs.writeFileSync(sessions.sessionPath(id), JSON.stringify(payload));
}
function uiFixture() {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const method of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "restoreInput"]) ui[method] = (...args) => { events.push([method, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.reset = () => { ui.viewMode = "splash"; events.push(["reset"]); };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  return ui;
}
function tool(execute, effect = "mutating") {
  return { name: "fixture_tool", execute, definition: { type: "function", effect, function: { name: "fixture_tool", description: "Fixture", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
async function agentWith(api = async () => final(), tools = [], extra = {}) {
  const ui = uiFixture();
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...extra });
  await agent.start(); return { agent, ui };
}

// Persistence tests use only isolated files; provider/TUI/tool adapters below are mocks.
test("a saved task boundary names only a real request in the session's own task", () => {
  const taskEvidence = { version: 1, taskId: "task-1", actions: [], observations: [] };
  const messages = [...paired(), { role: "user", content: "GIZMO CLIENT NOTE\nReport" },
    { role: "user", content: "Correction", follow_up: true }];
  const taskStart = { taskId: taskEvidence.taskId, fromEnd: messages.length };
  const snapshot = { ...state(messages), taskEvidence, taskStart: { ...taskStart, extra: "drop" } };
  assert.deepEqual(sessions.loadSession(sessions.saveSession(snapshot).id).taskStart, taskStart);
  for (const invalid of [{ ...taskStart, taskId: "another" },
    ...[0, -1, 1.5, "6", 7, 5, 4, 2, 1].map(fromEnd => ({ ...taskStart, fromEnd }))]) {
    const saved = sessions.serializeSession({ ...snapshot, taskStart: invalid });
    assert.equal(saved.taskStart, undefined);
    assert.equal(saved.messages.length, messages.length);
  }
  assert.equal(sessions.serializeSession({ ...snapshot, taskEvidence: null }).taskStart, undefined);
});

for (const receipts of [true, false]) {
  test(`older saves recover a task's evidence ${receipts ? "across linked replies" : "without reply records"}`, async t => {
    const taskId = randomUUID();
    // Even different tasks can have the same prompt and timestamp.
    const sentAt = "2026-04-06T12:00:00.000Z";
    const user = { role: "user", content: "Check the file", sent_at: sentAt };
    const read = id => [user, callMessage(id), { role: "tool", tool_call_id: id,
      content: "a".repeat(4_000) + id + "z".repeat(4_000) }, { role: "assistant", content: "Checked." }];
    const messages = [...read("previous"), ...read("active"),
      ...(receipts ? [user, { role: "assistant", content: "Waiting." }] : []),
      { ...user, content: "Correction", follow_up: true }, { role: "user", content: "GIZMO CLIENT NOTE\nStatus" }];
    const saved = sessions.saveSession({ ...state(messages), summary: "Earlier conversation",
      taskEvidence: { version: 1, taskId, actions: [], observations: [] }, openTask: { taskId, outcome: "Stopped" },
      replyRecords: receipts ? [randomUUID(), taskId, taskId].map(id => ({ id: randomUUID(), taskId: id, sentAt })) : [] });
    const sent = [];
    const { agent } = await agentWith(async request => {
      sent.push(...request.filter(message => message.role === "tool"));
      return final("Done.");
    });
    t.after(() => agent.quit());
    await agent.submit(`/resume ${saved.id}`);
    await agent.submit("Keep going");
    assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
    assert.equal(sent.length, 2);
    assert.match(sent[0].content, /omitted to save tokens/);
    assert.ok(sent[1].content.includes("active"), "only the earlier task's result was shortened");
  });
}

test('batch ledger round-trips atomically with task evidence and rejects mismatched or corrupt progress', async () => {
  const { createBatch, interpretBatch, resumeBatch, accountBatch } = await import('../src/features/batch-accounting.js');
  const input = { taskId: 'task-1', methodVersion: 'triage-v1', parameters: { scope: 'inbox' },
    source: [{ id: 'a', content: 'one' }, { id: 'b', content: 'two' }] };
  const ledger = interpretBatch(createBatch(input), ['b'], { results: [{ id: 'b', decision: 'defer' }] });
  const taskEvidence = { version: 1, taskId: 'task-1', actions: [], observations: [] };
  const saved = sessions.saveSession({ ...state(), taskEvidence, taskBatch: ledger });
  const recovery = sessions.saveRecovery({ ...state(), taskEvidence, taskBatch: ledger }, 'recovery-batch', 'owner');
  for (const id of [saved.id, recovery.id]) {
    const restored = sessions.loadSession(id).taskBatch;
    assert.deepEqual(accountBatch(resumeBatch(restored, input)), {
      collected: 2, interpreted: 1, proposed: 0, applied: 0, verified: 0, deferred: 1, untouched: 1,
    });
    assert.throws(() => resumeBatch(restored, { ...input, source: [{ id: 'a', content: 'one' }, { id: 'b', content: 'edited' }] }), /mismatch/);
  }
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence, taskBatch: { ...ledger, cursor: 2 } }), /cursor/);
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: { ...taskEvidence, taskId: 'other' }, taskBatch: ledger }), /task|batch/i);
});

test('task correction survives atomic manual and recovery snapshots with bounded metadata', () => {
  const taskEvidence = { version: 1, taskId: 'task-1', actions: [], observations: [] };
  const taskUpdate = { taskId: 'task-1', text: 'Use the corrected destination', status: 'received' };
  const saved = sessions.saveSession({ ...state(), taskEvidence, taskUpdate });
  const recovery = sessions.saveRecovery({ ...state(), taskEvidence, taskUpdate }, 'recovery-update', 'owner');
  assert.deepEqual(sessions.loadSession(saved.id).taskUpdate, taskUpdate);
  assert.deepEqual(sessions.loadSession(recovery.id).taskUpdate, taskUpdate);
  assert.equal(sessions.loadSession(sessions.saveSession(state()).id).taskUpdate, null);
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence, taskUpdate: { ...taskUpdate, text: 'x'.repeat(50001) } }), /task update/i);
});
test('resumed received correction requires linked continuation and never replays saved proposal', async () => {
  const taskEvidence = { version: 1, taskId: 'task-1', objective: 'Original target', actions: [], observations: [] };
  const saved = sessions.saveSession({ ...state(), taskEvidence,
    taskUpdate: { taskId: 'task-1', text: 'Correct target', status: 'received' } });
  let requests = 0, effects = 0;
  const { agent } = await agentWith(async messages => {
    requests++;
    assert(JSON.stringify(messages).includes('Correct target'));
    return final('Correction acknowledged');
  }, [tool(() => { effects++; return { ok: true }; })]);
  await agent.submit(`/resume ${saved.id}`);
  assert.equal(requests, 0);
  assert.equal(agent.sessionSnapshot().taskUpdate.status, 'received');
  await agent.submit('/continue task-1 Inspect corrected target without repeating any action');
  assert.equal(requests, 1);
  assert.equal(effects, 0);
  assert.equal(agent.sessionSnapshot().taskUpdate.status, 'applied');
  const recovery = sessions.listSessions().find(entry => entry.recovery && entry.conversationId === saved.payload.conversationId);
  assert.equal(sessions.loadSession(recovery.id).taskUpdate.status, 'applied');
  agent.quit();
});

test("task workspace refuses mismatched task and forged method receipt; legacy unbound state is not active", () => {
  const evidence = { version: 1, taskId: 'task-1', actions: [], observations: [] };
  const bound = { taskId: 'task-1', plan: [{ text: 'Bound step', status: 'pending' }],
    methods: [{ name: 'file-method', input: { name: 'file-method' }, receipt: 'skill_loaded' }] };
  const saved = sessions.saveSession({ ...state(), taskEvidence: evidence, taskWorkspace: bound });
  assert.deepEqual(sessions.loadSession(saved.id).taskWorkspace, bound);
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: evidence,
    taskWorkspace: { ...bound, taskId: 'other-task' } }), /task workspace/i);
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: evidence,
    taskWorkspace: { ...bound, methods: [{ ...bound.methods[0], receipt: 'verified' }] } }), /task method/i);
  const legacy = sessions.serializeSession({ ...state(), taskEvidence: evidence,
    plan: bound.plan, activeSkills: ['file-method'] });
  assert.equal(legacy.taskWorkspace, null);
  assert.deepEqual(legacy.plan, []);
  assert.deepEqual(legacy.activeSkills, []);
});

test("a task record that cannot be saved is refused as that, not as a workspace fault (#644)", () => {
  const unsaveable = { version: 1, taskId: 'task-1', observations: [], actions: [{ id: 'task-1:1', name: 'edit_file',
    target: `/${'a'.repeat(5000)}`, state: 'failed', expectedRevision: null, observedAt: new Date().toISOString() }] };
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: unsaveable,
    taskWorkspace: { taskId: 'task-1', plan: [], methods: [] } }), /Invalid task evidence metadata/);
  // Without a workspace bound to it, a malformed record is still left out.
  assert.equal(sessions.serializeSession({ ...state(), taskEvidence: unsaveable }).taskEvidence, null);
});

test("task evidence round-trips without promoting legacy sessions to verified", () => {
  const evidence = { version: 1, taskId: 'task-1', actions: [{ id: 'task-1:1', name: 'edit_file', target: '/fixture/A', state: 'submitted', expectedRevision: 'a'.repeat(64), observedAt: new Date().toISOString() }], observations: [] };
  const saved = sessions.saveSession({ ...state(), taskEvidence: evidence });
  assert.deepEqual(sessions.loadSession(saved.id).taskEvidence, evidence);
  const legacy = sessions.saveSession(state());
  assert.equal(sessions.loadSession(legacy.id).taskEvidence, null);
});

test('160 verified actions archive through atomic session save and recovery without replaying an unknown', async () => {
  const { createTaskEvidence, taskReceiptReport } = await import('../src/task-evidence.js');
  const ledger = createTaskEvidence('bulk-resume', null, 'bulk work');
  const pending = ledger.begin('fixture_tool', {});
  for (let i = 0; i < 160; i++) {
    const args = { path: join(workspace, `bulk-${i}`) };
    const action = ledger.begin('edit_file', args);
    ledger.record('edit_file', args, { revision: 'a'.repeat(64) }, 'mutating', action.id);
    ledger.record('read_file', { filename: args.path }, { revision: 'a'.repeat(64) }, 'read-only');
    ledger.snapshot();
  }
  const saved = sessions.saveSession({ ...state(), taskEvidence: ledger.snapshot() });
  const loaded = sessions.loadSession(saved.id).taskEvidence;
  assert.equal(loaded.archived.length + loaded.actions.filter(a => a.state === 'verified').length, 160);
  assert.equal(loaded.actions.find(a => a.id === pending.id).state, 'outcome_unknown');
  assert.match(taskReceiptReport(loaded), /verified 160/);
  assert(!taskReceiptReport(loaded).includes(workspace));
  let dispatched = 0;
  const { agent } = await agentWith(async () => finishReply({ role: 'assistant', content: null, tool_calls: [
    { id: 'retry', type: 'function', function: { name: 'fixture_tool', arguments: '{}' } }] }, 'tool_calls'),
    [tool(() => { dispatched++; return { ok: true }; })]);
  await agent.submit(`/resume ${saved.id}`);
  await agent.submit('/continue bulk-resume inspect before retry');
  assert.equal(dispatched, 0);
  assert.equal(agent.sessionSnapshot().taskEvidence.nextSerial, 161);
  assert.equal(agent.sessionSnapshot().taskEvidence.actions.find(a => a.id === pending.id).state, 'outcome_unknown');
  await agent.quit();
});

// The computer tool is gone (27.1, #828); a task 6.4 saved with one still
// resumes, and its action is never replayed.
test('a 6.4 task with an unresolved computer action resumes as metadata and never replays it', async () => {
  const at = (minute) => `2026-12-01T10:0${minute}:00.000Z`;
  const actionId = 'cua-resume:1';
  const taskEvidence = { version: 1, taskId: 'cua-resume', nextSerial: 1, verifiedCount: 0,
    actions: [{ id: actionId, name: 'computer', target: 'window:w_abcdefgh', state: 'outcome_unknown', expectedRevision: null, observedAt: at(1), operation: 'click' }],
    observations: [{ target: 'window:w_abcdefgh', revision: null, observedAt: at(2), kind: 'computer_state', actionId }] };
  const saved = sessions.saveSession({ ...state(), taskEvidence });
  let requests = 0;
  const { agent, ui } = await agentWith(async () => { requests++; return final(); });
  await agent.submit(`/resume ${saved.id}`);
  assert.equal(requests, 0);
  await agent.submit(`/continue ${actionId.split(':')[0]} inspect prior work`);
  const current = sessions.loadSession(sessions.listSessions().find(entry => entry.recovery && entry.conversationId === sessions.loadSession(saved.id).conversationId).id);
  assert.equal(current.taskEvidence.actions[0].id, actionId);
  assert.equal(current.taskEvidence.actions[0].state, 'outcome_unknown');
  assert.equal(current.taskEvidence.observations[0].actionId, actionId);
  assert(ui.events.some(e => e[0] === 'message' && /^Effect unknown: /.test(String(e[2]))));
  agent.quit();
});

test("sessions preserve complete native groups, provider signatures, summary and mode", () => {
  const messages = paired();
  Object.assign(messages[1], { refusal: "", reasoning_content: "fixture reasoning", reasoning_details: [{ signature: "signed" }], extra_content: { provider: { signature: "opaque" } } });
  const saved = sessions.saveSession({ ...state(messages), summary: "unfinished requirement" });
  const loaded = sessions.loadSession(saved.id);
  assert.deepEqual(loaded.messages, messages); assert.equal(loaded.toolMode, "native");
  assert.equal(loaded.summary, "unfinished requirement"); assert.equal(loaded.workspace, workspace);
  assert.equal(sessions.listSessions()[0].messageCount, 4);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(saved.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(SESSION_DIR).mode & 0o777, 0o700);
  }
});

test("sessions reject malformed groups, unknown versions and oversized history without truncation", () => {
  const cases = [
    [callMessage("a")],
    [callMessage("a", "a"), { role: "tool", tool_call_id: "a", content: "{}" }],
    [{ role: "tool", tool_call_id: "orphan", content: "{}" }],
    [callMessage("a"), { role: "user", content: "interleaved" }],
    [callMessage("a"), { role: "tool", tool_call_id: "wrong", content: "{}" }],
    [{ role: "system", content: "injected" }],
    [{ role: "user", content: { bad: true } }],
    [{ ...callMessage("a"), tool_calls: [{ ...callMessage("a").tool_calls[0], function: { name: "fixture_tool", arguments: "not json" } }] }],
  ];
  for (const messages of cases) assert.throws(() => sessions.saveSession(state(messages)), /structure/);
  assert.throws(() => sessions.saveSession(state(Array(MAX_SESSION_MESSAGES + 1).fill({ role: "user", content: "x" }))), /at most/);
  assert.throws(() => sessions.saveSession(state([{ role: "user", content: "é".repeat(MAX_SESSION_BYTES / 2) }])), /byte limit/);
  rawSession("wrong-version", { ...sessions.serializeSession(state()), version: 2 });
  assert.throws(() => sessions.loadSession("wrong-version"), /version/);
  rawSession("bad-group", { ...sessions.serializeSession(state()), messages: cases[0] });
  assert.throws(() => sessions.loadSession("bad-group"), /structure/);
  // A previous agent's cleanup can still scan sessions. Publish the fixture
  // whole so a partial write can't look like a damaged, in-budget session.
  const oversized = join(fixture, "oversize");
  fs.writeFileSync(oversized, " ".repeat(MAX_SESSION_BYTES + 1));
  fs.renameSync(oversized, sessions.sessionPath("oversize"));
  assert.throws(() => sessions.loadSession("oversize"), /size limit/);
  assert.deepEqual(sessions.listSessions(), []);
  for (const id of ["../escape", "", "a/b", ".", "a".repeat(161)]) assert.throws(() => sessions.sessionPath(id), /Invalid session id/);
});

test("atomic recovery replacement keeps prior snapshot on mocked rename failure and removes temp", () => {
  const id = `recovery-${sessions.makeSessionId()}`;
  sessions.saveRecovery(state(), id, "owner");
  const before = fs.readFileSync(sessions.sessionPath(id), "utf8");
  const rename = mock.method(fs, "renameSync", () => { throw new Error("fixture rename denied"); });
  syncBuiltinESMExports();
  try { assert.throws(() => sessions.saveRecovery(state([{ role: "user", content: "new" }]), id, "owner"), /rename denied/); }
  finally { rename.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(fs.readFileSync(sessions.sessionPath(id), "utf8"), before);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`]);
});

test("a recovery checkpoint does not rescan the session directory", () => {
  for (let index = 0; index < 5; index++) sessions.saveSession(state());
  const id = `recovery-${sessions.makeSessionId()}`;
  sessions.saveRecovery(state(), id, "owner");
  const scans = mock.method(fs, "readdirSync");
  syncBuiltinESMExports();
  try { sessions.saveRecovery(state([{ role: "user", content: "next" }]), id, "owner"); }
  finally { scans.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(scans.mock.callCount(), 0);
});

// History's budget (#210): conversations are kept until deleted, within a
// count and a size; past them the oldest that may go are removed whole.
const budget = (conversations, bytes = Number.MAX_SAFE_INTEGER) => ({ conversations, bytes });
const closedRecord = (id, day, extra = {}) => rawSession(id, { ...sessions.serializeSession(state()), savedAt: new Date(2020, 0, day).toISOString(), recovery: true, owner: null, ...extra });

test("deleted jobs' runs can make room under the byte limit without spending the conversation budget", async () => {
  const { updateJobs, removeJob } = await import("../src/schedule.js");
  updateJobs(() => [{ id: "gone" }, { id: "paused", enabled: false }]);
  closedRecord("recovery-paused", 1, { scheduled: "paused" });
  closedRecord("recovery-pinned", 2, { scheduled: "gone", kept: true });
  closedRecord("recovery-open", 3, { scheduled: "gone" });
  closedRecord("recovery-live", 4, { scheduled: "gone", owner: { pid: process.pid } });
  closedRecord("recovery-unknown", 5, { scheduled: "gone", owner: {} });
  closedRecord("recovery-gone", 6, { scheduled: "gone" });
  closedRecord("scheduled-gone-run", 7, { scheduled: "gone", recovery: false });
  closedRecord("recovery-personal", 8);
  closedRecord("recovery-new", 9);
  const prune = (limits) => sessions.pruneRecoverySessions({ openChats: new Set(["recovery-open"]), limits });
  removeJob("gone");
  prune(budget(2));
  assert.equal(sessions.listSessions().length, 9, "deleting a job keeps its history");
  prune(budget(2, sessions.historyStorage().bytes - 1));
  assert.equal(sessions.sessionExists("recovery-gone"), false);
  assert.ok(sessions.sessionExists("recovery-personal"), "an older run made room");
  prune(budget(1));
  assert.equal(sessions.sessionExists("recovery-personal"), false);
  assert.ok(sessions.sessionExists("scheduled-gone-run"), "only bytes count for runs");
  prune(budget(0, sessions.historyStorage().bytes - 1));
  assert.equal(sessions.sessionExists("scheduled-gone-run"), false);
  assert.equal(sessions.sessionExists("recovery-new"), false, "ordinary conversations still count");
  assert.deepEqual(sessions.listSessions().map((entry) => entry.id).sort(),
    ["recovery-live", "recovery-open", "recovery-paused", "recovery-pinned", "recovery-unknown"]);
});

test("the History budget needs a readable schedule to identify a removed job", async (t) => {
  const { SCHEDULE_PATH } = await import("../src/constants.js");
  const { defineStore } = await import("../src/core/store.js");
  const store = defineStore({ name: "schedule", path: SCHEDULE_PATH });
  store.remove();
  t.after(() => store.remove());
  closedRecord("recovery-unconfirmed", 1, { scheduled: "uncertain" });
  for (const contents of [null, "{bad", '{"jobs":[null]}']) {
    if (contents !== null) fs.writeFileSync(SCHEDULE_PATH, contents);
    sessions.pruneRecoverySessions({ openChats: new Set(), limits: budget(0, 0) });
    assert.ok(sessions.sessionExists("recovery-unconfirmed"));
  }
});

test("History's budget removes the oldest conversations that may go; kept, live and unknown-owner ones stay", () => {
  const manual = sessions.saveSession(state());
  const live = sessions.saveRecovery(state(), "recovery-live", "other-owner");
  rawSession("recovery-unknown", { ...sessions.serializeSession(state()), recovery: true, owner: { unknown: true } });
  // The oldest of all, but kept: never removed to make room.
  closedRecord("recovery-kept", 1, { kept: true });
  for (let index = 0; index < 14; index++) closedRecord(`recovery-inactive-${index}`, index + 2);
  // 18 conversations, room for 10: the 8 oldest that may go are removed.
  sessions.pruneRecoverySessions({ openChats: new Set(), limits: budget(10) });
  const left = new Set(sessions.listSessions().map((entry) => entry.id));
  assert.equal(left.size, 10);
  for (let index = 0; index < 14; index++) assert.equal(left.has(`recovery-inactive-${index}`), index >= 8, `recovery-inactive-${index}`);
  for (const id of [manual.id, live.id, "recovery-unknown", "recovery-kept"]) assert.ok(left.has(id), `${id} stays`);
  assert.throws(() => sessions.deleteSession("recovery-unknown"), /unknown ownership/);
  assert.throws(() => sessions.saveRecovery(state(), live.id, "different-owner"), /running Gizmo/);
  assert.throws(() => sessions.deleteSession(live.id, "different-owner"), /running Gizmo/);
  // Within the budget nothing goes: the default is generous.
  sessions.releaseRecovery(live.id, "other-owner");
  assert.equal(sessions.loadSession(live.id).owner, null);
  assert.equal(sessions.listSessions().length, 10);
  // The size counts too: past it, the oldest go until the files fit.
  const bytesBefore = sessions.historyStorage().bytes;
  const each = fs.statSync(sessions.sessionPath("recovery-inactive-8")).size;
  sessions.pruneRecoverySessions({ openChats: new Set(), limits: budget(1000, bytesBefore - each) });
  assert.equal(fs.existsSync(sessions.sessionPath("recovery-inactive-8")), false, "the oldest that may go");
  assert.equal(fs.existsSync(sessions.sessionPath("recovery-inactive-9")), true);
});

test("History's budget never removes the record an open desktop chat reopens from", async (t) => {
  const { OPEN_CHATS_PATH } = await import("../src/constants.js");
  t.after(() => fs.rmSync(OPEN_CHATS_PATH, { force: true }));
  // Three long-lived chats, untouched for a while, and 14 newer conversations closed since.
  const longLived = ["recovery-taxes", "recovery-trip", "recovery-hiring"];
  longLived.forEach((id, index) => closedRecord(id, index + 1));
  for (let index = 0; index < 14; index++) closedRecord(`recovery-closed-${index}`, index + 10);
  fs.writeFileSync(OPEN_CHATS_PATH, JSON.stringify({ version: 1, activeChatId: "a",
    chats: [...longLived.map((sessionId, index) => ({ id: `chat-${index}`, sessionId })), { id: "chat-new", sessionId: null }] }));
  sessions.pruneRecoverySessions({ limits: budget(10) });
  for (const id of longLived) assert.ok(fs.existsSync(sessions.sessionPath(id)), `${id} is still saved`);
  const closed = sessions.listSessions().filter((entry) => entry.id.startsWith("recovery-closed-"));
  assert.equal(closed.length, 7, "the oldest closed conversations made room");
  assert.ok(!fs.existsSync(sessions.sessionPath("recovery-closed-0")));

  // A chat the user has since closed is an ordinary conversation again.
  fs.writeFileSync(OPEN_CHATS_PATH, JSON.stringify({ version: 1, activeChatId: "a", chats: [{ id: "chat-0", sessionId: "recovery-taxes" }] }));
  sessions.pruneRecoverySessions({ limits: budget(9) });
  assert.ok(fs.existsSync(sessions.sessionPath("recovery-taxes")));
  assert.ok(!fs.existsSync(sessions.sessionPath("recovery-trip")));

  // A list that cannot be read protects everything: nothing is removed on a guess.
  for (let index = 0; index < 5; index++) closedRecord(`recovery-later-${index}`, index + 40);
  fs.writeFileSync(OPEN_CHATS_PATH, "{ not json");
  const before = sessions.listSessions().length;
  sessions.pruneRecoverySessions({ limits: budget(1) });
  assert.equal(sessions.listSessions().length, before);
});

test("overflow chats keep their records through both History and scheduled rotation", async (t) => {
  const { OPEN_CHATS_PATH } = await import("../src/constants.js");
  t.after(() => fs.rmSync(OPEN_CHATS_PATH, { force: true }));
  closedRecord("overflow-chat", 1);
  closedRecord("overflow-run", 2, { scheduled: "weekly" });
  closedRecord("closed-chat", 3);
  fs.writeFileSync(OPEN_CHATS_PATH, JSON.stringify({ version: 1, chats: [],
    moreChats: [{ sessionId: "overflow-chat" }, { sessionId: "overflow-run" }] }));
  sessions.pruneScheduledSessions("weekly", 0);
  sessions.pruneRecoverySessions({ limits: budget(0, 0) });
  assert.deepEqual(sessions.listSessions().map(row => row.id), ["overflow-run", "overflow-chat"]);
});

test("housekeeping never follows a linked sessions or unreadable folder", () => {
  const outside = join(fixture, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, "elsewhere.json"), "{");
  fs.symlinkSync(outside, SESSION_DIR, "junction");
  assert.deepEqual(sessions.listSessions(), []);
  assert.equal(fs.readFileSync(join(outside, "elsewhere.json"), "utf8"), "{");
  assert.throws(() => sessions.loadSession("elsewhere"), /symlink/);
  removeTree(SESSION_DIR);
  sessions.ensureSessionDir();
  fs.symlinkSync(outside, sessions.UNREADABLE_SESSIONS_DIR, "junction");
  const file = sessions.sessionPath("damaged");
  fs.writeFileSync(file, "{");
  assert.throws(() => sessions.loadSession("damaged"), /could not be moved/);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
  assert.deepEqual(fs.readdirSync(outside), ["elsewhere.json"]);
  assert.equal(sessions.unreadableSessions().count, 0);
  assert.deepEqual(sessions.listSessions(), []);
  removeTree(sessions.UNREADABLE_SESSIONS_DIR);
  sessions.listSessions();
  assert.equal(sessions.unreadableSessions().count, 1, "retry a failed move even if the session file has not changed");
});

test("saves are not capped, and a save from before Keep counts as kept", () => {
  // 61 saves made by an older version (no Keep flag): the next save works.
  for (let index = 0; index < 61; index++) rawSession(`manual-${index}`, sessions.serializeSession(state()));
  const saved = sessions.saveSession({ ...state(), kept: true });
  assert.equal(sessions.listSessions().length, 62);
  assert.ok(sessions.listSessions().every((entry) => entry.kept), "manual saves were promised never to be removed automatically");
  sessions.pruneRecoverySessions({ openChats: new Set(), limits: budget(5) });
  assert.equal(sessions.listSessions().length, 62, "kept conversations are never pruned");
  // An automatic save (a chat closing with recovery off) is not kept unless the user kept it.
  const automatic = sessions.saveSession({ ...state([{ role: "user", content: "closing" }]), kept: false }, { automatic: true });
  assert.equal(sessions.loadSession(automatic.id).kept, false);
  assert.equal(sessions.loadSession(saved.id).kept, true);
  assert.equal(sessions.historyStorage().kept, 62);
  assert.equal(sessions.historyStorage().conversations, 63);
});

test("a conversation keeps the name it was given and its Keep, and only records nobody holds are rewritten", () => {
  const conversationId = sessions.makeSessionId();
  rawSession("automatic-older", { ...sessions.serializeSession({ ...state(), conversationId, kept: false }), savedAt: new Date(2020, 0, 1).toISOString(), automatic: true });
  const older = { id: "automatic-older" };
  closedRecord("recovery-named", 3, { conversationId });
  const savedAt = sessions.loadSession("recovery-named").savedAt;
  assert.deepEqual(sessions.updateSavedConversation(["recovery-named"], { title: "  Q3\nvendor   review " }), { updated: 1, held: 0 });
  const named = sessions.loadSession("recovery-named");
  assert.equal(named.title, "Q3 vendor review");
  assert.equal(named.customTitle, true);
  assert.equal(named.savedAt, savedAt, "renaming does not make it newer");
  assert.equal(named.messages.length, 1);
  assert.throws(() => sessions.updateSavedConversation(["recovery-named"], { title: "x".repeat(81) }), /1 to 80/);
  assert.throws(() => sessions.updateSavedConversation(["recovery-named"], { kept: "yes" }), /Invalid/);
  // Keep marks every record; the group is kept when any record is.
  assert.deepEqual(sessions.updateSavedConversation([older.id, "recovery-named"], { kept: true }), { updated: 2, held: 0 });
  const [group] = sessions.groupSessionsByConversation(sessions.listSessions().filter((entry) => entry.conversationId === conversationId));
  assert.equal(group.kept, true);
  assert.equal(group.title, "Q3 vendor review");
  assert.ok(group.bytes > 0);
  // A record a running Gizmo holds is left to it.
  sessions.saveRecovery({ ...state(), conversationId }, "recovery-held", "someone-else");
  assert.deepEqual(sessions.updateSavedConversation(["recovery-held"], { kept: true }), { updated: 0, held: 1 });
  // The name and Keep go with the conversation when it is resumed elsewhere.
  const resumed = sessions.serializeSession({ ...state(), title: named.title, customTitle: true, kept: true });
  assert.equal(resumed.title, "Q3 vendor review");
  assert.equal(resumed.customTitle, true);
  assert.equal(resumed.kept, true);
  // A name that cannot be used falls back to the first message.
  assert.equal(sessions.serializeSession({ ...state(), title: "\n", customTitle: true }).customTitle, undefined);
});

test("renaming, keeping and releasing a record keep the fields a newer release wrote and add no listing defaults (#909)", () => {
  const readRaw = (id) => JSON.parse(fs.readFileSync(sessions.sessionPath(id), "utf8"));
  const future = (payload) => ({ ...payload, futureTopLevel: { from: "newer" },
    messages: payload.messages.map((message) => ({ ...message, futureMessageField: 7 })) });
  rawSession("future-manual", future(sessions.serializeSession({ ...state(), kept: false })));
  assert.deepEqual(sessions.updateSavedConversation(["future-manual"], { title: "Renamed" }), { updated: 1, held: 0 });
  assert.deepEqual(sessions.updateSavedConversation(["future-manual"], { kept: true }), { updated: 1, held: 0 });
  const renamed = readRaw("future-manual");
  assert.deepEqual(renamed.futureTopLevel, { from: "newer" });
  assert.equal(renamed.messages[0].futureMessageField, 7);
  assert.equal(renamed.title, "Renamed");
  assert.equal(renamed.customTitle, true);
  assert.equal(renamed.kept, true);
  for (const field of ["owner", "recovery"]) assert.ok(!Object.hasOwn(renamed, field), `${field} is not written`);
  const listed = sessions.listSessions().find((entry) => entry.id === "future-manual");
  assert.equal(listed.title, "Renamed");
  assert.equal(listed.kept, true);

  // A file without savedAt keeps the date it was listed under.
  const { savedAt: _dropped, ...undated } = sessions.serializeSession(state());
  rawSession("future-undated", undated);
  const listedAt = sessions.loadSession("future-undated").savedAt;
  assert.deepEqual(sessions.updateSavedConversation(["future-undated"], { title: "Dated" }), { updated: 1, held: 0 });
  assert.equal(readRaw("future-undated").savedAt, listedAt);
  assert.ok(!Object.hasOwn(readRaw("future-undated"), "owner"));

  // A chat letting go of its record keeps the newer fields too.
  sessions.saveRecovery(state(), "future-recovery", "owner");
  rawSession("future-recovery", future(readRaw("future-recovery")));
  sessions.releaseRecovery("future-recovery", "owner");
  const released = readRaw("future-recovery");
  assert.equal(released.owner, null);
  assert.equal(released.recovery, true);
  assert.deepEqual(released.futureTopLevel, { from: "newer" });
  assert.equal(released.messages[0].futureMessageField, 7);
  assert.ok(!Object.hasOwn(released, "kept"));
});

test("an automatic save made redundant by a newer record of its conversation is removed; a save the user made stays", () => {
  const conversationId = sessions.makeSessionId();
  const first = [{ role: "user", content: "plan the trip" }];
  const more = [...first, { role: "assistant", content: "Here is a plan." }];
  // Each save in its own millisecond, so they order by time.
  const save = (...args) => { const started = Date.now(); while (Date.now() === started) { /* next millisecond */ } return sessions.saveSession(...args); };
  const manual = save({ ...state(first), conversationId, kept: true });
  const automatic = save({ ...state(first), conversationId, kept: false }, { automatic: true });
  // A different conversation that went another way keeps its own record.
  const forked = save({ ...state([{ role: "user", content: "plan the hike" }]), conversationId, kept: false }, { automatic: true });
  const newest = save({ ...state(more), conversationId, kept: false }, { automatic: true });
  sessions.pruneRecoverySessions({ openChats: new Set() });
  assert.ok(fs.existsSync(manual.file), "a save the user made stays");
  assert.ok(!fs.existsSync(automatic.file), "the newest record holds everything the automatic save held");
  assert.ok(fs.existsSync(forked.file), "a conversation that went on differently is not a copy");
  assert.ok(fs.existsSync(newest.file));
});

test("a normalized transcript is not proof that a newer record kept every stored field", () => {
  const conversationId = sessions.makeSessionId();
  const original = sessions.serializeSession({ ...state(), conversationId });
  closedRecord("new-field", 1, { conversationId, newerField: { keep: true } });
  closedRecord("new-message", 2, { conversationId, messages: [{ ...original.messages[0], newerField: 1 }] });
  closedRecord("duplicate", 3, { conversationId });
  closedRecord("latest", 4, { conversationId });
  sessions.pruneRecoverySessions({ openChats: new Set() });
  assert.deepEqual(sessions.listSessions().map(row => row.id), ["latest", "new-message", "new-field"]);
});

test("housekeeping within budget stats each unchanged conversation once", (t) => {
  for (let index = 0; index < 4; index++) sessions.saveSession(state());
  sessions.listSessions();
  const stats = t.mock.method(fs, "lstatSync");
  syncBuiltinESMExports();
  try { sessions.pruneRecoverySessions({ openChats: new Set() }); }
  finally { stats.mock.restore(); syncBuiltinESMExports(); }
  const files = stats.mock.calls.filter(call => String(call.arguments[0]).startsWith(SESSION_DIR) && String(call.arguments[0]).endsWith(".json"));
  assert.equal(files.length, 4);
});

test("the session listing is stored, so a new process does not read unchanged session files again", async () => {
  for (let index = 0; index < 3; index++) closedRecord(`recovery-listed-${index}`, index + 1);
  const listed = sessions.listSessions().map((entry) => entry.id).sort();
  // A second process: a fresh copy of the module with an empty cache.
  const fresh = await import(`../src/sessions.js?process=${Date.now()}`);
  const reads = mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  let again;
  try { again = fresh.listSessions().map((entry) => entry.id).sort(); }
  finally { reads.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(again, listed);
  const sessionReads = reads.mock.calls.filter((call) => String(call.arguments[0]).startsWith(SESSION_DIR));
  assert.deepEqual(sessionReads, [], "every unchanged session file came from the stored listing");
  // A file that changed is read again.
  closedRecord("recovery-listed-0", 9, { title: "Changed" });
  assert.equal(fresh.listSessions().find((entry) => entry.id === "recovery-listed-0").title, "Changed");
  // A removed session leaves the stored listing at once.
  sessions.deleteSession("recovery-listed-1");
  const { LISTING_PATH } = await import("../src/session-listing-store.js");
  assert.doesNotMatch(fs.readFileSync(LISTING_PATH, "utf8"), /recovery-listed-1/);
});

test("native pre-dispatch and post-result crash snapshots pair every call and mark only unresolved outcomes unknown", async () => {
  const snapshots = []; let executions = 0; let requests = 0;
  const { agent } = await agentWith(async () => ++requests === 1 ? finishReply(callMessage("a", "b"), "tool_calls") : final(), [tool(() => {
    const saved = sessions.loadSession(sessions.listSessions()[0].id);
    snapshots.push(saved.messages);
    executions++;
    return { action: `completed-${executions}` };
  })]);
  await agent.submit("run two fixture operations");
  assert.equal(executions, 2);
  const first = snapshots[0].filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  assert(first.every((result) => result.outcome_unknown && !result.not_executed));
  const second = snapshots[1].filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  assert.equal(second[0].action, "completed-1"); assert(second[1].outcome_unknown);
  const completed = sessions.loadSession(sessions.listSessions()[0].id);
  assert.equal(completed.messages.at(-1).content, "done");
  assert(!completed.messages.some((m) => String(m.content).includes("outcome_unknown")));
  agent.quit();
});

test("bridge recovery marks uncertainty without executing stored host directives on resume", async () => {
  config("TOOL_MODE=bridge\n"); process.env.TOOL_MODE = "bridge"; let requests = 0; let executions = 0;
  const { agent } = await agentWith(async () => ++requests === 1 ? final('edith: fixture_tool({})') : final(), [tool(() => {
    const saved = sessions.loadSession(sessions.listSessions()[0].id);
    assert(saved.messages.at(-1).content.includes('"outcome_unknown":true'));
    executions++; return { ok: true };
  })]);
  await agent.submit("bridge fixture");
  const saved = sessions.listSessions()[0];
  agent.submit("/new");
  await agent.submit(`/resume ${saved.id}`);
  // Two requests: the tool call and the final reply. fixture_tool is a custom
  // mutating tool with no host verification path, so no read-only
  // verification follow-up round is requested (see needsVerificationFollowUp).
  assert.equal(executions, 1); assert.equal(requests, 2);
  const resumed = sessions.listSessions().find((entry) => entry.owner?.token);
  assert.notEqual(resumed.id, saved.id);
  assert.equal(resumed.conversationId, saved.conversationId);
  agent.quit();
});

test("a resumed conversation lists once and deletes as a whole", async () => {
  config("TOOL_MODE=bridge\n"); process.env.TOOL_MODE = "bridge";
  const { agent } = await agentWith(async () => final());
  await agent.submit("first task");
  await agent.submit("/save");
  const manual = sessions.listSessions().find((entry) => !entry.recovery);
  agent.submit("/new");
  await agent.submit(`/resume ${manual.id}`);
  await agent.submit("continue the task");
  const records = sessions.listSessions().filter((entry) => entry.conversationId === manual.conversationId);
  assert.ok(records.length >= 2, "the manual save stays and a recovery record continues it");
  const grouped = sessions.groupSessionsByConversation(sessions.listSessions())
    .filter((entry) => entry.conversationId === manual.conversationId);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].id, records[0].id, "the newest record represents the conversation");
  assert.deepEqual(new Set(grouped[0].ids), new Set(records.map((entry) => entry.id)));
  await agent.submit(`/sessions delete ${grouped[0].ids.join(" ")}`);
  assert.equal(sessions.listSessions().filter((entry) => entry.conversationId === manual.conversationId).length, 0);
  agent.quit();
});

test("resume requires explicit workspace choice, retains model and mode metadata, and never replays native requests", async () => {
  const saved = sessions.saveSession({ ...state(paired()), workspace: join(fixture, "other-workspace"), summary: "keep this requirement" });
  let requests = 0; let outgoing;
  const { agent, ui } = await agentWith(async (messages, _delta, _signal, options) => { requests++; outgoing = messages; assert.equal(options.mode, "native"); return final(); });
  await agent.submit("/tools bridge");
  const savedConfig = fs.readFileSync(CONFIG_PATH, "utf8");
  await agent.submit(`/resume ${saved.id}`);
  assert.deepEqual(agent.conversation, []); assert.equal(requests, 0);
  const refusal = ui.events.find((e) => e[1] === "Sessions")?.[2];
  assert.match(refusal, /another folder.*--here/);
  assert.ok(!refusal.includes(saved.id) && !refusal.includes(workspace) && !refusal.includes("other-workspace"));
  await agent.submit(`/resume ${saved.id} --here`);
  assert.equal(requests, 0); assert.equal(process.cwd(), workspace);
  assert.equal(process.env.MODEL, "fixture-current"); assert.equal(process.env.TOOL_MODE, "bridge");
  assert.equal(fs.readFileSync(CONFIG_PATH, "utf8"), savedConfig);
  assert.equal(agent.conversation.length, 5);
  assert(agent.conversation[0].content.includes("keep this requirement"));
  assert(ui.events.some((e) => e[1] === "SESSION" && e[2].includes("saved-model")));
  await agent.submit("inspect state before any retry");
  assert.equal(requests, 1);
  assert(outgoing.some((m) => m.content?.includes("never replay them automatically")));
  assert(outgoing.some((m) => m.content?.includes("Old paths/results may not apply")));
  agent.quit();
});

test("session commands guard active requests and reset prevents stale recovery writes", async () => {
  const saved = sessions.saveSession(state());
  const entered = Promise.withResolvers(); const done = Promise.withResolvers();
  const { agent, ui } = await agentWith(async () => finishReply(callMessage("a"), "tool_calls"), [tool(() => { entered.resolve(); return done.promise; })]);
  const turn = agent.submit("running operation"); await entered.promise;
  const id = sessions.listSessions().find((entry) => entry.recovery).id;
  for (const command of ["/save", "/sessions", `/resume ${saved.id}`, `/sessions delete ${saved.id}`]) await agent.submit(command);
  assert.equal(ui.events.filter((e) => String(e[2]).includes("A request is active")).length, 4);
  const recoveryBefore = sessions.loadSession(id).messages;
  agent.submit("/new"); await turn;
  done.resolve({ action: "late completion" }); await new Promise(setImmediate);
  assert.deepEqual(agent.conversation, []);
  assert.deepEqual(sessions.loadSession(id).messages, recoveryBefore);
  assert.equal(sessions.loadSession(id).owner, null);
  agent.quit();
});

test("a malformed native call does not poison the conversation: later calls still checkpoint and run", async () => {
  const { storableAssistantMessage } = await import("../src/protocol.js");
  const callWith = (args) => ({ role: "assistant", content: null, tool_calls: [{ id: "x", type: "function", function: { name: "fixture_tool", arguments: args } }] });
  for (const unstorable of ['{"oops": ', "", "  ", "null", "[]", '"text"', undefined]) {
    assert.equal(storableAssistantMessage(callWith(unstorable)).tool_calls[0].function.arguments, "{}", String(unstorable));
  }
  const kept = callWith('{"a":1}');
  assert.equal(storableAssistantMessage(kept), kept, "a storable message is kept as it is");

  for (const malformed of ['{"oops": ', "null", "[]"]) {
    let executions = 0; let requests = 0;
    const broken = { role: "assistant", content: null, tool_calls: [{ id: "bad", type: "function", function: { name: "fixture_tool", arguments: malformed } }] };
    const api = async () => {
      requests++;
      if (requests === 1) return finishReply(broken, "tool_calls");
      if (requests === 3) return finishReply(callMessage("good"), "tool_calls");
      return final(requests === 2 ? "corrected" : "done");
    };
    const { agent, ui } = await agentWith(api, [tool(() => { executions++; return { ok: true }; })]);
    await agent.submit("first request");
    // A later request in the same chat: a valid call must be checkpointed and run.
    await agent.submit("second request");
    assert.equal(executions, 1, `arguments ${JSON.stringify(malformed)}`);
    assert.equal(ui.events.some((event) => event[1] === "RECOVERY ERROR"), false, JSON.stringify(ui.events.filter((event) => event[1] === "RECOVERY ERROR")));
    // The stored call has storable arguments, and its error result says what was wrong.
    const stored = agent.conversation.find((message) => message.tool_calls?.[0]?.id === "bad");
    assert.equal(stored.tool_calls[0].function.arguments, "{}");
    assert.doesNotThrow(() => sessions.validateSessionMessages(agent.conversation));
    assert.match(agent.conversation.find((message) => message.tool_call_id === "bad").content, /not_executed/);
    agent.quit();
  }
});

test("a skill named after a file with spaces, dots or non-ASCII letters is stored with the task", () => {
  const evidence = { version: 1, taskId: 'task-1', actions: [], observations: [] };
  const method = (name) => ({ name, input: { name }, receipt: 'skill_loaded' });
  const names = ['weekly report', 'inbox.v2', 'Prüfung'];
  const saved = sessions.serializeSession({ ...state(), taskEvidence: evidence, taskWorkspace: { taskId: 'task-1', plan: [], methods: names.map(method) } });
  assert.deepEqual(saved.taskWorkspace.methods.map((entry) => entry.name), names);
  assert.deepEqual(saved.activeSkills, names);
  // A name that cannot be stored is left out instead of failing every checkpoint of the task.
  const mixed = sessions.serializeSession({ ...state(), taskEvidence: evidence,
    taskWorkspace: { taskId: 'task-1', plan: [], methods: [method('x'.repeat(65)), method('a/b'), method('line\nbreak'), method('kept')] } });
  assert.deepEqual(mixed.taskWorkspace.methods.map((entry) => entry.name), ['kept']);
  // A forged receipt is still refused.
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: evidence,
    taskWorkspace: { taskId: 'task-1', plan: [], methods: [{ ...method('weekly report'), receipt: 'verified' }] } }), /task method/i);
});

test("a timestamp change while answering a question does not block the next change", async () => {
  const api = scripted(callsWith("ask_user", { question: "When should the bot run?" }),
    finishReply(callMessage("create"), "tool_calls"), final());
  const snapshots = [];
  const { agent, ui } = await agentWith(api, [tool(() => {
    snapshots.push(sessions.loadSession(agent.recoveryId).messages);
    return { ok: true };
  })]);
  const id = agent.recoveryId;
  ui.askUser = async () => {
    fs.utimesSync(sessions.sessionPath(id), 1, 1);
    return "Every morning";
  };
  try {
    await agent.submit("Create a daily inbox bot");
    assert.deepEqual(ui.events.filter(event => event[1] === "RECOVERY ERROR"), []);
    assert.equal(snapshots.length, 1);
    const results = snapshots[0].filter(message => message.role === "tool").map(message => JSON.parse(message.content));
    assert.equal(results[0].answer, "Every morning");
    assert.equal(results[1].outcome_unknown, true, "the pending change was saved before dispatch");
    assert.equal(sessions.loadSession(id).messages.at(-1).content, "done");
  } finally { await agent.quit(); }
});

test("a removed checkpoint is replaced under a fresh id before a change runs and reused on later requests", async () => {
  const api = scripted(final("Ready"), finishReply(callMessage("change"), "tool_calls"), final(), final("Still here"));
  const snapshots = [];
  const { agent, ui } = await agentWith(api, [tool(() => {
    snapshots.push(sessions.loadSession(agent.reopenSessionId));
    return { ok: true };
  })]);
  const { recoveryId: old, conversationId } = agent;
  try {
    await agent.submit("Start a conversation");
    fs.unlinkSync(sessions.sessionPath(old));
    await agent.submit("Change something");
    const fresh = agent.recoveryId;
    assert.notEqual(fresh, old);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].id, fresh);
    assert.equal(snapshots[0].conversationId, conversationId);
    assert.equal(JSON.parse(snapshots[0].messages.at(-1).content).outcome_unknown, true);
    assert.equal(sessions.loadSession(fresh).messages.at(-1).content, "done");
    await agent.submit("Can you still answer?");
    assert.deepEqual(ui.events.filter(event => event[1] === "RECOVERY ERROR"), []);
    assert.equal(agent.recoveryId, fresh);
    assert.deepEqual(sessions.loadSession(fresh).messages, agent.conversation);
    assert.deepEqual(fs.readdirSync(SESSION_DIR), [fresh + ".json"]);
  } finally { await agent.quit(); }
});

test("a turn saves the live chat separately from an edited checkpoint, even when the edit kept its owner", async () => {
  const { agent, ui } = await agentWith(scripted(final("Ready"), final("Continuing")));
  const { recoveryId: old, conversationId } = agent;
  const path = sessions.sessionPath(old);
  let edited;
  try {
    await agent.submit("Keep this chat");
    await agent.submit("/save");
    const manual = agent.reopenSessionId;
    edited = fs.readFileSync(path, "utf8").replace("Ready", "Someone else's edit");
    fs.writeFileSync(path, edited);
    await agent.submit("Continue here");
    assert.deepEqual(ui.events.filter(event => event[1] === "RECOVERY ERROR"), []);
    assert.notEqual(agent.recoveryId, old);
    assert.equal(agent.reopenSessionId, agent.recoveryId);
    const current = sessions.loadSession(agent.recoveryId);
    assert.equal(current.conversationId, conversationId);
    assert.equal(current.kept, true);
    assert.deepEqual(current.messages, agent.conversation);
    assert.equal(current.messages[1].content, "Ready");
    assert.equal(sessions.loadSession(manual).messages.at(-1).content, "Ready");
  } finally { await agent.quit(); }
  assert.equal(fs.readFileSync(path, "utf8"), edited);
  assert.equal(sessions.loadSession(agent.recoveryId).owner, null);
});

test("a failed save under a fresh name blocks dispatch and keeps the last good reopen target", async (t) => {
  const api = scripted(final("Ready"), finishReply(callMessage("change"), "tool_calls"), final());
  let executions = 0;
  const { agent, ui } = await agentWith(api, [tool(() => { executions++; })]);
  const old = agent.recoveryId;
  await agent.submit("Start a conversation");
  await agent.submit("/save");
  const manual = agent.reopenSessionId;
  fs.unlinkSync(sessions.sessionPath(old));
  const rename = fs.renameSync;
  const denied = t.mock.method(fs, "renameSync", (from, to) => {
    if (to.startsWith(join(SESSION_DIR, "recovery-"))) throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await agent.submit("Change something");
    assert.equal(executions, 0);
    assert.equal(JSON.parse(agent.conversation.find(message => message.role === "tool").content).not_executed, true);
    assert.ok(ui.events.some(event => event[1] === "RECOVERY ERROR" && /fixture disk full/.test(event[2])));
    assert.equal(agent.recoveryId, old);
    assert.equal(agent.reopenSessionId, manual);
    assert.deepEqual(fs.readdirSync(SESSION_DIR), [manual + ".json"]);
  } finally { denied.mock.restore(); syncBuiltinESMExports(); }
  try {
    await agent.submit("Continue chatting");
    assert.notEqual(agent.recoveryId, old);
    assert.equal(agent.reopenSessionId, agent.recoveryId);
    assert.deepEqual(sessions.loadSession(agent.recoveryId).messages, agent.conversation);
    assert.equal(executions, 0, "the blocked change was not replayed");
  } finally { await agent.quit(); }
});

test("checkpoint failure fails closed for mutation but permits read-only and pure chat", async () => {
  for (const effect of ["mutating", "read-only"]) {
    let executions = 0; let requests = 0;
    const { agent, ui } = await agentWith(async () => ++requests === 1 ? finishReply(callMessage("a"), "tool_calls") : final(),
      [tool(() => { executions++; return { ok: true }; }, effect)], { saveRecovery: () => { throw new Error("fixture disk full"); } });
    await agent.submit("fixture checkpoint failure");
    assert.equal(executions, effect === "mutating" ? 0 : 1);
    assert(ui.events.some((e) => e[1] === "RECOVERY ERROR" && e[2].includes("fixture disk full")));
    if (effect === "mutating") assert(JSON.parse(agent.conversation.find((m) => m.role === "tool").content).not_executed);
    assert.equal(agent.conversation.at(-1).content, "done"); agent.quit();
  }
  const { agent } = await agentWith(async () => final("pure chat"), [], { saveRecovery: () => { throw new Error("fixture disk full"); } });
  await agent.submit("chat fixture"); assert.equal(agent.conversation.at(-1).content, "pure chat"); agent.quit();
});

test("a legacy opt-out cannot bypass required pre-dispatch checkpoints", async () => {
  config("RECOVERY_ENABLED=0\n"); let executions = 0; let requests = 0;
  const { agent, ui } = await agentWith(async () => ++requests === 1 ? finishReply(callMessage("a"), "tool_calls") : final(), [tool(() => { executions++; return { ok: true }; })],
    { saveRecovery: () => { throw new Error("fixture disk full"); } });
  await agent.submit("sensitive fixture");
  assert.match(JSON.parse(agent.conversation.find(message => message.role === "tool").content).error, /Fix session storage before retrying/);
  assert.equal(executions, 0); assert.deepEqual(sessions.listSessions(), []);
  await agent.submit("/save"); const saved = sessions.listSessions()[0]; assert(saved && !saved.recovery);
  await agent.submit("/sessions"); assert(ui.events.some((e) => String(e[2]).includes(saved.id)));
  await agent.submit(`/sessions delete ${saved.id}`); assert.deepEqual(sessions.listSessions(), []);
  assert.deepEqual(readTunables({ RECOVERY_ENABLED: "invalid" }).warnings, []);
  agent.quit();
});

test("/sessions says how many conversations could not be read, in History's words (#778)", async () => {
  config("");
  const { agent, ui } = await agentWith(async () => final(), []);
  const kept = sessions.saveSession(state([{ role: "user", content: "kept fixture" }]));
  const damaged = sessions.saveSession(state([{ role: "user", content: "damaged fixture" }]));
  fs.writeFileSync(damaged.file, "{ \"version\": ");
  await agent.submit("/sessions");
  const shown = ui.events.map((event) => String(event[2] ?? "")).find((text) => text.includes(kept.id));
  assert.ok(shown, "the readable conversation is listed");
  assert.ok(shown.startsWith("1 conversation could not be read (kept in "), shown);
  assert.match(shown, /sessions\/unreadable\)\./);
  assert.ok(!shown.includes(damaged.id), "the damaged one is not listed");
  agent.quit();
});

test("saved session content is not exposed through built-in file content tools", async () => {
  const saved = sessions.saveSession(state([{ role: "user", content: "sensitive-fixture-marker" }]));
  const read = await TOOL_REGISTRY.read_file({ filename: saved.file });
  assert(read.error);
  const search = await TOOL_REGISTRY.search_files({ path: SESSION_DIR, pattern: "sensitive-fixture-marker" });
  assert(!JSON.stringify(search.matches || []).includes("sensitive-fixture-marker"));
  const info = await TOOL_REGISTRY.file_info({ path: saved.file });
  for (const field of ["lines", "characters", "crlf", "binary"]) assert.equal(info[field], undefined);
  const ordinary = join(workspace, "ordinary-info.txt");
  fs.writeFileSync(ordinary, "ordinary\r\ntext\r\n");
  const publicInfo = await TOOL_REGISTRY.file_info({ path: ordinary });
  assert.equal(publicInfo.lines, 3);
  assert.equal(publicInfo.characters, 16);
  assert.equal(publicInfo.crlf, true);
  assert.equal(publicInfo.binary, false);
});

test("session hardlink aliases are private for direct and recursive content tools", async () => {
  const marker = "private-hardlink-session-marker";
  const saved = sessions.saveSession(state([{ role: "user", content: marker }]));
  const directory = fs.mkdtempSync(join(workspace, "hardlink-aliases-"));
  try {
    const alias = join(directory, "alias.json");
    fs.linkSync(saved.file, alias);
    assert((await TOOL_REGISTRY.read_file({ filename: alias })).error);
    assert((await TOOL_REGISTRY.search_files({ path: alias, pattern: marker })).error);
    const recursive = await TOOL_REGISTRY.search_files({ path: directory, pattern: marker });
    assert.equal(recursive.matches.length, 0);
    const info = await TOOL_REGISTRY.file_info({ path: alias });
    for (const field of ["lines", "characters", "crlf", "binary"]) assert.equal(info[field], undefined);
    // Ordinary hardlinks remain inspectable; policy checks identity, not just nlink.
    const ordinary = join(directory, "ordinary.txt");
    fs.writeFileSync(ordinary, "public fixture\n");
    const publicAlias = join(directory, "public-alias.txt");
    fs.linkSync(ordinary, publicAlias);
    assert.equal((await TOOL_REGISTRY.read_file({ filename: publicAlias })).content, "public fixture\n");
  } finally { removeTree(directory); }
});

test("simultaneous resume instances keep logical identity but never reclaim or overwrite a physical checkpoint", async () => {
  const source = sessions.saveRecovery(state(paired()), "recovery-source", "source-owner");
  sessions.releaseRecovery(source.id, "source-owner");
  const sourceBytes = fs.readFileSync(source.file, "utf8");
  const one = await agentWith(); const two = await agentWith();
  await Promise.all([one.agent.submit(`/resume ${source.id}`), two.agent.submit(`/resume ${source.id}`)]);
  const active = sessions.listSessions().filter((entry) => entry.owner?.token);
  assert.equal(active.length, 2);
  assert.notEqual(active[0].id, active[1].id);
  assert.equal(active[0].conversationId, active[1].conversationId);
  assert.equal(active[0].conversationId, sessions.loadSession(source.id).conversationId);
  assert.equal(fs.readFileSync(source.file, "utf8"), sourceBytes);
  assert.throws(() => sessions.saveRecovery(state(), source.id, "new-owner"), /never reclaimed/);
  await Promise.all([one.agent.submit("first instance task"), two.agent.submit("second instance task")]);
  const histories = active.map((entry) => sessions.loadSession(entry.id).messages.map((m) => m.content).join("\n"));
  assert(histories.some((text) => text.includes("first instance task") && !text.includes("second instance task")));
  assert(histories.some((text) => text.includes("second instance task") && !text.includes("first instance task")));
  one.agent.quit(); two.agent.quit();
});

test("missing workspace in legacy sessions requires explicit acknowledgment", async () => {
  const payload = sessions.serializeSession(state()); delete payload.workspace;
  rawSession("legacy-workspace", payload);
  const { agent, ui } = await agentWith();
  await agent.submit("/resume legacy-workspace");
  assert.deepEqual(agent.conversation, []);
  assert(ui.events.some((e) => /original folder is unknown.*--here/.test(e[2])));
  await agent.submit("/resume legacy-workspace --here");
  assert.equal(agent.conversation[0].content, "fixture task");
  agent.quit();
});

test("recovery cleanup removes crashed-writer temporary files but retains live/unknown writers", () => {
  sessions.ensureSessionDir();
  const suffix = "12345678-1234-1234-1234-123456789abc";
  const stale = join(SESSION_DIR, `.session-987654321-${suffix}.tmp`);
  const live = join(SESSION_DIR, `.session-${process.pid}-${suffix}.tmp`);
  const unknown = join(SESSION_DIR, ".unrecognized.tmp");
  for (const file of [stale, live, unknown]) fs.writeFileSync(file, "partial fixture data");
  const originalKill = process.kill;
  const kill = mock.method(process, "kill", (pid, signal) => {
    if (pid === 987654321) throw Object.assign(new Error("fixture dead owner"), { code: "ESRCH" });
    return originalKill(pid, signal);
  });
  try { sessions.pruneRecoverySessions(); } finally { kill.mock.restore(); }
  assert(!fs.existsSync(stale)); assert(fs.existsSync(live)); assert(fs.existsSync(unknown));
});

// --- Checkpoints during a task: written without holding the thread ------------
const recoveryId = () => `recovery-${sessions.makeSessionId()}`;

test("an asynchronous checkpoint saves the conversation as it was at the call", async () => {
  const id = recoveryId();
  const saved = await sessions.saveRecoveryAsync(state(paired()), id, "owner");
  assert.equal(saved.id, id);
  const loaded = sessions.loadSession(id);
  assert.equal(loaded.recovery, true);
  assert.equal(loaded.owner.token, "owner");
  assert.deepEqual(loaded.messages, sessions.serializeSession(state(paired())).messages);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`], "no temporary file is left");
  // Changes made while the file is being written are not part of it.
  const messages = [{ role: "user", content: "before" }];
  const pending = sessions.saveRecoveryAsync(state(messages), id, "owner");
  messages[0].content = "after";
  messages.push({ role: "assistant", content: "later" });
  await pending;
  assert.deepEqual(sessions.loadSession(id).messages.map((message) => message.content), ["before"]);
  // It is listed from what was written, like any other save.
  const reread = sessions.loadSession(id);
  const listed = sessions.listSessions().find((entry) => entry.id === id);
  assert.deepEqual(listed, { id, file: reread.file, title: reread.title, savedAt: reread.savedAt, model: reread.model, workspace: reread.workspace,
    toolMode: reread.toolMode, conversationId: reread.conversationId, recovery: true, owner: reread.owner, kept: reread.kept, messageCount: reread.messages.length });
  // The same ownership and validation rules as the synchronous checkpoint.
  await assert.rejects(sessions.saveRecoveryAsync(state(), id, "other-owner"), /another instance/);
  await assert.rejects(sessions.saveRecoveryAsync(state([{ role: "tool", content: "orphan" }]), id, "owner"), /Invalid session message/);
  await assert.rejects(sessions.saveRecoveryAsync(state(), id, ""), /owner token/);
});

test("an asynchronous checkpoint that finishes after a later save, release or delete changes nothing", async () => {
  const id = recoveryId();
  const older = sessions.saveRecoveryAsync(state([{ role: "user", content: "older" }]), id, "owner");
  sessions.saveRecovery(state([{ role: "user", content: "newer" }]), id, "owner");
  assert.equal((await older).superseded, true);
  assert.equal(sessions.loadSession(id).messages[0].content, "newer");
  // Two asynchronous checkpoints: whichever is written last, the later call stays.
  const [first, second] = [sessions.saveRecoveryAsync(state([{ role: "user", content: "first" }]), id, "owner"),
    sessions.saveRecoveryAsync(state([{ role: "user", content: "second" }]), id, "owner")];
  await Promise.all([first, second]);
  assert.equal(sessions.loadSession(id).messages[0].content, "second");
  // Released while a checkpoint is being written: it stays released.
  const late = sessions.saveRecoveryAsync(state([{ role: "user", content: "late" }]), id, "owner");
  sessions.releaseRecovery(id, "owner");
  assert.equal((await late).superseded, true);
  assert.equal(sessions.loadSession(id).owner, null);
  assert.equal(sessions.loadSession(id).messages[0].content, "second");
  // Deleted while a checkpoint is being written: it stays deleted.
  const other = recoveryId();
  await sessions.saveRecoveryAsync(state(), other, "owner");
  const gone = sessions.saveRecoveryAsync(state([{ role: "user", content: "again" }]), other, "owner");
  sessions.deleteSession(other, "owner");
  assert.equal((await gone).superseded, true);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`], "only the released record, and no temporary files");
});

test("overlapping checkpoints follow a fresh id in issue order, including across a synchronous save", async (t) => {
  const old = recoveryId(), options = { allowNewId: true };
  const { file } = sessions.saveRecovery(state(), old, "owner");
  fs.unlinkSync(file);
  // Hold the second snapshot until the first has chosen its new name.
  const gate = Promise.withResolvers();
  const open = fs.promises.open;
  let calls = 0;
  const delay = t.mock.method(fs.promises, "open", async (...args) => {
    if (++calls === 2) await gate.promise;
    return open(...args);
  });
  syncBuiltinESMExports();
  const first = sessions.saveRecoveryAsync(state(), old, "owner", options);
  const second = sessions.saveRecoveryAsync(state(paired()), old, "owner", options);
  let fresh;
  try { fresh = (await first).id; }
  finally { gate.resolve(); delay.mock.restore(); syncBuiltinESMExports(); }
  assert.notEqual(fresh, old);
  assert.equal((await second).id, fresh);
  assert.deepEqual(sessions.loadSession(fresh).messages, paired());
  assert.equal(sessions.savedSessionInfo(fresh).file, sessions.sessionPath(fresh));
  fs.unlinkSync(sessions.sessionPath(fresh));
  const pending = sessions.saveRecoveryAsync(state(), fresh, "owner", options);
  const latest = sessions.saveRecovery(state(paired()), fresh, "owner", options);
  assert.equal((await pending).superseded, true);
  assert.deepEqual(sessions.loadSession(latest.id).messages, paired());
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [latest.id + ".json"]);
});

test("a released chat cannot create a new checkpoint from an outstanding write after a replacement", async () => {
  const id = recoveryId();
  sessions.saveRecovery(state(), id, "owner");
  const pending = sessions.saveRecoveryAsync(state(paired()), id, "owner", { allowNewId: true });
  const replacement = sessions.serializeSession(state([{ role: "user", content: "manual save" }]));
  rawSession(id, replacement);
  sessions.releaseRecovery(id, "owner");
  assert.equal((await pending).superseded, true);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [id + ".json"]);
  assert.deepEqual(sessions.loadSession(id).messages, replacement.messages);
});

test("timestamp-only changes to checkpoints from both writers preserve the same recovery id", async () => {
  const id = recoveryId();
  const { file } = sessions.saveRecovery(state(), id, "owner");
  fs.utimesSync(file, 1, 1);
  await sessions.saveRecoveryAsync(state([{ role: "user", content: "é".repeat(500_000) }]), id, "owner");
  fs.utimesSync(file, 2, 2);
  sessions.saveRecovery(state(paired()), id, "owner");
  assert.deepEqual(sessions.loadSession(id).messages, paired());
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`]);
});

test("even a same-size edit keeping the recovery owner and save time prevents replacement", async () => {
  const id = recoveryId();
  const { file } = sessions.saveRecovery(state(), id, "owner");
  const pending = sessions.saveRecoveryAsync(state(paired()), id, "owner");
  const edited = fs.readFileSync(file, "utf8").replaceAll("fixture task", "altered task");
  fs.writeFileSync(file, edited);
  fs.utimesSync(file, 1, 1);
  await assert.rejects(pending, { code: "ESTALE" });
  assert.throws(() => sessions.saveRecovery(state(), id, "owner"), { code: "ESTALE" });
  assert.equal(fs.readFileSync(file, "utf8"), edited);
});

test("a replacement file with identical checkpoint bytes is still a different file", () => {
  const id = recoveryId();
  const { file } = sessions.saveRecovery(state(), id, "owner");
  const copy = file + ".copy";
  fs.copyFileSync(file, copy);
  fs.renameSync(copy, file);
  fs.utimesSync(file, 1, 1);
  assert.throws(() => sessions.saveRecovery(state(paired()), id, "owner"), { code: "ESTALE" });
  assert.deepEqual(sessions.loadSession(id).messages, state().messages);
});

test("a checkpoint cannot overwrite a replacement record or resurrect a record another writer removed", async () => {
  const id = recoveryId();
  const original = sessions.saveRecovery(state(), id, "owner");
  const pending = sessions.saveRecoveryAsync(state(), id, "owner");
  const replacement = sessions.serializeSession(state([{ role: "user", content: "manual save" }]));
  rawSession(id, replacement);
  await assert.rejects(pending, /changed|manual save/);
  assert.throws(() => sessions.saveRecovery(state(), id, "owner"), /changed|manual save/);
  assert.deepEqual(JSON.parse(fs.readFileSync(original.file, "utf8")), replacement);
  const other = recoveryId();
  const saved = sessions.saveRecovery(state(), other, "owner");
  const delayed = sessions.saveRecoveryAsync(state(), other, "owner");
  fs.unlinkSync(saved.file);
  await assert.rejects(delayed, /changed|removed/);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`]);
});

test("simultaneous first checkpoints cannot claim the same id for different owners", async () => {
  const id = recoveryId();
  const first = sessions.saveRecoveryAsync(state(), id, "owner-one");
  const second = sessions.saveRecoveryAsync(state(), id, "owner-two");
  const results = await Promise.allSettled([first, second]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(sessions.loadSession(id).owner.token, "owner-one");
});

test("a second owner cannot claim a checkpoint while its file is temporarily missing", async () => {
  const id = recoveryId();
  const { file } = sessions.saveRecovery(state(), id, "owner-one");
  fs.renameSync(file, file + ".held");
  const other = sessions.saveRecoveryAsync(state(paired()), id, "owner-two");
  fs.renameSync(file + ".held", file);
  fs.utimesSync(file, 1, 1);
  await assert.rejects(other, /another instance/);
  assert.equal(sessions.loadSession(id).owner.token, "owner-one");
  await sessions.saveRecoveryAsync(state(paired()), id, "owner-one");
  assert.deepEqual(sessions.loadSession(id).messages, paired());
});

test("a chat released during its first checkpoint keeps a readable, unowned record", async () => {
  const id = recoveryId();
  const pending = sessions.saveRecoveryAsync(state(), id, "owner");
  sessions.releaseRecovery(id, "owner");
  await pending;
  const saved = sessions.loadSession(id);
  assert.equal(saved.owner, null);
  assert.deepEqual(saved.messages, state().messages);
});

test("a failed deletion leaves the latest checkpoint free to finish", async (t) => {
  const id = recoveryId();
  const saved = sessions.saveRecovery(state(), id, "owner");
  const pending = sessions.saveRecoveryAsync(state([{ role: "user", content: "newer" }]), id, "owner");
  const unlink = fs.unlinkSync;
  const mock = t.mock.method(fs, "unlinkSync", path => {
    if (path === saved.file) throw new Error("delete failed");
    return unlink(path);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => sessions.deleteSession(id, "owner"), /delete failed/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  await pending;
  assert.equal(sessions.loadSession(id).messages[0].content, "newer");
});

test("a busy checkpoint rename rechecks the destination before retrying", (t) => {
  const id = recoveryId();
  const { file } = sessions.saveRecovery(state(), id, "owner");
  fs.utimesSync(file, 1, 1); // The first check must verify the old bytes.
  const replacement = sessions.serializeSession(state([{ role: "user", content: "replacement" }]));
  const rename = fs.renameSync;
  let first = true;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (first && to === file) {
      first = false;
      rawSession(id, replacement);
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => sessions.saveRecovery(state(), id, "owner"), /changed/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(first, false, "the first rename was attempted");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), replacement);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`]);
});

test("a concurrent History edit keeps its record through deletion and automatic cleanup", () => {
  const id = "editing-history";
  closedRecord(id, 1, { conversationId: id });
  closedRecord("editing-history-newer", 2, { conversationId: id, messages: [{ role: "user", content: "another branch" }] });
  const file = sessions.sessionPath(id);
  fs.writeFileSync(file + ".lock", "");
  sessions.pruneRecoverySessions({ openChats: new Set(), limits: budget(0) });
  assert.ok(fs.existsSync(file));
  assert.ok(sessions.sessionExists("editing-history-newer"), "skip the whole conversation before deleting any records");
  assert.throws(() => sessions.deleteSession(id), { code: "ELOCKED" });
  assert.ok(fs.existsSync(file));
});

test("neither checkpoint writer removes a temporary file it could not create", async (t) => {
  const { Worker } = await import("node:worker_threads");
  const open = fs.promises.open, post = Worker.prototype.postMessage;
  const occupied = [];
  function collide(path) {
    fs.writeFileSync(path, "another writer");
    occupied.push(path);
  }
  const opening = t.mock.method(fs.promises, "open", function(path, flags, ...args) {
    if (flags === "wx") collide(path);
    return open.call(this, path, flags, ...args);
  });
  t.mock.method(Worker.prototype, "postMessage", function(message, ...args) {
    if (message?.temporary) collide(message.temporary);
    return post.call(this, message, ...args);
  });
  syncBuiltinESMExports();
  try {
    for (const size of [10, 600_000]) {
      const snapshot = state([{ role: "user", content: "x".repeat(size) }]);
      await assert.rejects(sessions.saveRecoveryAsync(snapshot, recoveryId(), "owner"), { code: "EEXIST" });
    }
  } finally { opening.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(occupied.length, 2);
  for (const path of occupied) assert.equal(fs.readFileSync(path, "utf8"), "another writer");
});

test("a large conversation is serialized and written by the worker thread, a small one with asynchronous I/O", async () => {
  const opens = mock.method(fs.promises, "open");
  const syncOpens = mock.method(fs, "openSync");
  syncBuiltinESMExports();
  const small = recoveryId(), large = recoveryId();
  try {
    await sessions.saveRecoveryAsync(state(), small, "owner");
    assert.equal(opens.mock.callCount(), 1, "the small record is written from this thread, asynchronously");
    await sessions.saveRecoveryAsync(state([{ role: "user", content: "x".repeat(600_000) }]), large, "owner");
    assert.equal(opens.mock.callCount(), 1, "the large record is not written from this thread");
    // Only the directory entry is flushed here (POSIX); no session file is opened synchronously.
    assert.equal(syncOpens.mock.calls.filter((call) => String(call.arguments[0]).endsWith(".tmp")).length, 0);
    await assert.rejects(sessions.saveRecoveryAsync(state([{ role: "user", content: "x".repeat(MAX_SESSION_BYTES + 1) }]), recoveryId(), "owner"), /byte limit/);
  } finally { opens.mock.restore(); syncOpens.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(sessions.loadSession(large).messages[0].content.length, 600_000);
  assert.deepEqual(fs.readdirSync(SESSION_DIR).sort(), [`${small}.json`, `${large}.json`].sort());
});

test("two saves in the same millisecond keep their order in the listing (#450)", () => {
  const conversationId = sessions.makeSessionId();
  const clock = mock.method(Date, "now", () => Date.parse("2026-11-30T12:00:00.000Z"));
  try {
    const ids = [];
    for (let index = 0; index < 20; index++) ids.push(sessions.saveSession({ ...state([{ role: "user", content: `save ${index}` }]), conversationId }).id);
    const listed = sessions.listSessions().filter((entry) => ids.includes(entry.id)).map((entry) => entry.id);
    assert.deepEqual(listed, ids.toReversed(), "newest save first, whatever the random part of its id");
    assert.equal(sessions.groupSessionsByConversation(sessions.listSessions()).find((group) => group.conversationId === conversationId).id, ids.at(-1));
  } finally { clock.mock.restore(); }
});

test("only an explicit user follow-up survives session validation", () => {
  const [update, ordinary, other] = sessions.validateSessionMessages([
    { role: "user", content: "Just the price.", follow_up: true },
    { role: "user", content: "Another question.", follow_up: "yes" },
    { role: "assistant", content: "Which task?", follow_up: true },
  ]);
  assert.equal(update.follow_up, true);
  assert.equal("follow_up" in ordinary, false);
  assert.equal("follow_up" in other, false);
});

// #789: a user message records the tool groups its turn loaded, so a
// request can send their tools after it; 6.4 drops the field.
test("a user message keeps the tool groups its turn loaded, and nothing else under that name", () => {
  const [kept, mixed, other] = sessions.validateSessionMessages([
    { role: "user", content: "Open example.com", tool_groups: ["browser", "bots"] },
    { role: "user", content: "x", tool_groups: ["ok", "Bad Id", 7, "../x"] },
    { role: "assistant", content: "y", tool_groups: ["browser"] },
  ]);
  assert.deepEqual(kept.tool_groups, ["browser", "bots"]);
  assert.deepEqual(mixed.tool_groups, ["ok"]);
  assert.equal("tool_groups" in other, false);
});
