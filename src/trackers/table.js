// Tracker cells keep their original text, including leading zeros and line
// breaks. Numeric comparisons and sums use scaled integers, never floats.
import { isRecord } from "../is-record.js";
import { containsSecret } from "../learning/redact.js";

export const MAX_COLUMNS = 32;
export const MAX_ROWS = 10_000;
export const MAX_CELL = 8_000;
export const MAX_LABEL = 64;
export const PAGE_SIZE = 25;
export const TYPES = ["text", "number", "date"];
const decimal = /^[+-]?\d{1,18}(?:\.\d{1,9})?$/;
const hidden = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/;
export const integer = value => Number.isSafeInteger(value) && value > 0;

export function fields(value, allowed) {
  if (!isRecord(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error("Invalid tracker fields.");
}

function checkText(text, label) {
  if (typeof text !== "string" || text.length > MAX_CELL || !text.isWellFormed() || hidden.test(text)) {
    throw new Error(`${label} needs plain text of up to ${MAX_CELL} characters.`);
  }
  // Short codes and counts cannot match the credential shapes. Avoid
  // running the full prose scrubber for each one in a large import.
  if (/^[\p{L}\p{N}._-]{1,15}$/u.test(text)) return;
  // Long runs of one letter in padded exports resemble hex keys. Keep
  // enough length for the scrubber to still catch a credential prefix.
  if (containsSecret(text.replace(/\b([a-f])\1{127,}\b/gi, "p".repeat(40)))) {
    throw new Error(`${label} looks like a credential. Remove it before saving.`);
  }
}

export function checkLabel(name, label = "Tracker name") {
  checkText(name, label);
  if (!name.trim() || name.trim() !== name || name.length > MAX_LABEL || /[\r\n\t]/.test(name)) {
    throw new Error(`${label} must be one line of 1–${MAX_LABEL} characters without leading or trailing spaces.`);
  }
}

export function checkColumns(columns) {
  if (!Array.isArray(columns) || !columns.length || columns.length > MAX_COLUMNS) {
    throw new Error(`A tracker needs 1–${MAX_COLUMNS} columns.`);
  }
  const names = new Set();
  for (const column of columns) {
    fields(column, ["name", "type"]);
    checkLabel(column.name, "Column name");
    const words = column.name.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
    if (/\b(?:password|passcode|passwd|secret|token|api[ -]?key|private[ -]?key|credential|cookie|authorization)s?\b/i.test(words)) {
      throw new Error("Leave credential columns out of trackers.");
    }
    if (!TYPES.includes(column.type)) throw new Error("Choose text, number or date for every column.");
    const key = column.name.toLowerCase();
    if (names.has(key)) throw new Error("Column names must be unique.");
    names.add(key);
  }
}

function validDate(value) {
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

function checkValue(value, column, label) {
  if (value === "") return;
  checkText(value, label);
  if (column.type === "number" && !decimal.test(value)) {
    throw new Error(`${label} needs a decimal number with up to 18 digits before the point and 9 after.`);
  }
  if (column.type === "date" && !validDate(value)) throw new Error(`${label} needs a real date in YYYY-MM-DD format.`);
}

export function checkCells(cells, columns, row) {
  if (!Array.isArray(cells) || cells.length !== columns.length) throw new Error("Wrong number of tracker cells.");
  columns.forEach((column, index) => checkValue(cells[index], column, `Row ${row}, ${column.name}`));
}

function columnIndex(table, name) {
  const index = table.columns.findIndex(column => column.name === name);
  if (index === -1) throw new Error("Unknown column. Use the exact column name.");
  return index;
}

export function changedCells(table, changes, before) {
  if (!Array.isArray(changes) || !changes.length || changes.length > table.columns.length) throw new Error("Supply the cells to change.");
  const seen = new Set();
  const cells = before ? [...before] : table.columns.map(() => "");
  for (const change of changes) {
    fields(change, ["column", "value"]);
    const index = columnIndex(table, change.column);
    if (seen.has(index)) throw new Error("A column can only change once in a row.");
    checkValue(change.value, table.columns[index], change.column);
    cells[index] = change.value;
    seen.add(index);
  }
  if (cells.every((value, index) => value === (before?.[index] ?? ""))) throw new Error("No cells would change.");
  return cells;
}

function scaled(value) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(9, "0"));
}

function decimalText(total) {
  const digits = (total < 0n ? -total : total).toString().padStart(10, "0");
  const fraction = digits.slice(-9).replace(/0+$/, "");
  return (total < 0n ? "-" : "") + digits.slice(0, -9) + (fraction ? "." + fraction : "");
}

// Blanks remain a group of their own, including in number columns.
function comparable(column, value) {
  return column.type === "number" && value !== "" ? decimalText(scaled(value)) : value;
}

// Filter first, accumulate over the whole selection, then let the caller
// page the rows or the group list. No display window enters the calculation.
export function selection(table, { filter, group_by, sum }) {
  const by = group_by === undefined ? -1 : columnIndex(table, group_by);
  const amount = sum === undefined ? -1 : columnIndex(table, sum);
  if (amount !== -1 && table.columns[amount].type !== "number") throw new Error("Only number columns can be summed.");
  let rows = table.rows;
  if (filter !== undefined) {
    fields(filter, ["column", "value"]);
    const index = columnIndex(table, filter.column);
    const column = table.columns[index];
    checkValue(filter.value, column, "The filter");
    const target = comparable(column, filter.value);
    rows = rows.filter(row => comparable(column, row.cells[index]) === target);
  }
  const groups = new Map();
  let total = 0n;
  for (const row of rows) {
    const units = amount < 0 || row.cells[amount] === "" ? 0n : scaled(row.cells[amount]);
    total += units;
    if (by === -1) continue;
    const value = comparable(table.columns[by], row.cells[by]);
    const group = groups.get(value) ?? { count: 0, total: 0n };
    group.count++;
    group.total += units;
    groups.set(value, group);
  }
  const sumOf = value => amount === -1 ? {} : { sum: decimalText(value) };
  return {
    rows, groups: Array.from(groups, ([value, group]) => ({ value, count: group.count, ...sumOf(group.total) })),
    summary: {
      filter: filter ?? null, total_rows: table.rows.length, row_count: rows.length,
      group_by: group_by ?? null, group_count: groups.size, sum_column: sum ?? null, ...sumOf(total),
    },
  };
}
