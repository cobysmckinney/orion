// write_document: Word and Excel files Gizmo builds itself. Every file must
// read back through Gizmo's own strict readers with the content it was
// given; writes follow edit_file's protection and no-overwrite rules, and
// the approval shows the destination and an outline. (Microsoft Office is
// not part of these tests: they prove what Gizmo's readers see.)
import { askBefore } from "./helpers/approval-rules.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync, linkSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { fixtureHome } from "./helpers/fixture-home.js";

const { workspace, quitAfter } = fixtureHome("write-document", {
  workspace: true,
  env: { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" },
});

const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { TOOL_DEFINITIONS, isReadOnlyTool } = await import("../src/tool-definitions.js");
const toolsets = await import("../src/toolsets.js");
const { featureRequiredGroups, featurePreflight } = await import("../src/features/index.js");
const { readRelationships, zipParts } = await import("../src/ooxml-package.js");
const { parseXlsx } = await import("../src/xlsx-extraction.js");
const { buildXlsx, normalizeSheets } = await import("../src/documents/xlsx-writer.js");
const { fileRevision } = await import("../src/file-writes.js");
const { parseInline, parseMarkdown } = await import("../src/documents/markdown.js");
const { parseWorkbook } = await import("../src/artifacts/xlsx-preview.js");
const { encodeCellText, decodeCellText } = await import("../src/spreadsheet-text.js");
const documents = (await import("../src/features/documents.js")).default;

const write = (args) => documents.handlers.write_document(args, {});
const definition = documents.definitions[0];
const texts = (path) => TOOL_REGISTRY.extract_document({ path }).items.map((item) => item.text);
let serial = 0;
const target = (extension) => join(workspace, `out-${++serial}${extension}`);

const REPORT = `# Vendor review

The **short** answer: renew with *Acme*, see [the quote](https://acme.example.test/quote?id=7&v=2).
Prices hold until \`2027-01-31\`.

## Findings

- Price is 4% lower
- Support is 24/7
  - includes weekends
5. Sign the renewal
6. File the contract

| Vendor | Score | Notes |
|:-------|------:|:-----:|
| Acme | 9 | Preferred \\| current |
| Globex | 7 | |

> Quote from the review.

\`\`\`
total	= 42
\`\`\`

---
Closing line.`;

// The reader returns only the paragraph text. Check each paragraph's
// numbering ID and level against the ordered instances in numbering.xml.
function wordNumbering(zip) {
  const document = zip.read("word/document.xml"), numbering = zip.read("word/numbering.xml");
  const paragraphs = [...document.matchAll(/<w:numPr><w:ilvl w:val="(\d+)"\/><w:numId w:val="(\d+)"\/><\/w:numPr>/g)];
  const starts = [...numbering.matchAll(/<w:num w:numId="(\d+)"><w:abstractNumId w:val="1"\/><w:lvlOverride w:ilvl="(\d+)"><w:startOverride w:val="(\d+)"\/>/g)];
  return {
    paragraphs: paragraphs.map(([, level, id]) => [Number(id), Number(level)]),
    starts: starts.map(([, id, level, start]) => [Number(id), Number(level), Number(start)]),
  };
}

test("a Markdown report saves as a .docx that extract_document reads back with the same text", async () => {
  const path = target(".docx");
  const result = await write({ path, markdown: REPORT });
  assert.equal(result.error, undefined);
  assert.equal(result.action, "document_created");
  assert.equal(result.format, "docx");
  assert.equal(result.read_back.same_text, true);
  assert.deepEqual(texts(path), [
    "Vendor review",
    "The short answer: renew with Acme, see the quote.\nPrices hold until 2027-01-31.",
    "Findings", "Price is 4% lower", "Support is 24/7", "includes weekends", "Sign the renewal", "File the contract",
    "Vendor", "Score", "Notes", "Acme", "9", "Preferred | current", "Globex", "7",
    "Quote from the review.", "total\t= 42", "Closing line.",
  ]);
  const extracted = TOOL_REGISTRY.extract_document({ path });
  assert.equal(extracted.complete, true);
  assert.deepEqual(extracted.warnings, []);
  assert.equal(extracted.source_sha256, result.sha256);
  const zip = zipParts(readFileSync(path), () => {});
  assert.deepEqual(zip.names, ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/_rels/document.xml.rels", "word/styles.xml", "word/numbering.xml"]);
  const document = zip.read("word/document.xml");
  assert.match(document, /<w:pStyle w:val="Heading1"\/>/);
  assert.deepEqual(wordNumbering(zip), {
    paragraphs: [[1, 0], [1, 0], [1, 1], [2, 0], [2, 0]],
    starts: [[2, 0, 5]],
  }, "both ordered items share a list starting at five after the bullets");
  assert.match(document, /<w:hyperlink r:id="rId3"/);
  assert.match(zip.read("word/_rels/document.xml.rels"), /Target="https:\/\/acme\.example\.test\/quote\?id=7&amp;v=2" TargetMode="External"/);
});

test("Word links keep balanced parentheses and share a relationship only for the same full target", async () => {
  const a = "https://e.test/v(1)/a", b = "https://e.test/v(1)/b", mercury = "https://e.test/Mercury_(planet)";
  const markdown = `[A](${a}) [B](${b})\n\n[Mercury](${mercury}) [Again](${a} "title")`;
  const links = parseMarkdown(markdown).flatMap((block) => block.lines.flat()).filter((run) => run.link);
  assert.deepEqual(links.map((run) => [run.text, run.link]), [["A", a], ["B", b], ["Mercury", mercury], ["Again", a]]);

  const path = target(".docx");
  assert.equal((await write({ path, markdown })).action, "document_created");
  assert.deepEqual(texts(path), ["A B", "Mercury Again"]);
  const zip = zipParts(readFileSync(path), () => {});
  const relationships = readRelationships(zip.read("word/_rels/document.xml.rels"), () => {}, "DOCX", { hyperlinks: true });
  const ids = [...zip.read("word/document.xml").matchAll(/<w:hyperlink r:id="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids.map((id) => relationships.get(id)?.target), [a, b, mercury, a]);
  assert.equal(ids[0], ids[3]);
  assert.equal([...relationships.values()].filter((rel) => rel.hyperlink).length, 3);
});

test("Word link destinations allow nesting and escaped parentheses while incomplete links stay literal", () => {
  const runs = (input) => parseInline(input).map((run) => [run.text, run.link]);
  assert.deepEqual(runs('[deep](https://e.test/a(b(c)d)/z "title (one)").'), [["deep", "https://e.test/a(b(c)d)/z"], [".", null]]);
  assert.deepEqual(runs('[title]( https://e.test/a(1) "a ) sign" )!'), [["title", "https://e.test/a(1)"], ["!", null]]);
  assert.deepEqual(runs("[literal](https://e.test/a\\)b)"), [["literal", "https://e.test/a)b"]]);
  const broken = "[broken](https://e.test/path(1)";
  assert.deepEqual(runs(`${broken} [ok](https://e.test/ok)`), [[broken + " ", null], ["ok", "https://e.test/ok"]]);
  assert.deepEqual(runs(`${broken} and [ok](https://e.test/ok) end)`), [[broken + " and ", null], ["ok", "https://e.test/ok"], [" end)", null]]);
  const long = "[too long](https://e.test/(" + "x".repeat(2_000) + "))";
  assert.deepEqual(runs(long), [[long, null]]);
});

test("Word code lines starting with fence markers survive and the following heading retains its style", async () => {
  for (const fence of ["```", "~~~"]) {
    const code = ["one", fence + "literal", "two"];
    const markdown = [fence + "js", ...code, fence, "# After"].join("\n");
    const blocks = parseMarkdown(markdown);
    assert.deepEqual(blocks[0], { type: "code", lines: code });
    assert.equal(blocks[1].type, "heading");
    assert.equal(blocks[1].level, 1);
    const path = target(".docx");
    assert.equal((await write({ path, markdown })).action, "document_created");
    assert.deepEqual(texts(path), [...code, "After"]);
    const document = zipParts(readFileSync(path), () => {}).read("word/document.xml");
    const styles = [...document.matchAll(/<w:pStyle w:val="([^"]+)"\/>/g)].map((match) => match[1]);
    assert.deepEqual(styles, ["Code", "Code", "Code", "Heading1"]);
  }
});

test("Word code closes only with enough matching markers and no trailing text", () => {
  const code = ["~~~", "````", "    ~~~~", "~~~~ writing", "~~~~~more"];
  const blocks = parseMarkdown(["~~~~", ...code, "   ~~~~~ \t", "After"].join("\n"));
  assert.deepEqual(blocks[0], { type: "code", lines: code });
  assert.equal(blocks[1].type, "paragraph");
});

test("a table of rows saves as an .xlsx whose values and text-typed IDs survive", async () => {
  const path = target(".xlsx");
  const sheets = [
    { name: "Invoices", header: true, rows: [["ID", "Amount", "Paid", "Note"], ["00123", 12.5, true, null], ["4471", -3, false, "line one\r\nline two"], [], ["0", 1e21, 0.1, " padded "]] },
    { rows: [["only"]] },
  ];
  const result = await write({ path, sheets });
  assert.equal(result.error, undefined);
  assert.equal(result.read_back.cells, 16);
  const page = TOOL_REGISTRY.extract_document({ path });
  assert.equal(page.complete, true);
  assert.deepEqual(page.items, [
    { sheet: "Invoices", row: 1, cells: { A: "ID", B: "Amount", C: "Paid", D: "Note" } },
    { sheet: "Invoices", row: 2, cells: { A: "00123", B: "12.5", C: true } },
    { sheet: "Invoices", row: 3, cells: { A: "4471", B: "-3", C: false, D: "line one\nline two" } },
    { sheet: "Invoices", row: 5, cells: { A: "0", B: "1e+21", C: "0.1", D: " padded " } },
    { sheet: "Sheet2", row: 1, cells: { A: "only" } },
  ]);
  const kinds = parseXlsx(readFileSync(path), () => {}).items.map((cell) => `${cell.address}:${cell.kind}`);
  assert.deepEqual(kinds.slice(4, 8), ["A2:text", "B2:number", "C2:boolean", "A3:text"], "IDs stay text, numbers stay numbers");
  const sheet = zipParts(readFileSync(path), () => {}, "XLSX").read("xl/worksheets/sheet1.xml");
  assert.match(sheet, /<c r="A2" t="inlineStr" s="2">/, "a numeric-looking ID is formatted as text");
  assert.match(sheet, /<c r="A1" t="inlineStr" s="1">/, "the header row is bold");
  assert.match(sheet, /state="frozen"/);
});

test("workbook preflight and readback let timers run and preserve the writer's output", async t => {
  const rows = Array.from({ length: 1_000 }, (_, row) => Array.from({ length: 10 }, (_, column) => `Item ${row}-${column}`));
  const args = { path: target(".xlsx"), sheets: [{ name: "Products", header: true, rows }] };
  const context = { signal: new AbortController().signal };
  const post = t.mock.method(Worker.prototype, "postMessage");
  async function whileResponsive(label, run) {
    let ticked = false;
    const timer = setTimeout(() => { ticked = true; }, 0);
    try {
      const result = await run();
      assert.ok(ticked, `a zero-delay timer was still waiting after ${label}`);
      return result;
    } finally { clearTimeout(timer); }
  }
  const blocked = await whileResponsive("preflight", () => featurePreflight({ name: "write_document", args }, context));
  assert.equal(blocked, null);
  const detail = await definition.approvalDetail(args, context);
  assert.match(detail.approval_text, /10000 filled cells.*\n- Products: 1000 rows × 10 columns; header: Item 0-0/);
  assert.equal(existsSync(args.path), false);
  const result = await whileResponsive("readback", () => documents.handlers.write_document(args, context));
  assert.equal(result.action, "document_created", result.error);
  assert.deepEqual(result.read_back, { cells: 10_000, same_text: true });
  const jobs = post.mock.calls.map(call => call.arguments[0]?.input).filter(input => input?.sheets);
  assert.deepEqual(jobs.map(job => Boolean(job.bytes)), [false, true], "one build, then one readback");
  assert.ok(jobs.every(job => !("path" in job)), "only the host knows the destination");
  const bytes = readFileSync(args.path);
  assert.equal(result.sha256, fileRevision(bytes));
  assert.equal(result.bytes_written, bytes.length);
  // Match the ZIP timestamp so we can compare every byte with the ordinary writer.
  const time = bytes.readUInt16LE(10), date = bytes.readUInt16LE(12);
  const stamp = new Date((date >> 9) + 1980, ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);
  assert.deepEqual(bytes, buildXlsx(normalizeSheets(args.sheets), { date: stamp }));
});

test("cancelling workbook verification prevents publication and a later save still works", async t => {
  const args = { path: target(".xlsx"), overwrite: true, sheets: [{ rows: [["unchanged"]] }] };
  writeFileSync(args.path, "original");
  const controller = new AbortController();
  const context = { signal: controller.signal };
  assert.equal(await featurePreflight({ name: "write_document", args }, context), null);
  await definition.approvalDetail(args, context);
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(message, ...rest) {
    const sent = post.call(this, message, ...rest);
    if (message.input?.bytes) controller.abort();
    return sent;
  });
  const cancelled = await documents.handlers.write_document(args, context);
  assert.equal(cancelled.not_executed, true);
  assert.match(cancelled.error, /cancel/i);
  assert.equal(readFileSync(args.path, "utf8"), "original");
  assert.equal((await write(args)).action, "document_replaced");
});

test("worker readback refuses a valid workbook with different cell types", async t => {
  const args = { path: target(".xlsx"), sheets: [{ rows: [["123"]] }] };
  const wrong = buildXlsx(normalizeSheets([{ rows: [[123]] }]));
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(message, ...rest) {
    if (message.input?.bytes) message.input.bytes = wrong;
    return post.call(this, message, ...rest);
  });
  const result = await write(args);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /did not read the document back/);
  assert.equal(existsSync(args.path), false);
});

test("the approval shows the destination and an outline, not the content", async () => {
  const docx = target(".docx");
  const detail = definition.approvalDetail({ path: docx, markdown: REPORT });
  assert.match(detail.approval_text, new RegExp(`^Save a Word document to ${docx.replace(/[\\.]/g, "\\$&")}\\.`));
  assert.match(detail.approval_text, /2 paragraphs, 2 headings, 5 list items, 1 tables/);
  assert.match(detail.approval_text, /Outline:\n {2}Vendor review\n {4}Findings/);
  assert.doesNotMatch(detail.approval_text, /Preferred/);
  const xlsx = target(".xlsx");
  const sheets = definition.approvalDetail({ path: xlsx, sheets: [{ name: "Data", header: true, rows: [["ID", "Name"], ["1", "A"], ["2", "B"]] }] });
  assert.match(sheets.approval_text, /Save an? Excel workbook to .*\n\nExcel workbook: 1 sheet, 6 filled cells\.\n- Data: 3 rows × 2 columns; header: ID \| Name/);
  writeFileSync(docx, "old");
  assert.match(definition.approvalDetail({ path: docx, markdown: "# New", overwrite: true }).approval_text, /\(replaces the existing file\)/);
  assert.equal(isReadOnlyTool("write_document", [...TOOL_DEFINITIONS, definition], {}), false, "writing a document is a change");
  // A call that would be refused is refused before anyone is asked.
  const blocked = await featurePreflight({ name: "write_document", args: { path: docx, markdown: "# New" } });
  assert.equal(blocked.blocked, true);
  assert.match(blocked.message, /already exists/);
  assert.equal(await featurePreflight({ name: "write_document", args: { path: target(".docx"), markdown: "# Fine" } }), null);
});

test("the document is built once for the checks and the write, and the destination is checked each time", async () => {
  const path = target(".docx");
  const args = { path, markdown: REPORT };
  assert.equal(await featurePreflight({ name: "write_document", args }), null);
  definition.approvalDetail(args);
  // The file appeared after the approval: the write still refuses to replace it.
  writeFileSync(path, "someone else's");
  assert.match((await write(args)).error, /already exists/);
  assert.equal(readFileSync(path, "utf8"), "someone else's");
  const fresh = target(".docx");
  assert.equal((await write({ path: fresh, markdown: REPORT })).action, "document_created");
  assert.ok(texts(fresh).includes("Vendor review"));
});

test("headings with long runs of blanks are read in linear time, with the closing #s removed", () => {
  const started = Date.now();
  const blocks = parseMarkdown(Array.from({ length: 40 }, (_unused, at) => `# Title ${at}${" ".repeat(7_900)}end   ##`).join("\n"));
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
  assert.equal(blocks.length, 40);
  assert.ok(blocks[0].lines[0].map((run) => run.text).join("").endsWith(" end"));
  const heading = (line) => parseMarkdown(line)[0].lines[0].map((run) => run.text).join("");
  assert.deepEqual(["# Title ##", "# C#", "## ##", "#\tTabbed\t", "# a # b #"].map(heading), ["Title", "C#", "", "Tabbed", "a # b"]);
});

test("a long line that is almost a table separator is read in linear time (#655)", async () => {
  // Blanks, a dash, more blanks and one other character under a line with "|":
  // one such pair took the pattern this replaced about a minute.
  const almost = `a | b\n${" ".repeat(2_600)}-${" ".repeat(5_390)}x`;
  let started = Date.now();
  assert.deepEqual(parseMarkdown(almost).map((block) => block.type), ["paragraph", "item"]);
  assert.ok(Date.now() - started < 2_000, `one pair took ${Date.now() - started} ms`);
  // A document of the largest size write_document takes, in three shapes.
  const tabs = `a | b\n${"\t".repeat(2_600)}:-:${" ".repeat(5_380)}|x`;
  const cells = `a | b\n${"- | ".repeat(1_990)}x`;
  const document = Array.from({ length: 40 }, () => [almost, tabs, cells]).flat().join("\n");
  assert.ok(document.length > 950_000 && document.length <= 1_000_000);
  started = Date.now();
  assert.ok(parseMarkdown(document).every((block) => block.type !== "table"));
  assert.ok(Date.now() - started < 2_000, `the document took ${Date.now() - started} ms`);
  // The feature's own checks, which run before any approval is asked.
  started = Date.now();
  const refused = await write({ path: join(workspace, "missing", "slow.docx"), markdown: almost });
  assert.match(refused.error, /does not exist/);
  assert.equal((await write({ path: target(".docx"), markdown: almost })).action, "document_created");
  assert.ok(Date.now() - started < 2_000, `write_document took ${Date.now() - started} ms`);
});

test("a table's separator row is recognised exactly as before", () => {
  const isTable = (separator, header = "a | b") => parseMarkdown(`${header}\n${separator}\n1 | 2`)[0].type === "table";
  for (const separator of ["---|---", "-|-", "| --- | --- |", "|:--|--:|", " \t| :-: |\t:-:\t| ", ":-|-:", "---|---|", "|---|---"]) {
    assert.equal(isTable(separator), true, JSON.stringify(separator));
  }
  for (const separator of ["---", "---|---|---", "|", "||", "--- | -x-", "---\\|---", "- -|---", ": -|---", "::-|---", "---|", "|---|", "---||---",
    "---|---|\\", "\u00a0---|---", "---|---\u00a0", "", "a|b"]) {
    assert.equal(isTable(separator), false, JSON.stringify(separator));
  }
  assert.equal(isTable("---", "a |"), true, "one column");
  assert.equal(isTable("|-|-|-|", "| a | b | c |"), true);
  assert.deepEqual(parseMarkdown("a | b\n:-- | :-:\n1 | 2")[0].align, ["left", "center"]);
});

test("a Word row wider than its header is refused before approval or replacement, never silently shortened", async () => {
  const path = target(".docx");
  writeFileSync(path, "keep this");
  const args = { path, overwrite: true, markdown: "# Sales\n\nRegion | Q1\n--- | ---\nNorth | 3 | 5" };
  const preflight = await featurePreflight({ name: "write_document", args });
  assert.equal(preflight?.blocked, true);
  const result = await write(args);
  assert.match(result.error, /line 5.*3 cells.*2 columns/);
  assert.equal(readFileSync(path, "utf8"), "keep this");
  const fixed = await write({ ...args, markdown: args.markdown.replace("3 | 5", "3 \\| 5") });
  assert.equal(fixed.action, "document_replaced");
  assert.deepEqual(texts(path), ["Sales", "Region", "Q1", "North", "3 | 5"]);
});

test("the Word table limit counts padded cells across all tables before expanding short rows", async () => {
  const path = target(".docx");
  const row = "|" + " |".repeat(50);
  const table = [row, row.replaceAll(" ", "-"), ...Array(1_500).fill("|")].join("\n");
  const result = await write({ path, markdown: table + "\n\n" + table });
  assert.match(result.error ?? "", /too many table cells.*blank/i);
  assert.equal(existsSync(path), false);
});

test("a workbook that outgrows the reader's XML limit is refused before approval with a way to fix it", async () => {
  const path = target(".xlsx");
  const args = { path, sheets: [{ rows: [Array(200).fill("&".repeat(8_000))] }] };
  const preflight = await featurePreflight({ name: "write_document", args });
  assert.equal(preflight?.blocked, true);
  assert.match(preflight.message, /too large.*split/i);
  assert.doesNotMatch(preflight.message, /fault in Gizmo/);
  assert.equal(existsSync(path), false);
});

test("many [ before one link target that is not an address are read in linear time", () => {
  // Every "[" shares the next "](...)": its target is read once, not once for each.
  const line = `${"[".repeat(3_990)}](${"x ".repeat(1_995)})`;
  const document = Array.from({ length: 124 }, () => line).join("\n");
  const started = Date.now();
  const blocks = parseMarkdown(document);
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].lines[0].map((run) => run.text).join(""), line, "nothing in it is a link");
  const runs = (text) => parseInline(text).map((run) => [run.text, run.link]);
  assert.deepEqual(runs("[[a](https://e.test/x \"title\") [b](nope) [](https://e.test/y) [c] (https://e.test/z)"),
    [["[a", "https://e.test/x"], [" [b](nope) [](https://e.test/y) [c] (https://e.test/z)", null]]);
});

test("an existing file is replaced only with overwrite, and never one with several hard links", async () => {
  const path = target(".docx");
  writeFileSync(path, "keep me");
  assert.match((await write({ path, markdown: "# Replacement" })).error, /already exists\. Pass overwrite: true only if the user asked/);
  assert.equal(readFileSync(path, "utf8"), "keep me");
  const replaced = await write({ path, markdown: "# Replacement", overwrite: true });
  assert.equal(replaced.action, "document_replaced");
  assert.deepEqual(texts(path), ["Replacement"]);
  const linked = target(".docx");
  writeFileSync(linked, "shared");
  linkSync(linked, `${linked}.link.docx`);
  assert.match((await write({ path: linked, markdown: "# X", overwrite: true })).error, /several hard links/);
  assert.equal(readFileSync(linked, "utf8"), "shared");
});

test("Gizmo's protected paths, other formats and malformed content are refused without writing", async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const protectedPath = join(CONFIG_DIR, "skills", "report.docx");
  assert.match((await write({ path: protectedPath, markdown: "# X" })).error, /user-managed|private configuration/);
  assert.equal(existsSync(protectedPath), false);
  const cases = [
    [{ path: target(".pdf"), markdown: "# X" }, /must end in \.docx \(Word\) or \.xlsx/],
    [{ path: target(".docx"), sheets: [{ rows: [] }] }, /takes markdown, not sheets/],
    [{ path: target(".xlsx"), markdown: "# X" }, /takes sheets, not markdown/],
    [{ path: target(".docx"), markdown: "   " }, /needs markdown/],
    [{ path: target(".docx"), markdown: "bell \u0007" }, /U\+0007/],
    [{ path: target(".docx"), markdown: "x".repeat(8_001) }, /longer than 8000 characters/],
    [{ path: join(workspace, "missing", "a.docx"), markdown: "# X" }, /does not exist\. Create it with make_directory/],
    [{ path: target(".xlsx"), sheets: [] }, /at least one sheet/],
    [{ path: target(".xlsx"), sheets: [{ name: "a/b", rows: [] }] }, /needs a name/],
    [{ path: target(".xlsx"), sheets: [{ name: "Same", rows: [] }, { name: "same", rows: [] }] }, /Two sheets are named/],
    [{ path: target(".xlsx"), sheets: [{ rows: [[{ formula: "SUM(A1)" }]] }] }, /Cell A1 of sheet "Sheet1" must be a string, number, boolean or null/],
    [{ path: target(".xlsx"), sheets: [{ rows: [["ok"]], extra: 1 }] }, /unknown field "extra"/],
    [{ path: target(".xlsx"), sheets: [{ rows: [Array.from({ length: 10_001 }, () => 1)] }] }, /more than 10000 filled cells/],
    [{ path: target(".docx"), markdown: "# X", overwrite: "yes" }, /overwrite must be true or false/],
  ];
  for (const [args, expected] of cases) {
    const result = await write(args);
    assert.match(result.error ?? "", expected, JSON.stringify(args).slice(0, 120));
    if (args.path) assert.equal(existsSync(args.path), false);
  }
});

test("a sheet name with a tab or a line break is refused as a name, not reported as a fault (#658)", async () => {
  for (const name of ["Q1\tplan", "Q1\nplan", "Q1\rplan", "Q1\r\nplan"]) {
    const path = target(".xlsx");
    const result = await write({ path, sheets: [{ name, rows: [["x"]] }] });
    assert.match(result.error ?? "", /Sheet 1 needs a name of 1 to 31 characters on one line, without tabs/, JSON.stringify(name));
    assert.doesNotMatch(result.error, /fault in Gizmo/);
    assert.equal(existsSync(path), false);
  }
  const path = target(".xlsx");
  assert.equal((await write({ path, sheets: [{ name: " Q1  plan & <more> \"x\" ", rows: [["x"]] }] })).action, "document_created");
  assert.deepEqual(TOOL_REGISTRY.extract_document({ path }).items, [{ sheet: " Q1  plan & <more> \"x\" ", row: 1, cells: { A: "x" } }]);
});

test("cell text that looks like a workbook's _xHHHH_ escape is written so Excel shows it as typed (#658)", async () => {
  const path = target(".xlsx");
  const values = ["_x0041_ part", "_x000D_", "a_x005F_b", "_x0041_x0042_", "__x00e9__", "_xZZZZ_ _x41_ _X0041_ x0041_", "plain_text"];
  const result = await write({ path, sheets: [{ name: "S", rows: [values] }] });
  assert.equal(result.error, undefined);
  assert.equal(result.read_back.same_text, true);
  const sheet = zipParts(readFileSync(path), () => {}, "XLSX").read("xl/worksheets/sheet1.xml");
  const written = [...sheet.matchAll(/<t xml:space="preserve">([^<]*)<\/t>/g)].map((match) => match[1]);
  assert.deepEqual(written, ["_x005F_x0041_ part", "_x005F_x000D_", "a_x005F_x005F_b", "_x005F_x0041_x005F_x0042_", "__x005F_x00e9__",
    "_xZZZZ_ _x41_ _X0041_ x0041_", "plain_text"]);
  // Gizmo's readers decode what Excel would: extract_document and the Artifacts preview show the text as given.
  assert.deepEqual(Object.values(TOOL_REGISTRY.extract_document({ path }).items[0].cells), values);
  assert.deepEqual(parseWorkbook(readFileSync(path)).sheets[0].rows[0].cells.map((cell) => cell.text), values);
});

test("a workbook's _xHHHH_ escapes are written and read as each other's inverse", async () => {
  assert.equal(decodeCellText("line one_x000D_\nline two _x0041__x00E9_ _x005F_x0041_"), "line one\r\nline two A\u00e9 _x0041_");
  // An escape for a character XML cannot hold stays as written: text read from a workbook holds only what its XML could.
  for (const kept of ["_x0000_", "_x0007_", "_x001B_[2J", "_xD83D__xDE00_", "_xFFFF_", "_x004_", "_x0041", "x0041_"]) assert.equal(decodeCellText(kept), kept);
  const alphabet = ["_", "_", "x", "x", "0", "0", "0", "4", "1", "5", "F", "f", "D", "a", " "];
  let seed = 7;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
  for (let round = 0; round < 20_000; round++) {
    const text = Array.from({ length: 1 + (next() >> 8) % 24 }, () => alphabet[(next() >> 8) % alphabet.length]).join("");
    assert.equal(decodeCellText(encodeCellText(text)), text, JSON.stringify(text));
  }
  // Escaping is refused when it would take a cell past what the reader reads back.
  const long = "_x0041_".repeat(1_000);
  assert.match((await write({ path: target(".xlsx"), sheets: [{ rows: [[long]] }] })).error, /Cell A1 of sheet "Sheet1" holds more than 8000 characters as a workbook stores it/);
  const fits = target(".xlsx");
  assert.equal((await write({ path: fits, sheets: [{ rows: [["_x0041_".repeat(600)]] }] })).action, "document_created");
  assert.equal(TOOL_REGISTRY.extract_document({ path: fits }).items[0].cells.A, "_x0041_".repeat(600));
});

test("two tables in a row are written with a paragraph between them, so Word keeps them apart (#658)", async () => {
  const path = target(".docx");
  const markdown = "| a | b |\n|---|---|\n| 1 | 2 |\n\n| c |\n|---|\n| 3 |\n\n| d |\n|---|\n\nText\n\n| e |\n|---|\n| 5 |";
  assert.deepEqual(parseMarkdown(markdown).map((block) => block.type), ["table", "table", "table", "paragraph", "table"]);
  assert.equal((await write({ path, markdown })).action, "document_created");
  assert.deepEqual(texts(path), ["a", "b", "1", "2", "c", "3", "d", "Text", "e", "5"]);
  const document = zipParts(readFileSync(path), () => {}).read("word/document.xml");
  assert.doesNotMatch(document, /<\/w:tbl><w:tbl>/);
  assert.equal(document.split("</w:tbl><w:p/><w:tbl>").length, 3, "an empty paragraph between each pair of tables");
  assert.match(document, /<\/w:tbl><w:p>(?:(?!<w:tbl>).)*Text/, "a table followed by text needs none");
  assert.match(document, /<\/w:tbl><w:p\/><w:sectPr>/, "and the document still ends with a paragraph");
  assert.equal(document.split("<w:p/>").length, 4);
});

test("the documents group is on demand, listed in the catalog and loaded by turns about Office files", () => {
  const visible = toolsets.visibleToolDefinitions(TOOL_DEFINITIONS, []).map((tool) => tool.function.name);
  for (const name of ["write_document", "edit_document"]) {
    assert.ok(!visible.includes(name));
    assert.equal(toolsets.toolGroupOf(name), "documents");
  }
  assert.match(toolsets.toolGroupCatalog(TOOL_DEFINITIONS, []), /- documents: Office files\. Load to save a \.docx or \.xlsx or change part of one\. Tools: write_document, edit_document\./);
  for (const text of ["Save this as a Word document", "put it in a spreadsheet", "export to Excel", "make report.docx"]) {
    assert.deepEqual(featureRequiredGroups({}, { userText: text }).filter((id) => id === "documents"), ["documents"], text);
  }
  assert.deepEqual(featureRequiredGroups({}, { userText: "what is a word for happy" }).filter((id) => id === "documents"), []);
});

test("inline Markdown: emphasis, code, links and escapes, and snake_case left alone", () => {
  const runs = (text) => parseInline(text).map((run) => [run.text, ...["bold", "italic", "code"].filter((key) => run[key]), ...(run.link ? [run.link] : [])]);
  assert.deepEqual(runs("a **b *c* d** e"), [["a "], ["b ", "bold"], ["c", "bold", "italic"], [" d", "bold"], [" e"]]);
  assert.deepEqual(runs("snake_case_name and __init__ x"), [["snake_case_name and "], ["init", "bold"], [" x"]]);
  assert.deepEqual(runs("\\*not\\* `a*b*c` ***both***"), [["*not* "], ["a*b*c", "code"], [" "], ["both", "bold", "italic"]]);
  assert.deepEqual(runs("[x](javascript:alert(1)) <https://e.test/a> [m](mailto:a@e.test)"),
    [["[x](javascript:alert(1)) "], ["https://e.test/a", "https://e.test/a"], [" "], ["m", "mailto:a@e.test"]]);
  assert.deepEqual(runs("2 * 3 and a* b"), [["2 * 3 and a* b"]]);
  const started = Date.now();
  parseInline(`${"*a [b <c _d ".repeat(1_000)}`);
  parseInline("**".repeat(4_000));
  assert.ok(Date.now() - started < 1_000, `unmatched delimiters took ${Date.now() - started} ms`);
});

test("Word numbering continues around a nested bullet and restarts after a sibling bullet", async () => {
  const path = target(".docx");
  const markdown = "5. First\n  - Detail\n6. Second\n- Divider\n1. Restart\n2. Next";
  assert.equal((await write({ path, markdown })).action, "document_created");
  assert.deepEqual(texts(path), ["First", "Detail", "Second", "Divider", "Restart", "Next"]);
  assert.deepEqual(wordNumbering(zipParts(readFileSync(path), () => {})), {
    paragraphs: [[2, 0], [1, 1], [2, 0], [1, 0], [3, 0], [3, 0]],
    starts: [[2, 0, 5], [3, 0, 1]],
  });
});

test("Word gives nested ordered lists their own starts after a bullet and under a new parent", async () => {
  const path = target(".docx");
  const markdown = [
    "1. Parent", "  3. First", "  4. Second", "  - Divider", "  5. Restart", "  6. Next",
    "2. Other parent", "  5. New list", "    4. Grandchild", "  6. Continue",
  ].join("\n");
  assert.equal((await write({ path, markdown })).action, "document_created");
  assert.deepEqual(wordNumbering(zipParts(readFileSync(path), () => {})), {
    paragraphs: [[2, 0], [3, 1], [3, 1], [1, 1], [4, 1], [4, 1], [2, 0], [5, 1], [6, 2], [5, 1]],
    starts: [[2, 0, 1], [3, 1, 3], [4, 1, 5], [5, 1, 5], [6, 2, 4]],
  });
});

test("a table beginning with a list marker still ends the earlier numbered list", () => {
  const blocks = parseMarkdown("3. First\n4. Second\n1. Header | Value\n--- | ---\nX | Y\n1. Fresh");
  assert.deepEqual(blocks.map((block) => block.type), ["item", "item", "table", "item"]);
  assert.notEqual(blocks[3].list, blocks[0].list);
  assert.equal(blocks[3].start, 1);
});

test("block Markdown: list levels and numbering, table alignment, headings and rules", () => {
  const blocks = parseMarkdown("3. third\n4. fourth\n\n5. still the same list\n- bullet\n    - deeper\n  - back up\n\npara\n\n1. new list\n\n## Title ##\n* * *\n|a|b|\n|-:|:-:|\n|1|\n");
  const items = blocks.filter((block) => block.type === "item").map((block) => [block.ordered, block.list, block.start, block.level]);
  assert.deepEqual(items, [[true, 1, 3, 0], [true, 1, 3, 0], [true, 1, 3, 0], [false, 2, 1, 0], [false, 3, 1, 1], [false, 4, 1, 1], [true, 5, 1, 0]]);
  const heading = blocks.find((block) => block.type === "heading");
  assert.equal(heading.level, 2);
  assert.equal(heading.lines[0][0].text, "Title");
  assert.ok(blocks.some((block) => block.type === "rule"));
  const table = blocks.find((block) => block.type === "table");
  assert.deepEqual(table.align, ["right", "center"]);
  assert.deepEqual(table.rows[0].map((cell) => cell.map((run) => run.text).join("")), ["1", ""], "a short row is padded");
  assert.deepEqual(parseMarkdown("Pros | Cons\n---\nafter").map((block) => block.type), ["paragraph", "rule", "paragraph"],
    "a separator with fewer cells than the header is a rule");
});

// --- In a chat --------------------------------------------------------------------------------

function mockUi() {
  const ui = { viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "learned"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  return ui;
}
const toolCall = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: `id-${++serial}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const toolResults = (messages) => messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));

// The model saves one document; the user answers the approval with `decision`.
async function saveInChat(args, decision) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n");
  await askBefore("write_document");
  let last = [];
  const api = async (messages) => {
    last = messages;
    return toolResults(messages).length ? finishReply({ role: "assistant", content: "Saved." }, "stop") : toolCall("write_document", args);
  };
  const ui = mockUi();
  const approvals = [];
  ui.confirmTool = async (tool) => { approvals.push(formatToolApproval(tool)); return typeof decision === "function" ? decision() : decision; };
  const agent = quitAfter(createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] }));
  await agent.start();
  await agent.submit("Save the review as a Word document.");
  await agent.quit();
  return { approvals, result: toolResults(last)[0] };
}

test("a document approval cannot overwrite changes made while the prompt was open", async () => {
  for (const existing of [false, true]) {
    const path = target(".docx");
    if (existing) writeFileSync(path, "reviewed version");
    const args = { path, markdown: REPORT, overwrite: true };
    const { approvals, result } = await saveInChat(args, () => {
      writeFileSync(path, "saved by someone else");
      return true;
    });
    assert.equal(approvals.length, 1);
    assert.equal(result.not_executed, true);
    assert.equal(readFileSync(path, "utf8"), "saved by someone else");
    assert.match(result.error, /changed.*approval/);
    const retried = await saveInChat(args, true);
    assert.equal(retried.result.action, "document_replaced", retried.result.error);
  }
});

test("workbook saves cannot overwrite a file created or edited during worker readback", async t => {
  const post = Worker.prototype.postMessage;
  let duringReadback;
  t.mock.method(Worker.prototype, "postMessage", function(message, ...rest) {
    if (!duringReadback || !message.input?.bytes || !message.input.sheets) return post.call(this, message, ...rest);
    // Hold the verification job until after a different writer has saved the file.
    const intervene = duringReadback;
    duringReadback = null;
    setImmediate(() => {
      intervene();
      post.call(this, message, ...rest);
    });
  });
  for (const existing of [false, true]) {
    const path = target(".xlsx");
    if (existing) writeFileSync(path, "reviewed version");
    const args = { path, sheets: [{ rows: [["Invoice", 7]] }], overwrite: true };
    duringReadback = () => writeFileSync(path, "someone else's!!");
    const { approvals, result } = await saveInChat(args, true);
    assert.equal(approvals.length, 1);
    assert.equal(duringReadback, null, "the edit happened after approval, before readback finished");
    assert.equal(result.not_executed, true);
    assert.match(result.error, /changed.*approval/);
    assert.equal(readFileSync(path, "utf8"), "someone else's!!");
    const retried = await saveInChat(args, true);
    assert.equal(retried.approvals.length, 1);
    assert.equal(retried.result.action, "document_replaced", retried.result.error);
    assert.deepEqual(retried.result.read_back, { cells: 2, same_text: true });
  }
  // No approval was requested. A save must still protect its starting revision.
  const path = target(".xlsx");
  writeFileSync(path, "old");
  duringReadback = () => writeFileSync(path, "new");
  const result = await write({ path, sheets: [{ rows: [[1]] }], overwrite: true });
  assert.equal(result.not_executed, true);
  assert.match(result.error, /destination changed/);
  assert.equal(readFileSync(path, "utf8"), "new");
});

test("in ask mode the approval shows the destination and outline, and a denial writes nothing", async () => {
  const path = target(".docx");
  const denied = await saveInChat({ path, markdown: REPORT }, false);
  assert.equal(denied.approvals.length, 1);
  assert.match(denied.approvals[0], /write_document\nSave a Word document to .*out-\d+\.docx\./);
  assert.match(denied.approvals[0], /Outline:\n {2}Vendor review/);
  assert.equal(denied.result.denied, true);
  assert.equal(existsSync(path), false);
  const approved = await saveInChat({ path, markdown: REPORT }, true);
  assert.equal(approved.result.action, "document_created");
  assert.equal(texts(path)[0], "Vendor review");
  // An existing file without overwrite is refused before anyone is asked.
  const refused = await saveInChat({ path, markdown: "# Other" }, true);
  assert.equal(refused.approvals.length, 0);
  assert.equal(refused.result.not_executed, true);
  assert.match(refused.result.error, /already exists/);
  assert.equal(texts(path)[0], "Vendor review");
});

test("a scripted values-only export keeps numeric zero and text IDs and flags a missing cache without changing the source", async () => {
  const { filePrompt } = await import("../src/desktop/renderer/file-draft.js");
  const { storeAttachmentFromPath } = await import("../src/attachments.js");
  // A charted XlsxWriter workbook with D2's cached result removed.
  const bytes = readFileSync(join(import.meta.dirname, "fixtures/budget-with-chart.xlsx"));
  const source = target(".xlsx"), output = target(".xlsx");
  writeFileSync(source, bytes);
  const attachment = storeAttachmentFromPath(source);
  const preview = parseWorkbook(bytes);
  assert.deepEqual(preview.sheets[0].rows[1].cells.map(cell => cell.text), ["00123", "42", "0", "=SUM(B2:C2)"]);
  assert.ok(zipParts(bytes, () => {}).names.includes("xl/charts/chart1.xml"));
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n");
  await askBefore("write_document");
  let results = [];
  const ui = mockUi(), approvals = [];
  ui.confirmTool = async tool => { approvals.push(formatToolApproval(tool)); return true; };
  // Drive the same extract and write tools a user-approved request can use.
  // This models the requested conversion, not a promise about a live model.
  const api = async messages => {
    results = toolResults(messages);
    if (!results.length) return toolCall("extract_document", { path: attachment.path });
    if (results.length === 1 && results[0].items) {
      const [head, body] = results[0].items;
      const { A, B, C, D } = body.cells;
      const cached = cell => cell.cached_value === null ? null : Number(cell.cached_value);
      return toolCall("write_document", { path: output, sheets: [{ name: body.sheet, header: true,
        rows: [Object.values(head.cells), [A, Number(B), cached(C), cached(D)]] }] });
    }
    return finishReply({ role: "assistant", content: "D2 had no stored result and was left blank." }, "stop");
  };
  const agent = quitAfter(createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] }));
  await agent.start();
  await agent.submit(filePrompt("export", "", "xlsx"), { attachments: [attachment] });
  await agent.quit();
  const [extracted, written] = results;
  assert.deepEqual(extracted.items[1].cells, { A: "00123", B: "42",
    C: { formula: "B2-42", cached_value: "0" }, D: { formula: "SUM(B2:C2)", cached_value: null } });
  assert.ok(extracted.warnings.some(text => text.includes("no cached value")));
  assert.ok(extracted.warnings.some(text => text.includes("xl/charts/chart1.xml")));
  assert.ok(approvals.some(text => /write_document.*Save an Excel workbook/s.test(text)));
  assert.equal(written.action, "document_created");
  const copy = readFileSync(output), zip = zipParts(copy, () => {});
  assert.deepEqual(parseXlsx(copy, () => {}).items.filter(cell => cell.row === 2).map(cell => [cell.address, cell.kind, cell.value]),
    [["A2", "text", "00123"], ["B2", "number", "42"], ["C2", "number", "0"]]);
  assert.doesNotMatch(zip.read("xl/worksheets/sheet1.xml"), /<f[\s>]|<c r="D2"/);
  assert.equal(zip.names.some(name => name.startsWith("xl/charts/")), false);
  assert.deepEqual(readFileSync(source), bytes);
  assert.deepEqual(readFileSync(attachment.path), bytes);
});

test("a destination that changes while a document is prepared is left alone, also without an approval", async () => {
  const { preflight } = documents;
  for (const [extension, content] of [[".docx", { markdown: "# New" }], [".xlsx", { sheets: [{ rows: [[1]] }] }]]) {
    for (const before of [null, "first"]) {
      const path = target(extension), args = { path, ...content, overwrite: true };
      if (before) writeFileSync(path, before);
      const checked = preflight.write_document(args, {});
      writeFileSync(path, "second");
      assert.equal(await checked, null);
      const result = await write(args);
      assert.equal(result.not_executed, true, `${extension} ${before}`);
      assert.match(result.error, /destination changed/);
      assert.equal(readFileSync(path, "utf8"), "second");
    }
  }
});
