// Several chats (agents) running at once in one process, as the desktop app
// runs them: no Electron, real agents, mock model clients.
import { askBefore } from "./helpers/approval-rules.js";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { join } from "node:path";
import { serialize } from "node:v8";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";

const { root: fixture } = agentFixture("multi-chat");
const { CONFIG_PATH, CONFIG_DIR, SESSION_DIR, SCHEDULE_RUNS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { createChatManager, normalizeMaxWorking, CHAT_ID_PATTERN } = await import("../src/desktop/chats.js");
mkdirSync(CONFIG_DIR);
const config = (extra = "") => writeFileSync(CONFIG_PATH, baseConfig + extra);
beforeEach(() => { config(); process.env.MODEL = "fixture"; process.env.TOOL_MODE = "native"; });

const call = (name, id = "call-1") => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] }, "tool_calls");
function custom(name, execute) {
  return { name, execute, definition: { type: "function", function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
// Waits for the promise unless the request is cancelled first.
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve);
  });
}
// The text the user typed in this chat (the request also carries client context).
const userSaid = (messages, text) => messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(text));
// By the clock, not a count of turns: Windows timers tick every ~15 ms and a
// busy CI runner is slower still at restoring a conversation from disk.
async function until(condition, label = "condition", timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// A manager whose model replies through `reply(messages, signal)`; every
// event the renderer would receive is kept in `events`.
// `more` is passed to the manager as it is (now, onExitRequest, ...).
async function managerWith(reply, { tools = [], maxWorking = 4, store = null, bots = null, teamChats, ...more } = {}) {
  const events = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), store, maxWorking, bots, ...more,
    agentDependencies: { teamChats, executeLlmCall: (messages, _onText, signal) => reply(messages, signal), loadCustomTools: async () => tools },
  });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, events, first };
}
async function newChat(manager) {
  const { id } = manager.create();
  await manager.whenStarted(id);
  return id;
}
const statusOf = (manager, id) => manager.list().chats.find((chat) => chat.id === id)?.status;

test("a quota continuation interrupts teamwork until every chat is quiet again", async t => {
  let paused = false, limited = false, continuing = false;
  const teamChats = { pause() { paused = true; }, resume() { paused = false; }, offer() {}, cancel() {} };
  const gate = Promise.withResolvers();
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "Check after the quota reset")) {
      if (!limited) {
        limited = true;
        throw Object.assign(new Error("Limit reached"), { usageLimit: true, resumeAt: new Date(Date.now() - 59_500) });
      }
      continuing = true;
      await abortable(gate.promise, signal);
    }
    return final("Done.");
  }, { teamChats });
  t.after(() => { gate.resolve(); return manager.quitAll(); });
  const second = await newChat(manager);
  await manager.submit(first, "Check after the quota reset").done;
  assert.equal(paused, false);
  await until(() => continuing, "automatic continuation");
  assert.equal(paused, true);
  await manager.submit(second, "Another job").done;
  assert.equal(paused, true, "finishing another chat cannot restart the idle timer");
  gate.resolve();
  await until(() => !manager.anyWorking() && !paused, "idle after continuation");
});

// A bot's run record, as the scheduler writes it.
function writeBotRun(botId, started, outcome, report) {
  const directory = join(SCHEDULE_RUNS_DIR, botId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${started.replace(/[:.]/g, "-")}.md`),
    `# Bot\n\n- Started: ${started}\n- Finished: ${started}\n- Outcome: ${outcome}\n- Session: not saved\n\n## Report\n\n${report}\n`);
}
const chatEvents = (events, id) => events.filter((event) => event.chatId === id);

test("two chats run at once with independent conversations, events and recovery records", async () => {
  const gate = Promise.withResolvers();
  const { manager, events, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "alpha task")) { await abortable(gate.promise, signal); return final("alpha done"); }
    return final("beta done");
  });
  const second = await newChat(manager);
  assert.match(first, CHAT_ID_PATTERN); assert.notEqual(first, second);
  const alpha = manager.submit(first, "alpha task").done;
  await until(() => statusOf(manager, first) === "working", "first chat working");
  await manager.submit(second, "beta task").done;
  assert.equal(statusOf(manager, first), "working", "the first chat keeps working while the second finishes");
  assert.equal(statusOf(manager, second), "idle", "the shown chat finishing is not unseen");
  gate.resolve();
  await alpha;
  const a = manager.get(first).agent, b = manager.get(second).agent;
  assert.ok(a.conversation.some((m) => m.content === "alpha done"));
  assert.ok(!a.conversation.some((m) => String(m.content).includes("beta")), "no cross-talk into the first conversation");
  assert.ok(!b.conversation.some((m) => String(m.content).includes("alpha")), "no cross-talk into the second conversation");
  assert.notEqual(a.recoveryId, b.recoveryId);
  assert.ok(existsSync(join(SESSION_DIR, `${a.recoveryId}.json`)) && existsSync(join(SESSION_DIR, `${b.recoveryId}.json`)));
  // Every chat event is tagged, and each chat's sequence is strictly increasing.
  for (const id of [first, second]) {
    const seqs = chatEvents(events, id).map((event) => event.seq);
    assert.ok(seqs.length > 3);
    assert.deepEqual(seqs, seqs.slice().sort((x, y) => x - y));
    assert.equal(new Set(seqs).size, seqs.length);
  }
  assert.ok(!chatEvents(events, first).some((event) => event.type === "message" && event.entry.text.includes("beta")));
  // The first chat finished while not shown: done (unseen) until shown.
  assert.equal(statusOf(manager, first), "done");
  assert.deepEqual(manager.activate(first), { chatId: first });
  assert.equal(statusOf(manager, first), "idle");
  const snapshot = manager.snapshot(first);
  assert.equal(snapshot.seq, chatEvents(events, first).at(-1).seq);
  assert.ok(snapshot.events.some((event) => event.type === "message" && event.entry.text.includes("alpha task")));
  await manager.quitAll({ timeoutMs: 2000 });
});

test("switching between hydrated chats neither builds nor requests another replay", async t => {
  const { createStore, receiveEvents, hydrate, selectChat, chatsNeedingSnapshot } = await import("../src/desktop/renderer/chat-store.js");
  const { manager, events, first } = await managerWith(() => final("Unused"));
  t.after(() => manager.quitAll());
  const ids = [first, await newChat(manager)];
  const views = [];
  for (const id of ids) {
    const { ui, replay } = manager.get(id);
    for (let i = 0; i < 80; i++) ui.message("HISTORY", "x".repeat(40_000));
    views.push(t.mock.method(replay, "view"));
  }
  let store = receiveEvents(createStore(), events.splice(0));
  for (const id of ids) {
    const snapshot = manager.snapshot(id);
    assert.ok(serialize(snapshot).byteLength > 2_000_000, "a large replay is available");
    store = hydrate(store, id, snapshot);
  }
  let bytes = 0;
  for (let i = 0; i < 10; i++) {
    const id = ids[i % 2];
    store = selectChat(store, id);
    bytes += serialize(manager.activate(id)).byteLength;
    store = receiveEvents(store, events.splice(0));
    assert.equal(store.selectedChatId, id);
    assert.deepEqual(chatsNeedingSnapshot(store), []);
  }
  const counts = views.map(view => view.mock.callCount());
  t.diagnostic(`Ten activations returned ${bytes} serialized bytes and built ${counts[0] + counts[1] - 2} extra snapshots`);
  assert.ok(bytes < 1000, "activation replies stay small");
  assert.deepEqual(counts, [1, 1], "just the two initial snapshots");
});

test("a lead bot can propose an @ invitation in an ordinary desktop chat before anyone else is on the board", async t => {
  const { createBot, deleteBot } = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const lead = createBot({ name: "Planner", mission: "Plan meetings." });
  const guest = createBot({ name: "Time Keeper", mission: "Check calendars." });
  const requests = [];
  const { manager, events } = await managerWith(async messages => {
    requests.push(JSON.stringify(messages));
    return final(["@Time-Keeper, which date works?", "Thursday works.", "Let's meet Thursday.", "New answer."][requests.length - 1] ?? "Unexpected.");
  }, { bots: botChatDirectory });
  t.after(async () => {
    await manager.quitAll({ timeoutMs: 2000 });
    for (const bot of [lead, guest]) deleteBot(bot.id);
  });
  const { id } = manager.openBot(lead.id);
  await manager.whenStarted(id);
  await manager.handBackNote(id, "Private browser hand-back.");
  await manager.submitDraft(id, "Find a meeting date.");
  await until(() => statusOf(manager, id) !== "working", "invitation approval");
  assert.equal(statusOf(manager, id), "awaiting_approval");
  assert.equal(requests.length, 1);
  assert.match(requests[0], /@Time-Keeper/);
  const prompt = chatEvents(events, id).findLast(event => event.type === "prompt");
  assert.equal(prompt.kind, "confirm");
  assert.match(prompt.effect.what, /@Planner.*@Time-Keeper/);
  assert.match(prompt.label, /which date works/);
  assert.equal(prompt.allowAlways, true);
  assert.match(prompt.alwaysScope, /bot invitations in every desktop chat/);
  assert.equal(manager.answer(id, prompt.id, "approve"), true);
  await until(() => statusOf(manager, id) === "idle", "combined reply");
  assert.equal(requests.length, 3);
  assert.match(requests[1], /GIZMO BOT BOARD.*You are @Time-Keeper/);
  assert.match(requests[1], /Find a meeting date/);
  assert.match(requests[1], /which date works/);
  assert.doesNotMatch(requests[1], /Private browser hand-back|Plan meetings/);
  assert.match(requests[2], /Thursday works/);
  assert.ok(chatEvents(events, id).some(e => e.type === "step-start" && e.speaker === guest.id));
  const history = manager.get(id).agent.conversation;
  assert.equal(history.at(-1).content, "Let's meet Thursday.");
  assert.doesNotMatch(JSON.stringify(history), /which date works|Thursday works/);
  await manager.submitDraft(id, "A different task.");
  await until(() => statusOf(manager, id) === "idle", "next reply");
  assert.doesNotMatch(requests[3], /which date works|Thursday works/);
});

test("approvals are per chat: answering or cancelling one never touches the other", async () => {
  await askBefore("fixture_write");
  const ran = [];
  let count = 0;
  const tool = custom("fixture_write", () => { ran.push(++count); return { ok: true }; });
  const { manager, events, first } = await managerWith(async (messages) => {
    if (messages.some((message) => message.role === "tool")) return final("finished");
    return call("fixture_write");
  }, { tools: [tool] });
  const second = await newChat(manager);
  const runA = manager.submit(first, "write in a").done;
  const runB = manager.submit(second, "write in b").done;
  await until(() => statusOf(manager, first) === "awaiting_approval" && statusOf(manager, second) === "awaiting_approval", "two pending approvals");
  assert.equal(manager.list().awaitingApproval, 2);
  const promptA = chatEvents(events, first).findLast((event) => event.type === "prompt");
  const promptB = chatEvents(events, second).findLast((event) => event.type === "prompt");
  assert.equal(promptA.kind, "confirm"); assert.equal(promptB.kind, "confirm");
  const status = events.findLast((event) => event.type === "chats:status");
  assert.equal(status.awaitingApproval, 2);
  // Prompt ids are per chat; an answer is routed only by (chatId, requestId).
  if (promptA.id !== promptB.id) assert.equal(manager.answer(second, promptA.id, "approve"), false);
  assert.equal(manager.answer(second, promptB.id, "approve"), true);
  await runB;
  assert.deepEqual(ran, [1]);
  assert.equal(statusOf(manager, first), "awaiting_approval", "chat A is still waiting after chat B was answered");
  manager.cancel(first);
  await runA;
  assert.deepEqual(ran, [1], "the cancelled chat's tool never ran");
  assert.ok(manager.get(second).agent.conversation.some((m) => m.content === "finished"));
  assert.ok(chatEvents(events, first).some((event) => event.type === "dismiss-prompt" && event.id === promptA.id));
  // Chat B saw exactly one dismissal (its own answer), none from cancelling chat A.
  assert.equal(chatEvents(events, second).filter((event) => event.type === "dismiss-prompt" && event.id === promptB.id).length, 1);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("cancelling one chat leaves the other running", async () => {
  const gates = { a: Promise.withResolvers(), b: Promise.withResolvers() };
  const { manager, events, first } = await managerWith(async (messages, signal) => {
    const key = userSaid(messages, "first long task") ? "a" : "b";
    await abortable(gates[key].promise, signal);
    return final(`${key} done`);
  });
  const second = await newChat(manager);
  const runA = manager.submit(first, "first long task").done;
  const runB = manager.submit(second, "second long task").done;
  await until(() => manager.get(first).agent.busy && manager.get(second).agent.busy, "both busy");
  manager.cancel(first);
  await runA;
  assert.equal(manager.get(first).agent.busy, false);
  assert.equal(manager.get(second).agent.busy, true, "the other chat is still working");
  assert.equal(chatEvents(events, first).findLast((event) => event.type === "finished").outcome, "Stopped");
  gates.b.resolve();
  await runB;
  assert.equal(chatEvents(events, second).findLast((event) => event.type === "finished").outcome, "Finished");
  assert.ok(manager.get(second).agent.conversation.some((m) => m.content === "b done"));
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the working-chat limit is enforced and global settings wait for every chat", async () => {
  const gate = Promise.withResolvers();
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "hold")) await abortable(gate.promise, signal);
    return final("ok");
  }, { maxWorking: 2 });
  const second = await newChat(manager);
  const third = await newChat(manager);
  const runs = [manager.submit(first, "hold one").done, manager.submit(second, "hold two").done];
  await until(() => manager.list().working === 2, "two working");
  assert.throws(() => manager.submit(third, "one more"), /2 tasks are already running.*Concurrent tasks in Settings, Behavior/);
  // The question asked on close names the chats with a task, by title only.
  assert.deepEqual(manager.runningTasks().map(({ id, waiting }) => [id, waiting]), [[first, false], [second, false]]);
  assert.throws(() => manager.submit(first, "again"), /Finish or stop the current task first/);
  assert.throws(() => manager.assertNoneWorking(), /all active tasks/);
  // A model change typed in an idle chat is refused while others work.
  await manager.command(third, "/model other-model");
  assert.equal(process.env.MODEL, "fixture");
  assert.ok(manager.snapshot(third).events.some((event) => event.type === "message" && /Another task is running/.test(event.entry.text)));
  gate.resolve();
  await Promise.all(runs);
  manager.assertNoneWorking();
  await manager.command(third, "/model other-model");
  assert.equal(process.env.MODEL, "other-model");
  assert.equal(normalizeMaxWorking("3"), 3); assert.equal(normalizeMaxWorking("0"), 8); assert.equal(normalizeMaxWorking(99), 16);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("a chat whose first task is still running is already in the saved list, with its recovery record (#774)", async () => {
  let saved = null;
  const store = { load: () => saved && structuredClone(saved), save: (data) => { saved = structuredClone(data); } };
  const gate = Promise.withResolvers();
  const { manager, first } = await managerWith(async (messages, signal) => { await abortable(gate.promise, signal); return final("reply"); }, { store });
  assert.equal(saved, null, "nothing has changed yet");
  const run = manager.submit(first, "a long first task").done;
  await until(() => manager.get(first).agent.busy && saved !== null, "first task saved");
  assert.deepEqual(saved.chats.map((chat) => [chat.id, chat.sessionId]), [[first, manager.get(first).agent.recoveryId]]);
  gate.resolve();
  await run;
  await manager.quitAll({ timeoutMs: 2000 });
});

test("closing a working chat stops only it, and the open-chat list is restored on restart", async () => {
  let saved = null;
  const store = { load: () => saved && structuredClone(saved), save: (data) => { saved = structuredClone(data); } };
  const gate = Promise.withResolvers();
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "hold forever")) await abortable(gate.promise, signal);
    return final("reply");
  }, { store });
  await manager.submit(first, "remember this conversation").done;
  const second = await newChat(manager);
  manager.rename(second, "Errands");
  const third = await newChat(manager);
  const run = manager.submit(third, "hold forever").done;
  await until(() => manager.get(third).agent.busy, "third busy");
  const closed = await manager.close(third, { timeoutMs: 2000 });
  await run;
  assert.equal(closed.closed, true);
  assert.throws(() => manager.get(third), /closed/);
  assert.equal(manager.list().chats.length, 2);
  assert.deepEqual(saved.chats.map((chat) => chat.id), [first, second]);
  assert.equal(saved.chats[1].title, "Errands");
  assert.ok(saved.chats[0].sessionId, "the conversation's recovery record is remembered");
  await manager.quitAll({ timeoutMs: 2000 });

  // A new process: the same chats come back, with the conversation resumed.
  const restarted = await managerWith(async () => final("after restart"), { store });
  const view = restarted.manager.list();
  assert.deepEqual(view.chats.map((chat) => chat.id), [first, second]);
  // Only the shown chat starts at launch. Which one is shown depends on
  // whether the first chat's reply and the second's creation fell in the same
  // millisecond, so the first is opened as the user would.
  restarted.manager.activate(first);
  await until(() => restarted.manager.get(first).agent.conversation.length > 0 && !restarted.manager.list().chats.some((chat) => chat.status === "working"), "restored conversation");
  assert.ok(restarted.manager.get(first).agent.conversation.some((m) => m.content === "remember this conversation"));
  assert.equal(view.chats[1].title, "Errands");
  await restarted.manager.quitAll({ timeoutMs: 2000 });
});

test("chat input is validated and the replay buffer is ordered and bounded", async () => {
  const { manager, first } = await managerWith(async () => final("hello"));
  assert.throws(() => manager.get("../etc"), /Invalid chat/);
  assert.throws(() => manager.get("chat-000000000000"), /closed/);
  assert.throws(() => manager.rename(first, ""), /a title/);
  assert.throws(() => manager.rename(first, "x".repeat(200)), /a title/);
  assert.equal(manager.answer(first, "1", "approve"), false);
  assert.equal(manager.answer(first, 1, 42), false);
  await manager.submit(first, "say hello").done;
  const { events, seq } = manager.snapshot(first);
  assert.ok(events.every((event, index) => index === 0 || event.seq > events[index - 1].seq));
  assert.ok(events.at(-1).seq <= seq);
  assert.ok(!events.some((event) => event.type === "focus" || event.type === "restore-input"), "one-off nudges are not replayed");
  await manager.command(first, "/new");
  // The command list is sent once, at start: it survives the reset so a view
  // that hydrates afterwards still has its slash commands.
  assert.deepEqual(manager.snapshot(first).events.slice(0, 2).map((event) => event.type), ["initialize", "reset"],
    "a reset starts the buffer again, keeping only the command list");
  await manager.quitAll({ timeoutMs: 2000 });
});

test("closing the shown chat shows the next one at once", async () => {
  const { manager, first } = await managerWith(async () => final("hello"));
  const second = await newChat(manager);
  manager.activate(second);
  const closing = manager.close(second);
  assert.equal(manager.list().activeChatId, first, "the successor is chosen before the close finishes");
  assert.equal((await closing).activeChatId, first);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("Done saves a chat, shows a new chat, persists, and a new message or Undo brings it back (#748)", async () => {
  let saved = null;
  const store = { load: () => null, save: (data) => { saved = data; } };
  const gate = Promise.withResolvers();
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "slow task")) { await abortable(gate.promise, signal); return final("slow done"); }
    return final("done");
  }, { store });
  assert.throws(() => manager.settle(first), /no conversation to mark Done/);
  await manager.submit(first, "first task").done;
  const result = manager.settle(first);
  assert.equal(result.settled, true);
  assert.notEqual(result.activeChatId, first, "Done shows a new chat");
  const fresh = result.activeChatId;
  assert.equal(manager.list().chats.length, 2, "one new chat was made for it");
  const summary = manager.list().chats.find((chat) => chat.id === first);
  assert.equal(summary.settled, true); assert.ok(Number.isFinite(summary.settledAt));
  assert.equal(summary.settledAuto, false, "made Done by the user");
  assert.ok(existsSync(join(SESSION_DIR, `${manager.get(first).agent.recoveryId}.json`)), "the conversation is in History");
  assert.equal(saved.chats.find((chat) => chat.id === first).settled, true, "the open-chat list keeps the flag");
  assert.equal("settledAuto" in saved.chats.find((chat) => chat.id === first), false, "only an automatic Done is marked");
  // Undo brings it back; Done again reuses the empty chat already in Chats.
  manager.settle(first, false);
  assert.equal(manager.list().chats.find((chat) => chat.id === first).settled, false);
  manager.activate(first);
  assert.equal(manager.settle(first).activeChatId, fresh, "an empty chat already in Chats is shown, not another new one");
  assert.equal(manager.list().chats.length, 2);
  await manager.whenStarted(fresh);
  const slow = manager.submit(fresh, "slow task").done;
  await until(() => statusOf(manager, fresh) === "working", "second chat working");
  assert.throws(() => manager.settle(fresh), /Finish or stop/);
  gate.resolve(); await slow;
  // Writing in a Done chat brings it back.
  await manager.submit(first, "follow-up").done;
  assert.equal(manager.list().chats.find((chat) => chat.id === first).settled, false);
  assert.throws(() => manager.settle(manager.activeChatId, "yes"), /Invalid settle/);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("specialists never displace Gizmo's open work, even at the old list limit", async t => {
  const { createChatListStore, MAX_OPEN_CHATS } = await import("../src/desktop/chats/chat-list-store.js");
  const path = join(fixture, "loaded-roster.json");
  const store = createChatListStore(path);
  const ids = Array.from({ length: 40 }, (_, index) => (index + 1).toString(16).padStart(8, "0"));
  const bots = { ids: () => new Set(ids), find: id => ({ id, name: `Bot ${id}` }) };
  const start = () => managerWith(async () => final("Ready."), { store, bots });
  let { manager } = await start();
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  while (manager.list().chats.length < MAX_OPEN_CHATS) manager.create({ activate: false });
  const original = manager.list().chats.map(chat => chat.id);
  const opened = ids.map(id => manager.openBot(id).id);
  await Promise.all([...original, ...opened].map(id => manager.whenStarted(id)));
  assert.equal(manager.list().chats.length, original.length + opened.length);
  assert.deepEqual(store.load().chats.filter(row => !row.botId).map(row => row.id).sort(), [...original].sort());
  assert.equal(manager.openBot(ids[0]).id, opened[0]);
  const legacy = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(legacy.chats.length, MAX_OPEN_CHATS);
  assert.ok(legacy.chats.some(chat => chat.id === legacy.activeChatId));
  assert.equal(legacy.moreChats.length, ids.length);
  assert.throws(() => manager.create(), /at most|limit/i, "general work still has its own limit");
  await manager.quitAll({ timeoutMs: 2000 });
  manager = (await start()).manager;
  assert.equal(manager.activeChatId, opened[0]);
  for (const [index, id] of ids.entries()) assert.equal(manager.get(opened[index]).botId, id);
  for (const id of original) assert.equal(manager.get(id).botId, null);
  assert.equal(manager.openBot(ids.at(-1)).id, opened.at(-1));
});

test("a download starting between the wait and the schedule lock preserves this bot's tabs and folder", async t => {
  const bots = await import("../src/bots.js");
  const api = await import("../src/desktop/bots-data.js");
  const computer = { ownFolder: true, ownBrowser: true };
  const bot = bots.createBot({ name: "Transfers", mission: "Organize files.", computer });
  const events = [];
  const { manager, first } = await managerWith(() => assert.fail("no model call"), {
    bots: api.botChatDirectory,
    waitForDownloads: id => { events.push(["wait", id]); },
    downloading(id) { events.push(["check", id]); return true; },
    resetBrowser: id => events.push(["reset", id]),
  });
  t.after(async () => { await manager.quitAll({ timeoutMs: 2000 }); bots.deleteBot(bot.id); });
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  manager.activate(first);
  const switchFolder = waitForDownloads => api.botActionFromDesktop(bot.id, "computer",
    { ...computer, ownFolder: false, waitForDownloads, taskIds: [] }, manager.computerChange(bot.id));
  await assert.rejects(switchFolder(true), /Another download/);
  assert.deepEqual(events, [["wait", id], ["check", id]]);
  assert.equal(api.botFolder(bot.id), bot.workspace);
  assert.equal(manager.get(id).agent.directory, bot.workspace);
  await switchFolder(false);
  assert.deepEqual(events.slice(2), [["reset", id]], "only an explicit stop allows the switch now");
  assert.notEqual(api.botFolder(bot.id), bot.workspace);
});

test("an unavailable computer blocks just its bot and can be repaired without losing the conversation", async t => {
  const bots = await import("../src/bots.js");
  const api = await import("../src/desktop/bots-data.js");
  const computer = { ownFolder: true, ownBrowser: true };
  const bot = bots.createBot({ name: "Local scout", mission: "Compare prices.", computer });
  let saved, available = true, requests = 0;
  const store = { load: () => structuredClone(saved), save: data => { saved = structuredClone(data); } };
  const directory = { ...api.botChatDirectory, ids: () => available ? api.botChatDirectory.ids() : null,
    find: id => available ? api.botChatDirectory.find(id) : null };
  const start = () => managerWith(async () => { requests++; return final("Checked."); }, { store, bots: directory });
  let { manager, first } = await start();
  t.after(async () => { await manager.quitAll({ timeoutMs: 2000 }); bots.deleteBot(bot.id); });
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  assert.equal(manager.get(id).agent.directory, bot.workspace);
  await manager.submit(id, "remember this work").done;
  available = false;
  assert.equal(manager.forgetMissingBots(), 0, "an incomplete list cannot detach the open bot");
  assert.equal(manager.get(id).botId, bot.id);
  removeTreeSync(bot.workspace);
  assert.throws(() => manager.submit(id, "wrong folder"), /folder is unavailable/);
  assert.equal(requests, 1);
  await manager.quitAll({ timeoutMs: 2000 });
  const restarted = await start();
  manager = restarted.manager;
  assert.equal(restarted.first, first, "Gizmo opens even if the last specialist cannot start");
  assert.equal(manager.get(id).botId, bot.id);
  available = true;
  assert.equal(manager.openBot(bot.id).id, id);
  await manager.whenStarted(id);
  assert.equal(statusOf(manager, id), "error");
  assert.equal(api.botsView().bots.find(row => row.id === bot.id).folderUnavailable, true);
  await api.botActionFromDesktop(bot.id, "computer", computer, manager.computerChange(bot.id));
  await manager.whenStarted(id);
  assert.equal(manager.get(id).agent.directory, bot.workspace);
  assert.ok(manager.get(id).agent.conversation.some(message => message.content === "remember this work"));
  await manager.submit(id, "continue").done;
  assert.equal(requests, 2);
});

test("typed /resume and History reopen work with its owner and leave the source bot intact", async t => {
  const bots = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const specialist = name => bots.createBot({ name, mission: "Organize my work.", computer: { ownFolder: true, ownBrowser: true } });
  const writer = specialist("Writer");
  const scout = specialist("Scout");
  let requests = 0;
  const { manager, first } = await managerWith(async () => { requests++; return final("Done."); }, { bots: botChatDirectory });
  t.after(async () => {
    await manager.quitAll({ timeoutMs: 2000 });
    for (const bot of [writer, scout]) bots.deleteBot(bot.id);
  });
  const talk = async (id, text) => {
    await manager.whenStarted(id);
    await manager.submit(id, text).done;
  };
  await talk(first, "Private work with Gizmo");
  const origin = manager.openBot(writer.id).id;
  await talk(origin, "A first draft");
  const other = manager.openBot(scout.id).id;
  await talk(other, "Field notes");
  const saved = (await manager.close(other)).sessionId;
  const main = (await manager.close(first)).sessionId;
  const agent = manager.get(origin).agent;
  const original = agent.conversation;
  assert.equal(agent.directory, writer.workspace);
  await assert.rejects(manager.submitDraft(origin, `/resume ${saved} --other`), /Usage: \/resume/);
  await manager.submitDraft(origin, `  /RESUME   ${saved}  `);
  const reopened = manager.activeChatId;
  await manager.whenStarted(reopened);
  assert.equal(manager.get(reopened).botId, scout.id);
  assert.equal(manager.get(reopened).agent.directory, scout.workspace);
  assert.ok(manager.get(reopened).agent.conversation.some(entry => entry.content === "Field notes"));
  manager.activate(origin);
  await manager.submitDraft(origin, `/resume ${main}`);
  const general = manager.activeChatId;
  assert.equal(manager.get(general).botId, null);
  assert.ok(manager.get(general).agent.conversation.some(entry => entry.content === "Private work with Gizmo"));
  manager.activate(origin);
  assert.deepEqual(await manager.resumeInto(origin, main), { chatId: general });
  await manager.submitDraft(general, `/resume ${agent.recoveryId}`);
  assert.equal(manager.activeChatId, origin);
  assert.equal(agent.conversation, original);
  assert.equal(agent.directory, writer.workspace);
  assert.equal(requests, 3, "changing bots never replays a request");
});

test("typed /resume uses the empty chat or specialist it was typed in, though the window still counts the command as a draft", async t => {
  const { createBot, deleteBot } = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const bot = createBot({ name: "Filer", mission: "Organize my work." });
  const { manager, first } = await managerWith(async () => final("Done."), { bots: botChatDirectory });
  t.after(async () => { await manager.quitAll({ timeoutMs: 2000 }); deleteBot(bot.id); });
  const talk = async (id, text) => { await manager.whenStarted(id); await manager.submit(id, text).done; };
  const says = (id, text) => manager.get(id).agent.conversation.some(entry => entry.content === text);
  await talk(first, "Earlier work");
  const blank = await newChat(manager);
  const saved = (await manager.close(first)).sessionId;
  const count = manager.list().chats.length;
  manager.setDraft(blank, true);
  await manager.submitDraft(blank, `/resume ${saved}`);
  assert.equal(manager.list().chats.length, count);
  assert.equal(manager.activeChatId, blank);
  assert.ok(says(blank, "Earlier work"));

  const specialist = manager.openBot(bot.id).id;
  await talk(specialist, "First report");
  const report = manager.get(specialist).agent.recoveryId;
  await manager.freshConversation(specialist);
  await talk(specialist, "Second report");
  manager.setDraft(specialist, true);
  await assert.rejects(manager.openSession(report), /staged messages/, "History still protects an unsent message");
  await manager.submitDraft(specialist, `/resume ${report}`);
  assert.equal(manager.activeChatId, specialist);
  assert.ok(says(specialist, "First report"));
});

test("clearing a specialist starts fresh in place, even when another chat occupies the last task slot", async t => {
  const { createBot, deleteBot } = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const { loadSession } = await import("../src/sessions.js");
  const bot = createBot({ name: "Trip planner", mission: "Plan trips." });
  t.after(() => deleteBot(bot.id));
  const gate = Promise.withResolvers();
  let saved;
  const store = { load: () => saved, save: data => { saved = data; } };
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "unrelated work")) await abortable(gate.promise, signal);
    return final("Ready.");
  }, { store, bots: botChatDirectory, maxWorking: 1 });
  t.after(() => manager.quitAll());
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  await manager.submit(id, "First itinerary").done;
  const { agent } = manager.get(id);
  const previous = agent.recoveryId;
  const other = manager.submit(first, "unrelated work").done;
  try {
    await assert.rejects(manager.submitDraft(first, "/new"), /Finish or stop/);
    await manager.submitDraft(id, "/new");
    await until(() => statusOf(manager, id) === "idle");
    assert.equal(statusOf(manager, first), "working");
    assert.equal(manager.activeChatId, id);
    assert.equal(manager.list().chats.length, 2);
    assert.deepEqual(agent.conversation, []);
    assert.notEqual(agent.recoveryId, previous);
    assert.equal(saved.chats.find(chat => chat.id === id).sessionId, null);
    assert.equal(loadSession(previous).botChat, bot.id);
    assert.ok(userSaid(loadSession(previous).messages, "First itinerary"));
    assert.ok(!manager.snapshot(id).events.some(event => event.type === "message"));
  } finally { gate.resolve(); await other; }
  manager.activate(first);
  assert.ok(userSaid(manager.get(first).agent.conversation, "unrelated work"));
  assert.equal(manager.openBot(bot.id).id, id);
  await manager.submit(id, "Second itinerary").done;
  assert.equal(agent.sessionSnapshot().botChat, bot.id);
  assert.deepEqual(agent.conversation.filter(message => message.role === "user").map(message => message.content), ["Second itinerary"]);
});

test("clearing Gizmo keeps the title and pin in History and protects unsaved work", async t => {
  const { loadSession } = await import("../src/sessions.js");
  const confirmClear = t.mock.fn(() => false);
  const { manager, first } = await managerWith(async () => final("Ready."), { confirmClear });
  t.after(() => manager.quitAll());
  await manager.submit(first, "Original request").done;
  manager.rename(first, "Earlier project");
  manager.keep(first, true);
  const { agent } = manager.get(first);
  const previous = agent.recoveryId;
  const save = t.mock.method(agent, "persistConversation", () => null);
  await manager.submitDraft(first, "/new");
  assert.deepEqual(confirmClear.mock.calls[0].arguments, [{ unsaved: true, queued: false }]);
  assert.ok(userSaid(agent.conversation, "Original request"));
  save.mock.restore();
  await manager.submitDraft(first, "/new");
  assert.equal(confirmClear.mock.callCount(), 1, "a saved conversation clears in one click");
  await until(() => statusOf(manager, first) === "idle");
  const [chat] = manager.list().chats;
  assert.equal(chat.title, "New task");
  assert.equal(chat.customTitle, false);
  assert.equal(chat.kept, false);
  assert.equal(chat.outcome, null);
  assert.equal(loadSession(previous).title, "Earlier project");
  assert.equal(loadSession(previous).kept, true);
});

test("clearing can discard unsaved work and browser notes only after a current confirmation", async t => {
  const pending = Promise.withResolvers();
  const confirmClear = t.mock.fn(() => pending.promise);
  const { manager, first } = await managerWith(async () => final("Ready."), { confirmClear });
  t.after(() => manager.quitAll());
  await manager.submit(first, "Original request").done;
  const { agent } = manager.get(first);
  await manager.handBackNote(first, "First note");
  const previous = agent.conversationId;
  confirmClear.mock.mockImplementationOnce(() => false);
  assert.deepEqual(await manager.submitDraft(first, "/new"), { cleared: false });
  assert.equal(agent.conversationId, previous);
  assert.deepEqual(manager.get(first).heldNotes, ["First note"]);
  assert.ok(userSaid(agent.conversation, "Original request"));
  const clearing = manager.submitDraft(first, "/new");
  await until(() => confirmClear.mock.callCount() === 2);
  assert.deepEqual(confirmClear.mock.calls[0].arguments, [{ unsaved: false, queued: true }]);
  await manager.handBackNote(first, "Later note");
  pending.resolve(true);
  await assert.rejects(clearing, /chat changed/);
  assert.ok(userSaid(agent.conversation, "Original request"));
  assert.equal(manager.get(first).heldNotes.length, 2);
  t.mock.method(agent, "persistConversation", () => null);
  assert.deepEqual(await manager.submitDraft(first, "/new"), { cleared: true });
  assert.deepEqual(confirmClear.mock.calls[2].arguments, [{ unsaved: true, queued: true }]);
  assert.notEqual(agent.conversationId, previous);
  await until(() => statusOf(manager, first) === "idle");
  assert.deepEqual(agent.conversation, []);
  assert.deepEqual(manager.get(first).heldNotes, []);
});

test("End session keeps the specialist selected through a failed save and retries before closing", async t => {
  const { createBot, deleteBot } = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const { loadSession } = await import("../src/sessions.js");
  const bot = createBot({ name: "Packing", mission: "Check the packing list." });
  const ended = t.mock.fn();
  const { manager, events, first } = await managerWith(async () => final("Packed."), { bots: botChatDirectory, onChatEnd: ended });
  t.after(async () => { await manager.quitAll(); deleteBot(bot.id); });
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  await manager.submit(id, "Remember the blue bag").done;
  const chat = manager.get(id);
  const before = events.findLastIndex(event => event.type === "chats:status");
  const save = t.mock.method(chat.agent, "persistConversation", () => null);
  await assert.rejects(async () => manager.close(id), /save.*try again/i);
  assert.equal(save.mock.callCount(), 1);
  save.mock.mockImplementation(() => { throw new Error("disk full"); });
  await assert.rejects(async () => manager.close(id), /save.*try again/i);
  assert.equal(manager.get(id), chat);
  assert.equal(chat.ui.closed, false);
  assert.equal(ended.mock.callCount(), 0);
  assert.equal(manager.activeChatId, id);
  // Even one transient omission makes the window drop the chat and its draft.
  const views = events.slice(before).filter(event => event.type === "chats:status");
  assert.ok(views.length);
  for (const view of views) {
    assert.equal(view.activeChatId, id);
    assert.ok(view.chats.some(item => item.id === id && item.active));
  }
  save.mock.restore();
  const closed = await manager.close(id);
  assert.equal(closed.closed, true);
  assert.equal(closed.activeChatId, first);
  assert.equal(ended.mock.callCount(), 1);
  assert.throws(() => manager.get(id), /closed/);
  assert.ok(!manager.list().chats.some(item => item.id === id));
  const session = loadSession(closed.sessionId);
  assert.equal(session.botChat, bot.id);
  assert.ok(userSaid(session.messages, "Remember the blue bag"));
  assert.equal(session.messages.at(-1).content, "Packed.");
});

test("End session retries a specialist report that has no run record before letting it go", async t => {
  const { createBot, deleteBot } = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const { loadSession } = await import("../src/sessions.js");
  const bot = createBot({ name: "Bookings", mission: "Review bookings." });
  const { manager } = await managerWith(async () => final("Ready."), { bots: botChatDirectory });
  t.after(async () => { await manager.quitAll(); deleteBot(bot.id); });
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  const chat = manager.get(id);
  const post = t.mock.method(chat.agent, "postMessage", () => false);
  manager.botRunFinished(bot.id, { outcome: "Crashed", recorded: false });
  await assert.rejects(async () => manager.close(id), /save.*try again/i);
  assert.equal(chat.unrecordedRuns.length, 1);
  assert.equal(manager.activeChatId, id);
  post.mock.restore();
  const saved = loadSession((await manager.close(id)).sessionId);
  assert.equal(saved.messages.filter(item => item.content?.includes("Unattended run: Crashed")).length, 1);
});

test("End session leaves a specialist's staged file, browser notes and live task intact", async t => {
  const { createBot, deleteBot } = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const { stageAttachmentFromBytes, unstageAttachment } = await import("../src/attachments.js");
  const bot = createBot({ name: "Tickets", mission: "Read tickets." });
  const gate = Promise.withResolvers();
  const { manager } = await managerWith(async (_, signal) => {
    await abortable(gate.promise, signal);
    return final("Checked.");
  }, { bots: botChatDirectory });
  t.after(async () => { gate.resolve(); await manager.quitAll(); deleteBot(bot.id); });
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  const chat = manager.get(id);
  const file = stageAttachmentFromBytes(chat.staged, "ticket.txt", Buffer.from("Seat 4"));
  await assert.rejects(async () => manager.close(id), /attach|file/i);
  assert.equal(chat.staged.has(file.id), true);
  assert.equal(readFileSync(file.path, "utf8"), "Seat 4");
  unstageAttachment(chat.staged, file.id);
  await manager.handBackNote(id, "The concert moved");
  await assert.rejects(async () => manager.close(id), /note/i);
  assert.deepEqual(chat.heldNotes, ["The concert moved"]);
  const task = manager.submit(id, "Check again").done;
  await until(() => chat.agent.busy && !chat.heldNotes.length, "note sent");
  await assert.rejects(async () => manager.close(id), /finish or stop/i);
  assert.equal(manager.activeChatId, id);
  assert.equal(chat.agent.busy, true);
  gate.resolve();
  await task;
  assert.ok(userSaid(chat.agent.conversation, "The concert moved"));
  assert.ok((await manager.close(id)).sessionId);
});

for (const pending of ["task", "attachment", "note"]) {
  test(`deleting a bot closes its chat even with a pending ${pending}`, async t => {
    const { createBot, deleteBot } = await import("../src/bots.js");
    const { botChatDirectory } = await import("../src/desktop/bots-data.js");
    const { stageAttachmentFromBytes } = await import("../src/attachments.js");
    const bot = createBot({ name: "Travel", mission: "Plan trips." });
    const gate = Promise.withResolvers();
    const { manager } = await managerWith(async (_, signal) => {
      await abortable(gate.promise, signal);
      return final("Booked.");
    }, { bots: botChatDirectory });
    t.after(async () => { gate.resolve(); await manager.quitAll(); deleteBot(bot.id); });
    const { id } = manager.openBot(bot.id);
    await manager.whenStarted(id);
    const chat = manager.get(id);
    let task;
    if (pending === "task") {
      task = manager.submit(id, "Check the dates").done;
      await until(() => chat.agent.busy, "task started");
    } else if (pending === "attachment") {
      stageAttachmentFromBytes(chat.staged, "plan.txt", Buffer.from("Travel"));
    } else {
      await manager.handBackNote(id, "Flight delayed");
    }
    assert.equal((await manager.closeBot(bot.id)).closed, true);
    await task;
    assert.equal(chat.agent.busy, false);
    assert.throws(() => manager.get(id), /closed/);
  });
}

test("ending an empty specialist session after clearing it cannot bring back the old task", async t => {
  const { createBot, deleteBot } = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const { createChatListStore } = await import("../src/desktop/chats.js");
  const bot = createBot({ name: "Orders", mission: "Check orders." });
  t.after(() => deleteBot(bot.id));
  const store = createChatListStore(join(fixture, "cleared-chats.json"));
  const start = async () => (await managerWith(async () => final("Checked."), { store, bots: botChatDirectory })).manager;
  const first = await start();
  const { id } = first.openBot(bot.id);
  await first.whenStarted(id);
  await first.submit(id, "Earlier order").done;
  await first.submitDraft(id, "/new");
  await until(() => statusOf(first, id) === "idle");
  await first.close(id);
  await first.quitAll();
  const next = await start();
  t.after(() => next.quitAll());
  const fresh = next.openBot(bot.id);
  await next.whenStarted(fresh.id);
  assert.deepEqual(next.get(fresh.id).agent.conversation, []);
  await next.submit(fresh.id, "Latest order").done;
  await next.close(fresh.id);
  const reopened = next.openBot(bot.id);
  await next.whenStarted(reopened.id);
  const messages = next.get(reopened.id).agent.conversation;
  assert.ok(userSaid(messages, "Latest order"));
  assert.ok(!userSaid(messages, "Earlier order"));
  await next.submitDraft(reopened.id, "/new");
  await until(() => statusOf(next, reopened.id) === "idle");
  await next.close(reopened.id);
  // Removing the last saved task must not bring back a still older one.
  const { deleteSession, saveSession } = await import("../src/sessions.js");
  deleteSession(botChatDirectory.session(bot.id));
  const empty = next.openBot(bot.id);
  await next.whenStarted(empty.id);
  assert.deepEqual(next.get(empty.id).agent.conversation, []);
  await next.close(empty.id);
  // Another version can write a newer session without knowing about the clear.
  saveSession({ botChat: bot.id, toolMode: "native", messages: [{ role: "user", content: "Newer order" }] });
  const newer = next.openBot(bot.id);
  await next.whenStarted(newer.id);
  assert.ok(userSaid(next.get(newer.id).agent.conversation, "Newer order"));
});

test("each bot has one chat: bound to the bot, reported to by its runs, and reopened with its conversation", async () => {
  const botStore = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const bot = botStore.createBot({ name: "Inbox triage", mission: "Sort my inbox." });
  let saved = null;
  const store = { load: () => saved && structuredClone(saved), save: (data) => { saved = structuredClone(data); } };
  const requests = [];
  const reply = async (messages) => { requests.push(JSON.stringify(messages)); return final("Three need a reply."); };
  const { manager, events, first } = await managerWith(reply, { store, bots: botChatDirectory });
  assert.throws(() => manager.openBot("../x"), /Invalid bot/);
  assert.throws(() => manager.openBot("ffffffff"), /no longer exists/);

  const opened = manager.openBot(bot.id);
  assert.equal(opened.botId, bot.id);
  assert.equal(opened.title, "Inbox triage");
  assert.equal(manager.activeChatId, opened.id);
  assert.equal(manager.openBot(bot.id).id, opened.id, "a bot has one chat");
  assert.equal(manager.list().chats.find((chat) => chat.id === first).botId, null);
  await manager.whenStarted(opened.id);
  await manager.submit(opened.id, "what did you find?").done;
  assert.match(requests.at(-1), /BOT CHAT\\nThis conversation is the user's chat with their bot \\"Inbox triage\\"/);
  assert.throws(() => manager.settle(opened.id), /stays with its bot/);
  await assert.rejects(manager.deleteChat(opened.id), /Open the bot settings to remove it/);
  assert.equal(saved.chats.find((chat) => chat.id === opened.id).botId, bot.id, "the open-chat list remembers the bot");

  // An unattended run reports into the bot's chat, which then shows as unread.
  // The report is part of the conversation, so it is still there later.
  const reports = () => chatEvents(events, opened.id).filter((event) => event.type === "message" && event.entry.role === "RUN REPORT").map((event) => event.entry.text);
  manager.activate(first);
  writeBotRun(bot.id, "2026-03-02T08:00:00.000Z", "Finished", "Two new orders.");
  assert.equal(manager.botRunFinished(bot.id, { outcome: "Finished", report: "Two new orders." }), true);
  assert.equal(reports().length, 1);
  assert.match(reports()[0], /^\*\*Unattended run: Finished\*\* · .*\n\nTwo new orders\.$/);
  assert.equal(statusOf(manager, opened.id), "done");
  assert.equal(manager.get(opened.id).agent.conversation.at(-1).content, reports()[0]);
  // The marker is saved without holding up the window; the chat itself
  // remembers the report at once (a placed report is never repeated).
  await until(() => botStore.unreportedRunCount(bot.id) === 0, "the chat has been given the report");
  assert.equal(manager.deliverBotReports(), 0, "a report is placed once");
  // A run that crashed left no record: the open chat still says so.
  manager.botRunFinished(bot.id, { outcome: "Crashed", report: "", recorded: false });
  assert.equal(reports().at(-1), "**Unattended run: Crashed**\n\nThe run left no report.");
  assert.equal(statusOf(manager, opened.id), "error");
  assert.equal(manager.botRunFinished("ffffffff", { outcome: "Finished" }), false, "no chat is opened for a report");
  // The user asks about a report: the model has it as its own earlier message.
  manager.activate(opened.id);
  await manager.submit(opened.id, "which orders?").done;
  assert.match(requests.at(-1), /Unattended run: Finished[^"]*Two new orders\./);

  // An ordinary chat is not the bot.
  await manager.submit(first, "hello").done;
  assert.ok(!requests.at(-1).includes("BOT CHAT"));

  // Closing keeps the conversation; History and the bot's row both reopen it in the bot's chat.
  manager.activate(opened.id);
  const closed = await manager.closeBot(bot.id);
  assert.equal(closed.closed, true);
  assert.equal(closed.activeChatId, first);
  assert.equal(await manager.closeBot(bot.id), null);
  // A run that ends while the chat is closed waits for it: the report is there when the chat opens.
  writeBotRun(bot.id, "2026-03-03T08:00:00.000Z", "Finished", "One more order.");
  assert.equal(manager.botRunFinished(bot.id, { outcome: "Finished", report: "One more order." }), false);
  assert.equal(botStore.unreportedRunCount(bot.id), 1);
  const reopened = await manager.openSession(closed.sessionId);
  assert.equal(reopened.botId, bot.id);
  assert.notEqual(reopened.id, opened.id);
  assert.equal(manager.openBot(bot.id).id, reopened.id);
  const restoredIn = (chats, id) => until(() => chats.get(id).agent.conversation.length > 0 && statusOf(chats, id) !== "working", "bot conversation restored");
  await restoredIn(manager, reopened.id);
  await until(() => botStore.unreportedRunCount(bot.id) === 0, "the waiting report placed in the reopened chat");
  const restored = manager.get(reopened.id).agent.conversation;
  assert.ok(restored.some((message) => message.content === "what did you find?"));
  assert.ok(restored.some((message) => /Two new orders\./.test(message.content)), "earlier reports stay in the conversation");
  assert.match(restored.at(-1).content, /^\*\*Unattended run: Finished\*\* · .*\n\nOne more order\.$/);
  // The restored view shows the earlier report as a run report, not as a note and a reply.
  const shown = chatEvents(events, reopened.id).flatMap((event) =>
    event.type === "history" ? event.entries : event.type === "message" ? [event.entry] : []);
  assert.equal(shown.filter((entry) => entry.role === "RUN REPORT").length, 3);
  assert.ok(!shown.some((entry) => /MESSAGE PLACED BY (EDITH|ORION)/.test(entry.text)));
  await manager.quitAll({ timeoutMs: 2000 });

  // After a restart the chat is still the bot's; once the bot is deleted it is an ordinary chat.
  const restarted = await managerWith(reply, { store, bots: botChatDirectory });
  assert.equal(restarted.manager.list().chats.find((chat) => chat.id === reopened.id).botId, bot.id);
  await restoredIn(restarted.manager, reopened.id);
  await restarted.manager.submit(reopened.id, "and today?").done;
  assert.match(requests.at(-1), /BOT CHAT/);
  botStore.deleteBot(bot.id);
  assert.equal(restarted.manager.forgetMissingBots(), 1);
  assert.equal(restarted.manager.list().chats.find((chat) => chat.id === reopened.id).botId, null);
  assert.equal(saved.chats.find((chat) => chat.id === reopened.id).botId, undefined);
  assert.equal(restarted.manager.forgetMissingBots(), 0);
  await restarted.manager.submit(reopened.id, "still there?").done;
  assert.ok(!requests.at(-1).includes("BOT CHAT"));
  await restarted.manager.quitAll({ timeoutMs: 2000 });
});

test("a bot deleted during a run in its own chat leaves that chat an ordinary one at once (#920)", async () => {
  const botStore = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const bot = botStore.createBot({ name: "Short lived", mission: "Be deleted." });
  const deleteDuringRun = custom("fixture_delete_bot", () => { botStore.deleteBot(bot.id); return { ok: true }; });
  const { manager } = await managerWith(async (messages) => (messages.some((message) => message.role === "tool") ? final("deleted") : call("fixture_delete_bot")),
    { tools: [deleteDuringRun], bots: botChatDirectory });
  const opened = manager.openBot(bot.id);
  await manager.whenStarted(opened.id);
  await manager.submit(opened.id, "delete yourself").done;
  assert.equal(manager.list().chats.find((chat) => chat.id === opened.id).botId, null, "no visit to the Bots page needed");
  assert.equal((await manager.deleteChat(opened.id)).deleted, true, "Delete is no longer refused as a bot's chat");
  await manager.quitAll({ timeoutMs: 2000 });
});

test("a run report that arrives while the bot's chat works is placed after the reply", async () => {
  const botStore = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const bot = botStore.createBot({ name: "Price watch", mission: "Watch the price." });
  const gate = Promise.withResolvers();
  const reply = async (messages, signal) => {
    if (userSaid(messages, "do the task")) { await abortable(gate.promise, signal); return final("Done: it is $4."); }
    return final("ok");
  };
  const { manager, events } = await managerWith(reply, { bots: botChatDirectory });
  const opened = manager.openBot(bot.id);
  await manager.whenStarted(opened.id);
  const messages = () => chatEvents(events, opened.id).filter((event) => event.type === "message").map((event) => event.entry);
  const turn = manager.submit(opened.id, "do the task").done;
  await until(() => statusOf(manager, opened.id) === "working", "the bot's chat working");
  writeBotRun(bot.id, "2026-03-05T08:00:00.000Z", "Partial", "The site was slow.");
  assert.equal(manager.botRunFinished(bot.id, { outcome: "Partial", report: "The site was slow." }), true);
  assert.ok(!messages().some((entry) => entry.role === "RUN REPORT"), "nothing is placed in a conversation that is mid-turn");
  assert.equal(botStore.unreportedRunCount(bot.id), 1);
  gate.resolve();
  await turn;
  assert.equal(messages().at(-1).role, "RUN REPORT");
  assert.deepEqual(manager.get(opened.id).agent.conversation.slice(-3).map((message) => message.role), ["assistant", "user", "assistant"]);
  assert.match(manager.get(opened.id).agent.conversation.at(-1).content, /Unattended run: Partial.*\n\nThe site was slow\./);
  await until(() => botStore.unreportedRunCount(bot.id) === 0, "the report is marked as given");
  await manager.quitAll({ timeoutMs: 2000 });
});

// The report's conversation can be saved even while the independent file
// listing the open chats cannot. Use a synchronous marker to control exactly
// which saves took effect before the simulated restart.
async function botWithBlockedList(t, { blockOpen = false, reply = async () => final("ok"), background } = {}) {
  const botStore = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const bot = botStore.createBot({ name: "Order check", mission: "Count orders." });
  let saved, blocked = false;
  const store = { load: () => saved && structuredClone(saved), save: data => {
    if (blocked) throw new Error("list temporarily locked");
    saved = structuredClone(data);
  } };
  const received = [];
  const bots = { ...botChatDirectory, reported: (id, started) => {
    received.push(started);
    botStore.markRunsReported(id, started);
  } };
  const start = () => managerWith(reply, { store, bots, background });
  const { manager, first } = await start();
  let current = manager;
  t.after(async () => { await current.quitAll({ timeoutMs: 2000 }); botStore.deleteBot(bot.id); });
  blocked = blockOpen;
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  const listed = () => saved?.chats.find(entry => entry.id === id)?.sessionId;
  assert.equal(listed(), blockOpen ? undefined : null);
  blocked = true;
  const one = "2026-04-05T08:00:00.000Z", two = "2026-04-06T08:00:00.000Z";
  writeBotRun(bot.id, one, "Finished", "Seven orders today.");
  assert.equal(manager.deliverBotReports(), 1);
  assert.equal(manager.deliverBotReports(), 0);
  assert.deepEqual(received, []);
  assert.ok(bots.session(bot.id));
  assert.equal(listed(), blockOpen ? undefined : null);
  return { manager, first, id, bot, received, one, two,
    block(value) { blocked = value; },
    async restart() {
      await manager.quitAll({ timeoutMs: 2000 });
      assert.ok(!listed());
      blocked = false;
      current = (await start()).manager;
      return current;
    } };
}

for (const retry of ["restart", "poll", "close"]) {
  test(`a first bot report survives a blocked chat list and a later ${retry} without appearing twice`, async (t) => {
    const fixture = await botWithBlockedList(t);
    let { manager } = fixture;
    if (retry === "restart") manager = await fixture.restart();
    else {
      fixture.block(false);
      if (retry === "close") await manager.closeBot(fixture.bot.id);
      else assert.equal(manager.deliverBotReports(), 0);
      assert.deepEqual(fixture.received, [fixture.one]);
    }
    const reopened = manager.openBot(fixture.bot.id);
    await manager.whenStarted(reopened.id);
    const messages = manager.get(reopened.id).agent.conversation;
    assert.equal(messages.filter(item => item.content?.includes("Seven orders today.")).length, 1);
    assert.deepEqual(fixture.received, [fixture.one]);
  });
}

for (const path of ["reopen", "save after close", "unlisted at restart", "background handoff"]) {
  test(`restoring a bot's saved report avoids a duplicate after a blocked list and ${path}`, async (t) => {
    const gate = Promise.withResolvers();
    let records = [];
    const background = {
      publish(chats) { records = [{ pid: 1001, alive: false, chats }]; },
      others: () => records, stopRequests: () => [], remove() { records = []; },
    };
    const fixture = await botWithBlockedList(t, {
      blockOpen: path === "unlisted at restart", background,
      reply: async (_, signal) => { await abortable(gate.promise, signal); return final("Checked."); },
    });
    let { manager } = fixture;
    if (path === "background handoff") {
      const task = manager.submit(fixture.id, "Check those orders.").done;
      await until(() => statusOf(manager, fixture.id) === "working");
      const done = Promise.withResolvers();
      assert.equal(manager.drain({ onDone: done.resolve, pollMs: 5 }), 1);
      gate.resolve();
      await task;
      await done.promise;
      assert.equal(records[0].chats[0].done, true);
    } else if (path !== "unlisted at restart") {
      await manager.closeBot(fixture.bot.id);
      if (path === "save after close") {
        fixture.block(false);
        manager.activate(fixture.first);
      }
    }
    if (path !== "reopen") manager = await fixture.restart();
    const reopened = manager.openBot(fixture.bot.id);
    await manager.whenStarted(reopened.id);
    const messages = manager.get(reopened.id).agent.conversation;
    assert.equal(messages.filter(item => item.content?.includes("Seven orders today.")).length, 1);
    if (path === "background handoff") assert.equal(messages.at(-1).content, "Checked.");
    if (path === "reopen") {
      assert.deepEqual(fixture.received, [], "the old list still points to an empty conversation");
      fixture.block(false);
      assert.equal(manager.deliverBotReports(), 0);
    }
    assert.deepEqual(fixture.received, [fixture.one]);
  });
}

test("a later list save confirms a pending report once and a listed session needs no new pointer", async (t) => {
  const { manager, first, id, bot, received, one, two, block } = await botWithBlockedList(t);
  block(false);
  manager.activate(first);
  assert.deepEqual(received, [one]);
  block(true);
  writeBotRun(bot.id, two, "Finished", "Second report.");
  assert.equal(manager.deliverBotReports(), 1);
  assert.deepEqual(received, [one, two]);
  assert.equal(manager.get(id).agent.conversation.filter(message => message.role === "assistant").length, 2);
});

test("a restarted chat list restores settled chats", async () => {
  const { createChatListStore } = await import("../src/desktop/chats.js");
  const path = join(fixture, "open-chats-settled.json");
  const store = createChatListStore(path);
  store.save({ activeChatId: "chat-aaaaaaaaaaaa", chats: [
    { id: "chat-aaaaaaaaaaaa", title: "Open", customTitle: false, sessionId: null },
    { id: "chat-bbbbbbbbbbbb", title: "Done", customTitle: true, sessionId: null, settled: true, settledAt: 1234 },
  ] });
  const loaded = store.load();
  assert.deepEqual(loaded.chats.map((chat) => [chat.id, chat.settled, chat.settledAt]),
    [["chat-aaaaaaaaaaaa", false, null], ["chat-bbbbbbbbbbbb", true, 1234]]);
});

test("a restart keeps each chat's creation and last-activity times, and lists saved without them still load (#666)", async () => {
  const { createChatListStore } = await import("../src/desktop/chats.js");
  const path = join(fixture, "open-chats-times.json");
  const store = createChatListStore(path);
  const minute = 60_000;
  let clock = Date.UTC(2026, 10, 1);
  const now = () => clock;
  const times = (manager) => manager.list().chats.map((chat) => [chat.id, chat.createdAt, chat.lastActivity]);
  const { manager, first } = await managerWith(async () => final("ok"), { store, now });
  clock += minute; const second = await newChat(manager);
  clock += minute; const third = await newChat(manager);
  clock += minute; await manager.submit(second, "the chat used last").done;
  manager.activate(third);
  const before = times(manager);
  assert.equal(new Set(before.map(([, createdAt]) => createdAt)).size, 3, "the chats were created minutes apart");
  await manager.quitAll({ timeoutMs: 2000 });

  // Three days later, in a new process.
  clock += 3 * 24 * 60 * minute;
  const restarted = await managerWith(async () => final("ok"), { store, now });
  assert.equal(restarted.manager.activeChatId, third);
  assert.deepEqual(times(restarted.manager), before, "the sidebar's order and each row's age survive the restart");
  const closed = await restarted.manager.close(third);
  assert.equal(closed.activeChatId, second, "the most recently used chat is shown, as before the restart");
  await restarted.manager.quitAll({ timeoutMs: 2000 });

  // A list saved before the times were kept, or with times that are not numbers.
  const raw = JSON.parse(readFileSync(path, "utf8"));
  delete raw.chats[0].createdAt; delete raw.chats[0].lastActivity;
  Object.assign(raw.chats[1], { createdAt: "yesterday", lastActivity: null });
  writeFileSync(path, JSON.stringify(raw));
  assert.deepEqual(store.load().chats.map((chat) => [chat.createdAt, chat.lastActivity]), [[null, null], [null, null]]);
  clock += minute;
  const older = await managerWith(async () => final("ok"), { store, now });
  assert.deepEqual(times(older.manager), [[first, clock, clock], [second, clock, clock]], "a chat without saved times counts from this start");
  await older.manager.quitAll({ timeoutMs: 2000 });
});

test("the chat shown after the shown one is made Done or closed is no longer unseen (#667)", async t => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const { manager, first } = await managerWith(async (messages) => {
    // A request that does not stop when asked: closing its chat takes a while.
    if (userSaid(messages, "stubborn task")) {
      started.resolve();
      await gate.promise;
    }
    return final("done");
  });
  t.after(async () => {
    gate.resolve();
    await manager.quitAll({ timeoutMs: 2000 });
  });
  const view = (id) => { const { status, unseen, active } = manager.list().chats.find((chat) => chat.id === id); return { status, unseen, active }; };
  await manager.submit(first, "something to settle").done;
  const second = manager.create({ activate: false }).id;
  await manager.whenStarted(second);
  await manager.submit(second, "finishes while not shown").done;
  assert.deepEqual(view(second), { status: "done", unseen: true, active: false });
  manager.settle(first);
  const fresh = manager.activeChatId;
  assert.notEqual(fresh, second, "Done shows a new chat");
  assert.deepEqual(view(second), { status: "done", unseen: true, active: false }, "a chat not shown stays unread");
  // Closing the shown chat shows the next one in Chats, which is then seen.
  await manager.close(fresh);
  assert.deepEqual(view(second), { status: "idle", unseen: false, active: true });

  // Closing the only chat finds no successor at first. One that finishes
  // unseen while the close is still under way is shown when it ends.
  await manager.close(first);
  const stubborn = manager.submit(second, "stubborn task").done;
  // Busy can precede the model call. Close only once the request is held,
  // and release it when the other chat has actually finished.
  await started.promise;
  const closing = manager.close(second);
  assert.equal(manager.activeChatId, second, "no other chat to show yet");
  const third = manager.create({ activate: false }).id;
  await manager.whenStarted(third);
  await manager.submit(third, "finishes while the close waits").done;
  assert.equal(view(third).unseen, true);
  gate.resolve();
  await stubborn;
  assert.equal((await closing).activeChatId, third);
  assert.deepEqual(view(third), { status: "idle", unseen: false, active: true });
});

test("/exit asks the app to close and leaves the chat working when the close is cancelled (#668)", async () => {
  const gate = Promise.withResolvers();
  let exitRequests = 0;
  // The app's answer here is the close question's Cancel: nothing happens.
  const { manager, events, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "long task")) { await abortable(gate.promise, signal); return final("long done"); }
    return final("still here");
  }, { onExitRequest: () => { exitRequests++; } });
  const second = await newChat(manager);
  const long = manager.submit(second, "long task").done;
  await until(() => statusOf(manager, second) === "working", "second chat working");
  await manager.submit(first, "/exit").done;
  assert.equal(exitRequests, 1, "the app is asked to close");
  assert.equal(manager.get(first).ui.closed, false, "the chat is not ended before the close is decided");
  const before = chatEvents(events, first).length;
  await manager.submit(first, "are you there").done;
  assert.ok(manager.get(first).agent.conversation.some((m) => m.content === "still here"), "the next message is answered");
  assert.ok(chatEvents(events, first).length > before, "and its events reach the window");
  assert.equal(statusOf(manager, second), "working", "the other chat's task is untouched");
  gate.resolve(); await long;
  // The close going ahead ends every chat, as before.
  await manager.quitAll({ timeoutMs: 2000 });
  assert.equal(manager.get(first).ui.closed, true);

  // An agent by itself (the terminal) still ends on /exit.
  const { createDesktopUI } = await import("../src/desktop/ui.js");
  let closes = 0;
  const ui = createDesktopUI(() => {}, () => { closes++; });
  const agent = createAgent(ui, { processHooks: false });
  await agent.submit("/exit");
  assert.deepEqual([ui.closed, closes], [true, 1]);
});

test("thirty New conversations reuse one untouched blank in the same working folder", async t => {
  const { manager, first } = await managerWith(async () => final("done"));
  t.after(() => manager.quitAll());
  const folder = join(fixture, "first folder");
  const other = join(fixture, "second folder");
  for (const path of [folder, other]) mkdirSync(path);
  for (let i = 0; i < 30; i++) assert.equal((await manager.freshConversation(first)).id, first);
  assert.equal(manager.list().chats.length, 1);
  manager.setDirectory(first, folder);
  const second = await newChat(manager);
  manager.setDirectory(second, other);
  manager.rename(second, "A named workspace");
  const third = (await manager.freshConversation(second)).id;
  assert.ok(![first, second].includes(third));
  assert.equal((await manager.freshConversation(third)).id, third, "a fresh chat can still be starting");
  await manager.whenStarted(third);
  assert.equal(manager.get(third).agent.directory, other);
  manager.setDirectory(third, folder);
  manager.setDraft(third, true);
  assert.equal((await manager.freshConversation(third)).id, first, "the matching earlier blank comes back");
  assert.equal(manager.get(third).composerDraft, true);
  assert.equal(manager.get(second).title, "A named workspace");
  assert.equal(manager.list().chats.length, 3);
});

test("a matching blank wins at capacity before eviction. Text-only drafts and ordinary tabs rule it out", async t => {
  const { MAX_OPEN_CHATS } = await import("../src/desktop/chats/chat-list-store.js");
  const tabs = new Set(), ended = [];
  const { manager, first } = await managerWith(async () => final("done"), {
    browserHasTabs: id => tabs.has(id), onChatEnd: id => ended.push(id),
  });
  t.after(() => manager.quitAll());
  await manager.submit(first, "work to finish").done;
  manager.settle(first);
  ended.length = 0;
  const blank = manager.activeChatId;
  await manager.whenStarted(blank);
  const source = manager.create({ title: "Keep me" }).id;
  await manager.whenStarted(source);
  while (manager.list().chats.length < MAX_OPEN_CHATS) manager.create({ title: "Named", activate: false });
  const ids = () => manager.list().chats.map(chat => chat.id);
  const before = ids();
  assert.equal((await manager.freshConversation(source)).id, blank);
  assert.deepEqual(ids(), before, "even Done stays open");
  manager.activate(source);
  tabs.add(first); // A closed-out conversation can have a new tab.
  manager.setDraft(blank, true);
  await assert.rejects(manager.freshConversation(source), /History/);
  assert.equal(manager.get(blank).composerDraft, true);
  manager.setDraft(blank, false);
  tabs.add(blank);
  await assert.rejects(manager.freshConversation(source), /History/);
  assert.equal(manager.activeChatId, source);
  assert.deepEqual(ids(), before);
  assert.deepEqual(ended, []);
  tabs.delete(first);
  const opened = await manager.freshConversation(source);
  assert.notEqual(opened.id, blank);
  assert.ok(ids().includes(blank) && !ids().includes(first), "only an eligible Done makes room");
  assert.equal(ids().length, MAX_OPEN_CHATS);
});

test("New and Close protect empty chats with pending work, files, questions and browser decisions", async t => {
  const waits = new Set();
  const { manager, first } = await managerWith(async () => final("done"), { browserWaiting: () => [...waits] });
  t.after(() => manager.quitAll());
  const { ui, staged } = manager.get(first);
  const protectedChat = async label => {
    manager.activate(first);
    const next = await manager.freshConversation(first);
    assert.notEqual(next.id, first, label);
    assert.throws(() => manager.closeIdle(first, ""), /open|send|finish|review|wait/i, label);
    assert.ok(manager.get(first), label);
  };
  waits.add(first);
  await protectedChat("browser decision without a tab visible to this window");
  waits.clear();
  const question = ui.askUser({ question: "Which?" });
  await protectedChat("a question");
  assert.ok(ui.prompting);
  ui.cancelModal();
  await question;
  ui.sideAnswer({ id: 5, type: "start", question: "More?" });
  await protectedChat("a side answer");
  ui.sideAnswer({ id: 5, type: "done" });
  const gate = Promise.withResolvers();
  const picking = manager.pickAttachments(first, () => gate.promise);
  await protectedChat("a native file picker");
  gate.resolve({ canceled: true });
  await picking;
  const { stageAttachmentFromBytes, unstageAttachment } = await import("../src/attachments.js");
  const file = stageAttachmentFromBytes(staged, "review.txt", Buffer.from("Check this"));
  await protectedChat("a staged file without text");
  assert.ok(staged.has(file.id));
  unstageAttachment(staged, file.id);
  await manager.handBackNote(first, "Please wait");
  await protectedChat("a browser note");
  assert.deepEqual(manager.get(first).heldNotes, ["Please wait"]);
});

test("History closes a named blank or saves an idle conversation, with a final check before releasing it", async t => {
  const ended = [];
  const { manager, first } = await managerWith(async () => final("done"), { onChatEnd: id => ended.push(id) });
  t.after(() => manager.quitAll());
  manager.rename(first, "Reports");
  const second = await newChat(manager);
  manager.setDraft(first, true);
  assert.throws(() => manager.closeIdle(first, ""), /send|draft/i);
  manager.setDraft(first, false);
  assert.ok((await manager.closeIdle(first, "")).closed);
  assert.deepEqual(ended, [first]);
  const agent = manager.get(second).agent;
  await manager.submit(second, "Keep this").done;
  assert.throws(() => manager.closeIdle(second, ""), /changed/i);
  const session = agent.recoveryId;
  const save = t.mock.method(agent, "persistConversation", () => null);
  assert.throws(() => manager.closeIdle(second, session), /save/i);
  assert.equal(manager.activeChatId, second);
  assert.deepEqual(ended, [first]);
  save.mock.restore();
  const closed = await manager.closeIdle(second, session);
  assert.ok(closed.sessionId);
  assert.notEqual(closed.activeChatId, second);
  assert.deepEqual(ended, [first, second]);
  const { loadSession } = await import("../src/sessions.js");
  assert.equal(loadSession(closed.sessionId).messages[0].content, "Keep this");
});

test("there is no Clear: at the limit the chat made Done longest ago closes to make room (#748)", async () => {
  const { MAX_OPEN_CHATS } = await import("../src/desktop/chats/chat-list-store.js");
  const { manager, first } = await managerWith(async () => final("done"));
  await manager.submit(first, "work to finish").done;
  const done = [first];
  manager.settle(first);
  const second = manager.activeChatId;
  await manager.whenStarted(second);
  await manager.submit(second, "more work").done;
  manager.settle(second);
  done.push(second);
  while (manager.list().chats.length < MAX_OPEN_CHATS) manager.create({ activate: false });
  const before = manager.list().chats.map((chat) => chat.id);
  const extra = manager.create({ activate: false }).id;
  const after = manager.list().chats.map((chat) => chat.id);
  assert.equal(after.length, MAX_OPEN_CHATS, "the list stays within the limit");
  assert.ok(!after.includes(first) && after.includes(second), "the chat made Done first made room");
  assert.deepEqual(after.filter((id) => !before.includes(id)), [extra]);
  await until(() => { try { manager.get(first); return false; } catch { return true; } }, "the Done chat closed");
  // With every chat in Chats and none Done, a new chat is refused.
  manager.settle(second, false);
  assert.throws(() => manager.create({ activate: false }), /History.*close/i);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("chats idle long enough become Done by themselves, never while working, waiting (in the chat or its browser), unread, pinned or shown (#748, #809)", async () => {
  await askBefore("fixture_write");
  let clock = Date.parse("2026-12-01T09:00:00.000Z");
  let saved = null;
  const store = { load: () => null, save: (data) => { saved = data; } };
  const gate = Promise.withResolvers();
  const tool = custom("fixture_write", () => ({ ok: true }));
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (messages.some((message) => message.role === "tool")) return final("written");
    if (userSaid(messages, "slow task")) { await abortable(gate.promise, signal); return final("slow done"); }
    if (userSaid(messages, "needs approval")) return call("fixture_write");
    return final("done");
  }, { store, tools: [tool], now: () => clock });
  const chat = async (text) => { const id = await newChat(manager); manager.activate(id); await manager.submit(id, text).done; return id; };
  const idle = await chat("plain work");
  const pinned = await chat("pinned work");
  manager.keep(pinned, true);
  // Idle, but its browser waits on the user (a hand-off, a page dialog or a certificate).
  const inBrowser = await chat("browser work");
  const unread = await chat("unread work");
  const empty = await newChat(manager);
  const working = await newChat(manager);
  manager.activate(working);
  const slow = manager.submit(working, "slow task").done;
  await until(() => statusOf(manager, working) === "working", "a chat at work");
  const waiting = await newChat(manager);
  manager.activate(waiting);
  const approval = manager.submit(waiting, "needs approval").done;
  await until(() => statusOf(manager, waiting) === "awaiting_approval", "a chat waiting on the user");
  manager.activate(first);
  await manager.submit(first, "shown work").done;
  // The unread chat finishes again while another chat is shown.
  await manager.submit(unread, "more unread work").done;
  assert.equal(statusOf(manager, unread), "done");

  assert.deepEqual(manager.autoDone(7), [], "nothing has been idle for seven days");
  clock += 8 * 24 * 60 * 60 * 1000;
  assert.deepEqual(manager.autoDone(0), [], "0 means never");
  assert.deepEqual(manager.autoDone(7, { browserWaiting: [inBrowser] }), [idle], "only the idle chat with nothing pending");
  const summary = manager.list().chats.find((item) => item.id === idle);
  assert.deepEqual([summary.settled, summary.settledAuto], [true, true]);
  assert.equal(saved.chats.find((item) => item.id === idle).settledAuto, true, "the list remembers it was automatic");
  for (const id of [pinned, inBrowser, unread, empty, working, waiting, first]) {
    assert.equal(manager.list().chats.find((item) => item.id === id).settled, false, `${id} stays in Chats`);
  }
  assert.deepEqual(manager.autoDone(7), [inBrowser], "once its browser no longer waits");
  assert.equal(manager.activeChatId, first, "the shown chat stays shown");
  // A message brings it back, and it is no longer marked automatic.
  await manager.submit(idle, "back again").done;
  assert.deepEqual(["settled", "settledAuto"].map((key) => manager.list().chats.find((item) => item.id === idle)[key]), [false, false]);
  gate.resolve(); await slow;
  await manager.quitAll({ timeoutMs: 2000 });
  await approval.catch(() => {});
});

test("Delete closes the chat without saving it and deletes every record of its conversation (#748)", async () => {
  const { listSessions } = await import("../src/sessions.js");
  const history = () => listSessions().map((item) => ({ id: item.id, ids: [item.id] }));
  const { manager, first } = await managerWith(async () => final("done"), { conversations: { history } });
  await manager.submit(first, "a conversation to delete").done;
  const record = manager.get(first).agent.recoveryId;
  assert.ok(existsSync(join(SESSION_DIR, `${record}.json`)));
  const result = await manager.deleteChat(first);
  assert.equal(result.deleted, true);
  assert.notEqual(result.activeChatId, first, "a new chat is shown");
  assert.equal(existsSync(join(SESSION_DIR, `${record}.json`)), false, "its record is gone");
  assert.ok(!manager.list().chats.some((chat) => chat.id === first));
  await assert.rejects(manager.deleteChat(first), /closed/);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("Delete removes the checkpoint and the conversation's /save (#908)", async () => {
  config("RECOVERY_ENABLED=0\n");
  const { listSessions, groupSessionsByConversation } = await import("../src/sessions.js");
  // History as the desktop lists it: grouped, without the conversation id.
  const history = () => groupSessionsByConversation(listSessions()).map(({ id, ids }) => ({ id, ids }));
  const { manager, first } = await managerWith(async () => final("done"), { conversations: { history } });
  await manager.submit(first, "a private conversation").done;
  await manager.command(first, "/save");
  const { conversationId } = manager.get(first).agent;
  const records = () => listSessions().filter((item) => item.conversationId === conversationId).map((item) => item.id);
  assert.equal(records().length, 2, "both the checkpoint and the /save are there");
  assert.equal((await manager.deleteChat(first)).deleted, true);
  assert.deepEqual(records(), [], "nothing of the conversation is left in History");
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the open-chat list reopens the first checkpoint before inference and preserves a separate manual save", async () => {
  const { loadSession } = await import("../src/sessions.js");
  config("RECOVERY_ENABLED=0\n");
  let saved = null;
  const store = { load: () => null, save: data => { saved = structuredClone(data); } };
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "next task")) { started.resolve(); await abortable(reply.promise, signal); }
    return final("noted");
  }, { store });
  const listed = () => saved.chats.find(chat => chat.id === first).sessionId;
  const agent = manager.get(first).agent;
  try {
    await manager.submit(first, "Earlier conversation").done;
    await manager.command(first, "/save");
    const manual = listed();
    assert.notEqual(manual, agent.recoveryId);
    config("RECOVERY_ENABLED=1\n");
    const task = manager.submit(first, "next task");
    await started.promise;
    assert.equal(listed(), agent.recoveryId);
    const firstCheckpoint = loadSession(listed());
    assert.equal(firstCheckpoint.conversationId, agent.conversationId);
    assert.equal(firstCheckpoint.messages.at(-1).content, "next task");
    assert.ok(!userSaid(loadSession(manual).messages, "next task"));
    await agent.submit("/update Check the attached report too");
    assert.equal(listed(), agent.recoveryId);
    assert.equal(loadSession(listed()).taskUpdate.text, "Check the attached report too");
    assert.ok(!userSaid(loadSession(manual).messages, "next task"));
    reply.resolve();
    await task.done;
  } finally { reply.resolve(); await manager.quitAll({ timeoutMs: 2000 }); }
});

test("the desktop remembers a replacement checkpoint mid-turn and rechecks it before closing", async (t) => {
  const { loadSession, sessionPath } = await import("../src/sessions.js");
  let saved;
  const store = { load: () => saved && structuredClone(saved), save: data => { saved = structuredClone(data); } };
  const { manager, first, events } = await managerWith(scripted(final("Ready"),
    callsWith("ask_user", { question: "When?" }), final("Saved the answer")), { store });
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  const listed = () => saved.chats.find(chat => chat.id === first).sessionId;
  await manager.submit(first, "Remember this chat").done;
  const old = listed();
  rmSync(sessionPath(old));
  const task = manager.submit(first, "Ask for the time");
  const question = () => events.find(event => event.type === "prompt" && event.kind === "question");
  await until(question, "question");
  const current = listed();
  assert.notEqual(current, old);
  assert.equal(JSON.parse(loadSession(current).messages.at(-1).content).outcome_unknown, true);
  manager.answer(first, question().id, "Tomorrow");
  await task.done;
  assert.equal(listed(), current);
  assert.equal(loadSession(current).messages.at(-1).content, "Saved the answer");
  const edit = readFileSync(sessionPath(current), "utf8").replace("Saved the answer", "Different answer");
  writeFileSync(sessionPath(current), edit);
  await manager.quitAll({ timeoutMs: 2000 });
  assert.notEqual(listed(), current);
  assert.equal(readFileSync(sessionPath(current), "utf8"), edit);
  assert.equal(existsSync(sessionPath(old)), false);
  assert.ok(!events.some(event => event.entry?.role === "RECOVERY ERROR"));
  const restarted = await managerWith(async () => assert.fail("reopening must not call the provider"), { store });
  t.after(() => restarted.manager.quitAll({ timeoutMs: 2000 }));
  await restarted.manager.whenStarted(first);
  assert.equal(restarted.manager.get(first).agent.conversation.at(-1).content, "Saved the answer");
});

test("a legacy recovery opt-out cannot leave a reopened chat without its session (#908)", async () => {
  config("RECOVERY_ENABLED=0\n");
  let saved = null;
  const store = { load: () => saved && structuredClone(saved), save: (data) => { saved = structuredClone(data); } };
  const { manager, first } = await managerWith(async () => final("noted"), { store });
  await manager.submit(first, "a long unsaved conversation").done;
  const { recoveryId } = manager.get(first).agent;
  assert.equal(existsSync(join(SESSION_DIR, `${recoveryId}.json`)), true, "the checkpoint exists before quitting");
  config("RECOVERY_ENABLED=1\n");
  await manager.quitAll({ timeoutMs: 2000 });
  const listed = saved.chats.find((chat) => chat.id === first).sessionId;
  assert.ok(listed && existsSync(join(SESSION_DIR, `${listed}.json`)), "the open-chat list names a session that exists");
  const restarted = await managerWith(async () => final("noted"), { store });
  await restarted.manager.whenStarted(first);
  assert.ok(restarted.manager.get(first).agent.conversation.some((message) => userSaid([message], "a long unsaved conversation")));
  await restarted.manager.quitAll({ timeoutMs: 2000 });
});

test("whenStarted waits until a reopened chat's conversation is restored, so a message sent at once is taken (#913)", async () => {
  let saved = null;
  const store = { load: () => saved && structuredClone(saved), save: (data) => { saved = structuredClone(data); } };
  const { manager, first } = await managerWith(async () => final("reply"), { store });
  await manager.submit(first, "a conversation to reopen").done;
  await manager.quitAll({ timeoutMs: 2000 });
  // The agent is ready before its conversation is restored: hold the restore.
  const restore = Promise.withResolvers();
  let restoring = false;
  const slowRestore = (ui, dependencies) => {
    const agent = createAgent(ui, dependencies);
    const submit = agent.submit;
    agent.submit = async (text, options) => {
      if (String(text).startsWith("/resume")) { restoring = true; await restore.promise; }
      return submit(text, options);
    };
    return agent;
  };
  const restarted = await managerWith(async () => final("reply"), { store, createAgent: slowRestore });
  await until(() => restoring, "restore started");
  let started = false;
  const waiting = restarted.manager.whenStarted(first).then(() => { started = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(started, false, "still restoring the conversation");
  restore.resolve();
  await waiting;
  await restarted.manager.submit(first, "sent straight away").done;
  const conversation = restarted.manager.get(first).agent.conversation;
  assert.ok(userSaid(conversation, "a conversation to reopen") && userSaid(conversation, "sent straight away"));
  await restarted.manager.quitAll({ timeoutMs: 2000 });
});

test("a working chat's provider is reported in use; one on the default is too (#901)", async () => {
  const gate = Promise.withResolvers();
  const { manager, first } = await managerWith(async (messages, signal) => { await abortable(gate.promise, signal); return final("done"); });
  assert.deepEqual(manager.providersInUse(), { ids: new Set(), usesDefault: false }, "nothing while idle");
  const run = manager.submit(first, "hold").done;
  await until(() => manager.get(first).agent.busy, "first chat working");
  assert.deepEqual(manager.providersInUse(), { ids: new Set(), usesDefault: true });
  assert.deepEqual(manager.providersInUse({ except: first }), { ids: new Set(), usesDefault: false });
  gate.resolve();
  await run;
  await manager.quitAll({ timeoutMs: 2000 });
});

test("a slow History item opens without taking the user away from a newer selection", async () => {
  const { manager, first } = await managerWith(async () => final("saved reply"));
  try {
    await manager.submit(first, "earlier work").done;
    const main = await newChat(manager);
    const { sessionId } = await manager.close(first);
    const pending = manager.openSession(sessionId);
    // Even choosing the already selected bot should keep it in view.
    manager.activate(main);
    const restored = await pending;
    assert.notEqual(restored.id, main);
    assert.equal(manager.activeChatId, main);
    assert.equal((await manager.openSession(sessionId)).id, restored.id);
    assert.equal(manager.activeChatId, restored.id);
  } finally { await manager.quitAll({ timeoutMs: 2000 }); }
});

test("Resume and Open from History share the same in-flight conversation", async t => {
  const { manager, first } = await managerWith(async () => final("the saved reply"));
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  await manager.submit(first, "earlier work").done;
  const target = await newChat(manager);
  const { sessionId } = await manager.close(first);
  const [resumed, opened] = await Promise.all([manager.resumeInto(target, sessionId), manager.openSession(sessionId)]);
  assert.equal(resumed.chatId, target);
  assert.equal(opened.id, target);
  assert.deepEqual(manager.list().chats.map(chat => chat.id), [target]);
  assert.ok(manager.get(target).agent.conversation.some(message => message.content === "the saved reply"));
});

test("opening one saved conversation twice at once opens one chat (#669)", async () => {
  const { manager, first } = await managerWith(async () => final("kept reply"));
  await manager.submit(first, "a conversation for History").done;
  const keep = await newChat(manager);
  const { sessionId } = await manager.close(first);
  const [one, two] = await Promise.all([manager.openSession(sessionId), manager.openSession(sessionId)]);
  assert.equal(one.id, two.id, "both calls answer with the same chat");
  assert.deepEqual(manager.list().chats.map((chat) => chat.id), [keep, one.id]);
  assert.equal(manager.activeChatId, one.id);
  assert.ok(manager.get(one.id).agent.conversation.some((m) => m.content === "kept reply"));
  // Once it is open, opening it again shows that chat, as before.
  assert.equal((await manager.openSession(sessionId)).id, one.id);

  // A session that cannot be resumed fails for both callers and leaves no chat behind.
  const other = await newChat(manager);
  await manager.submit(other, "a second conversation").done;
  const gone = (await manager.close(other)).sessionId;
  const { loadSession } = await import("../src/sessions.js");
  const saved = loadSession(gone);
  rmSync(join(SESSION_DIR, `${gone}.json`));
  const refusing = createChatManager({
    createAgent, send: () => {}, loadSession: () => saved,
    agentDependencies: { executeLlmCall: async () => final("ok"), loadCustomTools: async () => [] },
  });
  const shown = refusing.start();
  await until(() => refusing.configured && refusing.get(shown).agent.ready, "second manager start");
  const failed = await Promise.allSettled([refusing.openSession(gone), refusing.openSession(gone), refusing.resumeInto(shown, gone)]);
  for (const result of failed) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason.message, "The session was not resumed.");
  }
  assert.deepEqual(refusing.list().chats.map((chat) => chat.id), [shown]);
  await refusing.quitAll({ timeoutMs: 2000 });
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the working-chat limit is read when a message is sent and after a settings change, not for every status event", async () => {
  let reads = 0, limit = 1;
  const { manager, first } = await managerWith(async () => final("ok"), { maxWorking: () => { reads++; return limit; } });
  const atStart = reads;
  manager.list(); manager.rename(first, "Renamed"); manager.activate(first);
  assert.equal(reads, atStart, "status views reuse the value read last");
  await manager.submit(first, "hello").done;
  assert.equal(reads, atStart + 1, "sending reads it once; the run's own status events do not");
  limit = 3;
  assert.equal(manager.list().maxWorking, 1);
  manager.afterSettingsChange();
  assert.equal(manager.list().maxWorking, 3);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("each chat's tool calls carry its own chat id, and settling or closing a chat ends what it kept open (#808, #810)", async () => {
  const seen = [];
  const ended = [];
  const tool = custom("fixture_chat", (_args, context) => { seen.push(context.chatId); return { ok: true }; });
  const { manager, events, first } = await managerWith(async (messages) => {
    if (messages.some((message) => message.role === "tool")) return final("finished");
    return call("fixture_chat");
  }, { tools: [tool], onChatEnd: (chatId, { closed }) => ended.push({ chatId, closed }) });
  const second = await newChat(manager);
  for (const id of [first, second]) {
    const done = manager.submit(id, "use the tool").done;
    assert.equal(manager.busy(id), true, "a chat at work is busy");
    await until(() => statusOf(manager, id) !== "working", "tool call or approval");
    const prompt = chatEvents(events, id).findLast((event) => event.type === "prompt");
    if (statusOf(manager, id) === "awaiting_approval") manager.answer(id, prompt.id, "approve");
    await done;
    assert.equal(manager.busy(id), false);
  }
  assert.deepEqual(seen, [first, second], "each call names the chat that made it");
  assert.equal(manager.busy("chat-000000000000"), false);
  manager.settle(first);
  assert.deepEqual(ended, [{ chatId: first, closed: false }]);
  manager.settle(first, false);
  assert.deepEqual(ended, [{ chatId: first, closed: false }], "reopening a chat ends nothing");
  await manager.close(second);
  assert.deepEqual(ended, [{ chatId: first, closed: false }, { chatId: second, closed: true }]);
});
