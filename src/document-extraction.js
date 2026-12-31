// Bounded, read-only UTF-8 document views. Handles are ephemeral, not artifacts.
import { closeSync, constants, fstatSync, openSync, read, readFileSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { extname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { resolveAbsPath, isPrivateConfigFile } from './paths.js';
import { decodeText } from './binary.js';
import { lineContentEnd, nextLineBreak } from './core/text-lines.js';
import { itemSliceNote } from './tool-results.js';
import { parseDocx } from './docx-extraction.js';
import { parseXlsx } from './xlsx-extraction.js';
import { parsePptx } from './pptx-extraction.js';
import { parsePdf, withPdfSlot } from './pdf-extraction.js';
import { MAX_ITEMS, MAX_ITEM_CHARS } from './ooxml-package.js';
import { searchQuery, searchItems, searchNote } from './document-search.js';
import { MAX_DOCUMENT_BYTES as MAX_BYTES } from './constants.js';
import { createWorkerQueue } from './worker-queue.js';
import { failureField } from './run-causes.js';
import { workspaceConversation, workspaceDirectory } from './workspace.js';
import { botKnowledge } from './bot-knowledge.js';
import { isLabOn } from './labs/store.js';
import { pageRanges } from './core/page-ranges.js';

const MAX_RECORDS = MAX_ITEMS;
// A page of items is at most this much JSON, like read_file's and web_fetch's
// 40,000-character pages; the rest of the 60,000-character tool-result
// budget is for the handle, hash, header and warnings.
const MAX_PAGE_CHARS = 40_000;
// Leave 12,000 characters for the other fields even on a full page. A
// 200-column export can then use descriptive names on every page.
const MAX_HEADER_CHARS = 8_000;
const MAX_HANDLES = 32;
const TIME_MS = 5_000;
const workerPage = createWorkerQueue(new URL('./document-worker.js', import.meta.url),
  { label: 'Extraction', timeoutMs: TIME_MS, timeoutIncludesWait: false });
// Reading and parsing. Starting the worker has its own limit (pdf-extraction.js).
const PDF_TIME_MS = 15_000;
const MAX_PARSED_CACHE = 6;
const handles = new Map();
// Parsed documents by content hash, so paging with read_document_excerpt
// does not parse the whole file again for every page.
const parsedCache = new Map();
const pendingPdfs = new Map();
const cacheKey = (sha, format) => `${sha}:${format}`;
const formats = new Map([['.txt', 'text'], ['.md', 'text'], ['.log', 'text'], ['.csv', 'csv'], ['.tsv', 'tsv'], ['.docx', 'docx'], ['.xlsx', 'xlsx'], ['.pptx', 'pptx'], ['.pdf', 'pdf']]);
const methods = { text: 'utf8-lines', csv: 'utf8-rfc4180', tsv: 'utf8-rfc4180', docx: 'bounded-ooxml', xlsx: 'bounded-ooxml', pptx: 'bounded-ooxml', pdf: 'pdf-text-layer' };
// PDF and Office files: read_file cannot show them, extract_document can.
export function isBinaryDocument(path) {
  return ['pdf', 'docx', 'xlsx', 'pptx'].includes(formats.get(extname(path).toLowerCase()));
}
function cachedParse(sha, format, signal, parseNow, onStart) {
  const key = cacheKey(sha, format);
  const cached = parsedCache.get(key);
  if (cached) {
    parsedCache.delete(key);
    parsedCache.set(key, cached);
    return cached;
  }
  // Several queries in one tool batch can arrive before the first parse
  // finishes. Only share within the same cancellation scope. Every caller
  // still checks its own file, deadline and handle.
  const pending = pendingPdfs.get(key);
  if (pending && pending.signal === signal) {
    pending.starts.push(onStart);
    return pending.promise;
  }
  const starts = [onStart];
  const result = parseNow(() => { for (const started of starts) started(); });
  if (result && typeof result.then === 'function') {
    const promise = result.then(parsed => remember(key, parsed)).finally(() => {
      if (pendingPdfs.get(key)?.promise === promise) pendingPdfs.delete(key);
    });
    pendingPdfs.set(key, { signal, promise, starts });
    return promise;
  }
  return remember(key, result);
}
function remember(key, parsed) {
  parsedCache.set(key, parsed);
  while (parsedCache.size > MAX_PARSED_CACHE) parsedCache.delete(parsedCache.keys().next().value);
  return parsed;
}
function check(signal, deadline) {
  if (signal?.aborted) throw new Error('Extraction cancelled.');
  if (Date.now() > deadline) throw new Error('Extraction time limit exceeded.');
}
function bound(value, fallback, maximum, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`${label} must be 1 to ${maximum}.`);
  return value;
}
function checkSource(path, signal, deadline) {
  check(signal, deadline);
  if (isPrivateConfigFile(path)) throw new Error('Gizmo private configuration is not exposed to the model.');
}
function checkSize(stats) {
  if (!stats.isFile()) throw new Error('Path is not a regular file.');
  if (stats.size > MAX_BYTES) throw new Error(`Document exceeds the ${MAX_BYTES} byte extraction limit.`);
}
function load(path, signal, deadline) {
  checkSource(path, signal, deadline);
  checkSize(statSync(path));
  const bytes = readFileSync(path);
  check(signal, deadline);
  if (bytes.length > MAX_BYTES) throw new Error('Document changed or exceeds the extraction limit.');
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') };
}
// A large PDF is rehashed even on a cache hit. Read and hash in chunks so
// the desktop can handle input and cancellation between them. The dedicated
// array can be transferred to PDF.js without copying the file again.
const readChunk = promisify(read);
const PDF_CHUNK_BYTES = 1 << 20;
async function loadPdf({ path, sha }, signal, deadline) {
  checkSource(path, signal, deadline);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true });
    checkSize(before);
    const size = Number(before.size);
    // An excerpt already has a digest. Hold onto its cached parse while
    // rechecking the source, so this read needs only one chunk of storage.
    const cached = sha && parsedCache.get(cacheKey(sha, 'pdf'));
    const bytes = new Uint8Array(cached ? Math.min(size, PDF_CHUNK_BYTES) : size);
    const hash = createHash('sha256');
    let offset = 0;
    while (offset < size) {
      const start = cached ? 0 : offset;
      const { bytesRead } = await readChunk(fd, bytes, start, Math.min(size - offset, PDF_CHUNK_BYTES), null);
      check(signal, deadline);
      if (!bytesRead) break;
      hash.update(bytes.subarray(start, start + bytesRead));
      offset += bytesRead;
    }
    // An editor can replace the path while the open descriptor still reads
    // the previous file. File IDs on Windows need all 64 bits.
    const after = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (offset !== size || !after || after.dev !== before.dev || after.ino !== before.ino ||
        after.size !== before.size || after.mtimeNs !== before.mtimeNs) {
      throw new Error('Source changed while reading; extract again.');
    }
    return { bytes, sha: hash.digest('hex'), cached };
  } finally { closeSync(fd); }
}
// A file longer than the record limit is read up to it, as a workbook is;
// the warning names what was left out.
const recordsOmitted = (what, total, kept) => `${what} limit reached: the first ${kept.toLocaleString('en-US')} were read; ` +
  `${total === null ? 'the rest' : `${(total - kept).toLocaleString('en-US')} more`} omitted.`;
function lines(text, signal, deadline) {
  // Keep counting after the limit without allocating a string for each
  // omitted line. A file of short lines can contain millions of them.
  const items = [];
  let total = 0;
  for (let start = 0; start < text.length;) {
    if ((total & 1023) === 0) check(signal, deadline);
    const next = nextLineBreak(text, start);
    if (++total <= MAX_RECORDS) {
      const end = lineContentEnd(text, next);
      if (end - start > MAX_ITEM_CHARS) throw new Error('Document line exceeds the extraction item limit.');
      items.push({ line: total, text: text.slice(start, end) });
    }
    if (next === -1) break;
    start = next;
  }
  return { items, omitted: total > MAX_RECORDS ? recordsOmitted('Line', total, MAX_RECORDS) : null };
}
function csv(text, separator, signal, deadline) {
  if (!text) return { items: [], header: null };
  const rows = [];
  let cells = [], cellStart = 0, state = 'start', line = 1, rowStart = 1, trailingBlanks = 0;
  // Slice each field once. Appending a character at a time leaves a chain
  // of strings per cell in the parsed-document cache.
  const addCell = end => {
    if (cells.length >= 200) throw new Error('CSV column limit exceeded.');
    const quoted = state === 'closed';
    const cell = quoted ? text.slice(cellStart + 1, end - 1).replace(/""/g, '"') : text.slice(cellStart, end);
    if (cell.length > MAX_ITEM_CHARS) throw new Error('CSV cell exceeds the extraction item limit.');
    cells.push(cell);
    cellStart = end + 1;
    state = 'start';
  };
  const addRow = (end, endLine) => {
    trailingBlanks = !cells.length && end === cellStart ? trailingBlanks + 1 : 0;
    addCell(end);
    rows.push({ row: rows.length + 1, start_line: rowStart, end_line: endLine, cells });
    cells = []; rowStart = endLine + 1;
  };
  for (let i = 0; i < text.length; i++) {
    if ((i & 1023) === 0) check(signal, deadline);
    // The header and MAX_RECORDS records; a longer file is read up to there.
    if (rows.length > MAX_RECORDS) return csvResult(rows, true, trailingBlanks);
    // At most two quotes per decoded character, plus the outer quotes.
    if (i - cellStart > 2 * MAX_ITEM_CHARS + 2) throw new Error('CSV cell exceeds the extraction item limit.');
    const c = text[i];
    if (c === '\n' || c === '\r') {
      if (state !== 'quoted') addRow(i, line);
      line++;
      if (c === '\r' && text[i + 1] === '\n') { i++; if (state !== 'quoted') cellStart++; }
    } else if (state === 'quoted') {
      if (c === '"' && text[i + 1] === '"') i++;
      else if (c === '"') state = 'closed';
    } else if (c === separator) addCell(i);
    else if (c === '"' && state === 'start') state = 'quoted';
    else if (c === '"' || state === 'closed') throw new Error(`Malformed CSV near line ${line}.`);
    else state = 'plain';
  }
  check(signal, deadline);
  if (state === 'quoted') throw new Error(`Malformed CSV: unclosed quote near line ${rowStart}.`);
  if (cells.length || cellStart < text.length) addRow(text.length, line);
  return csvResult(rows, false, trailingBlanks);
}
function csvResult(rows, truncated, trailingBlanks) {
  const { cells: header = null, ...headerLocation } = rows.shift() ?? {};
  if (header && JSON.stringify(header).length > MAX_HEADER_CHARS) throw new Error('CSV header exceeds the extraction output limit.');
  // A blank line at the end of the file is not a record with one empty cell.
  if (header?.length > 1) rows.length -= trailingBlanks;
  for (const row of rows) if (row.cells.length !== header.length) throw new Error(`Malformed CSV: inconsistent column count at row ${row.row}.`);
  return { header, headerLocation, items: rows, omitted: truncated ? recordsOmitted('CSV row', null, rows.length) + ` Rows after line ${rows.at(-1)?.end_line ?? 1} were not read.` : null };
}
// Adds what a text or CSV read left out to its result's warnings.
function withOmitted({ omitted, ...result }, warnings = []) {
  return omitted ? { ...result, complete: false, warnings: [...warnings, omitted] } : (warnings.length ? { ...result, warnings } : result);
}
// One item per sheet row with its cells keyed by column letter, so a page
// reads like the sheet and every value keeps its sheet, row and column.
function sheetRows(parsed) {
  const rows = [];
  for (let at = 0; at < parsed.items.length;) {
    const first = parsed.items[at];
    const row = { sheet: first.sheet, row: first.row }, cells = {};
    if (first.hidden) row.hidden = true;
    if (first.sheet_hidden) row.sheet_hidden = true;
    while (at < parsed.items.length) {
      const cell = parsed.items[at];
      if (cell.sheet !== row.sheet || cell.row !== row.row) break;
      if (cell.column_hidden) (row.hidden_columns ??= []).push(cell.column);
      cells[cell.column] = cell.kind === 'formula' ? { formula: cell.formula, cached_value: cell.cached_value } : cell.value;
      at++;
    }
    rows.push({ ...row, cells });
  }
  return { ...parsed, items: rows };
}
// A PDF is parsed in a worker: its result is a promise.
function parse(bytes, format, signal, deadline, onStart) {
  if (format === 'pdf') return parsePdf(bytes, () => check(signal, deadline), signal, deadline, onStart);
  if (format === 'docx') return parseDocx(bytes, () => check(signal, deadline));
  if (format === 'xlsx') return sheetRows(parseXlsx(bytes, () => check(signal, deadline)));
  if (format === 'pptx') return parsePptx(bytes, () => check(signal, deadline));
  // UTF-8 (with or without BOM), UTF-16 with BOM, or the ANSI code page that
  // Excel uses for "CSV" exports on Windows.
  const { text, encoding } = decodeText(bytes);
  if (text.includes('\0')) throw new Error('Binary data is not supported as text.');
  const encodingWarnings = encoding === 'utf-8' || encoding.startsWith('utf-16') ? [] :
    [`Decoded as ${encoding} because the file is not valid UTF-8; check special characters.`];
  if (format === 'text') return { ...withOmitted(lines(text, signal, deadline), encodingWarnings), header: null, encoding };
  return { ...withOmitted(csv(text, format === 'tsv' ? '\t' : ',', signal, deadline), encodingWarnings), encoding };
}
// Whole CSV records before a model-facing page can split a wide row.
// Consumers that need every record must refuse complete === false.
export function readCsvSource(path, signal, deadline = Date.now() + TIME_MS) {
  const { bytes, sha } = load(resolveAbsPath(path), signal, deadline);
  return { ...parse(bytes, 'csv', signal, deadline), sha };
}

// Reuse the protected path and strict CSV parser; resume re-reads the exact file.
export function collectCsvBatch(args = {}, context = {}) {
  if (typeof args.path !== 'string' || !args.path.trim() || extname(args.path).toLowerCase() !== '.csv' ||
      typeof args.id_column !== 'string' || !args.id_column || args.id_column.length > 100) throw new Error('Batch needs a CSV path and ID column.');
  const deadline = Date.now() + TIME_MS;
  const { header, items, complete, sha } = readCsvSource(args.path, context.signal, deadline);
  if (complete === false) throw new Error('The CSV was only partially read. Remove extra blank lines or split it into batches of at most 100 data rows.');
  if (!header || items.length > 100 || new Set(header).size !== header.length) throw new Error('Batch requires a unique CSV header and at most 100 data rows.');
  const column = header.indexOf(args.id_column);
  if (column < 0) throw new Error('Batch ID column is missing.');
  const source = items.map(item => ({ id: item.cells[column], content: JSON.stringify(item.cells) }));
  if (source.some(row => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(row.id) || row.content.length > 8000) ||
      new Set(source.map(row => row.id)).size !== source.length) throw new Error('Batch has invalid or duplicate source IDs or oversized rows.');
  check(context.signal, deadline);
  return { source, sha, header };
}
function itemOffset(value) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) throw new Error('offset must be 0 or more.');
  return value;
}
// Where the next page begins; absent on the last page.
function continuation(more, nextStart, nextOffset) {
  return { has_more: more, ...(more ? { next_start: nextStart } : {}), ...(nextOffset ? { next_offset: nextOffset } : {}) };
}
// A single Excel row can refer to the same 8,000-character shared string
// 10,000 times. Keep only cell boundaries for a row that large. Its JSON
// must match JSON.stringify(item) at every page boundary.
const wideRows = new WeakMap();
function itemJson(item) {
  if (item.sheet === undefined) return JSON.stringify(item);
  if (wideRows.has(item)) return wideRows.get(item);
  const cells = Object.entries(item.cells);
  let chars = 0;
  for (const [, value] of cells) {
    if (typeof value === 'string') chars += value.length;
    else if (value?.formula) chars += value.formula.length + (value.cached_value?.length ?? 0);
  }
  if (chars <= MAX_PAGE_CHARS) return JSON.stringify(item);

  const parts = indexRow(item, cells);
  const json = { length: parts.at(-1).end, slice: (from, to) => rowSlice(parts, from, to) };
  wideRows.set(item, json);
  return json;
}

// Measure escaped text once per distinct string. Keep each cell's position
// and its original value without retaining a second, escaped copy.
function indexRow(item, cells) {
  // sheetRows puts cells last. Keep all the metadata before them, including
  // visibility, and leave the two closing braces for the final cell.
  const prefix = JSON.stringify({ ...item, cells: {} }).slice(0, -2);
  const lengths = new Map();
  let end = 0;
  return cells.map(([column, value], index) => {
    const label = (index ? ',' : prefix) + JSON.stringify(column) + ':';
    const suffix = index === cells.length - 1 ? '}}' : '';
    let size = lengths.get(value);
    if (size === undefined) {
      size = JSON.stringify(value).length;
      if (typeof value === 'string') lengths.set(value, size);
    }
    end += label.length + size + suffix.length;
    return { label, value, suffix, end };
  });
}

function rowSlice(parts, from, to) {
  // Find the first overlapping cell without rescanning every earlier page.
  let low = 0, high = parts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (parts[middle].end <= from) low = middle + 1;
    else high = middle;
  }
  let text = '';
  let start = parts[low - 1]?.end ?? 0;
  for (let index = low; index < parts.length && start < to; index++) {
    const { label, value, suffix, end } = parts[index];
    const part = label + JSON.stringify(value) + suffix;
    text += part.slice(Math.max(0, from - start), to - start);
    start = end;
  }
  return text;
}
// Whole items from `start` while they fit one page, at most `count` of them.
function wholeItems(data, start, count, budget) {
  const items = [];
  let used = 1;
  for (const item of data.items.slice(start - 1, start - 1 + count)) {
    used += itemJson(item).length + 1;
    if (used > budget) break;
    items.push(item);
  }
  return items;
}
// An item too large for a page is returned as consecutive slices of its JSON
// text. Joined in order they are the item, so nothing is cut off or skipped.
function itemSlice(data, start, offset, budget) {
  const json = itemJson(data.items[start - 1]);
  if (offset >= json.length) throw new Error('offset is past the end of the item.');
  let piece = json.slice(offset, offset + budget);
  // The slice is quoted again inside the result; shrink until that fits too.
  for (let size; (size = JSON.stringify(piece).length) > budget;) {
    piece = piece.slice(0, Math.max(1, Math.floor(piece.length * budget / size) - 1));
  }
  // Keep a surrogate pair (an emoji, for one) in one slice.
  if (piece.length > 1 && (piece.charCodeAt(piece.length - 1) & 0xfc00) === 0xd800) piece = piece.slice(0, -1);
  const end = offset + piece.length;
  const last = end === json.length;
  return { items: [], start, total_items: data.items.length,
    item_json: piece, item_offset: offset, item_chars: json.length,
    ...continuation(!last || start < data.items.length, last ? start + 1 : start, last ? 0 : end),
    note: itemSliceNote(start, offset, end, json.length, last) };
}
export function itemPage(data, start, count, offset = 0, budget = MAX_PAGE_CHARS) {
  if (!Number.isInteger(budget) || budget < 16) throw new Error('No room for an item on this page.');
  const total = data.items.length;
  if (offset && start > total) throw new Error('offset needs the start of an existing item.');
  const items = offset ? [] : wholeItems(data, start, count, budget);
  if (!items.length && start <= total) return itemSlice(data, start, offset, budget);
  const end = start - 1 + items.length;
  return { items, start, total_items: total, ...continuation(end < total, end + 1) };
}
// max_items is an optional cap; without it a page holds whatever fits.
function itemCap(value) { return bound(value, MAX_RECORDS, MAX_RECORDS, 'max_items'); }
// A PDF's pages without a text layer can be read by OCR while the Lab "Read
// scanned pages" is on (src/features/scans.js). The parsed document is kept,
// so this is decided for each result.
// A page with hardly any text can be a scan with a stamp or a page number on
// it. Only read_scanned_pages looks for the picture.
const FEW_CHARS = 200;
function documentWarnings(format, { items, warnings }) {
  if (format !== 'pdf' || !isLabOn('read-scans')) return warnings;
  const few = items.filter(({ text }) => text.length < FEW_CHARS).map(({ page }) => page);
  return [...(warnings ?? []).map(warning => warning.replace('OCR unavailable.', 'read_scanned_pages can read scanned pages.')),
    ...(few.length ? [`Little text on page ${pageRanges(few)}. If more is expected there, it may be a scan with a stamp or page number: read_scanned_pages says whether it has a large picture.`] : [])];
}
// The first page describes the extraction: its method and its warnings.
function firstPage(handle, path, sha, format, parsed, count) {
  return { handle, path, source_sha256: sha, format, method: methods[format], header: parsed.header ?? null,
    complete: parsed.complete ?? true, warnings: documentWarnings(format, parsed) ?? (parsed.items.length || parsed.header?.some(Boolean) ? [] : ['No extractable content.']),
    ...itemPage(parsed, 1, count) };
}
// Later pages do not repeat the method and warnings: the source hash is
// rechecked for every page, so they cannot have changed since the first.
function laterPage(handle, path, sha, format, parsed, start, count, offset) {
  return { handle, path, source_sha256: sha, format, ...(parsed.header ? { header: parsed.header } : {}),
    complete: parsed.complete ?? true, ...itemPage(parsed, start, count, offset) };
}
const handleScope = () => JSON.stringify([workspaceConversation(), workspaceDirectory(), botKnowledge().id]);

function rememberHandle(result, scope) {
  if (handles.size >= MAX_HANDLES) handles.delete(handles.keys().next().value);
  handles.set(result.handle, { path: result.path, sha: result.source_sha256, format: result.format, scope });
  return result;
}
// With a query, max_items caps the matches instead.
const DEFAULT_MATCHES = 20;
const matchCap = (value) => bound(value, DEFAULT_MATCHES, MAX_RECORDS, 'max_items');
// A query's result: where the text occurs, instead of the first page. A
// match's start is an item index the handle reads around with
// read_document_excerpt.
function searchPage(handle, path, sha, format, parsed, query, limit, checkTime) {
  const { matches, total } = searchItems(parsed, query, { limit, pageChars: MAX_PAGE_CHARS, check: checkTime });
  const complete = parsed.complete ?? true;
  return { handle, path, source_sha256: sha, format, method: methods[format], ...(parsed.header ? { header: parsed.header } : {}),
    query: query.text, complete, warnings: documentWarnings(format, parsed) ?? [], total_items: parsed.items.length,
    matches, total_matches: total, note: searchNote(query.text, { shown: matches.length, total, complete }) };
}
// Checks a call's arguments before the file is read.
function checkArguments(args) {
  if (args.query === undefined) itemCap(args.max_items);
  else { matchCap(args.max_items); searchQuery(args.query); }
}
// The first page or, with a query, the matches.
function openedResult(args, path, sha, format, parsed, signal, deadline) {
  const handle = randomUUID();
  if (args.query === undefined) return firstPage(handle, path, sha, format, parsed, itemCap(args.max_items));
  return searchPage(handle, path, sha, format, parsed, searchQuery(args.query), matchCap(args.max_items), () => check(signal, deadline));
}
// The document a call reads: a path to extract, or the handle of an earlier extraction.
function documentOf(args, excerpt) {
  if (excerpt) {
    const entry = handles.get(args.handle);
    if (!entry || entry.scope !== handleScope()) throw new Error('Unknown or expired document handle; extract again.');
    return { path: entry.path, format: entry.format, sha: entry.sha };
  }
  if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('extract_document needs a path.');
  const path = resolveAbsPath(args.path);
  const format = formats.get(extname(path).toLowerCase());
  if (!format) throw new Error('Unsupported document format; text, CSV, TSV, PDF, DOCX, XLSX and PPTX only.');
  return { path, format, sha: null };
}
const unavailable = (error, excerpt) => ({ error: error.message, ...failureField(error), complete: false, warnings: [excerpt ? 'Excerpt unavailable.' : 'Extraction unavailable.'] });
// extract_document (excerpt false) or read_document_excerpt (true), for every
// format. Handles stay with the host across worker retirement. Agent calls
// have a signal and use the worker. Direct library calls can still run inline.
function readDocument(args, context, excerpt) {
  try {
    if (context.signal?.aborted) throw new Error('Extraction cancelled.');
    const document = documentOf(args, excerpt);
    const start = excerpt ? bound(args.start, 1, MAX_RECORDS, 'start') : 1;
    const count = itemCap(args.max_items);
    if (!excerpt) checkArguments(args);
    const scope = handleScope();
    const finish = result => excerpt ? result : rememberHandle(result, scope);
    const read = () => readSource(document, args, context.signal, excerpt, start, count);
    const failed = error => unavailable(error, excerpt);
    if (document.format === 'pdf') return withPdfSlot(context.signal, read).then(finish, failed);
    if (context.signal) {
      const { handle, max_items, query, offset } = args;
      return workerPage({ document, args: { handle, max_items, query, offset }, excerpt, start, count }, context.signal).then(finish, failed);
    }
    return finish(read());
  } catch (error) { return unavailable(error, excerpt); }
}

// Worker entry. Always reload and hash the source before using a parsed
// cache entry. Only the bounded result crosses the thread boundary.
export function readDocumentPage({ document, args, excerpt, start, count }) {
  return readSource(document, args, null, excerpt, start, count);
}
function readSource(document, args, signal, excerpt, start, count) {
  const { path, format } = document;
  let deadline = Date.now() + (format === 'pdf' ? PDF_TIME_MS : TIME_MS);
  const extract = ({ bytes, sha, cached }) => {
    if (excerpt && sha !== document.sha) throw new Error('Source changed since extraction; extract again.');
    const finish = parsed => {
      if (excerpt && start > parsed.items.length + 1) throw new Error('Excerpt start is past the end.');
      check(signal, deadline);
      return excerpt ? laterPage(args.handle, path, sha, format, parsed, start, count, itemOffset(args.offset))
        : openedResult(args, path, sha, format, parsed, signal, deadline);
    };
    // Waiting for the PDF reader to start does not count as reading, also
    // for a query that shares another's parse.
    const asked = Date.now();
    const onStart = () => { deadline += Date.now() - asked; };
    const parsed = cachedParse(sha, format, signal, started => cached ?? parse(bytes, format, signal, deadline, started), onStart);
    return typeof parsed?.then === 'function' ? parsed.then(finish) : finish(parsed);
  };
  return format === 'pdf' ? loadPdf(document, signal, deadline).then(extract) : extract(load(path, signal, deadline));
}
// A PDF's result is always a promise, its refusals too.
const settled = (result, pdf) => (pdf ? Promise.resolve(result) : result);
export function extractDocument(args = {}, context = {}) {
  const pdf = typeof args.path === 'string' && extname(args.path).toLowerCase() === '.pdf';
  return settled(readDocument(args, context, false), pdf);
}
export function readDocumentExcerpt(args = {}, context = {}) {
  return settled(readDocument(args, context, true), handles.get(args.handle)?.format === 'pdf');
}
