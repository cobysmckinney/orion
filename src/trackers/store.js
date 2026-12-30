// One private store per bot, shared across chats, tasks and restarts.
// libraryStore uses defineStore and also serializes specialist saves with
// deletion of their owner. No session owns the table or its undo history.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { botCache, botKnowledge } from "../bot-knowledge.js";
import { findBot } from "../bots.js";
import { CONFIG_DIR, SENT_RESULT_CHARS } from "../constants.js";
import { itemPage } from "../document-extraction.js";
import { fileRevision } from "../file-writes.js";
import { libraryStore } from "../learning/library-store.js";
import { canonicalPath } from "../paths.js";
import { canonicalJson } from "../tool-results.js";
import { importRows } from "./csv.js";
import { changedCells, checkCells, checkColumns, checkLabel, fields, integer, MAX_ROWS, PAGE_SIZE, selection } from "./table.js";

const MAX_TABLES = 32;
const MAX_BYTES = 8 * 1024 * 1024;
const KEEP_UNDO = 20;
// A repeated request comes soon after the original: a retry, or a resumed
// task. The receipts of a tracker in daily use must not fill the store.
const KEEP_RECEIPTS = 200;
const digest = value => fileRevision(canonicalJson(value));
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const idOf = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const corrupt = () => { throw new Error("Unreadable tracker data."); };

function checkTable(table) {
  checkLabel(table.name);
  checkColumns(table.columns);
  if (!idOf(table.id) || !integer(table.nextId) || !integer(table.revision) ||
      !Array.isArray(table.rows) || table.rows.length > MAX_ROWS ||
      !Array.isArray(table.undo) || !Array.isArray(table.receipts) || !table.receipts.length ||
      (table.sourcePathHash !== undefined && !hash(table.sourcePathHash))) corrupt();
  const ids = new Set();
  for (const row of table.rows) {
    if (!integer(row.row_id) || ids.has(row.row_id) || row.row_id >= table.nextId || !integer(row.version)) corrupt();
    ids.add(row.row_id);
    checkCells(row.cells, table.columns, row.row_id);
  }
  for (const entry of table.undo) {
    if (!ids.has(entry.row_id)) corrupt();
    if (entry.cells !== null) checkCells(entry.cells, table.columns, entry.row_id);
  }
  const keys = new Set();
  for (const receipt of table.receipts) {
    if (!hash(receipt.key) || keys.has(receipt.key) || !hash(receipt.request) || !integer(receipt.revision) ||
        !["create", "add", "edit", "undo"].includes(receipt.action) ||
        !Number.isSafeInteger(receipt.count) || receipt.count < 0 ||
        (receipt.action !== "create" && !integer(receipt.row_id)) ||
        (receipt.version !== undefined && !integer(receipt.version))) corrupt();
    keys.add(receipt.key);
  }
}

// A large table can have hundreds of thousands of cells. Validate all
// unknown bytes before exposing them, but do not rescan every cell for
// secrets on every page. Cache only a digest, never a user's records.
const checked = botCache(() => ({ digest: null }));

function parse(text) {
  const book = JSON.parse(text);
  const revision = fileRevision(text);
  if (checked().digest === revision) return book;
  if (!Array.isArray(book.tables)) corrupt();
  const names = new Set(), ids = new Set();
  for (const table of book.tables) {
    checkTable(table);
    if (names.has(table.name.toLowerCase()) || ids.has(table.id)) corrupt();
    names.add(table.name.toLowerCase());
    ids.add(table.id);
  }
  checked().digest = revision;
  return book;
}

function format(book) {
  const text = JSON.stringify(book) + "\n";
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("This bot’s trackers would exceed 8 MiB. Use a smaller table.");
  return text;
}

// A native file picker or approval can outlive the bot. Deletion can
// already have removed the profile while its files are still present.
export function trackerBot() {
  const { id } = botKnowledge();
  if (!id) return null;
  const bot = findBot(id);
  if (!bot) throw new Error("That bot is unavailable.");
  return bot;
}

function store() {
  trackerBot();
  const { id, root = CONFIG_DIR } = botKnowledge();
  return libraryStore({ name: "trackers", path: join(root, "trackers", "tables.json"),
    empty: () => ({ owner: id, tables: [] }), parse, format });
}

function tablesOf(book) {
  if (book.owner !== botKnowledge().id) throw new Error("These trackers belong to another bot.");
  return book.tables;
}

function findTable(tables, id) {
  if (!idOf(id)) throw new Error("Supply a tracker_id from this bot’s tracker list.");
  const table = tables.find(item => item.id === id);
  if (!table) throw new Error("Tracker unavailable for this bot. List this bot’s trackers again.");
  return table;
}

const describe = table => ({ tracker_id: table.id, name: table.name, revision: table.revision, total_rows: table.rows.length });
export function listTrackers() {
  return tablesOf(store().read()).map(describe);
}

function conflict(message) {
  throw Object.assign(new Error(`Conflict. ${message} Refresh the tracker and review the latest data.`), { conflict: true });
}

export function exportTable(id, revision) {
  const table = findTable(tablesOf(store().read()), id);
  if (revision !== table.revision) conflict("The tracker changed before export.");
  return table;
}

const QUERY = ["tracker_id", "filter", "group_by", "sum", "start", "max_items"];
function checkedView(args, desktop) {
  fields(args, [...QUERY, ...(desktop ? ["group_start"] : ["offset", "revision"])]);
  const { tracker_id, start = 1, max_items = 10, offset = 0, group_start = 1 } = args;
  if (!integer(start) || start > MAX_ROWS || !integer(max_items) || max_items > PAGE_SIZE ||
      !integer(group_start) || group_start > MAX_ROWS || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Invalid tracker page.");
  }
  const table = findTable(tablesOf(store().read()), tracker_id);
  if (args.revision !== undefined && args.revision !== table.revision) conflict("The tracker changed between pages.");
  const { rows, groups, summary } = selection(table, args);
  const last = table.undo.at(-1);
  const view = { ...describe(table), columns: table.columns, ...summary,
    undo: last ? { row_id: last.row_id, action: last.cells === null ? "add" : "edit" } : null };
  if (!desktop) {
    const grouped = args.group_by !== undefined;
    const items = grouped ? groups : rows;
    if (start > Math.max(1, items.length)) throw new Error("Page is past the end. Read again from start 1.");
    // Fit the sent request including paging metadata, the group-load note
    // and slice instructions. Saving a shortened slice as a separate tool
    // result would leave next_offset pointing past text the model never saw.
    const budget = SENT_RESULT_CHARS - JSON.stringify(view).length - 1024;
    if (budget < 512) throw new Error("The filter is too long to show with the result. Use a shorter filter.");
    return { ...view, kind: grouped ? "groups" : "rows", ...itemPage({ items }, start, max_items, offset, budget) };
  }
  // Refreshing a filtered page can remove its last match.
  const page = Math.min(start - 1, Math.max(0, Math.floor((rows.length - 1) / max_items) * max_items));
  const first = Math.min(group_start - 1, Math.max(0, Math.floor((groups.length - 1) / PAGE_SIZE) * PAGE_SIZE));
  return { ...view, start: page + 1, rows: rows.slice(page, page + max_items),
    group_start: first + 1, groups: groups.slice(first, first + PAGE_SIZE) };
}

export const trackerPage = args => checkedView(args, false);
export const trackerGrid = args => checkedView(args, true);

function createTable(tables, args, signal) {
  if (tables.length >= MAX_TABLES) throw new Error(`Each bot can have up to ${MAX_TABLES} trackers.`);
  checkColumns(args.columns);
  const { rows, source } = importRows(args, signal);
  const table = { id: randomUUID(), name: args.name, columns: args.columns, rows,
    nextId: rows.length + 1, revision: 1, undo: [], receipts: [] };
  if (source) table.sourcePathHash = fileRevision(canonicalPath(source.file));
  tables.push(table);
  return { table, source };
}

function rowChange(table, args) {
  const { action } = args;
  const undo = action === "undo";
  const last = table.undo.at(-1);
  if (undo) {
    if (!integer(args.revision)) throw new Error("Supply the tracker revision to undo its latest change.");
    if (args.revision !== table.revision) conflict("The latest change is different.");
    if (!last) throw new Error("There is no change to undo.");
  }
  const adding = action === "add";
  if (!adding && !undo && (!integer(args.row_id) || !integer(args.version))) throw new Error("Supply the row_id and version to edit a row.");
  if (adding && table.rows.length >= MAX_ROWS) throw new Error(`A tracker holds up to ${MAX_ROWS} rows.`);
  const id = adding ? table.nextId++ : undo ? last.row_id : args.row_id;
  const row = table.rows.find(item => item.row_id === id);
  if (!adding && (!row || !undo && args.version !== row.version)) conflict("The row changed or was removed.");
  const before = row?.cells ?? null;
  const after = undo ? last.cells : changedCells(table, args.changes, before);
  if (undo) table.undo.pop();
  else {
    table.undo.push({ row_id: id, cells: before });
    if (table.undo.length > KEEP_UNDO) table.undo.shift();
  }
  if (after === null) table.rows.splice(table.rows.indexOf(row), 1);
  else if (adding) table.rows.push({ row_id: id, version: 1, cells: after });
  else {
    row.cells = after;
    row.version++; // Restoring an old value must not restore an old version.
  }
  table.revision++;
  return { table, row_id: id, before, after, version: adding ? 1 : after && row.version };
}

const COMMON = ["action", "operation_id", "tracker_id"];
const ALLOWED = {
  create: ["action", "operation_id", "name", "columns", "path", "source_sha256"],
  add: [...COMMON, "changes"], edit: [...COMMON, "row_id", "version", "changes"], undo: [...COMMON, "revision"],
};

function resultOf(table, receipt) {
  const { action, count, row_id, version, revision } = receipt;
  return { tracker_id: table.id, name: table.name, action, row_count: count, revision,
    ...(row_id && { row_id }), ...(version && { version }) };
}

// Plan against a disposable snapshot for approval and again under the
// store lock to save. A successful operation has a durable receipt even
// after a later edit or undo, up to KEEP_RECEIPTS changes back. Look it up BEFORE comparing any versions.
function prepare(book, args, signal, receiptOnly = false) {
  signal?.throwIfAborted();
  const action = args?.action;
  if (typeof action !== "string" || !Object.hasOwn(ALLOWED, action)) throw new Error("Invalid tracker action.");
  fields(args, ALLOWED[action]);
  if (typeof args.operation_id !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(args.operation_id)) throw new Error("Supply a unique operation_id.");
  const tables = tablesOf(book);
  const creating = action === "create";
  if (creating) checkLabel(args.name);
  const existing = creating ? tables.find(item => item.name.toLowerCase() === args.name.toLowerCase()) : findTable(tables, args.tracker_id);
  const key = fileRevision(args.operation_id);
  const request = digest(args);
  const receipt = existing?.receipts.find(item => item.key === key);
  if (receipt) {
    if (receipt.request !== request) throw new Error("That operation_id was already used for a different change.");
    return { repeat: true, table: existing, result: resultOf(existing, receipt) };
  }
  if (receiptOnly) conflict("The original receipt is missing.");
  if (creating && existing) throw new Error("A tracker with that name already exists for this bot.");
  const plan = creating ? createTable(tables, args, signal) : rowChange(existing, args);
  const { table, row_id, version } = plan;
  const saved = { key, request, action, revision: table.revision, count: table.rows.length,
    ...(row_id && { row_id }), ...(version && { version }) };
  table.receipts.push(saved);
  // The first receipt is the tracker's own creation.
  if (table.receipts.length > KEEP_RECEIPTS) table.receipts.splice(1, table.receipts.length - KEEP_RECEIPTS);
  return { ...plan, result: resultOf(table, saved) };
}

export function previewTracker(args, signal) {
  const book = store().read();
  const plan = prepare(book, args, signal);
  if (!plan.repeat) format(book); // Do not ask to save a table that cannot fit.
  return plan;
}

export async function saveTracker(args, { signal, receiptOnly = false } = {}) {
  const request = structuredClone(args);
  let result;
  await store().updateAsync(book => {
    const plan = prepare(book, request, signal, receiptOnly);
    result = plan.result;
    signal?.throwIfAborted();
    return plan.repeat ? undefined : book;
  });
  return result;
}
