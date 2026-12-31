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
const { listSessions, groupSessionsByConversation, loadSession, makeSessionId, saveSession, updateSavedConversation } = await import("../src/sessions.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
const { createConversationOrganizer, MAX_CHANGES, PAGE } = await import("../src/desktop/conversation-organizer.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { default: feature } = await import("../src/features/conversations.js");
const { readSessionExcerpt } = await import("../src/learning/session-index.js");
const { setGizmoHost } = await import("../src/self/host.js");
const { availableToSubagents } = await import("../src/agent/subagents.js");
const { approvalView } = await import("../src/desktop/renderer/chat-store.js");

const MESSAGES = [{ role: "user", content: "old notes" }, { role: "assistant", content: "ok" }];
const store = createChatListStore(join(root, "chats.json"));
const freshStore = (name) => ({ store: createChatListStore(join(root, `${name}.json`)) });
const saved = () => groupSessionsByConversation(listSessions());
let hold = null; // Set to keep the next model reply waiting.

async function start(options = {}) {
  const manager = createChatManager({ createAgent, send: () => {}, store, ...options, conversations: { history: saved },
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
const openIds = (manager) => manager.list().chats.map((item) => item.id).sort();
// Opening writes a recovery record of its own, so the row is found by any of its records.
const inHistory = (id) => saved().filter((row) => row.ids.includes(id)).map(({ conversationId, messageCount, kept }) => ({ conversationId, messageCount, kept }));
const refusedBy = (work, message) => assert.throws(work, (error) => error.refused === true && message.test(error.message));

test("one review renames several conversations, and the names last through a restart", async () => {
  const manager = await start();
  const ids = [];
  for (const text of ["alpha", "beta", "gamma"]) ids.push(await conversation(manager, text));
  const asking = await conversation(manager, "organize these");
  const organizer = createConversationOrganizer({ chats: manager });
  assert.equal(organizer.list(asking).conversations.find((item) => item.this_conversation).id, asking);
  // An open one comes with the id session_read takes; a saved one's own id is that.
  const { session_id: readable } = organizer.list(asking).conversations.find((item) => item.id === ids[0]);
  assert.match(JSON.stringify(readSessionExcerpt(readable)), /alpha/);
  const review = organizer.review(asking, ids.map((id, index) => ({ id, title: `Project \u202e${index + 1}` })));
  assert.equal(review.count, 3);
  assert.equal(review.summary, "Rename 3");
  assert.match(review.lines[0], /^Conversation: alpha\nAbout: last used .*, open\nChange: Rename\nNew name: Project 1$/, "a hidden direction mark is not saved or shown");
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
  assert.notEqual(review.lines[0].split("\n")[1], review.lines[1].split("\n")[1]);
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
  const browserWaits = [];
  const manager = await start({ browserWaiting: () => browserWaits });
  const id = await conversation(manager, "the target");
  const asking = await conversation(manager, "finish it");
  const organizer = createConversationOrganizer({ chats: manager });
  const finish = () => organizer.review(asking, [{ id, done: true }]);
  manager.setDraft(id, true);
  refusedBy(finish, /draft/);
  manager.setDraft(id, false);
  browserWaits.push(id);
  refusedBy(finish, /browser/);
  browserWaits.length = 0;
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
  assert.match(JSON.stringify(readSessionExcerpt(id(record))), /old notes/);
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
  const browserWaits = [];
  const manager = await start({ browserWaiting: () => browserWaits });
  const target = await conversation(manager, "show me");
  const asking = await conversation(manager, "open it");
  const shown = [];
  const organizer = createConversationOrganizer({ chats: manager, show: (id) => shown.push(id) });
  manager.setDraft(asking, true);
  assert.match((await organizer.open(asking, target)).reason, /unsent/);
  assert.equal(manager.activeChatId, asking);
  manager.setDraft(asking, false);
  browserWaits.push(asking);
  assert.match((await organizer.open(asking, target)).reason, /browser/);
  browserWaits.length = 0;
  assert.deepEqual(shown, []);
  assert.deepEqual(await organizer.open(asking, target), { opened: true, title: "show me" });
  assert.equal(manager.activeChatId, target);
  assert.deepEqual(shown, [target]);

  // One only in History takes a while to load. The user may move on, or start typing here.
  const other = await conversation(manager, "the user's own");
  const leaves = {
    "another conversation": [() => manager.activate(other), other],
    "another page": [() => manager.setInView(false), asking],
    "a draft": [() => manager.setDraft(asking, true), asking],
    nothing: [() => {}, null],
  };
  for (const [what, [leave, stays]] of Object.entries(leaves)) {
    const { id } = saveSession({ messages: MESSAGES, title: `From History, ${what}` });
    manager.activate(asking);
    shown.length = 0;
    const before = [openIds(manager), inHistory(id)];
    const opening = organizer.open(asking, id);
    leave();
    const { opened, reason, left_open: left } = await opening;
    assert.equal(opened, stays === null, what);
    if (stays) {
      assert.ok(reason, what);
      assert.equal(left, undefined, what);
      assert.deepEqual([openIds(manager), inHistory(id)], before, `${what}: it is only in History again`);
      assert.deepEqual([shown, manager.activeChatId], [[], stays], `${what}: the user stays where they are`);
    } else assert.deepEqual(shown, [manager.activeChatId]);
    manager.setInView(true);
    manager.setDraft(asking, false);
  }
  await manager.quitAll();
});

test("stopping while a conversation opens leaves the user and History as they were", async () => {
  const manager = await start(freshStore("stopped"));
  const asking = await conversation(manager, "open it, no, stop");
  const shown = [];
  const organizer = createConversationOrganizer({ chats: manager, show: (id) => shown.push(id) });
  setGizmoHost({ conversations: organizer });
  const open = (id, signal) => feature.handlers.conversation_open({ id }, { chatId: asking, headless: () => false, signal });
  try {
    const { id } = saveSession({ messages: MESSAGES, title: "Not wanted" });
    const before = [openIds(manager), inHistory(id)];
    const stop = new AbortController();
    const opening = open(id, stop.signal);
    stop.abort();
    await assert.rejects(opening, { name: "AbortError" });
    assert.deepEqual([shown, manager.activeChatId], [[], asking]);
    assert.deepEqual([openIds(manager), inHistory(id)], before);

    // The user begins a message in it while it loads: it stays, and the result says so.
    const { id: begun } = saveSession({ messages: MESSAGES, title: "Begun" });
    const started = open(begun, new AbortController().signal);
    const loading = openIds(manager).find((chat) => !before[0].includes(chat));
    manager.setDraft(loading, true);
    manager.setInView(false);
    const result = await started;
    assert.equal(result.opened, false);
    assert.match(result.left_open, /among the open conversations/);
    assert.ok(openIds(manager).includes(loading));
    manager.setInView(true);
    manager.setDraft(loading, false);

    // The user opens it from History themselves: it is theirs, stopped or not.
    const { id: own } = saveSession({ messages: MESSAGES, title: "Their own" });
    const late = new AbortController();
    const both = open(own, late.signal);
    const theirs = manager.openSession(own);
    late.abort();
    await assert.rejects(both, { name: "AbortError" });
    assert.equal(manager.activeChatId, (await theirs).id);
  } finally { setGizmoHost(null); await manager.quitAll(); }
});

// A conversation with two saved records. held: a running Gizmo process has the second open.
function twoRecords(title, { held = false, kept = false } = {}) {
  const conversationId = makeSessionId();
  const { id } = saveSession({ messages: MESSAGES, title, conversationId, kept });
  const second = `recovery-${id}`;
  editRecord(id, held ? HELD : {}, second);
  return [id, second];
}
const HELD = { recovery: true, owner: { pid: process.ppid } };
function editRecord(id, fields, to = id) {
  writeFileSync(join(SESSION_DIR, `${to}.json`), JSON.stringify({ ...JSON.parse(readFileSync(join(SESSION_DIR, `${id}.json`), "utf8")), ...fields }));
}

test("a conversation another Gizmo process has open refuses the whole request before anything is saved", async () => {
  const manager = await start(freshStore("held"));
  const chat = await conversation(manager, "an open one");
  const asking = await conversation(manager, "rename all of them");
  const organizer = createConversationOrganizer({ chats: manager });
  const [free] = twoRecords("Free");
  const held = twoRecords("Held", { held: true });
  const titles = () => [free, ...held].map((id) => loadSession(id)).map(({ title, kept }) => [title, kept]);
  const before = titles();
  for (const change of [{ title: "New" }, { keep: true }]) {
    refusedBy(() => organizer.review(asking, [{ id: chat, title: "Changed" }, { id: free, ...change }, { id: held[0], ...change }]), /Held.*another Gizmo process.*Nothing was changed/s);
  }
  // It was opened there while the approval was shown.
  const late = twoRecords("Opened later");
  const review = organizer.review(asking, [{ id: chat, title: "Changed" }, { id: free, title: "New" }, { id: late[0], title: "New" }]);
  editRecord(late[1], HELD);
  refusedBy(() => organizer.apply(asking, review), /Nothing was changed/);
  assert.deepEqual(titles(), before);
  assert.equal(manager.list().chats.find((item) => item.id === chat).title, "an open one");

  // An open conversation with an earlier record elsewhere: stopping Keep would miss that one.
  const { conversationId } = manager.get(chat).agent;
  organizer.apply(asking, organizer.review(asking, [{ id: chat, keep: true }]));
  editRecord(free, { conversationId, ...HELD }, "recovery-elsewhere");
  refusedBy(() => organizer.review(asking, [{ id: chat, keep: false }]), /another Gizmo process/);
  await manager.quitAll();
});

test("a write that fails halfway says exactly what was saved", async () => {
  const manager = await start(freshStore("halfway"));
  const asking = await conversation(manager, "keep and rename");
  const ids = twoRecords("Halfway", { kept: false });
  // Another process opens the second record after the last check.
  const update = (records, changes) => {
    if (changes.kept) editRecord(ids[1], HELD);
    return updateSavedConversation(records, changes);
  };
  const organizer = createConversationOrganizer({ chats: manager, update });
  const { results, error } = organizer.apply(asking, organizer.review(asking, [{ id: ids[0], keep: true, title: "Renamed" }]));
  assert.match(error, /1 of 1/);
  assert.deepEqual([results[0].saved, results[0].title, results[0].previous_title], [["Rename"], "Renamed", "Halfway"]);
  assert.equal(results[0].partly_saved, "Keep in History: 1 of 2 saved records");
  assert.match(results[0].error, /Another Gizmo process/);
  // One that was kept already is not counted as saved.
  const [free, other] = twoRecords("Stays", { kept: false });
  editRecord(free, { kept: true });
  const row = () => groupSessionsByConversation(listSessions()).filter((item) => item.ids.includes(free)).map((item) => ({ ...item, kept: false }));
  const stuck = createConversationOrganizer({ chats: manager, saved: row, update: (records, changes) => { editRecord(other, HELD); return updateSavedConversation(records, changes); } });
  const [nothing] = stuck.apply(asking, stuck.review(asking, [{ id: free, keep: true }])).results;
  assert.deepEqual([nothing.saved, nothing.partly_saved], [[], undefined]);
  assert.match(nothing.error, /Another Gizmo process/);
  assert.deepEqual(ids.map((id) => loadSession(id)).map(({ title, kept }) => [title, kept]).sort(), [["Renamed", false], ["Renamed", true]]);
  await manager.quitAll();
});

test("a title cannot pass itself off as another line or change of the approval", async () => {
  const manager = await start(freshStore("titles"));
  const asking = await conversation(manager, "tidy the names");
  const organizer = createConversationOrganizer({ chats: manager, timeText: () => "today" });
  const fake = "Trip” (last used today, open): Keep\n2. Conversation: Old\u2028Change: Done \u061c\u202e\u2800\u3164“";
  const { id } = saveSession({ messages: MESSAGES, title: "placeholder" });
  editRecord(id, { title: fake, customTitle: true, kept: false });
  const [line] = organizer.review(asking, [{ id, title: "New” name\nChange: Nothing «x»", keep: true }]).lines;
  assert.deepEqual(line.split("\n"), [
    "Conversation: Trip' (last used today, open): Keep 2. Conversation: Old Change: Done '",
    "About: last used today, saved", "Change: Rename; Keep in History", "New name: New' name Change: Nothing 'x'"]);
  organizer.apply(asking, organizer.review(asking, [{ id, title: "New” name\nChange: Nothing «x»" }]));
  assert.equal(loadSession(id).title, "New' name Change: Nothing 'x'", "saved as it was shown");
  await manager.quitAll();
});

test("a Done conversation with a draft or an unseen result can be reopened", async () => {
  const manager = await start(freshStore("reopen"));
  const id = await conversation(manager, "finished earlier");
  const asking = await conversation(manager, "reopen it");
  const organizer = createConversationOrganizer({ chats: manager });
  const states = [() => manager.setDraft(id, true), () => { manager.get(id).unseen = true; }];
  for (const [index, happens] of states.entries()) {
    organizer.apply(asking, organizer.review(asking, [{ id, done: true }]));
    happens();
    const { state } = organizer.list(asking).conversations.find((item) => item.id === id);
    assert.match(state, [/^done, has an unsent message$/, /^done, has a new result$/][index]);
    refusedBy(() => organizer.review(asking, [{ id, done: true }]), /already like that/);
    assert.deepEqual(organizer.apply(asking, organizer.review(asking, [{ id, done: false }])).results[0].saved, ["Reopen"]);
    assert.equal(manager.get(id).settled, false);
    manager.setDraft(id, false);
    manager.get(id).unseen = false;
  }
  await manager.quitAll();
});

test("the approval lists every title and change, belongs to one call and needs an interactive chat", async () => {
  const manager = await start(freshStore("approval"));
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
  assert.match(detail.approval_text, /^1\. Conversation: first one\n   About: .*\n   Change: Rename\n   New name: One\n2\. Conversation: second one\n   About: .*\n   Change: Move to Done$/);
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
