// edit_document: a change to part of an existing Word or Excel file. Each
// test compares every part of the package before and after: what was not
// asked for keeps its exact bytes, still compressed. (Microsoft Office is
// not part of these tests: they prove what is in the file.)
import { askBefore } from "./helpers/approval-rules.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { altered, control, packed, relationships, wordParagraph, wordParts, wordRun, workbookParts } from "./fixtures/editable-package.js";

const { workspace, quitAfter } = fixtureHome("edit-document", {
  workspace: true,
  env: { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" },
});

const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { zipParts } = await import("../src/ooxml-package.js");
const { parseXlsx } = await import("../src/xlsx-extraction.js");
const { parseDocx } = await import("../src/docx-extraction.js");
const { editDocument } = await import("../src/documents/edit.js");
const { filesFromResult } = await import("../src/conversation-files.js");
const { createTaskEvidence } = await import("../src/task-evidence.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { buildDebugPack } = await import("../src/debug.js");
const { canonicalPath } = await import("../src/paths.js");
const documents = (await import("../src/features/documents.js")).default;

const none = () => {};
const SHEET = "xl/worksheets/sheet1.xml", LOG = "xl/worksheets/sheet2.xml", BOOK = "xl/workbook.xml", DOCUMENT = "word/document.xml";
const open = (bytes) => zipParts(bytes, none, "OOXML", { macros: true });

// The names of the parts that differ. Every other entry must have the same
// bytes in the file, headers and compressed data included.
function changedParts(before, after) {
  const old = open(before), now = open(after);
  const entries = new Map(now.members.map((member) => [member.name, member]));
  return old.members.filter(({ name, local }) => {
    const member = entries.get(name);
    return !member || !before.subarray(...local).equals(after.subarray(...member.local));
  }).map(({ name }) => name).sort();
}
function edit(parts, request, format = "xlsx", options) {
  const bytes = Buffer.isBuffer(parts) ? parts : packed(parts, options);
  const result = editDocument({ bytes, format, request }, none);
  const zip = open(result.bytes);
  return { ...result, before: bytes, changed: changedParts(bytes, result.bytes), read: (name) => zip.read(name), names: zip.names };
}
const word = (parts, replace) => edit(parts, { replace }, "docx");
const refuses = (parts, request, message, format = "xlsx") => assert.throws(() => edit(parts, request, format), message);
// A part's text with the given pieces swapped, each found exactly once.
const swapped = (text, ...pairs) => pairs.reduce((result, [from, to]) => {
  assert.equal(result.split(from).length, 2, `${from} once`);
  return result.replace(from, () => to);
}, text);
const inline = (address, style, text, prefix = "") => `<${prefix}c r="${address}"${style ? ` s="${style}"` : ""} t="inlineStr"><${prefix}is><${prefix}t xml:space="preserve">${text}</${prefix}t></${prefix}is></${prefix}c>`;
const setCell = (cell, value, sheet = "Order") => ({ cells: [{ sheet, cell, value }] });
const RECALCULATE = ['<calcPr calcId="191029"/>', '<calcPr calcId="191029" fullCalcOnLoad="1"/>'];

// --- Excel: cells -----------------------------------------------------------

test("setting cells changes those cells and the calculation setting, and nothing else in the workbook", () => {
  const parts = workbookParts();
  const result = edit(parts, { cells: [{ sheet: "Order", cell: "A2", value: "R&D <new>" }, { sheet: "order", cell: "b3", value: 0.25 },
    { sheet: "Order", cell: "A4", value: false }, { sheet: "Order", cell: "D2", value: null }] });
  assert.deepEqual(result.changed, [BOOK, SHEET]);
  assert.deepEqual(result.names, Object.keys(parts));
  assert.equal(result.read(SHEET), swapped(parts[SHEET], ['<c r="A2" t="s"><v>1</v></c>', inline("A2", "", "R&amp;D &lt;new&gt;")],
    ['<c r="B3" s="3"><v>0.2</v></c>', '<c r="B3" s="3"><v>0.25</v></c>'], ['<c r="A4" t="b"><v>1</v></c>', '<c r="A4" t="b"><v>0</v></c>'],
    ['<c r="D2" t="s"><v>1</v></c>', '<c r="D2"></c>']));
  assert.equal(result.read(BOOK), swapped(parts[BOOK], RECALCULATE));
  assert.deepEqual(result.changes, [{ where: "Order!A2", old: '"Shared text"', new: '"R&D <new>"' }, { where: "Order!B3", old: "0.2", new: "0.25" },
    { where: "Order!A4", old: "true", new: "false" }, { where: "Order!D2", old: '"Shared text"', new: "(empty)" }]);
  assert.match(result.notes.join("\n"), /formulas in the file are out of date until Excel opens it/);
  assert.match(result.notes.join("\n"), /Pivot tables show their old data/);
});

test("a cell that shares its text with another leaves the other one and the shared strings alone", () => {
  const result = edit(workbookParts(), setCell("A2", "Changed"));
  const cells = Object.fromEntries(parseCells(result, 1));
  assert.equal(cells.A2, "Changed");
  assert.equal(cells.D2, "shared 1");
  assert.ok(!result.changed.includes("xl/sharedStrings.xml"));
});
// The values of a sheet's cells, read apart from the editor's own code.
function parseCells(result, number) {
  return [...result.read(`xl/worksheets/sheet${number}.xml`).matchAll(/<(?:x:)?c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>(.*?)<\/(?:x:)?c>)/g)].map(([, address, tag, body = ""]) => {
    const value = /<(?:x:)?(?:v|t)(?: [^>]*)?>([^<]*)</.exec(body)?.[1] ?? "";
    return [address, / t="s"/.test(tag) ? `shared ${value}` : /<(?:x:)?f/.test(body) ? `formula ${value}` : value];
  });
}

test("text that starts with = is stored as text, never as a formula", () => {
  const parts = workbookParts();
  const result = edit(parts, { cells: [{ sheet: "Order", cell: "A2", value: '=HYPERLINK("http://example.test")' }], add_rows: [{ table: "Orders", rows: [["=1+1", 1, 2]] }] });
  const count = (text) => text.split("<f>").length;
  assert.equal(count(result.read(SHEET)), count(parts[SHEET]) + 1, "only the table's own formula was added");
  assert.ok(result.read(SHEET).includes(inline("A2", "", '=HYPERLINK("http://example.test")')));
  assert.ok(result.read(SHEET).includes(inline("A9", "5", "=1+1")));
  assert.match(result.notes.join("\n"), /saved as text, not as a formula/);
});

test("a formula gives way only to replace_formulas, and then the calculation chain goes with its references", () => {
  const parts = workbookParts();
  refuses(parts, setCell("B4", 5), /Order!B4 holds a formula \(=SUM\(C7:C8\)\*B3 \(last result 70\)\).*replace_formulas/);
  assert.ok(!edit(parts, setCell("B3", 5)).changed.includes("xl/calcChain.xml"), "no formula changed, so the chain stays");
  const result = edit(parts, { ...setCell("B4", 5), replace_formulas: true });
  assert.deepEqual(result.changed, ["[Content_Types].xml", "xl/_rels/workbook.xml.rels", "xl/calcChain.xml", BOOK, SHEET]);
  assert.ok(!result.names.includes("xl/calcChain.xml"));
  assert.doesNotMatch(result.read("[Content_Types].xml") + result.read("xl/_rels/workbook.xml.rels"), /calcChain/);
  assert.equal(result.read("xl/_rels/workbook.xml.rels").split("<Relationship ").length, parts["xl/_rels/workbook.xml.rels"].split("<Relationship ").length - 1);
  assert.ok(result.read(SHEET).includes('<c r="B4" s="4"><v>5</v></c>'));
});

test("the first cell of a filled-down formula is refused, one below it can be replaced", () => {
  const parts = workbookParts();
  refuses(parts, { ...setCell("B3", 1, "Work log"), replace_formulas: true }, /Other cells use the formula stored in Work log!B3/);
  const result = edit(parts, { ...setCell("B4", 1, "Work log"), replace_formulas: true });
  assert.equal(result.read(LOG), swapped(parts[LOG], ['<x:f t="shared" si="0"/><x:v>9</x:v>', ""], ['<x:c r="B4" s="4">', '<x:c r="B4" s="4"><x:v>1</x:v>']));
});

test("a day goes into a date cell as that date, and stays text elsewhere", () => {
  const parts = workbookParts();
  const result = edit(parts, { cells: [{ cell: "Order_date", value: "2026-12-30" }, { sheet: "Order", cell: "A3", value: "2026-12-30" }] });
  assert.ok(result.read(SHEET).includes('<c r="B2" s="2"><v>46386</v></c>'));
  assert.ok(result.read(SHEET).includes(inline("A3", "", "2026-12-30")));
  assert.deepEqual(result.changes[0], { where: "Order!B2 (Order_date)", old: "2025-12-09", new: "2026-12-30" });
  const since1904 = altered(parts, BOOK, "<workbookPr/>", '<workbookPr date1904="1"/>');
  assert.ok(edit(since1904, { cells: [{ cell: "Order_date", value: "2026-12-30" }] }).read(SHEET).includes(`<v>${46386 - 1462}</v>`));
  // "Day" in quotes is text of the format, not a day.
  assert.ok(edit(parts, setCell("B7", "2026-12-30")).read(SHEET).includes(inline("B7", "4", "2026-12-30")));
});

test("a new cell goes in its place in the row or a new row, with the column's style", () => {
  const parts = workbookParts();
  const result = edit(parts, { cells: [["C3", 1], ["F3", "2026-12-30"], ["B5", "x"], ["A20", 2]].map(([cell, value]) => ({ sheet: "Order", cell, value })) });
  const xml = result.read(SHEET);
  assert.ok(xml.includes('<row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" s="3"><v>0.2</v></c><c r="C3"><v>1</v></c><c r="F3" s="2"><v>46386</v></c></row>'), "spans no longer fits the row");
  assert.match(xml, /<\/row><row r="5">.*?<\/row><row r="6" /);
  assert.ok(xml.includes('<row r="20"><c r="A20"><v>2</v></c></row></sheetData>'));
  assert.ok(xml.includes('<dimension ref="A1:F20"/>'));
});

test("cells Excel owns or that a value would break are refused", () => {
  const parts = workbookParts();
  refuses(parts, setCell("B1", 1), /inside the merged cell A1:C1; its value is in A1/);
  assert.ok(edit(parts, { cells: [{ cell: "title", value: "Offer" }] }).read(SHEET).includes(inline("A1", "1", "Offer")));
  refuses(parts, setCell("B6", "Count"), /column heading of the table "Orders"/);
  refuses(parts, setCell("B4", 3, "Pivot"), /part of a pivot table/);
  const array = altered(parts, SHEET, '<c r="B7" s="4"><v>10</v></c>', '<c r="B7" s="4"><f t="array" ref="B7:B8">C7:C8</f><v>10</v></c>');
  refuses(array, { ...setCell("B8", 1), replace_formulas: true }, /belongs to an array formula/);
  refuses(altered(parts, SHEET, '<c r="B7" s="4">', '<c r="B7" s="4" vm="1">'), setCell("B7", 1), /linked data type/);
  const locked = altered(parts, SHEET, '<mergeCells count="1">', '<sheetProtection sheet="1" objects="1"/><mergeCells count="1">');
  refuses(locked, setCell("A2", 1), /"Order" is protected/);
  assert.ok(edit(locked, setCell("A2", 1, "Work log")), "another sheet of the same workbook can change");
  assert.ok(edit(altered(locked, SHEET, 'sheet="1"', 'sheet="0"'), setCell("A2", 1)));
  const reserved = altered(parts, BOOK, "<workbookPr/>", '<fileSharing reservationPassword="ABCD"/><workbookPr/>');
  refuses(reserved, setCell("A2", 1), /password to modify/);
});

test("a cell that cannot be found is refused with the names that exist", () => {
  const parts = workbookParts(), one = (entry) => ({ cells: [{ value: 1, ...entry }] });
  refuses(parts, one({ cell: "A1" }), /needs sheet.*"Order", "Work log", "Pivot"/);
  refuses(parts, one({ cell: "A1", sheet: "Orders" }), /no sheet named "Orders". Its sheets: "Order", "Work log", "Pivot"/);
  refuses(parts, one({ cell: "Due" }), /"Due" is neither a cell.*"Order_date", "Quantities", "Title"/);
  refuses(parts, one({ cell: "Quantities" }), /stands for several cells \(B7:B8\)/);
  refuses(parts, one({ cell: "A1:B2", sheet: "Order" }), /names a range/);
  refuses(parts, { cells: [{ cell: "A2", sheet: "Order" }] }, /needs value/);
  refuses(parts, { cells: [{ cell: "A2", sheet: "Order", value: 1, bold: true }] }, /unknown field "bold"/);
  refuses(parts, { cells: [{ cell: "B2", sheet: "Order", value: 1 }, { cell: "Order_date", value: 2 }] }, /Order!B2 is changed twice/);
  refuses(parts, {}, /Pass cells or add_rows/);
  const remote = altered(parts, BOOK, "Order!$B$2", "[1]Order!$B$2");
  refuses(remote, one({ cell: "Order_date" }), /no sheet named|does not stand/);
});

test("the calculation setting is added where the schema wants it, and a manual workbook says so", () => {
  const parts = workbookParts();
  const bare = altered(parts, BOOK, '<calcPr calcId="191029"/>', "");
  assert.ok(edit(bare, setCell("A2", 1)).read(BOOK).includes('</definedNames><calcPr fullCalcOnLoad="1"/><pivotCaches>'));
  const manual = altered(parts, BOOK, "<calcPr ", '<calcPr calcMode="manual" fullCalcOnLoad="0" ');
  const result = edit(manual, setCell("A2", 1));
  assert.ok(result.read(BOOK).includes('<calcPr calcMode="manual" fullCalcOnLoad="1" calcId="191029"/>'));
  assert.match(result.notes.join("\n"), /press F9/);
});

// --- Excel: rows ---------------------------------------------------------------

const TABLE = "xl/tables/table1.xml";
const addToTable = (...rows) => ({ add_rows: [{ table: "Orders", rows }] });
const TOTAL = "<f>Orders[[#This Row],[Qty]]*Orders[[#This Row],[Price]]</f>";

test("rows added to a table extend it and its filter, with the last row's styles and the column's formula", () => {
  const parts = workbookParts();
  const result = edit(parts, addToTable(["Screw", 5, 2.5], ["Washer", null, 1, null]));
  assert.deepEqual(result.changed, ["[Content_Types].xml", "xl/_rels/workbook.xml.rels", "xl/calcChain.xml", TABLE, BOOK, SHEET].sort());
  assert.equal(result.read(TABLE), parts[TABLE].replaceAll("A6:D8", "A6:D10"));
  assert.equal(result.read(SHEET), swapped(parts[SHEET], ['<dimension ref="A1:D9"/>', '<dimension ref="A1:D10"/>'], ["</sheetData>",
    `<row r="9">${inline("A9", "5", "Screw")}<c r="B9" s="4"><v>5</v></c><c r="C9" s="4"><v>2.5</v></c><c r="D9" s="4">${TOTAL}</c></row>` +
    `<row r="10">${inline("A10", "5", "Washer")}<c r="B10" s="4"/><c r="C10" s="4"><v>1</v></c><c r="D10" s="4">${TOTAL}</c></row></sheetData>`]));
  assert.equal(result.rows[0].where, "Order!A9:D10 (table Orders)");
  assert.match(result.rows[0].after, /^after row 8: "Nut" \| 20 \| 10/);
  assert.match(result.notes.join("\n"), /keep that range, so they may not include the new rows/);
});

test("empty rows at the end of a table are filled before it grows", () => {
  const parts = altered(workbookParts(), SHEET, "</row></sheetData>", '</row><row r="9"><c r="A9" s="1"/></row></sheetData>');
  parts[TABLE] = parts[TABLE].replaceAll("A6:D8", "A6:D9").replace('id="1" name="Orders"', 'id="1" insertRow="1" name="Orders"');
  const one = edit(parts, addToTable(["Screw", 5, 2.5]));
  assert.equal(one.read(TABLE), parts[TABLE].replace(' insertRow="1"', ""));
  assert.ok(one.read(SHEET).includes(`<row r="9">${inline("A9", "1", "Screw")}`), "the empty cell's own style stays");
  assert.match(edit(parts, addToTable(["Screw"], ["Washer"])).read(TABLE), /ref="A6:D10".*<autoFilter ref="A6:D10"/);
});

test("a table that cannot grow safely is refused with what is in the way", () => {
  const parts = workbookParts(), add = addToTable(["Screw", 1, 2]);
  const below = (cells) => altered(parts, SHEET, "</row></sheetData>", `</row><row r="9">${cells}</row></sheetData>`);
  refuses(below('<c r="C9"><v>1</v></c>'), add, /go to Order!A9:D9, but C9 there is not empty/);
  assert.ok(edit(below('<c r="C9" s="1"/><c r="F9"><v>1</v></c>'), add), "an empty cell, or one beside the table, is not in the way");
  refuses(altered(parts, SHEET, '<mergeCell ref="A1:C1"/>', '<mergeCell ref="A1:C1"/><mergeCell ref="D9:E9"/>'), add, /a merged cell is in the way/);
  refuses(altered(parts, TABLE, 'totalsRowShown="0"', 'totalsRowCount="1"'), add, /totals row/);
  refuses(altered(parts, TABLE, ' id="1"', ' id="1" tableType="queryTable"'), add, /filled from outside the workbook/);
  refuses(parts, addToTable(["a", 1, 2, null, 5]), /5 values in a row, but the table "Orders" has 4 columns: "Item", "Qty", "Price", "Total"/);
  refuses(parts, addToTable(["a", 1, 2, 3]), /"Total" of "Orders" is worked out by a formula. Pass null/);
  refuses(parts, { add_rows: [{ table: "Sales", rows: [[1]] }] }, /no table named "Sales". Its tables: "Orders"/);
  refuses(parts, { add_rows: [{ table: "Orders", sheet: "Order", rows: [[1]] }] }, /either table or sheet/);
  refuses(parts, { add_rows: [{ table: "Orders", rows: [[1]] }, { table: "Orders", rows: [[2]] }] }, /Add them in separate calls/);
  refuses(parts, addToTable(), /needs rows/);
  refuses(parts, { ...add, cells: [{ sheet: "Order", cell: "A9", value: 1 }] }, /A9 is changed twice/);
  const covered = altered(parts, "xl/drawings/drawing1.xml", "<xdr:col>5</xdr:col>", "<xdr:col>1</xdr:col>");
  assert.match(edit(covered, add).notes.join("\n"), /chart or picture covers some of the new rows/);
  assert.doesNotMatch(edit(parts, add).notes.join("\n"), /covers/);
});

test("a table formula with addresses that depend on the row is left out and reported", () => {
  const formula = "Orders[[#This Row],[Qty]]*Orders[[#This Row],[Price]]</calculatedColumnFormula>";
  const withFormula = (text) => altered(workbookParts(), TABLE, formula, `${text}</calculatedColumnFormula>`);
  for (const text of ["B7*C7", "SUM(Orders[Qty])+$B7", "SUM(7:7)"]) {
    const result = edit(withFormula(text), addToTable(["Screw", 1, 2]));
    assert.ok(result.read(SHEET).includes('<c r="D9" s="4"/>'), text);
    assert.match(result.notes.join("\n"), /formula of the table column "Total" was not filled into the new rows/);
  }
  for (const text of ["Orders[[#This Row],[Q1]]*Order!$B$3", 'LOG10(Orders[[#This Row],[Qty]])&amp;"B7"', "Orders[[#This Row],['[B7'] A1]]"]) {
    assert.ok(edit(withFormula(text), addToTable(["Screw", 1, 2])).read(SHEET).includes(`<f>${text}</f>`), text);
  }
});

test("rows added to a sheet go after its last filled row and leave its formulas as they were", () => {
  const parts = workbookParts();
  const result = edit(parts, { add_rows: [{ sheet: "Work log", rows: [["2026-12-31", 6], [null, 5]] }] });
  assert.deepEqual(result.changed, [BOOK, LOG]);
  assert.equal(result.read(LOG), swapped(parts[LOG], ["</x:sheetData>", '<x:row r="5"><x:c r="A5" s="2"><x:v>46387</x:v></x:c><x:c r="B5" s="4"><x:v>6</x:v></x:c></x:row>' +
    '<x:row r="6"><x:c r="A6" s="2"/><x:c r="B6" s="4"><x:v>5</x:v></x:c></x:row></x:sheetData>']));
  refuses(parts, { add_rows: [{ sheet: "Order", rows: [["x"]] }] }, /ends with the table "Orders". Pass table/);
  // The heading's bold is not for the data under it, and an empty sheet starts at row 1.
  const heading = { ...parts, [LOG]: parts[LOG].replace(/<x:row r="2">.*<\/x:row>/, "") };
  assert.ok(edit(heading, { add_rows: [{ sheet: "Work log", rows: [["Mon", 1]] }] }).read(LOG).includes(`<x:row r="2">${inline("A2", "", "Mon", "x:")}`));
  const empty = { ...parts, [LOG]: parts[LOG].replace(/<x:sheetData>.*<\/x:sheetData>/, "<x:sheetData/>") };
  assert.ok(edit(empty, { add_rows: [{ sheet: "Work log", rows: [[1]] }] }).read(LOG).includes('<x:sheetData><x:row r="1"><x:c r="A1"><x:v>1</x:v></x:c></x:row></x:sheetData>'));
});

test("workbooks saved by other programs can be changed and read back", () => {
  for (const [file, cell] of [["budget-with-chart.xlsx", "B2"], ["openpyxl-styled.xlsx", "A1"]]) {
    const bytes = readFileSync(join(import.meta.dirname, "fixtures", file));
    const sheet = parseXlsx(bytes, none).items[0].sheet;
    const result = edit(bytes, setCell(cell, 77, sheet));
    assert.deepEqual(result.changed, [BOOK, SHEET], file);
    assert.equal(parseXlsx(result.bytes, none).items.find((item) => item.address === cell).value, "77");
  }
});

// --- Word -------------------------------------------------------------------------

const t = (text) => `<w:t xml:space="preserve">${text}</w:t>`;

test("a placeholder is replaced everywhere, also when it is split over runs, and nothing else changes", () => {
  const parts = wordParts();
  const result = word(parts, [{ find: "{{Client}}", text: "R&D Ltd" }]);
  assert.deepEqual(result.changed, [DOCUMENT, "word/header1.xml"]);
  assert.equal(result.read("word/header1.xml"), swapped(parts["word/header1.xml"], ["{{Client}}", "R&amp;D Ltd"]));
  // The first run keeps its formatting and takes the text; the marks between the runs stay.
  assert.equal(result.read(DOCUMENT), swapped(parts[DOCUMENT], [t("Offer for {{Client}}"), t("Offer for R&amp;D Ltd")], [t("Dear {{"), t("Dear R&amp;D Ltd")],
    [t("Cli"), ""], [t("ent}}, hello"), t(", hello")]));
  assert.deepEqual(result.changes, [{ where: "Text, 3 places", old: '"{{Client}}"', new: '"R&D Ltd"' }]);
  assert.match(result.notes.join("\n"), /field, such as a table of contents/);
  assert.match(open(result.bytes).read("word/comments.xml"), /Is \{\{Client\}\} right/);
});

test("line breaks and tabs in new text become Word's own, and the file's layout stays", () => {
  const parts = wordParts(wordParagraph(wordRun("a\n  {{X}}\tb")));
  assert.equal(word(parts, [{ find: "{{X}}", text: "1\n2\t3" }]).read(DOCUMENT),
    swapped(parts[DOCUMENT], [t("a\n  {{X}}\tb"), `${t("a\n  1")}<w:br/>${t("2")}<w:tab/>${t("3\tb")}`]));
  // Text over a line break or a tab can be found as well.
  const lines = wordParts(wordParagraph(`<w:r>${t("one")}<w:br/>${t("two")}<w:tab/>${t("three")}</w:r>`));
  assert.ok(word(lines, [{ find: "one\ntwo\t", text: "" }]).read(DOCUMENT).includes(`<w:p><w:r>${t("three")}</w:r></w:p>`));
});

test("several replacements in one text are matched against the original, never against each other", () => {
  const parts = wordParts(wordParagraph(wordRun("{{A}} and {{B}}, {{A}}"), wordRun("{{B}}")));
  const result = word(parts, [{ find: "{{A}}", text: "{{B}}" }, { find: "{{B}}", text: "b" }]);
  assert.deepEqual(parseDocx(result.bytes, none).items.map((item) => item.text), ["{{B}} and b, {{B}}b"]);
  assert.deepEqual(result.changes.map((change) => change.where), ["Text, 2 places", "Text, 2 places"]);
  refuses(parts, { replace: [{ find: "{{A}} and", text: "" }, { find: "and {{B}}", text: "" }] }, /touch the same text/, "docx");
  refuses(parts, { replace: [{ find: "{{C}}", text: "" }] }, /"\{\{C\}\}" is not in the document's text. Its placeholders: "\{\{A\}\}", "\{\{B\}\}"/, "docx");
});

test("text in a field, or beside tracked changes, is not changed", () => {
  const parts = wordParts();
  refuses(parts, { replace: [{ find: "{{Field}}", text: "x" }] }, /only in a field/, "docx");
  refuses(parts, { replace: [{ find: "{{Later}}", text: "x" }] }, /A paragraph with "\{\{Later\}\}" has tracked changes/, "docx");
  assert.ok(word(parts, [{ find: "{{Amount}}", text: "5" }]), "tracked changes in another paragraph do not matter");
  const cases = ['<w:p><w:pPr><w:rPr><w:del w:id="1" w:author="A"/></w:rPr></w:pPr>', '<w:p><w:pPr><w:pPrChange w:id="1" w:author="A"><w:pPr/></w:pPrChange></w:pPr>',
    '<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>gone</w:delText></w:r></w:del>'];
  for (const start of cases) refuses(wordParts(`${start}${wordRun("{{X}}")}</w:p>`), { replace: [{ find: "{{X}}", text: "y" }] }, /has tracked changes/, "docx");
  const row = altered(parts, DOCUMENT, "<w:tr><w:tc><w:tcPr><w:tcW w:w=\"3000\" w:type=\"dxa\"/></w:tcPr><w:p><w:r><w:rPr><w:i/>", '<w:tr><w:trPr><w:ins w:id="3" w:author="A"/></w:trPr><w:tc><w:tcPr/><w:p><w:r><w:rPr><w:i/>');
  refuses(row, { replace: [{ table: 1, row: 2, cell: 1, text: "x" }] }, /Table 1, row 2, cell 1 has tracked changes/, "docx");
  // A web link is written as a field too, but its text is the author's.
  const link = wordParagraph('<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "https://example.test" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>', wordRun("{{X}}"), '<w:r><w:fldChar w:fldCharType="end"/></w:r>');
  assert.ok(word(wordParts(link), [{ find: "{{X}}", text: "y" }]).read(DOCUMENT).includes(t("y")));
});

test("content controls are filled by title or tag, and a prompt stops being one", () => {
  const parts = wordParts();
  const result = word(parts, [{ control: "Contact name", text: "Jo" }, { control: "terms", text: "New terms" }]);
  assert.deepEqual(result.changed, [DOCUMENT]);
  assert.equal(result.read(DOCUMENT), swapped(parts[DOCUMENT], ["<w:showingPlcHdr/>", ""], [`<w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr>${t("Click to enter a name")}`, `<w:rPr><w:b/></w:rPr>${t("Jo")}`],
    [t("Old terms, first"), t("New terms")], [`<w:p><w:r>${t("Old terms, second")}</w:r></w:p>`, ""]));
  assert.deepEqual(result.changes, [{ where: 'Control "Contact name"', old: '"Click to enter a name"', new: '"Jo"' },
    { where: 'Control "terms"', old: '"Old terms, first\\nOld terms, second"', new: '"New terms"' }]);
  // Finding the prompt's text counts as filling the control too.
  assert.doesNotMatch(word(parts, [{ find: "Click to enter a name", text: "Jo" }]).read(DOCUMENT), /showingPlcHdr|"PlaceholderText"/);
  refuses(parts, { replace: [{ control: "Phone", text: "1" }] }, /no content control with the title or tag "Phone". Its controls: "Contact name", "terms"/, "docx");
});

test("an empty control is filled in place, and every control of a name is filled", () => {
  const parts = wordParts(wordParagraph(wordRun("From "), control('<w:tag w:val="d"/><w:date w:fullDate="2025-01-01T00:00:00Z"><w:dateFormat w:val="d"/></w:date>', ""), wordRun(" on")) +
    wordParagraph(control('<w:rPr><w:b/></w:rPr><w:tag w:val="d"/>', "").replace("<w:sdtContent></w:sdtContent>", "<w:sdtContent/>")));
  const result = word(parts, [{ control: "d", text: "May" }]);
  assert.deepEqual(parseDocx(result.bytes, none).items.map((item) => item.text), ["From May on", "May"]);
  assert.match(result.read(DOCUMENT), /<w:date><w:dateFormat/);
  assert.ok(result.read(DOCUMENT).includes(`<w:sdtContent><w:r><w:rPr><w:b/></w:rPr>${t("May")}</w:r></w:sdtContent>`));
  assert.equal(result.changes[0].where, 'Control "d", 2 places');
});

test("controls that are locked, linked to data, choices or not text are refused", () => {
  const with_ = (properties, content = wordRun("old")) => wordParts(wordParagraph(control(`<w:tag w:val="c"/>${properties}`, content)));
  const fill = (text) => ({ replace: [{ control: "c", text }] });
  refuses(with_('<w:lock w:val="sdtContentLocked"/>'), fill("x"), /is locked/, "docx");
  refuses(with_('<w:lock w:val="contentLocked"/>'), { replace: [{ find: "old", text: "x" }] }, /is locked/, "docx");
  assert.ok(word(with_('<w:lock w:val="sdtLocked"/>'), [{ control: "c", text: "x" }]), "this lock only keeps the control from being deleted");
  refuses(with_('<w:dataBinding w:xpath="/a" w:storeItemID="{1}"/>'), fill("x"), /filled from data stored with the document/, "docx");
  refuses(with_('<w14:checkbox xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"/>'), fill("x"), /not a text control \(checkbox\)/, "docx");
  const list = with_('<w:dropDownList w:lastValue="1"><w:listItem w:displayText="Yes" w:value="1"/><w:listItem w:displayText="No" w:value="2"/></w:dropDownList>');
  refuses(list, fill("Maybe"), /list of choices: "Yes", "No"/, "docx");
  assert.ok(word(list, [{ control: "c", text: "No" }]).read(DOCUMENT).includes("<w:dropDownList><w:listItem"));
  refuses(with_("", '<w:r><w:drawing/></w:r>'), fill("x"), /holds more than text/, "docx");
  refuses(with_("", control('<w:tag w:val="inner"/>', wordRun("x"))), fill("x"), /holds other controls/, "docx");
  refuses(wordParts(control('<w:tag w:val="c"/>', wordParagraph(wordRun("a")) + `<w:tbl><w:tr><w:tc>${wordParagraph(wordRun("b"))}</w:tc></w:tr></w:tbl>`)), fill("x"), /holds a table/, "docx");
});

test("table cells are named by the numbers extract_document gives", () => {
  const parts = wordParts();
  const items = parseDocx(packed(parts), none).items;
  const { table, row, cell } = items.find((item) => item.text === "Consulting");
  const result = word(parts, [{ table, row, cell, text: "Support" }, { table: 1, row: 2, cell: 2, text: "100" }]);
  assert.equal(result.read(DOCUMENT), swapped(parts[DOCUMENT], [t("Con"), t("Support")], [t("sulting"), ""],
    ['<w:jc w:val="right"/><w:rPr><w:b/></w:rPr></w:pPr></w:p>', `<w:jc w:val="right"/><w:rPr><w:b/></w:rPr></w:pPr><w:r><w:rPr><w:b/></w:rPr>${t("100")}</w:r></w:p>`]));
  assert.deepEqual(result.changes[1], { where: "Table 1, row 2, cell 2", old: "(empty)", new: '"100"' });
  const at = (place) => ({ replace: [{ ...place, text: "x" }] });
  refuses(parts, at({ table: 2, row: 1, cell: 1 }), /has 1 table; there is no table 2/, "docx");
  refuses(parts, at({ table: 1, row: 3, cell: 1 }), /has 2 rows; there is no row 3/, "docx");
  refuses(parts, at({ table: 1, row: 1, cell: 3 }), /has 2 cells; there is no cell 3/, "docx");
  refuses(parts, at({ table: 1, row: 1 }), /needs table, row and cell/, "docx");
  refuses(parts, at({ table: 1, row: 1, cell: 1, find: "x" }), /needs one of/, "docx");
  const only = (properties, content) => wordParts(`<w:tbl><w:tr><w:tc>${properties}${content}</w:tc></w:tr></w:tbl>`);
  refuses(only("<w:tcPr><w:vMerge/></w:tcPr>", "<w:p/>"), at({ table: 1, row: 1, cell: 1 }), /covered by the merged cell above/, "docx");
  refuses(only("", `<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl><w:p/>`), at({ table: 1, row: 1, cell: 1 }), /holds another table/, "docx");
  refuses(only("", wordParagraph(control('<w:tag w:val="c"/>', wordRun("x")))), at({ table: 1, row: 1, cell: 1 }), /content control \("c"\)/, "docx");
  refuses(only("", `${wordParagraph(wordRun("a"))}<w:p><w:bookmarkStart w:id="1" w:name="b"/></w:p>`), at({ table: 1, row: 1, cell: 1 }), /bookmarks, comments/, "docx");
  assert.ok(word(only("", '<w:p w:rsidR="1"/>'), [{ table: 1, row: 1, cell: 1, text: "x" }]).read(DOCUMENT).includes(`<w:p w:rsidR="1"><w:r>${t("x")}</w:r></w:p>`));
});

test("text in a box is replaced in the copy for older programs as well, and counted once", () => {
  const box = `<w:txbxContent>${wordParagraph(wordRun("{{X}}"))}</w:txbxContent>`;
  const parts = wordParts(wordParagraph(`<w:r><mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><mc:Choice Requires="wps"><w:drawing><wps:txbx>${box}</wps:txbx></w:drawing></mc:Choice>` +
    `<mc:Fallback><w:pict>${box}</w:pict></mc:Fallback></mc:AlternateContent></w:r>`));
  const result = word(parts, [{ find: "{{X}}", text: "y" }]);
  assert.equal(result.read(DOCUMENT), parts[DOCUMENT].replaceAll("{{X}}", "y"));
  assert.equal(result.changes[0].where, "Text");
});

test("a protected document is refused, and one that tracks changes says the change is not tracked", () => {
  const change = { replace: [{ find: "{{Amount}}", text: "5" }] }, settings = (text) => wordParts(undefined, text);
  refuses(settings('<w:documentProtection w:edit="forms" w:enforcement="1"/>'), change, /protected against changes/, "docx");
  refuses(settings('<w:writeProtection w:hashValue="abc"/>'), change, /password to modify/, "docx");
  assert.ok(word(settings('<w:documentProtection w:edit="forms" w:enforcement="0"/>'), change.replace));
  assert.match(word(settings("<w:trackRevisions/>"), change.replace).notes.join("\n"), /not marked as one/);
  assert.equal(word(settings('<w:trackRevisions w:val="0"/>'), change.replace).notes.length, 0);
});

// --- The package ------------------------------------------------------------------------

test("an encrypted, signed or mislabelled file is refused with the reason", () => {
  const compound = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(600)]);
  refuses(Buffer.concat([compound, Buffer.from("EncryptedPackage", "utf16le")]), setCell("A1", 1), /is encrypted/);
  refuses(compound, setCell("A1", 1), /old \.doc or \.xls/);
  const parts = workbookParts();
  refuses({ ...parts, "_xmlsignatures/origin.sigs": "" }, setCell("A2", 1), /digitally signed/);
  const signed = { ...parts, "_rels/.rels": relationships([["rId1", "officeDocument", "xl/workbook.xml"],
    ["rId2", "http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin", "sig/origin.sigs"]]) };
  refuses(signed, setCell("A2", 1), /digitally signed/);
  refuses(altered(parts, "[Content_Types].xml", "sheet.main+xml", "template.main+xml"), setCell("A2", 1), /do not match its \.xlsx extension/);
  const strict = { ...parts, "_rels/.rels": parts["_rels/.rels"].replace("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "http://purl.oclc.org/ooxml/officeDocument/relationships") };
  refuses(strict, setCell("A2", 1), /Strict Open XML/);
  refuses(Buffer.from("not a file"), setCell("A2", 1), /Malformed or unsafe XLSX/);
});

test("macros are carried along unread, and refused where they do not belong", () => {
  const parts = workbookParts();
  parts["[Content_Types].xml"] = parts["[Content_Types].xml"].replace("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml", "application/vnd.ms-excel.sheet.macroEnabled.main+xml");
  parts["xl/vbaProject.bin"] = Buffer.from("d0cf11e0a1b11ae1 not a real macro");
  const result = edit(parts, setCell("A2", "x"), "xlsm");
  assert.deepEqual(result.changed, [BOOK, SHEET]);
  assert.deepEqual(open(result.bytes).bytes("xl/vbaProject.bin", 1000), parts["xl/vbaProject.bin"]);
  refuses(parts, setCell("A2", 1), /holds macros but is named \.xlsx/);
});

test("the limits on size, compression, entry count and names apply before anything is read", () => {
  const parts = workbookParts(), change = setCell("A2", 1);
  refuses({ ...parts, "xl/media/big.xml": Buffer.alloc(3_000_000) }, change, /compressed far more/);
  refuses({ ...parts, ...Object.fromEntries(Array.from({ length: 2050 }, (_, index) => [`xl/media/${index}.xml`, ""])) }, change, /files; the extraction limit is 2,048/);
  for (const name of ["../evil.xml", "xl\\evil.xml", "/etc/evil", "xl/run.exe"]) refuses({ ...parts, [name]: "x" }, change, /Malformed or unsafe/);
  // The declared size of a part that is never read counts as well.
  const bytes = packed({ ...parts, "xl/media/big.bin": Buffer.alloc(1000, 7) });
  const header = bytes.indexOf(Buffer.from("xl/media/big.bin"), bytes.readUInt32LE(bytes.length - 6)) - 46, local = bytes.readUInt32LE(header + 42);
  for (const at of [header + 24, local + 22]) bytes.writeUInt32LE(600_000_000, at);
  refuses(bytes, change, /holds more than 512,000,000 bytes unpacked/);
});

test("entries written with descriptors, stored, or for folders keep their bytes and stay readable", () => {
  for (const options of [{ descriptor: true }, { method: 0 }, { flags: 0x0006, localExtra: Buffer.from("5554050001000000 00".replace(" ", ""), "hex") }]) {
    const result = edit({ ...workbookParts(), "xl/empty/": "" }, setCell("A2", "x"), "xlsx", options);
    assert.deepEqual(result.changed, [BOOK, SHEET]);
    assert.ok(result.read(SHEET).includes(inline("A2", "", "x")));
    assert.equal(open(result.bytes).members.at(-1).name, "xl/empty/");
  }
});

test("a byte order mark in a changed part is kept", () => {
  const parts = workbookParts();
  parts[SHEET] = `\uFEFF${parts[SHEET]}`;
  const bytes = open(edit(parts, setCell("A2", 1)).bytes).bytes(SHEET, 1e6);
  assert.deepEqual([...bytes.subarray(0, 4)], [0xef, 0xbb, 0xbf, 0x3c]);
});

// --- The tool ---------------------------------------------------------------------------------

let serial = 0;
const target = (extension) => join(workspace, `file-${++serial}${extension}`);
const saved = (parts, extension) => { const path = target(extension); writeFileSync(path, packed(parts)); return path; };
const change = (args) => documents.handlers.edit_document(args, {});

test("the changed copy is a new file; the original changes only with overwrite", async () => {
  const path = saved(workbookParts(), ".xlsx"), destination = target(".xlsx"), original = readFileSync(path);
  const args = { path, destination, ...setCell("A2", "New") };
  const result = await change(args);
  assert.equal(result.action, "document_edited_copy", result.error);
  assert.deepEqual([result.path, result.source, result.format], [destination, path, "xlsx"]);
  assert.deepEqual(result.changes, [{ where: "Order!A2", old: '"Shared text"', new: '"New"' }]);
  assert.match(result.note, /out of date until Excel opens it/);
  assert.deepEqual(readFileSync(path), original);
  assert.deepEqual(changedParts(original, readFileSync(destination)), [BOOK, SHEET]);

  assert.match((await change(args)).error, /already exists/);
  assert.match((await change({ ...args, destination: path })).error, /destination is the original file.*overwrite: true only if the user asked/);
  assert.deepEqual(readFileSync(path), original);
  const replaced = await change({ ...args, destination: path, overwrite: true });
  assert.equal(replaced.action, "document_edited", replaced.error);
  assert.deepEqual(changedParts(original, readFileSync(path)), [BOOK, SHEET]);
});

test("the tool refuses wrong files, places and arguments without writing", async () => {
  const path = saved(wordParts(), ".docx"), replace = [{ find: "{{Amount}}", text: "5" }];
  const files = readdirSync(workspace).length;
  const refused = async (args, message) => {
    const result = await change({ path, destination: target(".docx"), replace, ...args });
    assert.equal(result.not_executed, true);
    assert.match(result.error, message);
  };
  await refused({ path: join(workspace, "gone.docx") }, /does not exist/);
  await refused({ path: join(workspace, "notes.txt") }, /must be an existing \.docx/);
  await refused({ destination: target(".docm") }, /must end in \.docx like the original/);
  await refused({ destination: undefined }, /needs destination/);
  await refused({ destination: join(workspace, "no-folder", "a.docx") }, /does not exist/);
  await refused({ destination: join(CONFIG_DIR, "a.docx") }, /private|user-managed/);
  await refused({ cells: [] }, /takes replace, not cells/);
  await refused({ overwrite: "yes" }, /must be true or false/);
  const book = saved(workbookParts(), ".xlsx");
  await refused({ path: book, destination: target(".xlsx") }, /takes cells and add_rows, not replace/);
  assert.equal(readdirSync(workspace).length, files + 1);
  const linked = target(".docx");
  linkSync(path, linked);
  await refused({ destination: linked, overwrite: true }, /hard links/);
});

function mockUi() {
  const ui = { viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "learned"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  return ui;
}
const toolResults = (messages) => messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));

async function changeInChat(args, answer) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n");
  await askBefore("edit_document");
  const ui = mockUi(), approvals = [];
  let result;
  ui.confirmTool = async (tool) => { approvals.push(formatToolApproval(tool)); return typeof answer === "function" ? answer() : answer; };
  const api = async (messages) => {
    const [found] = toolResults(messages);
    if (found) { result = found; return finishReply({ role: "assistant", content: "Done." }, "stop"); }
    return finishReply({ role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "edit_document", arguments: JSON.stringify(args) } }] }, "tool_calls");
  };
  const agent = quitAfter(createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] }));
  await agent.start();
  await agent.submit("Fill in the Word document.");
  const evidence = agent.sessionSnapshot().taskEvidence;
  await agent.quit();
  return { approvals, result, evidence };
}

test("the approval shows each old and new value, and a denial saves nothing", async () => {
  const path = saved(wordParts(), ".docx"), destination = target(".docx");
  const args = { path, destination, replace: [{ find: "{{Client}}", text: "Acme" }, { table: 1, row: 2, cell: 1, text: "Support" }] };
  const denied = await changeInChat(args, false);
  assert.equal(denied.approvals.length, 1);
  assert.match(denied.approvals[0], /Saves a changed copy of .*The original stays as it is/);
  assert.match(denied.approvals[0], /Text, 3 places\n- "\{\{Client\}\}"\n\+ "Acme"/);
  assert.match(denied.approvals[0], /Table 1, row 2, cell 1\n- "Consulting"\n\+ "Support"/);
  assert.equal(denied.result.denied, true);
  assert.equal(existsSync(destination), false);
  const approved = await changeInChat(args, true);
  assert.equal(approved.result.action, "document_edited_copy", approved.result.error);
  // A refused change is refused before anyone is asked.
  const refused = await changeInChat({ ...args, destination: target(".docx"), replace: [{ find: "{{Nobody}}", text: "x" }] }, true);
  assert.deepEqual([refused.approvals.length, refused.result.not_executed], [0, true]);
  const rows = await changeInChat({ path: saved(workbookParts(), ".xlsx"), destination: target(".xlsx"), ...addToTable(["Screw", 5, 2.5]) }, false);
  assert.match(rows.approvals[0], /Order!A9:D9 \(table Orders\): 1 new row, after row 8: .*\n\+ "Screw" \| 5 \| 2\.5 \| =Orders/);
});

test("nothing is saved when the original or the destination changed while the approval was open", async () => {
  const path = saved(wordParts(), ".docx"), destination = target(".docx");
  const args = { path, destination, replace: [{ find: "{{Amount}}", text: "5" }] };
  const taken = await changeInChat(args, () => { writeFileSync(destination, "someone else's"); return true; });
  assert.equal(taken.result.not_executed, true);
  assert.equal(readFileSync(destination, "utf8"), "someone else's");
  const moved = await changeInChat({ ...args, destination: target(".docx") }, () => { writeFileSync(path, packed(wordParts(wordParagraph(wordRun("{{Amount}} other"))))); return true; });
  assert.match(moved.result.error, /original changed/);
  const own = await changeInChat({ ...args, destination: path, overwrite: true }, () => { writeFileSync(path, "edited by hand"); return true; });
  assert.equal(own.result.not_executed, true);
  assert.equal(readFileSync(path, "utf8"), "edited by hand");
});

test("the task records the new file, in a form a release without the tool can read", async () => {
  const path = saved(wordParts(), ".docx"), destination = target(".docx");
  const { result, evidence } = await changeInChat({ path, destination, replace: [{ find: "{{Amount}}", text: "5" }] }, true);
  const [action] = evidence.actions;
  assert.deepEqual([action.name, action.target, action.state], ["edit_document", canonicalPath(destination), "submitted"]);
  assert.equal(action.requestHash, undefined);
  assert.deepEqual(createTaskEvidence(evidence.taskId, evidence).snapshot().actions[0].target, action.target);
  assert.deepEqual(filesFromResult(result, "edit_document"), [{ path: destination, kind: "created" }]);
  assert.deepEqual(filesFromResult(result, "custom_tool"), []);
});

test("text from a document stays out of the diagnostics", async () => {
  const parts = wordParts(wordParagraph(wordRun("Zebrafish [Confidential name] here")));
  const args = { path: saved(parts, ".docx"), destination: target(".docx") };
  assert.match((await changeInChat({ ...args, replace: [{ find: "{{Quokka}}", text: "x" }] }, true)).result.error, /Confidential name/);
  assert.equal((await changeInChat({ ...args, replace: [{ find: "Zebrafish", text: "Quokka" }] }, true)).result.action, "document_edited_copy");
  const text = JSON.stringify([diagnosticEvents(), buildDebugPack()]);
  assert.match(text, /edit_document_refused/);
  assert.doesNotMatch(text, /Zebrafish|Quokka|Confidential/);
});

test("extract_document reads what was saved", async () => {
  const path = saved(wordParts(), ".docx"), destination = target(".docx");
  await change({ path, destination, replace: [{ find: "{{Client}}", text: "Acme" }] });
  assert.equal(TOOL_REGISTRY.extract_document({ path: destination }).items[0].text, "Offer for Acme");
});
