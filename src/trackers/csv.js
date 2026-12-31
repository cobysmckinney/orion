// A tracker copies a reviewed snapshot. It never opens the input for
// writing and never needs it again after creation.
import { lstatSync } from "node:fs";
import { dirname, extname } from "node:path";
import { readCsvSource } from "../document-extraction.js";
import { writeDocumentBytes, writeFailureMessage } from "../file-destination.js";
import { fileRevision } from "../file-writes.js";
import { canonicalPath, describeProtection, pathHasSymlink, resolveAbsPath } from "../paths.js";
import { checkCells, checkColumns, MAX_ROWS } from "./table.js";

export function csvPath(path) {
  if (typeof path !== "string" || !path.trim() || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path) || extname(path).toLowerCase() !== ".csv") {
    throw new Error("Choose a .csv file.");
  }
  return resolveAbsPath(path);
}

export function trackerSource(path, signal, expected) {
  const file = csvPath(path);
  const { sha, complete, header, items, warnings = [] } = readCsvSource(file, signal);
  if (expected !== undefined && sha !== expected) throw new Error("The CSV changed. Review the file again.");
  if (!header || complete === false || items.length > MAX_ROWS) {
    throw new Error(`A tracker needs a complete CSV with a header and up to ${MAX_ROWS} rows. Nothing was imported.`);
  }
  const columns = header.map(name => ({ name, type: "text" }));
  checkColumns(columns);
  return { file, sha, columns, items, warnings };
}

export function importRows(args, signal) {
  if (args.path === undefined && args.source_sha256 === undefined) return { rows: [] };
  if (typeof args.source_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(args.source_sha256)) {
    throw new Error("Review the CSV first and supply its source_sha256.");
  }
  const source = trackerSource(args.path, signal, args.source_sha256);
  if (source.columns.length !== args.columns.length || source.columns.some((column, i) => column.name !== args.columns[i].name)) {
    throw new Error("Use every CSV column in its original order with its exact name.");
  }
  const rows = source.items.map(({ cells }, index) => {
    checkCells(cells, args.columns, index + 1);
    return { row_id: index + 1, version: 1, cells };
  });
  return { rows, source };
}

export function exportTarget(table, path) {
  const target = csvPath(path);
  const protection = describeProtection(target);
  if (protection) throw new Error(protection);
  if (fileRevision(canonicalPath(target)) === table.sourcePathHash) throw new Error("Choose a different file from the original CSV.");
  if (pathHasSymlink(target)) throw new Error("The new CSV path contains a symbolic link.");
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("The file already exists. Choose a new CSV file.");
  if (!lstatSync(dirname(target), { throwIfNoEntry: false })?.isDirectory()) throw new Error("Choose an existing folder.");
  return target;
}

// Guard spreadsheet formulas in headers and text, while leaving signed
// decimal numbers usable as numbers. Quote embedded newlines and quotes.
function csvCell(value, number = false) {
  const cell = !number && /^(?:[\t\r\n]|\s*[=+@-])/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

// header: column names; rows: text cells; isNumber(i): a column of decimals.
export function csvText(header, rows, isNumber = () => false) {
  const lines = rows.map(cells => cells.map((value, i) => csvCell(value, isNumber(i))).join(","));
  return [header.map(name => csvCell(name)).join(","), ...lines, ""].join("\r\n");
}

export async function saveCsv(table, path, signal) {
  const target = exportTarget(table, path);
  const text = csvText(table.columns.map(column => column.name), table.rows.map(row => row.cells), i => table.columns[i].type === "number");
  try {
    await writeDocumentBytes(target, text, null, signal);
  } catch (error) {
    signal?.throwIfAborted();
    const message = writeFailureMessage(error, { path: target, replacing: false });
    if (["EEXIST", "ENOENT"].includes(error.code)) throw new Error(message);
    throw Object.assign(new Error(`${message} Check the destination before retrying.`), { outcomeUnknown: true });
  }
  return { action: "tracker_exported", path: target, row_count: table.rows.length, revision: table.revision };
}
