// An existing Word or Excel file opened for a change to part of it. The
// package's limits, and whether it may be changed at all (encrypted, signed,
// macros under the wrong extension), are checked before any part is read. A
// part that is not changed is copied byte for byte, still compressed: its
// contents are never opened, so macros, links and parts Gizmo does not know
// stay as they are.
import { crc32, deflateRawSync } from "node:zlib";
import { zipParts, readRelationships, readContentTypes, resolveRelationshipTarget, relationshipsPartOf, isMacroPart, bad, inFormat, grouped,
  CONTENT_TYPES_NS, PACKAGE_RELATIONSHIPS_NS, RELATIONSHIPS_NS, MAX_PART } from "../ooxml-package.js";
import { walkXml, applyEdits } from "./xml-edit.js";

const OOXML = "application/vnd.openxmlformats-officedocument.";
const CONTENT_TYPES = "[Content_Types].xml";
// By extension: the kind of file and what its main part must be declared as.
const FORMATS = {
  docx: { kind: "word", main: `${OOXML}wordprocessingml.document.main+xml` },
  docm: { kind: "word", main: "application/vnd.ms-word.document.macroEnabled.main+xml", macros: true },
  xlsx: { kind: "excel", main: `${OOXML}spreadsheetml.sheet.main+xml` },
  xlsm: { kind: "excel", main: "application/vnd.ms-excel.sheet.macroEnabled.main+xml", macros: true },
};
export const isEditableFormat = (format) => Object.hasOwn(FORMATS, format);
export const isWordFormat = (format) => FORMATS[format]?.kind === "word";

// Zip-bomb limits on what the package says it holds, whether or not Gizmo
// reads it: the copy would carry it on. Real XML seldom compresses past
// 100:1; a small part may (a few repeated bytes).
const MAX_DECLARED = 512_000_000;
const MAX_RATIO = 250;
const RATIO_FROM = 1_000_000;

function checkDeclaredSizes(members) {
  let total = 0;
  for (const { size, compressed } of members) {
    total += size;
    if (total > MAX_DECLARED) throw new Error(`The file holds more than ${grouped(MAX_DECLARED)} bytes unpacked, which is more than Gizmo changes.`);
    if (size > RATIO_FROM && size > compressed * MAX_RATIO) throw new Error("Part of the file is compressed far more than Word or Excel does, so Gizmo does not open it.");
  }
}

const COMPOUND_FILE = Buffer.from("d0cf11e0a1b11ae1", "hex");
const ENCRYPTED_PACKAGE = Buffer.from("EncryptedPackage", "utf16le");

function checkContainer(bytes) {
  if (!bytes.subarray(0, COMPOUND_FILE.length).equals(COMPOUND_FILE)) return;
  throw new Error(bytes.includes(ENCRYPTED_PACKAGE)
    ? "The file is encrypted (it has a password or is rights-protected), so Gizmo cannot change it. Ask the user to save a copy without encryption."
    : "This is an old .doc or .xls file under a new extension. Ask the user to save it as .docx or .xlsx.");
}

const SIGNATURE = /\/digital-signature\//;

// The opened package: format, kind, main (the main part's name), names,
// read(name) for a part's exact text, relationships(part) for a part's
// relationships with their targets as part names, and check.
export function openPackage(bytes, format, check) {
  checkContainer(bytes);
  const label = format.toUpperCase();
  const zip = zipParts(bytes, check, label, { macros: true });
  checkDeclaredSizes(zip.members);
  const { kind, main: mainType, macros } = FORMATS[format];
  const names = new Set(zip.names);
  if (new Set(zip.members.map(({ name }) => name.toLowerCase())).size !== zip.members.length) {
    throw new Error("The file holds two parts whose names differ only in upper and lower case, so it is not clear which one counts. Nothing was changed.");
  }
  if (!macros && zip.names.some(isMacroPart)) throw new Error(`The file holds macros but is named .${format}. Gizmo does not change it.`);
  const texts = new Map();
  const read = (name) => {
    if (!texts.has(name)) texts.set(name, zip.readExact(name));
    return texts.get(name);
  };
  const related = new Map();
  function relationships(part) {
    if (related.has(part)) return related.get(part);
    const rels = relationshipsPartOf(part);
    const found = !names.has(rels) ? [] : [...readRelationships(read(rels), check, label, { hyperlinks: true, external: true })]
      .map(([id, { type, target, external, hyperlink }]) => ({ id, type, part: external || hyperlink ? null : partNamed(part, target) }));
    related.set(part, found);
    return found;
  }
  // A target this package does not hold, or names in a way Gizmo does not
  // read, is null: only a change that needs that part refuses.
  function partNamed(source, target) {
    const name = resolveRelationshipTarget(source, target);
    return names.has(name) ? name : null;
  }
  const root = relationships("");
  if (zip.names.some((name) => name.startsWith("_xmlsignatures/")) || root.some(({ type }) => SIGNATURE.test(type))) {
    throw new Error("The file is digitally signed. A change would break the signature, so nothing was changed. Ask the user for an unsigned copy.");
  }
  const mains = root.filter(({ type }) => type === `${RELATIONSHIPS_NS}/officeDocument`);
  if (!mains.length && root.some(({ type }) => type.startsWith("http://purl.oclc.org/ooxml/"))) {
    throw new Error("The file is saved as Strict Open XML, which Gizmo cannot change. Ask the user to save it in the usual format.");
  }
  const main = mains[0]?.part;
  if (mains.length !== 1 || !main) inFormat(label, bad);
  const { overrides } = readContentTypes(read(CONTENT_TYPES), names, check, label, { overrideTypes: false, absentOverrides: true });
  if (overrides.get(main) !== mainType) throw new Error(`The contents of the file do not match its .${format} extension (it may be a template or have macros).`);
  return { bytes, zip, format, label, kind, main, names, read, relationships, check };
}

export const relatedParts = (opened, part, type) =>
  opened.relationships(part).filter((item) => item.type === `${RELATIONSHIPS_NS}/${type}` && item.part).map((item) => item.part);

// --- Writing ---------------------------------------------------------------

const DESCRIPTOR_FLAG = 0x0008;
const LEVEL_FLAGS = 0x0006;

function changedMember(bytes, member, text) {
  const content = Buffer.from(text);
  if (content.length > MAX_PART) throw new Error(`${member.name} would be larger than ${grouped(MAX_PART)} bytes, more than Gizmo could read back. Make a smaller change.`);
  const data = deflateRawSync(content);
  const [start] = member.local;
  const nameEnd = start + 30 + bytes.readUInt16LE(start + 26);
  const local = Buffer.from(bytes.subarray(start, nameEnd));
  const fields = { flags: local.readUInt16LE(6) & ~(DESCRIPTOR_FLAG | LEVEL_FLAGS), crc: crc32(content), compressed: data.length, size: content.length };
  writeFields(local, 4, fields);
  local.writeUInt16LE(0, 28);
  return { local: Buffer.concat([local, data]), fields };
}

// The fields both headers share, from the version a reader needs.
function writeFields(header, at, { flags, crc, compressed, size }) {
  header.writeUInt16LE(20, at);
  header.writeUInt16LE(flags, at + 2);
  header.writeUInt16LE(8, at + 4);
  header.writeUInt32LE(crc, at + 10);
  header.writeUInt32LE(compressed, at + 14);
  header.writeUInt32LE(size, at + 18);
}

// Changed text is written as UTF-8, so a part that says it is something else
// would show wrong letters. Office always writes UTF-8. A part declared and
// written as ASCII stays so: its new letters are written as references
// (&#233;), which only text and attribute values can hold; nothing else is new.
const NOT_ASCII = /[^\0-\x7F]/gu;
function encoded(name, before, text) {
  const encoding = /^\uFEFF?<\?xml[^>]*?\sencoding\s*=\s*["']([^"']*)["']/.exec(before)?.[1];
  if (encoding === undefined || encoding.toLowerCase() === "utf-8") return text;
  if (!/^(?:us-)?ascii$/i.test(encoding) || before.search(NOT_ASCII) !== -1) {
    throw new Error(`Part of the file (${name}) is written in ${encoding.slice(0, 40)}, not UTF-8, so nothing was changed. Ask the user to save the file again in Word or Excel.`);
  }
  return text.replace(NOT_ASCII, (character) => `&#${character.codePointAt(0)};`);
}

// The package with some parts replaced (name -> text) or removed (name ->
// null). Every other entry keeps its bytes, its place and its header.
export function writePackage({ bytes, zip, read }, wanted) {
  const changes = new Map([...wanted].map(([name, text]) => [name, text === null ? null : encoded(name, read(name), text)]));
  const kept = zip.members.filter(({ name }) => changes.get(name) !== null);
  const locals = [], written = new Map();
  let offset = 0;
  for (const member of [...kept].sort((a, b) => a.local[0] - b.local[0])) {
    const text = changes.get(member.name);
    const { local, fields } = text === undefined ? { local: bytes.subarray(...member.local) } : changedMember(bytes, member, text);
    written.set(member.name, { offset, fields });
    locals.push(local);
    offset += local.length;
  }
  const headers = kept.map((member) => {
    const header = Buffer.from(bytes.subarray(...member.header));
    const { offset: at, fields } = written.get(member.name);
    if (fields) writeFields(header, 6, fields);
    header.writeUInt32LE(at, 42);
    return header;
  });
  const directory = Buffer.concat(headers);
  const end = Buffer.from(bytes.subarray(bytes.length - 22));
  end.writeUInt16LE(kept.length, 8);
  end.writeUInt16LE(kept.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// Checks a written package against the one it came from: the same entries in
// the same order, and every one that was not to change with the same bytes.
export function verifyUnchanged(before, after, changes) {
  const expected = before.zip.members.filter(({ name }) => changes.get(name) !== null);
  const same = expected.length === after.zip.members.length && expected.every((member, index) => {
    const now = after.zip.members[index];
    return now.name === member.name && (changes.has(member.name) ||
      before.bytes.subarray(...member.local).equals(after.bytes.subarray(...now.local)));
  });
  if (!same) throw new Error("Gizmo's own check found a part of the file changed that should not have been, so nothing was saved. This is a fault in Gizmo.");
}

// Removes a part with the relationship and content type that name it.
// expected: what the check of the result (structure.js) should find.
export function removePart(opened, source, part, changes, expected) {
  changes.set(part, null);
  expected.set(part, null);
  const rels = relationshipsPartOf(source);
  const ids = new Set(opened.relationships(source).filter((item) => item.part === part).map((item) => item.id));
  dropElements(opened, rels, changes, (tag) => tag.uri === PACKAGE_RELATIONSHIPS_NS && tag.local === "Relationship" && ids.has(tag.attributes.Id?.value));
  dropElements(opened, CONTENT_TYPES, changes, (tag) => tag.uri === CONTENT_TYPES_NS && tag.local === "Override" &&
    tag.attributes.PartName?.value === `/${part}`);
  const without = (attribute, matches) => ({ open: ({ parent, attributes }) => ({ drop: Boolean(parent) && matches(attributes.get(attribute)) }) });
  expected.set(rels, without("Id", (id) => ids.has(id)));
  expected.set(CONTENT_TYPES, without("PartName", (name) => name === `/${part}`));
}

function dropElements(opened, name, changes, matches) {
  const xml = changes.get(name) ?? opened.read(name);
  const edits = [];
  walkXml(xml, {
    open: (tag) => ({ drop: matches(tag) }),
    close: (frame, span) => { if (frame.drop) edits.push({ start: frame.span.start, end: span.end, text: "" }); },
  }, opened.check, opened.label);
  if (edits.length) changes.set(name, applyEdits(xml, edits));
}
