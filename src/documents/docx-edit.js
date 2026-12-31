// Changes to an existing Word document: the text of placeholders, content
// controls and table cells. New text takes the formatting of the first run
// it replaces; every other run, mark and property stays. What a change could
// not respect (tracked changes, protection, fields, a picture in the way) is
// refused with the reason.
import { unsupportedCharacter, xmlText } from "./xml.js";
import { applyEdits, asOpeningTag, walkXml, withAttribute } from "./xml-edit.js";
import { relatedParts } from "./package-edit.js";
import { isOnValue, isTracked, scanWordPart, textOf, wordAttribute } from "./docx-scan.js";
import { MAX_ITEM_CHARS } from "../ooxml-package.js";

const MAX_CHANGES = 200;
const MAX_FIND_CHARS = 500;
const TRACKED = "has tracked changes, so its final text is not settled. Ask the user to accept or reject them in Word first.";

const refuse = (message) => { throw new Error(message); };
const quoted = (text) => JSON.stringify(text);
const listed = (names) => {
  const all = [...new Set(names)];
  return all.length ? all.slice(0, 20).map(quoted).join(", ") + (all.length > 20 ? ` and ${all.length - 20} more` : "") : "none";
};
const shown = (text) => (text ? quoted(text) : "(empty)");

// --- What is asked ---------------------------------------------------------------

const FIELDS = ["find", "control", "table", "row", "cell", "text"];

function readChange(entry, index) {
  const what = `replace[${index}]`;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) refuse(`${what} must be an object.`);
  const unknown = Object.keys(entry).find((key) => !FIELDS.includes(key));
  if (unknown) refuse(`${what} has an unknown field ${quoted(unknown).slice(0, 40)}; use ${FIELDS.join(", ")}.`);
  if (typeof entry.text !== "string") refuse(`${what} needs text: the new text ("" for none).`);
  const text = entry.text.replace(/\r\n?/g, "\n");
  const bad = unsupportedCharacter(text);
  if (bad) refuse(`${what} contains ${bad}, a control character a Word document cannot hold.`);
  if (text.length > MAX_ITEM_CHARS) refuse(`${what} is longer than ${MAX_ITEM_CHARS} characters.`);
  const inTable = ["table", "row", "cell"].filter((key) => entry[key] !== undefined);
  if (Number(entry.find !== undefined) + Number(entry.control !== undefined) + Number(inTable.length > 0) !== 1) {
    refuse(`${what} needs one of: find, control, or table with row and cell.`);
  }
  if (inTable.length) {
    if (inTable.length < 3 || inTable.some((key) => !Number.isSafeInteger(entry[key]) || entry[key] < 1)) refuse(`${what} needs table, row and cell as numbers from 1, as extract_document gives them.`);
    return { text, at: [entry.table, entry.row, entry.cell] };
  }
  const name = entry.find ?? entry.control;
  if (typeof name !== "string" || !name.trim() || name.length > MAX_FIND_CHARS) refuse(`${what} needs ${entry.find === undefined ? "control: the control's title or tag" : "find: the exact text"} (at most ${MAX_FIND_CHARS} characters).`);
  return entry.find === undefined ? { text, control: name } : { text, find: name.replace(/\r\n?/g, "\n") };
}

// --- Settings ----------------------------------------------------------------------

function checkSettings(opened) {
  let tracking = false;
  for (const part of relatedParts(opened, opened.main, "settings")) walkXml(opened.read(part), { open(tag, _span, stack) {
    if (stack.length !== 1) return;
    const on = (name) => isOnValue(wordAttribute(tag, name)?.value);
    if (tag.local === "trackRevisions") tracking = on("val");
    if (tag.local === "documentProtection" && wordAttribute(tag, "enforcement") && on("enforcement")) {
      refuse("The document is protected against changes, so nothing was changed. Ask the user to stop the protection in Word first.");
    }
    if (tag.local === "writeProtection" && ["hash", "hashValue"].some((name) => wordAttribute(tag, name))) {
      refuse("The document has a password to modify it, so nothing was changed. Ask the user for a copy without it.");
    }
  } }, opened.check, opened.label);
  return tracking;
}

// --- One part's changes ----------------------------------------------------------------

// New text as run content, between text kept from around it. A line break or
// a tab in new text is an element of its own; one in kept text was only the
// file's own layout, and stays.
function runContent(prefix, text, before = "", after = "") {
  const lines = text.split(/([\n\t])/).map((piece) => (piece === "\n" || piece === "\t" ? { mark: piece } : { text: xmlText(piece) }));
  const kept = (piece) => xmlText(piece).replace(/\r/g, "&#13;");
  lines[0].text = kept(before) + lines[0].text;
  lines.at(-1).text += kept(after);
  return lines.map(({ mark, text: piece }) => (mark ? `<${prefix}${mark === "\n" ? "br" : "tab"}/>`
    : piece && `<${prefix}t xml:space="preserve">${piece}</${prefix}t>`)).join("");
}

class PartChanges {
  constructor(opened, part) {
    Object.assign(this, { opened, scan: scanWordPart(opened, part), xml: opened.read(part), replaced: new Map(), edits: [], removed: new Set() });
  }

  // Replaces characters from..to of a paragraph, starting in atom `first`.
  replace(paragraph, { from, to, first, text }) {
    if (!this.replaced.has(paragraph)) this.replaced.set(paragraph, []);
    this.replaced.get(paragraph).push({ from, to, first, text });
  }

  // Puts text where a paragraph or a control has none yet.
  insert(at, text, properties) {
    const p = this.scan.prefix;
    if (text) this.edits.push({ ...at, text: `${at.before ?? ""}<${p}r>${properties}${runContent(p, text)}</${p}r>${at.after ?? ""}`, inserted: text });
  }

  // Swaps all the text of these atoms, which must hold nothing else.
  replaceAll(paragraph, atoms, text, where) {
    if (isTracked(paragraph)) refuse(`${where} ${TRACKED}`);
    if (atoms.some((atom) => atom.object || atom.field)) refuse(`${where} holds more than text (a picture, field, footnote or page break), which Gizmo would lose. Ask the user to change it in Word.`);
    const first = paragraph.atoms.indexOf(atoms[0]);
    const from = textOf(paragraph.atoms.slice(0, first)).length;
    this.replace(paragraph, { from, to: from + textOf(atoms).length, first, text });
  }

  // The whole text of a run of paragraphs: the first takes the new text, the
  // others go.
  replaceParagraphs(paragraphs, text, where) {
    const [first, ...others] = paragraphs;
    for (const paragraph of others) {
      if (isTracked(paragraph)) refuse(`${where} ${TRACKED}`);
      if (paragraph.marks || paragraph.section || paragraph.atoms.some((atom) => atom.object || atom.field)) {
        refuse(`${where} has several paragraphs with bookmarks, comments or other content between them. Use find to change part of the text.`);
      }
      this.removed.add(paragraph);
      this.edits.push({ start: paragraph.start, end: paragraph.end, text: "" });
    }
    if (first.atoms.length) this.replaceAll(first, first.atoms, text, where);
    else if (isTracked(first)) refuse(`${where} ${TRACKED}`);
    else if (first.selfClosing) {
      const p = this.scan.prefix;
      this.insert({ start: first.start, end: first.end, before: asOpeningTag(this.xml.slice(first.start, first.end)), after: `</${p}p>`, paragraph: first }, text, "");
    } else {
      const at = first.properties?.end ?? first.openEnd;
      this.insert({ start: at, end: at, paragraph: first }, text, first.markRun);
    }
  }

  // A control that shows its prompt ("Click here to enter text") is marked
  // so, and its text has the prompt's grey style. Neither fits real text.
  settlePrompt(control, runs) {
    if (!control.prompt || control.settled) return;
    control.settled = true;
    this.edits.push({ start: control.prompt.start, end: control.prompt.end, text: "" });
    for (const style of new Set(runs.map((run) => run?.style).filter(Boolean))) {
      this.edits.push({ start: style.start, end: style.end, text: style.alone ? control.runProperties : "" });
    }
  }

  // Each paragraph's new text, for the check of the result.
  textAfter(paragraph) {
    const { atoms } = paragraph, text = textOf(atoms);
    const inserted = this.edits.filter((edit) => edit.paragraph === paragraph && edit.inserted).map((edit) => {
      const from = textOf(atoms.filter((atom) => atom.start < edit.start)).length;
      return { from, to: from, text: edit.inserted, start: edit.start };
    });
    const replaced = this.sorted(paragraph).map((change) => ({ ...change, start: atoms[change.first].start }));
    let result = "", at = 0;
    for (const change of [...inserted, ...replaced].sort((a, b) => a.from - b.from || a.start - b.start)) {
      result += text.slice(at, change.from) + change.text;
      at = change.to;
    }
    return result + text.slice(at);
  }

  sorted(paragraph) {
    const changes = [...(this.replaced.get(paragraph) ?? [])].sort((a, b) => a.from - b.from || a.first - b.first);
    if (changes.some((change, index) => index && (change.from < changes[index - 1].to || change.first === changes[index - 1].first && change.from === changes[index - 1].from))) {
      refuse("Two of the changes touch the same text. Make them in separate calls.");
    }
    return changes;
  }

  atomEdits(paragraph) {
    const edits = [], p = this.scan.prefix;
    const changes = this.sorted(paragraph);
    let from = 0;
    for (const [index, atom] of paragraph.atoms.entries()) {
      const to = from + atom.text.length;
      const touching = changes.filter((change) => change.first === index || (change.first < index && change.to > from));
      let at = from, xml = "";
      for (const change of touching) {
        const starts = change.first === index, end = Math.min(change.to, to);
        const next = touching[touching.indexOf(change) + 1];
        const before = starts ? atom.text.slice(at - from, change.from - from) : "";
        xml += runContent(p, starts ? change.text : "", before, next ? "" : atom.text.slice(end - from));
        at = end;
      }
      if (touching.length) edits.push({ start: atom.start, end: atom.end, text: xml });
      from = to;
    }
    return edits;
  }

  result() {
    return applyEdits(this.xml, [...this.edits, ...[...this.replaced.keys()].flatMap((paragraph) => this.atomEdits(paragraph))]);
  }

  // Reads the part again: the same paragraphs, with the new text where it
  // was asked for and the old text everywhere else.
  verify(after) {
    const expected = this.scan.paragraphs.filter((paragraph) => !this.removed.has(paragraph)).map((paragraph) => this.textAfter(paragraph));
    const found = scanWordPart(after, this.scan.part).paragraphs.map((paragraph) => textOf(paragraph.atoms));
    return found.length === expected.length && found.every((text, index) => text === expected[index]);
  }
}

// --- Finding text --------------------------------------------------------------------------

const PLACEHOLDER = /\{\{[^{}\n]{1,60}\}\}|\$\{[^{}\n]{1,60}\}|<<[^<>\n]{1,60}>>|«[^»\n]{1,60}»|\[[^[\]\n]{2,60}\]/g;

function controlRefusal(control, where) {
  if (control.locked) return `${where} is locked against changes. Ask the user to unlock it in Word first.`;
  if (control.bound) return `${where} is filled from data stored with the document, so Word would put the old text back. Ask the user to change it in Word.`;
  return "";
}

function findText(parts, { find, text }) {
  let places = 0, inFields = 0;
  for (const part of parts) for (const paragraph of part.scan.paragraphs) {
    const { atoms } = paragraph, whole = textOf(atoms);
    for (let from = whole.indexOf(find); from !== -1; from = whole.indexOf(find, from + find.length)) {
      const to = from + find.length;
      let at = 0;
      const touched = atoms.filter((atom) => { const start = at; at += atom.text.length; return start < to && at > from; });
      if (touched.some((atom) => atom.field)) { inFields++; continue; }
      if (isTracked(paragraph)) refuse(`A paragraph with ${quoted(find)} ${TRACKED}`);
      const controls = [...new Set(touched.flatMap((atom) => atom.controls))];
      const refusal = controls.map((control) => controlRefusal(control, `The content control around ${quoted(find)}`)).find(Boolean);
      if (refusal) refuse(refusal);
      part.replace(paragraph, { from, to, first: atoms.indexOf(touched[0]), text });
      for (const control of controls) part.settlePrompt(control, touched.map((atom) => atom.run));
      if (!paragraph.copy) places++;
    }
  }
  if (!places) {
    if (inFields) refuse(`${quoted(find)} appears only in a field (such as a table of contents or a mail-merge field), which Word fills in itself.`);
    const placeholders = parts.flatMap((part) => part.scan.paragraphs.flatMap((paragraph) => textOf(paragraph.atoms).match(PLACEHOLDER) ?? []));
    refuse(`${quoted(find)} is not in the document's text. Its placeholders: ${listed(placeholders)}.`);
  }
  return { where: places === 1 ? "Text" : `Text, ${places} places`, old: quoted(find), new: shown(text), inFields };
}

// --- Content controls ----------------------------------------------------------------------------

const TEXT_CONTROLS = new Set([null, "text", "richText", "comboBox", "dropDownList", "date"]);

function fillControl(part, control, text, where) {
  const refusal = controlRefusal(control, where);
  if (refusal) refuse(refusal);
  if (!TEXT_CONTROLS.has(control.type)) refuse(`${where} is not a text control (${control.type}). Ask the user to change it in Word.`);
  if (control.level === "row" || control.nested || !control.content || control.cells.length > 1) refuse(`${where} holds other controls or table rows. Name the control inside it, or use find.`);
  if (control.type === "dropDownList" && !control.items.includes(text)) refuse(`${where} is a list of choices: ${listed(control.items)}. Use one of them.`);
  let old, runs;
  if (control.level === "run") {
    const atoms = control.paragraph.atoms.filter((atom) => atom.controls.includes(control));
    old = textOf(atoms);
    runs = atoms.map((atom) => atom.run);
    if (atoms.length) part.replaceAll(control.paragraph, atoms, text, where);
    else if (isTracked(control.paragraph)) refuse(`${where} ${TRACKED}`);
    else insertInControl(part, control, text);
  } else {
    const paragraphs = control.level === "cell" ? control.cells[0]?.paragraphs : control.paragraphs;
    if (!paragraphs?.length || control.cells[0]?.nested) refuse(`${where} has no text Gizmo can change.`);
    if (control.level === "block" && paragraphs.some((paragraph) => paragraph.row !== control.row)) refuse(`${where} holds a table. Name the cell instead.`);
    old = paragraphs.map((paragraph) => textOf(paragraph.atoms)).join("\n");
    runs = paragraphs[0].atoms.map((atom) => atom.run);
    part.replaceParagraphs(paragraphs, text, where);
  }
  part.settlePrompt(control, runs);
  // Details Word keeps beside the shown text, true only for the old text.
  const stale = { date: "fullDate", dropDownList: "lastValue", comboBox: "lastValue" }[control.type];
  const attribute = stale && wordAttribute(control.typeTag.tag, stale);
  if (attribute) {
    const { start, end } = control.typeTag.span;
    part.edits.push({ start, end, text: withAttribute(part.xml.slice(start, end), attribute.name, null) });
  }
  return old;
}

function insertInControl(part, control, text) {
  const { start, openEnd, end, selfClosing } = control.content, p = part.scan.prefix;
  const properties = control.runProperties ? `<${p}rPr>${control.runProperties}</${p}rPr>` : "";
  part.insert(selfClosing ? { start, end, before: asOpeningTag(part.xml.slice(start, end)), after: `</${p}sdtContent>`, paragraph: control.paragraph }
    : { start: openEnd, end: openEnd, paragraph: control.paragraph }, text, properties);
}

function fillControls(parts, { control: name, text }) {
  const where = `The content control ${quoted(name)}`;
  const found = parts.flatMap((part) => part.scan.controls.filter((control) => control.tag === name || control.title === name).map((control) => ({ part, control })));
  if (!found.length) {
    const names = parts.flatMap((part) => part.scan.controls.map((control) => control.title || control.tag).filter(Boolean));
    refuse(`The document has no content control with the title or tag ${quoted(name)}. Its controls: ${listed(names)}.`);
  }
  const old = found.map(({ part, control }) => ({ copy: control.copy, text: fillControl(part, control, text, where) })).filter((item) => !item.copy);
  return { where: `Control ${quoted(name)}${old.length > 1 ? `, ${old.length} places` : ""}`, old: [...new Set(old.map((item) => shown(item.text)))].join("; "), new: shown(text) };
}

// --- Table cells ------------------------------------------------------------------------------------

function fillCell(part, { at: [table, row, cell], text }) {
  const where = `Table ${table}, row ${row}, cell ${cell}`, { tables, unsureTables } = part.scan;
  if (unsureTables) refuse("The document has a table inside other content, so table numbers are not certain. Use find instead.");
  const rows = tables[table - 1]?.rows ?? refuse(`The document has ${tables.length} table${tables.length === 1 ? "" : "s"}; there is no table ${table}.`);
  const cells = rows[row - 1]?.cells ?? refuse(`Table ${table} has ${rows.length} rows; there is no row ${row}.`);
  const found = cells[cell - 1] ?? refuse(`Row ${row} of table ${table} has ${cells.length} cells; there is no cell ${cell}.`);
  if (found.covered) refuse(`${where} is covered by the merged cell above it.`);
  if (found.nested) refuse(`${where} holds another table. Use find to change its text.`);
  if (found.controls.length) refuse(`${where} holds a content control (${listed(found.controls.map((control) => control.title || control.tag || "unnamed"))}). Pass control instead.`);
  if (!found.paragraphs.length) refuse(`${where} has no text Gizmo can change.`);
  const old = found.paragraphs.map((paragraph) => textOf(paragraph.atoms)).join("\n");
  part.replaceParagraphs(found.paragraphs, text, where);
  return { where, old: shown(old), new: shown(text) };
}

// --- The whole change ----------------------------------------------------------------------------------

const TEXT_PARTS = ["header", "footer", "footnotes", "endnotes"];

// { parts, changes, notes, verify } for the document in `opened`
// (openPackage, src/documents/package-edit.js). Every change is matched
// against the document as it was, so new text is never searched.
export function editWordDocument(opened, { replace }) {
  if (!Array.isArray(replace) || !replace.length) refuse("Pass replace: what to change in the document.");
  if (replace.length > MAX_CHANGES) refuse(`replace lists more than ${MAX_CHANGES} changes; split them.`);
  const wanted = replace.map(readChange);
  const tracking = checkSettings(opened);
  const names = [opened.main, ...TEXT_PARTS.flatMap((type) => relatedParts(opened, opened.main, type))];
  const parts = [...new Set(names)].map((name) => new PartChanges(opened, name));
  const done = wanted.map((change) => (change.find !== undefined ? findText(parts, change) : change.control !== undefined ? fillControls(parts, change) : fillCell(parts[0], change)));
  const changed = parts.filter((part) => part.edits.length || part.replaced.size);
  const notes = [];
  if (done.some((change) => change.inFields)) notes.push("The old text also stands in a field, such as a table of contents. Word updates it: select everything and press F9.");
  if (tracking) notes.push("The document tracks changes, but this change is not marked as one.");
  return { parts: new Map(changed.map((part) => [part.scan.part, part.result()])), notes,
    changes: done.map(({ where, old, new: now }) => ({ where, old, new: now })),
    verify: (after) => changed.every((part) => part.verify(after)) };
}
