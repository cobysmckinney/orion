// Live step completion and approval state, with a scripted model and no
// wall-clock sleeps. The order on screen can differ from the model's calls.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";
import { askBefore } from "./helpers/approval-rules.js";

const { quitAfter } = agentFixture("tool-progress");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { WAITING_FOR_ANSWER } = await import("../src/approval-wording.js");
const { loadApprovalRules } = await import("../src/approvals.js");
const { createAgent } = await import("../src/agent.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { finishReply } = await import("../src/api.js");
const { final, scripted } = await import("./helpers/model-replies.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, baseConfig);

function tool(name, execute, effect = "read-only") {
  return { name, execute, definition: { type: "function", effect, function: { name, description: "Fixture operation",
    parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}

async function start(tools, ui = recordingUi({ also: ["toolStarted", "toolFinished"] }), calls = tools) {
  const tool_calls = calls.map(({ name }, index) => ({
    type: "function", id: `id-${index}`, function: { name, arguments: "{}" },
  }));
  const reply = finishReply({ role: "assistant", content: null, tool_calls }, "tool_calls");
  const agent = quitAfter(createAgent(ui, { executeLlmCall: scripted(reply, final()), loadCustomTools: async () => tools }));
  await agent.start();
  return { agent, ui };
}

const state = (ui) => ui.events.findLast(([name]) => name === "setState")?.[1];
const finished = (ui) => ui.events.filter(([name]) => name === "toolFinished").map(([, call]) => call.name);
const results = (agent) => agent.conversation.filter(message => message.role === "tool");

test("parallel steps finish as they settle, with their own times and ordered history even on failure", async (t) => {
  const slow = Promise.withResolvers();
  const quick = Promise.withResolvers();
  const events = [];
  const { agent } = await start([
    tool("slow", () => slow.promise),
    tool("quick", () => { quick.resolve(); return { ok: true }; }),
    tool("broken", () => { throw new Error("fixture failed"); }),
  ], createDesktopUI(event => events.push(event)));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const run = agent.submit("Run the reads together");
  await quick.promise;
  await setImmediate();
  const labels = new Map(events.filter(event => event.type === "step-start").map(event => [event.id, event.label]));
  const steps = () => events.filter(event => event.type === "step-finish").map(event => [labels.get(event.id), event.ok, event.duration_ms]);
  const early = steps().sort();
  const remaining = events.findLast(event => event.type === "state").phase;
  t.mock.timers.tick(5_000);
  slow.resolve({ text: "slow result" });
  await run;
  assert.deepEqual(early, [["broken", false, 0], ["quick", true, 0]]);
  assert.match(remaining, /slow/);
  assert.deepEqual(steps().sort(), [...early, ["slow", true, 5_000]]);
  assert.deepEqual(results(agent).map(message => [message.tool_call_id, JSON.parse(message.content)]), [
    ["id-0", { text: "slow result" }], ["id-1", { ok: true }], ["id-2", { error: "fixture failed" }],
  ]);
  assert.deepEqual(agent.debugState().tool_timeline.map(({ tool, ok, duration_ms }) => [tool, ok, duration_ms]),
    [["slow", true, 5_000], ["quick", true, 0], ["broken", false, 0]]);
});

test("a later read that finishes first keeps its repeat note in model order", async () => {
  const slow = Promise.withResolvers();
  const quick = Promise.withResolvers();
  let count = 0;
  const read = tool("same_read", () => {
    if (++count === 1) return slow.promise;
    quick.resolve();
    return { text: "same" };
  });
  const { agent, ui } = await start([read], undefined, [read, read]);
  const run = agent.submit("Read twice");
  await quick.promise;
  await setImmediate();
  slow.resolve({ text: "same" });
  await run;
  assert.deepEqual(ui.events.filter(([name]) => name === "toolFinished").map(([, call]) => call.id), ["id-1", "id-0"]);
  const [first, second] = results(agent).map(message => JSON.parse(message.content));
  assert.deepEqual(first, { text: "same" });
  assert.match(second.orion_note, /same result/);
});

test("a step display error cannot end the request while another call is still running", async () => {
  const slow = Promise.withResolvers();
  const displayed = Promise.withResolvers();
  const ui = recordingUi({ also: ["endRun"] });
  ui.toolFinished = ({ name }) => {
    if (name === "quick") { displayed.resolve(); throw new Error("fixture display failure"); }
    ui.events.push(["finished", name]);
  };
  const { agent } = await start([tool("quick", () => ({ ok: true })), tool("slow", () => slow.promise)], ui);
  const run = agent.submit("Read both");
  await displayed.promise;
  await setImmediate();
  slow.resolve({ ok: true });
  await run;
  assert.deepEqual(ui.events.filter(([name]) => name === "finished" || name === "endRun").map(([name]) => name),
    ["finished", "endRun"]);
});

for (const decision of [true, "always", false]) {
  test(`approval ${decision} clears the waiting status before the handler or denial`, async () => {
    await askBefore("change");
    const ui = recordingUi();
    const phases = [];
    ui.confirmTool = async () => { phases.push(state(ui)); return decision; };
    ui.toolFinished = () => phases.push(state(ui));
    const { agent } = await start([tool("change", () => { phases.push(state(ui)); return { ok: true }; }, "mutating")], ui);
    await agent.submit("Make the change");
    assert.equal(phases.shift(), WAITING_FOR_ANSWER);
    assert.equal(phases.length, decision ? 2 : 1);
    for (const phase of phases) assert.match(phase, /change/);
    const result = JSON.parse(results(agent)[0].content);
    assert.equal(decision ? result.ok : result.denied, true);
    assert.equal(loadApprovalRules().rules.some(rule => rule.decision === "allow" && rule.tool === "change"), decision === "always");
  });
}

test("finishing an approved read keeps a second pending approval visible", async () => {
  await askBefore("first_read", "second_read");
  const second = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const ui = recordingUi({ also: ["toolFinished"] });
  ui.confirmTool = ({ name }) => {
    if (name === "first_read") return true;
    second.resolve();
    return answer.promise;
  };
  let resumed;
  const { agent } = await start([
    tool("first_read", () => ({ ok: true })),
    tool("second_read", () => { resumed = state(ui); return { ok: true }; }),
  ], ui);
  const run = agent.submit("Read both");
  await second.promise;
  await setImmediate();
  const waiting = state(ui);
  const early = finished(ui);
  answer.resolve(true);
  await run;
  assert.deepEqual(early, ["first_read"]);
  assert.equal(waiting, WAITING_FOR_ANSWER);
  assert.match(resumed, /second_read/);
});

test("stop while awaiting approval closes the step without restoring a running status", async () => {
  await askBefore("change");
  const prompted = Promise.withResolvers();
  const ui = recordingUi({ also: ["toolFinished"] });
  ui.confirmTool = () => { prompted.resolve(); return new Promise(() => {}); };
  let ran = false;
  const { agent } = await start([tool("change", () => { ran = true; }, "mutating")], ui);
  const run = agent.submit("Change it");
  await prompted.promise;
  assert.equal(state(ui), WAITING_FOR_ANSWER);
  agent.cancel();
  await run;
  assert.equal(ran, false);
  assert.deepEqual(finished(ui), ["change"]);
  assert.equal(JSON.parse(results(agent)[0].content).not_executed, true);
  assert.deepEqual(ui.events.filter(([name]) => name === "setState").slice(-2).map(([, phase]) => phase), ["Stopping", "Ready"]);
});
