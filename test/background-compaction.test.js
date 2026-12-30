import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { setImmediate as nextTick } from "node:timers/promises";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const fixture = agentFixture("background-compaction");
const { CONFIG_DIR, CONFIG_PATH, MAX_SESSION_MESSAGES } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { loadSession, saveSession, listSessions } = await import("../src/sessions.js");
const { measureRequest, SUMMARY_INSTRUCTIONS, SUMMARY_PREFIX } = await import("../src/context.js");
const { final } = await import("./helpers/model-replies.js");
const { compactionThresholds, createBackgroundCompaction, planSummary } = await import("../src/agent/background-compaction.js");
const { memoryView } = await import("../src/memory.js");
const { backgroundRoute, withBackgroundModel } = await import("../src/agent/background-model.js");
mkdirSync(CONFIG_DIR, { recursive: true });

const settings = {
  backgroundCompaction: true, autoCompactTokens: 275_000, compaction: "model",
  keepRecentMessages: 8, contextBudget: { source: "model" }, maxContextChars: 384_000 * 3.5,
};
const reports = (count = 64) => Array.from({ length: count }, (_, i) => [
  { role: "user", content: "Check item " + i },
  { role: "assistant", content: "Report " + i + " " + "a".repeat(6800) + " UNIQUE_" + i + " " + "b".repeat(6800) },
]).flat();

test("thresholds use the current estimated input including the reserved output and smaller endpoint", () => {
  assert.deepEqual(compactionThresholds(settings), { prepare: 875_000, apply: 962_500 });
  assert.deepEqual(compactionThresholds(settings, 2), { prepare: 500_000, apply: 550_000 });
  assert.deepEqual(compactionThresholds({ ...settings, maxContextChars: 112_000 * 3.5 }),
    { prepare: 90_720 * 3.5, apply: 100_800 * 3.5 });
  assert.deepEqual(compactionThresholds({ ...settings, autoCompactTokens: 80_000 }), { prepare: 72_000 * 3.5, apply: 80_000 * 3.5 });
  for (const override of [{ contextBudget: { source: "unknown" } }, { maxContextChars: 20_000 }, { backgroundCompaction: false }]) {
    assert.equal(compactionThresholds({ ...settings, ...override }), null);
  }
});

test("a plan only replaces completed turns before the task, preserving the recent tail and all call/result pairs", async () => {
  const history = reports(4);
  history.splice(1, 0, { role: "assistant", tool_calls: [{ id: "x", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "x", content: "foo" });
  const signal = new AbortController().signal;
  const probe = (items) => items.length;
  assert.equal((await planSummary(history, 6, 2, 5, probe, signal)).cut, 6);
  assert.equal(await planSummary(history, 3, 2, 5, probe, signal), null);
  assert.equal(await planSummary(history, 8, 5, 5, probe, signal), null);
  assert.equal(history.length, 10);
});

async function rootChat(t, mode, summarize, extra = "", reply = "b".repeat(100_000)) {
  writeFileSync(CONFIG_PATH, baseConfig.replace("TOOL_MODE=native", "TOOL_MODE=" + mode) +
    "CONTEXT_TOKENS=400000\nLEARNING=off\n" + extra);
  process.env.TOOL_MODE = mode;
  const messages = reports();
  const taskNotes = [{ text: "Approved quantity 89452", source: "Order C5" }];
  const { id } = saveSession({ messages, toolMode: mode, model: "fixture", workspace: fixture.workspace, taskNotes });
  const sent = [], summaries = [];
  const api = async (messages, _, signal, options) => {
    if (messages.length === 1 && messages[0].content.startsWith(SUMMARY_INSTRUCTIONS)) {
      summaries.push({ messages, signal, options });
      return summarize(signal);
    }
    sent.push({ text: JSON.stringify(messages), chars: measureRequest(messages, mode === "native" ? options.tools : null).chars });
    return final(sent.length === 1 ? reply : "Received the correction.");
  };
  const agent = createAgent(recordingUi(), { executeLlmCall: api, loadCustomTools: async () => [], processHooks: false });
  t.after(() => agent.quit());
  await agent.start();
  await agent.submit("/resume " + id);
  assert.equal(summaries.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(agent.conversation.length, messages.length);
  await agent.submit("Check the current order.");
  assert.ok(sent[0].chars >= 875_000 && sent[0].chars < 962_500, String(sent[0].chars));
  return { agent, sent, summaries, id, taskNotes };
}

for (const mode of ["native", "bridge"]) test(mode + " prepares using a separate tool-free request and applies once without changing recovery", async t => {
  const { agent, sent, summaries, id, taskNotes } = await rootChat(t, mode, () => final("DECISION: keep the revised amount."));
  await t.waitFor(() => assert.ok(summaries.length === 1), { interval: 5 });
  assert.deepEqual(summaries[0].options.tools, []);
  assert.equal(summaries[0].options.tuning.maxTokens, 1500);
  assert.equal(agent.contextSnapshot().compactions, 0);
  await agent.submit("The amount changed. Keep reference 123456.");
  assert.equal(sent.length, 2);
  assert.equal(agent.contextSnapshot().compactions, 1);
  assert.ok(sent[1].chars < 962_500 * 0.8);
  assert.match(sent[1].text, /DECISION: keep the revised amount/);
  assert.doesNotMatch(sent[1].text, /UNIQUE_0 /);
  assert.match(sent[1].text, /UNIQUE_63 /);
  assert.match(sent[1].text, /Approved quantity 89452/);
  assert.match(sent[1].text, /reference 123456/);
  assert.ok(agent.contextSnapshot().request.chars < 962_500 * 0.8);
  await agent.submit("Read that correction back.");
  assert.match(sent[2].text, /DECISION: keep the revised amount/);
  assert.match(sent[2].text, /reference 123456/);
  assert.equal(summaries.length, 1);
  assert.equal(agent.conversation.length, 134);
  const saved = listSessions().filter(item => item.id !== id).map(item => loadSession(item.id))
    .find(item => item.messages.length === 134 && item.toolMode === mode);
  assert.ok(saved);
  assert.match(saved.messages[1].content, /UNIQUE_0 /);
  assert.equal(saved.messages[0].content.startsWith(SUMMARY_PREFIX), false);
  assert.deepEqual(saved.taskNotes, taskNotes);
  assert.equal(loadSession(id).messages.length, 128);
});

test("a pending summary never blocks a turn, and a hard burst aborts it without issuing a duplicate", async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve(final("LATE RECORD")));
  const { agent, sent, summaries } = await rootChat(t, "native", () => gate.promise);
  await t.waitFor(() => assert.ok(summaries.length === 1), { interval: 5 });
  await agent.submit("Next step.");
  assert.equal(sent.length, 2);
  assert.ok(sent[1].chars >= 962_500);
  assert.equal(agent.contextSnapshot().compactions, 0);
  agent.conversation.push({ role: "user", content: "Read more." }, { role: "assistant", content: "e".repeat(410_000) });
  await agent.submit("Continue after the large reply.");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].signal.aborted, true);
  assert.ok(sent[2].chars < settings.maxContextChars);
  assert.equal(agent.contextSnapshot().compactions, 1);
  gate.resolve(final("LATE RECORD"));
  await nextTick();
  assert.doesNotMatch(JSON.stringify(agent.conversation), /LATE RECORD/);
});

test("a delayed summary is charged once to the originating chat and never to the next turn", async t => {
  const gate = Promise.withResolvers();
  const reply = { ...final("Prepared once."), usage: { prompt_tokens: 4444, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1234 } } };
  t.after(() => gate.resolve(reply));
  const { agent, summaries } = await rootChat(t, "native", () => gate.promise,
    "PRICE_INPUT_PER_MTOK=1\nPRICE_OUTPUT_PER_MTOK=2\nPRICE_CACHED_INPUT_PER_MTOK=0.5\n");
  await t.waitFor(() => assert.equal(summaries.length, 1), { interval: 5 });
  await agent.submit("Continue while the summary is running.");
  gate.resolve(reply);
  await t.waitFor(() => assert.equal(agent.usageSnapshot().session.input, 4444), { interval: 5 });
  const { turn, session } = agent.usageSnapshot();
  assert.equal(turn.input, 0);
  assert.equal(session.requests, 1);
  assert.equal(session.cached, 1234);
  assert.equal(session.output, 30);
  assert.equal(session.cost, (4444 - 1234 + 0.5 * 1234 + 2 * 30) / 1_000_000);
  await agent.submit("Adopt the summary.");
  assert.equal(agent.contextSnapshot().compactions, 1);
  assert.equal(agent.usageSnapshot().session.requests, 1);
});

test("a rejected background summary keeps its usage in the original chat", async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve(final("Unused")));
  const { agent, summaries } = await rootChat(t, "native", () => gate.promise);
  await t.waitFor(() => assert.equal(summaries.length, 1), { interval: 5 });
  await agent.submit("Continue while the summary is running.");
  summaries[0].options.onRejectedUsage({ prompt_tokens: 120, completion_tokens: 45 });
  gate.reject(new Error("Provider rejected the reply."));
  await nextTick();
  const { turn, session } = agent.usageSnapshot();
  assert.equal(turn.requests, 0);
  assert.deepEqual([session.requests, session.input, session.output], [1, 120, 45]);
});

test("saved history pressure takes priority over a pending summary even when the request fits", async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve(final("Obsolete")));
  const { agent, summaries, sent } = await rootChat(t, "native", () => gate.promise);
  await t.waitFor(() => assert.equal(summaries.length, 1), { interval: 5 });
  while (agent.conversation.length <= MAX_SESSION_MESSAGES * 0.75) {
    agent.conversation.push({ role: "user", content: "Next item" }, { role: "assistant", content: "Checked" });
  }
  await agent.submit("Continue after many short turns.");
  assert.equal(summaries.length, 1);
  assert.ok(summaries[0].signal.aborted);
  assert.ok(agent.conversation.length <= MAX_SESSION_MESSAGES * 0.5 + 1);
  assert.equal(agent.contextSnapshot().compactions, 1);
  assert.match(sent[1].text, /Continue after many short turns/);
  assert.match(sent[1].text, /Approved quantity 89452/);
});

for (const action of ["stop", "reset", "resume", "quit"]) test(action + " discards a later answer from a background request", async t => {
  const gate = Promise.withResolvers();
  const late = final("OLD SUMMARY");
  t.after(() => gate.resolve(late));
  const { agent, summaries, id } = await rootChat(t, "native", () => gate.promise);
  await t.waitFor(() => assert.equal(summaries.length, 1), { interval: 5 });
  if (action === "stop") agent.cancel();
  if (action === "reset") await agent.submit("/new");
  if (action === "resume") await agent.submit("/resume " + id);
  if (action === "quit") await agent.quit();
  assert.ok(summaries[0].signal.aborted);
  const before = JSON.stringify(agent.conversation);
  gate.resolve(late);
  await nextTick();
  assert.equal(JSON.stringify(agent.conversation), before);
  assert.equal(agent.contextSnapshot().compactions, 0);
});

test("plain records can be prepared locally, and disabling preparation restores ordinary limits", async t => {
  for (const [extra, count] of [["COMPACTION=deterministic\n", 1], ["BACKGROUND_COMPACTION=0\n", 0]]) {
    const { agent, sent, summaries } = await rootChat(t, "native", () => final("Unexpected"), extra);
    for (let i = 0; i < 16; i++) await nextTick();
    await agent.submit("What changed?");
    assert.equal(summaries.length, 0);
    assert.equal(agent.contextSnapshot().compactions, count);
    assert.equal(sent[1].text.includes("GIZMO CONVERSATION SUMMARY"), count === 1);
    await agent.quit();
  }
});

function planningChat(callApi, extra = {}) {
  const history = [...reports(), { role: "user", content: "Latest direction" }];
  const ctx = { conversation: history, generation: 1, callApi, currentModel: () => "fixture", isHeadless: () => false,
    dependencies: {}, approvalPolicy: () => "ask", contextEndpoints: () => ({ kind: "api", endpoints: [] }),
    usage: { forRequest: () => () => false }, noteCompaction() {}, telemetry: { compacted() {} }, ui: { activity() {} }, ...extra };
  const frame = () => ({ history, tunables: { ...settings }, depth: 0, startMessage: history.at(-1), userMessage: history.at(-1),
    signal: new AbortController().signal, memoryGeneration: memoryView().generation });
  const service = createBackgroundCompaction(ctx);
  const turn = frame();
  const { view, limits } = service.open(turn);
  const size = items => measureRequest(items).chars;
  service.prepare(turn, view, limits, size);
  return { ctx, service, frame, limits, size, history };
}

test("model errors, empty and oversized replies retain a fitting plain record", async t => {
  for (const respond of [() => { throw new Error("offline"); }, () => final(" "), () => final("x".repeat(950_000))]) {
    let called = false;
    const { service, frame, limits, size } = planningChat(async () => { called = true; return respond(); });
    await t.waitFor(() => assert.ok(called), { interval: 5 });
    const turn = frame();
    service.open(turn);
    assert.equal(service.adopt(turn, limits, limits.apply - 1, size), null);
    const view = service.adopt(turn, limits, limits.apply, size);
    assert.ok(view[0].content.startsWith(SUMMARY_PREFIX));
    assert.doesNotMatch(view[0].content, /written by the model/);
    assert.equal(view.at(-1), turn.startMessage);
    assert.ok(size(view) < limits.apply * 0.8);
  }
});

test("replaced history, scope changes and new tasks cannot adopt stale work", async t => {
  for (const mutate of [
    ({ history }) => { history[0] = { ...history[0], content: "changed" }; },
    ({ history }) => { history[0].content = "changed in place"; },
    ({ ctx }) => ctx.generation++,
    ({ ctx }) => { ctx.currentModel = () => "changed"; },
    ({ ctx }) => { ctx.approvalPolicy = () => "different"; },
    (_, turn) => { turn.memoryGeneration = Symbol(); },
    (_, turn) => { turn.startMessage = turn.history[0]; },
    (_, turn) => { turn.tunables.keepRecentMessages = 128; },
  ]) {
    const gate = Promise.withResolvers();
    let signal;
    const chat = planningChat(async (_m, _fn, s) => { signal = s; return gate.promise; });
    await t.waitFor(() => assert.ok(Boolean(signal)), { interval: 5 });
    const turn = chat.frame();
    mutate(chat, turn);
    assert.equal(chat.service.open(turn).view, chat.history);
    assert.equal(signal.aborted, true);
    gate.resolve(final("Obsolete summary"));
    await nextTick();
    assert.equal(chat.service.adopt(turn, chat.limits, chat.limits.apply, chat.size), null);
  }
});

test("a second chat on the same provider uses its local record while one job is pending", async t => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const api = async () => { calls++; return gate.promise; };
  const first = planningChat(api);
  await t.waitFor(() => assert.ok(calls === 1), { interval: 5 });
  const second = planningChat(api);
  for (let i = 0; i < 12; i++) await nextTick();
  assert.ok(second.service.adopt(second.frame(), second.limits, second.limits.apply, second.size));
  assert.equal(calls, 1);
  first.service.cancel();
  gate.resolve(final("obsolete"));
  await nextTick();
  assert.equal(first.service.pending, false);
});

test("background reviews wait behind a summary and a cancelled review never starts", async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve(final("Ready")));
  let calls = 0;
  const { ctx } = planningChat(async () => { calls++; return gate.promise; });
  await t.waitFor(() => assert.equal(calls, 1), { interval: 5 });
  const route = backgroundRoute(ctx);
  const controller = new AbortController();
  const review = () => ++calls;
  const cancelled = withBackgroundModel(ctx, route, controller.signal, review);
  const waiting = withBackgroundModel(ctx, route, new AbortController().signal, review);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(calls, 1);
  gate.resolve(final("Ready"));
  assert.equal(await waiting, 2);
});
