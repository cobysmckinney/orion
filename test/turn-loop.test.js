// The agent's turn loop and tool dispatch (src/agent/turn-loop.js,
// src/agent/tool-dispatch.js): the no-progress stop, invalid and schema-
// violating native calls, verification rounds, cancelled tools, recovery
// saves and approvals asked one at a time.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { agentFixture } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";
agentFixture("turn-loop");
delete process.env.MODEL_RUNTIME;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH, PROVIDERS_PATH, SENT_RESULT_CHARS } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { stripStoredReasoning } = await import("../src/protocol.js");
mkdirSync(CONFIG_DIR, { recursive: true });
// LEARNING=off: these tests count model calls; a background learning review would add one.
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n";
function config(extra = "", base = baseConfig) { writeFileSync(CONFIG_PATH, base + extra); }
beforeEach(() => {
  config(); process.env.TOOL_MODE = "native"; process.env.MODEL = "fixture"; process.env.API_KEY = "fixture-not-a-secret";
  rmSync(APPROVALS_PATH, { force: true }); rmSync(PROVIDERS_PATH, { force: true });
});
function custom(name, execute, effect, parameters = { type: "object", properties: {}, additionalProperties: false }) {
  return { name, execute, definition: { type: "function", ...(effect ? { effect } : {}), function: { name, description: "Fixture operation", parameters } } };
}
function callsWith(...entries) {
  return finishReply({ role: "assistant", content: null, tool_calls: entries.map(([name, args], index) => ({
    id: `call-${Math.random().toString(36).slice(2)}-${index}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) } })) }, "tool_calls");
}
const calls = (...names) => callsWith(...names.map((name) => [name, {}]));
async function agentWith(api, tools = [], ui = approvingUi(), extra = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...extra });
  await agent.start();
  return { agent, ui };
}
const toolMessages = (agent) => agent.conversation.filter((message) => message.role === "tool");

// 7. Reasoning is not kept in finished turns.
test("stored reasoning is stripped from finished turns", async () => {
  assert.deepEqual(stripStoredReasoning([{ role: "assistant", content: "x", reasoning_content: "r", reasoning_details: [1] }]), [{ role: "assistant", content: "x" }]);
  let round = 0;
  const reasoned = (message) => ({ ...message, message: { ...message.message, reasoning_content: "secret plan", reasoning_details: [{ index: 0, text: "detail" }] } });
  const { agent } = await agentWith(async () => (++round === 1 ? reasoned(calls("reader")) : reasoned(final())),
    [custom("reader", () => ({ ok: true }), "read-only")]);
  await agent.submit("think and read");
  assert(agent.conversation.some((message) => message.role === "assistant"));
  assert(!JSON.stringify(agent.conversation).includes("secret plan"));
  assert(!agent.conversation.some((message) => "reasoning_details" in message));
});

// #791: a provider that refuses Gizmo's system message gets the
// instructions as user text: the request is built again and sent once more,
// and later requests in this process start that way.
test("a refused system message is sent again as user text, once, and remembered for the endpoint", async () => {
  config("", baseConfig.replace("MODEL=fixture", "MODEL=strict-fixture"));
  process.env.MODEL = "strict-fixture";
  const sent = [];
  const refuse = () => Object.assign(new Error("fixture.invalid refused the request (HTTP 400)."), { status: 400, failureKind: "bad_request",
    cause: new Error("400 System role not supported") });
  const { agent, ui } = await agentWith(async (messages) => {
    sent.push(messages.map((message) => message.role));
    if (messages[0].role === "system") throw refuse();
    return final("Hello.");
  });
  await agent.submit("hello");
  assert.deepEqual(sent, [["system", "user"], ["user"]]);
  assert.ok(ui.events.some(([name, text, tone]) => name === "activity" && /refused Gizmo's system message/.test(text) && tone === "warning"));
  assert.equal(agent.conversation.at(-1).content, "Hello.");
  await agent.submit("again");
  assert.deepEqual(sent.at(-1), ["user", "assistant", "user"]);
  assert.equal(sent.length, 3);
});

test("a refusal that is not about the system message is not retried as user text", async () => {
  const sent = [];
  const { agent } = await agentWith(async (messages) => {
    sent.push(messages[0].role);
    throw Object.assign(new Error("fixture.invalid refused the request (HTTP 400)."), { status: 400, failureKind: "bad_request", cause: new Error("400 invalid tool schema") });
  });
  await agent.submit("hello");
  assert.deepEqual(sent, ["system"]);
});

// 2. Repetition stops apply to consecutive repeats; mutations are not "no progress".
test("alternating identical read-only calls do not trip the no-progress stop", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 6 ? calls(requests % 2 ? "reader_a" : "reader_b") : final()),
    [custom("reader_a", () => ({ content: "A" }), "read-only"), custom("reader_b", () => ({ content: "B" }), "read-only")]);
  await agent.submit("alternate reads");
  assert.equal(requests, 7);
  assert(!ui.events.some((event) => event[1] === "ERROR"));
});

test("repeating an identical successful mutation is not stopped as no progress", async () => {
  let requests = 0, runs = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 4 ? calls("append_row") : final()),
    [custom("append_row", () => { runs++; return { ok: true }; }, "mutating")]);
  await agent.submit("append four rows");
  assert.equal(runs, 4);
  assert(!ui.events.some((event) => event[1] === "ERROR"));
});

test("non-consecutive identical failures do not stop the request", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 5 ? calls(requests % 2 ? "flaky" : "reader") : final()),
    [custom("flaky", () => ({ error: "nope" }), "read-only"), custom("reader", () => ({ content: `${requests}` }), "read-only")]);
  await agent.submit("retry around");
  assert.equal(requests, 6);
  assert(!ui.events.some((event) => event[1] === "ERROR"));
});

// 6. Malformed native calls are answered, not fatal.
test("a native call with invalid JSON gets a paired error result and the model can correct it", async () => {
  let requests = 0, runs = 0;
  const { agent } = await agentWith(async () => {
    requests++;
    if (requests === 1) return callsWith(["reader", "{not json"], ["reader", {}]);
    if (requests === 2) return calls("reader");
    return final();
  }, [custom("reader", () => { runs++; return { ok: true }; }, "read-only")]);
  await agent.submit("read");
  assert.equal(requests, 3);
  assert.equal(runs, 1, "nothing in the malformed reply ran");
  const results = toolMessages(agent).map((message) => JSON.parse(message.content));
  assert.match(results[0].error, /Invalid JSON/);
  assert.match(results[1].error, /another call/);
  const assistants = agent.conversation.filter((message) => message.tool_calls);
  assert.equal(toolMessages(agent).length, assistants.reduce((total, message) => total + message.tool_calls.length, 0));
});

test("a schema violation in native mode is answered and repeated violations stop with valid pairing", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => { requests++; return callsWith(["strict", { unexpected: true }]); },
    [custom("strict", () => ({ ok: true }), "read-only")]);
  await agent.submit("use strict");
  assert.equal(requests, 4);
  assert.equal(toolMessages(agent).length, 4);
  assert(ui.events.some((event) => event[1] === "ERROR" && /malformed tool calls/.test(event[2])));
});

// 9. No verification round for tools that cannot be verified.
test("a custom mutating tool without a verification path gets no follow-up round", async () => {
  let requests = 0;
  const { agent } = await agentWith(async () => (++requests === 1 ? calls("notify_team") : final("sent")),
    [custom("notify_team", () => ({ ok: true }), "mutating")]);
  await agent.submit("notify");
  assert.equal(requests, 2);
  assert(!agent.conversation.some((message) => typeof message.content === "string" && message.content.includes("unverified submitted action")));
});

// 10. Steps are always closed, also after /stop.
test("toolFinished is reported for a tool cancelled mid-flight", async () => {
  const ui = approvingUi(); const finished = [];
  ui.toolFinished = (tool, result) => finished.push([tool.name, result]);
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const { agent } = await agentWith(async () => calls("slow"), [custom("slow", (args, context) => {
    entered();
    return new Promise((resolve) => context.signal.addEventListener("abort", () => resolve({ late: true }), { once: true }));
  }, "read-only")], ui);
  const run = agent.submit("slow");
  await started;
  agent.cancel();
  await run;
  assert.equal(finished.length, 1);
  assert.equal(finished[0][0], "slow");
  assert.match(finished[0][1].error, /Cancelled/);
});

test("/stop ends the request while a call's approval detail never settles, and nothing is asked or run", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "stuck_detail", decision: "ask" }] }));
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let runs = 0;
  const tool = custom("stuck_detail", () => { runs++; return { ok: true }; }, "mutating");
  // A detail that waits on something that stopped answering (a hung page).
  tool.definition.approvalDetail = () => { entered(); return new Promise(() => {}); };
  const ui = approvingUi(); let asked = 0;
  ui.confirmTool = async () => { asked++; return true; };
  const { agent } = await agentWith(async () => calls("stuck_detail"), [tool], ui);
  const run = agent.submit("change it");
  await started;
  agent.cancel();
  const ended = await Promise.race([run.then(() => "ended"), new Promise((resolve) => setTimeout(() => resolve("still running"), 5000).unref())]);
  assert.equal(ended, "ended");
  assert.equal(asked, 0);
  assert.equal(runs, 0);
  assert.match(JSON.parse(toolMessages(agent).at(-1).content).error, /nothing executed/);
});

// 11 and 19. Recovery saves: /continue turns are saved; one save per batch.
test("/continue saves the follow-up before inference, then the completed reply", async () => {
  const saves = [];
  const { agent } = await agentWith(async () => final("ok"), [], approvingUi(), {
    saveRecovery: ({ messages }) => saves.push([messages.length, messages.at(-1).role, messages.at(-1).content]),
  });
  await agent.submit("first");
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  const before = saves.length;
  await agent.submit(`/continue ${taskId} follow up`);
  assert.deepEqual(saves.slice(before), [
    [agent.conversation.length - 1, "user", "follow up"],
    [agent.conversation.length, "assistant", "ok"],
  ]);
});

test("tool batches save recovery once before each dispatch and once after the reply", async () => {
  let saves = 0, requests = 0;
  const tools = [custom("reader", () => ({ ok: true }), "read-only"), custom("writer", () => ({ ok: true }), "mutating")];
  const { agent } = await agentWith(async () => (++requests === 1 ? calls("reader", "writer", "reader") : final()), tools, approvingUi(),
    { saveRecovery: () => { saves++; } });
  await agent.submit("read, write, read");
  // Three batches: three pre-dispatch saves, one after the reply's last
  // result, one at turn end (previously a second save after every batch).
  assert.equal(saves, 5);
});

// 16. Approval prompts never overlap.
test("concurrent read-only tools that need approval are asked one at a time", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "reader_a", decision: "ask" }, { tool: "reader_b", decision: "ask" }] }));
  const ui = approvingUi();
  let open = 0, maxOpen = 0, asked = 0;
  ui.confirmTool = async () => {
    asked++; open++; maxOpen = Math.max(maxOpen, open);
    await new Promise((resolve) => setTimeout(resolve, 20));
    open--; return true;
  };
  let requests = 0, runs = 0;
  const { agent } = await agentWith(async () => (++requests === 1 ? calls("reader_a", "reader_b") : final()),
    [custom("reader_a", () => { runs++; return { ok: true }; }, "read-only"), custom("reader_b", () => { runs++; return { ok: true }; }, "read-only")], ui);
  await agent.submit("read both");
  assert.equal(asked, 2);
  assert.equal(maxOpen, 1);
  assert.equal(runs, 2);
});

test("advancing event dates in text do not warn or stop a sequence of reads", async t => {
  let requests = 0;
  const events = ["2026-02-01T12:00:00Z", "2026-03-01T12:00:00Z", "2026-04-01T12:00:00Z"];
  const { agent } = await agentWith(async () => ++requests <= 3 ? calls("events") : final("Found three events."),
    [custom("events", () => ({ output: "Event starts " + events[requests - 1] }), "read-only")]);
  t.after(() => agent.quit());
  await agent.submit("Check the next three events");
  const results = toolMessages(agent).map(message => JSON.parse(message.content));
  assert.deepEqual(results.map(result => result.output), events.map(date => "Event starts " + date));
  assert.ok(results.every(result => !result.gizmo_note));
  assert.equal(agent.conversation.at(-1).content, "Found three events.");
});

test("five advancing deployment times interleaved with four constant reads are not a cycle", async t => {
  let requests = 0, deployments = 0;
  const { agent, ui } = await agentWith(async () => ++requests <= 9
    ? calls(requests % 2 ? "deployments" : "service") : final("Five deployments checked."), [
    custom("deployments", () => ({ items: [{ finished_at: `2026-04-0${++deployments}T12:00:00Z` }] }), "read-only"),
    custom("service", () => ({ status: "live" }), "read-only"),
  ]);
  t.after(() => agent.quit());
  await agent.submit("Check each deployment and the service");
  assert.equal(deployments, 5);
  assert.equal(toolMessages(agent).length, 9);
  assert.equal(requests, 10);
  assert.equal(agent.conversation.at(-1).content, "Five deployments checked.");
  assert.ok(!ui.events.some(event => event[1] === "ERROR"));
});

test("a longer cycle of identical read-only calls and results stops the request", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 20 ? calls(requests % 2 ? "reader_a" : "reader_b") : final()),
    [custom("reader_a", () => ({ content: "A" }), "read-only"), custom("reader_b", () => ({ content: "B" }), "read-only")]);
  await agent.submit("alternate reads forever");
  assert.equal(requests, 9, "the fifth identical reader_a result stops the request");
  assert(ui.events.some((event) => event[1] === "ERROR" && /going in circles/.test(String(event[2]))));
});

// At 9 ms this result just fits inline. At 10 ms only the timing changes,
// but the extra digit puts the same output in a saved file (#1192).
function atSaveThreshold(fields, payload) {
  const result = { ...fields, duration_ms: 9, [payload]: "" };
  result[payload] = "x".repeat(SENT_RESULT_CHARS - JSON.stringify(result).length);
  return result;
}

test("identical reads warn and stop when timing crosses the save threshold", async t => {
  const report = atSaveThreshold({ ok: true }, "content");
  let requests = 0;
  const { agent, ui } = await agentWith(async () => ++requests <= 9 ? calls("report") : final(), [
    custom("report", () => ({ ...report, duration_ms: requests % 2 ? 9 : 10 }), "read-only"),
  ]);
  t.after(() => agent.quit());
  await agent.submit("Check the report");
  assert.equal(requests, 3);
  const results = toolMessages(agent).map(message => JSON.parse(message.content));
  assert.equal(results[0].full_output_path, undefined);
  assert.equal(results[0].gizmo_note, undefined);
  assert.ok(results[1].full_output_path);
  assert.match(results[1].gizmo_note, /already returned this same result/);
  assert.ok(ui.events.some(event => event[1] === "ERROR" && /3 identical report operations/.test(event[2])));
});

test("alternating failed changes still stop when timing crosses the save threshold", async t => {
  config("MAX_CONTEXT_CHARS=400000\n");
  const failure = atSaveThreshold({ exit_code: 7 }, "stderr");
  let requests = 0, runs = 0;
  const fail = () => ({ ...failure, duration_ms: runs++ % 4 < 2 ? 9 : 10 });
  const { agent, ui } = await agentWith(async () => ++requests <= 14 ? calls(requests % 2 ? "write_a" : "write_b") : final(),
    [custom("write_a", fail, "mutating"), custom("write_b", fail, "mutating")]);
  t.after(() => agent.quit());
  await agent.submit("Try the two writes");
  assert.equal(runs, 9, "the fifth matching failure of write_a stops the cycle");
  assert.ok(ui.events.some(event => event[1] === "ERROR" && /going in circles/.test(event[2])));
  const results = toolMessages(agent).map(message => JSON.parse(message.content));
  assert.ok(results.every(result => result.exit_code === 7 && !result.outcome_unknown));
  assert.deepEqual(results.map(result => !!result.full_output_path), [false, false, true, true, false, false, true, true, false]);
});

// Both tools fail, so neither clears the cycle. A new saved file name is
// incidental, but a change in the middle of stderr is real progress (#1192).
for (const [size, changed, expected] of [[500, false, 9], [60_000, false, 9], [60_000, true, 11]]) {
  test(`alternating failed changes stop on the fifth matching result (${size} characters, ${changed ? "changed" : "constant"} stderr)`, async t => {
    config("MAX_CONTEXT_CHARS=400000\n");
    const half = "x".repeat(size / 2);
    let requests = 0, runs = 0;
    const fail = () => ({ exit_code: 2, duration_ms: ++runs, stderr: half + (changed && runs <= 2 ? "A" : "B") + half.slice(1) });
    const { agent, ui } = await agentWith(async () => ++requests <= 14 ? calls(requests % 2 ? "write_a" : "write_b") : final(),
      [custom("write_a", fail, "mutating"), custom("write_b", fail, "mutating")]);
    t.after(() => agent.quit());
    await agent.submit("Try the two writes");
    assert.equal(runs, expected);
    assert.equal(requests, expected);
    assert.ok(ui.events.some(event => event[1] === "ERROR" && /going in circles/.test(event[2])));
    const results = toolMessages(agent).map(message => JSON.parse(message.content));
    assert.equal(results.length, expected);
    assert.ok(results.every(result => result.exit_code === 2 && !result.outcome_unknown));
    const files = new Set(results.map(result => result.full_output_path).filter(Boolean));
    assert.equal(files.size, size === 500 ? 0 : expected);
  });
}

test("an approvals.json warning is shown once per session, not on every call", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: "not a list" }));
  let requests = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 3 ? calls(`reader_${requests}`) : final()),
    [1, 2, 3].map((index) => custom(`reader_${index}`, () => ({ content: `${index}` }), "read-only")));
  await agent.submit("read three things");
  // Rules that are not a list make a damaged file (src/core/store.js): set aside, and said once.
  assert.equal(ui.events.filter((event) => event[0] === "activity" && /approvals\.json could not be read .*kept as approvals\.json\.unreadable-/.test(String(event[1]))).length, 1);
});
