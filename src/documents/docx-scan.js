// Where the text of an existing Word document is, for the changes
// src/documents/docx-edit.js makes. A paragraph's text is spread over runs;
// each piece ("atom") is one <w:t>, tab or line break with its place in the
// XML. Content controls and table cells know their paragraphs. Nothing here
// changes anything.
import { bad } from "../ooxml-package.js";
import { walkXml, prefixOf } from "./xml-edit.js";

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math";
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
// Stands in a paragraph's text for what is not text (a picture, a field
// mark, a footnote number). XML cannot hold this character, so neither a
// document's text nor a text to find ever matches it.
export const OBJECT = "\uFFFF";

export const wordAttribute = (tag, name) => Object.values(tag.attributes).find((item) => item.uri === WORD && item.local === name);
const valueOf = (tag, name = "val") => wordAttribute(tag, name)?.value;
export const isOnValue = (value) => value === undefined || !["0", "false", "off", "none"].includes(value);

const TRACKED = new Set(["ins", "del", "moveFrom", "moveTo", "delText", "delInstrText", "cellIns", "cellDel", "cellMerge"]);
// Children of a run that show nothing and stay where they are.
const SILENT_IN_RUN = new Set(["rPr", "t", "lastRenderedPageBreak", "softHyphen", "commentReference", "annotationRef", "delText", "delInstrText"]);
const CHARACTERS = { tab: "\t", br: "\n", cr: "\n", noBreakHyphen: "\u2011" };
// Marks that come in pairs, perhaps with the other half in another paragraph.
const RANGE_MARK = /^(?:bookmark|commentRange|perm|customXml(?:Ins|Del|MoveFrom|MoveTo)Range|move(?:From|To)Range)(?:Start|End)$/;
// Where a content control in one of these stands: around rows, cells or text.
const PLACES = { tbl: "row", tr: "cell", tc: "block", txbxContent: "block" };
const CONTROL_TYPES = new Set(["text", "richText", "comboBox", "dropDownList", "date", "picture", "docPartObj", "docPartList", "group", "citation",
  "bibliography", "equation", "checkbox", "repeatingSection", "repeatingSectionItem"]);

export function scanWordPart(opened, part) {
  const xml = opened.read(part);
  const found = { part, prefix: "w:", paragraphs: [], controls: [], tables: [], unsureTables: false };
  // A complex field is written as separate runs: begin, code, separate,
  // result, end. It can span paragraphs.
  const fields = [];
  const inField = (context) => context.field || fields.some((field) => !/^\s*HYPERLINK\b/i.test(field.code));

  function openParagraph(context) {
    const paragraph = { atoms: [], tracked: context.tracked, row: context.row, copy: context.copy, properties: null, markRun: "", marks: false, section: false };
    found.paragraphs.push(paragraph);
    // Text in a box belongs to the box, not to what is around it.
    if (!context.paragraph) {
      context.cell?.paragraphs.push(paragraph);
      for (const control of context.controls) control.paragraphs.push(paragraph);
    }
    return paragraph;
  }
  function addAtom(context, atom) {
    const made = { controls: context.controls, around: context.around, run: context.run, field: inField(context), ...atom };
    context.paragraph.atoms.push(made);
    return made;
  }
  function openTable(context) {
    if (context.box) return null;
    // extract_document does not number a table it leaves out.
    if (context.alternate || context.tracked) found.unsureTables = true;
    if (context.table) { if (context.cell) context.cell.nested = true; return context.table; }
    const table = { rows: [] };
    found.tables.push(table);
    return table;
  }

  // Inside a run every child is text, silent, or an object.
  function inRun(tag, name, span, context) {
    if (name === "t") {
      // Spaces at the ends of a text only show when xml:space says so.
      const own = tag.attributes["xml:space"]?.value;
      return { atom: addAtom(context, { text: "", start: span.start, end: span.end, marked: own === "preserve", preserve: (own ?? context.space) === "preserve" }) };
    }
    if (name === "commentReference") context.paragraph.marks = true;
    if (Object.hasOwn(CHARACTERS, name) && !(name === "br" && !["textWrapping", undefined].includes(valueOf(tag, "type")))) {
      addAtom(context, { text: CHARACTERS[name], character: true, start: span.start, end: span.end });
    } else if (name === "fldChar") {
      const type = valueOf(tag, "fldCharType");
      if (type === "begin") fields.push({ code: "" });
      addAtom(context, { text: OBJECT, object: true, start: span.start, end: span.end });
      if (type === "end") fields.pop();
    } else if (name === "instrText") {
      return { code: fields.at(-1) };
    } else if (!SILENT_IN_RUN.has(name)) addAtom(context, { text: OBJECT, object: true, start: span.start, end: span.end });
    return {};
  }

  function controlProperty(tag, span, control) {
    const name = tag.local;
    if (name === "alias" || name === "tag") control[name === "tag" ? "tag" : "title"] = valueOf(tag);
    else if (name === "lock") control.locked = ["contentLocked", "sdtContentLocked"].includes(valueOf(tag));
    else if (name === "dataBinding") control.bound = true;
    else if (name === "showingPlcHdr") control.prompt = isOnValue(valueOf(tag)) ? span : null;
    else if (CONTROL_TYPES.has(name)) Object.assign(control, { type: name, typeTag: { tag, span }, oneLine: name === "text" && !(wordAttribute(tag, "multiLine") && isOnValue(valueOf(tag, "multiLine"))) });
  }

  walkXml(xml, {
    open(tag, span, stack) {
      const parent = stack.at(-1), name = tag.uri === WORD ? tag.local : "";
      if (!stack.length) {
        if (!["document", "hdr", "ftr", "footnotes", "endnotes"].includes(name)) bad();
        found.prefix = prefixOf(tag);
        return { name, context: { controls: [], around: [], place: "block", space: tag.attributes["xml:space"]?.value } };
      }
      const outer = parent.context, context = { ...outer, space: tag.attributes["xml:space"]?.value ?? outer.space };
      const frame = { name, tag, context };
      if (Object.hasOwn(PLACES, name)) context.place = PLACES[name];
      if (name === "tbl") for (const control of outer.controls) control.holdsTable = true;
      if (name === "txbxContent") Object.assign(context, { box: true, paragraph: null, run: null, cell: null, row: null, table: null, controls: [] });
      else if (tag.uri === MC && tag.local === "AlternateContent") {
        context.alternate = true;
        if (parent.name === "r") addAtom(outer, { text: OBJECT, object: true, start: span.start, end: span.end });
      }
      // The fallback repeats the content for older programs.
      else if (tag.uri === MC && tag.local === "Fallback") context.copy = true;
      else if (tag.uri === MATH && outer.paragraph) { if (tag.local === "oMath") addAtom(outer, { text: OBJECT, object: true, start: span.start, end: span.end }); }
      else if (name === "p") frame.paragraph = context.paragraph = openParagraph(outer);
      else if (name === "r" && outer.paragraph) frame.run = context.run = { properties: "", style: null };
      else if (parent.name === "r" && outer.run) Object.assign(frame, inRun(tag, name, span, outer));
      else if (name === "rStyle" && parent.name === "rPr" && parent.run) parent.run.style = { ...span, alone: true };
      else if (name === "fldSimple") context.field = !/^\s*HYPERLINK\b/i.test(valueOf(tag, "instr") ?? "");
      else if (name === "sectPr" && outer.paragraph) outer.paragraph.section = true;
      else if (RANGE_MARK.test(name) && outer.paragraph) outer.paragraph.marks = true;
      else if (name === "sdt") openControl(outer, frame);
      else if (parent.name === "sdtPr" && tag.local !== "rPr") controlProperty(tag, span, parent.control);
      else if (parent.control && parent.name === "sdt" && name === "sdtPr") frame.control = parent.control;
      else if (parent.control && parent.name === "sdt" && name === "sdtContent") {
        frame.control = parent.control;
        context.controls = [...outer.controls, parent.control];
        context.around = [...outer.around, parent.control];
      } else if (parent.name === "dropDownList" && name === "listItem") {
        parent.context.listOf?.push(valueOf(tag, "displayText") ?? valueOf(tag, "value") ?? "");
      } else if (name === "tbl") context.table = openTable(outer);
      else if (name === "tr" && outer.table && !outer.cell) context.row = openRow(outer.table);
      else if (name === "tc" && outer.row && !outer.cell) context.cell = openCell(outer);
      else if (name === "vMerge" && parent.name === "tcPr" && outer.cell) outer.cell.covered = valueOf(tag) !== "restart";
      if (name === "rPr" && parent.name === "r") frame.run = parent.run;
      if (parent.name === "sdtPr" && tag.local === "dropDownList") context.listOf = parent.control.items = [];
      noteTracked(name, outer, context, parent);
      return frame;
    },
    text(value, frame) {
      if (frame.atom) frame.atom.text += value;
      if (frame.code) frame.code.code += value;
    },
    close(frame, span, stack) {
      const { name, context } = frame, parent = stack.at(-1), whole = { start: frame.span?.start, openEnd: frame.span?.end, closeStart: span.start, end: span.end };
      if (frame.atom) frame.atom.end = span.end;
      if (name === "p") Object.assign(frame.paragraph, whole, { selfClosing: frame.selfClosing });
      if (name === "sdtContent" && frame.control) Object.assign(frame.control, { content: { ...whole, selfClosing: frame.selfClosing } });
      if (name === "rPr" && parent?.name === "r" && frame.run) {
        frame.run.properties = xml.slice(whole.start, whole.end);
        if (frame.run.style) frame.run.style.alone = xml.slice(whole.openEnd, whole.closeStart).trim() === xml.slice(frame.run.style.start, frame.run.style.end);
      }
      if (name === "pPr" && parent?.name === "p") context.paragraph.properties = whole;
      // The paragraph mark's formatting is what Word gives text typed into
      // an empty paragraph.
      if (name === "rPr" && parent?.name === "pPr" && context.paragraph) Object.assign(context.paragraph, { markRun: xml.slice(whole.start, whole.end), markRunStart: whole.start });
      if (name === "rPr" && parent?.control) Object.assign(parent.control, { runProperties: xml.slice(whole.openEnd, whole.closeStart), runPropertiesStart: whole.start });
    },
  }, opened.check, opened.label);
  return found;

  function openControl(outer, frame) {
    // around: every control this one is in, also through a text box.
    const control = { title: undefined, tag: undefined, type: null, around: outer.around, paragraphs: [], cells: [], runProperties: "", prompt: null, copy: outer.copy, row: outer.row,
      paragraph: outer.paragraph ?? null, level: outer.paragraph ? "run" : outer.place, holdsTable: false };
    for (const around of outer.controls) around.nested = true;
    if (outer.cell && !outer.box) outer.cell.controls.push(control);
    found.controls.push(control);
    frame.control = control;
  }
  function openRow(table) {
    const row = { cells: [], tracked: false };
    table.rows.push(row);
    return row;
  }
  function openCell(outer) {
    const cell = { paragraphs: [], controls: [], around: outer.around, nested: false, covered: false, row: outer.row };
    outer.row.cells.push(cell);
    for (const control of outer.controls) if (control.level === "cell") control.cells.push(cell);
    return cell;
  }
  // Tracked changes make a paragraph's text a proposal: what it says
  // depends on what the reader accepts.
  function noteTracked(name, outer, context, parent) {
    if (!TRACKED.has(name) && !name.endsWith("PrChange")) return;
    if (outer.paragraph) outer.paragraph.tracked = true;
    else if (parent.name === "trPr" || parent.name === "tcPr" || parent.name === "tblPrEx") { if (outer.row) outer.row.tracked = true; }
    else context.tracked = true;
  }
}

export const isTracked = (paragraph) => Boolean(paragraph.tracked || paragraph.row?.tracked);
export const textOf = (atoms) => atoms.map((atom) => atom.text).join("");

// How many characters at a text's two ends do not show.
export function hiddenEnds({ text, preserve, character, object }) {
  if (preserve || character || object) return [0, 0];
  const start = /^[ \t\r\n]*/.exec(text)[0].length;
  return [start, start === text.length ? 0 : /[ \t\r\n]*$/.exec(text)[0].length];
}
// The text as Word shows it.
export const shownText = (atoms) => atoms.map((atom) => { const [start, end] = hiddenEnds(atom); return atom.text.slice(start, atom.text.length - end); }).join("");
