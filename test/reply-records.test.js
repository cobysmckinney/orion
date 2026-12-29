import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { agentFixture } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { workspace } = agentFixture("reply-records");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { loadSession, saveRecovery, saveSession } = await import("../src/sessions.js");
const { historyEntries } = await import("../src/agent/history-view.js");
const { startReply, observeCall, observeRequest, finishReplyRecord } = await import("../src/agent/reply-record.js");
const { savedReplies, sourceUrl, MAX_REPLIES, MAX_REPLY_ITEMS } = await import("../src/reply-records.js");
const { installReplyHandlers } = await import("../src/desktop/replies.js");
const { listFileChanges, undoFileChange } = await import("../src/file-undo.js");
const { memoryView, memoryRevision, saveMemory, setMemoryRecall, listMemories } = await import("../src/memory.js");
const { recalledMemoriesNote } = await import("../src/learning/memory-note.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-key\nMODEL=fixture\nTOOL_MODE=native\nLEARNING_MODE=off\n");
process.env.TOOL_MODE = "native";
const at = new Date().toISOString();

async function run(text, ...replies) {
  const ui = recordingUi({ also: ["replyChanged"] });
  ui.confirmTool = async () => true;
  const runs = [];
  ui.endRun = (outcome, options) => runs.push({ outcome, ...options });
  const agent = createAgent(ui, { executeLlmCall: scripted(...replies), loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit(text);
  return { agent, runs, state: agent.sessionSnapshot() };
}

test("only an unchanged new memory can be undone from its original reply, including after another turn", async () => {
  const input = { name: "fixture-totals", type: "preference", description: "Show totals", content: "Always show a grand total on the last row." };
  const { agent, runs } = await run(input.content, callsWith("memory_save", input), final("Saved."), final("OK."));
  const id = runs.at(-1).receipt.id;
  const actions = {};
  installReplyHandlers({ handle: (name, fn) => { actions[name] = fn; }, chats: { activeChatId: "one", get: () => ({ agent }) } });
  const inspect = () => actions["chats:reply"]("one", id).actions[0];
  const undo = version => actions["chats:undo-learning"]("one", id, 0, version);
  const change = inspect();
  assert.equal(change.library, "memory");
  assert.equal(change.available, true);
  assert.equal(change.state, "completed");
  assert.ok(!JSON.stringify(change).includes(input.content));
  await agent.submit("Thank you");
  await undo(change.version);
  assert.ok(inspect().undoneAt);
  assert.ok(!listMemories().some(item => item.name === input.name));
  await assert.rejects(undo(change.version));
  const second = await run(input.content, callsWith("memory_save", input), final("Saved."));
  const other = {};
  installReplyHandlers({ handle: (name, fn) => { other[name] = fn; }, chats: { activeChatId: "two", get: () => ({ agent: second.agent }) } });
  const secondId = second.runs.at(-1).receipt.id;
  const inspectSecond = () => other["chats:reply"]("two", secondId).actions[0];
  assert.equal(inspectSecond().available, true);
  saveMemory({ ...input, content: "Show totals in the footer instead." });
  assert.equal(inspectSecond().available, false);
  await assert.rejects(other["chats:undo-learning"]("two", secondId, 0, inspectSecond().version));
  assert.match(listMemories().find(item => item.name === input.name).content, /footer/);
});

test("undoing a memory during the next reply's final save keeps the undo and the hold on relearning", async t => {
  const input = { name: "fixture-late-undo", type: "preference", description: "Show dates", content: "Always put dates in the first column." };
  const ui = recordingUi({ also: ["replyChanged"] });
  ui.confirmTool = async () => true;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let paused = false;
  const agent = createAgent(ui, {
    executeLlmCall: scripted(callsWith("memory_save", input), final("Saved."), final("Second reply.")),
    loadCustomTools: async () => [],
    saveRecovery(state, ...args) {
      const saved = saveRecovery(state, ...args);
      if (paused || state.messages.at(-1)?.content !== "Second reply.") return saved;
      paused = true;
      entered.resolve();
      return resume.promise.then(() => saved);
    },
  });
  t.after(() => { resume.resolve(); return agent.quit(); });
  const actions = {};
  installReplyHandlers({ handle: (name, fn) => { actions[name] = fn; }, chats: { activeChatId: "one", get: () => ({ agent }) } });
  await agent.start();
  await agent.submit(input.content);
  const first = agent.sessionSnapshot().replyRecords.at(-1);
  const done = agent.submit("Thank you");
  await entered.promise;
  await actions["chats:undo-learning"]("one", first.id, 0, first.actions[0].version);
  resume.resolve();
  await done;
  assert.ok(!listMemories().some(item => item.name === input.name));
  const saved = loadSession(agent.recoveryId);
  assert.equal(saved.messages.at(-1).content, "Second reply.");
  assert.ok(saved.replyRecords.find(reply => reply.id === first.id).actions[0].undoneAt);
  assert.ok(saved.knowledgeHolds.length);
  assert.deepEqual(saved.knowledgeHolds, agent.sessionSnapshot().knowledgeHolds);
});

test("host reads survive a saved session and belong to the last visible reply, never to a model request", async () => {
  const filename = join(workspace, "orders.txt");
  writeFileSync(filename, "private-fixture-content");
  const { state, agent, runs } = await run("Read my order file", callsWith("read_file", { filename }), final("Read it."));
  const receipt = runs.at(-1).receipt;
  assert.equal(receipt.sources, 1);
  assert.equal(state.replyRecords[0].id, receipt.id);
  assert.equal(state.replyRecords[0].sources[0].access, "read");
  assert.equal(agent.replyLocation(receipt.id, 0), filename);
  assert.ok(!JSON.stringify(state.replyRecords).includes("private-fixture-content"));
  assert.ok(!JSON.stringify(state.messages).includes(receipt.id));
  const saved = loadSession(saveSession(state).id);
  const shown = historyEntries(saved.messages, { replies: saved.replyRecords });
  assert.deepEqual(shown.filter(entry => entry.receipt).map(entry => entry.text), ["Read it."]);
  assert.equal(shown.at(-1).receipt.id, receipt.id);
  const handlers = {}, revealed = [];
  const chats = { activeChatId: "one", get: () => ({ agent }) };
  installReplyHandlers({ handle: (name, fn) => { handlers[name] = fn; }, chats, reveal: path => revealed.push(path) });
  assert.equal(handlers["chats:reply"]("one", receipt.id).sources[0].reveal, true);
  assert.throws(() => handlers["chats:reply"]("other", receipt.id), /Reopen/);
  assert.throws(() => handlers["chats:reply"]("one", randomUUID()), /no longer/);
  await handlers["chats:reveal-source"]("one", receipt.id, 0);
  assert.deepEqual(revealed, [filename]);
  const pending = handlers["chats:reveal-source"]("one", receipt.id, 0);
  chats.activeChatId = "other";
  await assert.rejects(pending, /Reopen/);
  assert.equal(revealed.length, 1);
  chats.activeChatId = "one";
  await agent.submit("/new");
  assert.equal(agent.replyLocation(receipt.id, 0), undefined);
  assert.throws(() => handlers["chats:reply"]("one", receipt.id), /no longer/);
});

test("real Excel and offline page writes keep the writer’s checks and formats, without retaining contents in receipts", async () => {
  const { draftWorkflow } = await import("../src/learning/workflow.js");
  const { state } = await run("Prepare the weekly order report",
    callsWith("write_document", { path: join(workspace, "Orders.xlsx"),
      sheets: [{ name: "Orders", rows: [["Reference", "Total"], ["private-fixture", 212]] }] }),
    callsWith("create_artifact", { type: "html", title: "Report", path: join(workspace, "Orders.html"), html: "<p>private-fixture</p>" }),
    final("The report is ready."));
  const [reply] = savedReplies(JSON.parse(JSON.stringify(state.replyRecords)));
  assert.deepEqual(reply.actions.map(action => [action.tool, action.state, action.format]),
    [["write_document", "verified", "xlsx"], ["create_artifact", "verified", "html"]]);
  assert.equal(reply.sources.filter(item => item.access === "verified").length, 2);
  assert.ok(reply.actions.every(action => action.verifiedAt));
  assert.doesNotMatch(JSON.stringify(reply), /private-fixture|<p>|sha256/);
  const draft = draftWorkflow({ state, reply });
  assert.match(draft.output, /Excel workbook, offline HTML page/);
  assert.doesNotMatch(draft.procedure, /Orders\.xlsx|private-fixture/);
  const session = saveSession(state);
  const { historyArtifact } = await import("../src/desktop/renderer/search-view.js");
  const { agent } = await run("/resume " + session.id, final("OK."));
  const handlers = {};
  installReplyHandlers({ handle: (name, fn) => { handlers[name] = fn; },
    chats: { activeChatId: "one", get: () => ({ agent }) } });
  const rows = handlers["chats:reply"]("one", reply.id).sources.filter(item => item.access === "verified");
  assert.equal(rows.length, 2);
  assert.equal(agent.replyLocation(reply.id, 0), undefined, "live paths were not restored");
  const artifacts = agent.featureAction("artifacts");
  for (const row of rows) {
    assert.equal(historyArtifact({ artifacts }, row.file).name, row.label);
    assert.ok(!JSON.stringify(row).includes("path"));
    assert.equal(historyArtifact({ artifacts }, { ...row.file, version: row.file.version + 1 }), undefined);
  }
});

test("document searches, file metadata and partial reads keep their distinct access status", async () => {
  const path = join(workspace, "summaries.txt");
  writeFileSync(path, Array.from({ length: 12 }, () => "private price").join("\n"));
  const { state } = await run("Search this file for price.",
    callsWith("file_info", { path }), callsWith("extract_document", { path, query: "price", max_items: 1 }), final("Checked."));
  const [reply] = state.replyRecords;
  assert.deepEqual(reply.sources.map(row => row.access), ["metadata", "searched"]);
  assert.equal(reply.sources[1].incomplete, true, "the response contained only one of twelve matches");
  assert.doesNotMatch(JSON.stringify(reply), /private price|query/);
});

test("evicting old sources from a long live task also releases their private file locations", () => {
  const files = Array.from({ length: MAX_REPLY_ITEMS + 50 }, (_, index) => ({ name: "item-" + index, path: join(workspace, "item-" + index) }));
  const turn = { taskEvidence: { taskId: randomUUID() }, userMessage: { sent_at: at, attachments: files } };
  startReply(turn);
  assert.equal(turn.replyRecord.sources.length, MAX_REPLY_ITEMS);
  assert.equal(turn.replyRecord.locations.size, MAX_REPLY_ITEMS);
  assert.equal(turn.replyRecord.more, true);
});

test("an earlier edit carries the exact verified action id and can be reversed only while unchanged", async () => {
  const path = join(workspace, "report.txt");
  writeFileSync(path, "Original report");
  const { state, agent } = await run("Edit report", callsWith("edit_file", { path, old_str: "Original", new_str: "Revised" }),
    callsWith("read_file", { filename: path }), final("Revised."));
  const [action] = state.replyRecords[0].actions;
  assert.equal(action?.undo, "edit");
  assert.equal(action.state, "verified");
  assert.ok(action.verifiedAt);
  const scope = { conversationId: agent.conversationId, botId: null, directory: agent.directory };
  const files = await listFileChanges(scope);
  const file = files.find(item => item.actionId === action.id);
  assert.equal(file.kind, "edit");
  await agent.submit("Thanks");
  assert.deepEqual(agent.sessionSnapshot().replyRecords[0].actions, [action]);
  writeFileSync(path, "A later edit");
  await assert.rejects(undoFileChange(scope, file.id, () => true), /changed|different/i);
  assert.equal(readFileSync(path, "utf8"), "A later edit");
});

test("a later verified read updates only the matching earlier action of the continued task", () => {
  const id = randomUUID(), taskId = randomUUID(), other = randomUUID();
  const action = { tool: "edit_file", id: taskId + ":1", label: "Edit file", state: "submitted", at };
  const reply = { taskId, id, sentAt: at, sources: [], actions: [action, { ...action, id: taskId + ":2" }], outcome: "Interrupted" };
  const verifiedAt = new Date(Date.parse(at) + 3000).toISOString(), updated = [];
  const turn = { taskEvidence: { taskId }, userMessage: { sent_at: verifiedAt } };
  const ctx = { ui: { replyChanged: receipt => updated.push(receipt.id) }, sourceLocations: new Map(),
    replyRecords: savedReplies([reply, { ...reply, id: other, taskId: randomUUID() }]),
    activeTaskEvidence: { records: () => [{ archived: [], actions: [
      { name: "edit_file", id: action.id, state: "verified", verification: { observation: { observedAt: verifiedAt } } },
    ] }] } };
  startReply(turn);
  finishReplyRecord(ctx, { turn }, "Finished");
  const [original, unrelated, resumed] = ctx.replyRecords;
  assert.deepEqual(updated, [id]);
  assert.deepEqual(original.actions.map(item => item.state), ["verified", "submitted"]);
  assert.equal(original.actions[0].verifiedAt, verifiedAt);
  assert.equal(unrelated.actions[0].state, "submitted");
  assert.deepEqual(resumed.actions, []);
  assert.deepEqual(original.sources, []);
});

test("web coverage, helper work and failures are factual, bounded and omit bearer links and arguments", () => {
  const turn = { taskEvidence: { taskId: randomUUID() }, userMessage: { sent_at: at }, sentSkills: ["report"], sentMemories: new Map([["week-start", "b".repeat(64)]]) };
  const ctx = { actionIds: new Map(), replyRecords: [], sourceLocations: new Map(), activeTaskEvidence: { records: () => [] } };
  const current = { turn };
  startReply(turn);
  observeRequest(turn);
  const observe = (name, args, result, read = true, helper = false) =>
    observeCall(ctx, { current, agent: helper ? { name: "researcher" } : null }, { name, args }, result, !!result.error, read);
  observe("web_search", { query: "private-fixture" }, { results: ["https://never-opened.invalid"] });
  observe("browser", { operation: "open", url: "https://host.invalid/hello?secret=yes" }, {});
  observe("web_fetch", { url: "https://host.invalid/report?secret=yes" }, { content: "private-fixture", truncated: true }, true, true);
  observe("web_fetch", { url: "https://unavailable.invalid" }, { error: "private-fixture" });
  observe("graph_request", { path: "/me/calendar/events" }, { status: 403 });
  observe("browser", { operation: "open", url: "https://missing.invalid" }, { ok: true, http_status: 404 });
  observe("browser", { operation: "snapshot" }, { url: "https://partial.invalid", content: "private-fixture", page_truncated: true });
  observe("graph_request", { path: "/$batch" }, { status: 200, data: { responses: [{ status: 403 }] } });
  observe("custom", {}, { destination: "private-fixture", saved_path: "private-fixture" }, false);
  observe("run_shell", { command: "private-fixture" }, { error: "private-fixture", outcome_unknown: true }, false);
  observe("edit_file", {}, { error: "early refusal", not_executed: true }, false);
  const summary = finishReplyRecord(ctx, current, "Partial");
  const [record] = ctx.replyRecords;
  assert.deepEqual(record.sources.map(s => s.access), ["recalled", "loaded", "searched", "opened", "read", "unavailable", "unavailable",
    "unavailable", "read", "read"]);
  assert.equal(record.sources[4].helper, true);
  assert.ok(record.sources[4].incomplete);
  assert.equal(summary.unavailable, 3);
  assert.ok(record.sources.slice(-2).every(item => item.incomplete));
  assert.deepEqual(record.actions.slice(-2).map(action => action.state), ["unknown", "skipped"]);
  assert.doesNotMatch(JSON.stringify(record), /private-fixture|never-opened|secret=yes/);
  assert.equal(sourceUrl("https://u:p@host.invalid/"), "");
  assert.equal(sourceUrl("https://host.invalid/reset/token"), "https://host.invalid/");
  assert.equal(sourceUrl("file:///bogus"), "");
  assert.equal(sourceUrl("https://example.invalid/s/37b129350dbbf00c7cb6cd0da9?tracking=1"), "https://example.invalid/");
  assert.equal(sourceUrl("https://example.invalid/%2574oken/x"), "https://example.invalid/");
  const bloated = Array.from({ length: 400 }, () => ({ ...record, id: randomUUID(), sources: Array(200).fill(record.sources[0]) }));
  const bounded = savedReplies([...bloated, {}, { ...record, actions: [{ ...record.actions[0], path: "hidden" }] }]);
  assert.ok(bounded.length <= MAX_REPLIES && bounded.length > 1);
  assert.equal(bounded.at(-1).id, record.id);
  assert.ok(bounded.every(item => item.sources.length <= MAX_REPLY_ITEMS));
  assert.ok(!JSON.stringify(bounded).includes("hidden"));
  assert.ok(JSON.stringify(bounded).length < 193000);
  const reused = savedReplies(bounded);
  assert.equal(reused.at(-1), bounded.at(-1), "repeat checkpoints reuse validated entries");
  assert.throws(() => { reused.at(-1).actions[0].label = "changed"; }, TypeError);
  const stopped = { ...record, outcome: "Interrupted" };
  const resumed = historyEntries([{ role: "user", content: "A check", sent_at: record.sentAt }], { replies: [stopped] });
  assert.equal(resumed.at(-1).receipt.id, record.id);
  assert.match(resumed.at(-1).text, /No final answer/);
});

test("excluding one memory removes it from the next prefix and recall while preserving edits and stale checks", async () => {
  const fields = { name: "order-policy", type: "preference", description: "Cancelled orders", content: "Exclude cancelled orders from weekly summaries." };
  saveMemory(fields);
  const recall = () => recalledMemoriesNote("Show cancelled orders");
  assert.match(recall(), /Exclude cancelled orders/);
  const current = () => listMemories().find(m => m.name === fields.name);
  const before = memoryRevision(current());
  const { agent, runs, state } = await run("Show cancelled orders", final("Checked."));
  const id = runs.at(-1).receipt.id;
  const handlers = {};
  installReplyHandlers({ handle: (key, fn) => { handlers[key] = fn; }, chats: { activeChatId: "one", get: () => ({ agent }) } });
  const source = () => handlers["chats:reply"]("one", id).sources.find(row => row.label === fields.name);
  assert.equal(source().preview, fields.content);
  assert.equal(source().stamp, undefined);
  assert.doesNotMatch(JSON.stringify(state.replyRecords), /Exclude cancelled orders/);
  await setMemoryRecall(fields.name, before, false);
  assert.equal(recall(), "");
  assert.equal(source().excluded, true);
  // The older reader only sees the original status field.
  assert.equal(current().status, "active");
  assert.match(readFileSync(current().path, "utf8"), /^status: replaced$/m);
  assert.equal(source().preview, undefined);
  assert.ok(!memoryView().memories.some(m => m.name === fields.name));
  await assert.rejects(setMemoryRecall(fields.name, before, true), /changed/);
  saveMemory({ ...fields, content: "Hide cancelled orders." });
  assert.equal(current().auto_recall, "off");
  assert.match(readFileSync(current().path, "utf8"), /^status: replaced$/m);
  await setMemoryRecall(fields.name, memoryRevision(current()), true);
  assert.match(readFileSync(current().path, "utf8"), /^status: active$/m);
  assert.doesNotMatch(readFileSync(current().path, "utf8"), /^auto_recall:/m);
  assert.match(recall(), /Hide cancelled orders/);
  assert.equal(source().changed, true);
  assert.equal(source().preview, undefined);
});
