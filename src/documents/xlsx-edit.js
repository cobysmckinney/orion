// Changes to an existing workbook: values in named cells, and rows added to
// a sheet or a table. Only the cells named, the table's range and the
// workbook's calculation settings change; what the change cannot respect
// (protection, merged cells, array formulas, something below a table) is
// refused with the reason. A value is always a value: text that starts with
// "=" stays text. New text is stored in its cell, so the shared strings,
// which other cells use, are not touched.
import { cellValue, MAX_CELLS } from "./xlsx-writer.js";
import { xmlText } from "./xml.js";
import { encodeCellText } from "../spreadsheet-text.js";
import { sharedStrings } from "../xlsx-extraction.js";
import { applyEdits, asOpeningTag, withAttribute } from "./xml-edit.js";
import { relatedParts, removePart } from "./package-edit.js";
import { cellName, columnName, dateStyles, hasContent, holds, MAX_ROW, overlaps, parseRange, rangeName, readSheet, scanTable, scanWorkbook } from "./xlsx-scan.js";
import { MAX_COLUMNS } from "../cell-reference.js";

const refuse = (message) => { throw new Error(message); };
const quoted = (text) => JSON.stringify(text);
const listed = (names) => (names.length ? names.slice(0, 20).map(quoted).join(", ") + (names.length > 20 ? ` and ${names.length - 20} more` : "") : "none");
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function onlyFields(entry, fields, what) {
  if (!isObject(entry)) refuse(`${what} must be an object.`);
  const unknown = Object.keys(entry).find((key) => !fields.includes(key));
  if (unknown) refuse(`${what} has an unknown field ${quoted(unknown).slice(0, 40)}; use ${fields.join(", ")}.`);
}

// --- Naming the cells --------------------------------------------------------

function sheetNamed(workbook, name) {
  const at = workbook.sheets.findIndex((sheet) => sheet.name.toLowerCase() === String(name).toLowerCase());
  const sheet = workbook.sheets[at];
  if (!sheet) refuse(`The workbook has no sheet named ${quoted(name)}. Its sheets: ${listed(workbook.sheets.map((item) => item.name))}.`);
  if (!sheet.part) refuse(`${quoted(sheet.name)} is not a worksheet with cells.`);
  return at;
}

const FIXED_REFERENCE = /^\$[A-Z]+\$\d+(?::\$[A-Z]+\$\d+)?$/;
const SHEET_REFERENCE = /^(?:'((?:[^']|'')+)'|([^'!:]+))!(.+)$/;

// A defined name that stands for one cell (or for one merged cell).
function definedCell(workbook, name, sheet) {
  const named = workbook.names.filter((item) => item.name.toLowerCase() === name.toLowerCase());
  const scope = sheet === undefined ? null : sheetNamed(workbook, sheet);
  const found = named.find((item) => scope !== null && item.sheetIndex === scope) ?? named.find((item) => item.sheetIndex === null) ??
    (named.length === 1 ? named[0] : null);
  if (!found || (scope !== null && found.sheetIndex !== null && found.sheetIndex !== scope)) {
    if (scope !== null && named.length) {
      const owners = named.map((item) => workbook.sheets[item.sheetIndex]?.name ?? "");
      refuse(`The name ${quoted(named[0].name)} belongs to the sheet${owners.length > 1 ? "s" : ""} ${listed(owners)}, not ${quoted(workbook.sheets[scope].name)}. Pass ${owners.length > 1 ? "one of them" : "its own sheet"}, or the cell's address.`);
    }
    if (named.length) refuse(`Several sheets define the name ${quoted(name)}; pass sheet too.`);
    refuse(`${quoted(name)} is neither a cell such as B4 nor a name defined in the workbook. Its names: ${listed(workbook.names
      .filter((item) => !item.name.startsWith("_xlnm.")).map((item) => item.name))}.`);
  }
  const match = SHEET_REFERENCE.exec(found.text.trim());
  const range = match && parseRange(match[3]);
  if (range && !FIXED_REFERENCE.test(match[3])) {
    refuse(`The name ${quoted(found.name)} is relative (${found.text.trim().slice(0, 100)}, without $ signs): it stands for another cell depending on where it is used. Pass the cell's address instead.`);
  }
  if (!range) refuse(`The name ${quoted(found.name)} does not stand for one cell of this workbook.`);
  return { sheetIndex: sheetNamed(workbook, match[1]?.replaceAll("''", "'") ?? match[2]), range, name: found.name };
}

function targetOf(workbook, entry, index) {
  const what = `cells[${index}]`;
  onlyFields(entry, ["cell", "sheet", "value"], what);
  if (typeof entry.cell !== "string" || !entry.cell.trim()) refuse(`${what} needs cell: an address such as "B4", or a name defined in the workbook.`);
  if (!Object.hasOwn(entry, "value")) refuse(`${what} needs value (null empties the cell).`);
  const cell = entry.cell.trim(), range = parseRange(cell.toUpperCase());
  if (!range) return definedCell(workbook, cell, entry.sheet);
  if (range.c1 !== range.c2 || range.r1 !== range.r2) refuse(`${what} names a range; name one cell.`);
  if (entry.sheet === undefined && workbook.sheets.length > 1) refuse(`${what} needs sheet, because the workbook has several: ${listed(workbook.sheets.map((item) => item.name))}.`);
  return { sheetIndex: entry.sheet === undefined ? 0 : sheetNamed(workbook, entry.sheet), range };
}

// --- Values ---------------------------------------------------------------------

const DAY = 86_400_000;
// "2026-12-30" as the number Excel stores for that day, or null.
function dateSerial(text, date1904) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const time = Date.parse(`${text}T00:00:00Z`);
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text) return null;
  const serial = (time - Date.UTC(1899, 11, 30)) / DAY;
  // Excel's days before 1 March 1900 are off by one; leave those as text.
  if (serial < 61) return null;
  return date1904 ? (serial >= 1462 ? serial - 1462 : null) : serial;
}
function dateText(value, date1904) {
  const serial = Number(value) + (date1904 ? 1462 : 0);
  if (!(serial >= 61 && serial < 2_958_466)) return String(value);
  const text = new Date(Date.UTC(1899, 11, 30) + Math.round(serial * DAY)).toISOString();
  return Number.isInteger(serial) ? text.slice(0, 10) : text.slice(0, 16).replace("T", " ");
}

function contentXml(prefix, content) {
  const p = prefix;
  if (!content) return { type: null, xml: "" };
  if (content.kind === "formula") return { type: null, xml: `<${p}f>${xmlText(content.value)}</${p}f>` };
  if (content.kind === "boolean") return { type: "b", xml: `<${p}v>${content.value ? 1 : 0}</${p}v>` };
  if (content.kind === "text") return { type: "inlineStr", xml: `<${p}is><${p}t xml:space="preserve">${xmlText(encodeCellText(content.value))}</${p}t></${p}is>` };
  return { type: null, xml: `<${p}v>${content.value}</${p}v>` };
}

const shown = (content) => {
  if (!content) return "(empty)";
  if (content.kind === "text") return quoted(content.value);
  if (content.kind === "formula") return `=${content.value}`;
  return content.date ?? String(content.value);
};

// --- One sheet's changes -----------------------------------------------------------

// Collects what to write by row and column, then writes it into the text.
class SheetChanges {
  constructor(book, sheet) {
    Object.assign(this, { book, sheet, rows: new Map(), byRow: new Map(sheet.rows.map((row) => [row.row, row])), byColumn: new Map() });
  }

  cellAt(column, row) {
    if (!this.byColumn.has(row)) this.byColumn.set(row, new Map((this.byRow.get(row)?.cells ?? []).map((cell) => [cell.column, cell])));
    return this.byColumn.get(row).get(column);
  }

  // The style of a cell that is not there yet: its row's, else its column's.
  styleAround(column, row) {
    return this.byRow.get(row)?.style ?? this.sheet.columns.find(({ first, last }) => column >= first && column <= last)?.style;
  }

  set(column, row, content, style) {
    if (!this.rows.has(row)) this.rows.set(row, new Map());
    const cells = this.rows.get(row);
    if (cells.has(column)) refuse(`${this.name(column, row)} is changed twice in this call.`);
    this.book.countCell();
    cells.set(column, { content, style });
  }

  name(column, row) { return `${this.sheet.name}!${cellName(column, row)}`; }

  // The new text of a value for a cell in this style. A day written as
  // 2026-12-30 goes into a cell that shows dates as that date.
  content(value, style, where) {
    const cell = cellValue(value, where);
    const serial = cell?.kind === "text" && this.book.showsDate(style) ? dateSerial(cell.value, this.book.workbook.date1904) : null;
    return serial === null ? cell : { kind: "number", value: serial, date: cell.value };
  }

  xml() {
    const { sheet } = this, { prefix, data } = sheet;
    const edits = [];
    const newRows = [];
    for (const [number, cells] of [...this.rows].sort((a, b) => a[0] - b[0])) {
      const row = this.byRow.get(number);
      const ordered = [...cells].sort((a, b) => a[0] - b[0]);
      if (row) edits.push(...this.rowEdits(row, ordered));
      else newRows.push({ number, text: `<${prefix}row r="${number}">${ordered.map(([column, cell]) => this.newCell(column, number, cell)).join("")}</${prefix}row>` });
    }
    let next = 0;
    const dataEdits = newRows.map(({ number, text }) => {
      while (sheet.rows[next]?.row < number) next++;
      const at = sheet.rows[next]?.start ?? data.closeStart;
      return { start: at, end: at, text };
    });
    const xml = this.book.opened.read(sheet.part);
    if (dataEdits.length && data.selfClosing) {
      edits.push({ start: data.start, end: data.end,
        text: `${asOpeningTag(xml.slice(data.start, data.end))}${dataEdits.map((edit) => edit.text).join("")}</${prefix}sheetData>` });
    } else edits.push(...dataEdits);
    return applyEdits(xml, [...edits, ...this.dimensionEdit(xml)]);
  }

  newCell(column, row, { content, style }) {
    const { type, xml } = contentXml(this.sheet.prefix, content);
    const tag = `<${this.sheet.prefix}c r="${cellName(column, row)}"${style ? ` s="${style}"` : ""}${type ? ` t="${type}"` : ""}`;
    return xml ? `${tag}>${xml}</${this.sheet.prefix}c>` : `${tag}/>`;
  }

  rowEdits(row, cells) {
    const xml = this.book.opened.read(this.sheet.part), edits = [], added = [];
    for (const [column, cell] of cells) {
      const existing = this.cellAt(column, row.row);
      if (existing) edits.push(...this.cellEdits(xml, existing, cell));
      else {
        const at = row.cells.find((item) => item.column > column)?.start ?? row.closeStart;
        added.push({ start: at, end: at, text: this.newCell(column, row.row, cell), column });
      }
    }
    if (!added.length) return edits;
    let tag = xml.slice(row.start, row.openEnd);
    if (!spansHold(row, added.map(({ column }) => column))) tag = withAttribute(tag, "spans", null);
    if (row.selfClosing) {
      return [{ start: row.start, end: row.end, text: `${asOpeningTag(tag)}${added.map((edit) => edit.text).join("")}</${this.sheet.prefix}row>` }];
    }
    return [{ start: row.start, end: row.openEnd, text: tag }, ...edits, ...added.map(({ start, end, text }) => ({ start, end, text }))];
  }

  // An existing cell keeps its tag (address, style) and anything in it that
  // is not its formula or value.
  cellEdits(xml, cell, { content, style }) {
    const { type, xml: inner } = contentXml(this.sheet.prefix, content);
    let tag = withAttribute(xml.slice(cell.start, cell.openEnd), "t", type);
    if (style !== undefined && style !== cell.style) tag = withAttribute(tag, "s", style);
    if (cell.selfClosing) {
      return [{ start: cell.start, end: cell.end, text: inner ? `${asOpeningTag(tag)}${inner}</${this.sheet.prefix}c>` : tag }];
    }
    return [{ start: cell.start, end: cell.openEnd, text: tag + inner }, ...cell.pieces.map((piece) => ({ ...piece, text: "" }))];
  }

  // The sheet's used range after the change, or null when it stays.
  dimensionAfter() {
    const { dimension } = this.sheet;
    if (!dimension?.range) return null;
    const range = { ...dimension.range };
    for (const [row, cells] of this.rows) for (const column of cells.keys()) {
      range.c1 = Math.min(range.c1, column); range.c2 = Math.max(range.c2, column);
      range.r1 = Math.min(range.r1, row); range.r2 = Math.max(range.r2, row);
    }
    return rangeName(range) === rangeName(dimension.range) ? null : rangeName(range);
  }
  dimensionEdit(xml) {
    const ref = this.dimensionAfter();
    if (!ref) return [];
    const { start, end } = this.sheet.dimension;
    return [{ start, end, text: withAttribute(xml.slice(start, end), "ref", ref) }];
  }

  // What the sheet is to be after the change, for structureOf.
  rules() {
    const { sheet, byRow, rows } = this, { prefix: p } = sheet;
    const rowAt = new Map(sheet.rows.map((row) => [row.start, row]));
    const cellAt = new Map([...rows.keys()].flatMap((number) => byRow.get(number)?.cells ?? []).map((cell) => [cell.start, cell]));
    const byNumber = (map) => [...map].sort(([a], [b]) => a - b);
    const newRows = byNumber(rows).filter(([number]) => !byRow.has(number));
    let newCells = [];
    const writeCells = (outline, row, before) => {
      while (newCells.length && newCells[0][0] < before) {
        const [column, { content, style }] = newCells.shift(), type = TYPES[content?.kind];
        outline.element(`${p}c`, [["r", cellName(column, row)], ...(style ? [["s", style]] : []), ...(type ? [["t", type]] : [])], () => outlineContent(outline, p, content));
      }
    };
    const writeRows = (outline, before) => {
      while (newRows.length && newRows[0][0] < before) {
        const [row, cells] = newRows.shift();
        newCells = byNumber(cells);
        outline.element(`${p}row`, [["r", String(row)]], () => writeCells(outline, row, Infinity));
      }
    };
    return { open: (element, outline) => {
      const { start, attributes, parent } = element, row = rowAt.get(start), cell = cellAt.get(start);
      if (start === sheet.dimension?.start) attributes.set("ref", this.dimensionAfter() ?? attributes.get("ref"));
      if (start === sheet.data.start) return { beforeEnd: () => writeRows(outline, Infinity) };
      if (row) {
        writeRows(outline, row.row);
        newCells = byNumber(rows.get(row.row) ?? new Map()).filter(([column]) => !this.cellAt(column, row.row));
        if (!spansHold(row, newCells.map(([column]) => column))) attributes.delete("spans");
        return { beforeEnd: () => writeCells(outline, row.row, Infinity) };
      }
      if (cell) {
        writeCells(outline, cell.row, cell.column);
        const change = rows.get(cell.row).get(cell.column);
        if (!change) return {};
        element.changed = true;
        const type = TYPES[change.content?.kind];
        attributes.delete("t");
        if (type) attributes.set("t", type);
        if (change.style !== undefined) attributes.set("s", change.style);
        return { inside: () => outlineContent(outline, p, change.content) };
      }
      return { drop: Boolean(parent?.changed) && [`${p}f`, `${p}v`, `${p}is`].includes(element.name) };
    } };
  }
}

// "spans" is a hint of the columns a row uses; a wrong one is worse than none.
function spansHold({ spans }, columns) {
  if (spans === undefined || !columns.length) return true;
  const [, first, last] = /^(\d+):(\d+)$/.exec(spans) ?? [];
  return columns.every((column) => column >= Number(first) && column <= Number(last));
}

const TYPES = { text: "inlineStr", boolean: "b" };
function outlineContent(outline, p, content) {
  if (!content) return;
  const { kind, value } = content;
  if (kind === "text") outline.element(`${p}is`, [], () => outline.element(`${p}t`, [["xml:space", "preserve"]], () => outline.text(encodeCellText(value))));
  else outline.element(kind === "formula" ? `${p}f` : `${p}v`, [], () => outline.text(kind === "boolean" ? String(Number(value)) : String(value)));
}

// --- The workbook --------------------------------------------------------------------

class Book {
  constructor(opened) {
    this.opened = opened;
    this.workbook = scanWorkbook(opened);
    this.sheets = new Map();
    this.parts = new Map();
    this.expected = new Map(); // What each part is to be, for the check of the result.
    this.cells = 0;
    this.formulasChanged = false;
    this.notes = new Set();
    if (this.workbook.reserved) refuse("The workbook has a password to modify it, so nothing was changed. Ask the user for a copy without it.");
  }
  // A table can claim 16,384 columns, so what is counted is what is written.
  countCell() {
    if (++this.cells > MAX_TOUCHED_CELLS) refuse(`The change would write more than ${MAX_TOUCHED_CELLS.toLocaleString("en-US")} cells, counting formulas and styles filled into new rows; split it.`);
  }
  showsDate(style) { return (this.dates ??= dateStyles(this.opened))(style); }

  sheet(index) {
    const entry = this.workbook.sheets[index];
    if (!this.sheets.has(entry.part)) {
      const sheet = readSheet(this.opened, entry);
      if (sheet.protected) refuse(`The sheet ${quoted(sheet.name)} is protected, so nothing was changed. Ask the user to unprotect it in Excel first.`);
      this.sheets.set(entry.part, new SheetChanges(this, sheet));
    }
    return this.sheets.get(entry.part);
  }

  sharedText(index) {
    if (!this.shared) {
      const [part] = relatedParts(this.opened, this.opened.main, "sharedStrings");
      this.shared = [];
      try { if (part) this.shared = sharedStrings(this.opened.read(part), this.opened.check); }
      catch { this.opened.check(); /* Too long to show. The strings are not changed. */ }
    }
    return this.shared[Number(index)];
  }

  // What a cell holds now, for the approval and the result.
  before(cell) {
    if (!cell || !hasContent(cell)) return "(empty)";
    if (!cell.formula) return this.plain(cell);
    // A formula filled down is written once, in its first cell.
    const formula = cell.formula.text ? `=${cell.formula.text}` : "a formula shared with the cells above";
    return `${formula}${cell.value ? ` (last result ${this.plain(cell)})` : ""}`;
  }
  plain(cell) {
    if (cell.type === "s") { const text = this.sharedText(cell.value); return text === undefined ? "(text)" : quoted(text); }
    if (cell.type === "inlineStr") return quoted(cell.inline ?? "");
    if (cell.type === "str" || cell.type === "d") return quoted(cell.value);
    if (cell.type === "b") return cell.value === "1" ? "true" : "false";
    if (cell.type === "n" && this.showsDate(cell.style)) return dateText(cell.value, this.workbook.date1904);
    return cell.value;
  }
}

// --- Setting cells ---------------------------------------------------------------------

function checkCell(changes, column, row, replaceFormulas) {
  const { sheet } = changes, where = changes.name(column, row), cell = changes.cellAt(column, row);
  const merge = sheet.merges.find((range) => holds(range, column, row));
  if (merge && (merge.c1 !== column || merge.r1 !== row)) refuse(`${where} is inside the merged cell ${rangeName(merge)}; its value is in ${cellName(merge.c1, merge.r1)}.`);
  const table = sheet.tables.find(({ range }) => holds(range, column, row));
  if (table && row < table.range.r1 + table.headerRows) refuse(`${where} is a column heading of the table ${quoted(table.name)}. Gizmo does not rename table columns.`);
  if (table && row > table.range.r2 - table.totalsRows) refuse(`${where} is in the totals row of the table ${quoted(table.name)}, which Excel fills in.`);
  if (sheet.pivots.some((range) => holds(range, column, row))) refuse(`${where} is part of a pivot table, which Excel fills in. Change its source data instead.`);
  if (sheet.arrays.some((range) => holds(range, column, row))) refuse(`${where} belongs to an array formula or data table, which cannot be changed one cell at a time.`);
  if (cell?.linked) refuse(`${where} holds a linked data type, a picture or a formula that fills several cells, which Gizmo cannot change.`);
  if (!cell?.formula) return;
  if (!replaceFormulas) refuse(`${where} holds a formula (${changes.book.before(cell)}). Pass replace_formulas: true only if the user wants the value instead of the formula.`);
  const group = cell.formula.shared === undefined ? null : sheet.sharedFormulas.get(cell.formula.shared);
  if (group && group.first === cell && group.cells > 1) refuse(`Other cells use the formula stored in ${where}, so Gizmo cannot replace it. Ask the user to do it in Excel.`);
  changes.book.formulasChanged = true;
}

function setCells(book, entries, replaceFormulas) {
  return entries.map((entry, index) => {
    const { sheetIndex, range, name } = targetOf(book.workbook, entry, index);
    const changes = book.sheet(sheetIndex);
    const { c1: column, r1: row } = range;
    const merged = changes.sheet.merges.some((merge) => rangeName(merge) === rangeName(range));
    if ((range.c1 !== range.c2 || range.r1 !== range.r2) && !merged) refuse(`The name ${quoted(name)} stands for several cells (${rangeName(range)}); name one cell.`);
    checkCell(changes, column, row, replaceFormulas);
    const cell = changes.cellAt(column, row);
    const style = cell ? cell.style : changes.styleAround(column, row);
    const content = changes.content(entry.value, style, changes.name(column, row));
    changes.set(column, row, content, style);
    return { where: changes.name(column, row) + (name ? ` (${name})` : ""), old: book.before(cell), new: shown(content) };
  });
}

// --- Adding rows ---------------------------------------------------------------------------

function rowValues(entry, what) {
  if (!Array.isArray(entry.rows) || !entry.rows.length || !entry.rows.every(Array.isArray)) refuse(`${what} needs rows: a list of rows, each a list of values.`);
  const width = Math.max(...entry.rows.map((row) => row.length));
  if (!width) refuse(`${what} has only empty rows.`);
  if (width > MAX_COLUMNS) refuse(`${what} has more than ${MAX_COLUMNS} columns.`);
  return { rows: entry.rows, width };
}

// Refuses rows that would run into something. range: where they go.
function checkRoom(changes, range, except) {
  const { sheet } = changes, where = `${sheet.name}!${rangeName(range)}`;
  if (range.r2 > MAX_ROW) refuse("The rows do not fit on the sheet.");
  const occupied = sheet.rows.filter((row) => row.row >= range.r1 && row.row <= range.r2).flatMap((row) => row.cells)
    .find((cell) => cell.column >= range.c1 && cell.column <= range.c2 && (hasContent(cell) || cell.linked));
  if (occupied) refuse(`The new rows would go to ${where}, but ${cellName(occupied.column, occupied.row)} there is not empty. Ask the user to make room in Excel.`);
  const inTheWay = [["a merged cell", sheet.merges], ["another table", sheet.tables.filter((table) => table !== except).map((table) => table.range)],
    ["a pivot table", sheet.pivots], ["an array formula", sheet.arrays]].find(([, ranges]) => ranges.some((other) => overlaps(other, range)));
  if (inTheWay) refuse(`The new rows would go to ${where}, where ${inTheWay[0]} is in the way. Ask the user to make room in Excel.`);
  if (sheet.drawings.some((other) => overlaps(other, range))) changes.book.notes.add("A chart or picture covers some of the new rows; it can be moved in Excel.");
}

const rowText = (changes, row, range) => {
  const cells = (changes.byRow.get(row)?.cells ?? []).filter((cell) => cell.column >= range.c1 && cell.column <= range.c2 && hasContent(cell));
  return cells.slice(0, 8).map((cell) => changes.book.before(cell)).join(" | ");
};

// Puts the rows in from range's corner. like: an existing row whose cells'
// styles the new cells take; formulas: a table column's own formula, or null.
// Only cells with a value, a formula or a style of their own are written: a
// row's or a column's style shows without one.
function placeRows(changes, range, rows, { like, formulas = [] }) {
  const styled = (changes.byRow.get(like)?.cells ?? []).filter((cell) => cell.column >= range.c1 && cell.column <= range.c2 && cell.style && cell.style !== "0").map((cell) => cell.column);
  const filled = [...styled, ...formulas.flatMap((formula, at) => (formula && range.c1 + at <= range.c2 ? [range.c1 + at] : []))];
  return rows.map((values, index) => {
    const row = range.r1 + index, line = [];
    let shownTo = range.c1 - 1;
    for (const column of [...new Set([...values.keys().map((at) => range.c1 + at), ...filled])].sort((a, b) => a - b)) {
      const existing = changes.cellAt(column, row), model = like && changes.cellAt(column, like);
      const style = [existing?.style, model?.style].find((item) => item && item !== "0") ?? changes.styleAround(column, row);
      const value = values[column - range.c1] ?? null, formula = formulas[column - range.c1];
      const content = value === null && formula ? { kind: "formula", value: formula } : changes.content(value, style, changes.name(column, row));
      if (content || style) changes.set(column, row, content, style);
      if (!content && column - range.c1 >= values.length) continue;
      line.push(`${column === shownTo + 1 ? "" : `${columnName(column)}: `}${shown(content)}`);
      shownTo = column;
    }
    return line.join(" | ");
  });
}

const lastFilledRow = (sheet, range = null) => sheet.rows.findLast((row) =>
  row.cells.some((cell) => hasContent(cell) && (!range || (cell.column >= range.c1 && cell.column <= range.c2 && holds(range, cell.column, row.row)))))?.row ?? 0;

// The sheet that gets the new rows. Where a second lot would belong depends
// on the first, so a call adds rows to a sheet once.
function sheetForRows(book, index) {
  const changes = book.sheet(index);
  if (changes.rowsAdded) refuse(`Two entries of add_rows go to the sheet ${quoted(changes.sheet.name)}. Add them in separate calls.`);
  changes.rowsAdded = true;
  return changes;
}

function addSheetRows(book, entry, what) {
  const changes = sheetForRows(book, sheetNamed(book.workbook, entry.sheet));
  const { sheet } = changes, { rows, width } = rowValues(entry, what);
  const last = lastFilledRow(sheet);
  const range = { c1: 1, r1: last + 1, c2: width, r2: last + rows.length };
  const table = sheet.tables.find((item) => overlaps({ ...item.range, r2: item.range.r2 + 1 }, range));
  if (table) refuse(`The sheet ${quoted(sheet.name)} ends with the table ${quoted(table.name)}. Pass table instead of sheet so the table grows with the rows.`);
  checkRoom(changes, range);
  // A lone first row is a heading: its style is not for the data below it.
  const like = sheet.rows.some((row) => row.row < last && row.cells.some(hasContent)) ? last : null;
  const added = placeRows(changes, range, rows, { like });
  return { where: `${sheet.name}!${rangeName(range)}`, after: last ? `after row ${last}: ${rowText(changes, last, range)}` : "the sheet was empty", rows: added };
}

// A table column's formula can go into a new row as it is when it names its
// cells by column ([@Price]) or absolutely ($B$1). One with a relative
// address (B2) would have to be rewritten for the row.
function formulaForNewRow(formula) {
  if (!formula?.text || formula.array) return null;
  let depth = 0, outside = "";
  const text = formula.text.replace(/"[^"]*"/g, '""');
  for (let at = 0; at < text.length; at++) {
    if (depth && text[at] === "'") { at++; continue; } // An escaped bracket in a column name.
    if (text[at] === "[") depth++;
    else if (text[at] === "]") depth--;
    else if (!depth) outside += text[at];
  }
  return /(?<![\w$.])\$?[A-Z]{1,3}\d+(?![\w(])|(?<![\w$])\d+:/i.test(outside) ? null : formula.text;
}

function findTable(book, name) {
  const names = [];
  for (const [index, sheet] of book.workbook.sheets.entries()) {
    for (const part of sheet.part ? relatedParts(book.opened, sheet.part, "table") : []) {
      const table = scanTable(book.opened, part);
      if ([table.name, table.otherName].some((item) => item?.toLowerCase() === String(name).toLowerCase())) return { index, part };
      names.push(table.name);
    }
  }
  return refuse(`The workbook has no table named ${quoted(name)}. Its tables: ${listed(names)}.`);
}

function addTableRows(book, entry, what, replaceFormulas) {
  const { index, part } = findTable(book, entry.table);
  const changes = sheetForRows(book, index);
  const table = changes.sheet.tables.find((item) => item.part === part);
  const { rows, width } = rowValues(entry, what);
  const { range } = table, columns = range.c2 - range.c1 + 1;
  if (table.linked) refuse(`The table ${quoted(table.name)} is filled from outside the workbook, so rows added to it would be lost.`);
  if (table.totalsRows) refuse(`The table ${quoted(table.name)} has a totals row below its data. Ask the user to switch it off in Excel, then add the rows.`);
  if (width > columns) refuse(`${what} has ${width} values in a row, but the table ${quoted(table.name)} has ${columns} columns: ${listed(table.columns.map((column) => column.name))}.`);
  const firstData = range.r1 + table.headerRows;
  // Empty rows at the end of the table are filled before it grows.
  const last = Math.max(firstData - 1, lastFilledRow(changes.sheet, range));
  const target = { ...range, r1: last + 1, r2: last + rows.length };
  checkRoom(changes, target, table);
  const formulas = table.columns.map((column) => formulaForNewRow(column.formula));
  table.columns.forEach((column, at) => {
    if (!column.formula) return;
    if (rows.some((row) => (row[at] ?? null) !== null) && !replaceFormulas) {
      refuse(`The column ${quoted(column.name)} of ${quoted(table.name)} is worked out by a formula. Pass null for it and the new rows get the formula.`);
    }
    if (!formulas[at]) book.notes.add(`The formula of the table column ${quoted(column.name)} was not filled into the new rows; the user can fill it down in Excel.`);
  });
  if (formulas.some(Boolean)) book.formulasChanged = true;
  const added = placeRows(changes, target, rows, { like: last >= firstData ? last : null, formulas });
  growTable(book, table, Math.max(range.r2, target.r2));
  return { where: `${changes.sheet.name}!${rangeName(target)} (table ${table.name})`,
    after: last >= firstData ? `after row ${last}: ${rowText(changes, last, range)}` : "the table was empty", rows: added };
}

function growTable(book, table, lastRow) {
  const xml = book.opened.read(table.part), edits = [];
  const grown = (range) => rangeName({ ...range, r2: lastRow });
  let tag = xml.slice(table.span.start, table.span.end);
  for (const name of ["insertRow", "insertRowShift"]) tag = withAttribute(tag, name, null);
  edits.push({ start: table.span.start, end: table.span.end, text: withAttribute(tag, "ref", grown(table.range)) });
  if (table.filter?.range) {
    const { start, end } = table.filter.span;
    edits.push({ start, end, text: withAttribute(xml.slice(start, end), "ref", grown(table.filter.range)) });
  }
  book.parts.set(table.part, applyEdits(xml, edits));
  book.expected.set(table.part, { open({ start, attributes }) {
    if (start === table.span.start) {
      for (const name of ["insertRow", "insertRowShift"]) attributes.delete(name);
      attributes.set("ref", grown(table.range));
    }
    if (table.filter?.range && start === table.filter.span.start) attributes.set("ref", grown(table.filter.range));
  } });
}

function addRows(book, entries, replaceFormulas) {
  return entries.map((entry, index) => {
    const what = `add_rows[${index}]`;
    onlyFields(entry, ["sheet", "table", "rows"], what);
    if ((entry.sheet === undefined) === (entry.table === undefined)) refuse(`${what} needs either table or sheet.`);
    return entry.table === undefined ? addSheetRows(book, entry, what) : addTableRows(book, entry, what, replaceFormulas);
  });
}

// --- The whole change ------------------------------------------------------------------------

const MAX_SET_CELLS = 500;
const MAX_ADDED_ROWS = 1_000;
const MAX_TOUCHED_CELLS = 20_000;

function checkRequest({ cells, add_rows: added }) {
  for (const [name, value] of [["cells", cells], ["add_rows", added]]) {
    if (value !== undefined && !Array.isArray(value)) refuse(`${name} must be a list.`);
  }
  if (!cells?.length && !added?.length) refuse("Pass cells or add_rows: what to change in the workbook.");
  if ((cells?.length ?? 0) > MAX_SET_CELLS) refuse(`cells lists more than ${MAX_SET_CELLS} cells; split the change.`);
  const rows = (added ?? []).flatMap((entry) => (Array.isArray(entry?.rows) ? entry.rows : []));
  if (rows.length > MAX_ADDED_ROWS) refuse(`add_rows has more than ${MAX_ADDED_ROWS} rows; split the change.`);
  if (rows.reduce((total, row) => total + (Array.isArray(row) ? row.length : 0), 0) > MAX_CELLS) refuse(`add_rows has more than ${MAX_CELLS} values; split the change.`);
}

// Excel works every formula out again when it opens the file. The results
// stored in it are from before the change until then.
function recalculateOnOpen(book) {
  const { opened, workbook } = book, xml = opened.read(opened.main), { calculation, insertAt, prefix } = workbook;
  const edit = calculation ? { ...calculation, text: withAttribute(xml.slice(calculation.start, calculation.end), "fullCalcOnLoad", "1") }
    : { start: insertAt, end: insertAt, text: `<${prefix}calcPr fullCalcOnLoad="1"/>` };
  book.parts.set(opened.main, applyEdits(xml, [edit]));
  book.expected.set(opened.main, calculation ? { open({ start, attributes }) { if (start === calculation.start) attributes.set("fullCalcOnLoad", "1"); } }
    : { closed(end, outline) { if (end === insertAt) outline.element(`${prefix}calcPr`, [["fullCalcOnLoad", "1"]]); } });
  // The calculation chain lists the cells with formulas; Excel repairs a file
  // whose chain names a cell without one, and builds a missing chain itself.
  if (book.formulasChanged) for (const part of relatedParts(opened, opened.main, "calcChain")) removePart(opened, opened.main, part, book.parts, book.expected);
}

// { parts, expected, changes, rows, notes } for the workbook in `opened`
// (openPackage, src/documents/package-edit.js).
export function editWorkbook(opened, request) {
  checkRequest(request);
  const book = new Book(opened);
  const replaceFormulas = request.replace_formulas === true;
  const changes = setCells(book, request.cells ?? [], replaceFormulas);
  const rows = addRows(book, request.add_rows ?? [], replaceFormulas);
  for (const item of book.sheets.values()) if (item.rows.size) {
    book.parts.set(item.sheet.part, item.xml());
    book.expected.set(item.sheet.part, item.rules());
  }
  recalculateOnOpen(book);
  const notes = [...book.notes, "Results of formulas in the file are out of date until Excel opens it and works them out again."];
  if (book.workbook.manual) notes.push("The workbook is set to calculate by hand: press F9 in Excel.");
  if ([...opened.names].some((name) => name.startsWith("xl/pivotTables/"))) notes.push("Pivot tables show their old data until they are refreshed in Excel.");
  if (rows.length) notes.push("Charts, formulas, validation and formatting that name a fixed range of cells keep that range, so they may not include the new rows.");
  if (startsLikeFormula(request)) notes.push("Text starting with = was saved as text, not as a formula.");
  return { parts: book.parts, expected: book.expected, changes, rows, notes };
}

const startsLikeFormula = ({ cells = [], add_rows: added = [] }) => [...cells.map((cell) => cell.value), ...added.flatMap((entry) => entry.rows.flat())]
  .some((value) => typeof value === "string" && value.startsWith("="));
