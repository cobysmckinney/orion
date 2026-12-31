// Changes to an existing Word document: the text of placeholders, content
// controls and table cells. New text takes the formatting of the first run
// it replaces; every other run, mark and property stays. What a change could
// not respect (tracked changes, protection, fields, a picture in the way) is
// refused with the reason.
import { unsupportedCharacter, xmlText } from "./xml.js";
import { applyEdits, asOpeningTag, walkXml, withAttribute } from "./xml-edit.js";
import { relatedParts } from "./package-edit.js";
import { hiddenEnds, isOnValue, isTracked, OBJECT, scanWordPart, shownText, textOf, wordAttribute } from "./docx-scan.js";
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
  const badName = unsupportedCharacter(name);
  if (badName) refuse(`${what} looks for ${badName}, a character no Word document holds.`);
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

// Run content as pieces: a mark (a line break or a tab, elements of their
// own in new text) or a text, and whether that needs xml:space="preserve".
// segments: new text ({ text }) and what is kept of `atom` around it ({ text,
// from, to }, its place in the atom's text). A line break in
// kept text was only the file's own layout, and stays. Spaces at the ends of
// the old text that never showed must not show now.
function piecesOf(segments, atom = null) {
  const pieces = [{ text: "" }];
  for (const { text, to } of segments) {
    if (to !== undefined) pieces.at(-1).text += text;
    else for (const part of text.split(/([\n\t])/)) {
      if (part === "\n" || part === "\t") pieces.push({ mark: part === "\n" ? "br" : "tab" }, { text: "" });
      else pieces.at(-1).text += part;
    }
  }
  const [start, end] = atom ? hiddenEnds(atom) : [0, 0], first = segments[0], last = segments.at(-1);
  const hiddenStart = first?.to === undefined ? 0 : Math.min(Math.max(start - first.from, 0), first.text.length);
  const hiddenEnd = last?.to === undefined ? 0 : Math.min(Math.max(last.to - (atom.text.length - end), 0), last.text.length);
  return pieces.flatMap((piece, index) => {
    if (piece.mark) return [piece];
    const shows = piece.text.slice(index ? 0 : hiddenStart, piece.text.length - (index === pieces.length - 1 ? hiddenEnd : 0));
    if (!shows) return [];
    const edge = /^[ \t\r\n]|[ \t\r\n]$/.test(shows);
    return [{ text: edge ? shows : piece.text, preserve: edge || Boolean(atom?.marked) }];
  });
}

const runContent = (prefix, pieces) => pieces.map(({ mark, text, preserve }) => (mark ? `<${prefix}${mark}/>`
  : `<${prefix}t${preserve ? ' xml:space="preserve"' : ""}>${xmlText(text).replace(/\r/g, "&#13;")}</${prefix}t>`)).join("");

// The same pieces for the check of the result (src/documents/structure.js).
function outlinePieces(outline, prefix, pieces) {
  for (const { mark, text, preserve } of pieces) {
    if (mark) outline.element(`${prefix}${mark}`);
    else outline.element(`${prefix}t`, preserve ? [["xml:space", "preserve"]] : [], () => outline.text(text));
  }
}

class PartChanges {
  constructor(opened, part) {
    Object.assign(this, { opened, scan: scanWordPart(opened, part), xml: opened.read(part), replaced: new Map(), edits: [], removed: new Set(), places: new Set(),
      // What the edits are meant to do, by the place of the element: runs put
      // into one (inside) or after one (after), elements that go (dropped, with
      // the run properties that take their place) and attributes that go.
      meant: { inside: new Map(), after: new Map(), dropped: new Map(), attributes: new Map(), noted: new Map() } });
  }

  // The run properties written at `start`, as the check reads them there.
  noted(start) {
    const { noted } = this.meant;
    if (!noted.has(start)) noted.set(start, []);
    return noted.get(start);
  }

  // Replaces characters from..to of a paragraph, starting in atom `first`.
  replace(paragraph, { from, to, first, text }) {
    if (!this.replaced.has(paragraph)) this.replaced.set(paragraph, []);
    this.replaced.get(paragraph).push({ from, to, first, text });
  }

  // Puts text where a paragraph or a control has none yet: just inside the
  // element at `inside`, or after the one that ends at `after`. properties:
  // the new run's, as text and as the check notes them.
  insert(at, text, { xml = "", noted = null } = {}) {
    const place = at.follows ?? at.into;
    if (this.places.has(place)) refuse("Two of the changes touch the same place. Make them in separate calls.");
    this.places.add(place);
    if (!text) return;
    const p = this.scan.prefix, pieces = piecesOf([{ text }]);
    this.edits.push({ start: at.start, end: at.end, paragraph: at.paragraph, inserted: text,
      text: `${at.before ?? ""}<${p}r>${xml}${runContent(p, pieces)}</${p}r>${at.after ?? ""}` });
    const write = (outline) => outline.element(`${p}r`, [], () => { if (noted) noted(outline); outlinePieces(outline, p, pieces); });
    this.meant[at.follows === undefined ? "inside" : "after"].set(place, write);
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
      this.insert({ start: first.start, end: first.end, into: first.start, before: asOpeningTag(this.xml.slice(first.start, first.end)), after: `</${p}p>`, paragraph: first }, text);
    } else {
      const at = first.properties?.end ?? first.openEnd;
      const noted = first.markRun ? this.noted(first.markRunStart) : null;
      this.insert({ start: at, end: at, into: first.start, follows: first.properties?.end, paragraph: first }, text,
        { xml: first.markRun, noted: noted && ((outline) => outline.repeat(noted)) });
    }
  }

  // A control that shows its prompt ("Click here to enter text") is marked
  // so, and its text has the prompt's grey style. Neither fits real text: in
  // Word, typing replaces a whole prompt. around: the controls around these
  // runs, the outermost first; the runs' style is the innermost one's.
  settlePrompts(around, runs) {
    const { dropped } = this.meant;
    for (const { prompt } of around) if (prompt && !dropped.has(prompt.start)) {
      this.edits.push({ start: prompt.start, end: prompt.end, text: "" });
      dropped.set(prompt.start, null);
    }
    const control = around.at(-1);
    if (!control?.prompt) return;
    const noted = control.runProperties ? this.noted(control.runPropertiesStart) : [];
    for (const style of new Set(runs.map((run) => run?.style).filter(Boolean))) {
      if (dropped.has(style.start)) continue;
      this.edits.push({ start: style.start, end: style.end, text: style.alone ? control.runProperties : "" });
      dropped.set(style.start, style.alone ? noted : null);
    }
  }

  // Takes out what Word keeps in a control beside the shown text, true only
  // for the old text.
  dropStale(control) {
    const stale = { date: "fullDate", dropDownList: "lastValue", comboBox: "lastValue" }[control.type];
    const attribute = stale && wordAttribute(control.typeTag.tag, stale);
    if (!attribute) return;
    const { start, end } = control.typeTag.span;
    if (this.meant.attributes.has(start)) return;
    this.edits.push({ start, end, text: withAttribute(this.xml.slice(start, end), attribute.name, null) });
    this.meant.attributes.set(start, attribute.name);
  }

  // Each paragraph's new text as Word shows it, for the check of the result.
  textAfter(paragraph) {
    const { atoms } = paragraph, HIDDEN = "\uFFFE"; // Another character no text holds.
    const text = atoms.map((atom) => {
      const [start, end] = hiddenEnds(atom);
      return HIDDEN.repeat(start) + atom.text.slice(start, atom.text.length - end) + HIDDEN.repeat(end);
    }).join("");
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
    return (result + text.slice(at)).replaceAll(HIDDEN, "");
  }

  sorted(paragraph) {
    const changes = [...(this.replaced.get(paragraph) ?? [])].sort((a, b) => a.from - b.from || a.first - b.first);
    if (changes.some((change, index) => index && (change.from < changes[index - 1].to || change.first === changes[index - 1].first && change.from === changes[index - 1].from))) {
      refuse("Two of the changes touch the same text. Make them in separate calls.");
    }
    return changes;
  }

  // The atoms a paragraph's changes touch, with their new pieces.
  touchedAtoms(paragraph) {
    const touched = [], changes = this.sorted(paragraph);
    let from = 0;
    for (const [index, atom] of paragraph.atoms.entries()) {
      const to = from + atom.text.length, segments = [];
      const touching = changes.filter((change) => change.first === index || (change.first < index && change.to > from));
      const keep = (start, end) => ({ text: atom.text.slice(start, end), from: start, to: end });
      let at = from;
      for (const change of touching) {
        if (change.first === index) segments.push(keep(at - from, change.from - from), { text: change.text });
        at = Math.min(change.to, to);
      }
      segments.push(keep(at - from, atom.text.length));
      if (touching.length) touched.push({ atom, pieces: piecesOf(segments.filter((segment) => segment.text), atom) });
      from = to;
    }
    return touched;
  }

  result() {
    const p = this.scan.prefix;
    this.touched = [...this.replaced.keys()].flatMap((paragraph) => this.touchedAtoms(paragraph));
    return applyEdits(this.xml, [...this.edits, ...this.touched.map(({ atom, pieces }) => ({ start: atom.start, end: atom.end, text: runContent(p, pieces) }))]);
  }

  // What the part is to be after the edit, for structureOf.
  rules() {
    const p = this.scan.prefix, { inside, after, dropped, attributes, noted } = this.meant;
    const atoms = new Map(this.touched.map(({ atom, pieces }) => [atom.start, pieces]));
    const removed = new Set([...this.removed].map((paragraph) => paragraph.start));
    return {
      open(element, outline) {
        const { start } = element, insert = inside.get(start);
        if (removed.has(start)) return { drop: true };
        if (atoms.has(start)) { outlinePieces(outline, p, atoms.get(start)); return { drop: true }; }
        if (dropped.has(start)) {
          // Without the element the properties were noted in.
          outline.repeat((dropped.get(start) ?? []).slice(1, -1));
          return { drop: true };
        }
        if (attributes.has(start)) element.attributes.delete(attributes.get(start));
        return { inside: insert && (() => insert(outline)), record: noted.get(start) };
      },
      closed: (end, outline) => after.get(end)?.(outline),
      verify: (result) => this.verify(result),
    };
  }

  // Reads the changed part's text again, apart from how the new text was cut
  // into pieces: the same paragraphs, with the new text where it
  // was asked for and the old text everywhere else.
  verify(after) {
    const expected = this.scan.paragraphs.filter((paragraph) => !this.removed.has(paragraph)).map((paragraph) => this.textAfter(paragraph));
    const found = scanWordPart(after, this.scan.part).paragraphs.map((paragraph) => shownText(paragraph.atoms));
    return found.length === expected.length && found.every((text, index) => text === expected[index]);
  }
}

// --- Finding text --------------------------------------------------------------------------

const PLACEHOLDER = /\{\{[^{}\n]{1,60}\}\}|\$\{[^{}\n]{1,60}\}|<<[^<>\n]{1,60}>>|«[^»\n]{1,60}»|\[[^[\]\n]{2,60}\]/g;

// Why the text in these controls may not change, or "". around: every
// control around it, the outermost first; own: the one that is filled itself,
// when it is named. A lock or a data link holds for everything inside, except
// that Word lets people fill the controls inside a locked group.
function controlRefusal(around, where, own = null) {
  const all = own ? [...around, own] : around;
  for (const [index, control] of all.entries()) {
    const subject = control === own ? where : `The content control ${quoted(control.title || control.tag || "unnamed")} around ${where}`;
    if (control.locked && !(control.type === "group" && index < all.length - 1)) return `${subject} is locked against changes. Ask the user to unlock it in Word first.`;
    if (control.bound) return `${subject} is filled from data stored with the document, so Word would put the old text back. Ask the user to change it in Word.`;
  }
  return "";
}

const lineRefusal = (control, text, where) => (control.oneLine && text.includes("\n")
  ? `${where} is a plain-text control that takes one line. Pass text without a line break.` : "");

// --- What a control holds ------------------------------------------------------------------

const ASK = "Ask the user to change it in Word.";
const TEXT_CONTROLS = new Set([null, "text", "richText", "comboBox", "dropDownList", "date"]);
// These hold a value of their own: text put into a cell inside one would
// have to follow its rules. The other controls only group what is in them.
const VALUE_CONTROLS = new Set(["text", "comboBox", "dropDownList", "date", "checkbox", "picture", "citation", "bibliography", "equation"]);
// And in these the shown text is only a view of the value.
const VIEWS = { date: "a date control, which keeps the date beside the text", dropDownList: "a list of choices", checkbox: "a checkbox, which keeps its state beside the sign" };
const nameOf = (control) => control.title || control.tag;

// Why this control cannot be filled as a whole, or "".
function cannotFill(control, where) {
  const otherwise = (hint) => (VIEWS[control.type] ? ASK : hint);
  if (!TEXT_CONTROLS.has(control.type)) return `${where} is not a text control (${control.type}). ${ASK}`;
  if (control.level === "row" || control.nested || !control.content || control.cells.length > 1) return `${where} holds other controls or table rows. ${otherwise("Name the control inside it, or use find.")}`;
  if (control.holdsTable) return `${where} holds a table. ${otherwise("Name the cell instead, or use find.")}`;
  if (control.level !== "run" && !paragraphsOf(control)?.length) return `${where} has no text Gizmo can change.`;
  return "";
}
const paragraphsOf = (control) => (control.level === "cell" ? control.cells[0]?.paragraphs : control.paragraphs);

// What to do instead of changing text inside this control another way.
// empty: there is no text for find. A control inside one that holds the
// value cannot be filled either (insideRefusal).
function instead(control, { empty = false } = {}) {
  const inView = control.around.some((outer) => VIEWS[outer.type]);
  if (!inView && nameOf(control) && !cannotFill(control, "")) return `Pass control instead${control.type === "dropDownList" ? ", with one of its choices" : ""}.`;
  return inView || empty || VIEWS[control.type] || !TEXT_CONTROLS.has(control.type) ? `Gizmo cannot change it. ${ASK}` : "Use find to change its text.";
}

// Why text inside these controls cannot be this one, or "".
function insideRefusal(around, text, what) {
  const view = around.findLast((control) => VIEWS[control.type]);
  if (view) return `${what} is in ${VIEWS[view.type]}. ${instead(view)}`;
  return around.map((control) => lineRefusal(control, text, `The control around ${what}`)).find(Boolean) ?? "";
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
      const refusal = touched.map((atom) => controlRefusal(atom.around, quoted(find)) || insideRefusal(atom.around, text, quoted(find))).find(Boolean);
      if (refusal) refuse(refusal);
      part.replace(paragraph, { from, to, first: atoms.indexOf(touched[0]), text });
      for (const { around, run } of touched) {
        part.settlePrompts(around, [run]);
        for (const control of around) part.dropStale(control);
      }
      if (!paragraph.copy) places++;
    }
  }
  if (!places) {
    if (inFields) refuse(`${quoted(find)} appears only in a field (such as a table of contents or a mail-merge field), which Word fills in itself.`);
    const placeholders = parts.flatMap((part) => part.scan.paragraphs.flatMap((paragraph) => textOf(paragraph.atoms).match(PLACEHOLDER) ?? [])).filter((item) => !item.includes(OBJECT));
    refuse(`${quoted(find)} is not in the document's text. Its placeholders: ${listed(placeholders)}.`);
  }
  return { where: places === 1 ? "Text" : `Text, ${places} places`, old: quoted(find), new: shown(text), inFields };
}

// --- Content controls ----------------------------------------------------------------------------

function fillControl(part, control, text, where) {
  const refusal = controlRefusal(control.around, where, control) || insideRefusal(control.around, text, where) || cannotFill(control, where) || lineRefusal(control, text, where);
  if (refusal) refuse(refusal);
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
    const paragraphs = paragraphsOf(control);
    old = paragraphs.map((paragraph) => textOf(paragraph.atoms)).join("\n");
    runs = paragraphs[0].atoms.map((atom) => atom.run);
    part.replaceParagraphs(paragraphs, text, where);
  }
  const around = [...control.around, control];
  part.settlePrompts(around, runs);
  for (const item of around) part.dropStale(item);
  return old;
}

function insertInControl(part, control, text) {
  const { start, openEnd, end, selfClosing } = control.content, p = part.scan.prefix;
  const noted = control.runProperties ? part.noted(control.runPropertiesStart) : null;
  const properties = noted ? { xml: `<${p}rPr>${control.runProperties}</${p}rPr>`, noted: (outline) => outline.element(`${p}rPr`, [], () => outline.repeat(noted.slice(1, -1))) } : {};
  part.insert(selfClosing ? { start, end, into: start, before: asOpeningTag(part.xml.slice(start, end)), after: `</${p}sdtContent>`, paragraph: control.paragraph }
    : { start: openEnd, end: openEnd, into: start, paragraph: control.paragraph }, text, properties);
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
  const old = found.paragraphs.map((paragraph) => textOf(paragraph.atoms)).join("\n"), empty = !old.replaceAll(OBJECT, "").trim();
  if (found.controls.length) {
    const hints = found.controls.map((control) => instead(control, { empty }));
    refuse(`${where} holds a content control (${listed(found.controls.map((control) => nameOf(control) || "unnamed"))}). ${hints.find((hint) => hint.startsWith("Pass control")) ?? hints[0]}`);
  }
  if (!found.paragraphs.length) refuse(`${where} has no text Gizmo can change.`);
  const refusal = controlRefusal(found.around, where);
  if (refusal) refuse(refusal);
  const holder = found.around.findLast((control) => VALUE_CONTROLS.has(control.type) || (control.cells.length === 1 && TEXT_CONTROLS.has(control.type)));
  if (holder) refuse(`${where} is inside the content control ${quoted(nameOf(holder) || "unnamed")}. ${instead(holder, { empty })}`);
  part.replaceParagraphs(found.paragraphs, text, where);
  part.settlePrompts(found.around, found.paragraphs.slice(0, 1).flatMap((paragraph) => paragraph.atoms.map((atom) => atom.run)));
  return { where, old: shown(old), new: shown(text) };
}

// --- The whole change ----------------------------------------------------------------------------------

const TEXT_PARTS = ["header", "footer", "footnotes", "endnotes"];

// { parts, expected, changes, notes } for the document in `opened`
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
  return { parts: new Map(changed.map((part) => [part.scan.part, part.result()])), expected: new Map(changed.map((part) => [part.scan.part, part.rules()])), notes,
    changes: done.map(({ where, old, new: now }) => ({ where, old, new: now })) };
}
