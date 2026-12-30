// How extract_document pages a document: a reader that only follows what each
// page says comes next must end up with every item exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL_REGISTRY } from '../src/tools.js';
import { columnLetters } from '../src/cell-reference.js';
import { boundToolResult } from '../src/tool-results.js';
import { referenceLargeResult } from '../src/result-store.js';
import { MAX_TOOL_RESULT_CHARS, SENT_RESULT_CHARS } from '../src/constants.js';
import { activeWorkflows } from '../src/optional-skills/workflows.js';
import { basicDocx, paragraph } from './fixtures/docx-package.js';
import { xlsxZip } from './fixtures/xlsx-package.js';
import { pptxZip, slide, shape } from './fixtures/pptx-package.js';
import { pdfFixture } from './fixtures/pdf-package.js';
import { temporaryFolder, fileWriter, spyOnFs } from './helpers/fixture-home.js';

const root = temporaryFolder('orion-paging-');
// file() writes the documents of the tests that name their folder workspace.
const workspace = root;
function source(name, content) { const path = join(root, name); writeFileSync(path, content); return path; }

// Reads a document the way a model does: the first call, then whatever each
// page names as its continuation. `bound` stands in for the tool-result
// budget. Returns every item it was given, in the order it was given them.
async function readByFollowingPages(path, { firstArgs = {}, bound = boundToolResult } = {}) {
  const items = [], pages = [];
  let slices = '';
  let page = bound(await TOOL_REGISTRY.extract_document({ path, ...firstArgs }));
  const { handle, total_items: total } = page;
  for (let calls = 1; ; calls++) {
    assert.equal(page.error, undefined);
    assert.ok(calls <= 2_000, 'paging never ends');
    assert.ok(JSON.stringify(page).length <= MAX_TOOL_RESULT_CHARS, 'a page fits the tool-result budget');
    assert.equal(page.total_items, total);
    assert.equal(page.start, items.length + 1, 'a page starts at the first item not yet returned');
    pages.push(page);
    items.push(...page.items);
    if (page.item_json !== undefined) {
      assert.deepEqual(page.items, [], 'a slice of an item is the whole page');
      assert.equal(page.item_offset, slices.length, 'a slice starts where the previous one ended');
      assert.doesNotMatch(page.item_json, /[\uD800-\uDBFF]$/, 'a slice never ends inside a surrogate pair');
      slices += page.item_json;
      assert.ok(slices.length <= page.item_chars);
      if (page.next_offset === undefined) {
        assert.equal(slices.length, page.item_chars, 'the last slice ends the item');
        items.push(JSON.parse(slices));
        slices = '';
      }
    }
    assert.equal(page.next_start !== undefined, page.has_more, 'a page with more to come says where it continues');
    if (!page.has_more) break;
    assert.ok(page.items.length || page.item_json, 'a page with more to come is never empty');
    const next = { handle, start: page.next_start, ...(page.next_offset === undefined ? {} : { offset: page.next_offset }) };
    page = bound(await TOOL_REGISTRY.read_document_excerpt(next));
  }
  assert.equal(slices, '', 'no item is left unfinished');
  assert.equal(items.length, total);
  return { items, pages };
}

const CSV_HEADER = 'ID,Summary,Detail,Notes,History,Steps,Log,Reply';
const csvRow = (index, cells) => ({ row: index + 2, start_line: index + 2, end_line: index + 2, cells });
function csvDocument(rows) {
  const text = [CSV_HEADER, ...rows.map((cells) => cells.join(','))].join('\n');
  return { text, expected: rows.map((cells, index) => csvRow(index, cells)) };
}
const wideCells = (id, length) => [id, ...'abcdefg'.split('').map((letter) => letter.repeat(length))];
// A ticket export whose first row and a later row are larger than one page.
function ticketExport() {
  const rows = Array.from({ length: 60 }, (_, index) =>
    [`T-${index + 1}`, `Summary ${index + 1}`, `Detail ${index + 1} ${'d'.repeat(200)}`, '', 'opened', 'none', 'ok', 'sent']);
  rows[0] = wideCells('T-1', 6_700);
  rows[40] = wideCells('T-41', 7_900);
  return csvDocument(rows);
}

test('CSV: a row larger than one page, first or later, is returned in slices and nothing is skipped or repeated', async () => {
  const { text, expected } = ticketExport();
  const path = source('tickets.csv', text);
  const first = TOOL_REGISTRY.extract_document({ path });
  assert.equal(first.error, undefined);
  assert.ok(first.handle, 'an oversized first row still gives a handle');
  assert.deepEqual(first.items, []);
  assert.equal(first.item_offset, 0);
  assert.match(first.note, /Item 1 is larger than one page/);
  assert.match(first.note, new RegExp(`start 1 and offset ${first.next_offset}`));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, expected);
  assert.ok(pages.filter((page) => page.item_json !== undefined).length >= 4, 'both oversized rows took several slices');
  const later = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 41 });
  assert.equal(later.error, undefined);
  assert.equal(later.item_chars, JSON.stringify(expected[40]).length);
  assert.equal(later.next_start, 41);
});

test('CSV: the row that used to refuse the whole document (two 6,700-character cells first) is simply read', async () => {
  const rows = [['T-1', 'x'.repeat(6_700), 'y'.repeat(6_700), '', '', '', '', ''], ['T-2', 'short', 'row', '', '', '', '', '']];
  const { text, expected } = csvDocument(rows);
  const first = TOOL_REGISTRY.extract_document({ path: source('two-wide-cells.csv', text) });
  assert.ok(first.handle);
  assert.deepEqual(first.items, expected);
  assert.equal(first.has_more, false);
});

test('DOCX: 300 paragraphs, the first one quote-heavy, arrive once each in three calls or fewer', async () => {
  const texts = Array.from({ length: 300 }, (_, index) => `Paragraph ${index + 1} ${'lorem ipsum '.repeat(25)}`.trim());
  texts[0] = '"'.repeat(7_000);
  const path = source('report.docx', basicDocx(texts.map((text) => paragraph(text.replaceAll('"', '&quot;'))).join('')));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, texts.map((text, index) => ({ section: 1, paragraph: index + 1, text })));
  assert.ok(pages.length > 1 && pages.length <= 3, `${pages.length} calls`);
});

const textCell = (address, text) => `<c r="${address}" t="inlineStr"><is><t>${text}</t></is></c>`;

test('XLSX: a 1,000-cell sheet is read in three calls or fewer, every value with its sheet, row and column', async () => {
  const columns = 'ABCDEFGHIJ'.split('');
  const value = (column, row) => `${column}${row} value`;
  const body = Array.from({ length: 100 }, (_, index) =>
    `<row r="${index + 1}">${columns.map((column) => textCell(`${column}${index + 1}`, value(column, index + 1))).join('')}</row>`).join('');
  const { items, pages } = await readByFollowingPages(source('thousand.xlsx', xlsxZip([body])));
  assert.deepEqual(items, Array.from({ length: 100 }, (_, index) =>
    ({ sheet: 'First', row: index + 1, cells: Object.fromEntries(columns.map((column) => [column, value(column, index + 1)])) })));
  assert.ok(pages.length <= 3, `${pages.length} calls`);
});

test('XLSX: rows of every sheet arrive once and in order, with formulas, sparse cells and a row wider than a page', async () => {
  const note = 'note '.repeat(12).trim();
  const sheetBody = (label) => Array.from({ length: 400 }, (_, index) => {
    const row = index + 1;
    return `<row r="${row}">${textCell(`A${row}`, `${label} name ${row}`)}<c r="B${row}"><v>${index * 1.5}</v></c>` +
      `<c r="D${row}"><f>B${row}*2</f><v>${index * 3}</v></c><c r="E${row}" t="b"><v>${row % 2}</v></c>${textCell(`G${row}`, note)}</row>`;
  }).join('');
  const sheetRows = (sheet) => Array.from({ length: 400 }, (_, index) => ({ sheet, row: index + 1, cells: {
    A: `${sheet} name ${index + 1}`, B: String(index * 1.5), D: { formula: `B${index + 1}*2`, cached_value: String(index * 3) },
    E: (index + 1) % 2 === 1, G: note } }));
  const wide = 'ABCDEFGH'.split('');
  const wideRow = `<row r="900" hidden="1">${wide.map((column) => textCell(`${column}900`, column.toLowerCase().repeat(7_000))).join('')}</row>`;
  const path = source('rows.xlsx', xlsxZip([sheetBody('First') + wideRow, sheetBody('Second')]));
  const expected = [...sheetRows('First'),
    { sheet: 'First', row: 900, hidden: true, cells: Object.fromEntries(wide.map((column) => [column, column.toLowerCase().repeat(7_000)])) },
    ...sheetRows('Second')];
  const { items, pages } = await readByFollowingPages(path);
  assert.equal(items[399].hidden, undefined);
  assert.equal(items[400].hidden, true);
  assert.deepEqual(items, expected);
  const slices = pages.filter(page => page.start === 401 && page.item_json !== undefined);
  assert.ok(slices.length > 1, 'the hidden row came in slices');
  assert.equal(slices.map(page => page.item_json).join(''), JSON.stringify(expected[400]));
  assert.ok(pages[0].warnings.some((warning) => /cached/i.test(warning)));
  assert.ok(pages[0].warnings.some((warning) => /hidden rows/i.test(warning)));
});

test('XLSX: even a hidden column list wider than a page survives slicing and stays out of individual hits', async () => {
  const columns = Array.from({ length: 9_000 }, (_, i) => columnLetters(i + 1));
  const cells = columns.map(column => `<c r="${column}1"><v>12345</v></c>`).join('');
  const sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<cols><col min="2" max="4294967295" hidden="1"/></cols>' +
    `<sheetData><row r="1">${cells}</row></sheetData></worksheet>`;
  const path = source('hidden-columns.xlsx', xlsxZip([''], { 'xl/worksheets/sheet1.xml': sheet }));
  const { items, pages } = await readByFollowingPages(path, { bound: sentPage });
  const row = { sheet: 'First', row: 1, hidden_columns: columns.slice(1), cells: Object.fromEntries(columns.map(column => [column, '12345'])) };
  assert.deepEqual(items, [row]);
  assert.equal(pages.map(page => page.item_json).join(''), JSON.stringify(row));
  const found = TOOL_REGISTRY.extract_document({ path, query: '12345', max_items: 2 });
  assert.equal(found.total_matches, columns.length);
  assert.deepEqual(found.matches.map(hit => hit.location), [
    { sheet: 'First', row: 1, column: 'A' }, { sheet: 'First', row: 1, column: 'B', column_hidden: true },
  ]);
});

test('XLSX: slices of shared text, formulas and empty results match the exact JSON of a wide row', async () => {
  const value = '😀"\\'.repeat(1_900);
  const columns = 'ABCDEFGHIJKL'.split('');
  const shared = '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>' + value + '</t></si></sst>';
  const row = '<row r="1">' + columns.map(column => `<c r="${column}1" t="s"><v>0</v></c>`).join('') +
    '<c r="M1" t="s"><f>A1</f><v>0</v></c><c r="N1" t="b"><v>0</v></c><c r="O1"><f>B1</f></c></row>';
  const path = source('wide-shared.xlsx', xlsxZip([row], { 'xl/sharedStrings.xml': shared }));
  const { pages } = await readByFollowingPages(path);
  const json = JSON.stringify({ sheet: 'First', row: 1, cells: { ...Object.fromEntries(columns.map(column => [column, value])),
    M: { formula: 'A1', cached_value: value }, N: false, O: { formula: 'B1', cached_value: null } } });
  assert.equal(pages[0].item_chars, json.length);
  assert.equal(pages.map(page => page.item_json).join(''), json);
  for (const offset of [1, json.indexOf('"M":'), json.length - 1]) {
    const page = TOOL_REGISTRY.read_document_excerpt({ handle: pages[0].handle, start: 1, offset });
    assert.equal(page.item_json, json.slice(offset, page.next_offset));
  }
});

test('XLSX: indexing a wide row measures each shared string once and encodes only the requested cells', t => {
  const values = ['é"'.repeat(3_500), '🌳\\'.repeat(2_500)];
  const columns = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const shared = '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    values.map(text => `<si><t>${text}</t></si>`).join('') + '</sst>';
  const row = '<row r="1">' + columns.map((column, i) => `<c r="${column}1" t="s"><v>${i % 2}</v></c>`).join('') + '</row>';
  const path = source('repeated-row.xlsx', xlsxZip([row], { 'xl/sharedStrings.xml': shared }));
  const cells = Object.fromEntries(columns.map((column, i) => [column, values[i % 2]]));
  const json = JSON.stringify({ sheet: 'First', row: 1, cells });
  const stringify = t.mock.method(JSON, 'stringify');
  const page = TOOL_REGISTRY.extract_document({ path });
  assert.equal(page.item_chars, json.length);
  assert.equal(page.item_json, json.slice(0, page.next_offset));
  const calls = stringify.mock.calls.filter(call => values.includes(call.arguments[0]));
  stringify.mock.restore();
  assert.ok(calls.length < columns.length, 'opening one page should not serialize the shared text in every cell');
  const last = json.indexOf(',"Z":');
  for (const offset of [last - 1, last, last + 1, json.length - 2]) {
    const end = TOOL_REGISTRY.read_document_excerpt({ handle: page.handle, start: 1, offset });
    assert.equal(end.item_json, json.slice(offset));
    assert.equal(end.has_more, false);
  }
});

test('PPTX: every paragraph of every slide arrives once, in order', async () => {
  const text = (slideNumber, shapeNumber) => `Slide ${slideNumber} block ${shapeNumber} ${'point '.repeat(60)}`.trim();
  const slides = Array.from({ length: 60 }, (_, index) => slide([1, 2, 3].map((shapeNumber) => shape(text(index + 1, shapeNumber))).join('')));
  const path = source('deck.pptx', pptxZip(slides));
  const expected = slides.flatMap((_, index) => [1, 2, 3].map((shapeNumber) =>
    ({ slide: index + 1, slide_id: String(256 + index), kind: 'text', shape: shapeNumber, paragraph: 1, text: text(index + 1, shapeNumber) })));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, expected);
  assert.ok(pages.length > 1);
});

test('PDF: every page arrives once, in order', async () => {
  const texts = Array.from({ length: 30 }, (_, index) => `Page${index + 1}${'x'.repeat(4_000)}`);
  const path = source('pages.pdf', pdfFixture({ pages: texts, width: 100_000 }));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, texts.map((text, index) => ({ page: index + 1, text })));
  assert.ok(pages.length > 1);
});

// The agent has a smaller budget for sending a page than for extracting it.
function sentPage(page) {
  const sent = referenceLargeResult(page, { tool: page.method ? 'extract_document' : 'read_document_excerpt' });
  assert.ok(JSON.stringify(sent).length <= SENT_RESULT_CHARS);
  assert.equal(sent.source_sha256, page.source_sha256);
  assert.equal(sent.handle, page.handle);
  assert.equal(sent.complete, page.complete);
  assert.deepEqual(sent.warnings, page.warnings);
  return sent;
}

test('the model gets as many whole PDF pages as fit instead of repeatedly halving the count', async () => {
  const texts = Array.from({ length: 16 }, (_, index) => `Page ${index + 1} `.padEnd(5_000, 'x'));
  const path = source('model-pages.pdf', pdfFixture({ pages: texts, width: 100_000 }));
  const { items, pages } = await readByFollowingPages(path, { bound: sentPage });
  assert.deepEqual(items, texts.map((text, index) => ({ page: index + 1, text })));
  assert.deepEqual(pages.map(page => page.items.length), Array(8).fill(2));
});

test('a PDF page too large for the model stays readable with its handle, warnings and next offset', async () => {
  const texts = ['"'.repeat(7_500), 'The next page.'];
  const path = source('model-quoted.pdf', pdfFixture({ pages: texts, width: 100_000 }));
  const { items, pages } = await readByFollowingPages(path, { bound: sentPage });
  assert.deepEqual(items, texts.map((text, index) => ({ page: index + 1, text })));
  assert.equal(pages[0].item_offset, 0);
  assert.equal(pages[0].next_start, 1);
  assert.ok(pages[0].next_offset > 0);
  assert.match(pages[0].note, new RegExp(`start 1 and offset ${pages[0].next_offset}`));
  assert.equal(pages.at(-1).start, 2);
});

test('warnings from scanned pages cannot crowd the only text page out of a model request', async () => {
  const text = 'v'.repeat(8_000);
  const path = source('model-scans.pdf', pdfFixture({ pages: [text, ...Array(99).fill(null)], width: 100_000 }));
  const { items, pages } = await readByFollowingPages(path, { bound: sentPage });
  assert.deepEqual(items, [{ page: 1, text }]);
  assert.equal(pages.length, 1);
  assert.match(pages[0].warnings[0], /Pages 2-100 .*OCR unavailable/);
  assert.equal(pages[0].complete, false);
});

test('warnings for many long PDF pages leave room for the full first excerpt and identify the affected pages', async () => {
  const text = 'x'.repeat(8_100);
  for (const [name, pages] of [
    ['consecutive', Array(100).fill('X')],
    ['alternating', Array.from({ length: 100 }, (_, i) => i % 2 ? 'Short' : 'X')],
  ]) {
    const path = source(`${name}.pdf`, pdfFixture({ pages, unicode: { X: text } }));
    const first = sentPage(await TOOL_REGISTRY.extract_document({ path }));
    assert.equal(first.complete, false);
    assert.deepEqual(first.items[0], { page: 1, text: text.slice(0, 8_000) });
    assert.equal(first.next_start, first.items.length + 1);
    if (name === 'consecutive') {
      assert.equal(first.warnings.length, 1);
      assert.match(first.warnings[0], /Pages 1-100 .*truncated .*8000/);
    } else {
      assert.deepEqual(first.warnings.map(w => Number(w.match(/^Page (\d+) text truncated/)[1])),
        Array.from({ length: 50 }, (_, i) => i * 2 + 1));
    }
  }
});

test('a line whose JSON form is larger than any page is read in slices, between ordinary lines', async () => {
  // Control characters take six characters each in JSON.
  const lines = ['before', '\u0001'.repeat(8_000), 'after'];
  const { items, pages } = await readByFollowingPages(source('control.txt', lines.join('\n')));
  assert.deepEqual(items, lines.map((text, index) => ({ line: index + 1, text })));
  assert.deepEqual(pages.map((page) => page.items.length), [1, ...pages.slice(1, -1).map(() => 0), 1]);
  assert.equal(pages.at(-1).has_more, false);
});

test('slices keep surrogate pairs whole wherever the page boundary falls', async () => {
  // Quotes between the emoji make the boundary land on every position of a
  // pair across these paddings (without the guard, several split one).
  const emoji = '"😀'.repeat(2_600);
  const quoted = `"${emoji.replaceAll('"', '""')}"`;
  for (let padding = 1; padding <= 8; padding++) {
    const expected = [csvRow(0, ['a'.repeat(padding), emoji, emoji, emoji, emoji, emoji, emoji, 'end']), csvRow(1, ['2', '', '', '', '', '', '', 'end'])];
    const text = `${CSV_HEADER}\n${'a'.repeat(padding)},${Array(6).fill(quoted).join(',')},end\n2,,,,,,,end`;
    const path = source(`emoji-${padding}.csv`, text);
    assert.deepEqual((await readByFollowingPages(path)).items, expected);
    // The same holds when the result budget shortens a slice further.
    assert.deepEqual((await readByFollowingPages(path, { bound: (page) => boundToolResult(page, 2_500) })).items, expected);
  }
});

test('a page shortened to fit the tool-result budget still continues at the right place', async () => {
  const { text, expected } = ticketExport();
  const tight = (page) => boundToolResult(page, 2_500);
  const { items, pages } = await readByFollowingPages(source('tight.csv', text), { bound: tight });
  assert.deepEqual(items, expected);
  assert.ok(pages.some((page) => page.truncated && page.items.length), 'pages of whole rows were shortened');
  assert.ok(pages.some((page) => page.truncated && page.item_json), 'slices were shortened');
});

test('a page of one item that cannot fit the result budget is refused, not returned empty with the same start', () => {
  const page = { handle: 'h', items: [{ line: 4, text: 'x'.repeat(2_000) }], start: 4, total_items: 9, has_more: true, next_start: 5 };
  const bounded = boundToolResult(page, 500);
  assert.equal(bounded.result_omitted, true);
  assert.equal(bounded.next_start, undefined);
});

test('offset is checked: it must lie inside an existing item', () => {
  const { text, expected } = ticketExport();
  const first = TOOL_REGISTRY.extract_document({ path: source('offsets.csv', text) });
  const read = (args) => TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, ...args });
  assert.match(read({ start: 1, offset: -1 }).error, /offset must be 0 or more/);
  assert.match(read({ start: 1, offset: 1.5 }).error, /offset must be 0 or more/);
  assert.match(read({ start: 1, offset: JSON.stringify(expected[0]).length }).error, /past the end of the item/);
  assert.match(read({ start: expected.length + 1, offset: 5 }).error, /existing item/);
  const rest = read({ start: 2, offset: 10 });
  assert.equal(rest.item_json, JSON.stringify(expected[1]).slice(10));
  assert.equal(rest.next_start, 3);
  assert.equal(rest.next_offset, undefined);
});

test('a page fills its character budget by default, and max_items caps it', async () => {
  const lines = Array.from({ length: 900 }, (_, index) => `line ${index + 1}`);
  const path = source('lines.txt', lines.join('\n'));
  const whole = TOOL_REGISTRY.extract_document({ path });
  assert.equal(whole.items.length, 900);
  assert.equal(whole.has_more, false);
  assert.equal(whole.next_start, undefined);
  const capped = TOOL_REGISTRY.extract_document({ path, max_items: 25 });
  assert.equal(capped.items.length, 25);
  assert.equal(capped.next_start, 26);
  const next = TOOL_REGISTRY.read_document_excerpt({ handle: capped.handle, start: capped.next_start, max_items: 500 });
  assert.deepEqual(next.items.map((item) => item.line), Array.from({ length: 500 }, (_, index) => index + 26));
  assert.equal(next.next_start, 526);
  for (const invalid of [0, 10_001, 2.5]) assert.match(TOOL_REGISTRY.extract_document({ path, max_items: invalid }).error, /max_items must be 1 to 10000/);
});

test('the first page carries the method and warnings; later pages do not repeat them', () => {
  const body = Array.from({ length: 30 }, (_, index) => `<row r="${index + 1}"><c r="A${index + 1}"><f>1+${index}</f><v>${index + 1}</v></c></row>`).join('');
  const first = TOOL_REGISTRY.extract_document({ path: source('formulas.xlsx', xlsxZip([body])), max_items: 10 });
  assert.equal(first.method, 'bounded-ooxml');
  assert.ok(first.warnings.some((warning) => /not recalculated/.test(warning)));
  const later = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: first.next_start });
  assert.equal(later.items.length, 20);
  assert.equal(later.source_sha256, first.source_sha256);
  assert.equal(later.complete, first.complete);
  assert.equal('warnings' in later, false);
  assert.equal('method' in later, false);
  const csv = TOOL_REGISTRY.extract_document({ path: source('header.csv', 'ID,Name\n1,a\n2,b\n3,c'), max_items: 1 });
  assert.deepEqual(TOOL_REGISTRY.read_document_excerpt({ handle: csv.handle, start: 2 }).header, ['ID', 'Name'], 'CSV rows keep their header beside them');
});

test('read_file points a PDF or Office file to extract_document, and other binary files to run_shell', async () => {
  const binary = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0xff, 0xfe, 0, 1, 2, 3]);
  for (const name of ['report.pdf', 'letter.docx', 'Budget.XLSX', 'deck.pptx']) {
    const result = await TOOL_REGISTRY.read_file({ path: source(name, binary) });
    assert.match(result.error, /extract_document/, name);
    assert.doesNotMatch(result.error, /run_shell/, name);
  }
  const other = await TOOL_REGISTRY.read_file({ path: source('archive.bin', binary) });
  assert.match(other.error, /binary data/);
  assert.doesNotMatch(other.error, /extract_document/);
});

test('an unsupported format names every format that is supported, PDF included', () => {
  const result = TOOL_REGISTRY.extract_document({ path: source('old.xls', 'x') });
  assert.match(result.error, /text, CSV, TSV, PDF, DOCX, XLSX and PPTX/);
});

test('the optional web forms skill pages spreadsheets with the document tools', () => {
  const [skill] = activeWorkflows(['web-forms'], []);
  assert.match(skill.content, /For \.xlsx use extract_document and page with read_document_excerpt/);
  assert.doesNotMatch(skill.content, /available converter/);
});

const file = fileWriter(workspace);


// 15. Parsed documents are cached by content hash for excerpt paging.
test("read_document_excerpt reuses the parsed document for the same content", (t) => {
  const path = file("paged.docx", basicDocx(Array.from({ length: 30 }, (_, i) => paragraph(`P${i}`)).join("")));
  const first = TOOL_REGISTRY.extract_document({ path, max_items: 5 });
  const inflate = spyOnFs(t, "readFileSync");
  try {
    const next = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 6, max_items: 5 });
    assert.deepEqual(next.items.map((item) => item.text), ["P5", "P6", "P7", "P8", "P9"]);
    assert.equal(inflate.spy.mock.callCount(), 1, "only the hash check reads the file");
  } finally { inflate.restore(); }
});
