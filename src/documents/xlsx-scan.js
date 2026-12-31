// Where things are in an existing workbook's XML, for the changes
// src/documents/xlsx-edit.js makes: rows and cells with their places in the
// text, and what may stand in the way (merged cells, tables, pivot tables,
// array formulas, protection). Nothing here changes anything.
import { bad, inFormat, relationshipId, RELATIONSHIPS_NS } from "../ooxml-package.js";
import { columnLetters, columnNumber, MAX_COLUMNS } from "../cell-reference.js";
import { decodeCellText } from "../spreadsheet-text.js";
import { walkXml, prefixOf } from "./xml-edit.js";
import { relatedParts } from "./package-edit.js";

const SHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const DRAWING = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
export const MAX_ROW = 1_048_576;

const attribute = (tag, name) => tag.attributes[name]?.value;
const isOn = (value) => value === "1" || value === "true";
// A style is a number, and is copied into the tags of new cells.
function styleOf(tag, name) {
  const style = attribute(tag, name);
  if (style !== undefined && !/^\d{1,6}$/.test(style)) bad();
  return style;
}
const local = (tag) => (tag.uri === SHEET ? tag.local : "");

// "B2:D9" or "B2" as { c1, r1, c2, r2 }, or null.
export function parseRange(ref) {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Z]{1,3})\$?([1-9]\d{0,6}))?$/.exec(ref ?? "");
  if (!match) return null;
  const c1 = columnNumber(match[1]), r1 = Number(match[2]);
  const c2 = match[3] ? columnNumber(match[3]) : c1, r2 = match[4] ? Number(match[4]) : r1;
  return c1 <= c2 && r1 <= r2 && c2 <= MAX_COLUMNS && r2 <= MAX_ROW ? { c1, r1, c2, r2 } : null;
}
export const columnName = columnLetters;
export const cellName = (column, row) => `${columnLetters(column)}${row}`;
export const rangeName = ({ c1, r1, c2, r2 }) => `${cellName(c1, r1)}:${cellName(c2, r2)}`;
export const overlaps = (a, b) => a.c1 <= b.c2 && b.c1 <= a.c2 && a.r1 <= b.r2 && b.r1 <= a.r2;
export const holds = (range, column, row) => overlaps(range, { c1: column, r1: row, c2: column, r2: row });

const rangesOf = (refs) => (refs ?? "").split(/\s+/).map(parseRange).filter(Boolean);

// The workbook part: sheets, defined names, and where the calculation
// settings are or belong.
const BEFORE_CALCULATION = new Set(["fileVersion", "fileSharing", "workbookPr", "workbookProtection", "bookViews", "sheets", "functionGroups",
  "externalReferences", "definedNames"]);

export function scanWorkbook(opened) {
  const found = { sheets: [], names: [], calculation: null, insertAt: 0, prefix: "", date1904: false, manual: false, reserved: false };
  const sheetParts = new Map(opened.relationships(opened.main).map((item) => [item.id, item]));
  walkXml(opened.read(opened.main), {
    open(tag, span, stack) {
      const name = local(tag);
      if (!stack.length) { if (name !== "workbook") bad(); found.prefix = prefixOf(tag); }
      const parent = stack.at(-1)?.name;
      if (name === "sheet" && parent === "sheets") {
        const target = sheetParts.get(relationshipId(tag));
        found.sheets.push({ name: attribute(tag, "name") ?? "", part: target?.type === `${RELATIONSHIPS_NS}/worksheet` ? target.part : null });
      }
      if (name === "workbookPr") found.date1904 = isOn(attribute(tag, "date1904"));
      if (name === "fileSharing") found.reserved = Boolean(attribute(tag, "reservationPassword") || attribute(tag, "hashValue"));
      if (name === "calcPr" && stack.length === 1) {
        found.calculation = span;
        found.manual = attribute(tag, "calcMode") === "manual";
      }
      if (name === "definedName" && parent === "definedNames") {
        const scope = attribute(tag, "localSheetId");
        const entry = { name: attribute(tag, "name") ?? "", sheetIndex: scope === undefined ? null : Number(scope), text: "" };
        found.names.push(entry);
        return { name, entry };
      }
      return { name };
    },
    text(value, frame) { if (frame.entry) frame.entry.text += value; },
    close(frame, span, stack) { if (stack.length === 1 && BEFORE_CALCULATION.has(frame.name)) found.insertAt = span.end; },
  }, opened.check, opened.label);
  if (!found.sheets.length) inFormat(opened.label, bad);
  return found;
}

// One worksheet. rows: { row, start, openEnd, closeStart, end, cells } in
// order; a cell also has its column, style, type, formula and value, and
// pieces: the places of its formula, value and inline text.
export function scanSheet(opened, part) {
  const sheet = { part, rows: [], merges: [], columns: [], arrays: [], sharedFormulas: new Map(), dimension: null, data: null, prefix: "", protected: false };
  let row = null, cell = null, nextColumn = 1, lastRow = 0;

  function openRow(tag, span) {
    const number = Number(attribute(tag, "r") ?? lastRow + 1);
    if (!Number.isInteger(number) || number <= lastRow || number > MAX_ROW) bad();
    lastRow = number;
    nextColumn = 1;
    row = { row: number, start: span.start, openEnd: span.end, cells: [], spans: attribute(tag, "spans"),
      style: isOn(attribute(tag, "customFormat")) ? styleOf(tag, "s") : undefined };
    sheet.rows.push(row);
  }
  function openCell(tag, span) {
    const at = parseRange(attribute(tag, "r") ?? cellName(nextColumn, row.row));
    if (!at || at.r1 !== row.row || at.c1 < nextColumn) bad();
    nextColumn = at.c1 + 1;
    cell = { row: row.row, column: at.c1, start: span.start, openEnd: span.end, style: styleOf(tag, "s"), type: attribute(tag, "t") ?? "n",
      linked: attribute(tag, "cm") !== undefined || attribute(tag, "vm") !== undefined, formula: null, value: null, inline: null, pieces: [] };
    row.cells.push(cell);
  }
  function openFormula(tag) {
    const kind = attribute(tag, "t") ?? "normal", shared = kind === "shared" ? attribute(tag, "si") : undefined;
    if (kind === "array" || kind === "dataTable") sheet.arrays.push(...rangesOf(attribute(tag, "ref") ?? cellName(cell.column, cell.row)));
    if (shared !== undefined) {
      const group = sheet.sharedFormulas.get(shared) ?? { first: cell, cells: 0 };
      group.cells++;
      sheet.sharedFormulas.set(shared, group);
    }
    cell.formula = { text: "", kind, shared };
  }

  walkXml(opened.read(part), {
    open(tag, span, stack) {
      const name = local(tag), parent = stack.at(-1)?.name;
      if (!stack.length) { if (name !== "worksheet") bad(); sheet.prefix = prefixOf(tag); }
      if (name === "sheetData" && stack.length === 1) { if (sheet.data) bad(); sheet.data = { start: span.start, openEnd: span.end }; }
      else if (name === "row" && parent === "sheetData") openRow(tag, span);
      else if (name === "c" && parent === "row") openCell(tag, span);
      else if (name === "f" && parent === "c") openFormula(tag);
      else if (name === "dimension" && stack.length === 1) sheet.dimension = { ...span, tag, range: parseRange(attribute(tag, "ref")) };
      else if (name === "sheetProtection" && stack.length === 1) sheet.protected = isOn(attribute(tag, "sheet"));
      else if (name === "mergeCell") sheet.merges.push(...rangesOf(attribute(tag, "ref")));
      else if (name === "col" && parent === "cols") {
        sheet.columns.push({ first: Number(attribute(tag, "min")), last: Number(attribute(tag, "max")), style: styleOf(tag, "style") });
      }
      return { name, phonetic: name === "rPh" || Boolean(stack.at(-1)?.phonetic), piece: "" };
    },
    text(value, frame) {
      if (!cell) return;
      if (frame.name === "f") cell.formula.text += value;
      else if (frame.name === "v") cell.value = (cell.value ?? "") + value;
      else if (frame.name === "t" && !frame.phonetic) frame.piece += value;
    },
    close(frame, span, stack) {
      const { name } = frame, parent = stack.at(-1)?.name;
      if (cell && parent === "c" && (name === "f" || name === "v" || name === "is")) cell.pieces.push({ start: frame.span.start, end: span.end });
      if (cell && name === "is") cell.inline ??= "";
      if (cell && name === "t" && !frame.phonetic) cell.inline = (cell.inline ?? "") + decodeCellText(frame.piece);
      if (name === "c" && parent === "row") { Object.assign(cell, places(frame, span)); cell = null; }
      if (name === "row" && parent === "sheetData") { Object.assign(row, places(frame, span)); row = null; }
      if (name === "sheetData" && stack.length === 1) Object.assign(sheet.data, places(frame, span));
    },
  }, opened.check, opened.label);
  if (!sheet.data) inFormat(opened.label, bad);
  return sheet;
}
const places = (frame, span) => ({ closeStart: span.start, end: span.end, selfClosing: frame.selfClosing });

export const hasContent = (cell) => Boolean(cell.formula || (cell.value !== null && cell.value !== "") || cell.inline);

// The tables of a worksheet: name, range, columns, and the places of the
// attributes an added row changes.
export function scanTable(opened, part) {
  const table = { part, columns: [], filter: null };
  walkXml(opened.read(part), {
    open(tag, span, stack) {
      const name = local(tag), parent = stack.at(-1)?.name;
      if (!stack.length) {
        if (name !== "table") bad();
        const count = (key, fallback) => Number(attribute(tag, key) ?? fallback);
        Object.assign(table, { span, name: attribute(tag, "displayName") ?? attribute(tag, "name") ?? "", otherName: attribute(tag, "name"),
          range: parseRange(attribute(tag, "ref")), headerRows: count("headerRowCount", 1), totalsRows: count("totalsRowCount", 0),
          linked: !["worksheet", undefined].includes(attribute(tag, "tableType")) });
        if (!table.range) bad();
      }
      if (name === "autoFilter" && stack.length === 1) table.filter = { span, range: parseRange(attribute(tag, "ref")) };
      if (name === "tableColumn" && parent === "tableColumns") table.columns.push({ name: decodeCellText(attribute(tag, "name") ?? ""), formula: null });
      if (name === "calculatedColumnFormula" && parent === "tableColumn") table.columns.at(-1).formula = { text: "", array: isOn(attribute(tag, "array")) };
      return { name };
    },
    text(value, frame) { if (frame.name === "calculatedColumnFormula") table.columns.at(-1).formula.text += value; },
  }, opened.check, opened.label);
  return table;
}

function pivotRange(opened, part) {
  let range = null;
  walkXml(opened.read(part), { open(tag, _span, stack) {
    if (local(tag) === "location" && stack.length === 1) range = parseRange(attribute(tag, "ref"));
  } }, opened.check, opened.label);
  return range;
}

// Cells under the charts and pictures of a sheet (those that move or size
// with cells, which is how Excel adds them).
function drawingRanges(opened, part) {
  const ranges = [];
  let corner = null, at = null;
  walkXml(opened.read(part), {
    open(tag) {
      const name = tag.uri === DRAWING ? tag.local : "";
      if (name === "twoCellAnchor") at = {};
      if (at && (name === "from" || name === "to")) corner = at[name] = { col: "", row: "" };
      return { name };
    },
    text(value, frame) { if (corner && (frame.name === "col" || frame.name === "row")) corner[frame.name] += value; },
    close(frame) {
      if (frame.name === "from" || frame.name === "to") corner = null;
      if (frame.name !== "twoCellAnchor" || !at) return;
      const [c1, r1, c2, r2] = [at.from?.col, at.from?.row, at.to?.col, at.to?.row].map((text) => Number(text) + 1);
      if ([c1, r1, c2, r2].every(Number.isInteger)) ranges.push({ c1, r1, c2, r2 });
      at = null;
    },
  }, opened.check, opened.label);
  return ranges;
}

// A worksheet with everything on it that a change has to respect.
export function readSheet(opened, { name, part }) {
  return { ...scanSheet(opened, part), name,
    tables: relatedParts(opened, part, "table").map((table) => scanTable(opened, table)),
    pivots: relatedParts(opened, part, "pivotTable").map((pivot) => pivotRange(opened, pivot)).filter(Boolean),
    drawings: relatedParts(opened, part, "drawing").flatMap((drawing) => drawingRanges(opened, drawing)) };
}

// --- Styles: which cells show a date -------------------------------------------

const BUILT_IN_DATES = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
// A format code shows a date when it has a year or a day outside quoted
// text, [conditions] and escaped characters.
const showsDate = (code) => /[yd]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|[\\_*]./g, ""));

// (style index) -> whether numbers in that style show as a date.
export function dateStyles(opened) {
  const [part] = relatedParts(opened, opened.main, "styles");
  if (!part) return () => false;
  const custom = new Map(), styles = [];
  walkXml(opened.read(part), { open(tag, _span, stack) {
    const name = local(tag), parent = stack.at(-1)?.name;
    if (name === "numFmt" && parent === "numFmts") custom.set(attribute(tag, "numFmtId"), attribute(tag, "formatCode") ?? "");
    if (name === "xf" && parent === "cellXfs") styles.push(attribute(tag, "numFmtId") ?? "0");
    return { name };
  } }, opened.check, opened.label);
  return (style) => {
    const format = styles[Number(style ?? 0)];
    return custom.has(format) ? showsDate(custom.get(format)) : BUILT_IN_DATES.has(Number(format));
  };
}
