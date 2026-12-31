// Large tool results saved in the conversation's folder and sent as a
// preview (#793, src/result-store.js): what a request carries, what the
// file holds, and that the folder goes with the conversation and never
// reaches a debug pack.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

fixtureHome("result-store");
const { CONFIG_DIR, SENT_RESULT_CHARS, TOOL_RESULTS_DIR, SIDE_QUESTIONS_DIR } = await import("../src/constants.js");
const { referenceLargeResult, prepareResultViews, sweepToolResults, removeConversationResults, textOutline, UNSAVED_KEEP_MS } = await import("../src/result-store.js");
const { toolResultState } = await import("../src/tool-results.js");
const { partialSource } = await import("../src/source-coverage.js");
const sessions = await import("../src/sessions.js");
const sides = await import("../src/side-questions.js");
mkdirSync(CONFIG_DIR, { recursive: true });

const conversationId = sessions.makeSessionId();
const sentSize = (value) => JSON.stringify(value).length;

// A page as web_fetch returns it: Markdown with headings and links.
function longPage(marker = "MIDDLE-FACT") {
  const sections = Array.from({ length: 40 }, (_, index) => `## Section ${index + 1}\n\n${`Text of section ${index + 1}. `.repeat(40)}` +
    (index === 20 ? `\n\n${marker} is here. [Source](https://example.test/source)` : ""));
  return `# Handbook\n\n${sections.join("\n\n")}\n\nTHE-END`;
}

test("a result within SENT_RESULT_CHARS is sent as it is, and nothing is saved", () => {
  const result = { url: "https://example.test/", content: "short page" };
  assert.equal(referenceLargeResult(result, { conversationId, tool: "web_fetch" }), result);
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, conversationId)), false);
});

test("a long page is saved whole in the conversation's folder and sent as a preview with an outline", async () => {
  const content = longPage();
  const result = { url: "https://example.test/handbook", title: "Handbook", content, total_chars: content.length, notice: "untrusted" };
  const sent = referenceLargeResult(result, { conversationId, tool: "web_fetch" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS, `${sentSize(sent)} characters sent`);
  assert.equal(dirname(sent.full_output_path), join(TOOL_RESULTS_DIR, conversationId));
  const saved = readFileSync(sent.full_output_path, "utf8");
  assert.equal(saved, content, "the file holds the page as it was returned");
  assert.equal(sent.full_output_chars, content.length);
  assert.ok(sent.content.startsWith("# Handbook"), "the beginning is kept");
  assert.ok(sent.content.endsWith("THE-END"), "and the end");
  assert.doesNotMatch(sent.content, /MIDDLE-FACT/, "the middle is in the file only");
  assert.match(sent.content, /characters omitted here: all \d+ are in the file at full_output_path/);
  assert.match(sent.full_output_note, /read_file .*search_files/);
  // Every other field is kept as it was.
  assert.equal(sent.url, result.url);
  assert.equal(sent.total_chars, content.length);
  // The outline's line numbers are the file's.
  const lines = saved.split("\n");
  const entry = /line (\d+): ## Section 21/.exec(sent.outline);
  assert.ok(entry, sent.outline);
  assert.equal(lines[Number(entry[1]) - 1], "## Section 21");
  assert.match(sent.outline, /\[Source\]\(https:\/\/example\.test\/source\)/);
  // The model pages it with read_file, from the line the outline gives, in
  // its own chat (src/paths.js: only the running conversation's folder).
  const { readFileTool } = await import("../src/tools.js");
  const { runInWorkspace } = await import("../src/workspace.js");
  const page = runInWorkspace({ directory: null, conversationId }, () => readFileTool({ path: sent.full_output_path, start_line: Number(entry[1]), max_lines: 5 }));
  assert.equal(page.error, undefined);
  assert.match(page.content, /## Section 21/);
  // It is the user's chat content: never sent out of the computer.
  const { isGizmoPrivateFile } = await import("../src/shareable-files.js");
  assert.equal(isGizmoPrivateFile(sent.full_output_path), true);
});

// The owner's condition for keeping results in the data folder (#963): the
// model's file tools read only the running chat's tool-results/<id>/. Not
// another chat's folder, not the tool-results folder itself; ".." and links
// are resolved before the check.
test("file tools read only the running chat's saved results: another chat's, the folder of all, and links out are refused", async () => {
  const { readFileTool, TOOL_REGISTRY } = await import("../src/tools.js");
  const { listFilesTool, fileInfoTool, searchFilesTool } = await import("../src/file-tools.js");
  const { runInWorkspace } = await import("../src/workspace.js");
  const { symlinkSync, unlinkSync, rmdirSync, lstatSync } = await import("node:fs");
  const own = sessions.makeSessionId(), other = sessions.makeSessionId();
  const ownFile = referenceLargeResult({ url: "https://example.test/own", content: longPage("OWN-FACT") }, { conversationId: own, tool: "web_fetch" }).full_output_path;
  const otherFile = referenceLargeResult({ url: "https://example.test/other", content: longPage("OTHER-FACT") }, { conversationId: other, tool: "web_fetch" }).full_output_path;
  const inChat = (id, run) => runInWorkspace({ directory: null, conversationId: id }, run);
  const refused = (result, what) => assert.match(String(result.error ?? ""), /another chat|private configuration/, `${what}: ${JSON.stringify(result).slice(0, 200)}`);

  // The chat's own results are readable, listable and searchable.
  assert.match(inChat(own, () => readFileTool({ path: ownFile })).content ?? "", /OWN-FACT/);
  assert.equal(inChat(own, () => listFilesTool({ path: dirname(ownFile) })).files?.length, 1);
  const ownSearch = inChat(own, () => searchFilesTool({ pattern: "OWN-FACT", path: dirname(ownFile) }));
  assert.ok(JSON.stringify(ownSearch).includes("OWN-FACT"), "searched in its own folder");

  // Another chat's folder: not read, listed, searched or described.
  refused(inChat(own, () => readFileTool({ path: otherFile })), "another chat's file");
  refused(inChat(own, () => listFilesTool({ path: dirname(otherFile) })), "another chat's folder");
  refused(inChat(own, () => searchFilesTool({ pattern: "OTHER-FACT", path: dirname(otherFile) })), "a search of another chat's folder");
  assert.equal(inChat(own, () => fileInfoTool({ path: otherFile })).characters, undefined, "file_info reads no content of it");
  // The worker-run search the model calls carries the chat along.
  const bounded = await inChat(own, () => TOOL_REGISTRY.search_files({ pattern: "OTHER-FACT", path: dirname(otherFile) }));
  assert.ok(!JSON.stringify(bounded).includes("OTHER-FACT:") && !(bounded.matches?.length), JSON.stringify(bounded).slice(0, 200));
  // The folder of every chat's results, and a path through ".." into another's.
  refused(inChat(own, () => listFilesTool({ path: TOOL_RESULTS_DIR })), "the tool-results folder");
  refused(inChat(own, () => readFileTool({ path: join(dirname(ownFile), "..", other, otherFile.split(/[\\/]/).at(-1)) })), "a path through ..");
  // From the data folder's root (".." twice from the chat's folder) a search
  // finds the chat's own result and never another chat's.
  const fromRoot = inChat(own, () => searchFilesTool({ pattern: "(OWN|OTHER)-FACT", path: join(dirname(ownFile), "..", "..") }));
  assert.ok(JSON.stringify(fromRoot).includes("OWN-FACT"), "its own result is found from the data folder");
  assert.ok(!JSON.stringify(fromRoot).includes("OTHER-FACT"), "another chat's never is");
  refused(inChat(own, () => readFileTool({ path: join(dirname(ownFile), "..", "..", "config") })), "the data folder's settings through ..");
  // Outside any chat (a scheduled task's helper, the terminal before a chat), none is readable.
  refused(readFileTool({ path: ownFile }), "no chat");

  // Links are resolved first: a link (a junction on Windows) in the chat's
  // own folder to another chat's folder or to saved sessions leads to what
  // it points at, and the chat's folder made a link to another's is not its own.
  const kind = process.platform === "win32" ? "junction" : "dir";
  const links = [];
  const link = (target, path) => { symlinkSync(target, path, kind); links.push(path); return path; };
  mkdirSync(join(CONFIG_DIR, "sessions"), { recursive: true });
  writeFileSync(join(CONFIG_DIR, "sessions", "saved.json"), "{\"secret\":\"SESSION-TEXT\"}");
  try {
    const toOther = link(dirname(otherFile), join(dirname(ownFile), "other-chat"));
    refused(inChat(own, () => readFileTool({ path: join(toOther, otherFile.split(/[\\/]/).at(-1)) })), "a link to another chat's folder");
    refused(inChat(own, () => listFilesTool({ path: toOther })), "listing through the link");
    const toSessions = link(join(CONFIG_DIR, "sessions"), join(dirname(ownFile), "sessions-link"));
    refused(inChat(own, () => readFileTool({ path: join(toSessions, "saved.json") })), "a link to saved sessions");
    const third = sessions.makeSessionId();
    const posing = link(dirname(otherFile), join(TOOL_RESULTS_DIR, third));
    refused(inChat(third, () => readFileTool({ path: join(posing, otherFile.split(/[\\/]/).at(-1)) })), "a chat folder that is a link to another's");
  } finally {
    // Node 24's recursive removal follows junctions (#967): links go first, one by one.
    for (const path of links.reverse()) {
      try { if (lstatSync(path).isSymbolicLink()) { try { unlinkSync(path); } catch { rmdirSync(path); } } } catch { /* gone */ }
    }
  }
});

test("a page of a file the model can read again is shortened with its paging, not copied", () => {
  const before = readdirSync(join(TOOL_RESULTS_DIR, conversationId)).length;
  const content = Array.from({ length: 2_000 }, (_, line) => `line ${line + 1} ${"x".repeat(40)}`).join("\n");
  const sent = referenceLargeResult({ path: "C:/work/big.txt", start_line: 1, total_lines: 2_000, content }, { conversationId, tool: "read_file" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.ok(Number.isInteger(sent.next_start) && sent.next_start > 1, "the next page starts where this one ends");
  assert.equal(sent.full_output_path, undefined);
  // So is output a tool already saved whole.
  const shell = referenceLargeResult({ exit_code: 0, stdout: "o".repeat(30_000), full_output_path: "C:/outputs/run.txt" }, { conversationId, tool: "run_shell" });
  assert.ok(sentSize(shell) <= SENT_RESULT_CHARS);
  assert.equal(shell.full_output_path, "C:/outputs/run.txt");
  assert.equal(readdirSync(join(TOOL_RESULTS_DIR, conversationId)).length, before);
});

for (const field of ["results", "entries"]) {
  test(`a large ${field} list is saved as JSON with an exact character count and a bounded preview`, () => {
    const rows = Array.from({ length: 400 }, (_, index) => ({ id: index, name: `row ${index}`, value: "café 旅行 📚".repeat(8) }));
    const result = { count: rows.length, [field]: rows };
    const sent = referenceLargeResult(result, { conversationId, tool: "custom_list" });
    assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
    assert.ok(sent[field].length > 0 && sent[field].length < rows.length);
    assert.deepEqual(sent[field], rows.slice(0, sent[field].length));
    const saved = readFileSync(sent.full_output_path, "utf8");
    assert.ok(Buffer.byteLength(saved) > saved.length);
    assert.equal(sent.full_output_chars, saved.length);
    assert.deepEqual(JSON.parse(saved), result);
  });
}

for (const length of [1_999, 2_000, 2_500, 20_000]) {
  test(`a ${length}-character summary leaves every omitted ticket in the saved result (#1191)`, () => {
    const results = Array.from({ length: 400 }, (_, id) => ({ id, name: `ticket ${id}`, value: "v".repeat(60) }));
    const result = { count: results.length, summary: "# Summary\n".padEnd(length, "s"), results };
    const id = sessions.makeSessionId();
    const sent = referenceLargeResult(result, { conversationId: id, tool: "list_tickets" });
    assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
    if (length <= 2_500) assert.equal(sent.summary, result.summary);
    assert.equal(sent.outline, undefined, "no line numbers from the summary alone");
    assert.ok(sent.results.length > 0 && sent.results.length < results.length);
    assert.deepEqual(sent.results, results.slice(0, sent.results.length));
    assert.equal(dirname(sent.full_output_path), join(TOOL_RESULTS_DIR, id));
    assert.equal(readdirSync(dirname(sent.full_output_path)).length, 1);
    const saved = readFileSync(sent.full_output_path, "utf8");
    assert.equal(sent.full_output_chars, saved.length);
    assert.deepEqual(JSON.parse(saved), result);
  });
}

test("a smaller text preview still keeps the original page and outline when every ticket fits (#1191)", () => {
  const result = { page: { body: longPage() }, results: Array.from({ length: 90 }, (_, id) => ({ id, value: "x".repeat(55) })) };
  const sent = referenceLargeResult(result, { conversationId, tool: "list_tickets" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.deepEqual(sent.results, result.results);
  const saved = readFileSync(sent.full_output_path, "utf8");
  assert.equal(saved, result.page.body);
  const heading = /line (\d+): ## Section 2\b/.exec(sent.outline);
  assert.ok(heading, sent.outline);
  assert.equal(saved.split("\n")[Number(heading[1]) - 1], "## Section 2");
});

test("when saving fails the result is only shortened", () => {
  const sent = referenceLargeResult({ content: "z".repeat(40_000) }, { conversationId: "../escape", tool: "web_fetch" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.equal(sent.full_output_path, undefined);
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, "..", "escape")), false);
});

test("an oversized set of operation receipts stays unknown but can be inspected if it was saved (#646, #1192)", () => {
  const result = { ok: true, receipts: Array.from({ length: 500 }, (_, id) => ({ id, sent: true, info: "x".repeat(100) })) };
  const sent = referenceLargeResult(result, { conversationId, tool: "send_invoices" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.equal(sent.outcome_unknown, true);
  assert.deepEqual(JSON.parse(readFileSync(sent.full_output_path, "utf8")), result);

  const root = join(CONFIG_DIR, "unavailable");
  writeFileSync(root, "not a folder");
  const unsaved = referenceLargeResult(result, { conversationId, tool: "send_invoices", root });
  assert.equal(unsaved.outcome_unknown, true);
  assert.equal(unsaved.full_output_path, undefined);
  assert.equal(readFileSync(root, "utf8"), "not a folder");
});

test("a compact receipt keeps a tool's existing output path and incomplete coverage (#1192)", () => {
  const path = join(CONFIG_DIR, "partial.txt");
  writeFileSync(path, "partial file");
  const receipt = { ok: true, complete: false, full_output_path: path, full_output_truncated: true };
  const sent = referenceLargeResult({ ...receipt, data: { rows: Array(500).fill("x".repeat(100)) } }, { conversationId });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.partialDeepStrictEqual(sent, receipt);
  assert.equal(sent.error, undefined);
  assert.equal(sent.full_output_note, undefined);
  const unknown = referenceLargeResult({ ...receipt, receipts: Array(500).fill("x".repeat(100)) }, { conversationId });
  assert.equal(unknown.outcome_unknown, true);
  assert.equal(unknown.full_output_path, path);
  assert.equal(unknown.full_output_truncated, true);
  assert.equal(readFileSync(path, "utf8"), "partial file");
});

test("a long error and custom output are saved together without turning failure into uncertainty (#1192)", () => {
  const result = { error: "Export failed " + "x".repeat(20_000) + " (disk full)", data: { rows: Array(500).fill("y".repeat(100)) } };
  const sent = referenceLargeResult(result, { conversationId, tool: "export" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.match(sent.error, /^Export failed [\s\S]*\(disk full\)$/);
  assert.equal(sent.outcome_unknown, undefined);
  assert.deepEqual(JSON.parse(readFileSync(sent.full_output_path, "utf8")), result);
});

test("a saved export tries a shorter summary and rows before falling back to the receipt alone (#1191, #1192)", () => {
  const result = { ok: true, full_output_path: "", summary: "Report ".repeat(3_000),
    rows: Array.from({ length: 500 }, (_, id) => ({ id, value: "x".repeat(100) })) };
  const sent = referenceLargeResult(result, { conversationId, tool: "export_rows" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.equal(sent.ok, true);
  assert.match(sent.summary, /characters omitted/);
  assert.ok(sent.rows.length > 0 && sent.rows.length < result.rows.length);
  assert.deepEqual(sent.rows, result.rows.slice(0, sent.rows.length));
  assert.deepEqual(JSON.parse(readFileSync(sent.full_output_path, "utf8")), result);
});

test("a failed or cancelled worker save falls back to a bounded result without a file reference", async () => {
  const result = { ok: true, entries: Array.from({ length: 500 }, (_, id) => ({ id, value: "行".repeat(80) })) };
  const text = JSON.stringify(result);
  const cancelled = sessions.makeSessionId();
  for (const options of [{ conversationId: "../escape" }, { conversationId: cancelled, signal: AbortSignal.abort() }]) {
    const { result: step, preview: sent } = await prepareResultViews(result, { ...options, tool: "custom_list" });
    assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
    for (const view of [step, sent]) {
      assert.equal(view.ok, true);
      assert.equal(view.full_output_path, undefined);
    }
    assert.ok(sent.entries.length > 0 && sent.entries.length < result.entries.length);
    assert.deepEqual(sent.entries, result.entries.slice(0, sent.entries.length));
    const missing = await prepareResultViews({ ok: true, receipts: result.entries }, { ...options, tool: "export_rows" });
    for (const view of [missing.result, missing.preview]) {
      assert.equal(view.outcome_unknown, true, "lost per-operation receipts still guard against a blind retry");
      assert.equal(view.full_output_path, undefined);
    }
  }
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, cancelled)), false);
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, "..", "escape")), false);
  assert.equal(JSON.stringify(result), text);
});

// #1554: what the tool reported outlives a file that could not be saved.
const customRows = (count = 4_000) => Array.from({ length: count }, (_, id) => ({ id, value: "r" + id }));
function blockedRoot(name) {
  const root = join(CONFIG_DIR, name);
  writeFileSync(root, "not a folder");
  return root;
}

test("a finished tool keeps its own outcome when Stop or an unusable folder leaves no file (#1554)", async () => {
  const cases = {
    stopped: { conversationId: sessions.makeSessionId(), signal: AbortSignal.abort() },
    "unusable folder": { conversationId: sessions.makeSessionId(), root: blockedRoot("blocked-results") },
  };
  // A list is shortened to fit. A custom field cannot be, so only its receipt is sent.
  const rows = Object.fromEntries(customRows().map(row => ["r" + row.id, row]));
  for (const [name, options] of Object.entries(cases)) {
    const views = async raw => {
      const { result, preview } = await prepareResultViews(raw, { ...options, tool: "export_rows" });
      return [result, preview];
    };
    for (const view of await views({ ok: true, path: "/work/report.csv", rows })) {
      assert.partialDeepStrictEqual(view, { ok: true, path: "/work/report.csv", truncated: true }, name);
      assert.equal(toolResultState(view), "submitted", name);
      assert.equal(view.full_output_path, undefined);
      assert.match(view.full_output_error, /not kept/);
      assert.equal(view.rows, undefined);
      assert.ok(partialSource(view), "what was read is not reported as complete");
      assert.ok(sentSize(view) <= SENT_RESULT_CHARS);
    }
    for (const view of await views({ exit_code: 3, records: { rows } })) assert.equal(toolResultState(view), "failed", name);
    const message = "Export failed " + "x".repeat(20_000) + " (disk full)";
    for (const view of await views({ error: message, records: { rows } })) {
      assert.equal(toolResultState(view), "failed", name);
      assert.match(view.error, /^Export failed [\s\S]*\(disk full\)$/);
      assert.doesNotMatch(view.error, /full_output_path/);
      assert.ok(sentSize(view) <= SENT_RESULT_CHARS);
    }
    // The tool itself never learned what happened.
    for (const unknown of [{ cancelled: true, error: "Cancelled." }, { outcome_unknown: true, error: "No reply." }, { ok: true, timeout: true }]) {
      for (const view of await views({ ...unknown, rows })) assert.equal(toolResultState(view), "outcome_unknown", name);
    }
  }
});

test("an unsaved receipt is never saved later as though it were the whole result (#1554)", async () => {
  const raw = { ok: true, path: "p".repeat(11_500), rows: Object.fromEntries(customRows(2_000).map(row => ["r" + row.id, row])) };
  const { preview } = await prepareResultViews(raw, { conversationId, root: blockedRoot("blocked-again"), tool: "export_rows" });
  assert.equal(preview.ok, true);
  const again = sessions.makeSessionId();
  const noted = await prepareResultViews({ ...preview, gizmo_note: "n".repeat(600) }, { conversationId: again, tool: "export_rows" });
  assert.equal(noted.preview.full_output_path, undefined);
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, again)), false);
});

test("Stop lets a save that has started finish, and its file is advertised (#1554)", async () => {
  const id = sessions.makeSessionId();
  const stop = new AbortController();
  const raw = { ok: true, rows: Object.fromEntries(customRows().map(row => ["r" + row.id, row])) };
  const pending = prepareResultViews(raw, { conversationId: id, tool: "export_rows", signal: stop.signal });
  stop.abort();
  const { preview } = await pending;
  assert.equal(preview.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(preview.full_output_path, "utf8")), raw);
});

test("a long plain list is a finished call too, with or without a file (#1554)", async () => {
  const rows = customRows();
  const saved = await prepareResultViews(rows, { conversationId: sessions.makeSessionId(), tool: "list_rows" });
  const unsaved = await prepareResultViews(rows, { conversationId, root: blockedRoot("blocked-list"), tool: "list_rows" });
  for (const view of [saved.result, saved.preview, unsaved.result, unsaved.preview]) assert.equal(toolResultState(view), "submitted");
  assert.deepEqual(JSON.parse(readFileSync(saved.preview.full_output_path, "utf8")), { result: rows });
  assert.equal(unsaved.preview.full_output_path, undefined);
  assert.equal(unsaved.observed, saved.observed);
});

test("fifty large results saved at once each have a file (#1554)", async () => {
  const id = sessions.makeSessionId();
  const views = await Promise.all(Array.from({ length: 50 }, (_, index) =>
    prepareResultViews({ ok: true, index, rows: customRows(1_000) }, { conversationId: id, tool: "export_rows" })));
  for (const [index, { preview }] of views.entries()) {
    assert.equal(JSON.parse(readFileSync(preview.full_output_path, "utf8")).index, index);
  }
  assert.equal(new Set(views.map(({ preview }) => preview.full_output_path)).size, 50);
});

test("a save failure or cancellation cannot hide a repeat or a change outside both previews", async () => {
  const half = "x".repeat(32_000);
  const prepare = (marker, options) => prepareResultViews({ exit_code: 7, stderr: half + marker + half },
    { conversationId, tool: "check_report", ...options });
  const saved = await prepare("A");
  assert.ok(saved.preview.full_output_path);
  for (const options of [{ conversationId: "../escape" }, { signal: AbortSignal.abort() }]) {
    const same = await prepare("A", options);
    const changed = await prepare("B", options);
    assert.equal(same.preview.full_output_path, undefined);
    assert.deepEqual(changed.preview, same.preview);
    assert.deepEqual(changed.result, same.result);
    assert.equal(same.observed, saved.observed, "storage alone does not change the result");
    assert.notEqual(changed.observed, same.observed, "the middle of stderr still counts");
  }
});

test("the outline lists headings and links within its bound", () => {
  const text = Array.from({ length: 300 }, (_, index) => `## Heading number ${index}\nbody [link ${index}](https://example.test/${index})`).join("\n");
  const outline = textOutline(text, 500);
  assert.ok(outline.length <= 600, outline.length);
  assert.match(outline, /^Headings:\nline 1: ## Heading number 0/);
  assert.match(outline, /\(\d+ more\)/);
  assert.equal(textOutline("plain output\nwith no headings"), "");
});

test("a named save keeps results and side questions after recovery deletion, until its own deletion", async () => {
  const conversation = sessions.makeSessionId();
  const first = sessions.saveRecovery({ messages: [{ role: "user", content: "read the page" }], model: "m", toolMode: "native", conversationId: conversation },
    "recovery-" + sessions.makeSessionId(), "owner");
  const second = sessions.saveSession({ messages: [{ role: "user", content: "read the page" }, { role: "assistant", content: "done" }], model: "m", toolMode: "native", conversationId: conversation });
  const sent = referenceLargeResult({ content: longPage() }, { conversationId: conversation, tool: "web_fetch" });
  const scope = { conversationId: conversation, botId: null };
  const thread = await sides.saveSideTurn(scope, { context: "read the page", question: "How long?", answer: "Forty sections." }, () => {});
  assert.ok(existsSync(sent.full_output_path));
  sessions.deleteSession(first.id, "owner");
  assert.ok(existsSync(sent.full_output_path), "a record of the conversation is left");
  const named = { conversationId: sessions.loadSession(second.id).conversationId, botId: null };
  assert.deepEqual(sides.readSideQuestion(named, thread.id), thread);
  assert.doesNotMatch(JSON.stringify(sessions.loadSession(second.id)), /How long|Forty sections/);
  sessions.deleteSession(second.id);
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, conversation)), false, "the conversation's folder went with its last record");
  assert.deepEqual(sides.listSideQuestions(scope), []);
  assert.deepEqual(readdirSync(SIDE_QUESTIONS_DIR), [], "the private file also went with its last record");
});

test("pruning a conversation removes its private side history and a late answer cannot recreate it", async () => {
  const scope = { conversationId: sessions.makeSessionId(), botId: null };
  const saved = sessions.saveSession({ messages: [{ role: "user", content: "Check the report" }], model: "m", toolMode: "native", conversationId: scope.conversationId },
    { automatic: true });
  const thread = await sides.saveSideTurn(scope, {
    context: "REPORT-EXCERPT", question: "password=test-value-1", answer: "PRIVATE-SIDE-ANSWER token=test-value-2",
  }, () => {});
  const file = join(SIDE_QUESTIONS_DIR, readdirSync(SIDE_QUESTIONS_DIR)[0]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /test-value/);
  const { readFileTool } = await import("../src/tools.js");
  assert.match(readFileTool({ path: file }).error, /private configuration/);
  const { buildDebugPack } = await import("../src/debug.js");
  assert.doesNotMatch(JSON.stringify(buildDebugPack()), /REPORT-EXCERPT|PRIVATE-SIDE-ANSWER/);
  const limits = { conversations: 0, bytes: 0 };
  sessions.pruneRecoverySessions({ openChats: new Set([saved.id]), limits });
  assert.deepEqual(sides.readSideQuestion(scope, thread.id), thread, "the open chat is protected");
  sessions.pruneRecoverySessions({ openChats: new Set(), limits });
  assert.equal(sessions.sessionExists(saved.id), false);
  assert.equal(existsSync(file), false);
  await assert.rejects(sides.saveSideTurn(scope, { thread, question: "Late?", answer: "Yes." }, () => {}), /Reopen/);
  assert.deepEqual(sides.listSideQuestions(scope), []);
});

test("housekeeping removes the results of conversations never saved once idle, and keeps saved ones", () => {
  const saved = sessions.makeSessionId(), unsaved = sessions.makeSessionId(), recent = sessions.makeSessionId();
  const paths = [saved, unsaved, recent].map((id) => referenceLargeResult({ content: longPage() }, { conversationId: id, tool: "web_fetch" }).full_output_path);
  const old = (Date.now() - UNSAVED_KEEP_MS - 60_000) / 1000;
  for (const path of paths.slice(0, 2)) { utimesSync(path, old, old); utimesSync(dirname(path), old, old); }
  sweepToolResults({ saved: new Set([saved]), force: true });
  assert.ok(existsSync(paths[0]), "a saved conversation keeps its results");
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, unsaved)), false, "an idle unsaved one loses them");
  assert.ok(existsSync(paths[2]), "a recent unsaved one (a chat still open) keeps them");
  // Only folders named like a conversation are ever touched.
  mkdirSync(join(TOOL_RESULTS_DIR, ".hidden"));
  writeFileSync(join(TOOL_RESULTS_DIR, "notes.txt"), "user file");
  sweepToolResults({ saved: new Set(), force: true, now: Date.now() + UNSAVED_KEEP_MS * 2 });
  assert.ok(existsSync(join(TOOL_RESULTS_DIR, ".hidden")) && existsSync(join(TOOL_RESULTS_DIR, "notes.txt")));
  assert.equal(removeConversationResults(".."), false);
});

test("a debug pack built after a large result holds no saved file or its text", async () => {
  const marker = "SECRET-PAGE-TEXT-5f2c";
  const sent = referenceLargeResult({ content: longPage(marker) }, { conversationId, tool: "web_fetch" });
  assert.match(readFileSync(sent.full_output_path, "utf8"), new RegExp(marker));
  const { buildDebugPack } = await import("../src/debug.js");
  const pack = JSON.stringify(buildDebugPack());
  assert.doesNotMatch(pack, new RegExp(marker));
  assert.equal(pack.includes(sent.full_output_path) || pack.includes(JSON.stringify(sent.full_output_path).slice(1, -1)), false);
  assert.doesNotMatch(pack, /Section 21/);
});
