// Usage limits during a task: the task pauses and continues by itself when
// the quota resets; and earlier turns' tool results are sent shortened so
// long tasks spend fewer tokens.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const { workspace } = agentFixture("quota");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { loadSession, saveRecovery, saveSession } = await import("../src/sessions.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { RESUME_TEXT } = await import("../src/agent/quota-pause.js");
const { shortenEarlierResults } = await import("../src/context.js");
const { createReplUI } = await import("../src/repl.js");
const { createTuiController } = await import("../src/tui/controller.js");
mkdirSync(CONFIG_DIR, { recursive: true });
beforeEach(() => writeFileSync(CONFIG_PATH, baseConfig));

function mockUi(extra = {}) {
  return approvingUi({ also: ["beginRun", "endRun"], ...extra });
}
const calls = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: `id-${Math.random().toString(16).slice(2)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
// A usage limit whose provider is back almost at once (the pause adds a
// minute of grace to the reset, so this one waits about a second).
const exhausted = () => Object.assign(new Error("Provider A reached its usage limit, so Gizmo switched it off until 1:38 PM."),
  { usageLimit: true, resumeAt: new Date(Date.now() - 59_500) });
const outcomes = (ui) => ui.events.filter((event) => event[0] === "endRun").map((event) => event[1]);
const messages = (ui, role) => ui.events.filter((event) => event[0] === "message" && event[1] === role).map((event) => String(event[2]));
async function until(condition, ms = 5_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a task that runs out of quota pauses, then continues by itself as the same task when the quota resets", async () => {
  const sent = [];
  const api = async (messages) => { sent.push(messages); if (sent.length === 1) throw exhausted(); return final("Finished the review."); };
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Review the checklists");
  assert.deepEqual(outcomes(ui), ["Paused"]);
  assert.match(messages(ui, "SYSTEM").join("\n"), /paused this task and will continue it automatically at/);
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  await until(() => outcomes(ui).length === 2);
  assert.equal(outcomes(ui)[1], "Finished");
  assert.match(JSON.stringify(sent[1]), new RegExp(RESUME_TEXT.slice(0, 40)));
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId, "the continuation is the same task");
  agent.quit();
});

for (const mode of ["plain", "Ink"]) {
  test(`automatic quota continuation owns the question while the next task waits (${mode})`, async t => {
    const controller = mode === "Ink" ? createTuiController() : null;
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const stdout = new PassThrough();
    let output = "";
    stdout.on("data", chunk => { output += chunk; });
    const ui = controller?.ui ?? createReplUI({ stdin, stdout });
    function enter(line) {
      if (!controller) return stdin.write(line + "\n");
      controller.handlePaste(line);
      controller.handleKey("", { return: true });
    }
    const sent = [];
    const agent = createAgent(ui, {
      loadCustomTools: async () => [],
      executeLlmCall: async messages => {
        sent.push(messages);
        if (sent.length === 1) throw exhausted();
        if (sent.length === 2) {
          enter("check tomorrow's list");
          return calls("ask_user", { question: "Which folder?" });
        }
        return final("Finished the review.");
      },
    });
    try {
      await agent.start();
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await agent.submit("Review the checklists");
      const idle = ui.readLine();
      t.mock.timers.tick(1_500);
      t.mock.timers.reset();
      await until(() => controller ? ui.prompting : output.includes("Which folder?"));
      assert.equal(ui.pendingInput(), 1);
      enter("notes-folder");
      await until(() => !agent.busy);
      assert.match(JSON.stringify(sent[2]), /notes-folder/);
      assert.doesNotMatch(JSON.stringify(sent[2]), /check tomorrow's list/);
      assert.equal(await idle, "check tomorrow's list");
      assert.equal(ui.pendingInput(), 0);
    } finally { await agent.quit(); }
  });
}

async function pausedAgent(t) {
  const sent = [];
  const ui = mockUi({ also: ["beginRun", "endRun", "showStatus"] });
  const agent = createAgent(ui, {
    loadCustomTools: async () => [],
    executeLlmCall: async (messages) => {
      sent.push(messages);
      if (sent.length === 1) throw exhausted();
      return final("Finished the review.");
    },
  });
  t.after(() => agent.quit());
  await agent.start();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await agent.submit("Review the checklists");
  assert.deepEqual(outcomes(ui), ["Paused"]);
  return { agent, ui, sent, taskId: agent.sessionSnapshot().taskEvidence.taskId };
}

test("/stop cancels the automatic continuation", async t => {
  const { agent, ui, sent } = await pausedAgent(t);
  await agent.submit("/stop");
  assert.match(messages(ui, "SYSTEM").join("\n"), /will not continue automatically/);
  t.mock.timers.tick(1_500);
  assert.equal(agent.busy, false);
  assert.equal(sent.length, 1, "nothing ran after /stop");
});

for (const commands of [
  ["/status"],
  ["/staus"],
  ["/task", "/usage", "/context", "/context window", "/config MAX_CONTEXT_CHARS", "/model", "/tools status", "/help"],
  ["/task typo", "/new extra", "/learn", "/scope-drop missing", "/attach missing.txt", "/resume", "/continue 11111111-1111-1111-1111-111111111111"],
]) {
  test(`a quota retry survives ${commands.join(", ")} (#1282)`, async t => {
    const { agent, ui, sent, taskId } = await pausedAgent(t);
    for (const command of commands) await agent.submit(command);
    if (commands.includes("/status")) assert.ok(ui.events.some(([name]) => name === "showStatus"));
    if (commands.includes("/staus")) assert.match(messages(ui, "ERROR").at(-1), /Unknown command: \/staus/);
    assert.equal(sent.length, 1);
    t.mock.timers.tick(1_500);
    t.mock.timers.reset();
    assert.match(messages(ui, "SYSTEM").join("\n"), /Continuing the paused task/);
    await until(() => outcomes(ui).length === 2);
    assert.deepEqual(outcomes(ui), ["Paused", "Finished"]);
    assert.equal(sent.length, 2);
    assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
    assert.ok(!ui.events.some(([name, text]) => name === "activity" && text === "Automatic continuation cancelled."));
  });
}

for (const [input, expectedCalls] of [["Check the appendix now", 2], ["/continue", 2], ["/task new", 1],
  ["/new", 1], ["/config MAX_CONTEXT_CHARS 100000", 1], ["/attach next.txt", 1]]) {
  test(`${input} replaces a pending quota retry (#1282)`, async t => {
    const { agent, ui, sent } = await pausedAgent(t);
    if (input.startsWith("/attach")) writeFileSync(join(workspace, "next.txt"), "For the next message only");
    await agent.submit(input);
    assert.equal(sent.length, expectedCalls);
    t.mock.timers.tick(1_500);
    t.mock.timers.reset();
    assert.equal(agent.busy, false);
    assert.equal(sent.length, expectedCalls);
    assert.doesNotMatch(messages(ui, "SYSTEM").join("\n"), /Continuing the paused task/);
  });
}

for (const saved of [true, false]) {
  test(`a ${saved ? "saved report requires explicit resume" : "failed report leaves automatic resume in place"} after a quota pause`, async t => {
    const report = { label: "RUN REPORT", note: "Inbox check", text: "Two invoices need a reply." };
    const ui = mockUi({ also: ["beginRun", "endRun", "setContinuation"] });
    let calls = 0;
    const agent = createAgent(ui, {
      loadCustomTools: async () => [],
      executeLlmCall: async () => { if (++calls === 1) throw exhausted(); return final("Finished the checklist."); },
      saveRecovery(state, ...args) {
        if (!saved && state.messages.at(-1)?.content === report.text) throw new Error("disk full");
        return saveRecovery(state, ...args);
      },
    });
    try {
      await agent.start();
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await agent.submit("Review the checklist");
      assert.deepEqual(outcomes(ui), ["Paused"]);
      const taskId = agent.sessionSnapshot().taskEvidence.taskId;
      assert.equal(agent.postMessage(report), saved);
      const chip = ui.events.findLast(([event]) => event === "setContinuation")[1];
      assert.equal(chip.manual === true, saved);
      t.mock.timers.tick(1_500);
      t.mock.timers.reset();
      const notices = messages(ui, "SYSTEM").join("\n");
      assert.equal(notices.includes("Continuing the paused task"), !saved);
      assert.equal(notices.includes("will not continue automatically"), saved);
      if (saved) {
        const checkpoint = loadSession(agent.recoveryId);
        assert.equal(checkpoint.messages.at(-checkpoint.taskStart.fromEnd).content, "Review the checklist");
        assert.equal(agent.busy, false);
        await agent.submit("/continue");
      } else await until(() => outcomes(ui).length === 2);
      assert.deepEqual(outcomes(ui), ["Paused", "Finished"]);
      assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
    } finally { await agent.quit(); }
  });
}

test("unattended runs and limits without a known reset are not paused", async () => {
  const headlessUi = mockUi({ headless: true });
  const agent = createAgent(headlessUi, { executeLlmCall: async () => { throw exhausted(); }, loadCustomTools: async () => [], headless: true });
  await agent.start();
  await agent.submit("Scheduled work");
  assert.deepEqual(outcomes(headlessUi), ["Needs attention"]);
  agent.quit();
  const ui = mockUi();
  const other = createAgent(ui, { executeLlmCall: async () => { throw Object.assign(new Error("quota"), { usageLimit: true }); }, loadCustomTools: async () => [] });
  await other.start();
  await other.submit("Work");
  assert.deepEqual(outcomes(ui), ["Needs attention"]);
  other.quit();
});

test("a finished task keeps its full results on immediate continuation and after reopening twice", async t => {
  // Within what a request carries of one result (#793).
  const marker = "MIDDLE OF BIG FILE";
  const file = `START ${"x".repeat(5_500)}${marker}${"x".repeat(5_500)} END`;
  writeFileSync(join(workspace, "big.txt"), file);
  const sent = [];
  const api = async (messages) => {
    sent.push(messages.find(message => message.role === "tool")?.content);
    if (sent.length === 1) return calls("read_file", { path: "big.txt" });
    return final("Read it.");
  };
  const start = async () => {
    const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [] });
    t.after(() => agent.quit());
    await agent.start();
    return agent;
  };
  const agent = await start();
  await agent.submit("Read big.txt");
  assert.ok(sent[1].includes(marker));
  assert.doesNotMatch(sent[1], /omitted to save tokens/, "the current task sees its own result whole");
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  await agent.submit(`/continue ${taskId} and summarize it`);
  assert.equal(sent[2], sent[1]);
  const snapshot = agent.sessionSnapshot();
  assert.equal(snapshot.openTask, null, "the task finished successfully");
  // Reply records are bounded and can lose the first turn of a long task.
  // Only the persistent boundary can identify that turn here.
  const saved = saveSession({ ...snapshot, replyRecords: snapshot.replyRecords.slice(-1) });
  await agent.quit();

  const reopened = await start();
  await reopened.submit(`/resume ${saved.id}`);
  const checkpoint = reopened.recoveryId;
  assert.deepEqual(loadSession(checkpoint).taskStart, snapshot.taskStart);
  await reopened.submit(`/resume ${checkpoint}`);
  assert.notEqual(reopened.recoveryId, checkpoint);
  assert.equal(sent.length, 3, "neither resume sends a request");
  await reopened.submit(`/continue ${taskId} and summarize it`);
  assert.ok(sent[3].includes(marker), "reopening kept the middle of the task's read");
  assert.equal(sent[3], sent[2]);
  await reopened.submit("Something new");
  assert.match(sent[4], /omitted to save tokens/);
  assert.ok(!sent[4].includes(marker) && sent[4].length < sent[3].length - 7_000);
  const history = loadSession(reopened.recoveryId).messages;
  assert.ok(history.find(message => message.role === "tool").content.includes(file), "saved history stays whole");
});

test("shortening keeps both ends of a result and leaves other messages alone", () => {
  const items = [
    { role: "user", content: "A".repeat(10_000) },
    { role: "tool", tool_call_id: "1", content: `HEAD${"y".repeat(9_000)}TAIL` },
    { role: "user", content: "now" },
    { role: "tool", tool_call_id: "2", content: "z".repeat(9_000) },
  ];
  const lean = shortenEarlierResults(items, 2, 1_000);
  assert.equal(lean[0], items[0]);
  assert.ok(lean[1].content.startsWith("HEAD") && lean[1].content.endsWith("TAIL") && lean[1].content.length < 1_200);
  assert.equal(lean[3], items[3]);
  assert.equal(shortenEarlierResults(items, 2, 0), items);
});
