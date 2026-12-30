import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_REGISTRY } from '../src/tools.js';
import { TOOL_DEFINITIONS, getToolEffect } from '../src/tool-definitions.js';
import { temporaryFolder } from './helpers/fixture-home.js';

const root = temporaryFolder('orion-doc-');
function source(name, content) { const path = join(root, name); writeFileSync(path, content); return path; }
const hash = (value) => createHash('sha256').update(value).digest('hex');

test('text extraction has hashed line provenance and a bounded continuation handle', () => {
  const path = source('lines.txt', 'first\nsecond\nthird');
  const result = TOOL_REGISTRY.extract_document({ path, max_items: 1 });
  assert.equal(result.source_sha256, hash('first\nsecond\nthird'));
  assert.equal(result.format, 'text');
  assert.equal(result.method, 'utf8-lines');
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, [{ line: 1, text: 'first' }]);
  assert.equal(result.has_more, true);
  const next = TOOL_REGISTRY.read_document_excerpt({ handle: result.handle, start: 2, max_items: 2 });
  assert.deepEqual(next.items, [{ line: 2, text: 'second' }, { line: 3, text: 'third' }]);
  assert.equal(next.source_sha256, result.source_sha256);
  assert.equal(next.has_more, false);
  assert.equal(getToolEffect('extract_document'), 'read-only');
  assert.equal(getToolEffect('read_document_excerpt'), 'read-only');
  assert(TOOL_DEFINITIONS.some((item) => item.function.name === 'extract_document'));
});

test('CSV keeps quoted multiline cells, escaped quotes, empty cells and physical row lines', () => {
  const input = 'Name,Note,Amount\r\n"A,B","first\r\nsecond",12\r\n"Q""Z",,0\r\n';
  const result = TOOL_REGISTRY.extract_document({ path: source('table.csv', input), max_items: 1 });
  assert.equal(result.source_sha256, hash(input));
  assert.equal(result.format, 'csv');
  assert.deepEqual(result.header, ['Name', 'Note', 'Amount']);
  assert.deepEqual(result.items, [{ row: 2, start_line: 2, end_line: 3, cells: ['A,B', 'first\r\nsecond', '12'] }]);
  const next = TOOL_REGISTRY.read_document_excerpt({ handle: result.handle, start: 2 });
  assert.deepEqual(next.items, [{ row: 3, start_line: 4, end_line: 4, cells: ['Q"Z', '', '0'] }]);
  assert.equal(next.complete, true);
});

test('CSV counts decoded characters at the cell boundary, including escaped quotes and physical line breaks', () => {
  const repeated = '"'.repeat(7_998);
  const quoted = '"' + repeated.repeat(2) + '\r\n"';
  const result = TOOL_REGISTRY.extract_document({ path: source('long-cell.csv', 'id,note,last\r\n1,' + quoted + ',\r2,"",""\n3,"line\n2",') });
  assert.deepEqual(result.items, [
    { row: 2, start_line: 2, end_line: 3, cells: ['1', repeated + '\r\n', ''] },
    { row: 3, start_line: 4, end_line: 4, cells: ['2', '', ''] },
    { row: 4, start_line: 5, end_line: 6, cells: ['3', 'line\n2', ''] },
  ]);
  for (const cell of ['x'.repeat(8_001), quoted.slice(0, -1) + 'x"']) {
    const over = TOOL_REGISTRY.extract_document({ path: source('over-cell.csv', 'id,note\n1,' + cell) });
    assert.match(over.error, /CSV cell exceeds/);
  }
});

test('only a blank line is skipped at the end of a CSV, never a quoted empty field', () => {
  for (const end of ['""', '""\r\n', '""\n\n']) {
    const result = TOOL_REGISTRY.extract_document({ path: source('empty-field.csv', 'id,note\n1,ready\n' + end) });
    assert.match(result.error ?? '', /inconsistent column count at row 3/);
  }
});

test('line counting keeps mixed line endings and a final blank line, including beyond the item limit', () => {
  const ending = 'one\r\ntwo\rthree\n\r\n';
  const small = TOOL_REGISTRY.extract_document({ path: source('mixed.log', ending) });
  assert.deepEqual(small.items.map(item => item.text), ['one', 'two', 'three', '']);
  for (const tail of ['', 'last']) {
    const result = TOOL_REGISTRY.extract_document({ path: source('mixed-long.log', ending.repeat(25_000) + tail) });
    assert.equal(result.total_items, 10_000);
    assert.match(result.warnings[0], tail ? /90,001 more omitted/ : /90,000 more omitted/);
  }
});

test('malformed, unsupported, binary, oversized and empty input fail or disclose gaps', async () => {
  for (const input of ['a,b\n"unterminated,x', 'a,b\n1', 'a,b\n"x"junk,z']) {
    const result = TOOL_REGISTRY.extract_document({ path: source(`bad-${hash(input)}.csv`, input) });
    assert.equal(result.complete, false);
    assert.match(result.error, /Malformed CSV/);
    assert.equal(result.handle, undefined);
  }
  assert.match(TOOL_REGISTRY.extract_document({ path: source('binary.txt', Buffer.from([0, 1])) }).error, /Binary/);
  assert.match((await TOOL_REGISTRY.extract_document({ path: source('bad.pdf', 'fake') })).error, /Malformed PDF/);
  assert.match(TOOL_REGISTRY.extract_document({ path: source('big.txt', 'x'.repeat(1_000_001)) }).error, /limit/);
  const empty = TOOL_REGISTRY.extract_document({ path: source('empty.csv', '') });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.complete, true);
  assert.deepEqual(empty.warnings, ['No extractable content.']);
});

test('TSV keeps empty columns and text retains blank line locations', () => {
  const tsv = TOOL_REGISTRY.extract_document({ path: source('tab.tsv', 'ID\tValue\n1\t\n2\ttext') });
  assert.deepEqual(tsv.header, ['ID', 'Value']);
  assert.deepEqual(tsv.items.map(item => item.cells), [['1', ''], ['2', 'text']]);
  const text = TOOL_REGISTRY.extract_document({ path: source('blank.md', 'a\n\nb\n') });
  assert.deepEqual(text.items, [{ line: 1, text: 'a' }, { line: 2, text: '' }, { line: 3, text: 'b' }]);
});

// As a workbook is: a long file is read up to the record limit and the rest named as omitted.
test('a text file or CSV past the record limit is read up to it, with a warning', () => {
  const text = TOOL_REGISTRY.extract_document({ path: source('long.txt', Array.from({ length: 10_005 }, (_unused, at) => `line ${at + 1}`).join('\n')) });
  assert.equal(text.error, undefined);
  assert.equal(text.complete, false);
  assert.equal(text.total_items, 10_000);
  assert.deepEqual(text.items[0], { line: 1, text: 'line 1' });
  assert.ok(text.warnings.some(warning => /Line limit reached: the first 10,000 were read; 5 more omitted\./.test(warning)), JSON.stringify(text.warnings));
  const rows = ['id,name', ...Array.from({ length: 10_003 }, (_unused, at) => `${at + 1},n${at + 1}`)].join('\n');
  const csv = TOOL_REGISTRY.extract_document({ path: source('long.csv', rows) });
  assert.equal(csv.error, undefined);
  assert.equal(csv.complete, false);
  assert.deepEqual(csv.header, ['id', 'name']);
  assert.equal(csv.total_items, 10_000);
  assert.ok(csv.warnings.some(warning => /CSV row limit reached: the first 10,000 were read; the rest omitted\. Rows after line 10001 were not read\./.test(warning)), JSON.stringify(csv.warnings));
  const exact = TOOL_REGISTRY.extract_document({ path: source('exact.csv', ['id', ...Array.from({ length: 10_000 }, (_unused, at) => `${at}`)].join('\n')) });
  assert.deepEqual([exact.complete, exact.total_items], [true, 10_000]);
});

test('CSV and TSV exports keep descriptive column names through paging and search', () => {
  const header = Array.from({ length: 200 }, (_unused, index) => 'Service request status code ' + index);
  const cells = header.map((_name, index) => index === 199 ? 'Pending' : 'x'.repeat(160));
  for (const [extension, delimiter] of [['csv', ','], ['tsv', '\t']]) {
    const path = source('wide.' + extension, [header, cells, cells].map(row => row.join(delimiter)).join('\n'));
    const first = TOOL_REGISTRY.extract_document({ path });
    assert.equal(first.error, undefined);
    assert.equal(first.next_start, 2);
    const next = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: first.next_start });
    const found = TOOL_REGISTRY.extract_document({ path, query: 'pending' });
    for (const page of [first, next, found]) {
      assert.deepEqual(page.header, header);
      assert.ok(JSON.stringify(page).length < 60_000);
      assert.equal(page.complete, true);
    }
    assert.deepEqual(next.items[0].cells, cells);
    assert.equal(found.total_matches, 2);
    assert.equal(found.matches[0].location.column, header[199]);
  }
});

test('CSV and TSV searches include each multiline heading without moving the first data item', () => {
  for (const [extension, delimiter] of [['csv', ','], ['tsv', '\t']]) {
    const headings = ['ID', '"Invoice\nnumber"', '"Invoice\nnumber"'].join(delimiter);
    const path = source('headings.' + extension, headings + '\n' + ['1', 'paid', 'paid'].join(delimiter));
    const query = 'invoice number';
    const result = TOOL_REGISTRY.extract_document({ path, query });
    assert.equal(result.total_matches, 2);
    assert.equal(result.total_items, 1);
    assert.deepEqual(result.matches, [2, 3].map(column_index => ({
      start: 1, location: { row: 1, start_line: 1, end_line: 3, in: 'header', column_index },
      occurrences: 1, snippet: 'Invoice number',
    })));
    const capped = TOOL_REGISTRY.extract_document({ path, query, max_items: 1 });
    assert.deepEqual(capped.matches, result.matches.slice(0, 1));
    assert.equal(capped.total_matches, 2);
    assert.match(capped.note, /first 1 of 2/);
    const paid = TOOL_REGISTRY.extract_document({ path, query: 'paid' });
    assert.deepEqual(paid.matches.map(match => match.start), [1, 1]);
    const page = TOOL_REGISTRY.read_document_excerpt({ handle: paid.handle, start: paid.matches[0].start });
    assert.deepEqual(page.items, [{ row: 2, start_line: 4, end_line: 4, cells: ['1', 'paid', 'paid'] }]);
  }
});

test('a first record is searchable even without a separate header or any data rows', async () => {
  const path = source('first-record.csv', 'Alex,London\n');
  const context = { signal: new AbortController().signal };
  assert.deepEqual((await TOOL_REGISTRY.extract_document({ path }, context)).warnings, []);
  const only = await TOOL_REGISTRY.extract_document({ path, query: 'alex' }, context);
  assert.equal(only.total_matches, 1);
  assert.equal(only.total_items, 0);
  assert.equal(only.complete, true);
  assert.doesNotMatch(only.note, /No match/);
  const page = await TOOL_REGISTRY.read_document_excerpt({ handle: only.handle, start: only.matches[0].start }, context);
  assert.deepEqual(page.header, ['Alex', 'London']);
  assert.deepEqual(page.items, []);
  writeFileSync(path, 'Alex,London\nJordan,London\n');
  const both = await TOOL_REGISTRY.extract_document({ path, query: 'london' }, context);
  assert.deepEqual(both.matches.map(match => [match.location.row, match.start]), [[1, 1], [2, 1]]);
});

test('wide header cannot bypass bounded tool output', () => {
  const result = TOOL_REGISTRY.extract_document({ path: source('wide.csv', `${'h'.repeat(8_000)},${'z'.repeat(8_000)}\n1,2`) });
  assert(result.error || JSON.stringify(result).length <= 12_500);
  const tooWide = TOOL_REGISTRY.extract_document({ path: source('escaped.csv', '\\'.repeat(4_000) + '\n1') });
  assert.match(tooWide.error, /header.*limit/);
});

test('excerpt rejects changed sources, cancellation and invalid bounds without leaking content', () => {
  const path = source('private.txt', 'SENSITIVE CONTENT');
  const original = TOOL_REGISTRY.extract_document({ path });
  writeFileSync(path, 'ALTERED SENSITIVE CONTENT');
  assert.match(TOOL_REGISTRY.read_document_excerpt({ handle: original.handle }).error, /Source changed/);
  const cancelled = new AbortController(); cancelled.abort();
  for (const result of [TOOL_REGISTRY.extract_document({ path }, { signal: cancelled.signal }),
    TOOL_REGISTRY.read_document_excerpt({ handle: original.handle }, { signal: cancelled.signal }),
    TOOL_REGISTRY.extract_document({ path, max_items: 10_001 })]) {
    assert.equal(result.complete, false);
    assert.doesNotMatch(JSON.stringify(result), /SENSITIVE/);
  }
});

test('agent document calls page in a worker, verify equal-length rewrites and bind handles to the chat', async () => {
  const { runInWorkspace } = await import('../src/workspace.js');
  const path = source('worker.csv', 'one,two\na,b\nc,d\n');
  const context = { signal: new AbortController().signal };
  const run = (conversationId, work) => runInWorkspace({ directory: root, conversationId }, work);
  const first = run('first', () => TOOL_REGISTRY.extract_document({ path: 'worker.csv', max_items: 1 }, context));
  assert.equal(typeof first.then, 'function');
  const result = await first;
  assert.ok(result.handle, result.error);
  assert.deepEqual(result.items, [{ row: 2, start_line: 2, end_line: 2, cells: ['a', 'b'] }]);
  const next = id => run(id, () => TOOL_REGISTRY.read_document_excerpt({ handle: result.handle, start: 2 }, context));
  assert.match((await next('other')).error, /expired/);
  assert.deepEqual((await next('first')).items[0].cells, ['c', 'd']);
  writeFileSync(path, 'one,two\na,b\nc,e\n');
  assert.match((await next('first')).error, /Source changed/);
});

test('cancelling an active worker page allows a queued read to complete and keeps earlier handles usable', async () => {
  const path = source('cancel.txt', 'start\nsecond\nthird');
  const initial = TOOL_REGISTRY.extract_document({ path, max_items: 1 });
  const controller = new AbortController();
  const stopped = TOOL_REGISTRY.extract_document({ path }, { signal: controller.signal });
  const queued = TOOL_REGISTRY.read_document_excerpt({ handle: initial.handle, start: 2 }, { signal: new AbortController().signal });
  controller.abort();
  assert.match((await stopped).error, /cancelled/);
  const result = await queued;
  assert.equal(result.source_sha256, initial.source_sha256, result.error);
  assert.deepEqual(result.items.map(item => item.text), ['second', 'third']);
});
