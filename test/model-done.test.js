// A successful mark_done reply may suggest Finish. Only a person can
// accept it. Real agents and the real chat manager, with a scripted model.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";

const { root: fixture } = agentFixture("model-done");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
const { stageAttachmentFromBytes, unstageAttachment } = await import("../src/attachments.js");
const { createModelDone, windowInFront } = await import("../src/desktop/chats/model-done.js");
const { createAttentionNotifier } = await import("../src/desktop/attention.js");
const { preferencesView, checkPreferenceChanges } = await import("../src/desktop/preferences.js");
const { createStore, receiveEvents, undoShowsChat } = await import("../src/desktop/renderer/chat-store.js");
mkdirSync(CONFIG_DIR);
beforeEach(() => { writeFileSync(CONFIG_PATH, baseConfig); process.env.MODEL = "fixture"; process.env.TOOL_MODE = "native"; });

let serial = 0;
const doneReply = (text) => finishReply({ role: "assistant", content: text,
  tool_calls: [{ id: `call-${++serial}`, type: "function", function: { name: "mark_done", arguments: "{}" } }] }, "tool_calls");
// The text the user typed in this chat (the request also carries client context).
const userSaid = (messages, text) => messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(text));
async function until(condition, label = "condition", timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// The model marks the work done whenever the message says "finish" and it
// is offered mark_done, and answers plainly otherwise. `offered` collects whether each request
// offered mark_done.
async function managerWith(more = {}) {
  const events = [];
  const offered = [];
  const saved = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), maxWorking: 4,
    store: { load: () => null, save: (data) => saved.push(structuredClone(data)) },
    agentDependencies: {
      loadCustomTools: async () => [],
      executeLlmCall: async (messages, _onText, _signal, options = {}) => {
        const canMark = (options.tools ?? []).some((tool) => tool.function?.name === "mark_done");
        offered.push(canMark);
        return canMark && userSaid(messages, "finish") && !userSaid(messages, "and then") ? doneReply("Finished it.") : final("Here you go.");
      },
    },
    ...more,
  });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, events, offered, saved, first };
}
async function newChat(manager, { activate = true } = {}) {
  const { id } = manager.create({ activate });
  await manager.whenStarted(id);
  return id;
}
const summaryOf = (manager, id) => manager.list().chats.find((chat) => chat.id === id);
const doneEvents = (events) => events.filter((event) => event.type === "done-by-orion");

test("a marked reply survives pages, chat switches and window close. Only explicit Finish ends its tabs", async t => {
  const ended = [];
  const { manager, events, offered, saved, first } = await managerWith({ onChatEnd: (id, options) => ended.push([id, options]) });
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  await manager.submit(first, "Please finish the report").done;
  assert.deepEqual(offered, [true], "one request: the signal came with the final reply");
  const suggestion = summaryOf(manager, first).finishSuggestion;
  assert.ok(Number.isSafeInteger(suggestion));
  const finish = () => manager.settle(first, true, { suggestion });
  for (const page of ["History", "Settings", "Usage"]) {
    manager.setInView(false);
    assert.throws(finish, /open this conversation/i, page);
    manager.setInView(true);
    assert.equal(manager.activeChatId, first, page);
    assert.equal(summaryOf(manager, first).finishSuggestion, suggestion, page);
    assert.equal(summaryOf(manager, first).settled, false, page);
  }
  assert.throws(() => manager.setInView("no"), /Invalid view state/);
  const second = await newChat(manager);
  assert.throws(finish, /open this conversation/i, "cannot accept in a different chat");
  manager.activate(first);
  manager.windowLeft();
  assert.throws(finish, /open this conversation/i);
  manager.windowShown();
  assert.deepEqual(ended, []);
  assert.deepEqual(doneEvents(events), []);
  assert.equal(saved.at(-1).chats.find(chat => chat.id === first).settled, false);
  assert.equal(finish().activeChatId, second);
  assert.deepEqual(ended, [[first, { closed: false }]]);
  assert.equal(summaryOf(manager, second).settled, false);
  const moved = summaryOf(manager, first);
  assert.equal(moved.settled, true);
  assert.equal(moved.settledAuto, false);
  assert.equal(moved.settledByModel, false, "the person chose Finish");
  assert.deepEqual(doneEvents(events), []);
  assert.equal(saved.at(-1).chats.find(chat => chat.id === first).settled, true);
  manager.settle(first, false);
  assert.equal(summaryOf(manager, first).settled, false);
  assert.equal(summaryOf(manager, first).finishSuggestion, undefined);
  manager.activate(first);
  assert.throws(finish, /suggestion/);
  assert.deepEqual(ended, [[first, { closed: false }]], "Undo changes only the Done state");
});

test("eight days idle is a separate rule. Drafts and browser decisions keep the chat open", async t => {
  let clock = Date.now(), waiting = [];
  const { manager, first } = await managerWith({ now: () => clock, browserWaiting: () => waiting });
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  await manager.submit(first, "Please finish the report").done;
  const { staged } = manager.get(first);
  const file = stageAttachmentFromBytes(staged, "draft.txt", Buffer.from("new work"));
  await newChat(manager);
  assert.equal(summaryOf(manager, first).settled, false);
  clock += 8 * 24 * 60 * 60 * 1000;
  assert.deepEqual(manager.autoDone(7), []);
  unstageAttachment(staged, file.id);
  manager.setDraft(first, true);
  assert.deepEqual(manager.autoDone(7), [], "an unsent text-only draft");
  manager.setDraft(first, false);
  waiting = [first];
  assert.deepEqual(manager.autoDone(7), []);
  waiting = [];
  assert.deepEqual(manager.autoDone(0), [], "Never disables idle cleanup");
  assert.deepEqual(manager.autoDone(7), [first]);
  assert.equal(summaryOf(manager, first).settledAuto, true);
});

test("a reply finished in the background offers Finish once read and never acts on leaving", async t => {
  const { manager, first } = await managerWith();
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  const second = await newChat(manager, { activate: false });
  await manager.submit(second, "finish this in the background").done;
  assert.equal(summaryOf(manager, second).unseen, true);
  assert.equal(summaryOf(manager, second).finishSuggestion, undefined);
  manager.activate(second);
  assert.ok(summaryOf(manager, second).finishSuggestion);
  manager.activate(first);
  assert.equal(summaryOf(manager, second).settled, false);
});

test("Finish rechecks the current reply, drafts, pinned work, browser decisions and preference at confirmation", async t => {
  let enabled = true, waiting = [];
  const ended = [];
  const { manager, first, offered } = await managerWith({ onChatEnd: id => ended.push(id),
    modelDone: () => enabled, browserWaiting: () => waiting });
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  await manager.submit(first, "finish it").done;
  const suggestion = summaryOf(manager, first).finishSuggestion;
  const finish = () => manager.settle(first, true, { suggestion });
  const chat = manager.get(first);
  const file = stageAttachmentFromBytes(chat.staged, "draft.txt", Buffer.from("new work"));
  assert.throws(finish, /draft|suggestion/i);
  unstageAttachment(chat.staged, file.id);
  manager.setDraft(first, true);
  assert.throws(finish, /draft|suggestion/i);
  assert.throws(() => manager.settle(first), /draft/i, "the menu cannot finish a draft either");
  manager.setDraft(first, false);
  assert.throws(() => manager.setDraft(first, "no"), /draft/i);
  manager.keep(first, true);
  assert.throws(finish, /pin|suggestion/i);
  manager.keep(first, false);
  waiting = [first];
  assert.throws(finish, /browser|suggestion/i);
  assert.throws(() => manager.settle(first), /browser/i);
  waiting = [];
  enabled = false;
  assert.throws(finish, /suggestion/i);
  enabled = true;
  await manager.submit(first, "finish it again").done;
  assert.notEqual(summaryOf(manager, first).finishSuggestion, suggestion);
  assert.throws(finish, /suggestion/i, "a stale confirmation must not finish a newer reply");
  await manager.submit(first, "and then one more thing").done;
  assert.equal(summaryOf(manager, first).finishSuggestion, undefined);
  enabled = false;
  await manager.submit(first, "finish it").done;
  assert.deepEqual(offered, [true, true, true, false]);
  assert.deepEqual(ended, []);
});

test("a blocked task behind History stays unread until the chat is visible and focused, in either order (#1158)", async t => {
  let front = true;
  const notices = [];
  const attention = createAttentionNotifier({ attending: () => front, flash() {}, notify: notice => notices.push(notice) });
  const { manager, first, events } = await managerWith({ onScreen: () => front, onRun: attention.run });
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  const finish = () => {
    manager.get(first).ui.beginRun();
    manager.get(first).ui.endRun("Blocked");
  };
  const check = (unseen, reason) => {
    const expected = [unseen ? "error" : "idle", unseen, "Blocked"];
    const state = chat => [chat.status, chat.unseen, chat.outcome];
    assert.deepEqual(state(summaryOf(manager, first)), expected, reason);
    const last = events.findLast(event => event.type === "chats:status");
    assert.deepEqual(state(last.chats.find(chat => chat.id === first)), expected, "the sidebar receives the change");
  };

  manager.setInView(false);
  finish();
  check(true, "History covers the selected chat");
  assert.deepEqual(notices.map(item => item.chatId), [first], "a focused page cannot suppress the failure alert");
  manager.windowShown();
  check(true, "focus alone cannot show the chat");
  manager.setInView(true);
  check(false, "revealing the chat in front acknowledges it");

  front = false;
  finish();
  check(true, "a visible but unfocused chat is unread");
  manager.setInView(false);
  manager.setInView(true);
  check(true, "revealing it while unfocused cannot acknowledge it");
  front = true;
  manager.windowShown();
  check(false, "focus arrives last");
  finish();
  check(false, "a visible failure is seen immediately");
  assert.equal(notices.length, 2, "only the two hidden failures notified");
});

test("neither automatic nor explicit selection reads a hidden chat (#1158)", async t => {
  const { manager, first } = await managerWith();
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  const other = await newChat(manager);
  manager.setInView(false);
  manager.get(first).ui.beginRun();
  manager.get(first).ui.endRun("Blocked");
  await manager.close(other);
  assert.equal(manager.activeChatId, first);
  assert.equal(summaryOf(manager, first).unseen, true, "closing the other chat leaves the failure unread");
  manager.activate(first);
  assert.equal(summaryOf(manager, first).status, "error");
  manager.setInView(true);
  assert.equal(summaryOf(manager, first).unseen, false);
});

test("Finish cannot interrupt a side answer, discard a prompt or end a chat that failed to save", async t => {
  const ended = [];
  const { manager, first } = await managerWith({ onChatEnd: id => ended.push(id) });
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  await manager.submit(first, "finish it").done;
  const suggestion = summaryOf(manager, first).finishSuggestion;
  const { ui, agent } = manager.get(first);
  const finish = () => manager.settle(first, true, { suggestion });
  ui.sideAnswer({ id: 1, type: "start", question: "One detail?" });
  assert.throws(finish, /suggestion/);
  assert.throws(() => manager.settle(first), /task/);
  ui.sideAnswer({ id: 1, type: "done" });
  assert.equal(summaryOf(manager, first).finishSuggestion, suggestion);
  const question = ui.askUser({ question: "Which folder?" });
  assert.throws(finish, /suggestion/);
  assert.throws(() => manager.settle(first), /task/);
  assert.equal(ui.prompting, true);
  ui.cancelModal();
  await question;
  assert.throws(finish, /suggestion/, "a prompt cancels an old suggestion");
  t.mock.method(agent, "persistConversation", () => false);
  assert.throws(() => manager.settle(first), /save/);
  assert.equal(summaryOf(manager, first).settled, false);
  assert.deepEqual(ended, []);
});

test("a browser hand-back note cancels a suggestion and protects the chat while queued", async t => {
  const { manager, events, first } = await managerWith();
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  await manager.submit(first, "finish it").done;
  const suggestion = summaryOf(manager, first).finishSuggestion;
  assert.equal(await manager.handBackNote(first, "I signed in, carry on"), "next-message");
  assert.throws(() => manager.settle(first, true, { suggestion }), /draft|suggestion/i);
  assert.equal(summaryOf(manager, first).finishSuggestion, undefined);
  await newChat(manager);
  assert.equal(summaryOf(manager, first).settled, false);
  assert.deepEqual(doneEvents(events), []);
});

test("a bot's chat is not offered mark_done", async () => {
  const { manager, first, offered } = await managerWith();
  manager.get(first).botId = "bot-fixture";
  await manager.submit(first, "finish it").done;
  assert.deepEqual(offered, [false]);
  manager.get(first).botId = null;
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the rule refuses busy, unread, pinned, missing and cancelled suggestions and fails closed on a browser error", () => {
  let blockedBy = "", fail = false;
  const rule = createModelDone({ enabled: () => true, blocked: () => blockedBy,
    browserWaiting: () => { if (fail) throw new Error("gone"); return []; } });
  const chat = { id: "chat-a", seq: 17, agent: { kept: false }, botId: null, doneSignal: null };
  rule.finished(chat, true);
  assert.equal(rule.accepts(chat, 17), true);
  for (const reason of ["busy", "unread", "pinned", "gone"]) {
    blockedBy = reason;
    assert.equal(rule.accepts(chat, 17), false, reason);
  }
  blockedBy = "";
  fail = true;
  assert.equal(rule.accepts(chat, 17), false);
  fail = false;
  rule.cancel(chat);
  assert.equal(rule.accepts(chat, 17), false);
  const bot = { ...chat, botId: "bot-x" };
  rule.finished(bot, true);
  assert.equal(bot.doneSignal, null);
  rule.finished(chat, true);
  rule.finished(chat, false);
  assert.equal(chat.doneSignal, null);
});

test("stored data: an additive marker that the list reads back and 6.4 ignores", () => {
  const path = join(fixture, "desktop-chats.json");
  const store = createChatListStore(path);
  store.save({ activeChatId: "chat-aaaaaaaaaaaa", chats: [
    { id: "chat-aaaaaaaaaaaa", title: "A", settled: true, settledAt: 1, settledByModel: true },
    { id: "chat-bbbbbbbbbbbb", title: "B", settled: false, settledByModel: true },
    { id: "chat-cccccccccccc", title: "C", settled: true, settledAt: 1, settledAuto: true, settledByModel: true },
  ] });
  const loaded = store.load().chats;
  assert.deepEqual(loaded.map((chat) => chat.settledByModel), [true, false, false]);
  assert.deepEqual(loaded.map((chat) => chat.settled), [true, false, true], "settled stays what 6.4 reads");
});

test("Settings: the switch is on by default and saved as a boolean", () => {
  assert.equal(preferencesView({}).modelDone, true);
  assert.equal(preferencesView({ modelDone: false }).modelDone, false);
  assert.equal(preferencesView({ modelDone: "no" }).modelDone, true);
  assert.deepEqual(checkPreferenceChanges({ modelDone: false }), { modelDone: false });
  assert.throws(() => checkPreferenceChanges({ modelDone: "off" }), /Invalid Done setting/);
});

test("the Done by Gizmo notice reaches the window store", () => {
  const store = receiveEvents(createStore(), [{ type: "done-by-orion", id: "chat-aaaaaaaaaaaa", title: "Report" }]);
  assert.deepEqual(store.doneByOrion, { chatId: "chat-aaaaaaaaaaaa", title: "Report", serial: 1 });
  assert.equal(receiveEvents(store, [{ type: "done-by-orion", id: "chat-aaaaaaaaaaaa", title: "Report" }]).doneByOrion.serial, 2);
});

// Owner decisions, #825 round 5: a chat counts as on screen only while the
// window has focus, and Undo after Done by Gizmo leaves the user where they are.
test("on screen means the window is visible, not minimized and focused", () => {
  const fake = (state = {}) => ({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true, ...state });
  assert.equal(windowInFront(fake()), true);
  assert.equal(windowInFront(fake({ isFocused: () => false })), false, "another program's window in front");
  assert.equal(windowInFront(fake({ isMinimized: () => true })), false);
  assert.equal(windowInFront(fake({ isVisible: () => false })), false, "in the tray");
  assert.equal(windowInFront(fake({ isDestroyed: () => true })), false);
  assert.equal(windowInFront(null), false);
  assert.equal(windowInFront(fake({ isFocused: () => { throw new Error("gone"); } })), false);
});

test("Undo shows the chat after the user's own Done, not after Done by Gizmo", () => {
  assert.equal(undoShowsChat({ chatId: "chat-a", title: "Report" }), true);
  assert.equal(undoShowsChat({ chatId: "chat-a", title: "Report", byOrion: true }), false);
  assert.equal(undoShowsChat(null), true);
});
