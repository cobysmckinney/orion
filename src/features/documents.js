// Feature module: write_document saves a Word (.docx) or Excel (.xlsx) file
// that Gizmo builds itself (src/documents/), so a report or a sheet reaches
// the user as the file they would forward, without Office or a script.
//
// It follows the same rules as edit_file: the destination must not be one of
// Gizmo's protected paths (also through a link), an existing file is
// replaced only with overwrite: true, a hard-linked file never, and the call
// follows the approval rules, with the destination and an outline of
// the document in the approval. Before anything is written, the document is
// read back with the strict readers extract_document uses; a file they would
// refuse or read differently is never saved.
//
// edit_document changes part of an existing file and keeps the rest
// (src/documents/edit.js), under the same rules. It saves to a path of its
// own; the original is replaced only with overwrite: true. The approval
// lists each change with the old and the new text.
import { lstatSync, readFileSync, existsSync, statSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canonicalPath, resolveAbsPath, describeProtection, isPrivateConfigFile } from "../paths.js";
import { fileRevision } from "../file-writes.js";
import { createWorkerQueue } from "../worker-queue.js";
import { destinationRefusal, rememberDestination, replaceableFile, writeDocumentBytes, writeFailureMessage } from "../file-destination.js";
import { parseDocx } from "../docx-extraction.js";
import { MAX_ITEMS, MAX_ITEM_CHARS } from "../ooxml-package.js";
import { parseXlsx } from "../xlsx-extraction.js";
import { buildDocx, expectedTexts } from "../documents/docx-writer.js";
import { buildXlsx, normalizeSheets, expectedCells } from "../documents/xlsx-writer.js";
import { runsText } from "../documents/markdown.js";
import { unsupportedCharacter } from "../documents/xml.js";
import { editDocument } from "../documents/edit.js";
import { isEditableFormat, isWordFormat } from "../documents/package-edit.js";
import { MAX_DOCUMENT_BYTES } from "../constants.js";
import { plainLine } from "../approval-wording.js";
import { offerArtifact } from "../artifacts/store.js";
import { previewResult } from "../artifacts/host.js";

const TOOL = "write_document";
const EDIT_TOOL = "edit_document";
const FORMATS = { ".docx": "docx", ".xlsx": "xlsx" };
const FORMAT_NAMES = { docx: "a Word document", xlsx: "an Excel workbook" };
const MAX_MARKDOWN_CHARS = 1_000_000;
// The DOCX reader's limits: paragraphs with text, and characters in one.
const MAX_PARAGRAPHS = MAX_ITEMS;
const MAX_PARAGRAPH_CHARS = MAX_ITEM_CHARS;
const READ_BACK_MS = 10_000;
const workbook = createWorkerQueue(new URL("../documents/xlsx-worker.js", import.meta.url),
  { label: "Workbook preparation", timeoutMs: READ_BACK_MS, scoped: false });
const changeDocument = createWorkerQueue(new URL("../documents/xlsx-worker.js", import.meta.url),
  { label: "Changing the document", timeoutMs: 20_000, scoped: false });
const MAX_OUTLINE_HEADINGS = 30;
const MAX_PREVIEW_CELLS = 8;

const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

function docxContent(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) throw new Error("A .docx needs markdown: the document's text in Markdown.");
  if (markdown.length > MAX_MARKDOWN_CHARS) throw new Error(`markdown is longer than ${MAX_MARKDOWN_CHARS} characters; split the document.`);
  const bad = unsupportedCharacter(markdown.replace(/\r/g, ""));
  if (bad) throw new Error(`markdown contains ${bad}, a control character a Word document cannot hold.`);
  // A line longer than a paragraph may be is refused before it is parsed.
  if (markdown.split("\n").some((line) => line.length > MAX_PARAGRAPH_CHARS)) {
    throw new Error(`A paragraph is longer than ${MAX_PARAGRAPH_CHARS} characters; split it.`);
  }
  const { bytes, blocks } = buildDocx(markdown);
  const texts = expectedTexts(blocks);
  if (texts.length > MAX_PARAGRAPHS) throw new Error(`The document has more than ${MAX_PARAGRAPHS} paragraphs; split it into several files.`);
  if (texts.some((text) => text.length > MAX_PARAGRAPH_CHARS)) throw new Error(`A paragraph is longer than ${MAX_PARAGRAPH_CHARS} characters; split it.`);
  return { bytes, outline: docxOutline(blocks, texts), readBack: (check) => readBackDocx(bytes, texts, check) };
}

// The worker only deals in workbook content. The host keeps the approval,
// destination and exact bytes to publish. Never clone the 10,000-cell parse
// tree back to the host, or depend on the worker surviving an approval wait.
// edit: a change to an existing file (edit_document) instead.
const asBuffer = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
export function workbookJob({ sheets, bytes, edit }, check) {
  if (edit) return editDocument({ ...edit, bytes: asBuffer(edit.bytes) }, check);
  const normalized = normalizeSheets(sheets);
  if (!bytes) return { bytes: buildXlsx(normalized), outline: xlsxOutline(normalized) };
  return readBackXlsx(asBuffer(bytes), expectedCells(normalized), check);
}

function docxOutline(blocks, texts) {
  const count = (type) => blocks.filter((block) => block.type === type).length;
  const words = texts.join(" ").split(/\s+/).filter(Boolean).length;
  const headings = blocks.filter((block) => block.type === "heading");
  const lines = [`Word document: ${count("paragraph")} paragraphs, ${headings.length} headings, ${count("item")} list items, ` +
    `${count("table")} tables, about ${words} words.`];
  if (headings.length) {
    lines.push("Outline:", ...headings.slice(0, MAX_OUTLINE_HEADINGS).map((block) =>
      `${"  ".repeat(block.level)}${clip(block.lines.map(runsText).join(" "), 100) || "(empty heading)"}`));
    if (headings.length > MAX_OUTLINE_HEADINGS) lines.push(`  … and ${headings.length - MAX_OUTLINE_HEADINGS} more headings`);
  } else if (texts.length) lines.push(`Starts with: ${clip(texts[0].replace(/\s+/g, " "), 160)}`);
  return lines.join("\n");
}

const previewCell = (cell) => (!cell ? "" : clip(String(cell.value).replace(/\s+/g, " "), 24));

function xlsxOutline(sheets) {
  const lines = [];
  let cellCount = 0;
  for (const sheet of sheets) {
    let columns = 0;
    for (const row of sheet.rows) {
      columns = Math.max(columns, row.length);
      for (const cell of row) if (cell) cellCount++;
    }
    const first = sheet.rows[0] ?? [];
    const preview = first.slice(0, MAX_PREVIEW_CELLS).map(previewCell).join(" | ") + (first.length > MAX_PREVIEW_CELLS ? " | …" : "");
    lines.push(`- ${sheet.name}: ${sheet.rows.length} rows × ${columns} columns` +
      (preview.replace(/[ |]/g, "") ? `; ${sheet.header ? "header" : "first row"}: ${preview}` : ""));
  }
  return [`Excel workbook: ${sheets.length} sheet${sheets.length === 1 ? "" : "s"}, ${cellCount} filled cells.`, ...lines].join("\n");
}

const NOT_READ_BACK = "Gizmo's own reader did not read the document back as it was written, so nothing was saved. This is a fault in Gizmo; " +
  "simplify the content (plain paragraphs and tables) and try again.";

function readBackDocx(bytes, texts, check) {
  const parsed = parseDocx(bytes, check);
  const read = parsed.items.map((item) => item.text);
  if (!parsed.complete || read.length !== texts.length || read.some((text, index) => text !== texts[index])) throw new Error(NOT_READ_BACK);
  return { paragraphs: read.length };
}

function readBackXlsx(bytes, cells, check) {
  const parsed = parseXlsx(bytes, check);
  const same = (item, index) => {
    const cell = cells[index];
    return item.sheet === cell.sheet && item.address === cell.address && item.kind === cell.kind && item.value === cell.value;
  };
  if (!parsed.complete || parsed.items.length !== cells.length || !parsed.items.every(same)) throw new Error(NOT_READ_BACK);
  return { cells: cells.length };
}

// What is at the destination now: null, or where and how to replace it.
function existingTarget(path, format, overwrite) {
  let entry;
  try { entry = lstatSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!entry) {
    if (!existsSync(dirname(path))) throw new Error(`The folder ${dirname(path)} does not exist. Create it with make_directory first.`);
    return null;
  }
  if (!overwrite) throw new Error(`${path} already exists. Pass overwrite: true only if the user asked to replace it; otherwise choose another name.`);
  return replaceableFile(path, { protectionOf: describeProtection, isKind: (writePath) => extname(writePath).toLowerCase() === `.${format}`,
    extension: `.${format}`, refuse: (message) => { throw new Error(message); } });
}

// Recheck the destination without rebuilding the document.
function plan(args = {}) {
  if (typeof args.path !== "string" || !args.path.trim()) throw new Error(`${TOOL} needs a path ending in .docx or .xlsx.`);
  const path = resolveAbsPath(args.path);
  const format = FORMATS[extname(path).toLowerCase()];
  if (!format) throw new Error("path must end in .docx (Word) or .xlsx (Excel); the extension chooses the format.");
  if (format === "docx" && args.sheets !== undefined) throw new Error("A .docx takes markdown, not sheets.");
  if (format === "xlsx" && args.markdown !== undefined) throw new Error("An .xlsx takes sheets, not markdown.");
  if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") throw new Error("overwrite must be true or false.");
  const protection = describeProtection(path);
  if (protection) throw new Error(protection);
  const existing = existingTarget(path, format, args.overwrite === true);
  return { path, format, existing };
}

// ownToolArgs gives all three stages the same object. Concurrent approvals
// keep their own bytes without stringifying every cell on the host.
const prepared = new WeakMap();
function preparedContent(args) {
  const entry = prepared.get(args);
  return entry && entry.markdown === args.markdown && entry.sheets === args.sheets ? entry.content : null;
}

function buildContent(format, args, signal) {
  return format === "docx" ? docxContent(args.markdown) : workbook({ sheets: args.sheets }, signal);
}

// A call that would be refused is refused before anyone is asked.
async function preflight(args = {}, { signal } = {}) {
  prepared.delete(args);
  try {
    const { format } = plan(args);
    const { markdown, sheets } = args;
    const content = await buildContent(format, args, signal);
    prepared.set(args, { markdown, sheets, content });
    return null;
  } catch (error) { return { blocked: true, message: `Not executed: ${error.message}`, errors: [], diagnostic: "write_document_refused" }; }
}

const destination = ({ path, existing }) => existing ?? { writePath: path, previous: null };

function approvalDetail(args = {}) {
  rememberDestination(args, null);
  const { path, format, existing } = plan(args);
  // Dispatch has already prepared the document. A standalone request for
  // approval text can still get an outline without compressing a workbook.
  const outline = preparedContent(args)?.outline ?? (format === "docx" ? docxContent(args.markdown).outline
    : xlsxOutline(normalizeSheets(args.sheets)));
  rememberDestination(args, destination({ path, existing }));
  return { approval_text: `Save ${FORMAT_NAMES[format]} to ${path}${existing ? " (replaces the existing file)" : ""}.\n\n${outline}`,
    effect: saveEffect(path, format, existing) };
}

// The approval's plain words: which file is created or replaced, and where.
function saveEffect(path, format, existing) {
  const name = `"${basename(path)}"`;
  return existing
    ? { kind: "save_document", what: `Replace ${name} with ${FORMAT_NAMES[format]}`, where: dirname(path),
      undo: "Not by Gizmo: the file's previous content is replaced", undoable: "no" }
    : { kind: "save_document", what: `Create ${FORMAT_NAMES[format]}, ${name}`, where: dirname(path), undo: "Can be undone: delete the file", undoable: "yes" };
}

function writeFailure(error, path, replacing) {
  return writeFailureMessage(error, { path, replacing,
    busy: `Could not replace ${path}: it may be open in Word or Excel. Ask the user to close it, then try again.` });
}

function recheckDestination(args, originalPath, previous) {
  // The approval is keyed by the original args, never a worker's copy.
  // Even a save that needed no prompt must keep its original destination.
  const current = destination(plan(args));
  const refusal = destinationRefusal(args, current);
  if (refusal) throw new Error(refusal);
  if (canonicalPath(current.writePath) !== originalPath || !isDeepStrictEqual(current.previous, previous)) {
    throw new Error("The destination changed while the workbook was being checked. Nothing was saved.");
  }
}

// Writes the file and looks at what is on the disk: { sha256 }, or an error
// result.
async function saveChecked({ target, path, bytes, previous, replacing, signal, sharedAs }) {
  try { await writeDocumentBytes(target, bytes, previous, signal, sharedAs); }
  catch (error) {
    if (signal?.aborted) throw error;
    return { path, error: writeFailure(error, path, replacing) };
  }
  const sha256 = fileRevision(bytes);
  let onDisk = "";
  try { onDisk = fileRevision(readFileSync(target)); } catch { /* reported below */ }
  if (onDisk === sha256) return { sha256 };
  return { path, error: "The document was written, but the file on disk is not what was written. Check it with extract_document.", outcome_unknown: true };
}

// A workbook opens beside the chat, in the desktop app's Artifacts panel.
async function showSaved(context, { target, bytes, sha256 }) {
  const offered = offerArtifact(context.featureStates, { path: target, bytes: bytes.length, revision: sha256 });
  const { note = "", ...fields } = offered ? await previewResult(offered.preview, offered, context) : {};
  return { fields, note };
}

async function writeDocument(args = {}, context = {}) {
  const content = preparedContent(args);
  prepared.delete(args);
  let planned;
  try { planned = plan(args); } catch (error) { return { path: args.path, error: error.message }; }
  const { path, format, existing } = planned;
  const refusal = destinationRefusal(args, destination(planned));
  if (refusal) return { path, error: refusal, not_executed: true };
  const deadline = Date.now() + READ_BACK_MS;
  const check = () => {
    if (context.signal?.aborted) throw new Error("Cancelled before the document was saved.");
    if (Date.now() > deadline) throw new Error("Reading the document back took too long; nothing was saved.");
  };
  const { writePath: target, previous } = destination(planned);
  let bytes, readBack;
  try {
    check();
    const original = format === "xlsx" && canonicalPath(target);
    const built = content ?? await buildContent(format, args, context.signal);
    bytes = built.bytes;
    if (format === "xlsx") {
      readBack = await workbook({ sheets: args.sheets, bytes }, context.signal);
      check();
      recheckDestination(args, original, previous);
    } else readBack = built.readBack(check);
    check();
  } catch (error) { return { path, error: error.message, not_executed: true }; }
  const saved = await saveChecked({ target, path, bytes, previous, replacing: Boolean(existing), signal: context.signal });
  if (saved.error) return saved;
  const { sha256 } = saved;
  const { fields: preview, note } = await showSaved(context, { target, bytes, sha256 });
  return { action: existing ? "document_replaced" : "document_created", path, format, bytes_written: bytes.length, sha256,
    read_back: { ...readBack, same_text: true }, ...preview,
    note: "Gizmo's own reader read the file back with the same text. Formatting was not checked in Word or Excel." + (note ? ` ${note}` : "") };
}

// --- edit_document ------------------------------------------------------------

const CHANGE_FIELDS = ["cells", "add_rows", "replace_formulas", "replace"];
const MAX_REVIEW_CHARS = 60_000;
const MAX_LINE_CHARS = 1_000;
const MAX_RESULT_CHANGES = 40;
const MAX_RESULT_CHARS = 200;

const pickChanges = (args) => Object.fromEntries(CHANGE_FIELDS.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));

function planEdit(args = {}) {
  for (const key of ["path", "destination"]) {
    if (typeof args[key] !== "string" || !args[key].trim()) throw new Error(`${EDIT_TOOL} needs ${key}.`);
  }
  for (const key of ["overwrite", "replace_formulas"]) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") throw new Error(`${key} must be true or false.`);
  }
  const source = resolveAbsPath(args.path), path = resolveAbsPath(args.destination);
  const format = extname(source).toLowerCase().slice(1);
  if (!isEditableFormat(format)) throw new Error("path must be an existing .docx, .docm, .xlsx or .xlsm file.");
  if (extname(path).toLowerCase() !== `.${format}`) throw new Error(`destination must end in .${format} like the original.`);
  const word = isWordFormat(format), wrong = (word ? ["cells", "add_rows", "replace_formulas"] : ["replace"]).find((key) => args[key] !== undefined);
  if (wrong) throw new Error(word ? `A Word document takes replace, not ${wrong}.` : "An Excel workbook takes cells and add_rows, not replace.");
  if (isPrivateConfigFile(source)) throw new Error("Gizmo private configuration is not exposed to the model.");
  const protection = describeProtection(path);
  if (protection) throw new Error(protection);
  const original = canonicalPath(source) === canonicalPath(path);
  if (original && !args.overwrite) {
    throw new Error("destination is the original file. Choose a new name, or pass overwrite: true only if the user asked to change the original itself.");
  }
  return { source, path, format, original, existing: existingTarget(path, format, args.overwrite === true) };
}

function readOriginal(source) {
  const stats = statSync(source, { throwIfNoEntry: false });
  if (!stats) throw new Error(`${source} does not exist.`);
  if (!stats.isFile()) throw new Error(`${source} is not a regular file.`);
  if (stats.size > MAX_DOCUMENT_BYTES) throw new Error(`The file is larger than ${MAX_DOCUMENT_BYTES / 1_000_000} MB, more than Gizmo changes.`);
  const bytes = readFileSync(source);
  if (bytes.length > MAX_DOCUMENT_BYTES) throw new Error("The file changed while it was read. Try again.");
  return { bytes, mode: stats.mode };
}

// The changed file, built once for the checks, the approval and the save.
// revision: the original it was built from.
const preparedEdits = new WeakMap();
async function buildEdit(args, signal) {
  const { source, format } = planEdit(args);
  const { bytes } = readOriginal(source), revision = fileRevision(bytes);
  const content = await changeDocument({ edit: { bytes, format, request: pickChanges(args) } }, signal);
  return { ...content, revision, request: pickChanges(args) };
}
function preparedEdit(args) {
  const content = preparedEdits.get(args);
  return content && isDeepStrictEqual(content.request, pickChanges(args)) ? content : null;
}

async function preflightEdit(args = {}, { signal } = {}) {
  preparedEdits.delete(args);
  try {
    preparedEdits.set(args, await buildEdit(args, signal));
    return null;
  } catch (error) { return { blocked: true, message: `Not executed: ${error.message}`, errors: [], diagnostic: "edit_document_refused" }; }
}

// Every change with what was there and what comes. The text is the file's or
// the model's: it is shown on one line, without characters that hide or
// reorder it. It is built in the main process, so it reads no more of the
// text than it can show.
function editReview({ changes, rows, notes }) {
  const line = (text) => plainLine(text.length > 4 * MAX_LINE_CHARS ? `${text.slice(0, 4 * MAX_LINE_CHARS)}…` : text, MAX_LINE_CHARS);
  function* lines() {
    for (const { where, old, new: now } of changes) yield* [line(where), `- ${line(old)}`, `+ ${line(now)}`, ""];
    for (const { where, after, rows: added } of rows) {
      yield `${line(where)}: ${added.length} new row${added.length === 1 ? "" : "s"}, ${line(after)}`;
      for (const row of added) yield `+ ${line(row)}`;
      yield "";
    }
  }
  const shown = [];
  let length = 0;
  for (const text of lines()) {
    length += text.length + 1;
    if (length > MAX_REVIEW_CHARS) { shown.push("… the rest of the changes does not fit here.", ""); break; }
    shown.push(text);
  }
  return [...shown, ...notes.map(line)].join("\n").trimEnd();
}

async function editApproval(args = {}, { signal } = {}) {
  rememberDestination(args, null);
  const planned = planEdit(args), { source, path, format, original, existing } = planned;
  let content = preparedEdit(args);
  if (!content) preparedEdits.set(args, content = await buildEdit(args, signal));
  rememberDestination(args, destination(planned));
  const saved = original ? `Changes ${source} itself.` : `Saves a changed copy of ${source} to ${path}${existing ? " (replaces the file there)" : ""}. The original stays as it is.`;
  return { approval_text: `${saved} Everything not listed here is kept.\n\n${editReview(content)}`, effect: editEffect(planned, format) };
}

function editEffect({ source, path, original, existing }, format) {
  const kind = "save_document", where = dirname(path), name = `"${basename(path)}"`;
  const what = original ? `Change part of ${name}` : `${existing ? "Replace" : "Save"} ${name} ${existing ? "with" : "as"} a changed copy of "${basename(source)}"`;
  return existing ? { kind, what, where, undo: `Not by Gizmo: the ${isWordFormat(format) ? "document" : "workbook"}'s previous content is replaced`, undoable: "no" }
    : { kind, what, where, undo: "Can be undone: delete the new file", undoable: "yes" };
}

// The changes for the model, short: it asked for them, and needs what was
// there before to notice a wrong cell.
function editSummary({ changes, rows }) {
  const cut = (text) => clip(text, MAX_RESULT_CHARS);
  return { changes: changes.slice(0, MAX_RESULT_CHANGES).map(({ where, old, new: now }) => ({ where, old: cut(old), new: cut(now) })),
    ...(changes.length > MAX_RESULT_CHANGES && { more_changes: changes.length - MAX_RESULT_CHANGES }),
    ...(rows.length && { rows_added: rows.map(({ where, after, rows: added }) => ({ where, after: cut(after), count: added.length })) }) };
}

async function editDocumentTool(args = {}, context = {}) {
  let content = preparedEdit(args);
  preparedEdits.delete(args);
  let planned, sharedAs;
  const refused = (error) => ({ path: args.destination, error, not_executed: true });
  try {
    planned = planEdit(args);
    content ??= await buildEdit(args, context.signal);
    const original = readOriginal(planned.source);
    sharedAs = original.mode;
    if (fileRevision(original.bytes) !== content.revision) throw new Error("The original changed since the change was prepared. Read it again. Nothing was saved.");
    if (context.signal?.aborted) throw new Error("Cancelled before the document was saved.");
    // Building it can take a while. Look at the destination again.
    const now = planEdit(args);
    if (!isDeepStrictEqual(destination(now), destination(planned))) throw new Error("The destination changed while the change was being prepared. Nothing was saved.");
  } catch (error) { return refused(error.message); }
  const { source, path, format, existing } = planned;
  const refusal = destinationRefusal(args, destination(planned));
  if (refusal) return refused(refusal);
  const bytes = asBuffer(content.bytes), { writePath: target, previous } = destination(planned);
  const saved = await saveChecked({ target, path, bytes, previous, replacing: Boolean(existing), signal: context.signal, sharedAs });
  if (saved.error) return saved;
  const preview = await showSaved(context, { target, bytes, sha256: saved.sha256 });
  return { action: existing ? "document_edited" : "document_edited_copy", path, source, format, bytes_written: bytes.length, sha256: saved.sha256,
    read_back: { same_text: true }, ...editSummary(content), ...preview.fields,
    note: ["Read back: the changes are in the file and everything else is as it was. It was not opened in Word or Excel.", ...content.notes, preview.note].filter(Boolean).join(" ") };
}

const definition = {
  type: "function",
  function: {
    name: TOOL,
    description: "Save a Word (.docx) or Excel (.xlsx) file; the path's extension picks the format. .docx: pass markdown " +
      "(# headings, paragraphs, **bold**, *italic*, `code`, [links](https://...), - and 1. lists nested by indenting, " +
      "| pipe | tables |, > quotes, ``` code blocks, ---); a single newline is a line break. .xlsx: pass sheets; " +
      "numbers and booleans stay numbers and booleans, strings stay text (IDs such as 00123 keep their zeros), null is " +
      "an empty cell; no formulas. Never replaces a file unless overwrite is true. The file is read back with " +
      "extract_document's reader before it is saved. To change part of an existing file use edit_document.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Destination ending in .docx or .xlsx." },
        markdown: { type: "string", description: ".docx only: the document in Markdown." },
        // Cells mix types, which the host's schema subset cannot say; the
        // writer checks every sheet, row and cell itself.
        sheets: {
          type: "array", minItems: 1, maxItems: 32,
          description: ".xlsx only: the workbook's sheets in order, each {name, rows, header}. name: at most 31 characters. " +
            "rows: an array of rows, each an array of cells (string, number, boolean or null). header: true bolds and freezes the first row.",
          items: { type: "object" },
        },
        overwrite: { type: "boolean", description: "Replace an existing file. Only when the user asked to replace it." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  approvalDetail,
};

const editDefinition = {
  type: "function",
  function: {
    name: EDIT_TOOL,
    description: "Change part of an existing Word (.docx, .docm) or Excel (.xlsx, .xlsm) file and keep the rest: styles, formulas, charts, " +
      "headers, macros. Read it with extract_document first. Excel takes cells and add_rows; Word takes replace. All changes are made or none. " +
      "It never writes formulas: text starting with = stays text.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The existing file." },
        destination: { type: "string", description: "Where to save the changed copy, with the same extension." },
        cells: {
          type: "array", maxItems: 500, items: { type: "object" },
          description: "Excel: each {sheet, cell, value}. cell: \"B4\" or a name defined in the workbook. value: string, number, boolean, " +
            "null to empty it, or \"2026-12-30\" in a cell formatted as a date.",
        },
        add_rows: {
          type: "array", items: { type: "object" },
          description: "Excel: each {table, rows}, or {sheet, rows} for a sheet without a table. rows: arrays of values from the first column; " +
            "null where the table has a formula.",
        },
        replace_formulas: { type: "boolean", description: "Allow a value to replace a formula. Only when the user wants that." },
        replace: {
          type: "array", maxItems: 200, items: { type: "object" },
          description: "Word: each {text} with one of: find (exact text, replaced everywhere, such as \"{{Client}}\"), control (a content " +
            "control's title or tag), or table, row and cell (numbers from extract_document).",
        },
        overwrite: { type: "boolean", description: "Replace the file at destination, which may be path itself. Only when the user asked for it." },
      },
      required: ["path", "destination"],
      additionalProperties: false,
    },
  },
  approvalDetail: editApproval,
};

// Turns that name a Word or Excel file load the tool with the turn.
const OFFICE_FILE_CUE = /\b(?:docx|xlsx|docm|xlsm|word (?:document|doc|file)s?|excel|spreadsheets?|workbooks?)\b/i;

export default {
  name: "documents",
  group: {
    id: "documents",
    title: "Office files",
    summary: "Load to save a .docx or .xlsx or change part of one.",
  },
  definitions: [definition, editDefinition],
  handlers: { [TOOL]: writeDocument, [EDIT_TOOL]: editDocumentTool },
  // How its steps read (src/tool-presentation.js).
  present: { [TOOL]: { label: "Saving document" }, [EDIT_TOOL]: { label: "Changing document" } },
  preflight: { [TOOL]: preflight, [EDIT_TOOL]: preflightEdit },
  requiredGroups: (_state, turn) => (OFFICE_FILE_CUE.test(turn?.userText ?? "") ? ["documents"] : []),
};
