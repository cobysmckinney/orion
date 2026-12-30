// Real dispatch and the browser tool, with a local host in place of Electron.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";
import { standInBrowser } from "./helpers/browser-stand-in.js";

const { workspace } = agentFixture("browser-wait-dispatch");
process.env.GIZMO_SCHEDULED_CHILD = "1";
const stand = await standInBrowser();
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { setBrowserHost } = await import("../src/browser/host.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { toolFinishedOutput } = await import("../src/terminal-ui-shared.js");
const { createTelemetry } = await import("../src/telemetry.js");
const { isToolFailure, toolResultState } = await import("../src/tool-results.js");
const { final, scripted } = await import("./helpers/model-replies.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, baseConfig + "LEARNING=off\n");

let serial = 0;
const browser = (operation, args) => ["browser", { operation, tab: "t1", ...args }];
const download = browser("wait_for", { download: true });
const wait = browser("wait_for", { text: "Ready" });
const timedOut = { ok: true, satisfied: false, timed_out: true, tab: "t1" };
const calls = (...entries) => finishReply({ role: "assistant", content: null,
  tool_calls: entries.map(([name, args]) => ({ id: `wait-${++serial}`, type: "function",
    function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");

async function run(t, host, ...replies) {
  setBrowserHost({ run: host });
  t.after(() => setBrowserHost(null));
  const events = [];
  const desktop = createDesktopUI(event => events.push(event));
  const ui = approvingUi();
  ui.toolStarted = desktop.toolStarted;
  ui.toolFinished = desktop.toolFinished;
  const agent = createAgent(ui, { executeLlmCall: scripted(...replies, final()), loadCustomTools: async () => [] });
  t.after(() => agent.quit());
  await agent.start();
  await agent.submit("Wait in the browser, then create the folder when ready.");
  const messages = agent.conversation.filter(message => message.role === "tool");
  return { results: messages.map(message => JSON.parse(message.content)), ids: messages.map(message => message.tool_call_id),
    snapshot: agent.sessionSnapshot(), steps: events.filter(event => event.type === "step-finish") };
}

test("an ongoing browser download can be waited on again even with identical progress (#1106)", { skip: stand.skip }, async t => {
  const manager = stand.createBrowserManager({ profilePath: join(workspace, "profile") });
  t.after(() => manager.dispose());
  manager.attachWindow(new stand.StandInWindow());
  const url = "https://download.example/";
  const tab = manager.user.open(url);
  await stand.settle(2);
  const item = Object.assign(new EventEmitter(), {
    getFilename: () => "report.pdf", getTotalBytes: () => 100, getReceivedBytes: () => 100, setSavePath() {}, getURL: () => url,
  });
  stand.sessionEvents.emit("will-download", {}, item, stand.contentsOf(url));
  const poll = browser("wait_for", { tab, download: true, timeout_ms: 5 });
  let attempts = 0;
  const path = "after-download";
  const early = "before-download";
  const { results, steps, snapshot } = await run(t, (operation, args, context) => {
    if (++attempts === 6) item.emit("done", {}, "completed");
    return manager.run(operation, args, context);
  }, calls(poll, ["make_directory", { path: early }]), ...Array.from({ length: 4 }, () => calls(poll)),
  calls(poll, ["make_directory", { path }]));
  assert.equal(attempts, 6);
  assert.equal(results.length, 8);
  assert.equal(results[1].not_executed, true);
  assert.equal(existsSync(join(workspace, early)), false);
  assert.equal(results.filter(result => result.timed_out && !result.gizmo_note).length, 5);
  assert.match(results[0].note, /wait again/i);
  assert.equal(results.at(-2).download.state, "completed");
  assert.equal(steps.length, 7);
  assert.ok(steps.every(step => step.ok));
  assert.match(steps[0].summary, /still downloading/i);
  const actions = snapshot.replyRecords.at(-1).actions.filter(action => action.tool === "browser");
  assert.deepEqual(actions.map(action => action.state), Array(6).fill("completed"));
  assert.ok(existsSync(join(workspace, path)));
});

test("a saved wait keeps the download pending through repeated reads and holds the dependent write (#1106, #1192)", async t => {
  const progress = { ...timedOut, download: { state: "progressing", bytes: 50 }, details: Array(800).fill("x".repeat(100)) };
  const path = "after-saved-download", early = "before-saved-download";
  let attempts = 0;
  const { results, steps } = await run(t, () => ++attempts < 5 ? progress
    : { ok: true, satisfied: true, download: { state: "completed" } },
  calls(download, ["make_directory", { path: early }]), calls(download), calls(download), calls(download),
  calls(download, ["make_directory", { path }]));
  assert.equal(attempts, 5);
  assert.equal(results[1].not_executed, true);
  assert.equal(existsSync(join(workspace, early)), false);
  assert.equal(existsSync(join(workspace, path)), true);
  assert.ok(steps.every(step => step.ok));
  const waits = results.filter(result => result.timed_out);
  assert.equal(waits.length, 4);
  for (const result of waits) {
    assert.equal(toolResultState(result, { name: "browser", args: download[1] }), "waiting");
    assert.equal(result.gizmo_note, undefined);
    assert.deepEqual(JSON.parse(readFileSync(result.full_output_path, "utf8")), progress);
  }
});

test("a completed browser wait with an unmet condition keeps the read and skips the next change (#1106)", async t => {
  const path = "not-ready";
  const reply = calls(wait, browser("snapshot"), ["make_directory", { path }]);
  const { results, ids, steps, snapshot } = await run(t, op => op === "wait_for" ? timedOut : { ok: true, content: "Loading" }, reply);
  assert.deepEqual(ids, reply.message.tool_calls.map(call => call.id));
  assert.equal(results[0].satisfied, false);
  assert.equal(results[1].content, "Loading");
  assert.equal(results[2].not_executed, true);
  assert.match(results[2].error, /condition/);
  assert.equal(existsSync(join(workspace, path)), false);
  const step = steps.find(step => step.summary.includes("condition"));
  assert.ok(step);
  assert.equal(step.ok, true);
  assert.match(step.summary, /condition.*not met/i);
  const terminal = toolFinishedOutput({ name: "browser", args: wait[1] }, timedOut);
  assert.equal(terminal.failed, false);
  assert.equal(snapshot.replyRecords.at(-1).actions[0].state, "completed");
  assert.deepEqual(snapshot.taskEvidence.actions, []);
});

test("an actual timeout failure still stops repeated waits even if the download details change (#1106)", async t => {
  let attempts = 0;
  const { steps } = await run(t, () => ({ ...timedOut, ok: false, error: "Browser did not respond",
    download: { state: "progressing", bytes: ++attempts } }), ...Array.from({ length: 4 }, () => calls(download)));
  assert.equal(attempts, 3);
  assert.deepEqual(steps.map(step => step.ok), [false, false, false]);
});

for (const state of ["cancelled", "interrupted"]) {
  test(`a wait that saw a download end as ${state} cannot authorize a dependent write (#1106)`, async t => {
    // The browser reports satisfied when the download ends, even without a file.
    const path = `after-${state}`;
    const { results } = await run(t, () => ({ ok: true, satisfied: true, download: { state }, tab: "t1" }),
      calls(download, ["make_directory", { path }]));
    assert.equal(results[1].not_executed, true);
    assert.equal(existsSync(join(workspace, path)), false);
  });
}

test("only a completed wait can report an unmet condition without failing (#1106)", () => {
  const tool = { name: "browser", args: download[1] };
  const progress = { ...timedOut, download: { state: "progressing", bytes: 50 } };
  const telemetry = createTelemetry();
  telemetry.requestStarted("wait", "native");
  telemetry.toolFinished(tool, progress, 1);
  assert.equal(telemetry.snapshot().active_request.failures, 0);
  for (const [fields, state] of [
    [{ outcome_unknown: true }, "outcome_unknown"], [{ cancelled: true }, "outcome_unknown"],
    [{ error: "Browser lost" }, "outcome_unknown"], [{ timeout: true }, "outcome_unknown"],
    [{ ok: false }, "outcome_unknown"], [{ ok: undefined }, "outcome_unknown"],
    [{ exit_code: 2 }, "outcome_unknown"], [{ interrupted: true }, "outcome_unknown"],
    [{ result_omitted: true }, "outcome_unknown"], [{ satisfied: undefined }, "outcome_unknown"],
    [{ denied: true }, "not_executed"], [{ not_executed: true }, "not_executed"],
  ]) {
    const result = { ...progress, ...fields };
    assert.equal(toolResultState(result, tool), state, JSON.stringify(fields));
    assert.equal(isToolFailure(result, tool), true);
  }
  const click = { name: "browser", args: { operation: "click", tab: "t1", ref: "e1" } };
  assert.equal(toolResultState(progress, click), "outcome_unknown");
  assert.equal(toolResultState(progress, { name: "custom", args: download[1] }), "outcome_unknown");
  telemetry.toolFinished(click, progress, 1);
  assert.equal(telemetry.snapshot().active_request.failures, 1);
});

test("a timed-out browser wait cannot release the retry of a change with a lost receipt (#1106)", async t => {
  const click = browser("click", { ref: "e1" });
  let clicks = 0;
  const { results, snapshot } = await run(t, op => {
    if (op === "wait_for") return timedOut;
    clicks++;
    return { outcome_unknown: true, error: "Lost receipt" };
  }, calls(click), calls(wait), calls(click));
  assert.equal(clicks, 1);
  assert.equal(results[2].blocked_by_unknown, true);
  assert.deepEqual(snapshot.taskEvidence.actions.map(action => action.state), ["outcome_unknown"]);
});
