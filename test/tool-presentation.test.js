import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fixtureHome } from "./helpers/fixture-home.js";
import { commandFailures } from "./helpers/command-failures.js";

fixtureHome("presentation");
const { featureList } = await import("../src/features/index.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { describeTool } = await import("../src/repl-style.js");
const { toolStepSummary, toolStepDetail, declareToolPresentations } = await import("../src/tool-presentation.js");
const { summarizeToolResult } = await import("../src/agent/tool-dispatch.js");
const { MAX_TOOL_DETAIL_CHARS } = await import("../src/tool-results.js");

const featureToolNames = () => featureList().flatMap((feature) => (feature.definitions ?? []).map((definition) => definition.function.name));

test("file transfer steps show the source and destination", () => {
  for (const [name, label] of [["move_path", "Moving"], ["copy_path", "Copying"]]) {
    const step = describeTool({ name, args: { source: "a/start.txt", destination: "b/end.txt" } });
    assert.ok(step.startsWith(label));
    assert.match(step, /a\/start\.txt.*b\/end\.txt/);
  }
});

test("no built-in or feature tool's step shows its raw tool name", () => {
  const names = new Set([...TOOL_DEFINITIONS.map((definition) => definition.function.name), ...featureToolNames(), "browser"]);
  for (const name of names) {
    const label = describeTool({ name, args: {} });
    assert.notEqual(label, name, `${name} has no step label`);
    assert.doesNotMatch(label, /_/, `${name}: ${label}`);
  }
});

test("src/repl-style.js names no feature tool: features label their own steps", () => {
  const source = readFileSync(new URL("../src/repl-style.js", import.meta.url), "utf8");
  for (const name of [...featureToolNames(), "graph_request", "bot_create", "check_script", "host_add", "update_skill"]) {
    assert.doesNotMatch(source, new RegExp(`\\b${name}\\b`), name);
  }
  assert.doesNotMatch(source, /BROWSER_LABELS|graphTarget/);
});

test("labels kept their targets after moving into the features", () => {
  assert.equal(describeTool({ name: "graph_request", args: { method: "post", path: "/me/messages/AAMkAGI2TG93AAAAAAAAAAAAAAAAAAAAAAAAAA/send" } }), "Microsoft 365 · POST /me/messages/AAMkAGI2…/send");
  assert.equal(describeTool({ name: "browser", args: { operation: "open", url: "https://example.com/" } }), "Opening page · https://example.com/");
  assert.equal(describeTool({ name: "memory_search", args: { query: "invoices" } }), "Checking memory · invoices");
  assert.equal(describeTool({ name: "use_skill", args: { name: "weekly-report" } }), "Loading workflow · weekly-report");
  assert.equal(describeTool({ name: "delegate_task", args: { agent: "researcher" } }), "Subagent researcher");
  if (featureToolNames().includes("run_remote")) {
    assert.equal(describeTool({ name: "run_remote", args: { hosts: ["a", "b"], command: "secret" } }), "Running on hosts · a, b");
    assert.equal(describeTool({ name: "check_script", args: {} }), "Checking script");
  }
});

test("web_search reads as a result count and a title — URL list, not JSON", () => {
  const result = { query: "q", provider: "duckduckgo", count: 2, results: [
    { title: "First result", url: "https://a.example/one", snippet: "About one." },
    { title: "Second", url: "https://b.example/two", snippet: "" },
  ], note: "Snippets are leads." };
  const tool = { name: "web_search", args: { query: "q" } };
  assert.equal(toolStepSummary(tool, result), "2 results");
  const detail = toolStepDetail(tool, result);
  assert.equal(detail, "1. First result — https://a.example/one\n   About one.\n2. Second — https://b.example/two");
  assert.doesNotMatch(detail, /[{}"]/);
  assert.equal(toolStepSummary(tool, { ...result, count: 0, results: [] }), "no results");
  assert.equal(summarizeToolResult(result, tool), "2 results");
});

test("document tools read as format and item range with a numbered item list", () => {
  const tool = { name: "extract_document", args: { path: "report.pdf" } };
  const first = { handle: "h", path: "report.pdf", format: "pdf", complete: true, warnings: [], header: null,
    items: [{ page: 1, text: "Intro" }, { page: 1, text: "Totals" }], start: 1, total_items: 43, has_more: true, next_start: 3 };
  assert.equal(toolStepSummary(tool, first), "pdf · items 1–2 of 43");
  assert.equal(toolStepDetail(tool, first), "1. Intro\n2. Totals\n… more from item 3");
  const csv = { format: "csv", header: ["Name", "Total"], items: [{ Name: "A", Total: "1" }], start: 5, total_items: 5, has_more: false };
  assert.equal(toolStepSummary({ name: "read_document_excerpt", args: { handle: "h", start: 5 } }, csv), "csv · item 5 of 5");
  assert.equal(toolStepDetail({ name: "read_document_excerpt", args: {} }, csv), 'Columns: Name, Total\n5. {"Name":"A","Total":"1"}');
  const slice = { format: "xlsx", items: [], start: 2, total_items: 9, item_json: '{"a":', item_offset: 0, item_chars: 90000 };
  assert.equal(toolStepSummary(tool, slice), "xlsx · part of item 2 of 9");
  assert.equal(describeTool({ name: "read_document_excerpt", args: { handle: "abc" } }), "Reading document");
});

test("web_fetch, memory_search and the clipboard have readable summaries", () => {
  assert.equal(toolStepSummary({ name: "web_fetch", args: {} }, { url: "u", title: "Pricing", content: "x".repeat(100), total_chars: 100 }), "Pricing · 100 characters");
  assert.equal(toolStepSummary({ name: "web_fetch", args: { start: 20000 } }, { title: "Docs", content: "x".repeat(20000), total_chars: 54321, truncated: true, next_start: 40000 }),
    "Docs · characters 20,000–40,000 of 54,321");
  const memories = { count: 2, memories: [{ name: "office", description: "Office address" }, { name: "pto", description: "Leave policy" }] };
  assert.equal(toolStepSummary({ name: "memory_search", args: {} }, memories), "2 memories");
  assert.equal(toolStepDetail({ name: "memory_search", args: {} }, memories), "office — Office address\npto — Leave policy");
  assert.equal(toolStepSummary({ name: "write_clipboard", args: { text: "secret" } }, { ok: true, bytes_written: 6 }), "copied 6 bytes");
});

test("no built-in result shape falls back to a bare done", () => {
  const samples = [
    ["memory_save", { action: "memory_created", name: "x" }], ["update_plan", { action: "plan_updated", steps: 2 }],
    ["load_tools", { action: "tools_loaded", loaded: [{ id: "health" }] }], ["notify", { ok: true }],
    ["save_skill", { status: "applied", kind: "skill", name: "x" }], ["read_clipboard", { text: "abc" }],
    ["run_shell", { exit_code: 0, stdout: "" }],
  ];
  for (const [name, result] of samples) assert.notEqual(toolStepSummary({ name, args: {} }, result), "done", name);
});

test("a feature's present hook labels its steps; a failing one falls back", () => {
  declareToolPresentations({
    fixture_tool: { label: (args) => `Filing ${args.kind}`, target: (args) => args.where, summary: (result) => `${result.filed} filed`, detail: () => "a\nb" },
    fixture_broken: { label: () => { throw new Error("boom"); }, summary: () => { throw new Error("boom"); }, detail: () => { throw new Error("boom"); } },
  });
  assert.equal(describeTool({ name: "fixture_tool", args: { kind: "invoices", where: "Inbox" } }), "Filing invoices · Inbox");
  assert.equal(toolStepSummary({ name: "fixture_tool", args: {} }, { filed: 3 }), "3 filed");
  assert.equal(toolStepDetail({ name: "fixture_tool", args: {} }, { filed: 3 }), "a\nb");
  assert.match(toolStepDetail({ name: "fixture_tool", args: {} }, { exit_code: 1, stdout: "failed to file" }), /failed to file/);
  assert.equal(toolStepSummary({ name: "fixture_tool", args: {} }, { error: "nope" }, true), "nope");
  assert.equal(describeTool({ name: "fixture_broken", args: {} }), "fixture_broken");
  assert.equal(toolStepSummary({ name: "fixture_broken", args: {} }, { action: "x_done" }), "x done");
  assert.match(toolStepDetail({ name: "fixture_broken", args: {} }, { action: "x" }), /"action"/);
});

test("details stay plain text within the detail cap", () => {
  const results = Array.from({ length: 500 }, (_, index) => ({ title: `Result ${index} <b>bold</b>`, url: `https://example.com/${index}`, snippet: "s".repeat(50) }));
  const detail = toolStepDetail({ name: "web_search", args: {} }, { results });
  assert.ok(detail.length <= MAX_TOOL_DETAIL_CHARS + 60);
  assert.match(detail, /more characters\)$/);
});

for (const { name, tool, result, expected } of commandFailures) {
  test(`step details keep the evidence for ${name}`, () => {
    for (const limit of [MAX_TOOL_DETAIL_CHARS, 300]) {
      const detail = toolStepDetail(tool, result, limit);
      for (const text of expected) assert.ok(detail.includes(text), text);
      assert.ok(detail.length <= limit);
      assert.ok(detail.isWellFormed());
      assert.ok(detail.split("\n").length < 50);
      assert.doesNotMatch(detail, /A{20}|Z{20}/);
    }
  });
}

test("a failed host with no error text keeps its own stderr or output tail", () => {
  const result = {
    error: "Two hosts failed.",
    results: [
      { host: "app1", ok: false, exit_code: 5, stderr_tail: "Missing directory." },
      { host: "app2", ok: false, exit_code: 9, output_head: "Checking…", output_tail: "Database offline." },
    ],
    full_output_error: "Disk is full.",
  };
  const detail = toolStepDetail({ name: "run_remote" }, result);
  assert.match(detail, /app1.*Missing directory/);
  assert.match(detail, /app2.*Database offline/);
  assert.match(detail, /Disk is full/);
});

test("failure evidence names an unknown or unstarted outcome when no error text does", () => {
  const shell = { name: "run_shell", args: {} };
  const unknown = toolStepDetail(shell, { exit_code: 0, stdout: "copied 3 files", outcome_unknown: true });
  assert.match(unknown, /^Exit 0 · outcome unknown/);
  assert.match(unknown, /copied 3 files/);
  assert.match(toolStepDetail(shell, { exit_code: null, stdout: "", full_output_path: "/fixture/log.txt", not_executed: true }),
    /^not executed\nSaved output — \/fixture\/log\.txt$/);
  assert.match(toolStepDetail(shell, { exit_code: 3, stderr: "disk full" }), /^Exit 3\n\nstderr\ndisk full$/);

  const remote = toolStepDetail({ name: "run_remote", args: {} }, {
    outcome_unknown: true, error_summary: "The outcome is unknown on one or more hosts.",
    results: [
      { host: "web01", ok: true, exit_code: 0, output_head: "done" },
      { host: "web02", outcome_unknown: true, error: "SSH ended without an exit code." },
      { host: "web03", ok: false, not_executed: true, cancelled: true, error: "Not started." },
    ],
  });
  assert.match(remote, /^The outcome is unknown on one or more hosts\./);
  assert.match(remote, /web02 · outcome unknown · SSH ended/);
  assert.match(remote, /web03 · not executed · Not started/);
  assert.doesNotMatch(remote, /web01/);
});

test("an unsettled subagent report keeps its own detail, even when saved to a file", () => {
  const report = { action: "agent_report", status: "stopped", summary: "Two of five folders were checked.", full_output_path: "/fixture/report.txt" };
  const tool = { name: "delegate_task", args: {} };
  assert.equal(toolStepSummary(tool, report), "stopped · Two of five folders were checked.");
  assert.match(toolStepDetail(tool, report), /Two of five folders were checked/);
});

test("a command that failed after a late Stop shows both the receipt and its failure", () => {
  const receipt = "The shell did not acknowledge Stop. The command completed with exit code 9.";
  const detail = toolStepDetail({ name: "run_shell", args: {} }, {
    exit_code: 9, stdout: "", stderr: "disk full", stop_requested: "cancel", stop_acknowledged: false, warnings: [receipt],
  });
  assert.equal(detail, `${receipt}\n\nExit 9\n\nstderr\ndisk full`);
});
