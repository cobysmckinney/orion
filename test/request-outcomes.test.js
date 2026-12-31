// Run the real request and frame policies against scripted replies. Check the
// outcome at both ends: what the chat sees and what the next turn inherits.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";
import { askBefore } from "./helpers/approval-rules.js";

agentFixture("request-outcomes");
const { CONFIG_DIR, CONFIG_PATH, SKILLS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { createRequestDeadline } = await import("../src/agent/request.js");
const { finishReply } = await import("../src/api.js");
const { callsWith, final } = await import("./helpers/model-replies.js");
mkdirSync(CONFIG_DIR, { recursive: true });

function tool(name, execute, effect = "read-only") {
  return { name, execute, definition: { type: "function", effect, function: { name, description: "Fixture operation",
    parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}

async function scriptedAgent(t, replies, { config = "", tools = [], approve = true } = {}) {
  writeFileSync(CONFIG_PATH, baseConfig + "LEARNING=off\n" + config);
  const ui = recordingUi({ also: ["endRun", "setContinuation", "followUp"] });
  ui.confirmTool = async (call) => { ui.events.push(["approval", call.name]); return approve; };
  const sent = [];
  const agent = createAgent(ui, {
    chatDone: { offered: () => true },
    loadCustomTools: async () => tools,
    executeLlmCall: async (messages, _onText, _signal, options) => {
      const reply = replies[sent.length];
      sent.push({ messages, toolChoice: options.toolChoice });
      return typeof reply === "function" ? reply() : reply;
    },
  });
  t.after(() => agent.quit());
  await agent.start();
  const events = (name) => ui.events.filter(([event]) => event === name).map(([, ...args]) => args);
  return { agent, ui, sent, events };
}

const marked = (text = null) => finishReply({ role: "assistant", content: text, tool_calls: [
  { id: "done", type: "function", function: { name: "mark_done", arguments: "{}" } },
] }, "tool_calls");

for (const reply of [final, marked]) {
  test(`a printed native tool request leaves the same task blocked${reply === marked ? " despite mark_done" : ""}`, async t => {
    const { agent, events } = await scriptedAgent(t, [
      reply("tool: read_file example.txt"), callsWith("probe", {}), marked("Checked."),
    ], { tools: [tool("probe", () => ({ ok: true }))] });
    await agent.submit("Read the file");
    assert.ok(events("message").some(([role, text]) => role === "SYSTEM" && /Nothing executed in native mode/.test(text)));
    assert.equal(agent.conversation.some(message => message.role === "tool"), false);
    assert.deepEqual(events("endRun"), [["Blocked", {}]]);
    const { taskEvidence, openTask } = agent.sessionSnapshot();
    assert.deepEqual(openTask, { taskId: taskEvidence.taskId, outcome: "Blocked" });
    await agent.submit("Check using the probe instead");
    assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskEvidence.taskId);
    assert.equal(agent.sessionSnapshot().openTask, null);
    assert.deepEqual(events("endRun").at(-1), ["Finished", { done: true }]);
  });
}

test("a printed request recognizes bridge syntax and custom tools but leaves prose alone", async t => {
  let runs = 0;
  const { agent, events } = await scriptedAgent(t, [
    final("Tool: a program that reads files."), final("Gizmo: done for today."),
    final('  `gizmo: read_file({"path":"a"})`'), final("Tool: probe example.txt"),
  ], { tools: [tool("probe", () => { runs++; return { ok: true }; })] });
  for (const prompt of ["Define tool", "Sign off", "Read a", "Try the probe"]) await agent.submit(prompt);
  assert.deepEqual(events("endRun").map(([outcome]) => outcome), ["Finished", "Finished", "Blocked", "Blocked"]);
  assert.equal(events("message").filter(([, text]) => /Nothing executed in native mode/.test(text)).length, 2);
  assert.equal(runs, 0);
});

test("a printed native request cannot hide an earlier change with an unknown effect", async t => {
  const { agent, events } = await scriptedAgent(t, [callsWith("change", {}), marked("tool: read_file example.txt")], {
    tools: [tool("change", () => ({ error: "Disconnected", outcome_unknown: true }), "mutating")],
  });
  await agent.submit("Make the change and check");
  assert.deepEqual(events("endRun"), [["Unknown", { hasActions: true }]]);
  assert.equal(agent.sessionSnapshot().openTask.outcome, "Unknown");
});

for (const limit of ["round limit", "deadline"]) {
  test(`the ${limit} leaves the task open after an early mark_done and further tool work`, async t => {
    const { agent, sent, events } = await scriptedAgent(t, [
      marked(), callsWith("probe", {}), final("One more file remains."), final("All checked."),
    ], {
      config: limit === "deadline" ? "REQUEST_DEADLINE_MS=60000\n" : "MAX_TOOL_ROUNDS=2\n",
      tools: [tool("probe", () => {
        if (limit === "deadline") t.mock.timers.tick(60_000);
        return { ok: true };
      })],
    });
    if (limit === "deadline") t.mock.timers.enable({ apis: ["setTimeout"] });
    await agent.submit("Check both files");
    assert.equal(sent.length, 3);
    assert.equal(sent[2].toolChoice, "none");
    assert.deepEqual(events("endRun"), [["Partial", {}]]);
    const { taskEvidence, openTask } = agent.sessionSnapshot();
    assert.deepEqual(openTask, { taskId: taskEvidence.taskId, outcome: "Partial" });
    assert.equal(events("setContinuation").at(-1)[0].outcome, "Partial");
    await agent.submit("Check the other one");
    assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskEvidence.taskId);
    assert.equal(agent.sessionSnapshot().openTask, null);
  });
}

test("more tool work retires an earlier mark_done even before a limit", async t => {
  const { agent, events } = await scriptedAgent(t, [
    marked(), callsWith("list_files", { path: "." }), final("Here is the list."),
  ]);
  await agent.submit("List the files");
  assert.deepEqual(events("endRun"), [["Finished", {}]]);
});

test("only the wrap-up itself can mark a request finished at its limit", async t => {
  const { agent, events } = await scriptedAgent(t, [
    marked(), final("Some work remains."), marked(), marked("All checked."),
  ], { config: "MAX_TOOL_ROUNDS=1\n" });
  await agent.submit("Check everything");
  await agent.submit("Finish");
  assert.deepEqual(events("endRun"), [["Partial", {}], ["Finished", { done: true }]]);
});

test("a late soft deadline still allows the full working grace, including across a prompt", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  const advance = ms => { clock += ms; t.mock.timers.tick(ms); };
  const controller = new AbortController();
  const deadline = createRequestDeadline(controller, 1000, { now: () => clock, graceMs: 500 });
  clock += 8 * 3_600_000; // The timer callback could not run during a long suspension.
  advance(1000);
  assert.equal(deadline.expired, true);
  advance(200);
  assert.equal(controller.signal.aborted, false);
  const release = deadline.hold();
  advance(10_000);
  release();
  advance(299);
  assert.equal(controller.signal.aborted, false);
  advance(1);
  assert.equal(controller.signal.reason.name, "TimeoutError");
});

test("changing the wall clock does not change the working time left after a hold", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0, adjustment = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.method(Date, "now", () => clock + adjustment);
  const advance = ms => { clock += ms; t.mock.timers.tick(ms); };
  const controller = new AbortController();
  const deadline = createRequestDeadline(controller, 1000, { graceMs: 500 });
  advance(250);
  adjustment += 3_600_000;
  const release = deadline.hold();
  advance(10_000);
  release();
  advance(749);
  assert.equal(deadline.expired, false);
  advance(1);
  assert.equal(deadline.expired, true);
  advance(100);
  adjustment -= 3_600_000;
  const resumeGrace = deadline.hold();
  advance(10_000);
  resumeGrace();
  advance(399);
  assert.equal(controller.signal.aborted, false);
  advance(1);
  assert.equal(controller.signal.reason.name, "TimeoutError");
});

for (const denied of [false, true]) {
  test(`/author-skill keeps a ${denied ? "denied" : "failed"} change open despite a marked reply`, async t => {
    if (denied) await askBefore("change");
    const { agent, events } = await scriptedAgent(t, [callsWith("change", {}), marked("All set."), final("Acknowledged."), final("Still open.")], {
      approve: !denied, tools: [tool("change", () => ({ error: "disk full" }), "mutating")],
    });
    await agent.submit("/author-skill weekly-check check the totals");
    assert.deepEqual(events("endRun"), [["Blocked", { hasActions: true }]]);
    const { taskEvidence, openTask } = agent.sessionSnapshot();
    assert.equal(taskEvidence.actions[0].state, denied ? "not_executed" : "failed");
    assert.deepEqual(openTask, { taskId: taskEvidence.taskId, outcome: "Blocked" });
    await agent.submit("What happened?");
    assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskEvidence.taskId);
    // The answer itself is finished. The task it was about stays open.
    assert.equal(events("endRun").at(-1)[0], "Finished");
    assert.deepEqual(agent.sessionSnapshot().openTask, { taskId: taskEvidence.taskId, outcome: "Blocked" });
    await agent.submit("Please fix it now");
    assert.equal(events("endRun").at(-1)[0], "Blocked", "asked to do it, and nothing was done");
  });
}

const saveSkill = name => callsWith("save_skill", { name, content: "# Weekly check\n\nCheck the totals." });

test("a denied authoring save leaves the task open for an approved retry without adding a task action", async t => {
  const { agent, ui, events } = await scriptedAgent(t, [
    saveSkill("totals-check"), marked("Saved."), saveSkill("totals-check"), final("Saved after review."),
  ], { approve: false });
  await agent.submit("/author-skill totals-check check the totals");
  assert.deepEqual(events("approval"), [["save_skill"]]);
  const path = join(SKILLS_DIR, "totals-check.md");
  assert.equal(existsSync(path), false);
  assert.deepEqual(events("endRun"), [["Blocked", {}]]);
  const { taskEvidence, openTask } = agent.sessionSnapshot();
  assert.equal(openTask.outcome, "Blocked");
  assert.deepEqual(taskEvidence.actions, []);
  ui.confirmTool = async () => true;
  await agent.submit("Try saving totals-check again");
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskEvidence.taskId);
  assert.equal(existsSync(path), true);
  assert.deepEqual(events("endRun").at(-1), ["Finished", {}]);
});

for (const [i, retry] of [
  "Try again.", "Please try saving the skill again.", "Try the save again.",
  "Try again, please.", "Can you try again?", "OK, try it again.", "Retry the save.",
].entries()) {
  test("retrying a declined skill by saying “" + retry + "” still asks once", async t => {
    const name = "retry-skill-" + i;
    const { agent, ui, events } = await scriptedAgent(t, [
      saveSkill(name), final("Skipped."), saveSkill(name), final("Saved after review."),
    ], { approve: false });
    await agent.submit("/author-skill " + name + " check the totals");
    const path = join(SKILLS_DIR, name + ".md");
    assert.equal(existsSync(path), false);
    assert.deepEqual(events("approval"), [["save_skill"]]);
    let reviewed = 0;
    ui.confirmTool = async (call, options) => {
      reviewed++;
      assert.equal(call.args.name, name);
      assert.ok(!options.allowAlways && !options.allowBot && !options.allowTask);
      return true;
    };
    await agent.submit(retry);
    assert.equal(reviewed, 1);
    assert.equal(existsSync(path), true);
    assert.equal(events("endRun").at(-1)[0], "Finished");
  });
}

test("unrelated retries cannot reopen a declined skill save", async t => {
  const name = "declined-skill";
  const requests = [
    "Try reading the file again.", "Try checking the totals again.", "Try saving a-different-skill again.",
    "Retry the summary.", "Ask me again about the folder.", "Try editing the skill again.",
    "Please do not try saving the skill again.", "Try again with a different skill.",
  ];
  const { agent, events } = await scriptedAgent(t,
    Array.from({ length: requests.length + 1 }, () => [saveSkill(name), final("Skipped.")]).flat(), { approve: false });
  await agent.submit("/author-skill " + name + " check the totals");
  const id = agent.sessionSnapshot().taskEvidence.taskId;
  for (const message of requests) {
    await agent.submit("/continue " + id + " " + message);
    assert.deepEqual(events("approval"), [["save_skill"]], message);
  }
  assert.equal(existsSync(join(SKILLS_DIR, name + ".md")), false);
});

for (const [index, message] of [
  "Try again.", "Try saving the skill again.", "Try saving NAME again.", "Ask me again about the save.",
].entries()) {
  test("only the original skill can be proposed again after “" + message + "”", async t => {
    const name = "retry-exact-content-" + index;
    const { agent, ui, events } = await scriptedAgent(t, [
      saveSkill(name), final("Skipped."), callsWith("save_skill", { name, content: "# Another procedure\n\nCheck the date." }),
      saveSkill("other-skill"), saveSkill(name), final("Checked the draft."),
    ], { approve: false });
    await agent.submit("/author-skill " + name + " check the totals");
    assert.deepEqual(events("approval"), [["save_skill"]]);
    const offered = [];
    ui.confirmTool = async call => { offered.push(call.args.content); return false; };
    await agent.submit(message.replace("NAME", name));
    assert.deepEqual(offered, ["# Weekly check\n\nCheck the totals."]);
    assert.equal(existsSync(join(SKILLS_DIR, name + ".md")), false);
  });
}

test("a failed authoring save cannot hide an earlier change with an unknown effect", async t => {
  const { agent, events } = await scriptedAgent(t, [callsWith("change", {}), saveSkill("different-name"), marked("Done.")], {
    tools: [tool("change", () => ({ error: "Disconnected", outcome_unknown: true }), "mutating")],
  });
  await agent.submit("/author-skill weekly-check check the totals");
  assert.deepEqual(events("endRun"), [["Unknown", { hasActions: true }]]);
});

test("a correction withdrawing a proposed save during approval leaves no blocked action", async t => {
  const { agent, ui, events } = await scriptedAgent(t, [saveSkill("weekly-check"), final("Here are the steps.")]);
  ui.confirmTool = async () => {
    await agent.submit("/update Just describe the steps");
    return false;
  };
  await agent.submit("/author-skill weekly-check check the totals");
  assert.equal(JSON.parse(agent.conversation.find(message => message.role === "tool").content).blocked_by_update, true);
  assert.deepEqual(events("endRun"), [["Finished", {}]]);
});

test("/author-skill resumes on quota reset with the same task and only the authorized name", async t => {
  const { agent, ui, events } = await scriptedAgent(t, [
    () => { throw Object.assign(new Error("Quota"), { usageLimit: true, resumeAt: new Date(Date.now()) }); },
    saveSkill("different-name"), saveSkill("requested-name"), final("Saved under the requested name."),
  ]);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  await agent.submit("/author-skill requested-name check the totals");
  assert.deepEqual(events("endRun"), [["Paused", {}]]);
  const { taskId } = agent.sessionSnapshot().taskEvidence;
  const resumed = Promise.withResolvers();
  ui.endRun = resumed.resolve;
  t.mock.timers.tick(60_000);
  t.mock.timers.reset();
  assert.equal(await resumed.promise, "Finished");
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
  assert.deepEqual(events("approval"), [["save_skill"], ["save_skill"]]);
  assert.match(agent.conversation.find(message => message.role === "tool").content, /Start \/author-skill for this name/);
  assert.equal(existsSync(join(SKILLS_DIR, "different-name.md")), false);
  assert.equal(existsSync(join(SKILLS_DIR, "requested-name.md")), true);
});

test("an update on the third failure reaches the last allowed reply and preserves failed actions", async t => {
  const update = "Use the backup instead";
  let attempts = 0;
  const failing = tool("flaky", async () => {
    if (++attempts === 3) await agent.submit(`/update ${update}`);
    return { error: "offline" };
  }, "mutating");
  const { agent, sent, events } = await scriptedAgent(t, [
    ...Array.from({ length: 3 }, () => callsWith("flaky", {})), final("The backup remains to be checked."),
  ], { config: "MAX_TOOL_ROUNDS=3\n", tools: [failing] });
  await agent.submit("Update the original");
  assert.deepEqual(events("followUp"), [[{ status: "queued", text: update }], [{ status: "applied", text: update }]]);
  assert.equal(sent.length, 4);
  assert.equal(sent.at(-1).toolChoice, "none");
  assert.ok(sent.at(-1).messages.some(message => message.role === "user" && message.content.includes(update)));
  assert.deepEqual(events("endRun"), [["Blocked", { hasActions: true }]]);
});

test("a correction resets the old cycle and still stops a fresh sequence of three identical reads", async t => {
  let reads = 0;
  const read = async () => {
    if (++reads === 9) await agent.submit("/update Check the first source again");
    return { value: 1 };
  };
  const { agent, sent, events } = await scriptedAgent(t, [
    ...Array.from("ababababaaaa", name => callsWith(name, {})), final("Unexpected reply"),
  ], { tools: [tool("a", read), tool("b", read)] });
  await agent.submit("Compare the two sources");
  assert.equal(reads, 12);
  assert.equal(sent.length, 12);
  assert.ok(events("message").some(([role, text]) => role === "ERROR" && /3 identical a operations/.test(text)));
});
