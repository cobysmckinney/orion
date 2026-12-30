import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";

agentFixture("task-queue");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { createChatManager } = await import("../src/desktop/chats.js");
const { createChat, hydrateChat, receiveChatEvent } = await import("../src/desktop/renderer/chat-store.js");
const { botChatDirectory } = await import("../src/desktop/bots-data.js");
const { createBot, botRemovalCheck, deleteBot, deleteBotAsync } = await import("../src/bots.js");
const { stageAttachmentFromBytes } = await import("../src/attachments.js");
const { queueStore, queueView, changeQueue, hasPendingTasks } = await import("../src/task-queue.js");
const { final } = await import("./helpers/model-replies.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, baseConfig);
process.env.MODEL = "fixture";
process.env.TOOL_MODE = "native";

async function until(predicate, label = "queue to settle") {
  const limit = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > limit) throw new Error("Timed out waiting for " + label);
    await wait(5);
  }
}

async function desktop(t, reply, options = {}) {
  const events = [];
  const manager = createChatManager({
    createAgent, send: event => events.push(event), bots: botChatDirectory, store: null, ...options,
    agentDependencies: { executeLlmCall: async (messages, _onText, signal) => {
      const last = messages.findLast(message => message.role === "user");
      return reply(String(last?.content), signal);
    }, loadCustomTools: async () => [] },
  });
  const id = manager.start();
  t.after(() => manager.quitAll());
  await until(() => manager.configured && manager.get(id).agent.ready && !manager.get(id).starting, "startup");
  const chat = manager.get(id);
  const view = () => manager.taskQueues.view(id);
  const add = (text, ids = [], nonce = randomUUID()) => manager.taskQueues.enqueue(id, chat.agent.conversationId, nonce, text, ids);
  const edit = (action, item = null, text = "", ids = []) => manager.taskQueues.edit(id, view().revision, action, item?.id ?? null, text, ids);
  return { manager, chat, id, view, add, edit, events };
}

test("a busy chat can queue, edit, reorder and cancel independent tasks with the right file on exactly one message", async t => {
  const gate = Promise.withResolvers();
  const calls = [];
  const { manager, id, chat, view, add, edit, events } = await desktop(t, async text => {
    calls.push(text);
    if (calls.length === 1) await gate.promise;
    return final("Finished the job.");
  });
  const original = manager.submit(id, "First request").done;
  await until(() => calls.length);
  const owner = chat.agent.conversationId;
  assert.ok(events.some(event => event.type === "chats:status" && event.chats[0].conversationId === owner));
  const file = stageAttachmentFromBytes(chat.staged, "region.csv", Buffer.from("region\nwest\n"));
  const nonce = randomUUID();
  await Promise.all([add("Prepare a chart", [file.id], nonce), add("Independent note")]);
  assert.equal(chat.staged.size, 0);
  assert.equal(view().items.length, 2);
  await assert.rejects(add("same", [], nonce), /already queued/);
  await assert.rejects(add("wrong binding", [file.id]), /no longer available/);
  assert.throws(() => manager.setDirectory(id, null), /task|running/i);
  const stale = view();
  await edit("pause");
  const [first, second] = view().items;
  await edit("up", second);
  assert.equal(view().items[0].id, second.id);
  await edit("down", second);
  const chart = view().items.find(item => item.id === nonce);
  assert.deepEqual(chart.files, ["region.csv"]);
  await edit("edit", chart, "Revised chart");
  await assert.rejects(manager.taskQueues.edit(id, stale.revision, "remove", first.id, "", []), /changed/);
  await assert.rejects(add("/new"), /Commands/);
  await add("Cancel this task");
  await edit("remove", view().items.at(-1));
  assert.equal(calls.length, 1);
  const pending = view().items;
  assert.deepEqual(pending.map(item => item.status), ["pending", "pending"]);
  gate.resolve();
  await original;
  assert.deepEqual(events.filter(event => event.type === "finished").map(event => event.outcome), ["Finished"]);
  assert.equal(chat.agent.conversation.at(-1).content, "Finished the job.");
  assert.equal(calls.length, 1, "the running request succeeded without starting later work");
  assert.equal(view().paused, "user");
  assert.deepEqual(view().items, pending, "both submitted tasks and their files remain pending in the same order");
  assert.throws(() => manager.setDirectory(id, null), /queued/);
  assert.throws(() => manager.settle(id, true), /queued/);
  await assert.rejects(manager.submitDraft(id, "/new"), /queued/);
  assert.equal(chat.agent.conversationId, owner);
  assert.equal(view().items.length, 2);
  await edit("resume");
  await until(() => !chat.pending && !manager.busy(id));
  const submitted = chat.agent.conversation.filter(item => item.role === "user");
  assert.equal(submitted.length, 3);
  assert.equal(calls.length, 3);
  assert.deepEqual(submitted.map(item => item.attachments?.[0]?.name), submitted.map(item => item.content.includes("Revised chart") ? "region.csv" : undefined));
  assert.ok(submitted.some(item => item.content === "Independent note"));
  assert.equal(hasPendingTasks(owner), false);
  await assert.rejects(add("stale retry", [], nonce), /already queued/);
  assert.equal(calls.length, 3);
});

test("an item revision survives another task finishing but detects edits and same-name file replacements", async t => {
  const gate = Promise.withResolvers();
  const queued = Promise.withResolvers();
  let calls = 0;
  const { manager, id, chat, add, edit, view } = await desktop(t, async () => {
    await (++calls === 1 ? gate : queued).promise;
    return final("Done");
  });
  const original = manager.submit(id, "Start").done;
  await until(() => calls === 1);
  await add("First in line");
  const attach = content => stageAttachmentFromBytes(chat.staged, "report.txt", Buffer.from(content)).id;
  await add("Summarize", [attach("first")]);
  gate.resolve();
  await original;
  await until(() => calls === 2);
  await edit("pause");
  const before = view();
  const item = before.items[1];
  assert.match(item.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(item.files, ["report.txt"]);
  queued.resolve();
  await until(() => chat.pending?.count === 1);
  const after = view();
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual(after.items, [item]);
  await assert.rejects(manager.taskQueues.edit(id, before.revision, "edit", item.id, "Stale", []), /queue changed/);
  const edited = await edit("edit", item, "Revised");
  assert.notEqual(edited.items[0].revision, item.revision);
  const replaced = await edit("files", item, "", [attach("second")]);
  const anotherCopy = await edit("files", item, "", [attach("second")]);
  assert.notEqual(replaced.items[0].revision, edited.items[0].revision);
  assert.notEqual(anotherCopy.items[0].revision, replaced.items[0].revision);
  assert.deepEqual({ ...anotherCopy.items[0], revision: item.revision, text: item.text }, item);
  assert.equal(calls, 2);
});

test("a reload during a queue write recovers only the refused request's files (#1162)", async t => {
  const { manager, id, chat, add, events } = await desktop(t, async () => final("Done"));
  await manager.submit(id, "Start the conversation").done;
  const nonce = randomUUID();
  const stage = name => stageAttachmentFromBytes(chat.staged, name, Buffer.from("data"));
  const chosen = stage("accepted.txt"), other = stage("other.txt");
  const first = add("Read this", [chosen.id], nonce);
  let view = hydrateChat(createChat(id), manager.snapshot(id));
  const recover = () => {
    for (const event of events) if (event.chatId === id) view = receiveChatEvent(view, event);
    return view.failedSends.flatMap(batch => batch.attachments.map(file => file.id));
  };
  assert.equal(manager.removeAttachment(id, chosen.id), false);
  assert.deepEqual(recover(), [other.id]);
  await first;
  assert.deepEqual(recover(), [other.id], "an accepted file belongs to the queue");
  assert.deepEqual(view.attachmentRequests, []);
  const duplicate = add("Do not queue twice", [other.id], nonce);
  view = hydrateChat(createChat(id), manager.snapshot(id));
  assert.deepEqual(recover(), [], "the queue has reserved the remaining file");
  await assert.rejects(duplicate, /already queued/);
  assert.deepEqual(recover(), [other.id]);
  assert.deepEqual(view.attachmentRequests, []);
  assert.equal(manager.removeAttachment(id, other.id), true);
});

test("a changed attachment blocks the queue until reviewed, including after an app restart", async t => {
  let saved = null;
  const store = { load: () => structuredClone(saved), save: data => { saved = structuredClone(data); } };
  const gate = Promise.withResolvers();
  let calls = 0;
  const first = await desktop(t, async () => { calls++; await gate.promise; return final("Done"); }, { store });
  const running = first.manager.submit(first.id, "Initial work").done;
  await until(() => calls === 1);
  const file = stageAttachmentFromBytes(first.chat.staged, "original.txt", Buffer.from("original"));
  await first.add("Summarize", [file.id]);
  writeFileSync(file.path, "unexpected");
  gate.resolve();
  await running;
  await until(() => first.chat.pending?.paused === "files", "attachment warning");
  assert.equal(calls, 1);
  const owner = first.chat.agent.conversationId;
  assert.equal(hasPendingTasks(owner), true);
  await first.manager.quitAll();
  const second = await desktop(t, async () => { calls++; return final("Done"); }, { store });
  assert.equal(second.chat.agent.conversationId, owner);
  assert.equal(second.view().paused, "restart");
  assert.equal(calls, 1);
  const replacement = stageAttachmentFromBytes(second.chat.staged, "verified.txt", Buffer.from("reviewed"));
  await second.edit("files", second.view().items[0], "", [replacement.id]);
  await second.edit("resume");
  await until(() => !second.chat.pending && !second.manager.busy(second.id));
  assert.equal(calls, 2);
  assert.equal(second.chat.agent.conversation.findLast(item => item.role === "user").attachments[0].name, "verified.txt");
});

test("stopped work holds dependent tasks. A fresh general conversation leaves its queue and unfinished work intact", async t => {
  let calls = 0;
  const { id, manager, chat, view, add, edit } = await desktop(t, async (_, signal) => {
    if (++calls === 1) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return final("Done");
  });
  const running = manager.submit(id, "Find the totals").done;
  await until(() => calls === 1);
  await add("Report the totals");
  const next = await manager.freshConversation(id);
  assert.notEqual(next.id, id);
  assert.equal(manager.list().chats.find(item => item.id === id).settled, false);
  await manager.whenStarted(next.id);
  assert.equal(manager.get(next.id).agent.conversation.length, 0);
  assert.throws(view, /Reopen/);
  await assert.rejects(manager.taskQueues.enqueue(next.id, chat.agent.conversationId, randomUUID(), "foreign", []), /Reopen/);
  manager.activate(id);
  manager.cancel(id);
  await running;
  await until(() => chat.pending?.paused === "failed", "failed task hold");
  await assert.rejects(edit("resume"), /earlier task/);
  assert.equal(calls, 1);
  await manager.submitDraft(id, "/task new");
  await until(() => !manager.busy(id));
  assert.equal(view().items[0].text, "Report the totals");
  assert.equal(view().paused, "failed", "a new task does not release a paused queue");
  await edit("resume");
  await until(() => !chat.pending);
  assert.equal(calls, 2);
});

test("a previous process's on-disk claim can never be replayed or moved. A second bot cannot read or change its queue", async t => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const { id, manager, chat, view, add, edit } = await desktop(t, async () => { calls++; await gate.promise; return final("OK"); });
  const running = manager.submit(id, "Start").done;
  await until(() => calls);
  const conversation = chat.agent.conversationId;
  await add("Already dispatched");
  await add("Later");
  const store = queueStore(conversation);
  const foreign = { ...store.read(), owner: "12345678" };
  assert.deepEqual(queueView(store.read(), foreign).items, []);
  await assert.rejects(changeQueue(foreign, () => {}, () => {}), /another bot/);
  await store.updateAsync(queue => { queue.host = randomUUID(); queue.items[0].claim = randomUUID(); return queue; });
  gate.resolve();
  await running;
  assert.equal(view().paused, "interrupted");
  const [unknown, later] = view().items;
  assert.equal(unknown.status, "uncertain");
  await assert.rejects(edit("resume"), /interrupted/);
  await assert.rejects(edit("up", later), /pending/);
  await assert.rejects(edit("edit", unknown, "Send again"), /already started/);
  await edit("remove", unknown);
  assert.equal(view().paused, "restart");
  assert.equal(calls, 1);
  await edit("resume");
  await until(() => !chat.pending);
  assert.equal(calls, 2);
});

test("restoring a queue under a different folder requires a fresh, explicit folder check and a separate resume", async t => {
  const gate = Promise.withResolvers();
  const calls = [];
  const { id, manager, chat, view, add, edit } = await desktop(t, async text => {
    calls.push(text);
    await gate.promise;
    return final("OK");
  });
  const running = manager.submit(id, "Start").done;
  await until(() => calls.length);
  await add("Review files");
  const store = queueStore(chat.agent.conversationId);
  const original = store.read().folder;
  await store.updateAsync(queue => ({ ...queue, folder: original + "-former", host: randomUUID() }));
  gate.resolve();
  await running;
  const before = view();
  assert.equal(before.paused, "folder");
  assert.equal(before.review.from, original + "-former");
  assert.equal(before.review.to, original);
  await assert.rejects(edit("resume"), /folder/);
  await assert.rejects(edit("use-folder", null, original), /folder again/);
  await edit("edit", before.items[0], "Review updated files");
  await assert.rejects(edit("use-folder", null, before.review.check), /folder again/);
  await edit("use-folder", null, view().review.check);
  assert.equal(view().paused, "user");
  assert.equal(store.read().folder, original);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0], /Review updated files/);
  await edit("resume");
  await until(() => !chat.pending);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /Review updated files/);
});

test("a bot cannot be removed around an unrestored queue, including after deletion review", async t => {
  const bot = createBot({ name: "Pending support", mission: "Check reports." });
  const { chat } = await desktop(t, async () => final("OK"));
  const scope = { owner: bot.id, host: randomUUID(), conversation: chat.agent.conversationId, folder: process.cwd() };
  const pending = { id: randomUUID(), text: "Check the invoice", files: [], addedAt: Date.now() };
  const review = botRemovalCheck(bot);
  review();
  const add = () => changeQueue(scope, () => {}, queue => queue.items.push(pending));
  await add();
  assert.throws(() => deleteBot(bot.id), /queued tasks/);
  await assert.rejects(deleteBotAsync(bot.id, review), /queued tasks/);
  assert.equal(hasPendingTasks(scope.conversation), true);
  await assert.rejects(changeQueue({ ...scope, owner: null }, () => {}, () => {}), /another bot/);
  const other = createBot({ name: "No pending work", mission: "Read." });
  await deleteBotAsync(other.id);
  await changeQueue(scope, () => {}, queue => { queue.items = []; });
  await deleteBotAsync(bot.id);
  await assert.rejects(add(), /no longer exists/);
  const empty = await changeQueue({ ...scope, owner: null }, () => {}, () => {});
  assert.equal(empty.owner, null);
  assert.equal(empty.items.length, 0);
});

test("a specialist can start fresh and switch between saved conversations without changing ownership or losing unfinished work", async t => {
  const bot = createBot({ name: "Order support", mission: "Help with reports." });
  const { manager } = await desktop(t, async () => final("Complete."));
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  await manager.submit(id, "Previous task").done;
  const agent = manager.get(id).agent;
  const first = agent.conversationId;
  const session = agent.persistConversation();
  const saved = await manager.freshConversation(id);
  assert.equal(saved.botId, bot.id);
  assert.notEqual(agent.conversationId, first);
  assert.equal(agent.conversation.length, 0);
  await manager.submit(id, "Different task").done;
  const second = agent.persistConversation();
  assert.equal((await manager.openSession(session)).id, id);
  assert.equal(agent.conversationId, first);
  assert.equal(agent.conversation[0].content, "Previous task");
  // Resuming a chat can consolidate its previous recovery copy.
  const latest = agent.persistConversation();
  await assert.rejects(manager.openSession(latest, { expectedBot: "aaaaaaaa" }), /belongs/);
  assert.equal((await manager.openSession(second)).botId, bot.id);
  assert.equal(agent.conversation[0].content, "Different task");
  const staged = stageAttachmentFromBytes(manager.get(id).staged, "work.txt", Buffer.from("unsent"));
  await assert.rejects(manager.freshConversation(id), /staged/);
  await assert.rejects(manager.openSession(latest), /staged/);
  const [batch] = hydrateChat(createChat(id), manager.snapshot(id)).failedSends;
  assert.deepEqual(batch.attachments.map(file => file.id), [staged.id]);
  assert.equal(manager.removeAttachment(id, batch.attachments[0].id), true);
  assert.equal((await manager.freshConversation(id)).botId, bot.id);
  assert.equal(agent.conversation.length, 0);
});

test("a fresh specialist conversation protects unfinished work, side replies, browser decisions and unsent drafts", async t => {
  const bot = createBot({ name: "Protected work", mission: "Research orders." });
  let running = false;
  const waits = [];
  const { manager } = await desktop(t, async (_, signal) => {
    running = true;
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }, { browserWaiting: () => waits });
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  const chat = manager.get(id);
  const original = manager.submit(id, "Check previous orders").done;
  await until(() => running);
  manager.cancel(id);
  await original;
  const previous = chat.agent.conversationId;
  assert.ok(chat.agent.sessionSnapshot().openTask);
  await assert.rejects(manager.freshConversation(id), /Finish this bot/);
  await assert.rejects(manager.submitDraft(id, "/new"), /Finish this bot/);
  assert.equal(chat.agent.conversationId, previous);
  manager.setDraft(id, true);
  await manager.submitDraft(id, "/task new");
  await until(() => !manager.busy(id));
  assert.ok(!chat.agent.sessionSnapshot().openTask);
  assert.equal(chat.agent.conversationId, previous);
  await assert.rejects(manager.freshConversation(id), /staged/);
  manager.setDraft(id, false);
  chat.sideRequest = "pending";
  await assert.rejects(manager.freshConversation(id), /Finish or stop/);
  await assert.rejects(manager.submitDraft(id, "/new"), /Finish or stop/);
  chat.sideRequest = null;
  waits.push(id);
  await assert.rejects(manager.freshConversation(id), /browser/);
  await assert.rejects(manager.submitDraft(id, "/new"), /browser/);
  assert.equal(chat.agent.conversationId, previous);
  waits.pop();
  assert.equal((await manager.freshConversation(id)).id, id);
  assert.notEqual(chat.agent.conversationId, previous);
});
