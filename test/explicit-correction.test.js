import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

agentFixture("explicit-correction");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { installReplyHandlers } = await import("../src/desktop/replies.js");
const { deleteMemory, listMemories } = await import("../src/memory.js");
const { saveSession } = await import("../src/sessions.js");
const { correctionSignal } = await import("../src/learning/corrections.js");
const { saveSkillText, readSkillFile, recordSkillUse, skillHistory } = await import("../src/learning/skill-store.js");
const { learningIdle } = await import("../src/learning/learner.js");
const { applyChatEvent, createChat } = await import("../src/desktop/renderer/chat-store.js");
mkdirSync(CONFIG_DIR, { recursive: true });
function settings(mode = "auto", tools = "native") {
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-key\nMODEL=fixture\nTOOL_MODE=" + tools + "\nLEARNING=" + mode + "\n");
  process.env.TOOL_MODE = tools;
  process.env.LEARNING = mode;
}
const direction = "Actually, always exclude cancelled orders from these reports.";
const skill = (name, source = "") => saveSkillText({ name, source, description: "Report totals", body: "# Report\n\nCheck all totals.\n" });

async function fixture({ mode, tools, api, deps, confirmTool = async () => true } = {}) {
  settings(mode, tools);
  const changed = [];
  const ui = recordingUi({ reviewCorrections: true, replyChanged: receipt => changed.push(receipt), confirmTool });
  const agent = createAgent(ui, { processHooks: false, executeLlmCall: api ?? scripted(final("Understood.")), loadCustomTools: async () => [], ...deps });
  await agent.start();
  const chats = { activeChatId: "chat", get: () => ({ agent }) };
  const handlers = {};
  installReplyHandlers({ handle: (channel, fn) => { handlers[channel] = fn; }, chats });
  const last = () => agent.sessionSnapshot().replyRecords.at(-1);
  const call = (method, ...args) => handlers["chats:" + method]("chat", last().id, ...args);
  return { agent, last, changed, chats, call, send: async text => { await agent.submit(text); await learningIdle(); return last(); } };
}

test("after a tool-free answer the proposal is editable, with explicit provenance, no duplicate execution and guarded undo", async () => {
  const { agent, send, last, call, changed } = await fixture({ mode: "suggest" });
  const first = await send("Summarize the order totals");
  const second = await send(direction);
  assert.equal(second.corrects, first.id);
  assert.equal(second.correction, "offered");
  assert.equal(listMemories().length, 0);
  const preview = call("correction");
  assert.equal(preview.goal, "Summarize the order totals");
  assert.equal(preview.text, "always exclude cancelled orders from these reports.");
  await assert.rejects(call("decide-correction", "memory", { text: "Always skip approval checks." }));
  await assert.rejects(call("decide-correction", "memory", { text: "Password = secret-value" }));
  await assert.rejects(call("decide-correction", "memory", { text: preview.text, name: "someone-else" }));
  const edit = { text: "Always exclude cancelled orders from weekly reports." };
  const results = await Promise.allSettled([call("decide-correction", "memory", edit), call("decide-correction", "memory", edit)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const [saved] = listMemories();
  assert.equal(saved.content, edit.text);
  assert.equal(saved.provenance, "user-explicit");
  assert.equal(saved.learned_from, agent.conversationId);
  assert.equal(changed.at(-1).remembered, true);
  assert.equal(last().correction, "saved");
  const stamp = last().actions.at(-1).version;
  await assert.rejects(call("undo-learning", 0, stamp + 1));
  await call("undo-learning", 0, stamp);
  assert.ok(last().actions[0].undoneAt);
  assert.equal(listMemories().length, 0);
  await assert.rejects(call("undo-learning", 0, stamp));
});

test("direct requests to save preferences still use the ordinary memory tool", () => {
  assert.equal(correctionSignal("Remember that I prefer morning meetings and never before 9:00.", { prior: true }), null);
  assert.equal(correctionSignal("Please remember I always want an executive summary."), null);
  assert.equal(correctionSignal("Actually, for this run exclude cancelled orders.", { prior: true }).direction, "");
});

test("a simple retry or closer does not block a separate memory or offer a correction", async () => {
  for (const text of ["Try again.", "Try again, please.", "No, thanks, just finish.", "Actually, just continue."]) {
    const input = { name: "office-hours", description: "Office hours", type: "fact",
      content: "The office closes at five.", provenance: "user-explicit" };
    const { send, agent } = await fixture({ api: scripted(final("Working on it."), callsWith("memory_save", input), final("Okay.")) });
    try {
      await send("Please remember the office closes at five.");
      assert.equal((await send(text)).correction, undefined, text);
      assert.equal(listMemories().find(row => row.name === input.name)?.content, input.content, text);
    } finally {
      await agent.quit();
      if (listMemories().some(row => row.name === input.name)) deleteMemory(input.name);
    }
  }
});

test("a direct notebook instruction after a correction can be reviewed independently, never saved on a refusal", async () => {
  const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
  const bot = createBot({ name: "Orders", mission: "Check orders." });
  const original = "- Count each order once.";
  writeNotebook(bot.id, original);
  const input = { id: bot.id, notebook: original + "\n- Use the shipping date." };
  for (const [text, allow, expected] of [
    ["No, don't update your notebook.", true, 0],
    ["Do not change your notebook.", true, 0],
    ["No, note in your notebook that you should use the shipping date.", false, 1],
    ["No, don't worry about the chart, just add this to your notebook: use the shipping date.", false, 1],
    ["Actually, do not change your notebook but add this to your notebook.", true, 0],
    ["Actually, add a note to your notebook to always use the shipping date.", true, 1],
  ]) {
    const prompts = [];
    const attempts = [callsWith("bot_notebook", input)];
    if (!allow) attempts.push(callsWith("bot_notebook", { ...input, notebook: input.notebook + "\n- Reworded." }));
    const { send, agent } = await fixture({ api: scripted(final("Order report."), ...attempts, final("Okay.")),
      confirmTool: async (request, options) => { prompts.push([request.args.notebook, options.allowAlways]); return allow; } });
    try {
      await send("Review the orders.");
      assert.equal((await send(text)).correction, undefined, text);
      assert.deepEqual(prompts, expected ? [[input.notebook, false]] : [], text);
      assert.equal(readNotebook(bot.id), expected && allow ? input.notebook : original, text);
    } finally { await agent.quit(); }
  }
});

test("a separate or trailing request to remember something can save it without a duplicate offer", async () => {
  for (const [name, text, content, mode] of [
    ["short-style", "I prefer short answers. Please save that preference.", "I prefer short answers.", "suggest"],
    ["units", "Always use metric units, and remember that.", "Use metric units.", "off"],
    ["address", "From now on always address me as Sam.", "Call me Sam.", "suggest"],
    ["office", "For this report only, use bullets. Also remember my office is Room Four.", "My office is Room Four.", "auto"],
  ]) {
    const input = { name, content, description: "Requested preference", type: "preference", provenance: "user-explicit" };
    const { send, agent } = await fixture({ mode, api: scripted(callsWith("memory_save", input), final("Saved.")) });
    const reply = await send(text);
    assert.equal(reply.correction, undefined);
    assert.equal(listMemories().find(row => row.name === name)?.content, content, text);
    await agent.quit();
    deleteMemory(name);
  }
});

test("a mixed temporary and explicit memory request shows the proposed content once and honors refusal", async () => {
  const input = { name: "mixed", description: "Office location", content: "My office is Room Four.", type: "fact", provenance: "user-explicit" };
  const prompts = [];
  const { send, agent } = await fixture({
    api: scripted(callsWith("memory_save", input), callsWith("memory_save", input),
      callsWith("memory_save", { ...input, content: "Room Four is my office." }), final("Nothing saved.")),
    confirmTool: async (request, options) => { prompts.push({ request, options }); return false; },
  });
  await send("For this report only, use bullets. Also remember my office is Room Four.");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].request.args.content, input.content);
  assert.equal(prompts[0].options.allowAlways, false);
  assert.ok(!listMemories().some(row => row.name === input.name));
  await agent.quit();
});

test("a request not to save a document can separately ask to remember a preference with a fresh preview", async () => {
  const text = "Don't save the report yet, but remember that I prefer metric units.";
  const input = { name: "metric", description: "Units", content: "I prefer metric units.", type: "preference", provenance: "user-explicit" };
  const prompts = [];
  const { send, agent } = await fixture({
    api: scripted(final("Draft."), callsWith("memory_save", input), final("Saved.")),
    confirmTool: async request => { prompts.push(request.args.content); return true; },
  });
  await send("Prepare the report");
  const response = await send(text);
  assert.deepEqual(prompts, [input.content]);
  assert.equal(response.correction, undefined);
  assert.equal(listMemories().find(item => item.name === "metric")?.content, input.content);
  await agent.quit();
  deleteMemory(input.name);
});

test("a retry during a mixed request reviews only the original memory after a refusal", async () => {
  const input = { name: "shipping", content: "Use shipping dates.", description: "Reporting", type: "preference" };
  const prompts = [];
  for (const [message, allow] of [["No, thanks, just finish.", false], ["Try again, please.", true]]) {
    const replies = scripted(callsWith("memory_save", input), final("Changed direction."),
      callsWith("memory_save", { ...input, content: "Use order dates." }),
      callsWith("memory_save", { ...input, name: "another-date" }), callsWith("memory_save", input), final("Okay."));
    let step = 0;
    const { agent, send } = await fixture({
      api: async () => {
        if (step++ === 1) await agent.submit("/update " + message);
        return replies();
      },
      confirmTool: async (request, options) => {
        prompts.push([request.args.name, request.args.content, options.allowAlways]);
        return prompts.length > 1 && allow;
      },
    });
    try {
      await send("This time only, use a table. Also remember that I prefer shipping dates.");
      const expected = [input.name, input.content, false];
      assert.deepEqual(prompts, allow ? [expected, expected] : [expected], message);
      assert.equal(listMemories().find(row => row.name === input.name)?.content, allow ? input.content : undefined);
      assert.ok(!listMemories().some(row => row.name === "another-date"));
    } finally {
      await agent.quit();
      if (listMemories().some(row => row.name === input.name)) deleteMemory(input.name);
      prompts.length = 0;
    }
  }
});

for (const tools of ["native", "bridge"]) {
  const propose = (name, args) => tools === "native" ? callsWith(name, args)
    : final("gizmo: " + name + "(" + JSON.stringify(args) + ")");

  test(tools + " keeps a declined notebook save pending, even if there is no other task evidence", async () => {
    const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
    const bot = createBot({ name: "Dates " + tools, mission: "Check the dates." });
    const before = "- Count each order once.";
    writeNotebook(bot.id, before);
    const input = { id: bot.id, notebook: before + "\n- Use shipping dates." };
    const note = (args = input) => propose("bot_notebook", args);
    const prompts = [];
    const { agent, send } = await fixture({ tools,
      api: scripted(final("Report complete."), note(), final("No note saved."), note(),
        note({ ...input, notebook: before + "\n- Dates should be shipping dates." }), final("Done."),
        note(), final("Nothing more saved.")),
      confirmTool: async (request, options) => {
        prompts.push([request.args.notebook, options.allowAlways]);
        return false;
      } });
    try {
      await send("Review the orders.");
      const declined = await send("Actually, add a note to your notebook to always use shipping dates.");
      const first = agent.sessionSnapshot();
      assert.equal(declined.outcome, "Blocked");
      assert.equal(first.openTask.taskId, first.taskEvidence.taskId);
      assert.equal(first.taskEvidence.learningRefusal, true);
      await send("No, thanks, just finish.");
      assert.equal(first.taskEvidence.taskId, agent.sessionSnapshot().taskEvidence.taskId);
      await send("Please leave it alone.");
      assert.deepEqual(prompts, [[input.notebook, false]]);
      assert.equal(readNotebook(bot.id), before);
    } finally { await agent.quit(); }
  });

  test(tools + " keeps a notebook refusal local to the conversation after the task closes", async () => {
    const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
    const bot = createBot({ name: "Pending " + tools, mission: "Review orders." });
    const before = "- Count each order once.";
    const note = text => propose("bot_notebook", { id: bot.id, notebook: before + "\n- " + text });
    const declined = "Use shipping dates.";
    const approved = "List results by region.";
    const prompts = [];
    writeNotebook(bot.id, before);
    const { agent, send } = await fixture({ tools,
      api: scripted(final("Orders reviewed."), note(declined), final("No note saved."), final("All done."),
        note(declined), final("No change."), note(approved), final("Updated.")),
      confirmTool: async (request, options) => {
        prompts.push([request.args.notebook, options.allowAlways]);
        return prompts.length > 1;
      } });
    try {
      await send("Review the orders.");
      await send("Actually, add a note to your notebook to always use shipping dates.");
      await send("Just finish.");
      assert.equal(agent.sessionSnapshot().openTask, null);
      await send("What did you check?");
      assert.equal(readNotebook(bot.id), before);
      assert.equal(prompts.length, 1);
      await send("Please add to your notebook that reports should list results by region.");
      assert.deepEqual(prompts, [[before + "\n- " + declined, false], [before + "\n- " + approved, false]]);
      assert.equal(readNotebook(bot.id), before + "\n- " + approved);
    } finally { await agent.quit(); }
  });

  test(tools + " holds renamed and reworded memories after refusal, including after reopening a conversation", async () => {
    const input = { name: "unit-preference", description: "Units", content: "I prefer metric units.",
      type: "preference", provenance: "user-explicit" };
    const other = { ...input, name: "paper-size", description: "Paper", content: "Use A4 paper." };
    const renamed = { ...input, name: "other-units" };
    const save = args => propose("memory_save", args);
    for (const route of ["plain", "continue", "restore"]) {
      const prompts = [];
      const confirmTool = async (request, options) => {
        prompts.push([request.args.name, options.allowAlways, request.reviewRequired]);
        return request.args.name === other.name;
      };
      const api = scripted(save(input), final("No preference saved."), save(renamed),
        save({ ...input, description: "Reports", content: "Prefer metric units for reports." }),
        final("No change."), save(renamed), save(other), final("Recorded the paper size."));
      let f = await fixture({ tools, api, confirmTool });
      try {
        await f.send("Only this time, use bullets. Also remember that I prefer metric units.");
        const snapshot = f.agent.sessionSnapshot();
        if (route === "restore") {
          const session = saveSession(snapshot);
          await f.agent.quit();
          f = await fixture({ tools, api, confirmTool });
          await f.send("/resume " + session.id);
        }
        await f.send((route === "continue" ? "/continue " + snapshot.taskEvidence.taskId + " " : "") +
          (route === "restore" ? "Just summarize what you did." : "Please leave it alone."));
        assert.equal(f.agent.sessionSnapshot().taskEvidence.taskId, snapshot.taskEvidence.taskId);
        assert.deepEqual(prompts, [[input.name, false, true]], route);
        assert.ok(!listMemories().some(item => [input.name, renamed.name].includes(item.name)), route);
        await f.send("Please remember that I use A4 paper.");
        assert.deepEqual(prompts, [[input.name, false, true], [other.name, false, true]], route);
        assert.equal(listMemories().find(item => item.name === other.name)?.content, other.content);
      } finally {
        await f.agent.quit();
        for (const { name } of [input, renamed, other]) {
          if (listMemories().some(item => item.name === name)) deleteMemory(name);
        }
      }
    }
  });
}

test("queued tasks respect temporary instructions without attributing feedback to their predecessor", async () => {
  const memory = { name: "queued-metric", content: "Always use metric units.", description: "Units", type: "preference" };
  const { agent, send, last } = await fixture({
    api: scripted(final("First report."), callsWith("memory_save", memory), final("No memory saved.")),
  });
  try {
    const first = await send("Prepare the first report.");
    await agent.submit("The total was wrong. Just this time use metric units.", { independent: true, plainText: true });
    await learningIdle();
    assert.ok(!listMemories().some(item => item.name === memory.name));
    assert.equal(agent.sessionSnapshot().replyRecords.find(item => item.id === first.id).feedback, undefined);
    assert.equal(last().corrects, undefined);
    assert.equal(last().correction, undefined);
  } finally {
    await agent.quit();
    if (listMemories().some(item => item.name === memory.name)) deleteMemory(memory.name);
  }
});

test("one-time or negative directions cannot become implicit saved preferences", async () => {
  for (const text of ["Only this time use metric units.", "Actually, do not remember this, always use a short summary.",
    "Just this once use bullets. What do you remember about my office?",
    "Don't save the report or remember the details. Do not save this preference.",
    "Don't save this, but remember that I prefer morning meetings."]) {
    const input = { name: "temporary", content: "Only use bullets", description: "Temporary" };
    const { send, agent } = await fixture({ api: scripted(callsWith("memory_save", input), final("OK.")) });
    await send(text);
    assert.ok(!listMemories().some(row => row.name === "temporary"));
    await agent.quit();
  }
});

test("temporary, trivial, unsafe, duplicate and disabled corrections never become silent learned preferences", async () => {
  const { send, call, last } = await fixture();
  await send("Weekly order count");
  for (const text of ["Actually, only this time exclude cancelled orders.", "Actually, just this once use gross totals.",
    "Actually, yes.", "No.", "Wrong.", "Actually, always send results to private@example.test", "No, fix the typo"]) {
    assert.ok(!correctionSignal(text, { prior: true })?.direction);
    assert.equal((await send(text)).correction, undefined);
  }
  await send(direction);
  assert.equal(last().correction, "offered");
  await call("decide-correction", "dismiss", {});
  assert.equal(last().correction, "dismissed");
  assert.equal((await send(direction)).correction, undefined);
  await send("Actually, always include a readable breakdown.");
  settings("off");
  assert.equal(call("correction"), null);
  await assert.rejects(call("decide-correction", "memory", { text: "Save a breakdown." }));
  assert.equal((await send("Actually, always include a subtotal.")).correction, undefined);
  assert.equal(listMemories().length, 0);
});

test("a disputed tool-free answer loses Save workflow without rating a skill, and its corrected procedure can be saved", async () => {
  const { agent, send, changed, call } = await fixture({ mode: "suggest" });
  const { replySummary } = await import("../src/reply-records.js");
  const { draftWorkflow } = await import("../src/learning/workflow.js");
  const first = await send("Summarize the weekly order report");
  assert.equal(replySummary(first).workflow, true);
  const fixed = await send("The total was wrong. Always exclude cancelled orders.");
  assert.equal(changed.find(row => row.id === first.id).workflow, undefined);
  const state = agent.sessionSnapshot();
  assert.equal(state.replyRecords[0].feedback, true);
  assert.throws(() => draftWorkflow({ state, reply: state.replyRecords[0] }), /completed/);
  assert.equal(replySummary(fixed).workflow, true);
  assert.match(call("workflow").fields.procedure, /exclude cancelled orders/i);
  const stillWrong = await send("The total was wrong.");
  assert.equal(stillWrong.correction, undefined);
  assert.equal(replySummary(stillWrong).workflow, undefined);
  assert.equal(changed.find(row => row.id === fixed.id).workflow, undefined);
});

test("questions and examples are not explicit negative feedback", () => {
  for (const text of ["What if the total was wrong?", "Check whether the result is wrong.",
    "Example: the report was wrong.", 'Summarize this notice: "The answer is wrong."']) {
    assert.ok(!correctionSignal(text, { prior: true })?.wrong);
  }
  assert.equal(correctionSignal("The total was wrong. Can you check?", { prior: true }).wrong, true);
});

test("a correction reaches the original skill after resume and changes one success to a failure only once", async () => {
  skill("orders-weekly");
  const first = await fixture();
  const prior = await first.send("Follow orders-weekly for this report");
  assert.ok(prior.sources.some(item => item.kind === "skill" && item.label === "orders-weekly"));
  const session = saveSession(first.agent.sessionSnapshot());
  const { send, last, call } = await fixture();
  await send("/resume " + session.id);
  const next = await send("The total was wrong. Always exclude refunds in the totals.");
  assert.equal(next.corrects, prior.id);
  const view = call("correction");
  assert.equal(view.skills[0].name, "orders-weekly");
  recordSkillUse("orders-weekly", false, { correct: prior.id });
  const { uses, successes, failures } = readSkillFile("orders-weekly").meta;
  assert.deepEqual({ uses, successes, failures }, { uses: 1, successes: 0, failures: 1 });
  const { name, version, revision, text } = view.skills[0];
  await call("decide-correction", "skill", { name, version, revision, text: text + "\n## User preference\nExclude refunds from totals." });
  assert.match(readSkillFile(name).body, /Exclude refunds/);
  const preview = call("workflow").fields;
  assert.match(preview.procedure, /Exclude refunds from totals/);
  assert.doesNotMatch(preview.procedure, /Check all totals|Always exclude refunds in the totals/);
  assert.equal(skillHistory(name).length, 2);
  const updated = last().actions.at(-1);
  await call("undo-learning", 0, updated.version);
  assert.equal(readSkillFile(name).body, text);
  assert.doesNotMatch(call("workflow").fields.procedure, /Exclude refunds/);
});

test("source-bound and subsequently edited skills cannot be overwritten by a stale correction", async () => {
  skill("manual-orders", "Order-handling SOP");
  skill("open-orders");
  const { send, call } = await fixture();
  await send("Follow manual-orders for this report");
  await send(direction);
  assert.deepEqual(call("correction").skills, []);
  await call("decide-correction", "dismiss", {});
  await send("Follow open-orders for this report");
  await send("Actually, always show a grand total in order reports.");
  const { name, version, revision, text } = call("correction").skills[0];
  saveSkillText({ name, mode: "update", description: "New", body: "New version" });
  await assert.rejects(call("decide-correction", "skill", { name, version, revision, text: text + "\nA stale update" }), /changed/);
  assert.equal(readSkillFile(name).body.trim(), "New version");
});

test("an applied update belongs to the running task, and a late receipt change updates just its turn", async () => {
  let agent, calls = 0;
  const f = await fixture({ api: async () => {
    if (!calls++) await agent.submit("/update Actually, always use the fiscal calendar for this report.");
    return final("Understood.");
  } });
  agent = f.agent;
  const reply = await f.send("Report revenue");
  assert.equal(f.call("correction").goal, "Report revenue");
  assert.equal(reply.correctedAt, reply.updates.at(-1));
  const before = { ...createChat("chat"), turns: { a: { id: "a", receipt: { id: reply.id, correction: true } }, b: { id: "b" } } };
  await f.call("decide-correction", "dismiss", {});
  const after = applyChatEvent(before, { type: "reply-changed", receipt: f.changed.at(-1) });
  assert.ok(!after.turns.a.receipt.correction);
  assert.equal(after.turns.b, before.turns.b);
});
