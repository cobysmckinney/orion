// Gizmo organizes conversations with one approval (#1542), on the real chat
// manager and saved sessions: who may be changed, what the approval lists and
// what happens when a conversation changed while it was open.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";

const { root } = agentFixture("organizer");
const { CONFIG_PATH, CONFIG_DIR, SESSION_DIR } = await import("../src/constants.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, baseConfig);
const { createAgent } = await import("../src/agent.js");
const { final } = await import("./helpers/model-replies.js");
const { listSessions, groupSessionsByConversation, saveSession } = await import("../src/sessions.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
const { createConversationOrganizer, MAX_CHANGES, PAGE } = await import("../src/desktop/conversation-organizer.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { default: feature } = await import("../src/features/conversations.js");
const { setGizmoHost } = await import("../src/self/host.js");
const { availableToSubagents } = await import("../src/agent/subagents.js");
const { approvalView } = await import("../src/desktop/renderer/chat-store.js");

const store = createChatListStore(join(root, "chats.json"));
const saved = () => groupSessionsByConversation(listSessions());
let hold = null; // Set to keep the next model reply waiting.

async function start() {
  const manager = createChatManager({ createAgent, send: () => {}, store, conversations: { history: saved },
    agentDependencies: { executeLlmCall: async () => { await hold; return final("ok"); }, loadCustomTools: async () => [] } });
  const first = manager.start();
  for (let i = 0; i < 600 && !(manager.configured && manager.get(first).agent.ready); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await manager.whenStarted(first);
  return manager;
}
async function conversation(manager, text) {
  const { id } = manager.create();
  await manager.whenStarted(id);
  await manager.submit(id, text).done;
  return id;
}
const find = (organizer, asking, title) => organizer.list(asking).conversations.filter((item) => item.title === title);
const refusedBy = (work, message) => assert.throws(work, (error) => error.refused === true && message.test(error.message));

test("one review renames several conversations, and the names last through a restart", async () => {
  const manager = await start();
  const ids = [];
  for (const text of ["alpha", "beta", "gamma"]) ids.push(await conversation(manager, text));
  const asking = await conversation(manager, "organize these");
  const organizer = createConversationOrganizer({ chats: manager });
  assert.equal(organizer.list(asking).conversations.find((item) => item.this_conversation).id, asking);
  const review = organizer.review(asking, ids.map((id, index) => ({ id, title: `Project \u202e${index + 1}` })));
  assert.equal(review.count, 3);
  assert.equal(review.summary, "Rename 3");
  assert.match(review.lines[0], /^“alpha” \(last used .*\): Rename to “Project 1”$/, "a hidden direction mark is not saved or shown");
  const { results, error } = organizer.apply(asking, review);
  assert.equal(error, undefined);
  assert.deepEqual(results.map((item) => [item.previous_title, item.title]), [["alpha", "Project 1"], ["beta", "Project 2"], ["gamma", "Project 3"]]);
  await manager.quitAll();

  const again = await start();
  const titles = again.list().chats.map((item) => item.title);
  for (const title of ["Project 1", "Project 2", "Project 3"]) {
    assert.ok(titles.includes(title), title);
    assert.ok(saved().some((row) => row.title === title), `${title} in History`);
  }
  // A chat not opened since the restart can be kept, named and finished too.
  const next = createConversationOrganizer({ chats: again });
  const asker = await conversation(again, "one more");
  const [unopened] = next.list(asker).conversations.filter((item) => item.title === "Project 1");
  next.apply(asker, next.review(asker, [{ id: unopened.id, title: "Renamed later", keep: true }]));
  const [kept] = next.list(asker).conversations.filter((item) => item.title === "Renamed later");
  assert.equal(kept.kept, true);
  refusedBy(() => next.review(asker, [{ id: kept.id, done: true }]), /Stop keeping/);
  const both = next.apply(asker, next.review(asker, [{ id: kept.id, keep: false, done: true }]));
  assert.equal(both.error, undefined);
  assert.equal(find(next, asker, "Renamed later")[0].state, "done");
  next.apply(asker, next.review(asker, [{ id: kept.id, done: false }]));
  assert.equal(find(next, asker, "Renamed later")[0].state, "open");
  await again.quitAll();
});

test("two conversations with one name are told apart, and a change meanwhile refuses all of it", async () => {
  const manager = await start();
  const twins = [await conversation(manager, "invoice"), await conversation(manager, "invoice")];
  const asking = await conversation(manager, "sort them");
  const organizer = createConversationOrganizer({ chats: manager, timeText: () => "the same minute" });
  const review = organizer.review(asking, [{ id: twins[0], title: "Old invoice" }, { id: twins[1], done: true }]);
  assert.notEqual(review.lines[0].split(":")[0], review.lines[1].split(":")[0]);
  assert.match(review.lines[1], new RegExp(`ending ${twins[1].slice(-6)}`));
  manager.rename(twins[1], "Paid invoice");
  refusedBy(() => organizer.apply(asking, review), /changed while the request was open\. Nothing was changed/);
  assert.equal(manager.list().chats.find((item) => item.id === twins[0]).title, "invoice");

  const second = organizer.review(asking, [{ id: twins[0], title: "Old invoice" }]);
  await manager.submit(twins[0], "a new message").done;
  refusedBy(() => organizer.apply(asking, second), /changed while/);
  await manager.quitAll();
});

test("a conversation at work, waiting, holding a draft, unseen or in view is never finished", async () => {
  const manager = await start();
  const id = await conversation(manager, "the target");
  const asking = await conversation(manager, "finish it");
  const organizer = createConversationOrganizer({ chats: manager });
  const finish = () => organizer.review(asking, [{ id, done: true }]);
  manager.setDraft(id, true);
  refusedBy(finish, /draft/);
  manager.setDraft(id, false);
  manager.get(id).unseen = true;
  refusedBy(finish, /not seen/);
  manager.get(id).unseen = false;
  const { ui } = manager.get(id);
  const asked = ui.confirmTool({ name: "write_file", args: {} });
  assert.equal(organizer.list(asking).conversations.find((item) => item.id === id).state, "waiting for the user");
  refusedBy(finish, /Finish or stop the task/);
  ui.cancelModal();
  await asked;
  let release;
  hold = new Promise((resolve) => { release = resolve; });
  const run = manager.submit(id, "work").done;
  refusedBy(finish, /Finish or stop the task/);
  release();
  hold = null;
  await run;
  manager.get(id).unseen = false;
  refusedBy(() => organizer.review(asking, [{ id: asking, done: true }]), /open/);
  // It started to matter after the approval was shown.
  const review = finish();
  manager.setDraft(id, true);
  refusedBy(() => organizer.apply(asking, review), /changed while/);
  assert.equal(manager.get(id).settled, false);
  await manager.quitAll();
});

test("saved conversations keep a newer release's fields, and other bots' and scheduled ones stay out", async () => {
  const manager = await start();
  const asking = await conversation(manager, "look at history");
  const messages = [{ role: "user", content: "old notes" }, { role: "assistant", content: "ok" }];
  const file = (saving) => join(SESSION_DIR, `${saving.id ?? saving}.json`);
  const record = saveSession({ messages, title: "Old notes" });
  const scheduled = saveSession({ messages, title: "Nightly" }, { scheduledJob: "job-1" });
  const foreign = saveSession({ messages, title: "Bot secrets" });
  for (const [saving, extra] of [[record, { later: "kept" }], [foreign, { botChat: "b1b1b1b1" }]]) {
    const path = file(saving);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...extra }));
  }
  const id = (saving) => saving.id ?? saving;
  const organizer = createConversationOrganizer({ chats: manager });
  const listed = organizer.list(asking);
  assert.equal(listed.conversations.find((item) => item.id === id(record)).state, "saved");
  assert.doesNotMatch(JSON.stringify(listed), /Bot secrets|Nightly|old notes/);
  for (const other of [foreign, scheduled, "chat-ffffffffffff", "../outside"]) {
    refusedBy(() => organizer.review(asking, [{ id: id(other), title: "Mine" }]), /not in this bot/);
  }
  organizer.apply(asking, organizer.review(asking, [{ id: id(record), title: "Archive", keep: false }]));
  const after = JSON.parse(readFileSync(file(record), "utf8"));
  assert.deepEqual([after.title, after.kept, after.later], ["Archive", false, "kept"]);
  refusedBy(() => organizer.review(asking, [{ id: id(record), done: true }]), /already in History/);
  refusedBy(() => organizer.review(asking, [{ id: id(record), title: "Archive" }]), /already like that/);
  refusedBy(() => organizer.review(asking, [{ id: id(record), title: "a" }, { id: id(record), keep: true }]), /once/);
  refusedBy(() => organizer.review(asking, [{ id: id(record), title: "x".repeat(81) }]), /1 to 80/);
  refusedBy(() => organizer.review(asking, Array.from({ length: MAX_CHANGES + 1 }, () => ({ id: id(record) }))), /1 to 50/);
  assert.ok(organizer.list(asking, { search: "arch" }).conversations.every((item) => /arch/i.test(item.title)));
  assert.ok(PAGE <= 50);

  // Only as the bot that owns the asking chat.
  withBotKnowledge("b1b1b1b1", () => refusedBy(() => organizer.list(asking), /another bot/));
  await manager.quitAll();
});

test("a conversation opens for the user unless that would interrupt them", async () => {
  const manager = await start();
  const target = await conversation(manager, "show me");
  const asking = await conversation(manager, "open it");
  const shown = [];
  const organizer = createConversationOrganizer({ chats: manager, show: (id) => shown.push(id) });
  manager.setDraft(asking, true);
  assert.match((await organizer.open(asking, target)).reason, /unsent/);
  assert.equal(manager.activeChatId, asking);
  manager.setDraft(asking, false);
  assert.deepEqual(await organizer.open(asking, target), { opened: true, title: "show me" });
  assert.equal(manager.activeChatId, target);
  assert.deepEqual(shown, [target]);
  await manager.quitAll();
});

test("the approval lists every title and change, belongs to one call and needs an interactive chat", async () => {
  const manager = await start();
  const ids = [await conversation(manager, "first one"), await conversation(manager, "second one")];
  const asking = await conversation(manager, "tidy up");
  const organizer = createConversationOrganizer({ chats: manager });
  setGizmoHost({ conversations: organizer });
  const { conversations_change: change, conversations_list: list, conversation_open: open } = feature.handlers;
  const { approvalDetail } = feature.definitions.find((tool) => tool.function.name === "conversations_change");
  const context = { chatId: asking, headless: () => false, signal: new AbortController().signal };
  const args = { changes: [{ id: ids[0], title: "One" }, { id: ids[1], done: true }] };
  assert.equal(feature.assess.conversations_change(args, { chatId: asking, headless: false }), null);
  const detail = approvalDetail(args, context);
  const card = approvalView({ tool: "conversations_change", label: detail.approval_text, effect: detail.effect, reviewRequired: true, allowAlways: true });
  assert.equal(card.allowAlways, false);
  assert.match(card.title, /organize your conversations/);
  assert.match(detail.approval_text, /^1\. “first one” .*Rename to “One”\n2\. “second one” .*Move to Done$/);
  for (const other of [{ headless: () => true }, { scheduled: true }, { subagent: true }, { chatId: null }]) {
    const unattended = { ...context, ...other };
    assert.equal(list({}, unattended).not_executed, true);
    assert.equal(open({ id: ids[0] }, unattended).not_executed, true);
    assert.equal(feature.assess.conversations_change(args, unattended).blocked.not_executed, true);
    approvalDetail(args, context);
    assert.equal(change(args, unattended).not_executed, true);
  }
  assert.ok(feature.definitions.every((tool) => tool.subagents === false && !availableToSubagents(tool)));
  assert.match(change(args, context).error, /new approval/, "an approval is used once");
  approvalDetail(args, context);
  assert.deepEqual(change(args, context).results.map((item) => item.saved), [["Rename"], ["Move to Done"]]);
  assert.match(feature.assess.conversations_change({ changes: [{ id: "nope", title: "x" }] }, context).blocked.error, /not in this bot/);
  assert.doesNotMatch(JSON.stringify(feature.definitions.map((tool) => tool.function.parameters)), /delete|remove/i);
  setGizmoHost(null);
  await manager.quitAll();
});
