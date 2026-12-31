// The CSV batch ledger's stored source binding, results CSV and links from
// browser / graph_request calls (src/features/batch-ledger.js). Runs the real
// agent with a scripted model; the browser exists only in the desktop app,
// so its links are checked through the same feature hooks the dispatcher calls.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";
import { askBefore } from "./helpers/approval-rules.js";

const { workspace } = agentFixture("batch-ledger");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final, callsWith, scripted: replies } = await import("./helpers/model-replies.js");
const { TOOL_DEFINITIONS, isReadOnlyTool } = await import("../src/tool-definitions.js");
const { collectCsvBatch } = await import("../src/document-extraction.js");
const { createTaskEvidence } = await import("../src/task-evidence.js");
const { fileRevision } = await import("../src/file-writes.js");
const features = await import("../src/features/index.js");
const { accountBatch, validateBatch, createBatch } = await import("../src/features/batch-accounting.js");
const ledgerFeature = (await import("../src/features/batch-ledger.js")).default;
const { pathHasSymlink } = await import("../src/features/batch-ledger.js");
mkdirSync(CONFIG_DIR);
beforeEach(() => writeFileSync(CONFIG_PATH, baseConfig));

// Runs one turn whose model makes the calls `next(state)` returns, one per
// round, until it returns null. Returns the agent and every tool result.
async function scripted(next, ui = approvingUi()) {
  let step = 0, agent;
  agent = createAgent(ui, { executeLlmCall: async () => {
    const call = next(agent.sessionSnapshot().taskBatch, step);
    if (!call) return final();
    step++;
    return finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${step}`, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }, "tool_calls");
  }, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Work through the CSV rows");
  const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  return { agent, results };
}

const csvLines = (text) => text.trim().split(/\r\n/).map((line) => line.split(","));
const methodParameters = count => Object.fromEntries(Array.from({ length: count }, (_, i) => [`key_${i}`, `value ${i}`]));

test("after batch_begin the other batch tools need only revision, and batch_export's CSV matches batch_report", async () => {
  const source = join(workspace, "people.csv");
  const fileA = join(workspace, "out-a.txt"), fileB = join(workspace, "out-b.txt"), fileC = join(workspace, "out-c.txt");
  writeFileSync(source, `person_id,destination\np1,${fileA}\np2,${fileB}\np3,${fileC}\n`);
  const parameters = { output_path_column: "destination", ...methodParameters(19) };
  const base = { path: source, id_column: "person_id", method_version: "enter-v1", parameters: JSON.stringify(parameters) };
  const exported = join(workspace, "results.csv");
  const { agent, results } = await scripted((ledger, step) => {
    const revision = ledger?.inputRevision;
    return [
      ["batch_begin", base],
      ["batch_interpret", { revision, max_items: 3, results: [{ id: "p1", decision: "propose", label: "enter" }, { id: "p2", decision: "propose", label: "enter" }, { id: "p3", decision: "defer" }] }],
      ["batch_read", { revision, start: 1 }],
      ["edit_file", { path: fileA, old_str: "", new_str: "one", batch_link: JSON.stringify({ revision, row_id: "p1" }) }],
      ["batch_report", { revision }],
      ["batch_export", { revision, output_path: exported }],
      ["batch_export", { revision, output_path: exported }],
      ["batch_report", { revision, path: source }],
      ["batch_export", { revision, output_path: source, overwrite: true }],
    ][step] ?? null;
  });
  const [begun, interpreted, read, edited, report, exportResult, again, partial, overSource] = results;
  assert.equal(begun.action, "batch_started");
  assert.equal(interpreted.action, "batch_interpreted", JSON.stringify(interpreted));
  assert.equal(read.action, "batch_read_state");
  assert.equal(edited.error, undefined, JSON.stringify(edited));
  assert.equal(readFileSync(fileA, "utf8"), "one");
  assert.equal(report.action, "batch_reported");
  assert.deepEqual(report.counts, { collected: 3, interpreted: 3, proposed: 2, applied: 1, verified: 0, deferred: 1, untouched: 0 });

  assert.equal(exportResult.action, "batch_exported", JSON.stringify(exportResult));
  assert.deepEqual(exportResult.counts, report.counts);
  const rows = csvLines(readFileSync(exported, "utf8"));
  assert.deepEqual(rows, [
    ["person_id", "decision", "label", "effect"],
    ["p1", "propose", "enter", "applied"],
    ["p2", "propose", "enter", ""],
    ["p3", "defer", "", ""],
  ]);
  // The file's own counts are batch_report's.
  const body = rows.slice(1);
  assert.equal(body.length, report.counts.collected);
  assert.equal(body.filter((row) => row[1] === "propose").length, report.counts.proposed);
  assert.equal(body.filter((row) => row[1] === "defer").length, report.counts.deferred);
  assert.equal(body.filter((row) => ["applied", "verified"].includes(row[3])).length, report.counts.applied);

  assert.match(again.error, /exists; pass overwrite/);
  assert.equal(again.not_executed, true);
  assert.match(partial.error, /all of path, id_column, method_version and parameters, or none/);
  assert.match(overSource.error, /not be the source CSV/);
  assert.match(readFileSync(source, "utf8"), /^person_id,destination/);
  // The ledger keeps its binding through the session, and validates it.
  const saved = agent.sessionSnapshot().taskBatch;
  assert.equal(saved.binding.idColumn, "person_id");
  assert.deepEqual(saved.binding.parameters, parameters);
  const serialized = JSON.parse(JSON.stringify(saved));
  const restored = validateBatch(serialized);
  assert.equal(restored.binding.path, saved.binding.path);
  assert.deepEqual(restored.binding.parameters, parameters);
  const states = features.createFeatureStates("restored");
  features.restoreFeatureSessionFields(states, { taskBatch: restored }, saved.taskId);
  const handlers = features.bindFeatureHandlers(states, "restored", { taskId: () => saved.taskId });
  const resumed = handlers.batch_report({ revision: saved.inputRevision }, { signal: new AbortController().signal });
  assert.equal(resumed.action, "batch_reported");
  // Gizmo looked at the written file itself when the turn ended.
  assert.deepEqual(resumed.counts, { ...report.counts, verified: 1 });
  serialized.binding.parameters.extra = "twenty-one";
  assert.throws(() => validateBatch(serialized), /schema/);
  assert.throws(() => validateBatch({ ...saved, binding: { ...saved.binding, extra: 1 } }), /schema/);
  assert.throws(() => validateBatch({ ...saved, binding: { ...saved.binding, parameters: { Bad: "x" } } }), /schema/);
  for (const key of ["source_sha256", "source_path_sha256", "id_column"]) {
    const reserved = { [key]: "reserved" };
    assert.throws(() => validateBatch({ ...saved, binding: { ...saved.binding, parameters: reserved } }), /schema/);
    const refused = handlers.batch_begin({ ...base, parameters: JSON.stringify(reserved) }, { signal: new AbortController().signal });
    assert.match(refused.error, /Invalid batch parameters/);
    assert.equal(states["batch-ledger"].ledger, restored);
  }
  await agent.quit();
});

for (const size of [17, 18, 20, 21]) {
  test(`batch setup counts ${size} public parameters separately from the three source fields`, () => {
    const path = join(workspace, `parameter-limit-${size}.csv`);
    const csv = "id,text\nr1,value\n";
    writeFileSync(path, csv);
    const parameters = methodParameters(size);
    const base = { path, id_column: "id", method_version: "m1", parameters: JSON.stringify(parameters) };
    const context = { taskId: "task-parameters", signal: new AbortController().signal, state: ledgerFeature.createState() };
    const { handlers } = ledgerFeature;
    const result = handlers.batch_begin(base, context);
    if (size > 20) {
      assert.match(result.error, /Invalid batch parameters/);
      assert.equal(context.state.ledger, null);
      return;
    }
    assert.equal(result.action, "batch_started", JSON.stringify(result));
    const { revision } = result;
    const { ledger } = context.state;
    // The original revision sorted the public and host fields together.
    const combined = { ...parameters, source_sha256: fileRevision(csv), source_path_sha256: fileRevision(path), id_column: "id" };
    const sorted = Object.entries(combined).sort(([a], [b]) => a.localeCompare(b));
    assert.equal(ledger.parametersRevision, fileRevision(JSON.stringify(sorted)));
    assert.deepEqual(ledger.binding.parameters, parameters);
    const reversed = Object.fromEntries(Object.entries(parameters).reverse());
    assert.equal(handlers.batch_report({ ...base, revision, parameters: JSON.stringify(reversed) }, context).action, "batch_reported");
    assert.match(handlers.batch_report({ ...base, revision, parameters: JSON.stringify({ ...parameters, key_0: "changed" }) }, context).error, /resume mismatch/);
    writeFileSync(path, "id,changed\nr1,value\n");
    assert.match(handlers.batch_report({ revision }, context).error, /resume mismatch/);
    assert.equal(context.state.ledger, ledger);
  });
}

// Give each tool the first look after a delegated read. An intervening call
// could refresh stale counts before the export and hide the discrepancy.
for (const first of ["batch_export", "batch_report", "batch_read"]) for (const matches of [true, false]) {
  test(`${first} reflects a delegated read immediately (revision matches: ${matches})`, async () => {
    const stem = `delegated-${first}-${matches}`;
    const path = join(workspace, `${stem}.csv`);
    const file = join(workspace, `${stem}.txt`);
    const output = join(workspace, `${stem}-results.csv`);
    writeFileSync(path, `id,destination\na,${file}\n`);
    const ui = approvingUi();
    let read;
    ui.toolFinished = (tool, result, nested) => {
      if (nested?.agent === "verifier" && tool.name === "read_file") read = result;
    };
    const { agent, results } = await scripted((ledger, step) => {
      const revision = ledger?.inputRevision;
      const exportCall = ["batch_export", { revision, output_path: output }];
      if (step === 4 && !matches) writeFileSync(file, "someone else's change");
      return [
        ["batch_begin", { path, id_column: "id", method_version: "write-v1", parameters: '{"output_path_column":"destination"}' }],
        ["batch_interpret", { revision, max_items: 1, results: [{ id: "a", decision: "propose", label: "write" }] }],
        ["edit_file", { path: file, old_str: "", new_str: "written", batch_link: JSON.stringify({ revision, row_id: "a" }) }],
        ["delegate_task", { agent: "verifier", task: "Read the output file" }],
        ["read_file", { filename: file }],
        ["submit_report", { status: "complete", summary: "Read the file." }],
        first === "batch_export" ? exportCall : [first, { revision, ...(first === "batch_read" && { start: 1 }) }],
        ["batch_report", { revision }],
        first === "batch_export" ? null : exportCall,
      ][step];
    }, ui);
    const [,, edit, delegated, immediate, report, laterExport] = results;
    const receipt = agent.sessionSnapshot().taskEvidence.actions[0];
    await agent.quit();
    assert.equal(delegated.action, "agent_report");
    assert.ok(read?.revision);
    assert.equal(read.revision === edit.revision, matches);
    assert.equal(receipt.state, matches ? "verified" : "submitted");
    const state = matches ? "verified" : "applied";
    const counts = { collected: 1, interpreted: 1, proposed: 1, applied: 1, verified: matches ? 1 : 0, deferred: 0, untouched: 0 };
    assert.deepEqual(immediate.counts, counts);
    if (first !== "batch_export") assert.equal(immediate.rows[0].effect_state, state);
    assert.deepEqual(report.counts, counts);
    assert.equal(report.rows[0].effect_state, state);
    const exported = first === "batch_export" ? immediate : laterExport;
    assert.equal(exported.action, "batch_exported");
    assert.deepEqual(exported.counts, counts);
    assert.deepEqual(csvLines(readFileSync(output, "utf8")), [["id", "decision", "label", "effect"], ["a", "propose", "write", state]]);
  });
}

for (const [idColumn, expected] of [
  ["decision", ["decision", "result_decision", "label", "effect"]],
  ["label", ["label", "decision", "result_label", "effect"]],
  ["effect", ["effect", "decision", "label", "result_effect"]],
  ["Decision", ["Decision", "decision", "label", "effect"]],
]) {
  test(`a results CSV can start a new batch using the original ID column ${idColumn}`, async () => {
    const path = join(workspace, `headers-${expected.join("-")}.csv`);
    const output = join(workspace, `results-${expected.join("-")}.csv`);
    writeFileSync(path, `${idColumn},name\np1,A\np2,B\np3,C\n`);
    const base = { path, id_column: idColumn, method_version: "enter-v1", parameters: "{}" };
    const context = { taskId: "task-headers", signal: new AbortController().signal, state: ledgerFeature.createState() };
    const { handlers } = ledgerFeature;
    const { revision } = handlers.batch_begin(base, context);
    const result = handlers.batch_interpret({ revision, max_items: 3, results: [
      { id: "p1", decision: "propose", label: "enter" }, { id: "p2", decision: "propose", label: "enter" }, { id: "p3", decision: "defer" },
    ] }, context);
    assert.equal(result.action, "batch_interpreted");
    const exported = await handlers.batch_export({ revision, output_path: output }, context);
    assert.equal(exported.action, "batch_exported");
    assert.deepEqual(exported.counts, result.counts);
    const input = { ...base, path: output };
    const { header, source } = collectCsvBatch(input);
    assert.deepEqual(header, expected);
    assert.deepEqual(source.map(row => row.id), ["p1", "p2", "p3"]);
    assert.deepEqual(source.map(row => JSON.parse(row.content)), [
      ["p1", "propose", "enter", ""], ["p2", "propose", "enter", ""], ["p3", "defer", "", ""],
    ]);
    const imported = handlers.batch_begin(input, { ...context, taskId: "task-import", state: ledgerFeature.createState() });
    assert.equal(imported.action, "batch_started");
    assert.deepEqual(imported.next_ids, ["p1", "p2", "p3"]);
  });
}

for (const [kind, edit] of [
  ["identical", { old_str: "before", new_str: "before" }],
  ["normalized", { old_str: "before\r\n", new_str: "before\n" }],
  ["overwritten", { old_str: "", new_str: "before\r\n", overwrite: true, expected_revision: fileRevision("before\r\n") }],
]) {
  test(`an unchanged linked edit (${kind}) leaves the row open and only the correction verifies`, async () => {
    const path = join(workspace, `${kind}.csv`), file = join(workspace, `${kind}.txt`);
    const before = join(workspace, `${kind}-before.csv`), after = join(workspace, `${kind}-after.csv`);
    writeFileSync(path, `id,destination\na,${file}\n`);
    writeFileSync(file, "before\r\n");
    const { agent, results } = await scripted((ledger, step) => {
      const revision = ledger?.inputRevision;
      const link = { path: file, batch_link: JSON.stringify({ revision, row_id: "a" }) };
      return [
        ["batch_begin", { path, id_column: "id", method_version: "write-v1", parameters: '{"output_path_column":"destination"}' }],
        ["batch_interpret", { revision, max_items: 1, results: [{ id: "a", decision: "propose", label: "write" }] }],
        ["edit_file", { ...link, ...edit }],
        ["read_file", { filename: file }],
        ["batch_export", { revision, output_path: before }],
        ["batch_report", { revision }],
        ["edit_file", { ...link, old_str: "before", new_str: "after" }],
        ["read_file", { filename: file }],
        ["batch_export", { revision, output_path: after }],
        ["batch_report", { revision }],
      ][step];
    });
    const [,, unchanged, firstRead, firstExport, firstReport, corrected, read, exported, report] = results;
    const { taskBatch, taskEvidence } = agent.sessionSnapshot();
    await agent.quit();
    assert.equal(unchanged.action, "unchanged");
    assert.equal(firstRead.revision, fileRevision("before\r\n"));
    const counts = { collected: 1, interpreted: 1, proposed: 1, applied: 0, verified: 0, deferred: 0, untouched: 0 };
    assert.deepEqual(firstExport.counts, counts);
    assert.deepEqual(firstReport.counts, counts);
    assert.equal(firstReport.rows[0].effect_state, "not_executed");
    assert.deepEqual(csvLines(readFileSync(before, "utf8"))[1], ["a", "propose", "write", "not_executed"]);
    assert.equal(corrected.action, "modified");
    assert.equal(readFileSync(file, "utf8"), "after\r\n");
    assert.equal(read.revision, corrected.revision);
    const edits = taskEvidence.actions.filter(action => action.name === "edit_file");
    assert.deepEqual(edits.map(action => [action.state, action.unchanged]), [["submitted", true], ["verified", undefined]]);
    assert.notEqual(edits[0].id, edits[1].id);
    assert.deepEqual(taskBatch.rows[0].effect, { actionId: edits[1].id, state: "verified" });
    assert.deepEqual(report.counts, { ...counts, applied: 1, verified: 1 });
    assert.deepEqual(exported.counts, report.counts);
    assert.deepEqual(csvLines(readFileSync(after, "utf8"))[1], ["a", "propose", "write", "verified"]);
  });
}

test("a saved unchanged edit can be corrected on the first call after resume while unknown edits stay blocked", async () => {
  const { saveSession } = await import("../src/sessions.js");
  const path = join(workspace, "prior.csv"), a = join(workspace, "prior-a.txt"), b = join(workspace, "prior-b.txt");
  writeFileSync(path, `id,destination\na,${a}\nb,${b}\n`);
  writeFileSync(a, "old");
  writeFileSync(b, "old");
  const context = { taskId: "task-prior", signal: new AbortController().signal, state: ledgerFeature.createState() };
  const { handlers } = ledgerFeature;
  const { revision } = handlers.batch_begin({ path, id_column: "id", method_version: "write-v1", parameters: '{"output_path_column":"destination"}' }, context);
  handlers.batch_interpret({ revision, max_items: 2, results: ["a", "b"].map(id => ({ id, decision: "propose", label: "write" })) }, context);
  const evidence = createTaskEvidence(context.taskId);
  const unchanged = evidence.record("edit_file", { path: a }, { action: "unchanged" }, "mutating");
  const unknown = evidence.record("edit_file", { path: b }, { outcome_unknown: true }, "mutating");
  // Older sessions counted the first receipt as an applied edit.
  const taskBatch = JSON.parse(JSON.stringify(context.state.ledger));
  taskBatch.rows[0].effect = { actionId: unchanged.id, state: "applied" };
  taskBatch.rows[1].effect = { actionId: unknown.id, state: "unknown" };
  const saved = saveSession({ messages: [{ role: "user", content: "Write both rows" }], toolMode: "native", taskBatch, taskEvidence: evidence.snapshot() });
  const correct = (file, row_id) => callsWith("edit_file", { path: file, old_str: "old", new_str: "new", batch_link: JSON.stringify({ revision, row_id }) });
  const agent = createAgent(approvingUi({ recordReset: true }), {
    executeLlmCall: replies(correct(a, "a"), callsWith("read_file", { filename: a }), callsWith("read_file", { filename: b }), correct(b, "b"), final()),
    loadCustomTools: async () => [],
  });
  try {
    await agent.start();
    await agent.submit(`/resume ${saved.id}`);
    const restored = agent.sessionSnapshot().taskBatch;
    assert.deepEqual(restored.rows.map(row => row.effect.state), ["not_executed", "unknown"]);
    await agent.submit(`/continue ${context.taskId} Correct the edits`);
    const snapshot = agent.sessionSnapshot();
    const actions = snapshot.taskEvidence.actions;
    assert.deepEqual(actions.map(action => action.state), ["submitted", "outcome_unknown", "verified"]);
    assert.equal(actions[0].unchanged, true);
    assert.deepEqual(snapshot.taskBatch.rows.map(row => row.effect), [
      { actionId: actions[2].id, state: "verified" }, { actionId: unknown.id, state: "unknown" },
    ]);
    assert.equal(readFileSync(a, "utf8"), "new");
    assert.equal(readFileSync(b, "utf8"), "old");
    assert.equal(JSON.parse(agent.conversation.filter(message => message.role === "tool").at(-1).content).blocked_by_batch, true);
  } finally { await agent.quit(); }
});

test("a ledger saved before the binding existed still works with the four source fields", () => {
  const source = join(workspace, "legacy.csv");
  writeFileSync(source, "id,x\nr1,a\n");
  const states = features.createFeatureStates("legacy-agent");
  const handlers = features.bindFeatureHandlers(states, "legacy-agent", { taskId: () => "task-legacy" });
  const context = { taskId: "task-legacy", signal: new AbortController().signal };
  const base = { path: source, id_column: "id", method_version: "m1", parameters: "{}" };
  const started = handlers.batch_begin(base, context);
  assert.equal(started.action, "batch_started", JSON.stringify(started));
  const { binding, ...legacy } = states["batch-ledger"].ledger;
  states["batch-ledger"].ledger = validateBatch(legacy);
  assert.match(handlers.batch_report({ revision: started.revision }, context).error, /no stored source/);
  assert.equal(handlers.batch_report({ ...base, revision: started.revision }, context).action, "batch_reported");
  // batch_begin again stores it.
  assert.equal(handlers.batch_begin(base, context).action, "batch_started");
  assert.equal(handlers.batch_report({ revision: started.revision }, context).action, "batch_reported");
});

test("batch_export is the ledger's only mutating tool; batch_link reaches edit_file, graph_request and the browser through the hooks only", () => {
  for (const name of ["batch_begin", "batch_interpret", "batch_read", "batch_report"]) assert.equal(isReadOnlyTool(name), true, name);
  assert.equal(isReadOnlyTool("batch_export"), false);
  const definition = (name) => TOOL_DEFINITIONS.find((entry) => entry.function.name === name);
  assert.deepEqual(definition("batch_report").function.parameters.required, ["revision"]);
  assert.equal(definition("graph_request").function.parameters.properties.batch_link.type, "string");
  assert.deepEqual(ledgerFeature.parameters.browser.batch_link.type, "string");
  // The tool's own code gets the call without the feature's parameter.
  const args = { method: "POST", path: "/me/messages/1/move", batch_link: "{}" };
  assert.deepEqual(features.ownToolArgs("graph_request", args), { method: "POST", path: "/me/messages/1/move" });
  assert.deepEqual(features.ownToolArgs("browser", { operation: "click", ref: "e1", batch_link: "{}" }), { operation: "click", ref: "e1" });
  const plain = { path: "/x" };
  assert.equal(features.ownToolArgs("edit_file", plain), plain);
  assert.equal(features.ownToolArgs("custom_tool", args), args, "only parameters a feature added to that tool are removed");
  // Preflight, assess and handler of one call get the same object, so what the
  // call was approved against (keyed by it) is found again.
  assert.equal(features.ownToolArgs("graph_request", args), features.ownToolArgs("graph_request", args));
  assert.notEqual(features.ownToolArgs("graph_request", { ...args }), features.ownToolArgs("graph_request", args), "another call gets its own copy");
});

// A ledger with two proposed rows, for the hook-level tests.
function proposedLedger(name) {
  const source = join(workspace, `${name}.csv`);
  writeFileSync(source, "ticket,subject\nt1,Printer\nt2,VPN\nt3,Mail\n");
  const states = features.createFeatureStates(`${name}-agent`);
  const handlers = features.bindFeatureHandlers(states, `${name}-agent`, { taskId: () => `task-${name}` });
  const context = { taskId: `task-${name}`, signal: new AbortController().signal };
  const { revision } = handlers.batch_begin({ path: source, id_column: "ticket", method_version: "triage-v1", parameters: "{}" }, context);
  const interpreted = handlers.batch_interpret({ revision, max_items: 3, results: [
    { id: "t1", decision: "propose", label: "P3 hardware" }, { id: "t2", decision: "propose", label: "P2 network" }, { id: "t3", decision: "defer" },
  ] }, context);
  assert.equal(interpreted.action, "batch_interpreted", JSON.stringify(interpreted));
  return { states, handlers, context, revision, source };
}

for (const existing of [true, false]) {
  test(`batch_export preserves a file changed or created during approval (existing: ${existing})`, async () => {
    const path = join(workspace, `approval-input-${existing}.csv`);
    const output = join(workspace, `approval-output-${existing}.csv`);
    writeFileSync(path, "id,item\na1,Printer\n");
    if (existing) writeFileSync(output, "original");
    await askBefore("batch_export");
    const ui = approvingUi();
    let request;
    ui.confirmTool = async tool => {
      if (tool.name === "batch_export") {
        request = tool;
        writeFileSync(output, "my edits");
      }
      return true;
    };
    const { agent, results } = await scripted((ledger, step) => [
      ["batch_begin", { path, id_column: "id", method_version: "list-v1", parameters: "{}" }],
      ["batch_export", { revision: ledger?.inputRevision, output_path: output, overwrite: true }],
    ][step], ui);
    await agent.quit();
    assert.ok(request, "the save was reviewed");
    assert.equal(readFileSync(output, "utf8"), "my edits");
    assert.match(request.approval_text, existing ? /replace/i : /new CSV/i);
    assert.equal(request.effect.undoable, existing ? "no" : "yes");
    assert.equal(results[1].not_executed, true);
    assert.match(results[1].error, /changed.*approval/);
  });
}

test("batch_export recognizes another hard link to the source CSV before approval", async () => {
  const { handlers, revision, context, source, states } = proposedLedger("source-identity");
  const output = join(workspace, "hardlinked-source.csv");
  fs.linkSync(source, output);
  const bytes = readFileSync(source);
  const args = { revision, output_path: output, overwrite: true };
  const assessment = await features.assessFeatureTool({ name: "batch_export", args }, { ...context, featureStates: states });
  for (const result of [assessment.blocked, await handlers.batch_export(args, context)]) {
    assert.equal(result.not_executed, true);
    assert.match(result.error, /not be the source CSV/);
  }
  assert.deepEqual(readFileSync(source), bytes);
  assert.deepEqual(readFileSync(output), bytes);
});

test("batch_export refuses a competing writer without reporting a partial export", async t => {
  const { handlers, revision, context } = proposedLedger("appeared");
  const output = join(workspace, "concurrent.csv");
  const conflict = t.mock.method(fs, "linkSync", () => {
    writeFileSync(output, "other writer");
    throw Object.assign(new Error("File exists"), { code: "EEXIST" });
  });
  syncBuiltinESMExports();
  let result;
  try { result = await handlers.batch_export({ revision, output_path: output }, context); }
  finally { conflict.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(result.not_executed, true);
  assert.match(result.error, /appeared/);
  assert.equal(readFileSync(output, "utf8"), "other writer");
});

test("batch_export preserves the previous file if writing the results fails", async t => {
  const { handlers, revision, context } = proposedLedger("no-space");
  const output = join(workspace, "previous.csv");
  writeFileSync(output, "previous results");
  const write = fs.writeFileSync;
  const failure = t.mock.method(fs, "writeFileSync", (fd, data, options) => {
    if (!String(data).includes("ticket,decision,label,effect")) return write(fd, data, options);
    write(fd, data.slice(0, 10), options);
    throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  let result;
  const args = { revision, output_path: output, overwrite: true };
  try { result = await handlers.batch_export(args, context); }
  finally { failure.mock.restore(); syncBuiltinESMExports(); }
  assert.match(result.error, /Disk full/);
  assert.equal(readFileSync(output, "utf8"), "previous results");
  assert.equal(fs.readdirSync(workspace).some(name => name.startsWith(".previous.csv.")), false);
  assert.equal((await handlers.batch_export(args, context)).action, "batch_exported");
  assert.match(readFileSync(output, "utf8"), /ticket,decision,label,effect/);
});

test("batch_export checks protected targets and missing folders before approval and in the handler", async () => {
  const { handlers, revision, context, states } = proposedLedger("protected");
  const targets = [
    [join(CONFIG_DIR, "sessions", "private.csv"), /private|user-managed/i],
    [join(workspace, "does-not-exist", "report.csv"), /folder|directory/i],
  ];
  if (process.platform === "win32") targets.push([join(workspace, "notes.txt:report.csv"), /data stream/i]);
  for (const [output_path, reason] of targets) {
    const args = { revision, output_path };
    const result = await handlers.batch_export(args, context);
    assert.equal(result.not_executed, true);
    assert.match(result.error, reason);
    assert.equal(existsSync(output_path), false);
    const before = await features.assessFeatureTool({ name: "batch_export", args }, { ...context, featureStates: states });
    assert.equal(before.blocked.not_executed, true);
    assert.match(before.blocked.error, reason);
  }
});

// What the dispatcher does around one mutating call: prepare, begin the
// task-evidence action, bind, check before the handler, record the outcome.
function linkedCall(setup, tool, actionId, outcomeState) {
  const { states, context } = setup;
  const prepared = features.prepareFeatureCall(states, tool, context);
  if (prepared.refused) return { refused: prepared.refused };
  const action = { id: actionId, name: tool.name, target: null, state: "outcome_unknown" };
  const bound = features.bindFeatureCall(states, tool, prepared.claims, action, context);
  if (bound) return { refused: bound };
  const checked = features.checkFeatureCall(states, tool, prepared.claims, { ...context, actionId });
  if (checked) return { refused: checked };
  features.notifyFeatureEvidence(states, { actions: [{ ...action, state: outcomeState }] }, context);
  return { ok: true };
}

test("a browser form submission bound to a row shows as applied, or unknown when it may not have happened", () => {
  const setup = proposedLedger("browser-rows");
  const { states, revision, context } = setup;
  const link = (rowId) => JSON.stringify({ revision, row_id: rowId });
  const submit = (rowId) => ({ name: "browser", args: { operation: "click", ref: "e12", batch_link: link(rowId) } });
  assert.deepEqual(linkedCall(setup, submit("t1"), "task-browser-rows:1", "submitted"), { ok: true });
  assert.deepEqual(linkedCall(setup, submit("t2"), "task-browser-rows:2", "outcome_unknown"), { ok: true });
  const ledger = states["batch-ledger"].ledger;
  assert.equal(ledger.rows[0].effect.state, "applied");
  assert.equal(ledger.rows[1].effect.state, "unknown");
  assert.deepEqual(accountBatch(ledger), { collected: 3, interpreted: 3, proposed: 2, applied: 1, verified: 0, deferred: 1, untouched: 0 });
  // The raw states differ from the row states even on an unchanged pass.
  const actions = [
    { id: "task-browser-rows:1", name: "browser", state: "submitted" },
    { id: "task-browser-rows:2", name: "browser", state: "outcome_unknown" },
  ];
  features.notifyFeatureEvidence(states, { actions }, context);
  assert.equal(states["batch-ledger"].ledger, ledger);
  actions[0].state = "verified";
  features.notifyFeatureEvidence(states, { actions }, context);
  const checked = states["batch-ledger"].ledger;
  assert.equal(checked.rows[0].effect.state, "verified");
  assert.equal(checked.rows[1], ledger.rows[1]);
  assert.equal(checked.rows[1].effect.state, "unknown");
  assert.deepEqual(accountBatch(checked), { ...accountBatch(ledger), verified: 1 });
  // An unknown row is never acted on again automatically, nor a deferred one.
  assert.equal(linkedCall(setup, submit("t2"), "task-browser-rows:3", "submitted").refused.blocked_by_batch, true);
  assert.equal(linkedCall(setup, submit("t3"), "task-browser-rows:4", "submitted").refused.blocked_by_batch, true);
  // A link from another revision, or on a tool that cannot carry one, does not mark anything.
  const stale = { name: "browser", args: { operation: "click", ref: "e1", batch_link: JSON.stringify({ revision: "0".repeat(64), row_id: "t1" }) } };
  assert.equal(features.prepareFeatureCall(states, stale, context).refused.not_executed, true);
  assert.equal(features.checkFeatureCall(states, { name: "run_shell", args: { command: "x", batch_link: link("t1") } }, {}, { ...context, actionId: null }).not_executed, true);
});

for (const size of [10, 100]) {
  test(`replaying ${size} receipts keeps the ledger and delegated verification replaces only the changed row`, () => {
    const taskId = `task-replay-${size}`;
    const evidence = createTaskEvidence(taskId);
    const source = Array.from({ length: size }, (_, i) => ({ id: `r${i}`, content: `item ${i}` }));
    const initial = createBatch({ taskId, methodVersion: "write-v1", parameters: {}, source });
    const rows = source.map(({ id }, i) => {
      const args = { path: join(workspace, `replay-${size}-${id}.txt`) };
      const action = evidence.begin("edit_file", args);
      evidence.record("edit_file", args, { revision: String(i).padStart(64, "0") }, "mutating", action.id);
      return { id, decision: "propose", label: "write", effect: { actionId: action.id, state: "applied" } };
    });
    const ledger = validateBatch({ ...initial, cursor: size, rows });
    const states = { "batch-ledger": { ledger } };
    const replay = () => features.notifyFeatureEvidence(states, evidence, { taskId });
    for (let pass = 0; pass < 6; pass++) replay();
    assert.equal(states["batch-ledger"].ledger, ledger);

    const index = size / 2;
    const action = evidence.actions[index];
    const child = evidence.startChild();
    child.record("read_file", { filename: action.target }, { revision: action.expectedRevision });
    child.close();
    assert.equal(action.state, "verified");
    replay();
    const updated = states["batch-ledger"].ledger;
    assert.notEqual(updated, ledger);
    assert.equal(updated.rows[index].effect.state, "verified");
    assert.equal(ledger.rows[index].effect.state, "applied");
    assert.ok(Object.isFrozen(updated) && Object.isFrozen(updated.rows) && Object.isFrozen(updated.rows[index]) && Object.isFrozen(updated.rows[index].effect));
    for (let i = 0; i < size; i++) if (i !== index) assert.equal(updated.rows[i], ledger.rows[i]);
    assert.deepEqual(accountBatch(updated), { ...accountBatch(ledger), verified: 1 });
    assert.deepEqual(validateBatch(JSON.parse(JSON.stringify(updated))), updated);
    replay();
    assert.equal(states["batch-ledger"].ledger, updated);
  });
}

test("a batch_link on a call that only looks is refused before it runs", () => {
  const setup = proposedLedger("browser-look");
  const { states, revision, context } = setup;
  const look = { name: "browser", args: { operation: "snapshot", batch_link: JSON.stringify({ revision, row_id: "t1" }) } };
  const prepared = features.prepareFeatureCall(states, look, context);
  assert.equal(prepared.refused, undefined);
  // Read-only calls begin no action, so the dispatcher passes no actionId.
  const refused = features.checkFeatureCall(states, look, prepared.claims, { ...context, actionId: null });
  assert.equal(refused.not_executed, true);
  assert.match(refused.error, /only looks/);
  assert.equal(states["batch-ledger"].ledger.rows[0].effect, undefined);
});

test("the source changing after interpretation refuses a link: nothing is dispatched", () => {
  const setup = proposedLedger("drift");
  const { states, revision, source } = setup;
  writeFileSync(source, "ticket,subject\nt1,Printer jam\nt2,VPN\nt3,Mail\n");
  const refused = linkedCall(setup, { name: "graph_request", args: { method: "POST", path: "/me/messages/1/move", batch_link: JSON.stringify({ revision, row_id: "t1" }) } }, "task-drift:1", "submitted");
  assert.equal(refused.refused.blocked_by_batch, true);
  assert.equal(states["batch-ledger"].ledger.rows[0].effect, undefined);
});

test("a graph_request bound to a row that was not sent leaves the row free to retry", async () => {
  const source = join(workspace, "mail.csv");
  writeFileSync(source, "message,subject\nm1,Invoice\n");
  const { agent, results } = await scripted((ledger, step) => {
    const revision = ledger?.inputRevision;
    return [
      ["batch_begin", { path: source, id_column: "message", method_version: "file-v1", parameters: "{}" }],
      ["batch_interpret", { revision, max_items: 1, results: [{ id: "m1", decision: "propose", label: "file to Invoices" }] }],
      // Not signed in to Microsoft 365: the request is never sent.
      ["graph_request", { method: "POST", path: "/me/messages/m1/move", body: { destinationId: "archive" }, batch_link: JSON.stringify({ revision, row_id: "m1" }) }],
    ][step] ?? null;
  });
  const sent = results[2];
  assert.equal(sent.not_executed, true, JSON.stringify(sent));
  assert.equal(sent.blocked_by_batch, undefined, "the link was accepted; the request itself was not sent");
  const ledger = agent.sessionSnapshot().taskBatch;
  assert.equal(ledger.rows[0].effect.state, "not_executed");
  assert.equal(accountBatch(ledger).applied, 0);
  // The row ledger built by hand (no binding) is still a valid ledger.
  assert.equal(validateBatch(createBatch({ taskId: "t", methodVersion: "m", parameters: {}, source: [{ id: "a", content: "x" }] })).binding, undefined);
});

test("the optional web forms workflow tracks rows from the first proposal through export", async () => {
  const { activeWorkflows } = await import("../src/optional-skills/workflows.js");
  const [forms] = activeWorkflows(["web-forms"], []);
  assert.match(forms.content, /batch_begin[\s\S]*batch_interpret[\s\S]*batch_link with revision and row_id[\s\S]*batch_report[\s\S]*batch_export/);
  assert.match(forms.content, /never resubmit blindly/);
});

// 22a. Symlink detection compares no strings (Windows case/8.3 names).
test("symlink detection does not flag case or short-name differences", () => {
  const path = join(workspace, "plain-output.txt");
  assert.equal(pathHasSymlink(path), false);
  if (process.platform === "win32") assert.equal(pathHasSymlink(path.toUpperCase()), false);
  const link = join(workspace, "linked-output.txt");
  try { symlinkSync(join(workspace, "real.txt"), link); } catch { return; }
  assert.equal(pathHasSymlink(link), true);
  assert.equal(existsSync(link), false);
});
