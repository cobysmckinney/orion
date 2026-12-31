import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

agentFixture("explicit-correction");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { installReplyHandlers } = await import("../src/desktop/replies.js");
const { deleteMemory, listMemories } = await import("../src/memory.js");
const { saveSession } = await import("../src/sessions.js");
const { MAX_REPLIES } = await import("../src/reply-records.js");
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

async function fixture({ mode, tools, api, deps, readPolicy, setPlan, confirmTool = async () => true } = {}) {
  settings(mode, tools);
  const changed = [];
  const ui = recordingUi({ reviewCorrections: true, replyChanged: receipt => changed.push(receipt), confirmTool, ...(setPlan && { setPlan }) });
  const agent = createAgent(ui, { processHooks: false, executeLlmCall: api ?? scripted(final("Understood.")), loadCustomTools: async () => [], ...deps });
  await agent.start();
  const chats = { activeChatId: "chat", get: () => ({ agent }) };
  const handlers = {};
  installReplyHandlers({ handle: (channel, fn) => { handlers[channel] = fn; }, chats, readPolicy });
  const last = () => agent.sessionSnapshot().replyRecords.at(-1);
  const call = (method, ...args) => handlers["chats:" + method]("chat", last().id, ...args);
  return { agent, last, changed, chats, call, send: async text => { await agent.submit(text); await learningIdle(); return last(); } };
}

test("a deliberate correction cannot override a machine restriction on saving preferences (#1346)", async () => {
  const { send, call } = await fixture({ mode: "suggest", readPolicy: () => ({ disabledTools: ["memory_save"] }) });
  await send("Summarize deliveries.");
  await send(direction);
  const text = call("correction").text;
  await assert.rejects(call("decide-correction", "memory", { text }), /administrator/);
  assert.deepEqual(listMemories(), []);
});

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
  assert.deepEqual(agent.sessionSnapshot().knowledgeHolds, [], "approving the inline proposal lifts its hold");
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
  assert.equal(call("reply").learningPaused, true);
  assert.equal(call("reply").knowledgeHolds, undefined);
  assert.equal(listMemories().length, 0);
  await assert.rejects(call("undo-learning", 0, stamp));
});

test("direct requests to save preferences still use the ordinary memory tool", () => {
  assert.equal(correctionSignal("Remember that I prefer morning meetings and never before 9:00.", { prior: true }), null);
  assert.equal(correctionSignal("Please remember I always want an executive summary."), null);
  assert.equal(correctionSignal("Actually, for this run exclude cancelled orders.", { prior: true }).direction, "");
  assert.ok(correctionSignal("/reports/orders.csv — just this time, use the shipping date.", { update: true }).private);
  assert.equal(correctionSignal("Why don’t I remember the file name?", { prior: true }), null);
});

test("a pause in the work or a fact about storage does not cancel a separate save", () => {
  const recent = { pendingSave: true, prior: true };
  for (const message of ["Start the server and wait.", "Open the log and pause.", "Run the checks, then stop.",
    "If the build fails, stop.", "Wait, please show the chart.", "Stop the service and ignore the warnings."]) {
    assert.equal(correctionSignal(message, recent), null, message);
  }
  for (const message of ["Wait, from now on always use column C instead.", "Wait, that total is wrong. Always include refunds.",
    "Always export the report without saving a local copy."]) {
    assert.ok(correctionSignal(message, recent)?.direction, message);
  }
  for (const message of ["Wait.", "On second thought, please wait.", "Actually, stop.", "Stop that save.",
    "Remember that I avoid storing food in the server room. Actually, avoid saving this preference."]) {
    assert.equal(correctionSignal(message, recent)?.direction, "", message);
  }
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
    ["No, don't update your standing instructions.", true, 0],
    ["No, leave your standing instructions unchanged.", true, 0],
    ["No, add this to your standing instructions. Use the shipping date.", false, 1],
    ["Do not change your notebook.", true, 0],
    ["No, note in your notebook that you should use the shipping date.", false, 1],
    ["No, don't worry about the chart, just add this to your notebook: use the shipping date.", false, 1],
    ["Actually, do not change your notebook but add this to your notebook.", true, 0],
    ["No, leave the chart alone and add this to your notebook: use the shipping date.", false, 1],
    ["No, add this to your notebook and leave the chart alone.", false, 1],
    ["No, leave the notebook alone and add this to your notebook.", true, 0],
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

test("asking about recall, order dates or notebook prices does not pause learning", async () => {
  const { agent, send } = await fixture();
  try {
    for (const message of ["Which orders arrived today only?", "I don't remember the folder name.",
      "Forget that, show me the totals instead.", "Compare notebook prices without shipping."]) {
      await send(message);
      assert.deepEqual(agent.sessionSnapshot().knowledgeHolds, [], message);
    }
  } finally { await agent.quit(); }
});

for (const tools of ["native", "bridge"]) {
  const propose = (name, args) => tools === "native" ? callsWith(name, args)
    : final("gizmo: " + name + "(" + JSON.stringify(args) + ")");

  test(tools + " requires a fresh decision for a direct edit of a skill learned from a source", async () => {
    for (const allow of [false, true]) {
      const name = "source-orders-" + tools + "-" + (allow ? "yes" : "no");
      skill(name, "private-local-instructions");
      const { editSkill } = await import("../src/learning/skill-edit.js");
      const before = readSkillFile(name);
      const content = before.body.replace("Check all totals.", "Check all totals, including refunds.");
      assert.throws(() => editSkill({ name, text: content, version: 1, requireNoSource: true }), /changed since/);
      const prompts = [];
      const { agent, send } = await fixture({ tools,
        api: scripted(propose("update_skill", { name }), propose("update_skill", { name, content, version: 1 }), final("Done.")),
        confirmTool: async (request, options) => {
          prompts.push(formatToolApproval(request));
          assert.equal(options.allowAlways, false);
          return allow;
        } });
      try {
        await send("Update the " + name + " skill to include refunds.");
        assert.equal(prompts.length, 1);
        assert.match(prompts[0], /learned from a source/);
        assert.doesNotMatch(prompts[0], /private-local-instructions/);
        const after = readSkillFile(name);
        assert.equal(after.body, allow ? content : before.body);
        assert.equal(after.meta.version, allow ? 2 : 1);
        assert.equal(after.meta.source, before.meta.source);
      } finally { await agent.quit(); }
    }
  });

  test(tools + " respects a withdrawal at the end of a knowledge request, including on the following turn", async () => {
    const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
    const bot = createBot({ name: "Weekly " + tools, mission: "Count orders." });
    writeNotebook(bot.id, "- Use order dates.");
    const notebook = { id: bot.id, notebook: "- Use shipping dates." };
    const memory = { name: "withdrawn-" + tools, description: "Orders", type: "preference", content: "Use shipping dates." };
    const failures = [];
    for (const ending of ["Actually, don't do that.", "Actually, don’t change anything.", "Never mind that change.",
      "Actually, ignore my previous instruction.", "Actually, I take that back.", "Actually, hold off on that.",
      "Actually, don’t do that yet.", "Please disregard my last instruction.", "On second thought, please wait.",
      "Scratch my previous request for now.", "Don't go ahead with this after all."]) {
      for (const write of ["memory_save", "bot_notebook"]) {
        const initial = write === "memory_save" ? "Please remember that I prefer shipping dates." :
          "Please add a note to your notebook to use shipping dates.";
        const attempt = propose(write, write === "memory_save" ? memory : notebook);
        const again = write === "memory_save" ? propose("bot_notebook", notebook) : propose("memory_save", memory);
        const prompts = [];
        const { agent, send } = await fixture({ tools,
          api: scripted(attempt, final("OK."), again, final("Summary.")),
          confirmTool: async request => { prompts.push(request.name); return true; },
        });
        try {
          const reply = await send(initial + " " + ending);
          await send("What did you check?");
          if (reply.correction || prompts.length || readNotebook(bot.id) !== "- Use order dates." ||
              listMemories().some(row => row.name === memory.name)) failures.push(initial + " " + ending);
        } finally {
          await agent.quit();
          if (listMemories().some(row => row.name === memory.name)) deleteMemory(memory.name);
          if (readNotebook(bot.id) !== "- Use order dates.") writeNotebook(bot.id, "- Use order dates.");
        }
      }
    }
    assert.deepEqual(failures, []);
  });

  test(tools + " a later user direction is recoverable before the first model reply", async () => {
    const { loadSession } = await import("../src/sessions.js");
    const memory = { name: "unread-" + tools, type: "preference", description: "Reports", content: "Use a shipping date." };
    for (const instruction of ["Do not remember this.", "Cancel that change.", "Never mind.", "Please disregard that request.",
      "Actually, don't.", "Use the new spreadsheet."]) {
      let sent = 0, checkpoint;
      const { agent, send } = await fixture({ tools, deps: { persistFirstMessage: true },
        api: async () => {
          if (++sent === 2) checkpoint = loadSession(agent.recoveryId);
          return final("Pending.");
        } });
      try {
        await send("Please remember that I use a shipping date.");
        await send(instruction);
        assert.equal(checkpoint.messages.at(-1).content, instruction);
        const withdrawn = !instruction.startsWith("Use ");
        assert.equal(!!checkpoint.knowledgeHolds.length, withdrawn, instruction);
        if (!withdrawn) continue;
        const { id } = saveSession(checkpoint);
        const prompts = [];
        const restored = await fixture({ tools,
          api: scripted(propose("memory_save", memory), final("OK."), propose("memory_save", memory), final("Done.")),
          confirmTool: async tool => { prompts.push(tool.name); return true; } });
        try {
          await restored.agent.submit("/resume " + id);
          await restored.send("Continue.");
          await restored.send("What did you check?");
          assert.deepEqual(prompts, [], instruction);
          assert.ok(!listMemories().some(row => row.name === memory.name), instruction);
        } finally { await restored.agent.quit(); }
      } finally {
        await agent.quit();
        if (listMemories().some(row => row.name === memory.name)) deleteMemory(memory.name);
      }
    }
  });

  test(tools + " withdrawing an unread plan instruction prevents saving before and after the update", async () => {
    const { loadSession } = await import("../src/sessions.js");
    const memory = { name: "withdraw-plan-" + tools, type: "preference", description: "Dates", content: "Use shipping dates." };
    const prompts = [];
    let revision, checkpoint, round = 0;
    const { agent, send } = await fixture({ tools,
      setPlan: (_items, control) => { revision = control?.revision; },
      confirmTool: async tool => { prompts.push(tool.name); return true; },
      api: async () => {
        if (++round === 1) return propose("update_plan", { items: [
          { text: "Open orders", status: "in_progress" }, { text: "Check dates", status: "pending" },
        ] });
        if (round === 2) {
          await agent.controlPlan(revision, 1, "instruct", "Please remember that I prefer shipping dates.");
          await agent.submit("/update I take that back.");
          checkpoint = loadSession(agent.recoveryId);
          return final("Stale answer.");
        }
        return round === 3 || round === 5 ? propose("memory_save", memory) : final("Checked.");
      },
    });
    try {
      await send("Check the order report.");
      assert.equal(checkpoint.taskUpdate.status, "received");
      assert.equal(checkpoint.taskUpdate.text, "I take that back.");
      assert.ok(checkpoint.knowledgeHolds.length);
      await send("What else did you check?");
      assert.equal(round, 6);
      assert.deepEqual(prompts, []);
      assert.ok(!listMemories().some(row => row.name === memory.name));
    } finally { await agent.quit(); }
  });

  test(tools + " a withdrawal follows the typed request across an attachment and restart", async () => {
    const { storeAttachmentFromBytes } = await import("../src/attachments.js");
    const request = "Please remember that I use shipping dates.";
    const file = storeAttachmentFromBytes("orders.csv", Buffer.from("order,quantity\nA,2"));
    const first = await fixture({ tools, api: scripted(final("Pending.")) });
    let id;
    try {
      await first.agent.submit(request, { attachments: [file] });
      id = saveSession(first.agent.sessionSnapshot()).id;
    } finally { await first.agent.quit(); }
    const draft = { name: "orders-" + tools, type: "preference", description: "Orders", content: "Use shipping dates." };
    const prompts = [];
    const { agent, send } = await fixture({ tools, api: scripted(propose("memory_save", draft), final("Checked."),
      propose("memory_save", draft), final("Done.")), confirmTool: async tool => { prompts.push(tool.name); return false; } });
    try {
      await agent.submit("/resume " + id);
      await send("Please disregard that request.");
      await send("What else did you check?");
      assert.deepEqual(prompts, []);
      assert.ok(agent.sessionSnapshot().knowledgeHolds.length);
      assert.ok(!listMemories().some(memory => memory.name === draft.name));
    } finally { await agent.quit(); }
  });

  test(tools + " a withdrawal can refer to a prior message or an earlier applied update", async () => {
    const memory = { name: "withdraw-prior-" + tools, type: "preference", description: "Dates", content: "Use shipping dates." };
    const request = "Please remember to use shipping dates.";
    const withdraw = "Actually, I take that back.";
    const failures = [];
    for (const route of ["next", "update", "replace", "unread", "applied"]) {
      let round = 0;
      const prompts = [];
      const { agent, send } = await fixture({ tools,
        confirmTool: async tool => { prompts.push(tool.name); return true; },
        api: async () => {
          if (++round === 1) {
            if (route === "applied" || route === "unread") await agent.submit("/update " + request);
            if (route === "replace" || route === "update" || route === "unread") await agent.submit("/update " + withdraw);
            if (route === "replace") await agent.submit("/update Check only the heading.");
            return final("I'll check.");
          }
          if (round === 2 && route === "applied") {
            await agent.submit("/update " + withdraw);
            return final("Stale reply.");
          }
          if (round === (route === "applied" ? 3 : 2)) return propose("memory_save", memory);
          return final("OK.");
        },
      });
      try {
        await send(route === "applied" || route === "unread" ? "Check the orders." : request);
        if (route === "next") await send(withdraw);
        const wrote = listMemories().some(row => row.name === memory.name);
        if (wrote || prompts.length || !agent.sessionSnapshot().knowledgeHolds.length) failures.push({ route, wrote, prompts });
      } finally {
        await agent.quit();
        if (listMemories().some(row => row.name === memory.name)) deleteMemory(memory.name);
      }
    }
    assert.deepEqual(failures, []);
  });

  test(tools + " lets the user read and explicitly revise a skill while another correction is pending", async () => {
    const name = "totals-" + tools;
    skill(name);
    const before = readSkillFile(name);
    const content = before.body.replace("Check all totals.", "Check all totals, including refunds.");
    const read = () => propose("update_skill", { name });
    const edit = () => propose("update_skill", { name, content, version: 1 });
    const prompts = [];
    const { agent, send, last, call } = await fixture({ tools,
      api: scripted(final("Ready."), final("Corrected."), read(), final("Here it is."),
        read(), edit(), final("Updated."), edit(), final("Nothing else saved.")),
      confirmTool: async (request, options) => {
        prompts.push([request.name, options.allowAlways, formatToolApproval(request)]);
        return true;
      } });
    try {
      await send("Review this report.");
      const pending = await send(direction);
      assert.equal(pending.correction, "offered");
      const shown = await send("Show me the " + name + " skill.");
      assert.deepEqual(prompts, []);
      assert.ok(shown.sources.some(source => source.kind === "skill" && source.label === name && source.access === "read"));
      assert.equal(shown.actions.some(action => action.tool === "update_skill"), false);
      const saved = await send("Please update the " + name + " skill to include refunds.");
      assert.equal(prompts.length, 1);
      assert.deepEqual(prompts[0].slice(0, 2), ["update_skill", false]);
      assert.match(prompts[0][2], /including refunds/);
      assert.equal(readSkillFile(name).body, content);
      const index = saved.actions.findIndex(row => row.tool === "update_skill");
      assert.ok(index >= 0);
      assert.equal(saved.actions[index].library, "skill");
      assert.equal(saved.actions[index].label, "Update skill · " + name);
      assert.equal(saved.actions[index].state, "completed");
      assert.ok(await call("undo-learning", index, 2));
      assert.ok(last().actions[index].undoneAt);
      assert.equal(readSkillFile(name).body, before.body);
      await send("Which orders arrived?");
      assert.equal(prompts.length, 1);
      assert.equal(readSkillFile(name).body, before.body);
      assert.equal(agent.sessionSnapshot().replyRecords.find(row => row.id === pending.id).correction, "offered");
    } finally { await agent.quit(); }
  });

  test(tools + " negative facts can be explicitly remembered, including after a hold", async () => {
    const requests = [
      ["I don't eat meat, remember that.", "I don't eat meat."],
      ["Don't forget to remember that I don't eat meat.", "I don't eat meat."],
      ["We never ship on Fridays, save that to memory.", "We never ship on Fridays."],
      ["I never use Fahrenheit, and remember that.", "I never use Fahrenheit."],
      ["Please don’t forget to save that to your memory.", "I use metres."],
      ["Remember that I don't eat meat.", "I don't eat meat."],
      ["Remember that I never deploy without recording the ticket number.", "I always record the ticket number."],
      ["Remember that I scan receipts without keeping the originals.", "I scan receipts."],
      ["Remember that I avoid storing food in the server room.", "I store food outside the server room."],
      ["Remember that I stop recording meetings at 5pm.", "I finish calls at five."],
    ];
    const failed = [];
    for (const held of [false, true]) for (const [text, content] of requests) {
      const draft = { name: "requested-choice", content, type: "preference", description: "Remembered choice" };
      const save = propose("memory_save", draft);
      const prompts = [];
      const { agent, send } = await fixture({ tools,
        api: scripted(final("Reviewed."), save, final("Checked.")),
        confirmTool: async (request, options) => { prompts.push([request.name, options.allowAlways]); return true; } });
      try {
        await send(held ? "Just this time, show the totals." : "Check the orders.");
        await send(text);
        const saved = listMemories().find(row => row.name === draft.name);
        if (saved?.content !== content || (held && (prompts.length !== 1 || prompts[0][1])) ||
            (!held && agent.sessionSnapshot().knowledgeHolds.length)) failed.push([held, text]);
      } finally {
        await agent.quit();
        if (listMemories().some(row => row.name === draft.name)) deleteMemory(draft.name);
      }
    }
    assert.deepEqual(failed, []);
  });

  test(tools + " a conjunction in a skill name stays part of the requested target", async () => {
    const names = ["profit-and-loss", "save-then-send", "weekly-but-exclude", "clean-also-check", "meals-and-shopping"];
    const failed = [];
    for (const stem of names) {
      const name = stem + "-" + tools;
      skill(name);
      const content = readSkillFile(name).body.replace("Check all totals.", "Check totals with refunds.");
      const prompts = [];
      const { agent, send } = await fixture({ tools, api: scripted(final("Reviewed."),
        propose("update_skill", { name, version: 1, content }), final("Checked.")),
        confirmTool: async (request, options) => { prompts.push([request.name, request.args.name, options.allowAlways]); return true; } });
      try {
        await send("For now, show the totals.");
        const prefix = stem === "meals-and-shopping" ? "Don't forget to update the " : "Please update the ";
        await send(prefix + name + " skill to include refunds.");
        if (readSkillFile(name).body !== content || prompts.length !== 1 || prompts[0][2]) failed.push(name);
      } finally { await agent.quit(); }
    }
    assert.deepEqual(failed, []);
  });

  test(tools + " overlapping skill names never open a review for a different skill", async () => {
    const shortName = tools + "-profit";
    const name = shortName + "-and-loss", other = "billing-guide-" + tools;
    skill(shortName);
    skill(name);
    skill(other);
    const prior = readSkillFile(other);
    const content = prior.body.replace("Check all totals.", "Check refunds first.");
    const prompts = [];
    const { agent, send } = await fixture({ tools, api: scripted(final("Ready."),
      propose("update_skill", { name: other }), propose("update_skill", { name: other, version: 1, content }), final("Stopped.")),
      confirmTool: async request => { prompts.push(request.args.name); return false; } });
    try {
      await send("For now, show the totals.");
      await send("Please update the " + name + " skill to include refunds.");
      assert.deepEqual(prompts, []);
      assert.equal(readSkillFile(other).body, prior.body);
    } finally { await agent.quit(); }
  });

  test(tools + " gives a new, explicit request for a memory a fresh one-time review", async () => {
    const attempts = [
      "Save that to memory: I use A4 paper.",
      "Add this to your memory: I use A4 paper.",
      "Note for the future: I use A4 paper.",
    ];
    const failures = [];
    for (const [i, text] of attempts.entries()) {
      const draft = { name: "paper-size-" + tools + i, content: "I use A4 paper.", type: "preference", description: "Paper" };
      const prompts = [];
      const { agent, send } = await fixture({ tools,
        api: scripted(final("Totals."), propose("memory_save", draft), final("Saved.")),
        confirmTool: async (request, options) => { prompts.push([request.name, options.allowAlways]); return true; } });
      try {
        await send("For now, just show me the totals.");
        const answer = await send(text);
        if (prompts.length !== 1 || prompts[0][0] !== "memory_save" || prompts[0][1] !== false ||
            answer.correction || !listMemories().some(row => row.name === draft.name)) failures.push(text);
      } finally {
        await agent.quit();
        if (listMemories().some(row => row.name === draft.name)) deleteMemory(draft.name);
      }
    }
    assert.deepEqual(failures, []);
  });

  test(tools + " preserves an intervening edit across same-turn and later retries until a fresh review", async () => {
    const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
    const { saveMemory } = await import("../src/memory.js");
    const bot = createBot({ name: "Report units", mission: "Check units." });
    const errors = [];
    for (const tool of ["memory_save", "bot_notebook"]) {
      const fact = { name: "report-units", description: "Units", type: "preference", content: "Use metres." };
      const memory = tool === "memory_save";
      const args = memory ? fact : { id: bot.id, notebook: fact.content };
      const update = content => memory ? saveMemory({ ...fact, content }) : writeNotebook(bot.id, content);
      const value = () => memory ? listMemories().find(m => m.name === fact.name)?.content : readNotebook(bot.id);
      const ask = memory ? "Leave the file alone. Don't save the report. Also remember that I use metres."
        : "Actually, update your notebook to use metres.";
      const again = () => propose(tool, args);
      const prompts = [];
      update("Use inches.");
      const f = await fixture({ tools, api: scripted(final("Read."), again(), again(), final("Review needed."),
        again(), final("Done."), again(), final("Updated.")), confirmTool: async req => {
        assert.ok(req.reviewRequired);
        prompts.push(req.name);
        if (prompts.length === 1) update("Use centimetres.");
        return true;
      } });
      try {
        await f.send("Review the order report.");
        await f.send(ask);
        if (value() !== "Use centimetres." || prompts.length !== 1) errors.push(tool + " same turn");
        const saved = saveSession(f.agent.sessionSnapshot());
        await f.send("/new");
        await f.send("/resume " + saved.id);
        await f.send("Continue.");
        if (value() !== "Use centimetres." || prompts.length !== 1) errors.push(tool + " after reopening");
        await f.send(ask);
        if (value() !== fact.content || prompts.length !== 2) errors.push(tool + " after a new decision");
      } finally {
        await f.agent.quit();
        if (memory) deleteMemory(fact.name);
      }
    }
    assert.deepEqual(errors, []);
  });

  test(tools + " cannot edit a reviewed successor which was itself replaced during approval", async () => {
    const { saveMemory, readMemory } = await import("../src/memory.js");
    const original = { name: "order-first", content: "First.", description: "Order", type: "preference", provenance: "user-explicit" };
    const successor = { ...original, name: "order-second", content: "Second.", replaces: original.name };
    const newer = { ...original, name: "order-current", content: "Current.", replaces: successor.name };
    saveMemory(original);
    saveMemory(successor);
    let reviews = 0;
    const { send, agent } = await fixture({ tools, api: scripted(final("Read."),
      propose("memory_save", { ...successor, content: "Proposed update." }), final("Checked.")),
      confirmTool: async () => { reviews++; saveMemory(newer); return true; } });
    try {
      await send("Review the orders.");
      const receipt = await send("Don't save the report. Also remember to use this order.");
      assert.equal(reviews, 1);
      assert.equal(readMemory(successor.name).status, "replaced");
      assert.equal(readMemory(successor.name).content, successor.content);
      assert.equal(readMemory(newer.name).content, newer.content);
      assert.ok(receipt.actions.some(action => action.tool === "memory_save" && action.state === "failed"));
    } finally {
      await agent.quit();
      for (const { name } of [newer, successor, original]) if (readMemory(name)) deleteMemory(name);
    }
  });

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

  test(tools + " keeps a notebook refusal out of memory when the task closes and the chat reopens", async () => {
    const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
    const bot = createBot({ name: "Reports " + tools, mission: "Review orders." });
    const before = "- Count once.";
    writeNotebook(bot.id, before);
    const note = { id: bot.id, notebook: before + "\n- Use shipping dates." };
    const pref = { name: "dates-cross-tool", description: "Dates", type: "preference", content: "Use shipping dates." };
    const prompts = [];
    const confirmTool = async request => { prompts.push(request.name); return false; };
    const api = scripted(final("Reviewed."), propose("bot_notebook", note), final("No change."), final("Done."),
      propose("memory_save", pref), final("No preference saved."),
      propose("memory_save", { ...pref, content: "Use the shipping date for reports." }), final("Still no change."));
    let f = await fixture({ tools, api, confirmTool });
    try {
      await f.send("Review the orders.");
      await f.send("Actually, add a note to your notebook to always use shipping dates.");
      await f.send("Just finish.");
      assert.equal(f.agent.sessionSnapshot().openTask, null);
      await f.send("What did you check?");
      assert.equal(readNotebook(bot.id), before);
      assert.ok(!listMemories().some(item => item.name === pref.name));
      await f.send("/task new");
      const snapshot = f.agent.sessionSnapshot();
      // Even after the original receipt falls out of the bounded history,
      // reopening this chat must not restore permission to save its contents.
      const later = Array.from({ length: MAX_REPLIES }, () => ({
        id: randomUUID(), taskId: randomUUID(), sentAt: new Date().toISOString(), outcome: "Finished",
      }));
      const session = saveSession({ ...snapshot, conversationId: "", taskEvidence: null, taskWorkspace: null,
        replyRecords: [...snapshot.replyRecords, ...later] });
      await f.agent.quit();
      f = await fixture({ tools, api, confirmTool });
      await f.send("/resume " + session.id);
      const restored = f.agent.sessionSnapshot();
      assert.equal(restored.replyRecords[0].id, later[0].id);
      assert.deepEqual(restored.knowledgeHolds, snapshot.knowledgeHolds);
      await f.send("How many orders did you see?");
      assert.equal(readNotebook(bot.id), before);
      assert.ok(!listMemories().some(item => item.name === pref.name));
      assert.deepEqual(prompts, ["bot_notebook"]);
    } finally {
      await f.agent.quit();
      if (listMemories().some(item => item.name === pref.name)) deleteMemory(pref.name);
    }
  });

  test(tools + " a different approval cannot release a refusal into either store on later tasks", async () => {
    const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
    const bot = createBot({ name: "Units " + tools, mission: "Compare units." });
    const before = "- Show totals.";
    writeNotebook(bot.id, before);
    const units = { name: "units-private", description: "Units", type: "preference", content: "I prefer metric units." };
    const paper = { ...units, name: "paper-public", description: "Paper", content: "Use A4 paper." };
    const save = args => propose("memory_save", args);
    const prompts = [];
    const { send, agent } = await fixture({ tools,
      api: scripted(save(units), final("Skipped."), save(paper), final("Paper saved."),
        propose("bot_notebook", { id: bot.id, notebook: before + "\n- " + units.content }), final("Summary."),
        save(units), final("Done."), save(units), final("Separate chat.")),
      confirmTool: async (request, options) => {
        prompts.push([request.args.name, options.allowAlways]);
        return request.args.name === paper.name;
      } });
    try {
      await send("Just this time, use bullets. Also remember that I prefer metric units.");
      await send("Please remember that I use A4 paper.");
      assert.equal(listMemories().find(item => item.name === paper.name)?.content, paper.content);
      await send("/task new");
      await send("Summarize the order totals.");
      assert.equal(readNotebook(bot.id), before);
      await send("/task new");
      await send("What are the totals?");
      assert.ok(!listMemories().some(item => item.name === units.name));
      assert.deepEqual(prompts, [[units.name, false], [paper.name, false]]);
      await send("/new");
      await send("Please remember that I prefer metric units.");
      assert.equal(listMemories().find(item => item.name === units.name)?.content, units.content);
      assert.equal(prompts.length, 2);
    } finally {
      await agent.quit();
      for (const { name } of [units, paper]) if (listMemories().some(item => item.name === name)) deleteMemory(name);
    }
  });

  test(tools + " only an exact freshly approved refusal retires its hold", async () => {
    const input = { name: "change-of-mind", description: "Dates", type: "preference", content: "Use shipping dates." };
    const call = () => propose("memory_save", input);
    const prompts = [];
    const { send, agent } = await fixture({ tools, api: scripted(call(), final("Skipped."), call(), final("Remembered.")),
      confirmTool: async (request, options) => {
        prompts.push([request.args.name, options.allowAlways, options.allowTask, options.allowBot]);
        return prompts.length === 2;
      } });
    try {
      await send("Don't save the report. Also remember that I prefer shipping dates.");
      const declined = agent.sessionSnapshot().knowledgeHolds;
      assert.equal(declined.length, 1);
      assert.match(declined[0], /^[0-9a-f]{64}$/);
      await send("Actually, go ahead and save that preference.");
      assert.deepEqual(prompts, Array(2).fill([input.name, false, undefined, undefined]));
      assert.equal(listMemories().find(row => row.name === input.name)?.content, input.content);
      assert.deepEqual(agent.sessionSnapshot().knowledgeHolds, []);
      assert.equal(declined.length, 1);
    } finally {
      await agent.quit();
      if (listMemories().some(item => item.name === input.name)) deleteMemory(input.name);
    }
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

test("a newer memory or notebook cannot be replaced by accepting an older preview", async () => {
  const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
  const { saveMemory } = await import("../src/memory.js");
  const bot = createBot({ name: "Order reports", mission: "Count orders." });
  const original = { name: "order-units", description: "Units", type: "preference", content: "Use inches." };
  const reviewed = { ...original, content: "Use metres." };
  const later = { ...original, content: "Use centimetres." };
  for (const tool of ["memory_save", "bot_notebook"]) {
    saveMemory(original);
    writeNotebook(bot.id, original.content);
    const initial = tool === "memory_save" ? reviewed : { id: bot.id, notebook: reviewed.content };
    const approvals = [];
    const { agent, send } = await fixture({
      api: scripted(final("Counted."), callsWith(tool, initial), final("Please review the latest units.")),
      confirmTool: async (request, options) => {
        approvals.push([request.effect?.kind, request.effect?.where, options.allowAlways, formatToolApproval(request)]);
        if (tool === "memory_save") saveMemory(later);
        else writeNotebook(bot.id, later.content);
        return true;
      },
    });
    try {
      await send("Review the order report.");
      const receipt = await send(tool === "memory_save"
        ? "Only this time, keep it short. Also remember that I use metres."
        : "Actually, update your notebook to use metres.");
      const result = tool === "memory_save" ? listMemories().find(item => item.name === original.name)?.content : readNotebook(bot.id);
      assert.equal(result, later.content, tool);
      assert.deepEqual(approvals.map(row => row.slice(0, 3)), [tool === "memory_save" ? ["save_memory", "Gizmo’s memory", false]
        : ["replace_notebook", bot.name, false]]);
      const preview = approvals[0][3];
      assert.ok(preview.includes(reviewed.content));
      assert.ok(preview.includes(tool === "memory_save" ? original.name : bot.name));
      assert.doesNotMatch(preview, /memory_save|bot_notebook/);
      assert.ok(receipt.actions.some(action => action.tool === tool && action.state === "failed"));
    } finally {
      await agent.quit();
      deleteMemory(original.name);
    }
  }
});

test("a restriction anywhere in a long message or a list stops automatic learning on later turns", async () => {
  const phrases = [
    "For this request only.", "For this order only.", "This is a one-time instruction.",
    "This is a one-time preference.", "One time only.", "This preference is not to be stored.",
    "This preference must not be saved.", "This should never be retained.",
    "This preference should not be stored.", "Avoid saving this preference.", "No saving or storing this preference.",
    "You must not save this preference.", "I don't want you to store this.", "I don’t want this saved.",
    "I do not want you to save or store this preference.", "I would prefer that you did not save this.",
    "Do not make any permanent record of this.", "Do not print, store or share it.", "No memory or notebook changes.",
    "Please do not retain any of this.", "Only use this for the current request.", "Please keep no notes about this.",
    "Nothing about this should be saved.", "Please don’t take notes on this.", "Please don’t write any of this down.",
    "Under no circumstances should you save this.", "I take back my request to save this.",
    "Do not write this preference down.", "Do not retain this preference.", "Do  not  save this preference.",
    "Do not\nsave this preference.", "Do not\nremember this.", "Check without saving this preference.",
    "Do not write this down.", "Please don't record my preference.", "Keep this out of memory.",
    "Never memorize this.", "This isn't a preference.", "This is only for this invoice.",
    "Just for today.", "Use that only once.", "For this chat only.",
    "Do not add this to memory.", "Leave your memory unchanged.", "Never put this in memory.",
    "Don't update your memory.", "Do not change the report, your saved memories, or the spreadsheet.",
    "Do not save the report or remember my preference for the shipping date.",
    "Do not edit the report, update your notebook, or change the spreadsheet.",
    "Don't print, remember, or forward this.", "Never copy, remember or share the date.",
    "I don't want you to print, remember or archive it.", "Do not copy and remember that.",
    "I don't eat meat, remember that, do not change your memory.",
    "We never ship on Fridays, save it to memory and do not add to your memory.",
    "Your notebook must stay exactly as it is.", "The notebook must not be changed.",
    "Remember that I use the shipping date. Actually, don’t.", "Remember this. Cancel the change.",
    "Remember that I use shipping dates. Actually, just this time.",
    "Save this to memory. Don't do it after all.", "Remember this. Cancel the save.",
    "Add this to your notebook. I changed my mind. Leave it alone.",
    "Review these orders. ".repeat(100) + "Do not remember this.",
    "x".repeat(49_910) + " Do not keep this in your memory.",
  ];
  const memory = { name: "shipping-choice", type: "preference", description: "Orders", content: "Use the shipping date." };
  const failures = [];
  for (const phrase of phrases) {
    let prompted = false;
    const save = () => callsWith("memory_save", memory);
    const { send, agent } = await fixture({ api: scripted(save(), final("Review."), save(), final("Done.")),
      confirmTool: async () => { prompted = true; return false; } });
    try {
      await send("Use the shipping date. " + phrase);
      const held = agent.sessionSnapshot().knowledgeHolds.length;
      await send("What else is new?");
      const stored = listMemories().some(item => item.name === memory.name);
      if (prompted || !held || stored) failures.push([phrase.slice(-75), prompted, held, stored]);
    } finally {
      await agent.quit();
      if (listMemories().some(item => item.name === memory.name)) deleteMemory(memory.name);
    }
  }
  assert.deepEqual(failures, []);
});

test("a list of protected items includes the notebook across punctuation and conjunctions", async () => {
  const protectedItems = [
    "Do not edit the report, the notebook, or the spreadsheet.",
    "Please don't change the title, the date, or your notebook.",
    "Do not edit the report and the notebook.",
    "Do not touch anything, including the notebook.",
    "Don't change anything, and that includes your notebook.",
    "Avoid changing the report, including your notebook.",
    "Please do not edit the report, your notebook included.",
    "Do not edit the report, and leave your notebook alone.",
    "The notebook should remain unchanged.",
  ];
  for (const text of protectedItems) {
    const signal = correctionSignal(text, { prior: true });
    assert.equal(signal?.direction, "", text);
    assert.ok(!signal.requestedTool, text);
  }
  const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
  const bot = createBot({ name: "Order checklist", mission: "Track orders." });
  const before = "- Check all rows.";
  const note = () => callsWith("bot_notebook", { id: bot.id, notebook: before + "\n- Use order dates." });
  writeNotebook(bot.id, before);
  const prompts = [];
  const { send, agent } = await fixture({ api: scripted(note(), final("Unchanged."), note(), final("Done.")),
    confirmTool: async request => { prompts.push(request.name); return false; } });
  try {
    await send("Do not change anything, including your notebook.");
    await send("Continue.");
    assert.deepEqual(prompts, []);
    assert.equal(readNotebook(bot.id), before);
  } finally { await agent.quit(); }
});

test("a one-time, dismissed, pending or undone preference cannot leak into a later automatic save", async () => {
  const draft = { name: "hidden-preference", content: "Exclude cancelled orders.", type: "preference", description: "Orders" };
  const cases = [
    ["temporary", "Just this time, exclude cancelled orders."],
    ["run", "Actually, for this run exclude cancelled orders."],
    ["task", "For this task, exclude cancelled orders."],
    ["report", "Actually, exclude cancelled orders for this report."],
    ["store", "Do not store this preference. Exclude cancelled orders."],
    ["negative", "Never remember this. Exclude cancelled orders."],
    ["forbidden", "Please do not remember that I exclude cancelled orders."],
    ["dismiss", direction], ["pending", direction], ["undo", direction],
  ];
  const failures = [];
  for (const [choice, text] of cases) {
    const prompts = [];
    const { agent, send, call, last } = await fixture({
      api: scripted(final("Ready."), final("Done."), callsWith("memory_save", draft), final("Summary.")),
      confirmTool: async request => { prompts.push(request.name); return false; },
    });
    try {
      await send("Review the orders.");
      await send(text);
      if (!["dismiss", "pending", "undo"].includes(choice) && last().correction) failures.push("offer " + choice);
      if (choice === "dismiss") await call("decide-correction", "dismiss", {});
      if (choice === "pending") assert.equal(last().correction, "offered");
      if (choice === "undo") {
        await call("decide-correction", "memory", { text: draft.content });
        const index = last().actions.findIndex(row => row.corrective);
        await call("undo-learning", index, last().actions[index].version);
      }
      await send("What is the total?");
      if (listMemories().some(item => item.name === draft.name) || prompts.length) failures.push(choice);
    } finally {
      await agent.quit();
      if (listMemories().some(item => item.name === draft.name)) deleteMemory(draft.name);
    }
  }
  assert.deepEqual(failures, []);
});

test("suppressed and interrupted corrections stay out of later automatic saves", async () => {
  const failures = [];
  for (const scenario of ["learning off", "sensitive", "cancelled"]) {
    const personal = scenario === "sensitive";
    const content = personal ? "Send order totals to private@example.test." : "Exclude cancelled orders.";
    const draft = { name: "unsaved-correction", content, type: "preference", description: "Orders" };
    const prompts = [];
    let calls = 0;
    const { agent, send } = await fixture({
      mode: scenario === "learning off" ? "off" : "auto",
      api: async () => {
        const call = ++calls;
        if (scenario === "cancelled" && call === 2) agent.cancel();
        return call === 3 ? callsWith("memory_save", draft) : final("Ready.");
      },
      confirmTool: async request => { prompts.push(request.name); return false; },
    });
    try {
      await send("Review the orders.");
      const reply = await send(personal ? "Actually, always send order totals to private@example.test." : direction);
      assert.equal(reply.correction, undefined);
      if (scenario === "cancelled") await agent.submit("/task new");
      await send("What did you check?");
      assert.equal(calls, 4);
      if (listMemories().some(item => item.name === draft.name) || prompts.length) failures.push(scenario);
    } finally {
      await agent.quit();
      if (listMemories().some(item => item.name === draft.name)) deleteMemory(draft.name);
    }
  }
  assert.deepEqual(failures, []);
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

test("a disputed answer loses its workflow and the corrected procedure uses only the confirmed preference", async () => {
  const { agent, send, last, changed, call } = await fixture({ mode: "suggest" });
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
  assert.doesNotMatch(call("workflow").fields.procedure, /cancelled orders/i);
  await call("decide-correction", "memory", { text: "Always exclude cancelled orders." });
  assert.match(call("workflow").fields.procedure, /exclude cancelled orders/i);
  await call("undo-learning", 0, last().actions[0].version);
  assert.doesNotMatch(call("workflow").fields.procedure, /cancelled orders/i);
  const stillWrong = await send("The total was wrong.");
  assert.equal(stillWrong.correction, undefined);
  assert.equal(replySummary(stillWrong).workflow, undefined);
  assert.equal(changed.findLast(row => row.id === fixed.id).workflow, undefined);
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

test("a correction sent with a quote during a task keeps its time, its reply and its offered text (#1548)", async () => {
  const correct = async quoted => {
    let agent, running = false;
    const f = await fixture({ api: async () => {
      if (running) {
        running = false;
        const { conversationId, replyRecords: [{ id: replyId }] } = agent.sessionSnapshot();
        const quote = { conversationId, replyId, digest: "a".repeat(64), start: 0, text: "Totals by invoice" };
        await agent.submit("/update Actually, always use order dates instead of invoice dates.", quoted ? { quote } : {});
      }
      return final("Totals by invoice date are ready.");
    } });
    agent = f.agent;
    await f.send("Summarize the deliveries");
    running = true;
    const reply = await f.send("Report revenue");
    assert.equal(JSON.stringify(agent.conversation).includes("selected this passage"), quoted, "the quote reached the task");
    const shown = { time: reply.correctedAt === reply.updates.at(-1), corrects: reply.corrects ?? null, state: reply.correction,
      goal: f.call("correction")?.goal, text: f.call("correction")?.text };
    await f.call("decide-correction", "dismiss", {});
    return shown;
  };
  const expected = { time: true, corrects: null, state: "offered", goal: "Report revenue", text: "always use order dates instead of invoice dates." };
  assert.deepEqual(await correct(false), expected);
  assert.deepEqual(await correct(true), expected);
});
