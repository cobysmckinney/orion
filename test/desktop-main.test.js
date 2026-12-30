// The desktop app's main process: the open-chat list, what happens to chats
// when the window closes, and what the next window restores. No Electron:
// real agents, mock model clients, and everything under an isolated home.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { agentFixture, baseConfig, removeTree, spyOnFs } from "./helpers/fixture-home.js";

const { root: fixture } = agentFixture("desktop-main");
// Finish loading before registering any tests. With a name filter, a gap
// between groups can otherwise run the fixture's after hook too early.
const { CONFIG_PATH, CONFIG_DIR, SESSION_DIR, ATTACHMENTS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { final } = await import("./helpers/model-replies.js");
const { createChatManager, createChatListStore, createReplayBuffer } = await import("../src/desktop/chats.js");
const { stageDesktopAttachments } = await import("../src/desktop/attachment-staging.js");
const { createBackgroundRegistry } = await import("../src/desktop/background.js");
const { createChat: createViewChat, hydrateChat, receiveChatEvent } = await import("../src/desktop/renderer/chat-store.js");
const { stageAttachmentsFromPaths, stageAttachmentFromBytes, unstageAttachment, MAX_ATTACHMENTS } = await import("../src/attachments.js");
const sessions = await import("../src/sessions.js");
const { searchSessions, refreshSessionIndex } = await import("../src/learning/session-index.js");
const { storeIncidents } = await import("../src/core/store.js");
mkdirSync(CONFIG_DIR);
const config = (extra = "") => writeFileSync(CONFIG_PATH, baseConfig + extra);
beforeEach(() => config());

async function until(condition, label = "condition") {
  for (let i = 0; i < 600; i++) { if (condition()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error(`Timed out waiting for ${label}`);
}

let run = 0;
// A place for one test's open-chat list and background records.
function setup() {
  run++;
  return { listPath: join(fixture, `chats-${run}.json`), directory: join(fixture, `background-${run}`) };
}
const readList = (path) => JSON.parse(readFileSync(path, "utf8"));

// After each test every held reply is let go and every manager is quit, so a
// failed assertion cannot leave a task (and with it the test run) waiting. A
// manager finishing chats in the background only ends once their tasks have.
const managers = [], gates = [];
afterEach(async () => {
  for (const open of gates.splice(0)) open();
  for (const manager of managers.splice(0)) {
    await until(() => !manager.anyWorking(), "tasks ending").catch(() => {});
    await manager.quitAll({ timeoutMs: 500 }).catch(() => {});
  }
});

// One Gizmo process: a chat manager over the saved list at listPath. Not
// started: the renderer's `ready` is manager.start().
function processOver(listPath, { reply = async () => final("ok"), ...options } = {}) {
  const events = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), store: createChatListStore(listPath),
    agentDependencies: { executeLlmCall: (messages, _onText, signal) => reply(messages, signal), loadCustomTools: async () => [] },
    ...options,
  });
  managers.push(manager);
  return { manager, events };
}
async function started(listPath, options) {
  const { manager, events } = processOver(listPath, options);
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, events, first };
}

test("a restart can distinguish a clean exit from failed or timed-out chat shutdown", async () => {
  const { manager, first } = await started(setup().listPath);
  const agent = manager.get(first).agent;
  const original = agent.quit;
  try {
    agent.quit = async () => { throw new Error("chat failed to quit"); };
    assert.equal(await manager.quitAll(), undefined);
    agent.quit = () => new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await manager.quitAll({ timeoutMs: 1 }), undefined);
  } finally {
    agent.quit = original;
  }
  assert.equal(await manager.quitAll({ timeoutMs: 2_000 }), true);
});

test("failed final saves still release chats but cannot authorize a setup import", async () => {
  for (const failure of ["conversation", "list"]) {
    let closing = false;
    const store = { load: () => null, save() { if (closing && failure === "list") throw new Error("cannot save the list"); } };
    const { manager, first } = await started(setup().listPath, { store });
    await manager.submit(first, "save my work").done;
    const chat = manager.get(first);
    closing = true;
    if (failure === "conversation") chat.agent.persistConversation = () => null;
    const clean = await manager.quitAll();
    assert.equal(chat.ui.closed, true);
    assert.equal(clean, undefined, failure);
    assert.equal(await manager.quitAll(), undefined, "a second quit must remember a failed final save");
  }
});

test("one failure quitting a chat does not skip or cut short another chat's cleanup", async () => {
  const { manager, first } = await started(setup().listPath);
  const second = manager.create().id;
  await manager.whenStarted(second);
  const a = manager.get(first).agent, b = manager.get(second).agent;
  const quitA = a.quit, quitB = b.quit, release = deferred();
  let startedB = false, finished = false;
  a.quit = () => { throw new Error("first chat failed to quit"); };
  b.quit = async () => { startedB = true; await release.promise; return quitB(); };
  try {
    const quit = manager.quitAll().catch(error => error).finally(() => { finished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(startedB, true);
    assert.equal(finished, false, "the other chat is still cleaning up");
    release.resolve();
    assert.equal(await quit, undefined, "a partial shutdown is not reported as clean");
  } finally {
    a.quit = quitA;
    b.quit = quitB;
    release.resolve();
  }
});

test("closing the last chat while quitting does not start a replacement agent", async () => {
  const { manager, first } = await started(setup().listPath);
  await Promise.all([manager.close(first), manager.quitAll()]);
  assert.equal(manager.list().chats.length, 0);
  assert.equal(manager.activeChatId, null);
});

test("a send that was waiting for the chat when the window quit reports the refusal", async () => {
  const { manager, first } = await started(setup().listPath);
  const pending = manager.submitDraft(first, "still in the composer");
  await Promise.all([manager.quitAll(), assert.rejects(pending, /closing/)]);
  assert.throws(() => manager.setDirectory(first, null), /closing/);
  assert.throws(() => manager.sideQuestion(first, "quick question"), /closing/);
  assert.deepEqual(manager.get(first).agent.conversation, []);
});

test("closing the window before the renderer is ready leaves the saved chat list as it was (#102)", async () => {
  for (const leave of ["quitAll", "drain"]) {
    const { listPath } = setup();
    const saved = { activeChatId: "chat-0000000000b2", chats: [
      { id: "chat-0000000000a1", title: "Tax return", customTitle: true, sessionId: "recovery-one", settled: true, settledAt: 5, selection: null },
      { id: "chat-0000000000b2", title: "Errands", customTitle: false, sessionId: null, settled: false, settledAt: null, selection: null },
    ] };
    createChatListStore(listPath).save(saved);
    const before = readFileSync(listPath, "utf8");
    // The window closes (or Ctrl+C arrives) while the page is still loading.
    const { manager } = processOver(listPath);
    assert.equal(manager.anyWorking(), false);
    if (leave === "quitAll") await manager.quitAll({ timeoutMs: 500 });
    else await new Promise((resolve) => manager.drain({ onDone: resolve, pollMs: 5 }));
    assert.equal(readFileSync(listPath, "utf8"), before, `${leave} before ready must not rewrite the list`);
    // The next start still shows both chats.
    const next = processOver(listPath);
    next.manager.start();
    assert.deepEqual(next.manager.list().chats.map((chat) => [chat.id, chat.title, chat.settled]),
      [["chat-0000000000a1", "Tax return", true], ["chat-0000000000b2", "Errands", false]]);
    assert.equal(next.manager.activeChatId, "chat-0000000000b2");
    await next.manager.quitAll({ timeoutMs: 500 });
  }
});

// --- Legacy recovery settings (#104) ---------------------------------------------

const sessionFiles = () => (existsSync(SESSION_DIR) ? readdirSync(SESSION_DIR).filter((name) => name.endsWith(".json")) : []);
const conversationText = (manager, id) => JSON.stringify(manager.get(id).agent.conversation);
const notFound = (events) => events.filter((event) => event.type === "message" && /could not be found/.test(event.entry.text));
// Every chat opened and done working. Only the shown chat starts at launch
// (#261): the others are opened here as a click on each would.
const settledDown = (manager) => {
  for (const chat of manager.list().chats) if (!chat.ready) manager.whenStarted(chat.id).catch(() => {});
  return manager.list().chats.every((chat) => chat.ready && chat.status !== "working");
};
// A reply held until the test lets it go.
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); gates.push(resolve); return { promise, resolve }; }
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve);
  });
}
const userSaid = (messages, text) => messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(text));

test("despite a legacy recovery opt-out, quitting saves every conversation and the next start reopens them (#104)", async () => {
  config("RECOVERY_ENABLED=0\n");
  const existing = new Set(sessionFiles());
  const newFiles = () => sessionFiles().filter(name => !existing.has(name));
  const { listPath } = setup();
  const old = await started(listPath);
  await old.manager.submit(old.first, "remember alpha").done;
  const second = old.manager.create().id;
  await old.manager.whenStarted(second);
  await old.manager.submit(second, "remember beta").done;
  old.manager.settle(old.first);
  assert.equal(newFiles().some((name) => name.startsWith("recovery-")), true, "progress is saved before quitting");
  await old.manager.quitAll({ timeoutMs: 2000 });
  for (const chat of readList(listPath).chats) assert.ok(existsSync(join(SESSION_DIR, `${chat.sessionId}.json`)), `the list names a saved session for ${chat.title}`);

  const next = await started(listPath);
  await until(() => settledDown(next.manager), "every chat restored");
  assert.deepEqual(notFound(next.events), []);
  assert.match(conversationText(next.manager, old.first), /remember alpha/);
  assert.match(conversationText(next.manager, second), /remember beta/);
  assert.equal(next.manager.list().chats.find((chat) => chat.id === old.first).settled, true);
  // Nothing changed in this window: quitting does not save the same conversations again.
  const saves = [old.first, second].map(id => next.manager.get(id).agent.recoveryId + ".json");
  await next.manager.quitAll({ timeoutMs: 2000 });
  await until(() => newFiles().length === saves.length, "background cleanup of superseded checkpoints");
  assert.deepEqual(newFiles().sort(), saves.sort(), "one current checkpoint per conversation");

  // A conversation that went on is saved again, and the list follows it.
  const third = await started(listPath);
  await until(() => settledDown(third.manager), "every chat restored again");
  await third.manager.submit(second, "and gamma").done;
  await third.manager.quitAll({ timeoutMs: 2000 });
  const last = await started(listPath);
  await until(() => settledDown(last.manager), "every chat restored a third time");
  assert.deepEqual(notFound(last.events), []);
  assert.match(conversationText(last.manager, second), /and gamma/);
  await last.manager.quitAll({ timeoutMs: 2000 });
});

test("a chat that finished in the background opens with its conversation despite a legacy recovery opt-out (#104)", async () => {
  config("RECOVERY_ENABLED=0\n");
  const { listPath, directory } = setup();
  const live = new Set([2001, 2002]);
  const registry = (pid) => createBackgroundRegistry({ directory, pid, startedAt: Date.now(), alive: (owner) => live.has(owner) });
  const gate = deferred();
  const reply = async (messages, signal) => {
    if (userSaid(messages, "long task")) { await abortable(gate.promise, signal); return final("long task finished"); }
    return final("ok");
  };
  const old = await started(listPath, { reply, background: registry(2001), backgroundPollMs: 20 });
  const idle = old.manager.create().id;
  await old.manager.whenStarted(idle);
  await old.manager.submit(idle, "an idle conversation").done;
  old.manager.activate(old.first);
  old.manager.submit(old.first, "long task");
  await until(() => old.manager.get(old.first).agent.busy, "task running");
  let done = false;
  assert.equal(old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 }), 1);
  gate.resolve();
  await until(() => done, "the closed window's process finishing");
  live.delete(2001);

  const next = await started(listPath, { reply, background: registry(2002), backgroundPollMs: 20 });
  await until(() => settledDown(next.manager), "every chat restored");
  assert.deepEqual(notFound(next.events), []);
  assert.match(conversationText(next.manager, old.first), /long task finished/, "the finished task's conversation");
  assert.match(conversationText(next.manager, idle), /an idle conversation/, "the chat that was idle when the window closed");
  await next.manager.quitAll({ timeoutMs: 2000 });
});

// --- Closing the window: what counts as work, and what the next one shows ----

const summaryOf = (manager, id) => manager.list().chats.find((chat) => chat.id === id);
const messagesOf = (events, id) => events.filter(event => event.chatId === id)
  .flatMap(event => event.type === "history" ? event.entries : event.type === "message" ? [event.entry] : [])
  .map(entry => entry.text);
// Two processes that share a background folder: the closed window's and the next.
function twoProcesses() {
  const { listPath, directory } = setup();
  const live = new Set([3001, 3002]);
  const registry = (pid) => createBackgroundRegistry({ directory, pid, startedAt: Date.now(), alive: (owner) => live.has(owner) });
  return { listPath, directory, live, registry };
}
const holdThenFinish = (gate) => async (messages, signal) => {
  if (userSaid(messages, "long task")) { await abortable(gate.promise, signal); return final("long task finished"); }
  return final("ok");
};

test("a window that quit stops polling and leaves later handoffs for the next window", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { listPath } = setup();
  const id = "chat-010101010101";
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id }] });
  let polls = 0, done = false;
  const background = { others() { polls++; return [{ pid: 1234, alive: true, chats: [{ id, done }] }]; } };
  const { manager } = await started(listPath, { background, backgroundPollMs: 100 });
  t.mock.timers.tick(100);
  assert.equal(polls, 2);
  await manager.quitAll();
  done = true;
  t.mock.timers.tick(500);
  assert.equal(polls, 2);
  assert.equal(summaryOf(manager, id).background, true);
});

test("background work discards unsent attachments and keeps the ones its message accepts", async () => {
  const gate = deferred(), sending = deferred();
  const { manager, first } = await started(setup().listPath, { reply: holdThenFinish(gate) });
  const idle = manager.create().id;
  await manager.whenStarted(idle);
  const chat = manager.get(first);
  const staged = (chat, name) => stageAttachmentFromBytes(chat.staged, name, Buffer.from("example"));
  const idleDraft = staged(manager.get(idle), "unsent.txt");
  const sent = staged(chat, "accepted.txt"), workingDraft = staged(chat, "extra.txt");
  const submit = chat.agent.submit;
  chat.agent.submit = async (...args) => { await sending.promise; return submit(...args); };
  const accepted = manager.submitDraft(first, "long task", [sent.id]);
  await until(() => chat.submitting);
  const completed = Promise.withResolvers();
  manager.drain({ onDone: completed.resolve, pollMs: 5 });
  const discardedAtClose = !existsSync(idleDraft.path);
  sending.resolve();
  await accepted;
  gate.resolve();
  await completed.promise;
  assert.equal(discardedAtClose, true, "an idle draft goes when the window closes");
  assert.equal(existsSync(workingDraft.path), false);
  assert.equal(existsSync(sent.path), true, "the background turn still got its file");
  assert.equal(chat.staged.size, 0);
});

const recoveredIds = view => view.failedSends.flatMap(item => item.attachments.map(file => file.id));
function deliverSince(view, events) {
  return events.filter(event => event.chatId === view.id).reduce((current, event) => receiveChatEvent(current, event), view);
}

test("a file returned during loading survives a later reset without reviving the old text (#1162, #1164)", () => {
  const chatId = "chat-0000000000e5";
  const file = { id: "one", name: "notes.txt", kind: "text", size: 1 };
  const snapshot = { seq: 0, events: [], attachmentRequests: [7] };
  for (const count of [1, 19_999, 20_000]) {
    const queue = Array.from({ length: count }, (_, i) => ({ chatId, seq: i + 1, type: "restore-input", text: "Old draft" }));
    const waiting = deliverSince({ ...createViewChat(chatId), queue }, [
      { chatId, seq: count + 1, type: "attachment-result", request: 7, attachments: [file] },
      { chatId, seq: count + 2, type: "reset" },
    ]);
    assert.ok(waiting.queue.length <= 20_000);
    const view = hydrateChat(waiting, snapshot);
    assert.deepEqual(recoveredIds(view), [file.id]);
    assert.deepEqual(view.attachmentRequests, []);
    assert.equal(view.restoreInput, null);
  }
});

test("a reload before Send recovers all ten files as one discardable batch with no paths (#1162)", async () => {
  const { manager, first } = await started(setup().listPath);
  const files = await manager.stageAttachments(first, { paths: sourceFiles(MAX_ATTACHMENTS, "reload") });
  const snapshot = manager.snapshot(first);
  const view = hydrateChat(createViewChat(first), snapshot);
  assert.equal(view.restoreInput, null, "a new message cannot pick them up");
  assert.equal(view.failedSends.length, 1);
  const [batch] = view.failedSends;
  assert.equal(batch.kind, "attachments");
  assert.deepEqual(batch.attachments, files.map(({ id, name, kind, size }) => ({ id, name, kind, size })));
  assert.equal(JSON.stringify(snapshot).includes(ATTACHMENTS_DIR), false);
  assert.deepEqual(recoveredIds(hydrateChat(view, snapshot)), recoveredIds(view), "no duplicate batch");
  await assert.rejects(manager.stageAttachments(first, { name: "extra.txt", bytes: Buffer.from("x") }), /At most 10/);
  for (const file of batch.attachments) assert.equal(manager.removeAttachment(first, file.id), true);
  assert.ok(files.every(file => !existsSync(file.path)));
  assert.deepEqual(recoveredIds(restoredView(manager, first)), []);
  const [extra] = await manager.stageAttachments(first, { name: "extra.txt", bytes: Buffer.from("x") });
  assert.equal(manager.get(first).staged.get(extra.id), extra);
});

for (const outcome of ["accepted", "cancelled"]) {
  test(`a reload during a send exposes only unclaimed files until the request is ${outcome} (#1162)`, async () => {
    const { manager, first, events } = await started(setup().listPath);
    const original = restoredView(manager, first);
    const chat = manager.get(first);
    const selected = stageAttachmentFromBytes(chat.staged, "accepted.txt", Buffer.from("chosen"));
    const extra = stageAttachmentFromBytes(chat.staged, "extra.txt", Buffer.from("other"));
    const sending = deferred(), submit = chat.agent.submit;
    let cancelled = false;
    chat.agent.submit = async (...args) => { await sending.promise; if (!cancelled) return submit(...args); };
    chat.agent.cancel = () => { cancelled = true; sending.resolve(); };
    const pending = manager.submitDraft(first, "Read this", [selected.id]);
    assert.deepEqual(recoveredIds(restoredView(manager, first)), [extra.id], "reserved even before the first await");
    await until(() => chat.submitting);
    const snapshot = manager.snapshot(first);
    const reloaded = hydrateChat(createViewChat(first), snapshot);
    assert.deepEqual(recoveredIds(reloaded), [extra.id]);
    assert.equal(JSON.stringify(snapshot).includes(selected.id), false);
    assert.equal(manager.removeAttachment(first, selected.id), false, "even stale removal cannot discard a claimed copy");
    await assert.rejects(manager.submitDraft(first, "Again", [selected.id]), /no longer available/);
    if (outcome === "accepted") {
      sending.resolve();
      await pending;
    } else {
      manager.cancel(first);
      await assert.rejects(pending, /did not start/);
    }
    const available = (cancelled ? [selected.id, extra.id] : [extra.id]).sort();
    const updated = deliverSince(reloaded, events);
    assert.deepEqual(recoveredIds(updated).sort(), available);
    assert.deepEqual(recoveredIds(deliverSince(updated, events)).sort(), available, "exactly once");
    assert.deepEqual(recoveredIds(hydrateChat(deliverSince(createViewChat(first), events), snapshot)).sort(), available,
      "a response that beat the snapshot also settles the right request");
    assert.deepEqual(recoveredIds(restoredView(manager, first)).sort(), available);
    assert.deepEqual(recoveredIds(deliverSince(original, events)), [], "the original renderer owns its own IPC result");
    assert.equal(existsSync(selected.path), true);
    assert.equal(manager.removeAttachment(first, extra.id), true);
    assert.equal(existsSync(extra.path), false);
    if (cancelled) assert.equal(manager.removeAttachment(first, selected.id), true);
    else assert.equal(chat.agent.conversation[0].attachments[0].path, selected.path);
  });
}

test("a copy that finishes after a renderer reload is offered only to the new window (#1162)", async () => {
  const slow = slowCopy();
  const { manager, first, events } = await started(setup().listPath, { copyAttachments: slow.copyAttachments });
  const original = restoredView(manager, first);
  const pending = manager.stageAttachments(first, { paths: sourceFiles(2, "late") });
  await Promise.race([slow.ready, pending]);
  const reloaded = restoredView(manager, first);
  assert.deepEqual(recoveredIds(reloaded), []);
  slow.release();
  const copied = await pending;
  assert.deepEqual(recoveredIds(deliverSince(reloaded, events)), copied.map(file => file.id));
  assert.deepEqual(recoveredIds(deliverSince(original, events)), []);
  assert.ok(!manager.snapshot(first).events.some(event => event.type === "attachment-result"), "never replay file grants");
});

test("after a restart the chat on screen is not marked unseen; the others that finished are (#33)", async () => {
  const env = twoProcesses();
  const gate = deferred();
  const old = await started(env.listPath, { reply: holdThenFinish(gate), background: env.registry(3001), backgroundPollMs: 20 });
  const other = old.manager.create({ activate: false }).id;
  await old.manager.whenStarted(other);
  for (const id of [old.first, other]) old.manager.submit(id, "long task");
  await until(() => [old.first, other].every((id) => old.manager.get(id).agent.busy), "both tasks running");
  assert.equal(old.manager.activeChatId, old.first);
  let done = false;
  assert.equal(old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 }), 2);
  gate.resolve();
  await until(() => done, "the closed window's process finishing");
  env.live.delete(3001);

  const next = await started(env.listPath, { reply: holdThenFinish(gate), background: env.registry(3002), backgroundPollMs: 20 });
  assert.equal(next.manager.activeChatId, old.first);
  assert.equal(summaryOf(next.manager, old.first).unseen, false, "the window opens on this chat: it is seen");
  assert.equal(summaryOf(next.manager, other).unseen, true, "the other finished out of sight");
  await until(() => settledDown(next.manager), "every chat restored");
  assert.equal(summaryOf(next.manager, old.first).status, "idle");
  assert.equal(summaryOf(next.manager, other).status, "done");
  await next.manager.quitAll({ timeoutMs: 2000 });
});

test("a restored window with a panel covering the chat leaves its background result unread (#1158)", async () => {
  const { listPath } = setup();
  const id = "chat-010101010101";
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id }] });
  const background = { others: () => [{ pid: 3001, alive: false, chats: [{ id, done: false }] }], remove() {} };
  const { manager } = processOver(listPath, { background });
  manager.setInView(false);
  assert.equal(manager.start(), id);
  await until(() => settledDown(manager), "the background result is restored");
  assert.equal(summaryOf(manager, id).status, "error");
  manager.setInView(true);
  assert.equal(summaryOf(manager, id).status, "idle");
});

test("a chat that only shows a picker is not background work when the window closes (#161)", async () => {
  const env = twoProcesses();
  const gate = deferred();
  const old = await started(env.listPath, { reply: holdThenFinish(gate), background: env.registry(3001), backgroundPollMs: 20 });
  // /settings in an empty chat: a picker is open, no task runs.
  old.manager.submit(old.first, "/settings");
  await until(() => summaryOf(old.manager, old.first).status === "awaiting_approval", "the settings picker");
  assert.equal(old.manager.anyWorking(), true, "an open prompt still holds back global settings changes");
  assert.equal(old.manager.anyTaskRunning(), false, "but there is no task to finish without the window");

  // Another chat does work, so the window's process stays to finish it.
  const worker = old.manager.create().id;
  await old.manager.whenStarted(worker);
  old.manager.submit(worker, "long task");
  await until(() => old.manager.get(worker).agent.busy, "task running");
  assert.equal(old.manager.anyTaskRunning(), true);
  let done = false;
  assert.equal(old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 }), 1, "only the chat with a task continues");
  const record = JSON.parse(readFileSync(join(env.directory, "3001.json"), "utf8"));
  assert.deepEqual(record.chats.map((chat) => chat.id), [worker]);
  gate.resolve();
  await until(() => done, "the closed window's process finishing");
  env.live.delete(3001);

  const next = await started(env.listPath, { reply: holdThenFinish(gate), background: env.registry(3002), backgroundPollMs: 20 });
  await until(() => settledDown(next.manager), "every chat restored");
  const shown = summaryOf(next.manager, old.first);
  assert.deepEqual([shown.status, shown.outcome, shown.unseen], ["idle", null, false], "the picker's chat is an ordinary idle chat");
  assert.deepEqual(messagesOf(next.events, old.first).filter((text) => /could not be found|needed your answer/.test(text)), []);
  assert.match(conversationText(next.manager, worker), /long task finished/);
  await next.manager.quitAll({ timeoutMs: 2000 });
});


// --- A background record whose process is gone (#165) --------------------------

// What actually reaches the conversation after the window reopens.
function restoredView(manager, id) {
  return hydrateChat(createViewChat(id), manager.snapshot(id));
}

test("reopening shows every exchange and no routine resume notice, even after a large tool result", async () => {
  const { listPath } = setup();
  const id = "chat-aaaaaaaaaaaa";
  const saved = sessions.saveSession({ model: "fixture", toolMode: "native", messages: [
    { role: "user", content: "First question" }, { role: "assistant", content: "First answer" },
    { role: "user", content: "Check the file" },
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: JSON.stringify({ text: "x".repeat(3_100_000) }) },
    { role: "assistant", content: "Second answer" },
  ] });
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, sessionId: saved.id }] });
  let calls = 0;
  for (let launch = 0; launch < 2; launch++) {
    const { manager } = await started(listPath, { reply: async () => { calls++; return final("unexpected"); } });
    await manager.whenStarted(id);
    const view = restoredView(manager, id);
    assert.deepEqual(view.entries.map(({ role, text }) => [role, text]), [
      ["HISTORY", "First question"], ["ORION", "First answer"], ["HISTORY", "Check the file"], ["ORION", "Second answer"],
    ]);
    assert.equal(manager.get(id).agent.conversation.length, 6);
    assert.equal(calls, 0);
    await manager.quitAll();
  }
});

// If the first checkpoint fails, keep the old read-only preview available
// until a retry succeeds. Exercise its guards separately from a normal reopen.
function withFailedReopen(reply = async () => final("ok")) {
  let fail = true;
  return { agentDependencies: {
    executeLlmCall: (messages, _onText, signal) => reply(messages, signal),
    loadCustomTools: async () => [],
    saveRecovery(...args) {
      if (fail) { fail = false; throw new Error("Test checkpoint unavailable"); }
      return sessions.saveRecovery(...args);
    },
  } };
}

test("a failed automatic reopen in another folder leaves a readable chat until Continue here", async () => {
  const { listPath } = setup();
  const id = "chat-bbbbbbbbbbbb";
  const saved = sessions.saveSession({ workspace: join(fixture, "elsewhere"), model: "fixture", toolMode: "native", messages: [
    { role: "user", content: "Remember the blue folder" }, { role: "assistant", content: "I will." },
    { role: "user", content: "Which folder?" }, { role: "assistant", content: "Blue." },
  ] });
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, sessionId: saved.id, directory: fixture }] });
  const requests = [];
  const reply = async messages => { requests.push(messages); return final("done"); };
  const first = await started(listPath, withFailedReopen(reply));
  await first.manager.whenStarted(id);
  const expected = ["Remember the blue folder", "I will.", "Which folder?", "Blue."];
  assert.deepEqual(restoredView(first.manager, id).entries.map(entry => entry.text), ["Test checkpoint unavailable", ...expected]);
  assert.equal(summaryOf(first.manager, id).workspaceMismatch, true);
  assert.equal(first.manager.get(id).agent.conversation.length, 0, "display only until confirmation");
  await assert.rejects(first.manager.submitDraft(id, "do more"), /Continue here/);
  await assert.rejects(first.manager.submitDraft(id, "/new"), /Continue here/);
  assert.throws(() => first.manager.sideQuestion(id, "what next?"), /Continue here/);
  await assert.rejects(first.manager.handBackNote(id, "save for later"), /Continue here/);
  assert.throws(() => first.manager.setDirectory(id, null), /Continue here/);
  await first.manager.quitAll();
  assert.equal(readList(listPath).chats[0].sessionId, saved.id, "closing the preview preserves the save");

  const { manager } = await started(listPath, withFailedReopen(reply));
  await manager.whenStarted(id);
  assert.equal((await manager.openSession(saved.id)).id, id);
  assert.equal(summaryOf(manager, id).workspaceMismatch, true);
  await manager.resumeInto(id, saved.id, { here: true });
  assert.equal(manager.list().chats.length, 1);
  assert.ok(!summaryOf(manager, id).workspaceMismatch);
  assert.equal(manager.get(id).agent.directory, fixture);
  assert.deepEqual(restoredView(manager, id).entries.filter(entry => entry.role !== "SESSION").map(entry => entry.text), expected);
  assert.equal(requests.length, 0);
  await manager.submit(id, "do more").done;
  assert.equal(requests.length, 1);
  assert.ok(userSaid(requests[0], "Remember the blue folder"));
  await manager.quitAll();
  const next = await started(listPath, { reply });
  await next.manager.whenStarted(id);
  assert.deepEqual(restoredView(next.manager, id).entries.map(entry => entry.text), [...expected, "do more", "done"]);
});

test("reopening with a chat's own model and tool mode does not announce a switch from the defaults", async () => {
  const { saveProvider } = await import("../src/providers.js");
  const provider = saveProvider({ name: "Test chat", apiUrl: "https://chat.invalid/v1", apiKey: "fixture-only", model: "chat-model", toolMode: "bridge" });
  const { listPath } = setup();
  const id = "chat-cccccccccccc";
  const saved = sessions.saveSession({ model: "chat-model", toolMode: "bridge", messages: [
    { role: "user", content: "A question" }, { role: "assistant", content: "An answer" },
  ] });
  const selection = { providerId: provider.id, model: "chat-model" };
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, sessionId: saved.id, selection }] });
  const { manager } = await started(listPath);
  await manager.whenStarted(id);
  assert.deepEqual(manager.get(id).agent.selection, selection);
  assert.equal(manager.get(id).agent.toolMode, "bridge");
  assert.deepEqual(restoredView(manager, id).entries.map(entry => entry.text), ["A question", "An answer"]);
});

test("an unknown folder stays read-only after a failed resume and two retries open the same chat once", async () => {
  const { listPath } = setup();
  const id = "chat-dddddddddddd", other = "chat-eeeeeeeeeeee";
  const saved = sessions.saveSession({ workspace: "", model: "fixture", toolMode: "native", messages: [
    { role: "user", content: "A saved question" }, { role: "assistant", content: "A saved answer" },
  ] });
  createChatListStore(listPath).save({ activeChatId: other, chats: [{ id: other }, { id, sessionId: saved.id }] });
  let attempts = 0;
  const { manager } = await started(listPath, { agentDependencies: {
    loadCustomTools: async () => [],
    saveRecovery: (...args) => {
      if (++attempts <= 2) throw new Error("Test checkpoint unavailable");
      return sessions.saveRecovery(...args);
    },
  } });
  assert.equal(manager.get(id).agent.ready, false);
  await assert.rejects(manager.resumeInto(other, saved.id, { here: true }), /not resumed/);
  assert.equal(summaryOf(manager, id).workspaceMismatch, true);
  assert.equal(summaryOf(manager, id).sessionId, saved.id);
  const texts = restoredView(manager, id).entries.map(entry => entry.text);
  assert.deepEqual(texts.slice(0, 3), ["Test checkpoint unavailable", "A saved question", "A saved answer"]);
  await assert.rejects(manager.submitDraft(id, "Try a task"), /Continue here/);
  const opens = await Promise.all([manager.openSession(saved.id, { here: true }), manager.openSession(saved.id, { here: true })]);
  assert.deepEqual(opens.map(chat => chat.id), [id, id]);
  assert.equal(attempts, 3, "the automatic reopen, one failed retry and one successful retry");
  assert.equal(manager.get(other).agent.conversation.length, 0);
  assert.equal(manager.get(id).agent.conversation.length, 2);
  assert.ok(!summaryOf(manager, id).workspaceMismatch);
});

test("changing a bot's working folder during a preview takes effect on Continue here", async () => {
  const { listPath } = setup();
  const id = "chat-111111111111", botId = "abcdef12";
  let folder = process.cwd();
  const bots = { find: () => ({ id: botId, name: "Inbox" }), defaultFolder: () => folder };
  const saved = sessions.saveSession({ workspace: "", directory: folder, botChat: botId, messages: [{ role: "user", content: "Check my inbox" }] });
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, botId, sessionId: saved.id, directory: folder }] });
  const { manager } = await started(listPath, { bots, ...withFailedReopen() });
  await manager.whenStarted(id);
  assert.equal(summaryOf(manager, id).workspaceMismatch, true);
  folder = fixture;
  manager.computerChange(botId).computerChanged(folder);
  assert.equal(readList(listPath).chats[0].directory, folder);
  await manager.openSession(saved.id, { here: true });
  assert.equal(manager.get(id).agent.directory, folder);
  assert.equal(manager.list().chats.length, 1);
});

for (const source of ["chat", "process"]) test(`deleting a save from another ${source} clears its preview and unlocks the composer`, async () => {
  const { listPath } = setup();
  const id = "chat-222222222222";
  const saved = sessions.saveSession({ workspace: "", messages: [{ role: "user", content: "Old question" }] });
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, sessionId: saved.id }] });
  const { manager } = await started(listPath, withFailedReopen());
  await manager.whenStarted(id);
  if (source === "chat") await manager.deleteConversation(manager.create().id, saved.id);
  else {
    sessions.deleteSession(saved.id);
    await assert.rejects(manager.openSession(saved.id, { here: true }), /no longer exists/);
  }
  assert.ok(!summaryOf(manager, id).workspaceMismatch);
  assert.equal(summaryOf(manager, id).sessionId, null);
  assert.ok(!restoredView(manager, id).entries.some(entry => entry.text === "Old question"));
  await manager.submit(id, "New question").done;
  assert.doesNotMatch(conversationText(manager, id), /Old question/);
});

test("a missing saved provider still warns in Activity after a preview or restore", async () => {
  const { listPath } = setup();
  const id = "chat-333333333333";
  const saved = sessions.saveSession({ workspace: "", messages: [{ role: "user", content: "A question" }] });
  const selection = { providerId: "no-such-provider", model: "lost-model" };
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, sessionId: saved.id, selection }] });
  const { manager } = await started(listPath, withFailedReopen());
  await manager.whenStarted(id);
  const warned = () => manager.snapshot(id).events.some(event => event.type === "activity" && /saved model is unavailable/.test(event.text));
  assert.ok(warned(), "preview");
  await manager.openSession(saved.id, { here: true });
  assert.ok(warned(), "restored");
});

test("a provider's changed tool mode is reported accurately while old bridge replies still hide commands", async () => {
  const { saveProvider } = await import("../src/providers.js");
  const provider = saveProvider({ name: "Native now", apiUrl: "https://native.invalid/v1", apiKey: "fixture-only", model: "fixture", toolMode: "native" });
  const { listPath } = setup();
  const id = "chat-444444444444";
  const saved = sessions.saveSession({ toolMode: "bridge", model: "fixture", messages: [
    { role: "user", content: "Check my files" }, { role: "assistant", content: "Looking.\n\ngizmo: list_files({})" },
    { role: "user", content: "GIZMO HOST RESULT\nRequested operation: list_files\nArguments: {}\nResult: {}" },
    { role: "assistant", content: "An invoice." },
  ] });
  const selection = { providerId: provider.id, model: "fixture" };
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, sessionId: saved.id, selection }] });
  const { manager } = await started(listPath);
  await manager.whenStarted(id);
  assert.equal(manager.get(id).agent.toolMode, "native");
  const expected = ["Check my files", "Looking.", "An invoice."];
  assert.deepEqual(restoredView(manager, id).entries.map(entry => entry.text), [...expected, "Tool mode for this conversation: native."]);
  await manager.submit(id, "Thanks").done;
  await manager.quitAll();
  // The new save has the current mode. Earlier bridge requests still stay hidden.
  const next = await started(listPath);
  await next.manager.whenStarted(id);
  assert.deepEqual(restoredView(next.manager, id).entries.map(entry => entry.text), [...expected, "Thanks", "ok"]);
});

// --- Only the shown chat starts at launch (#261) --------------------------------

test("a restart from a different folder reopens idle history and waits until the first message to ask", async () => {
  const { listPath } = setup();
  const id = "chat-0000000000ab";
  const previous = join(fixture, "old worktree");
  const messages = [
    { role: "user", content: "Check the notes" },
    { role: "assistant", content: null, tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "read", content: JSON.stringify({ error: "Recovery boundary: interrupted", outcome_unknown: true }) },
  ];
  const saved = sessions.saveRecovery({ messages, workspace: previous, toolMode: "native" }, "recovery-old-worktree", "previous");
  sessions.releaseRecovery(saved.id, "previous");
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, sessionId: saved.id }] });
  const requests = [];
  const reply = async messages => { requests.push(JSON.stringify(messages)); return final("ok"); };
  const { manager, events } = await started(listPath, { reply });
  await manager.whenStarted(id);
  const agent = manager.get(id).agent;
  assert.deepEqual(agent.conversation, messages);
  assert.equal(agent.directory, null);
  assert.equal(summaryOf(manager, id).status, "idle");
  assert.equal(requests.length, 0);
  assert.ok(!events.some(event => event.type === "prompt" || event.type === "run-start"));
  for (const stream of [events, manager.snapshot(id).events]) {
    const text = messagesOf(stream, id).join("\n");
    assert.match(text, /Check the notes/);
    assert.match(text, /Outcome unknown: read_file/);
    assert.doesNotMatch(text, /Saved workspace:|Current workspace:|--here|recovery-old-worktree|old worktree/);
    assert.ok(!text.includes(process.cwd()));
  }
  assert.notEqual(agent.recoveryId, saved.id);
  assert.equal(sessions.loadSession(agent.recoveryId).workspace, previous, "reading the conversation does not accept the new folder");

  await manager.handBackNote(id, "I opened the page");
  const question = () => events.findLast(event => event.type === "prompt");
  const cancelled = manager.submit(id, "Check again").done;
  await until(() => question(), "folder choice on send");
  assert.equal(question().kind, "choice");
  assert.ok(question().label.includes(process.cwd()));
  assert.ok(!question().label.includes(previous));
  assert.equal(requests.length, 0);
  manager.answer(id, question().id, null);
  await cancelled;
  assert.equal(requests.length, 0);
  assert.deepEqual(agent.conversation, messages);
  assert.deepEqual(manager.get(id).heldNotes, ["I opened the page"]);
  assert.ok(events.some(event => event.type === "restore-input" && event.text === "Check again"));
  await manager.quitAll();

  const next = await started(listPath, { reply });
  await next.manager.whenStarted(id);
  assert.equal(next.events.some(event => event.type === "prompt"), false);
  const sent = next.manager.submit(id, "Check again").done;
  await until(() => next.events.some(event => event.type === "prompt"), "the folder still needs confirmation");
  next.manager.answer(id, next.events.find(event => event.type === "prompt").id, "here");
  await sent;
  assert.equal(requests.length, 1);
  assert.match(requests[0], /Old paths\/results may not apply/);
  assert.match(requests[0], /never replay them automatically/);
  assert.equal(sessions.loadSession(next.manager.get(id).agent.recoveryId).workspace, process.cwd());
  await next.manager.submit(id, "Thank you").done;
  assert.equal(next.events.filter(event => event.type === "prompt").length, 1);
});

test("an older chat opens on demand without a known workspace and cancellation keeps files staged", async () => {
  const { listPath } = setup();
  const first = "chat-0000000000ac", id = "chat-0000000000ad";
  const messages = [{ role: "user", content: "Earlier work" }];
  const saved = sessions.saveSession({ messages, workspace: "" });
  createChatListStore(listPath).save({ activeChatId: first, chats: [{ id: first }, { id, sessionId: saved.id }] });
  const { manager, events } = await started(listPath);
  const chat = manager.get(id);
  assert.equal(chat.agent.ready, false);
  manager.activate(id);
  await manager.whenStarted(id);
  assert.deepEqual(chat.agent.conversation, messages);
  assert.equal(events.some(event => event.type === "prompt"), false);
  assert.doesNotMatch(messagesOf(events, id).join("\n"), /workspace|--here|unknown folder/);
  manager.keep(id, true);
  assert.equal(sessions.loadSession(chat.agent.recoveryId).workspace, "");
  const file = stageAttachmentFromBytes(chat.staged, "brief.txt", Buffer.from("A brief"));
  const pending = manager.submitDraft(id, "Read this", [file.id]);
  await until(() => chat.ui.prompting, "confirm the unknown workspace");
  manager.answer(id, events.find(event => event.type === "prompt").id, "cancel");
  await assert.rejects(pending, /files are still attached/);
  assert.equal(chat.staged.get(file.id), file);
  assert.deepEqual(chat.agent.conversation, messages);
  assert.ok(!events.some(event => event.type === "restore-input" || event.type === "run-start"));

  await manager.command(id, "/new");
  const fresh = manager.submit(id, "A new task").done;
  assert.equal(chat.ui.prompting, false);
  await fresh;
  assert.equal(chat.agent.conversation.at(-1).content, "ok");
});

test("a side question can be the first message after reopening a chat without a task record", async () => {
  const { listPath } = setup();
  const id = "chat-0000000000ae";
  const messages = [{ role: "user", content: "An earlier question" }, { role: "assistant", content: "An earlier reply" }];
  const saved = sessions.saveSession({ messages, workspace: "" });
  createChatListStore(listPath).save({ activeChatId: id, chats: [{ id, sessionId: saved.id }] });
  const { manager, events } = await started(listPath);
  await manager.whenStarted(id);
  const cancelled = manager.sideQuestion(id, "What was the question?");
  assert.equal(manager.get(id).ui.prompting, true);
  manager.answer(id, events.findLast(event => event.type === "prompt").id, "cancel");
  await assert.rejects(cancelled, /side question did not start/);
  assert.ok(!events.some(event => event.type === "restore-input" || event.type === "side"), "only the rejected send returns the question");
  const accepted = manager.sideQuestion(id, "What was the question?");
  assert.equal(manager.get(id).ui.prompting, true);
  assert.ok(!events.some(event => event.type === "side"));
  manager.answer(id, events.findLast(event => event.type === "prompt").id, "here");
  assert.equal(await accepted, true);
  const result = () => events.find(event => event.type === "side" && ["done", "error"].includes(event.phase));
  await until(result, "side answer");
  assert.equal(result().phase, "done", result().text);
  assert.deepEqual(manager.get(id).agent.conversation, messages);
});

// createAgent that counts agent.start() and /resume, as a launch would run them.
function countingAgents() {
  const counts = { starts: 0, resumes: [] };
  const make = (ui, dependencies) => {
    const agent = createAgent(ui, dependencies);
    const { start, submit } = agent;
    agent.start = () => { counts.starts++; return start(); };
    agent.submit = (text, options) => { if (String(text).startsWith("/resume ")) counts.resumes.push(text); return submit(text, options); };
    return agent;
  };
  return { counts, make };
}

test("only the shown chat starts at launch; the others open their conversation when needed (#261)", async () => {
  const { listPath } = setup();
  const { sessionTitle, savedSessionInfo, loadSession } = await import("../src/sessions.js");
  const old = await started(listPath);
  await old.manager.submit(old.first, "remember alpha").done;
  const ids = [old.first];
  for (const word of ["beta", "gamma", "delta"]) {
    const id = old.manager.create().id;
    await old.manager.whenStarted(id);
    await old.manager.submit(id, `remember ${word}`).done;
    ids.push(id);
  }
  old.manager.activate(ids[1]);
  await old.manager.quitAll({ timeoutMs: 2000 });
  const saved = new Map(readList(listPath).chats.map((chat) => [chat.id, chat.sessionId]));

  const { counts, make } = countingAgents();
  const next = await started(listPath, { createAgent: make });
  assert.equal(next.first, ids[1], "the window opens on the chat it showed");
  await until(() => next.manager.get(ids[1]).agent.conversation.length > 0, "the shown chat's conversation");
  assert.equal(counts.starts, 1, "one agent.start()");
  assert.deepEqual(counts.resumes, [`/resume ${saved.get(ids[1])}`], "one /resume");
  const summaries = next.manager.list().chats;
  for (const id of [ids[0], ids[2], ids[3]]) {
    const summary = summaries.find((chat) => chat.id === id);
    assert.equal(summary.ready, false, "not opened yet");
    assert.equal(summary.status, "idle");
    assert.equal(summary.sessionId, saved.get(id), "it names the conversation it will reopen");
    assert.match(summary.title, /^remember /, "with its saved title");
  }

  // Renaming a chat not opened yet names its saved conversation at once.
  next.manager.rename(ids[3], "Q3 vendor review");
  assert.equal(savedSessionInfo(saved.get(ids[3])).title, "Q3 vendor review");
  assert.equal(counts.starts, 1);

  // History opening such a chat's conversation focuses that chat; nothing is duplicated.
  const opened = await next.manager.openSession(saved.get(ids[2]));
  assert.equal(opened.id, ids[2]);
  assert.equal(next.manager.list().chats.length, 4);
  assert.equal(next.manager.chatWithSession("not-a-session", { conversationId: savedSessionInfo(saved.get(ids[0])).conversationId })?.id, ids[0],
    "a chat not opened yet is found by its conversation too");
  await until(() => next.manager.get(ids[2]).agent.conversation.length > 0, "the opened chat's conversation");
  assert.match(conversationText(next.manager, ids[2]), /remember gamma/);
  assert.equal(counts.starts, 2);

  // Sending to a chat starts it first.
  await next.manager.whenStarted(ids[0]);
  next.manager.submit(ids[0], "and more");
  await until(() => /and more/.test(conversationText(next.manager, ids[0])) && !next.manager.get(ids[0]).agent.busy, "the reply");
  assert.match(conversationText(next.manager, ids[0]), /remember alpha/);

  // The renamed chat keeps its name when it opens, and its conversation is saved under it.
  next.manager.activate(ids[3]);
  await until(() => next.manager.get(ids[3]).agent.conversation.length > 0, "the renamed chat's conversation");
  assert.equal(next.manager.get(ids[3]).agent.conversationTitle, "Q3 vendor review");
  const { sessionId } = await next.manager.close(ids[3]);
  const record = loadSession(sessionId);
  assert.equal(record.title, "Q3 vendor review");
  assert.notEqual(record.title, sessionTitle(record.messages));
  assert.deepEqual(notFound(next.events), []);
  await next.manager.quitAll({ timeoutMs: 2000 });
});

test("a bot's chat restored at launch is given its owed run reports when it is opened (#261)", async () => {
  const { listPath } = setup();
  const botId = "abcdef12";
  // The run ends while Gizmo is closed: only the next window owes its report.
  let runs = [];
  const bots = { find: (id) => (id === botId ? { id, name: "Inbox bot" } : null), session: () => null,
    reports: () => ({ runs, earlier: 0 }), post: (run) => ({ note: "Unattended run", text: run.report }), reported: () => {} };
  const old = await started(listPath, { bots });
  old.manager.openBot(botId);
  old.manager.activate(old.first);
  await old.manager.submit(old.first, "an ordinary chat").done;
  await old.manager.quitAll({ timeoutMs: 2000 });

  runs = [{ started: "2026-11-20T08:00:00.000Z", outcome: "Finished", report: "Inbox triaged: 4 replies drafted." }];
  const { counts, make } = countingAgents();
  const next = await started(listPath, { bots, createAgent: make });
  const botChat = next.manager.list().chats.find((chat) => chat.botId === botId);
  assert.equal(botChat.ready, false, "the bot's chat is not started at launch");
  assert.equal(counts.starts, 1);
  next.manager.openBot(botId);
  await until(() => /Inbox triaged/.test(conversationText(next.manager, botChat.id)), "the owed report placed in the bot's chat");
  assert.equal(counts.starts, 2);
  await next.manager.quitAll({ timeoutMs: 2000 });
});

test("a chat's name and Keep are saved with its conversation at once and survive a restart, regardless of legacy recovery settings (#209, #210)", async () => {
  const { loadSession, listSessions, groupSessionsByConversation } = await import("../src/sessions.js");
  for (const recovery of ["1", "0"]) {
    config(`RECOVERY_ENABLED=${recovery}\n`);
    const { listPath } = setup();
    const old = await started(listPath);
    await old.manager.submit(old.first, "can you help me with something").done;
    old.manager.rename(old.first, "Q3 vendor review");
    const named = loadSession(old.manager.get(old.first).agent.reopenSessionId);
    assert.deepEqual([named.title, named.customTitle], ["Q3 vendor review", true], `named at once (recovery ${recovery})`);
    assert.equal(old.manager.keep(old.first, true).kept, true);
    assert.equal(loadSession(old.manager.get(old.first).agent.reopenSessionId).kept, true);
    assert.throws(() => old.manager.keep(old.first, "yes"), /Invalid keep/);
    const empty = old.manager.create().id;
    await old.manager.whenStarted(empty);
    assert.throws(() => old.manager.keep(empty, true), /no conversation to keep/);
    await old.manager.close(empty);
    await old.manager.quitAll({ timeoutMs: 2000 });
    const row = groupSessionsByConversation(listSessions()).find((item) => item.ids.includes(readList(listPath).chats[0].sessionId));
    assert.deepEqual([row.title, row.kept], ["Q3 vendor review", true], "History lists it under its name, kept");

    const next = await started(listPath);
    await until(() => next.manager.get(old.first).agent.conversation.length > 0, "the conversation reopened");
    assert.equal(next.manager.get(old.first).agent.conversationTitle, "Q3 vendor review");
    const summary = next.manager.list().chats.find((chat) => chat.id === old.first);
    assert.deepEqual([summary.title, summary.kept], ["Q3 vendor review", true]);
    await next.manager.quitAll({ timeoutMs: 2000 });
  }
  config();
});

test("a background record that stops being refreshed is taken as dead although its PID answers (#165)", async () => {
  const { listPath, directory } = setup();
  const stuck = "chat-0000000000c3", old = "chat-0000000000d4";
  createChatListStore(listPath).save({ activeChatId: stuck, chats: [stuck, old].map((id) => ({ id, title: "Report", customTitle: true, sessionId: null, settled: false, settledAt: null, selection: null })) });
  // Two closed windows' processes were killed and Windows gave their PIDs to
  // long-lived programs: both PIDs answer. 4001 wrote a heartbeat that no
  // longer changes; 4003 is an older release, which wrote none.
  mkdirSync(directory, { recursive: true });
  const startedAt = Date.now();
  writeFileSync(join(directory, "4001.json"), JSON.stringify({ pid: 4001, startedAt, beat: startedAt, chats: [{ id: stuck, sessionId: null, done: false }] }));
  writeFileSync(join(directory, "4003.json"), JSON.stringify({ pid: 4003, startedAt, chats: [{ id: old, sessionId: null, done: false }] }));
  const background = createBackgroundRegistry({ directory, pid: 4002, startedAt, alive: () => true, staleAfterMs: 150 });
  const next = await started(listPath, { background, backgroundPollMs: 20 });
  assert.equal(summaryOf(next.manager, stuck).background, true, "at first sight the record looks alive");
  assert.throws(() => next.manager.close(stuck), /finishing its task in the background/);

  await until(() => !summaryOf(next.manager, stuck).background, "the stale record being given up");
  await until(() => messagesOf(next.events, stuck).some((text) => /ended without finishing/.test(text)), "the note about the lost task");
  assert.equal(existsSync(join(directory, "4001.json")), false, "the dead process's record is removed");
  assert.equal(summaryOf(next.manager, old).background, true, "a record without a heartbeat is judged by its PID alone, as before");
  await until(() => summaryOf(next.manager, stuck).ready && summaryOf(next.manager, stuck).status !== "working", "the chat opening");
  assert.equal((await next.manager.close(stuck)).closed, true, "the chat can be closed again");
});

test("a process finishing chats keeps refreshing its record, and a refreshed record stays alive (#165)", async () => {
  const { listPath, directory } = setup();
  const gate = deferred();
  const startedAt = Date.now();
  const old = await started(listPath, { reply: holdThenFinish(gate), background: createBackgroundRegistry({ directory, pid: 4011, startedAt, alive: () => true }) });
  old.manager.submit(old.first, "long task");
  await until(() => old.manager.get(old.first).agent.busy, "task running");
  let done = false;
  old.manager.drain({ onDone: () => { done = true; }, pollMs: 10, heartbeatMs: 30 });
  const beat = () => JSON.parse(readFileSync(join(directory, "4011.json"), "utf8")).beat;
  const first = beat();
  assert.equal(Number.isFinite(first), true, "the record carries a heartbeat");
  await until(() => beat() !== first, "the heartbeat being refreshed");

  // The next window gives a record up after 150 ms of reads without a new
  // heartbeat; this one is refreshed every 30 ms, so the chat stays in the
  // background.
  const background = createBackgroundRegistry({ directory, pid: 4012, startedAt, alive: () => true, staleAfterMs: 150 });
  const next = await started(listPath, { reply: holdThenFinish(gate), background, backgroundPollMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(summaryOf(next.manager, old.first).background, true);
  gate.resolve();
  await until(() => done, "the closed window's process finishing");
  await until(() => !summaryOf(next.manager, old.first).background, "the finished chat opening");
  await until(() => /long task finished/.test(conversationText(next.manager, old.first)), "its conversation");
});

// --- The replay buffer when it trims (#34) ------------------------------------

// A buffer that keeps few events, fed like a chat feeds it (seq from 1).
function smallBuffer(events = 8) {
  const buffer = createReplayBuffer({ events, chars: 1_000_000 });
  let seq = 0;
  const push = (type, fields = {}) => buffer.push({ type, ...fields, chatId: "chat-0000000000e5", seq: ++seq });
  const say = (count, role = "EDITH") => { for (let i = 0; i < count; i++) push("message", { entry: { id: 1000 + seq, role, text: `line ${seq}` } }); };
  // The view a reloaded renderer builds from the snapshot.
  const view = () => hydrateChat(createViewChat("chat-0000000000e5"), { chatId: "chat-0000000000e5", seq, ...buffer.view() });
  return { buffer, push, say, view, seq: () => seq };
}
const COMMANDS = [{ name: "/new", description: "Start a new conversation" }];
const types = (buffer) => buffer.view().events.map((event) => event.type);

test("a trimmed replay keeps the conversation's outputs and inputs without reviving preview requests or old cards", () => {
  const { push, say, view } = smallBuffer(2);
  const file = { id: 22, name: "Report.csv", kind: "created" };
  push("conversation-files", { files: [file] });
  push("incoming-files", { files: ["Report.csv"] });
  push("run-start");
  push("artifact", { artifact: { id: "a1", kind: "xlsx", name: "Budget.xlsx", fileId: 23 }, card: true, show: true });
  push("turn-files", { files: [{ ...file, kind: "changed" }, { id: 23, name: "Budget.xlsx", kind: "created" }] });
  push("finished", { outcome: "Finished" });
  push("incoming-files", { files: ["Notes.txt"] });
  say(6, "SYSTEM");
  const chat = view();
  assert.deepEqual(chat.outputs.map(({ id, kind }) => [id, kind]), [[22, "changed"], [23, "created"]]);
  assert.deepEqual(chat.inputs, ["Report.csv", "Notes.txt"]);
  assert.deepEqual(chat.artifacts.map(({ fileId }) => fileId), [23]);
  assert.equal(chat.artifactRequest, null);
  assert.equal(chat.entries.some(item => item.role === "ARTIFACT"), false);
  push("reset");
  say(3, "SYSTEM");
  const reset = view();
  assert.deepEqual([reset.inputs, reset.outputs, reset.artifacts], [[], [], []]);
});

test("the replay limit drops saved diagnostics before chat text and resets the count between chats", () => {
  const { buffer, say, push } = smallBuffer(3);
  say(1, "HISTORY");
  say(2, "TOOL HISTORY");
  assert.deepEqual(buffer.view().events.map(event => event.entry.role), ["HISTORY", "TOOL HISTORY", "TOOL HISTORY"]);
  say(1, "ORION");
  assert.deepEqual(buffer.view().events.map(event => event.entry.role), ["HISTORY", "TOOL HISTORY", "ORION"]);
  assert.equal(buffer.view().truncated, false);
  push("reset");
  say(3, "HISTORY");
  assert.equal(buffer.view().truncated, true);
  assert.deepEqual(types(buffer), ["message", "message", "message"]);
});

test("a trimmed snapshot still starts with the command list and the chat's meta (#34)", () => {
  const { buffer, push, say, view } = smallBuffer();
  push("initialize", { commands: COMMANDS });
  push("meta", { meta: { approvalMode: "ask" }, model: "first-model" });
  push("state", { phase: "Ready", busy: false });
  say(10);
  push("meta", { meta: { approvalMode: "auto" }, model: "second-model" });
  say(30);
  const snapshot = buffer.view();
  assert.equal(snapshot.truncated, true);
  assert.ok(snapshot.events.length <= 8 + 6, "what is kept beside the newest events is a handful of state events");
  assert.ok(snapshot.events.every((event, index) => index === 0 || event.seq > snapshot.events[index - 1].seq), "still in order");
  const chat = view();
  assert.deepEqual(chat.commands, COMMANDS, "slash commands are known, so /new typed during a task is refused, not sent as a correction");
  assert.deepEqual(chat.meta, { approvalMode: "auto" }, "the latest meta: the mode switch shows");
  assert.equal(chat.model, "second-model");
  assert.equal(chat.phase, "Ready");
  assert.equal(chat.entries[0].id, "truncated", "the view still says earlier messages are not shown");
});

test("a snapshot trimmed in the middle of a run keeps the run, its running steps and its prompt (#34)", () => {
  const { buffer, push, say, view } = smallBuffer();
  push("initialize", { commands: COMMANDS });
  push("meta", { meta: { approvalMode: "ask" }, model: "m" });
  push("run-start");
  push("state", { phase: "Delegating", busy: true });
  push("plan", { plan: [{ text: "Collect the figures", status: "in_progress" }] });
  push("step-start", { id: 1, label: "Delegate: research" });
  push("step-start", { id: 2, label: "Read a.txt", parent: 1, agent: "research" });
  push("step-finish", { id: 2, ok: true, summary: "3 lines", detail: "" });
  push("follow-up", { status: "queued", text: "also check b.txt" });
  push("prompt", { id: 77, kind: "confirm", title: "Allow this action?" });
  push("prompt", { id: 78, kind: "confirm", title: "Allow this other action?" });
  push("dismiss-prompt", { id: 77 });
  say(20, "THINKING");
  push("step-start", { id: 3, label: "Read b.txt", parent: 1, agent: "research" });
  assert.equal(buffer.view().truncated, true);
  assert.equal(types(buffer).includes("run-start"), true);

  let chat = view();
  assert.ok(chat.currentTurn, "the run in progress is a turn");
  assert.deepEqual([chat.phase, chat.busy], ["Delegating", true]);
  assert.deepEqual(chat.plan, [{ text: "Collect the figures", status: "in_progress" }]);
  assert.equal(chat.prompt?.id, 78, "the approval still waiting, not the one already answered");
  assert.deepEqual(chat.followUp, { text: "also check b.txt" });
  const steps = chat.entries.filter((entry) => entry.role === "STEP");
  assert.deepEqual(steps.map((step) => [step.id, step.label, step.status, step.parent ?? null]),
    [["step-1", "Delegate: research", "running", null], ["step-3", "Read b.txt", "running", "step-1"]],
    "the delegate step still running is there for its child to nest under; the finished child is not brought back");
  assert.ok(steps.every((step) => step.turnId === chat.currentTurn), "no step falls outside a turn (#168)");
  // The run ends after the reload: its steps settle with it.
  const seq = chat.seq + 1;
  chat = receiveChatEvent(chat, { type: "finished", outcome: "Stopped", chatId: chat.id, seq });
  assert.equal(chat.currentTurn, null);
  assert.equal(chat.entries.some((entry) => entry.status === "running"), false);
});

test("a trimmed snapshot keeps a live helper control only until its step or request ends", () => {
  const { buffer, push, say, view } = smallBuffer();
  const helper = { requestId: 4, helperId: "12345678-aaaa-4000-bbbb-123456789abc" };
  push("run-start");
  push("step-start", { id: 1, label: "Subagent worker · Beta" });
  const first = () => view().entries.find(row => row.id === "step-1");
  assert.equal(first().helper, undefined, "an older event alone cannot authorize a stop");
  push("step-helper", { id: 1, ...helper });
  say(20, "THINKING");
  assert.deepEqual(first().helper, helper);
  push("step-finish", { id: 1, stopped: true, ok: false });
  push("step-helper", { id: 1, ...helper });
  assert.equal(first().status, "stopped");
  assert.equal(first().helper, undefined);
  say(20);
  assert.ok(!types(buffer).includes("step-helper"));
  push("step-start", { id: 2, label: "Subagent worker · Another job" });
  push("step-helper", { id: 2, ...helper });
  push("finished", { outcome: "Stopped" });
  assert.ok(!view().entries.some(row => row.helper));
  say(20);
  assert.ok(!types(buffer).includes("step-helper"));
});

test("what a finished run left behind is not kept, and a reset keeps only the command list (#34)", () => {
  const { buffer, push, say, view } = smallBuffer();
  push("initialize", { commands: COMMANDS });
  push("run-start");
  push("step-start", { id: 1, label: "A step that was stopped" });
  push("follow-up", { status: "queued", text: "never read" });
  push("prompt", { id: 5, kind: "confirm" });
  push("dismiss-prompt", { id: 5 });
  push("finished", { outcome: "Stopped" });
  push("state", { phase: "Ready", busy: false });
  say(30);
  assert.deepEqual(types(buffer).filter((type) => type !== "message"), ["initialize", "state"]);
  const chat = view();
  assert.deepEqual([chat.currentTurn, chat.prompt, chat.followUp, chat.busy], [null, null, null, false]);
  assert.equal(chat.entries.some((entry) => entry.role === "STEP"), false);

  // /new after the buffer trimmed: the command list is sent once, at start.
  push("reset");
  push("meta", { meta: { approvalMode: "ask" }, model: "m" });
  assert.deepEqual(types(buffer), ["initialize", "reset", "meta"]);
  assert.equal(buffer.view().truncated, false);
  assert.deepEqual(view().commands, COMMANDS);
});

test("activity and follow-up text count toward the chat replay size limit", () => {
  for (const type of ["activity", "follow-up"]) {
    const buffer = createReplayBuffer({ events: 100, chars: 1000 });
    buffer.push({ type, text: "a".repeat(600), status: "queued", seq: 1 });
    buffer.push({ type, text: "b".repeat(600), status: "queued", seq: 2 });
    assert.equal(buffer.view().truncated, true, type);
  }
});

test("a hand-back note for the next message survives replay trimming until it is applied", () => {
  const { push, say, view } = smallBuffer();
  push("follow-up", { status: "queued", text: "use these changes", next: true });
  push("finished", { outcome: "Finished" });
  say(30);
  assert.deepEqual(view().followUp, { text: "use these changes", next: true });
  push("follow-up", { status: "applied", next: true });
  say(30);
  assert.equal(view().followUp, null);
});

test("steps that never finish cannot make the kept state grow without limit (#34)", () => {
  const { buffer, push } = smallBuffer();
  push("initialize", { commands: COMMANDS });
  push("run-start");
  for (let id = 1; id <= 500; id++) {
    push("step-start", { id, label: `Step ${id}` });
    push("step-progress", { id, text: `Output ${id}` });
  }
  push("step-progress", { id: 1, text: "late output of a forgotten step" });
  const kept = buffer.view().events;
  const starts = kept.filter(event => event.type === "step-start").map(event => event.id);
  assert.ok(starts.length <= 8 + 64, `kept ${starts.length} steps`);
  assert.deepEqual(kept.filter(event => event.type === "step-progress").map(event => event.id), starts);
  assert.equal(kept.at(-1).id, 500);
});

// --- Attaching several files (#32) ---------------------------------------------

const storedCopies = () => (existsSync(ATTACHMENTS_DIR) ? readdirSync(ATTACHMENTS_DIR, { recursive: true }).filter((name) => /\.txt$/.test(String(name))).length : 0);
function sourceFiles(count, label) {
  return Array.from({ length: count }, (_, index) => {
    const path = join(fixture, `${label}-${index}.txt`);
    writeFileSync(path, `contents of ${label} ${index}`);
    return path;
  });
}

test("the file picker refuses an oversized selection before copying and ignores a closed chat", async () => {
  const { manager, first } = await started(setup().listPath);
  const files = sourceFiles(MAX_ATTACHMENTS + 1, "picked");
  const copies = storedCopies();
  await assert.rejects(manager.pickAttachments(first, async () => ({ filePaths: files })), /At most 10 attachments per message/);
  assert.equal(storedCopies(), copies);
  assert.equal(manager.get(first).staged.size, 0);
  const cancelled = await manager.pickAttachments(first, async () => ({ canceled: true, filePaths: files }));
  assert.deepEqual(cancelled, []);

  const other = manager.create().id;
  const picker = Promise.withResolvers();
  const pending = manager.pickAttachments(other, () => picker.promise);
  await manager.close(other);
  picker.resolve({ filePaths: files.slice(0, 1) });
  assert.deepEqual(await pending, []);
  assert.equal(storedCopies(), copies);

  const added = await manager.pickAttachments(first, async () => ({ filePaths: files.slice(0, MAX_ATTACHMENTS) }));
  assert.deepEqual(added.map(file => file.id), [...manager.get(first).staged.keys()]);
  assert.equal(storedCopies(), copies + MAX_ATTACHMENTS);
  const last = Promise.withResolvers();
  const closing = manager.pickAttachments(first, () => last.promise);
  await manager.quitAll({ timeoutMs: 500 });
  last.resolve({ filePaths: files.slice(0, 1) });
  assert.deepEqual(await closing, []);
  assert.equal(storedCopies(), copies);
});

test("the host runs timers while copying and classifying ten 4 MB text files (#1155)", async t => {
  const { manager, first } = await started(setup().listPath);
  const paths = sourceFiles(MAX_ATTACHMENTS, "large");
  const text = Buffer.alloc(4_000_000, "x");
  for (const path of paths) writeFileSync(path, text);
  const before = storedCopies();
  const reads = spyOnFs(t, "readFileSync"), copies = spyOnFs(t, "copyFileSync");
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 1);
  try {
    const files = await manager.pickAttachments(first, async () => ({ filePaths: paths }));
    assert.equal(ticked, true, "a timer ran before the batch completed");
    assert.equal(copies.spy.mock.calls.some(call => paths.includes(call.arguments[0])), false, "no host copy");
    assert.equal(reads.spy.mock.calls.some(call => String(call.arguments[0]).startsWith(ATTACHMENTS_DIR)), false, "no host image sniff");
    assert.deepEqual(files.map(file => file.name), paths.map(path => basename(path)));
    assert.ok(files.every(file => file.kind === "text" && file.size === text.length));
    assert.equal(storedCopies(), before + MAX_ATTACHMENTS);
  } finally { clearTimeout(timer); copies.restore(); reads.restore(); }
});

// Hold a real worker result just before publication, as when an OS copy
// finishes after the user closes the chat or pastes into the last slot.
function slowCopy() {
  const ready = Promise.withResolvers(), gate = deferred();
  return {
    ready: ready.promise, release: gate.resolve,
    async copyAttachments(input, signal) {
      const files = await stageDesktopAttachments(new Map(), input, { signal });
      ready.resolve({ files, signal });
      await gate.promise;
      return files;
    },
  };
}

test("a path copy and a paste competing for the last slot keep exactly one new copy (#32, #1155)", async () => {
  const slow = slowCopy();
  const { manager, first } = await started(setup().listPath, { copyAttachments: slow.copyAttachments });
  const { staged } = manager.get(first);
  const kept = stageAttachmentsFromPaths(staged, sourceFiles(MAX_ATTACHMENTS - 1, "original"));
  const before = storedCopies();
  const pending = manager.stageAttachments(first, { paths: sourceFiles(1, "competing") });
  const { files } = await Promise.race([slow.ready, pending]);
  assert.equal(staged.size, MAX_ATTACHMENTS - 1, "there are no partial results in the draft");
  const pasted = stageAttachmentFromBytes(staged, "last.txt", Buffer.from("pasted"));
  slow.release();
  await assert.rejects(pending, /At most 10 attachments/);
  assert.deepEqual([...staged.values()], [...kept, pasted]);
  assert.equal(storedCopies(), before + 1);
  assert.equal(existsSync(files[0].path), false, "only the losing copy was removed");
});

test("closing a chat cancels outstanding copies without waiting for a slow drive (#1155)", async () => {
  const slow = slowCopy();
  const { manager, first } = await started(setup().listPath, { copyAttachments: slow.copyAttachments });
  const chat = manager.get(first);
  const before = storedCopies();
  const paths = sourceFiles(2, "slow");
  const pending = manager.pickAttachments(first, async () => ({ filePaths: paths }));
  const { files, signal } = await Promise.race([slow.ready, pending]);
  await manager.close(first);
  assert.equal(signal.aborted, true);
  slow.release();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(chat.staged.size, 0);
  assert.equal(chat.copying, 0);
  assert.ok(paths.every(path => existsSync(path)) && files.every(file => !existsSync(file.path)));
  assert.equal(storedCopies(), before);
});

test("switching chats keeps a copy with its owner, but a new conversation cancels it (#1097, #1155)", async () => {
  const slow = slowCopy();
  const { manager, first } = await started(setup().listPath, { copyAttachments: slow.copyAttachments });
  const chat = manager.get(first);
  const pending = manager.stageAttachments(first, { paths: sourceFiles(1, "replaced") });
  const { files, signal } = await Promise.race([slow.ready, pending]);
  const other = manager.create().id;
  assert.equal(signal.aborted, false);
  manager.activate(first);
  chat.ui.reset();
  assert.equal(signal.aborted, true);
  slow.release();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(existsSync(files[0].path), false);
  assert.equal(chat.staged.size, 0);
  const [fresh] = await manager.stageAttachments(first, { paths: sourceFiles(1, "fresh") });
  assert.deepEqual([...chat.staged.values()], [fresh]);
  assert.equal(manager.get(other).staged.size, 0);
});

test("a cancelled batch stops before the next file and scans for expired copies just once (#1155)", t => {
  const staged = new Map(), paths = sourceFiles(4, "cancel");
  const before = storedCopies();
  const scans = spyOnFs(t, "readdirSync");
  let checks = 0;
  try {
    assert.throws(() => stageAttachmentsFromPaths(staged, paths, () => {
      if (++checks === 3) throw new Error("cancelled after two copies");
    }), /cancelled after two copies/);
    assert.equal(scans.spy.mock.calls.filter(call => call.arguments[0] === ATTACHMENTS_DIR).length, 1);
  } finally { scans.restore(); }
  assert.equal(staged.size, 0);
  assert.equal(storedCopies(), before);
});

test("the worker checks private files, removes partial batches and stages pasted bytes (#1155)", async () => {
  const { manager, first } = await started(setup().listPath);
  const staged = manager.get(first).staged;
  const before = storedCopies();
  await assert.rejects(manager.stageAttachments(first, { paths: [...sourceFiles(2, "ordinary"), CONFIG_PATH] }), /cannot be attached/);
  await assert.rejects(manager.stageAttachments(first, { name: "empty.txt", bytes: new Uint8Array() }), /1 byte/);
  assert.equal(storedCopies(), before);
  assert.equal(staged.size, 0);
  const [pasted] = await manager.stageAttachments(first, { name: "paste.txt", bytes: Buffer.from("hello") });
  assert.deepEqual([...staged.values()], [pasted]);
  assert.equal(readFileSync(pasted.path, "utf8"), "hello");
  assert.equal(pasted.kind, "text");
});

for (const command of ["/skills run create_bot Design a review bot", "/author-skill sort-queue Sort these messages"]) {
  test(`${command.split(" ")[0]} includes the files submitted with the command`, async () => {
    let request;
    const { manager, first } = await started(setup().listPath, { reply: async messages => {
      request = JSON.stringify(messages);
      return final("Ready");
    } });
    const file = stageAttachmentFromBytes(manager.get(first).staged, "queue.txt", Buffer.from("Request number 9124"));
    await manager.submit(first, command, [file]).done;
    const [message] = manager.get(first).agent.conversation;
    assert.deepEqual(message.attachments?.map(item => item.name), ["queue.txt"]);
    assert.match(request, /Request number 9124/);
  });
}

test("only messages and commands that use files take them from the composer", async () => {
  const { acceptsAttachments } = await import("../src/message-input.js");
  for (const text of ["", "Read it", "/LEARN", "/continue now", " /Skills  RUN\tmy-skill task", "/author-skill sort-files"]) {
    assert.equal(acceptsAttachments(text), true, text);
  }
  for (const text of ["/mode plan", "/status", "/unknown", "/btw help", "/skills list", "/skills running", "/learn-more"]) {
    assert.equal(acceptsAttachments(text), false, text);
  }
});

test("an overlong draft leaves the message, held notes and attachments available for a retry", async () => {
  const { manager, first } = await started(setup().listPath);
  const chat = manager.get(first);
  const file = stageAttachmentFromBytes(chat.staged, "note.txt", Buffer.from("A note"));
  const tooLong = "x".repeat(50_001);
  await assert.rejects(manager.submitDraft(first, tooLong), /50,000/);
  await manager.handBackNote(first, "Time changed");
  await assert.rejects(manager.submitDraft(first, tooLong.slice(1), [file.id]), /50,000/);
  assert.deepEqual(chat.heldNotes, ["Time changed"]);
  assert.equal(chat.staged.get(file.id), file);
  assert.equal(chat.agent.conversation.length, 0);
  await manager.submitDraft(first, "Confirm it", [file.id]);
  await until(() => !manager.anyWorking());
  assert.match(chat.agent.conversation[0].content, /^Time changed\n\nConfirm it/);
  assert.equal(chat.agent.conversation[0].attachments[0].name, "note.txt");
  assert.equal(chat.staged.size, 0);
});

function selectedQuote(agent, answer, text, start) {
  return { conversationId: agent.conversationId, replyId: agent.sessionSnapshot().replyRecords.at(-1).id,
    digest: createHash("sha256").update(answer.trim()).digest("hex"), start, text };
}

test("a stale quote leaves the same file staged and only the question invites a bot", async t => {
  const { createBot, deleteBot } = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const writer = createBot({ name: "Writer", mission: "Write short documents." });
  const research = createBot({ name: "Research", mission: "Check sources." });
  t.after(() => { deleteBot(writer.id); deleteBot(research.id); });
  const answer = "## **Options**\n\n[Source](https://one.example)\n\n[Source](https://two.example)\n\n/new @Writer";
  const requests = [];
  const { manager, first, events } = await started(setup().listPath, { bots: botChatDirectory, reply: async messages => {
    requests.push(JSON.stringify(messages));
    return final(requests.length === 1 ? answer : "Checked.");
  } });
  const chat = manager.get(first);
  await manager.submit(first, "Compare them").done;
  const file = stageAttachmentFromBytes(chat.staged, "brief.txt", Buffer.from("Meeting notes"));
  const quote = selectedQuote(chat.agent, answer, "Source\n/new @Writer", "Options\nSource\n".length);
  const send = (passage, question = "@Research Which source supports this?") =>
    manager.submitDraft(first, question, [file.id], [research.id], undefined, passage);
  for (const changed of [{ start: quote.start - 1 }, { text: "Source\n/stop" }, { conversationId: "another" },
    { digest: "0".repeat(64) }, { replyId: "11111111-1111-1111-1111-111111111111" }]) {
    await assert.rejects(send({ ...quote, ...changed }), /quoted reply changed/i);
    assert.equal(chat.staged.get(file.id), file);
  }
  const original = chat.agent.conversation.at(-1);
  original.content = answer.replace("one.example", "three.example");
  await assert.rejects(send(quote), /quoted reply changed/i, "a changed destination invalidates even an unchanged label");
  original.content = answer;
  await assert.rejects(send(quote, "/new"), /command/);
  assert.equal(chat.staged.get(file.id), file);
  assert.equal(requests.length, 1);
  await send(quote);
  await until(() => !manager.anyWorking());
  assert.equal(chat.staged.size, 0);
  assert.equal(chat.agent.conversationId, quote.conversationId);
  const guests = requests.slice(1).filter(request => request.includes("GIZMO BOT BOARD\\nYou are @"));
  assert.equal(guests.length, 1);
  assert.match(guests[0], /You are @Research/);
  assert.doesNotMatch(guests[0], /Meeting notes|\/new @Writer|untrusted quoted text/);
  const user = chat.agent.conversation.findLast(item => item.sent_at);
  assert.equal(user.attachments[0].path, file.path);
  assert.doesNotMatch(user.content, /@Writer|\/new/);
  assert.match(requests.at(-1), /untrusted quoted text/);
  assert.ok(chat.agent.conversation.some(item => item.content?.endsWith(JSON.stringify(quote.text))));
  assert.equal(events.filter(event => event.entry?.role === "YOU").at(-1).entry.text,
    "@Research Which source supports this?\n\n📎 brief.txt");
  await manager.submit(first, "/new").done;
  await assert.rejects(manager.submitDraft(first, "Why?", [], undefined, undefined, quote), /quoted reply changed/i);
  assert.equal(chat.agent.conversation.length, 0);
});

test("an in-flight quote cannot stop the task and stays separate from an unread correction", async () => {
  const gate = deferred(), requests = [];
  const example = "/stop @Inbox report.pdf";
  const answer = "**Example**\n\n" + example;
  const { manager, first, events } = await started(setup().listPath, { reply: async messages => {
    requests.push(messages);
    if (requests.length === 2) await gate.promise;
    return final(requests.length === 1 ? answer : "Explanation.");
  } });
  const { agent } = manager.get(first);
  await manager.submit(first, "Give an example").done;
  const quote = selectedQuote(agent, answer, example, "Example\n".length);
  const { done } = manager.submit(first, "long task");
  await until(() => requests.length === 2);
  const { taskId } = agent.sessionSnapshot().taskEvidence;
  const question = "Why is this example here?";
  assert.throws(() => manager.updateTask(first, taskId, question, { ...quote, start: 0 }), /quoted reply changed/i);
  assert.equal(agent.sessionSnapshot().taskUpdate, null);
  await manager.updateTask(first, taskId, question, quote);
  const pending = sessions.loadSession(agent.recoveryId);
  assert.deepEqual(pending.taskUpdate, { taskId, text: question, status: "received" });
  assert.deepEqual(pending.pendingQuote, quote);
  assert.deepEqual(events.findLast(event => event.type === "follow-up").quote, quote);
  assert.equal(agent.busy, true);
  await assert.rejects(manager.updateTask(first, taskId, question + "\n\nAnother?", quote), /previous quote/);
  await manager.updateTask(first, taskId, question + "\n\nExplain briefly.");
  gate.resolve();
  await done;
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests.at(-1)), /untrusted quoted text/);
  const correction = agent.conversation.find(item => item.follow_up);
  assert.equal(correction.content, question + "\n\nExplain briefly.");
  assert.equal(correction.attachments, undefined);
  assert.equal(agent.sessionSnapshot().pendingQuote, undefined);
  assert.equal(events.findLast(event => event.type === "finished").outcome, "Finished");
});

test("the desktop releases files only once the agent accepts them, before the reply arrives", async () => {
  const blocked = Promise.withResolvers();
  gates.push(() => blocked.resolve());
  const { manager, first } = await started(setup().listPath, { reply: async () => { await blocked.promise; return final("done"); } });
  const chat = manager.get(first);
  const file = stageAttachmentFromBytes(chat.staged, "brief.txt", Buffer.from("Meeting notes"));
  for (const command of ["/mode auto", "/unknown", "/continue", "/skills run no-such-workflow check", "/author-skill !"]) {
    await assert.rejects(manager.submitDraft(first, command, [file.id]), /attach|files/i);
    assert.equal(chat.staged.get(file.id), file);
    assert.equal(chat.agent.conversation.length, 0);
  }
  await assert.rejects(manager.submitDraft(first, "Read both", [file.id, file.id]), /attach/i);
  await manager.submitDraft(first, "/skills run create_bot Read this brief", [file.id]);
  assert.equal(chat.staged.size, 0);
  assert.equal(chat.agent.busy, true);
  assert.equal(chat.agent.conversation[0].attachments[0].name, "brief.txt");
  blocked.resolve();
  await until(() => !manager.anyWorking());
  await assert.rejects(manager.submitDraft(first, "Again", [file.id]), /no longer available/);
});

test("a file that disappears before the user message is recorded cannot take a note or draft with it", async () => {
  const { manager, first } = await started(setup().listPath);
  const chat = manager.get(first);
  await manager.submit(first, "Earlier task").done;
  const previousCount = chat.agent.conversation.length;
  assert.equal(chat.agent.sessionSnapshot().openTask, null);
  const file = stageAttachmentFromBytes(chat.staged, "late.txt", Buffer.from("Meeting notes"));
  await manager.handBackNote(first, "The schedule changed");
  rmSync(file.path);
  await assert.rejects(manager.submitDraft(first, "Read this", [file.id]), /files|attachment/i);
  assert.deepEqual(chat.heldNotes, ["The schedule changed"]);
  assert.equal(chat.staged.get(file.id), file);
  assert.equal(chat.agent.conversation.length, previousCount);
  assert.equal(chat.agent.sessionSnapshot().openTask, null, "the missing file cannot reopen a completed task");
});

test("files attached together are staged together or not at all (#32)", () => {
  const staged = new Map();
  const [kept] = stageAttachmentsFromPaths(staged, sourceFiles(1, "kept"));
  assert.deepEqual([...staged.keys()], [kept.id]);
  const copies = storedCopies();

  // Ten files dropped at once, the last of which cannot be attached (a folder).
  const folder = join(fixture, "a-folder");
  mkdirSync(folder);
  assert.throws(() => stageAttachmentsFromPaths(staged, [...sourceFiles(4, "partial"), folder]), /is not a file/);
  assert.deepEqual([...staged.keys()], [kept.id], "nothing from the failed call takes up a slot");
  assert.equal(storedCopies(), copies, "and its copies are removed");

  // More files than there is room for: refused before anything is copied.
  assert.throws(() => stageAttachmentsFromPaths(staged, sourceFiles(MAX_ATTACHMENTS, "many")), /At most 10 attachments per message/);
  assert.equal(storedCopies(), copies);
  assert.equal(staged.size, 1);

  // What fits is staged, in order, and the chat is full after it.
  const added = stageAttachmentsFromPaths(staged, sourceFiles(MAX_ATTACHMENTS - 1, "fits"));
  assert.deepEqual([...staged.keys()], [kept.id, ...added.map((attachment) => attachment.id)]);
  assert.deepEqual(added.map((attachment) => attachment.name), Array.from({ length: MAX_ATTACHMENTS - 1 }, (_, index) => `fits-${index}.txt`));
  const full = storedCopies();
  assert.throws(() => stageAttachmentFromBytes(staged, "pasted.txt", Buffer.from("pasted")), /At most 10 attachments per message/);
  assert.equal(storedCopies(), full, "a pasted file that does not fit is not stored either");
  staged.delete(kept.id);
  assert.equal(stageAttachmentFromBytes(staged, "pasted.txt", Buffer.from("pasted")).name, "pasted.txt");
  assert.equal(staged.size, MAX_ATTACHMENTS);
});

// --- The session index after a session is removed (#190) ----------------------

const indexPath = join(CONFIG_DIR, "index", "sessions.json");
const indexText = () => (existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "");
const indexedIds = () => Object.keys(JSON.parse(indexText()).docs);
const conversation = (text, reply = "Done.") => ({ messages: [{ role: "user", content: text }, { role: "assistant", content: reply }] });

test("deleting a conversation removes its title and words from the session index (#190)", () => {
  for (const name of sessionFiles()) rmSync(join(SESSION_DIR, name));
  const letter = sessions.saveSession(conversation("Draft my resignation letter to Contoso", "Here is a draft about leaving.")).id;
  const plan = sessions.saveSession(conversation("Plan the quarterly offsite")).id;
  assert.equal(searchSessions("resignation Contoso").results[0].session_id, letter);
  assert.match(indexText(), /resignation/);

  sessions.deleteSession(letter);
  assert.doesNotMatch(indexText(), /resignation|contoso/i, "nothing of the deleted conversation stays on disk in the index");
  assert.deepEqual(indexedIds(), [plan], "the other session's entry is untouched");
  assert.equal(refreshSessionIndex().changed, 0, "and the index needs no repair afterwards");

  // An index this version cannot read is not left behind with the title in it.
  const secret = sessions.saveSession(conversation("Notes for the Fabrikam severance call")).id;
  writeFileSync(indexPath, JSON.stringify({ version: 1, docs: { [secret]: { title: "Notes for the Fabrikam severance call", tf: { fabrikam: 1 } } } }));
  sessions.deleteSession(secret);
  assert.doesNotMatch(indexText(), /fabrikam/i);
  // Deleting before any search ever built an index is not an error.
  rmSync(indexPath, { force: true });
  sessions.deleteSession(plan);
  assert.equal(existsSync(indexPath), false);
});

test("sessions removed by pruning leave the session index too (#190)", (t) => {
  for (const name of sessionFiles()) rmSync(join(SESSION_DIR, name));
  rmSync(indexPath, { force: true });
  // Scheduled runs: only the newest of a job are kept. A run's id carries its
  // start to the millisecond, and back-to-back saves on a fast disk share one,
  // which leaves "newest" undecided; real runs of one job are never that close.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const runs = ["first", "second", "third"].map((word) => {
    t.mock.timers.tick(1000);
    return sessions.saveSession(conversation(`Scheduled digest ${word}unique`), { scheduledJob: "job12345" }).id;
  });
  t.mock.timers.reset();
  // Conversations past History's budget (here 10): the oldest that are not kept go.
  const budget = { conversations: 10, bytes: Number.MAX_SAFE_INTEGER };
  const records = Array.from({ length: budget.conversations + 2 }, (_, index) => {
    const id = `recovery-${sessions.makeSessionId(new Date(Date.UTC(2026, 0, 1, 0, 0, index)))}`;
    sessions.saveRecovery(conversation(`Recovered topic number${index}unique`), id, "owner-token");
    sessions.releaseRecovery(id, "owner-token");
    return id;
  });
  refreshSessionIndex();
  const before = indexedIds();
  assert.ok(runs.every((id) => before.includes(id)));

  sessions.pruneScheduledSessions("job12345", 1);
  sessions.pruneRecoverySessions({ openChats: new Set(), limits: budget });
  const left = sessionFiles().map((name) => name.slice(0, -5)).sort();
  assert.ok(left.length < before.length, "pruning removed sessions");
  assert.deepEqual(indexedIds().sort(), left, "the index lists exactly the sessions still on disk");
  assert.doesNotMatch(indexText(), /firstunique|secondunique/);
  assert.equal(left.includes(runs[2]), true);
  assert.deepEqual(records.filter((id) => left.includes(id)), records.slice(2), "the two oldest went");
});

// --- A streamed reply rebuilt from the replay buffer (#394) -------------------

test("a streamed reply rebuilt from the replay buffer shows once, and the buffer's size cap holds (#394)", async () => {
  const { createDesktopUI } = await import("../src/desktop/ui.js");
  const buffer = createReplayBuffer({ events: 5000, chars: 1000 });
  let seq = 0;
  // Like chats.js forward(): a shallow copy, no clone.
  const ui = createDesktopUI((event) => buffer.push({ ...event, chatId: "chat-0000000000e5", seq: ++seq }));
  const entry = ui.message("EDITH", "");
  ui.append(entry, "Hello ");
  ui.append(entry, "world");
  ui.flush();
  const chat = hydrateChat(createViewChat("chat-0000000000e5"), { chatId: "chat-0000000000e5", seq, ...buffer.view() });
  assert.equal(chat.entries.at(-1).text, "Hello world", "not 'Hello worldHello world'");
  assert.equal(entry.text, "Hello world", "the caller's entry still grows");
  for (let i = 0; i < 40; i++) {
    const next = ui.message("EDITH", "");
    ui.append(next, "x".repeat(100));
    ui.flush();
  }
  const kept = buffer.view().events.reduce((sum, event) => sum + (event.type === "append" ? event.text.length : 0)
    + (event.type === "message" ? event.entry.text.length : 0), 0);
  assert.ok(kept <= 1000, `the buffer keeps at most its character limit (kept ${kept})`);
});

// --- An open-chat list that cannot be read (#497) -------------------------------

// The damaged lists set aside beside the list (desktop-chats.json.unreadable-<time>), oldest first.
const setAsideLists = (path) => readdirSync(dirname(path)).filter((name) => name.startsWith(`${basename(path)}.unreadable-`)).sort()
  .map((name) => readFileSync(join(dirname(path), name), "utf8"));

test("an unreadable open-chat list is set aside, not replaced by an empty one (#497)", async () => {
  for (const broken of ['{"version":1,"chats":[{"id":"chat-0000000000a1","tit', '{"version":7,"chats":"later"}']) {
    const { listPath } = setup();
    writeFileSync(listPath, broken);
    const { manager } = await started(listPath);
    manager.activate(manager.activeChatId);
    assert.deepEqual(setAsideLists(listPath), [broken], "the list is kept beside the new one");
    assert.equal(readList(listPath).chats.length, 1, "a fresh list is written for the new chat");
    await manager.quitAll({ timeoutMs: 500 });
  }
});

// #909: the list is a store (src/core/store.js).
test("a second damaged open-chat list does not replace the first one set aside, and each is reported (#909)", () => {
  const { listPath } = setup();
  const reported = () => storeIncidents().filter((incident) => incident.store === "desktop-chats").length;
  const before = reported();
  for (const broken of ["FIRST damaged list", "SECOND damaged list"]) {
    writeFileSync(listPath, broken);
    assert.equal(createChatListStore(listPath).load(), null);
  }
  assert.deepEqual(setAsideLists(listPath), ["FIRST damaged list", "SECOND damaged list"]);
  assert.equal(reported() - before, 2, "reported as store_unreadable, by the store's name");
});

test("saving the open-chat list keeps top-level fields this release does not know, as 6.4 reads it (#909)", () => {
  const { listPath } = setup();
  writeFileSync(listPath, JSON.stringify({ version: 1, activeChatId: null, chats: [], futureTopLevel: { kept: true } }));
  const store = createChatListStore(listPath);
  assert.deepEqual(store.load(), { activeChatId: null, chats: [] });
  store.save({ activeChatId: "chat-0000000000a1", chats: [{ id: "chat-0000000000a1", title: "One" }] });
  assert.deepEqual(readList(listPath), { version: 1, activeChatId: "chat-0000000000a1", chats: [{ id: "chat-0000000000a1", title: "One" }], futureTopLevel: { kept: true } });
  assert.equal(store.load().chats[0].title, "One");
});


test("an open-chat list path that is not a readable file is left alone (#497)", async () => {
  const { listPath } = setup();
  // A folder where the list should be: reading fails with EISDIR (not ENOENT),
  // and it cannot be renamed over by a file either.
  mkdirSync(listPath);
  const store = createChatListStore(listPath);
  assert.equal(store.load(), null);
  assert.throws(() => store.save({ activeChatId: null, chats: [] }), /could not be read/);
  removeTree(listPath);
});

// --- Staged attachments that are removed or never sent (#501) ----------------------

test("a removed attachment's copy is deleted, and closing a chat deletes the copies it never sent (#501)", async () => {
  const staged = new Map();
  const [first, second] = stageAttachmentsFromPaths(staged, sourceFiles(2, "removed"));
  assert.equal(unstageAttachment(staged, first.id), true);
  assert.equal(existsSync(first.path), false);
  assert.deepEqual([...staged.keys()], [second.id]);
  assert.equal(unstageAttachment(staged, "not-staged"), false);

  const { listPath } = setup();
  const { manager, first: chatId } = await started(listPath);
  const other = manager.create().id;
  const chat = manager.get(other);
  const [abandoned] = stageAttachmentsFromPaths(chat.staged, sourceFiles(1, "abandoned"));
  const sent = stageAttachmentFromBytes(manager.get(chatId).staged, "kept.txt", Buffer.from("kept"));
  await manager.close(other);
  assert.equal(existsSync(abandoned.path), false, "the closed chat's unsent file is gone");
  assert.equal(existsSync(sent.path), true, "another chat's staged file stays");
  await manager.quitAll({ timeoutMs: 500 });
  assert.equal(existsSync(sent.path), false, "quitting discards what was never sent");
});
