import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { agentFixture, baseConfig, removeTree, spyOnFs } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const fixture = agentFixture("bot-knowledge");
const { CONFIG_DIR, CONFIG_PATH, BOTS_DIR, MEMORY_DIR, SKILLS_DIR } = await import("../src/constants.js");
const { botKnowledge, withBotKnowledge, knowledgeRoot, knowledgeFolders, knowledgeFile } = await import("../src/bot-knowledge.js");
const bots = await import("../src/bots.js");
const { botActionFromDesktop, botsView, notebookHistoryView } = await import("../src/desktop/bots-data.js");
const { addJob, removeJob } = await import("../src/schedule.js");
const { runJobHere } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { saveMemory, readMemory, listMemories, deleteMemoryAsync, memoryRevision, memorySaveTool } = await import("../src/memory.js");
const { saveConfig } = await import("../src/config.js");
const { saveSession, saveRecovery, listSessions, loadSession, makeSessionId } = await import("../src/sessions.js");
const { searchSessions, readSessionExcerpt } = await import("../src/learning/session-index.js");
const { readUserSkills, readBuiltInSkills } = await import("../src/extensions.js");
const { recordSkillUse, saveSkillText, readSkillFile } = await import("../src/learning/skill-store.js");
const { queueSuggestion, listSuggestions, takeReflectionSlot, markCurated, lastCurated } = await import("../src/learning/state.js");
const { createLearner } = await import("../src/learning/learner.js");
const { learnedNotice } = await import("../src/desktop/ui.js");
const { forBot, memoriesView, relatedMemories, skillsView, desktopFolder, saveMemoryFromDesktop, undoLearnedMemoryFromDesktop } =
  await import("../src/desktop/data.js");
const learning = await import("../src/desktop/learning-data.js");
const { isPrivateConfigFile } = await import("../src/paths.js");

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig + "LEARNING=off\n");
});

const bot = name => bots.createBot({ name, mission: "Track the daily digest." });
const task = profile => addJob({ name: "Digest", botId: profile.id, schedule: "every 2h", prompt: "Review the daily digest." });
const memory = (content, name = "digest") => ({ name, description: "Daily digest " + content, content, type: "fact" });
const skill = (body, mode = "create") => saveSkillText({ name: "daily-digest", description: "Summarize the daily digest.", body, mode });
const transcript = content => ({ messages: [{ role: "user", content }, { role: "assistant", content: "Done." }] });
const call = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: "tool1", type: "function",
  function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const done = () => finishReply({ role: "assistant", content: "Done." }, "stop");

test("parallel related-memory searches only return the selected bot's records", async () => {
  const a = bot("Research"), b = bot("Writing");
  const query = "When is the garbage collected?";
  const note = { name: "weekly", description: "Trash pickup", content: "Waste removal happens every Wednesday." };
  const saved = withBotKnowledge(a.id, () => saveMemory(note));
  withBotKnowledge(b.id, () => saveMemory(memory("Invoices are due on Fridays.", "weekly")));
  const search = forBot(relatedMemories);
  const results = await Promise.all([search(a.id, query), search(b.id, query), search(null, query)]);
  assert.deepEqual(results, [[{ name: "weekly", revision: memoryRevision(saved) }], [], []]);
});

test("existing files stay with Gizmo and simultaneous desktop saves never depend on the active tab", async () => {
  const a = bot("Research"), b = bot("Writing");
  assert.equal(saveMemory(memory("original")).path, join(MEMORY_DIR, "digest.md"));
  skill("Use the original procedure.");
  assert.equal(readSkillFile("daily-digest").path, join(SKILLS_DIR, "daily-digest.md"));
  const save = forBot(saveMemoryFromDesktop), read = forBot(memoriesView);
  await Promise.all([a, b].map(async profile => {
    assert.deepEqual(read(profile.id), []);
    assert.deepEqual(forBot(readUserSkills)(profile.id), []);
    const saved = await save(profile.id, { ...memory(profile.name), create: true });
    assert.equal(saved[0].content, profile.name);
    assert.equal(desktopFolder("memory", profile.id), join(BOTS_DIR, profile.id, "memory"));
  }));
  assert.equal(botKnowledge().id, null);
  assert.equal(read(null)[0].content, "original");
  assert.equal(read(a.id)[0].content, "Research");
  assert.equal(read(b.id)[0].content, "Writing");
  await assert.rejects(save(b.id, { ...memory("late edit"), revision: read(a.id)[0].revision }), /changed elsewhere/);
  for (const invalid of [undefined, "../", "", "main", false, "f0000000", task(a).id]) {
    assert.throws(() => read(invalid), /bot is unavailable/);
  }
  assert.throws(() => desktopFolder("tools", a.id), /Unknown folder/);
  assert.throws(() => knowledgeRoot("../"), /Invalid bot id/);
});

test("versions, archives, built-in usage, curation and suggestions belong to the same bot", () => {
  const a = bot("Research"), b = bot("Writing");
  const builtin = readBuiltInSkills()[0].name;
  forBot(skill)(a.id, "Use A.");
  forBot(skill)(b.id, "Use B.");
  forBot(skill)(a.id, "Use revised A.", "update");
  assert.deepEqual(forBot(learning.historyView)(a.id, "daily-digest").map(row => row.text.trim()), ["Use revised A.", "Use A."]);
  assert.deepEqual(forBot(learning.historyView)(b.id, "daily-digest").map(row => row.text.trim()), ["Use B."]);
  forBot(learning.undoFromDesktop)(a.id, "daily-digest", 2);
  forBot(learning.archiveFromDesktop)(a.id, "daily-digest");
  assert.equal(forBot(learning.learningView)(a.id).archived[0].name, "daily-digest");
  assert.deepEqual(forBot(learning.learningView)(b.id).archived, []);
  forBot(learning.unarchiveFromDesktop)(a.id, "daily-digest");
  assert.equal(forBot(readUserSkills)(a.id)[0].content.trim(), "Use A.");
  assert.equal(forBot(readUserSkills)(b.id)[0].content.trim(), "Use B.");
  const suggestion = withBotKnowledge(a.id, () => {
    recordSkillUse(builtin, true);
    recordSkillUse("daily-digest", false);
    markCurated();
    assert.equal(takeReflectionSlot(1), true);
    return queueSuggestion({ kind: "memory", memory: memory("Review this.") });
  });
  const usage = id => forBot(skillsView)(id).find(row => row.name === builtin).stats;
  assert.equal(usage(a.id).successes, 1);
  assert.equal(usage(b.id), null);
  assert.equal(forBot(readSkillFile)(a.id, "daily-digest").meta.failures, 1);
  assert.equal(forBot(readSkillFile)(b.id, "daily-digest").meta.failures, 0);
  assert.ok(forBot(lastCurated)(a.id));
  assert.equal(forBot(lastCurated)(b.id), 0);
  assert.equal(forBot(takeReflectionSlot)(b.id, 1), false, "the app keeps a single model-call limit");
  assert.throws(() => forBot(learning.suggestionFromDesktop)(b.id, suggestion.id, "reject"), /no longer pending/);
  assert.equal(forBot(learning.learningView)(a.id).memorySuggestions[0].id, suggestion.id);
  assert.deepEqual(learning.learningView().memorySuggestions, []);
});

test("overlapping skill reviews share a daily limit and record attempts and completions only for their own bot", async () => {
  const a = bot("Research"), b = bot("Writing");
  for (const { id } of [a, b]) {
    forBot(skill)(id, "Check the schedule.");
    forBot(saveSkillText)(id, { name: "other-digest", description: "Make a summary.", body: "Check the highlights." });
  }
  const review = (id, callModel) => withBotKnowledge(id, () => {
    const learner = createLearner({ readConfig: () => ({ mode: "auto", dailyLimit: 2 }) });
    return learner.curateNow({ skills: readUserSkills(), callModel });
  });
  const state = id => JSON.parse(readFileSync(join(knowledgeFolders(id).learning, "state.json"), "utf8"));
  const delayed = Promise.withResolvers();
  const first = review(a.id, () => delayed.promise);
  assert.ok(Date.parse(state(a.id).lastCurateAttempt));
  assert.equal(forBot(lastCurated)(a.id), 0);
  await assert.rejects(review(a.id, () => assert.fail("already reviewing A")), /already running/);
  await review(b.id, async () => ({ text: '{"merges":[]}' }));
  assert.ok(forBot(lastCurated)(b.id));
  assert.equal(forBot(lastCurated)(a.id), 0);
  delayed.resolve({ text: '{"merges":[]}' });
  await first;
  assert.ok(forBot(lastCurated)(a.id));
  assert.equal(state(null).reflections, 2);
  assert.equal(state(null).lastCurateAttempt, undefined);
  assert.equal(lastCurated(), 0);
  assert.equal(takeReflectionSlot(2), false);
});

test("a delayed review writes and offers undo to the originating bot even after the host changes chats", async () => {
  const a = bot("Research"), b = bot("Writing");
  const learner = createLearner({ readConfig: () => ({ mode: "auto", dailyLimit: 10, minToolCalls: 1 }) });
  const review = Promise.withResolvers();
  let notice;
  const conversationId = makeSessionId();
  const session = saveSession({ ...transcript("Research summary"), botChat: a.id, conversationId });
  const started = withBotKnowledge(a.id, () => learner.onRequestFinished({
    kind: "turn", outcome: "Finished", conversationId, info: { toolLog: [{ name: "read_file", args: {} }], userText: "Review a digest." },
    callModel: () => review.promise, notify: event => { notice = learnedNotice(event, 1); },
  }));
  assert.equal(started.started, true);
  await withBotKnowledge(b.id, async () => {
    saveMemory(memory("Writing"), { learnedFrom: conversationId });
    review.resolve({ text: JSON.stringify({ action: "save_memory", memory: memory("Research") }) });
    await learner.idle();
    assert.equal(readMemory("digest").content, "Writing");
    assert.deepEqual(memoriesView()[0].learnedFrom, { title: "", sessionId: null });
  });
  assert.equal(notice.botId, a.id);
  assert.equal(forBot(memoriesView)(a.id)[0].learnedFrom.sessionId, session.id);
  await assert.rejects(forBot(undoLearnedMemoryFromDesktop)(b.id, notice.name, notice.version), /changed/);
  await forBot(undoLearnedMemoryFromDesktop)(notice.botId, notice.name, notice.version);
  assert.deepEqual(forBot(listMemories)(a.id), []);
  assert.equal(forBot(readMemory)(b.id, "digest").content, "Writing");
  assert.deepEqual(listMemories(), []);
  learner.close();
});

test("a memory comparison and its restore copy stay with the bot that approved the change", async () => {
  const { applyProposal } = await import("../src/learning/apply.js");
  const a = bot("Research"), b = bot("Writing");
  forBot(saveMemory)(a.id, memory("Research history"));
  forBot(saveMemory)(b.id, memory("Writing history"));
  const proposal = { action: "save_memory", memory: { ...memory("Current digest"), replaces: "digest" } };
  const { suggestionId } = forBot(applyProposal)(a.id, proposal, { mode: "suggest" });
  const [item] = forBot(learning.learningView)(a.id).memorySuggestions;
  assert.equal(item.previous.content, "Research history");
  assert.deepEqual(forBot(learning.learningView)(b.id).memorySuggestions, []);
  assert.throws(() => forBot(learning.suggestionFromDesktop)(a.id, suggestionId, "approve", null, "0".repeat(64)), /stale/);
  forBot(learning.suggestionFromDesktop)(a.id, suggestionId, "approve", null, item.revision);
  const [active] = forBot(memoriesView)(a.id);
  assert.equal(active.content, "Current digest");
  await assert.rejects(forBot(undoLearnedMemoryFromDesktop)(b.id, item.name, active.undoVersion), /changed/);
  await forBot(undoLearnedMemoryFromDesktop)(a.id, item.name, active.undoVersion);
  assert.equal(forBot(readMemory)(a.id, "digest").content, "Research history");
  assert.equal(forBot(readMemory)(b.id, "digest").content, "Writing history");
});

test("the skills page reads the bot's usage file once for the entire list", t => {
  const profile = bot("Research");
  forBot(recordSkillUse)(profile.id, readBuiltInSkills()[0].name, true);
  const path = join(knowledgeFolders(profile.id).learning, "skill-stats.json");
  const reads = spyOnFs(t, "readFileSync");
  try {
    assert.ok(forBot(skillsView)(profile.id).length > 1);
    assert.equal(reads.spy.mock.calls.filter(call => call.arguments[0] === path).length, 1);
  } finally { reads.restore(); }
});

test("memory replacements and deletions hold the owning library lock across nested updates", async () => {
  const a = bot("Research"), b = bot("Writing");
  forBot(saveMemory)(b.id, memory("Writing"));
  await withBotKnowledge(a.id, async () => {
    assert.throws(() => saveMemory({ ...memory("Second", "second"), replaces: "digest" }), /active memory/);
    saveMemory(memory("Research"));
    saveMemory({ ...memory("Second", "second"), replaces: "digest" });
    saveMemory({ ...memory("Third", "third"), replaces: "second" });
    await deleteMemoryAsync("second", memoryRevision(readMemory("second")));
    assert.equal(readMemory("digest").replaced_by, "third");
    assert.equal((await deleteMemoryAsync("third")).reactivated, "digest");
  });
  assert.equal(forBot(readMemory)(b.id, "digest").status, "active");
});

test("recall ranks and opens only this bot's sessions, scheduled tasks and recovery checkpoints", () => {
  const a = bot("Research"), b = bot("Writing"), job = task(a);
  const ordinary = saveSession(transcript("Digest for Gizmo"));
  const chat = saveSession({ ...transcript("Digest for Research"), botChat: a.id });
  const other = saveSession({ ...transcript("Digest for Writing"), botChat: b.id });
  const legacy = saveSession(transcript("Digest legacy"), { scheduledJob: job.id });
  const scheduled = saveSession(transcript("Digest task"), { scheduledJob: job.id, scheduledBot: a.id });
  const main = saveSession(transcript("Digest independent"), { scheduledJob: "10000000", scheduledBot: null });
  const recovery = saveRecovery({ ...transcript("Digest recovery"), scheduled: job.id, scheduledBot: a.id },
    "recovery-" + makeSessionId(), "owner");
  const check = (id, ...items) => withBotKnowledge(id, () => {
    const { indexed, results } = searchSessions("digest", 10);
    assert.equal(indexed, items.length);
    assert.deepEqual(results.map(item => item.session_id).sort(), items.map(item => item.id).sort());
    for (const item of [ordinary, chat, other, legacy, scheduled, main, recovery]) {
      if (items.includes(item)) assert.match(readSessionExcerpt(item.id).messages[0].text, /Digest/);
      else assert.throws(() => readSessionExcerpt(item.id), /No readable saved session/);
    }
  });
  check(null, ordinary, main);
  check(a.id, chat, legacy, scheduled, recovery);
  check(b.id, other);
  removeJob(job.id);
  check(a.id, chat, scheduled, recovery);
  check(null, ordinary, main);
  assert.equal(listSessions().find(entry => entry.id === scheduled.id).scheduledBot, a.id);
  assert.equal(listSessions().find(entry => entry.id === main.id).scheduledBot, null);
  assert.throws(() => saveSession(transcript("Invalid"), { scheduledJob: job.id, scheduledBot: "../" }), /scheduled bot/);
});

for (const [before, after, expected] of [
  ["suggest", "auto", "memory_suggested"], ["auto", "suggest", "memory_suggested"],
  ["auto", "off", "memory_unchanged"], ["off", "auto", "memory_unchanged"], ["auto", "auto", "memory_created"],
]) {
  test(`a chat memory follows ${before} to ${after} even when the model calls its guess explicit (#1346)`, async () => {
    saveConfig({ LEARNING: before });
    const profile = bot("Dispatch");
    const preference = { ...memory("List completed deliveries last."), type: "preference", project: "deliveries", provenance: "user-explicit" };
    const results = [];
    const agent = fixture.quitAfter(createAgent(approvingUi(), { processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async messages => {
        const result = messages.findLast(message => message.role === "tool");
        if (result) { results.push(JSON.parse(result.content)); return done(); }
        saveConfig({ LEARNING: after });
        return call("memory_save", preference);
      } }));
    await agent.start();
    agent.featureAction("bindBotChat", profile.id);
    await agent.submit("Check the delivery report.");
    await agent.quit();
    assert.equal(results[0]?.action, expected, JSON.stringify(results));
    assert.equal(readMemory("digest"), null);
    assert.deepEqual(listSuggestions(), []);
    const view = forBot(learning.learningView)(profile.id);
    assert.equal(view.suggestions.length, expected === "memory_suggested" ? 1 : 0);
    assert.deepEqual(view.memorySuggestions, view.suggestions);
    if (expected === "memory_suggested") {
      const [suggestion] = view.suggestions;
      assert.equal(forBot(readMemory)(profile.id, "digest"), null);
      assert.equal(suggestion.project, "deliveries");
      assert.equal(suggestion.preview, preference.content);
      assert.deepEqual(bots.pendingChat(profile.id), []);
      saveConfig({ LEARNING: "off" });
      forBot(learning.suggestionFromDesktop)(profile.id, suggestion.id, "approve");
    }
    const saved = forBot(readMemory)(profile.id, "digest");
    if (expected === "memory_unchanged") return assert.equal(saved, null);
    assert.equal(saved.provenance, "inferred");
    assert.equal(saved.project, "deliveries");
    assert.equal(saved.content, preference.content);
  });
}

test("one review list has only this specialist's lessons and preserves application and project limits", () => {
  const profile = bot("Dispatch"), other = bot("Sales");
  const original = { ...memory("List deliveries by time."), project: "delivery", application: "calendar" };
  withBotKnowledge(profile.id, () => {
    saveMemory(original);
    const proposed = { ...memory("List deliveries by route.", "new-order"), replaces: original.name };
    const context = { inference: () => "suggest" };
    assert.ok(memorySaveTool({ ...proposed, project: "invoices" }, context).error);
    assert.deepEqual(listSuggestions(), []);
    assert.equal(memorySaveTool(proposed, context).action, "memory_suggested");
    bots.inferNotebook(profile.id, "Use the order form.", 0, context.inference);
    queueSuggestion({ kind: "skill", mode: "create", skill: { name: "schedule-digest", description: "Check deliveries.", steps: "Open the calendar." } });
    const { suggestions, memorySuggestions } = learning.learningView();
    assert.deepEqual(suggestions.map(item => item.kind), ["memory", "notebook", "skill"]);
    const [item] = memorySuggestions;
    assert.deepEqual(item, suggestions[0]);
    assert.deepEqual([item.project, item.application], ["delivery", "calendar"]);
    assert.equal(item.previous.content, original.content);
    learning.suggestionFromDesktop(item.id, "approve", null, item.revision);
    const replacement = readMemory(proposed.name);
    assert.equal(replacement.project, original.project);
    assert.equal(replacement.application, original.application);
    assert.equal(replacement.replaces, original.name);
    assert.equal(learning.learningView().suggestions.length, 2);
    saveMemory({ ...memory("Always ask.", "manual"), provenance: "user-explicit" });
    assert.match(memorySaveTool({ ...memory("Never ask.", "manual"), provenance: "user-explicit" }, context).error, /explicit/);
    assert.equal(readMemory("manual").content, "Always ask.");
    assert.equal(listSuggestions().length, 2);
  });
  assert.deepEqual(forBot(learning.learningView)(other.id).suggestions, []);
  assert.deepEqual(learning.learningView().suggestions, []);
});

test("concurrent chats refresh skills after binding and dispatch memory tools under their own owner", async () => {
  const a = bot("Research"), b = bot("Writing");
  saveMemory(memory("MainRecord"));
  skill("MainWorkflow");
  await Promise.all([a, b].map(async profile => {
    withBotKnowledge(profile.id, () => {
      saveMemory(memory(profile.name + "Record"));
      skill(profile.name + "Workflow");
    });
    const requests = [];
    const agent = fixture.quitAfter(createAgent(approvingUi(), { processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async messages => {
        requests.push(JSON.stringify(messages));
        return requests.length === 1 ? call("memory_save", memory(profile.name + "Result", "result")) : done();
      } }));
    await agent.start();
    agent.featureAction("bindBotChat", profile.id);
    await agent.submit("Please use daily-digest and remember the result.");
    assert.match(requests[0], new RegExp(profile.name + "Record"));
    assert.match(requests[0], new RegExp(profile.name + "Workflow"));
    assert.doesNotMatch(requests[0], /MainRecord|MainWorkflow/);
    assert.doesNotMatch(requests[0], profile === a ? /WritingRecord|WritingWorkflow/ : /ResearchRecord|ResearchWorkflow/);
    assert.equal(forBot(readMemory)(profile.id, "result").content, profile.name + "Result");
    await agent.quit();
  }));
  assert.equal(readMemory("result"), null);
});

test("the unattended runner loads the owning bot's library and keeps that owner when the task is removed", async () => {
  const a = bot("Research"), job = task(a);
  saveMemory(memory("MainRecord"));
  forBot(saveMemory)(a.id, memory("ResearchRecord"));
  forBot(skill)(a.id, "ResearchWorkflow");
  let prompt;
  const executeLlmCall = async messages => {
    if (prompt) return done();
    prompt = JSON.stringify(messages);
    return call("bot_notebook", { id: a.id, notebook: "Checked the latest digest." });
  };
  const result = await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...options, processHooks: false, executeLlmCall, loadCustomTools: async () => [] }),
  });
  assert.equal(result.outcome, "Finished");
  assert.match(prompt, /ResearchRecord/);
  assert.match(prompt, /daily-digest/);
  assert.doesNotMatch(prompt, /MainRecord/);
  removeJob(job.id);
  assert.equal(loadSession(result.sessionId).scheduledBot, a.id);
  assert.equal(forBot(searchSessions)(a.id, "digest").results[0].session_id, result.sessionId);
  assert.throws(() => readSessionExcerpt(result.sessionId), /No readable saved session/);
});

test("desktop fact creation keeps both scopes through edits and refuses private scope names", async () => {
  const a = bot("Accounting"), b = bot("Research");
  const save = forBot(saveMemoryFromDesktop);
  const create = { name: "billing", description: "Invoice prefix", type: "fact", content: "Invoice prefix is amber.",
    project: "north-star", application: "ledger", validThrough: "2099-03-12", create: true };
  for (const project of ["../another", "not a name", "sk-" + "x".repeat(32)]) {
    await assert.rejects(save(a.id, { ...create, project }), /Invalid or private memory scope/);
  }
  const [fact] = await save(a.id, create);
  const [edited] = await save(a.id, { ...create, content: "Invoice prefix is green.", create: false, revision: fact.revision,
    project: "another", application: "browser", validThrough: undefined });
  assert.deepEqual([edited.project, edited.application, edited.validThrough], ["north-star", "ledger", "2099-03-12"]);
  assert.deepEqual(forBot(memoriesView)(b.id), []);
  assert.deepEqual(forBot(memoriesView)(null), []);
});

test("pending instructions must belong to the viewing bot, even with a misplaced suggestion", () => {
  const a = bot("Accounts"), b = bot("Research");
  const other = withBotKnowledge(a.id, () => queueSuggestion({ kind: "notebook", botId: b.id,
    expectedNotebookRevision: 0, notebook: "Only the research bot can see this." }));
  assert.deepEqual(forBot(learning.learningView)(a.id).suggestions, []);
  assert.throws(() => forBot(learning.suggestionFromDesktop)(a.id, other.id, "approve"), /does not match/);
  assert.throws(() => forBot(learning.suggestionFromDesktop)(b.id, other.id, "approve"), /no longer pending/);
  assert.equal(bots.readNotebook(a.id), "");
  assert.equal(bots.readNotebook(b.id), "");
});

test("Gizmo's manual standing instructions have their own revision, history and undo without a specialist job", async () => {
  const { default: botsFeature } = await import("../src/features/bots.js");
  const { mainNotebook } = botsView();
  assert.equal(mainNotebook.notebookRevision, 0);
  const change = (text, revision) => botActionFromDesktop("main", "notebook", { text, revision });
  const first = (await change("Skip canceled rows.", 0)).mainNotebook;
  assert.equal(first.notebook, "Skip canceled rows.");
  await assert.rejects(change("Stale replacement", 0), /changed since/);
  await assert.rejects(change("Without a revision"), /Invalid notebook revision/);
  for (const action of ["run", "remove", "pause", "resume"]) {
    await assert.rejects(botActionFromDesktop("main", action), /no longer exists/);
  }
  assert.throws(() => bots.writeNotebook("main", "Not a specialist."), /[Bb]ot/);
  assert.ok((await botsFeature.handlers.bot_notebook({ id: "main", notebook: "Not a specialist." })).error);
  assert.throws(() => notebookHistoryView("main"), /no longer exists/);
  const second = (await change("Prefer reports by month.", first.notebookRevision)).mainNotebook;
  const [last, earlier] = notebookHistoryView(null);
  assert.deepEqual([last.text, earlier.text], [second.notebook, first.notebook]);
  const restored = await botActionFromDesktop("main", "restore-notebook-version", { version: earlier.version, revision: second.notebookRevision });
  assert.equal(restored.mainNotebook.notebook, first.notebook);
  const undone = await botActionFromDesktop("main", "restore-notebook", restored.mainNotebook.notebookRevision);
  assert.equal(undone.mainNotebook.notebook, second.notebook);
  assert.equal((await change("", undone.mainNotebook.notebookRevision)).mainNotebook.notebook, "");
  assert.deepEqual(bots.listBots(), []);
});

test("chats and scheduled tasks include only their own standing instructions, including Gizmo's", async () => {
  const specialist = bot("Accounting");
  const rule = "Prefer the midnight blue draft.";
  const specialRule = "Skip canceled rows.";
  await botActionFromDesktop("main", "notebook", { text: rule, revision: 0 });
  bots.writeNotebook(specialist.id, specialRule, { by: "user" });
  for (const owner of [null, specialist.id]) {
    const sent = [];
    const options = { processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async messages => { sent.push(JSON.stringify(messages)); return done(); } };
    const agent = fixture.quitAfter(createAgent(approvingUi(), options));
    await agent.start();
    if (owner) agent.featureAction("bindBotChat", owner);
    await agent.submit("Report the invoice prefix.");
    await agent.quit();
    const job = addJob({ name: "Report", botId: owner, schedule: "every 2h", prompt: "Report the invoice prefix." });
    const result = await runJobHere(job.id, { createAgent: (ui, dependencies) => createAgent(ui, { ...dependencies, ...options }) });
    assert.equal(result.outcome, "Finished");
    assert.equal(sent.length, 2);
    for (const prompt of sent) {
      assert.equal(prompt.includes(rule), !owner);
      assert.equal(prompt.includes(specialRule), Boolean(owner));
    }
  }
});

test("a fresh chat recalls a scoped fact only for the owning bot's matching request", async () => {
  const a = bot("Accounting"), b = bot("Writing");
  const exclusion = "For North Star Ledger, skip canceled rows.";
  bots.writeNotebook(a.id, exclusion, { by: "user" });
  const query = "Report the invoice prefix for North Star Ledger.";
  forBot(saveMemory)(a.id, { name: "billing", description: "Invoice prefix", content: "Invoice prefix is amber.",
    project: "north-star", application: "ledger" });
  for (const [owner, request, recall] of [[a, query, true], [a, "Report the invoice prefix.", false],
    [a, "What is the weather?", false], [b, query, false]]) {
    let sent;
    const agent = fixture.quitAfter(createAgent(approvingUi(), { processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async messages => { sent = JSON.stringify(messages); return done(); } }));
    await agent.start();
    agent.featureAction("bindBotChat", owner.id);
    await agent.submit(request);
    await agent.quit();
    assert.equal(sent.includes(exclusion), owner === a);
    assert.equal(sent.includes("Invoice prefix is amber."), recall);
  }
});

test("an ordinary mission or task looks up facts using only the assignment, never the notebook, profile or recent chat", async () => {
  const rule = "For North Star Ledger, skip canceled rows.";
  const owner = bot("Accounting");
  bots.writeNotebook(owner.id, rule, { by: "user" });
  bots.recordChatExchange(owner.id, { user: "North Star Ledger, use blue paper.", reply: "For this run only." });
  forBot(saveMemory)(owner.id, { name: "billing", description: "Invoice prefix", content: "Invoice prefix is amber.",
    project: "north-star", application: "ledger" });
  const run = async job => {
    const sent = [];
    const result = await runJobHere(job.id, {
      createAgent: (ui, options) => createAgent(ui, { ...options, processHooks: false, loadCustomTools: async () => [],
        executeLlmCall: async messages => { sent.push(JSON.stringify(messages)); return done(); } }),
    });
    assert.equal(result.outcome, "Finished");
    assert.ok(sent[0].includes(rule));
    return sent[0].includes("Invoice prefix is amber.");
  };
  assert.equal(await run(bots.updateBot(owner.id, { mission: "Report the invoice prefix." })), false);
  const relevant = "Report the invoice prefix for North Star Ledger.";
  assert.equal(await run(bots.updateBot(owner.id, { mission: relevant })), true);
  const namedTask = prompt => addJob({ name: "North Star Ledger", botId: owner.id, schedule: "every 2h", prompt });
  assert.equal(await run(namedTask("Report the invoice prefix.")), false);
  assert.equal(await run(namedTask(relevant)), true);
});

test("scheduled recall respects each owner's last day even for the same name and scope", async t => {
  const { memoryView } = await import("../src/memory.js");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2027, 2, 12, 23, 59).getTime() });
  const a = bot("Research"), b = bot("Writing");
  forBot(saveMemory)(a.id, { ...memory("TemporaryAddress"), valid_through: "2027-03-12" });
  forBot(saveMemory)(a.id, memory("KeepVan", "van"));
  forBot(saveMemory)(b.id, { ...memory("CurrentAddress"), valid_through: "2027-03-13" });
  const first = [a, b].map(owner => forBot(memoryView)(owner.id));
  assert.deepEqual(first.map(view => view.memories.length), [2, 1]);
  t.mock.timers.tick(120_000);
  for (const owner of [a, b]) {
    const sent = [];
    const result = await runJobHere(task(owner).id, {
      createAgent: (ui, options) => createAgent(ui, { ...options, processHooks: false, loadCustomTools: async () => [],
        executeLlmCall: async messages => { sent.push(JSON.stringify(messages)); return done(); } }),
    });
    assert.equal(result.outcome, "Finished");
    assert.match(sent[0], owner === a ? /KeepVan/ : /CurrentAddress/);
    assert.doesNotMatch(sent[0], owner === a ? /TemporaryAddress|CurrentAddress/ : /TemporaryAddress|KeepVan/);
  }
  assert.equal(forBot(memoriesView)(a.id).find(item => item.name === "digest").expired, true);
  assert.equal(forBot(memoriesView)(b.id)[0].expired, false);
});

test("file tools can open a long skill from their own library but cannot bypass recall through the data folder", async () => {
  const { boundedSearchFilesTool } = await import("../src/search-worker.js");
  const a = bot("Research"), b = bot("Writing");
  skill("MainWorkflow");
  forBot(skill)(a.id, "ResearchWorkflow");
  forBot(skill)(b.id, "WritingWorkflow");
  const own = forBot(readSkillFile)(a.id, "daily-digest").path;
  const other = forBot(readSkillFile)(b.id, "daily-digest").path;
  const main = readSkillFile("daily-digest").path;
  const record = forBot(saveMemory)(a.id, memory("Research")).path;
  assert.equal(isPrivateConfigFile(own), true);
  assert.equal(isPrivateConfigFile(main), false);
  await withBotKnowledge(a.id, async () => {
    assert.equal(isPrivateConfigFile(own), false);
    for (const file of [main, other, record, join(CONFIG_DIR, "index", "sessions.json"), join(MEMORY_DIR, "digest.md")]) {
      assert.equal(isPrivateConfigFile(file), true);
    }
    assert.throws(() => knowledgeFile(own + "/../../../../memory/digest.md"), /Invalid bot library path/);
    assert.equal((await boundedSearchFilesTool({ path: own, pattern: "ResearchWorkflow" })).matches.length, 1);
    const denied = await boundedSearchFilesTool({ path: other, pattern: "WritingWorkflow" });
    assert.match(denied.error, /private/);
  });
});

test("deletion keeps saved conversations, rejects late writes and does not follow linked bot folders", async () => {
  const a = bot("Research"), b = bot("Writing");
  const saved = saveSession({ ...transcript("Research chat"), botChat: a.id });
  const root = knowledgeRoot(a.id);
  const original = forBot(saveMemory)(b.id, memory("Writing"));
  forBot(skill)(a.id, "ResearchWorkflow");
  const gate = Promise.withResolvers();
  const late = withBotKnowledge(a.id, async () => {
    await gate.promise;
    assert.deepEqual(readUserSkills(), []);
    assert.throws(() => skill("Too late."), /bot is unavailable/);
    assert.throws(() => saveMemory(memory("Too late.")), /storage failed/);
  });
  const link = (source, dest) => symlinkSync(source, dest, process.platform === "win32" ? "junction" : "dir");
  link(knowledgeFolders(b.id).memory, join(root, "memory"));
  assert.throws(() => forBot(memoriesView)(a.id), /regular library folder/);
  await bots.deleteBotAsync(a.id);
  gate.resolve();
  await late;
  assert.equal(existsSync(root), false);
  assert.equal(loadSession(saved.id).botChat, a.id);
  assert.throws(() => readSessionExcerpt(saved.id), /No readable/);
  assert.throws(() => forBot(skillsView)(a.id), /unavailable/);
  const c = bot("Planning");
  link(knowledgeRoot(b.id), knowledgeRoot(c.id));
  assert.throws(() => forBot(skillsView)(c.id), /regular library folder/);
  bots.deleteBot(c.id);
  assert.equal(existsSync(knowledgeRoot(c.id)), false);
  assert.match(readFileSync(original.path, "utf8"), /Writing/);
});

test("the original Gizmo library never follows a folder link into another bot", () => {
  const a = bot("Research");
  withBotKnowledge(a.id, () => {
    saveMemory(memory("Private research"));
    skill("Review the private report.");
    markCurated();
  });
  const source = knowledgeFolders(a.id), original = knowledgeFolders(null);
  for (const key of ["memory", "skills", "learning"]) {
    removeTree(original[key]);
    symlinkSync(source[key], original[key], process.platform === "win32" ? "junction" : "dir");
  }
  assert.deepEqual(listMemories(), []);
  assert.deepEqual(readUserSkills(), []);
  assert.equal(lastCurated(), 0);
  assert.throws(() => saveMemory(memory("New", "other")), /storage failed|regular library folder/);
  assert.throws(() => skill("New"), /regular library folder/);
  assert.throws(() => markCurated(), /regular library folder/);
  assert.throws(() => forBot(takeReflectionSlot)(a.id, 4), /regular library folder/);
  assert.throws(() => desktopFolder("memory"), /regular library folder/);
  assert.throws(() => desktopFolder("skills"), /regular library folder/);
  assert.equal(forBot(readMemory)(a.id, "digest").content, "Private research");
  assert.equal(forBot(listMemories)(a.id).length, 1);
});

test("skill history ignores a nested folder link even when the library itself is intact", async () => {
  const { historyVersions } = await import("../src/learning/skill-store.js");
  const a = bot("Research");
  forBot(skill)(a.id, "Private original");
  forBot(skill)(a.id, "Private update", "update");
  const history = join(SKILLS_DIR, ".history");
  mkdirSync(history, { recursive: true });
  symlinkSync(join(knowledgeFolders(a.id).skills, ".history", "daily-digest"), join(history, "daily-digest"),
    process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(historyVersions("daily-digest"), []);
  assert.deepEqual(forBot(historyVersions)(a.id, "daily-digest"), [1]);
});

test("hard-linked skills or backups cannot supply a different bot's text", () => {
  const a = bot("Research"), b = bot("Writing");
  const original = forBot(saveMemory)(b.id, memory("Writing"));
  const folder = knowledgeFolders(a.id).skills;
  mkdirSync(folder, { recursive: true });
  linkSync(original.path, join(folder, "linked.md"));
  assert.deepEqual(forBot(readUserSkills)(a.id), []);
  mkdirSync(SKILLS_DIR, { recursive: true });
  linkSync(original.path, join(SKILLS_DIR, "linked.md"));
  assert.deepEqual(readUserSkills(), []);
  const alias = join(fixture.workspace, "linked.txt");
  linkSync(original.path, alias);
  assert.equal(isPrivateConfigFile(alias), true);
  assert.equal(forBot(isPrivateConfigFile)(a.id, alias), true);
  linkSync(original.path, join(folder, "daily-digest.md.bak"));
  assert.throws(() => forBot(skill)(a.id, "Bad backup"), /regular library file/);
  bots.deleteBot(a.id);
  removeTree(alias);
  removeTree(join(SKILLS_DIR, "linked.md"));
  assert.equal(forBot(readMemory)(b.id, "digest").content, "Writing");
});

test("moving to another computer carries the same bot ids, workflows, memories and custom avatars", async () => {
  const { dataDir } = await import("../src/data-dir.js");
  const { exportData, importData } = await import("../src/data-transfer.js");
  const { createPreferences, PREFERENCES_PATH } = await import("../src/desktop/preferences.js");
  const { shapeSettings } = await import("../src/desktop/renderer/bot-shape.js");
  const profile = bot("Research");
  const chosen = { main: { shape: 4, color: 2 }, [profile.id]: { shape: { ...shapeSettings(1), width: 115 }, color: "#47bd57" } };
  const prefs = createPreferences();
  await prefs.ensure();
  await prefs.set({ botLooks: chosen, animateBots: false, pinnedBots: [profile.id, "main"] });
  saveMemory(memory("Original"));
  withBotKnowledge(profile.id, () => {
    saveMemory(memory("Research"));
    skill("Initial instructions.");
    skill("Updated instructions.", "update");
    queueSuggestion({ kind: "memory", memory: memory("Pending") });
  });
  const transfer = join(fixture.root, "portable");
  const home = join(fixture.root, "second-machine");
  exportData(transfer, { home: fixture.home });
  importData(transfer, { home });
  const target = dataDir({ home });
  const library = join(target, "bots", profile.id);
  const read = (...parts) => readFileSync(join(...parts), "utf8");
  assert.equal(JSON.parse(read(target, "schedule.json")).jobs[0].id, profile.id);
  assert.match(read(target, "memory", "digest.md"), /Original/);
  assert.match(read(library, "memory", "digest.md"), /Research/);
  assert.match(read(library, "skills", "daily-digest.md"), /Updated instructions/);
  assert.match(read(library, "skills", ".history", "daily-digest", "1.md"), /Initial instructions/);
  assert.match(read(library, "learning", "suggestions.json"), /Pending/);
  const restored = createPreferences({ path: join(target, basename(PREFERENCES_PATH)) }).read();
  assert.deepEqual(restored.botLooks, chosen);
  assert.deepEqual(restored.pinnedBots, [profile.id, "main"]);
  assert.equal(restored.animateBots, false);
});
