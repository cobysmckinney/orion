// What a PDF page holds besides the pictures OCR reads (#1602): a text layer
// over a scan, shapes, annotations, pictures cut off. Nothing may be left out
// without a word, and ordinary pages stay complete.
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixtureHome, modelEnv } from "./helpers/fixture-home.js";
import { flatPicture, scanPdf } from "./fixtures/ocr/scan-pdf.js";
import { readPng } from "../src/ocr/png.js";
import { endsEarly } from "../src/ocr/page-images.js";

const { workspace } = fixtureHome("ocr-left-out", { workspace: true, env: modelEnv });
const { default: scans, scanResult } = await import("../src/features/scans.js");
const { readScan } = await import("../src/ocr/host.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { setLab } = await import("../src/labs/store.js");

const bytes = (name) => readFileSync(new URL(`./fixtures/ocr/${name}`, import.meta.url));
const save = (name, data) => { const path = join(workspace, name); writeFileSync(path, data); return path; };
const read = (path, pages) => scans.handlers.read_scanned_pages({ path, ...(pages ? { pages } : {}) });
const letter = () => readPng(bytes("letter.png"), 1e7);
const scan = () => flatPicture(letter());
const readsLetter = (page) => assert.match(page.ocr_text, /Harbor Street Library[^]*\$18,450[^]*HS-2047 is due by 2 April/);
const SCAN = "q 650 0 0 280 0 0 cm /Im1 Do Q";
const typed = (text, y = 262) => `BT /F1 9 Tf 560 ${y} Td (${text}) Tj ET`;
const notes = (page) => (page.notes ?? []).join(" ");

test("a scan with a stamped page number is reported, and read when its page is named", async () => {
  const path = save("stamped.pdf", scanPdf([
    { picture: scan(), content: `${SCAN} ${typed("Page 1")}` },
    { content: typed("A typed page") },
    // A small picture beside text is not a scan.
    { picture: scan(), content: `q 130 0 0 56 40 40 cm /Im1 Do Q ${typed("A letterhead")}` }]));
  const first = await read(path);
  assert.deepEqual(first.pages, []);
  assert.equal(first.pages_with_text, "1-3");
  assert.equal(first.pages_with_unread_pictures, "1");
  assert.equal(first.all_pages_read, false);
  assert.match(first.warnings.join(" "), /large picture that was not read.*pages: "1"/);

  const named = await read(path, "1-2");
  assert.deepEqual(named.pages.map(({ page }) => page), [1]);
  readsLetter(named.pages[0]);
  assert.ok(!named.pages[0].ocr_text.includes("Page 1"), "the text layer is not mixed in");
  assert.match(notes(named.pages[0]), /also has a text layer, which is not in ocr_text/);
  assert.equal(named.pages_with_text, "2");
  assert.equal(named.all_pages_read, true);
  assert.equal((await read(path, "2-3")).all_pages_read, true);
});

test("a scan in small strips under a text layer is found too", async () => {
  const strip = { width: 1300, height: 140 }, { gray } = letter();
  const picture = flatPicture({ ...strip, gray: gray.subarray(0, 1300 * 140) });
  const content = [0, 1, 2, 3].map((row) => `q 650 0 0 70 0 ${row * 70} cm /Im1 Do Q`).join(" ");
  assert.equal((await read(save("strips.pdf", scanPdf([{ picture, content: `${content} ${typed("7")}` }])))).pages_with_unread_pictures, "1");
});

test("with the Lab on, extract_document says where a stamped scan may be", async () => {
  const path = save("hint.pdf", scanPdf([{ picture: scan(), content: `${SCAN} ${typed("Page 1")}` },
    { content: `BT /F1 9 Tf 10 200 Td ${"(Many words on this page. ) Tj 0 -12 Td ".repeat(12)} ET` }]));
  const off = await TOOL_REGISTRY.extract_document({ path });
  assert.deepEqual(off.warnings, []);
  assert.equal(off.complete, true);
  await setLab("read-scans", true);
  try {
    const on = await TOOL_REGISTRY.extract_document({ path });
    assert.match(on.warnings.join(" "), /^Little text on page 1\. .*read_scanned_pages/);
    assert.deepEqual(on.items, off.items);
  } finally { await setLab("read-scans", false); }
});

// A letter-like shape with a curve and a slant, at x and y.
const glyph = (x, y) => `${x} ${y} m ${x + 6} ${y + 9} l ${x + 9} ${y + 9} ${x + 9} ${y} ${x + 4} ${y} c h`;
const glyphs = (count, paint) => Array.from({ length: count }, (_, index) => glyph(20 + index % 40 * 14, 20 + Math.floor(index / 40) * 14) + (paint ? " f" : "")).join(" ");

test("shapes beside a picture are reported, one by one or in one path", async () => {
  const result = await read(save("shapes.pdf", scanPdf([
    { picture: scan(), content: `${SCAN} ${glyphs(45, true)}` },
    { picture: scan(), content: `q 325 0 0 140 300 130 cm /Im1 Do Q ${glyphs(45)} f` },
    // VOID, as one path for each letter.
    { picture: scan(), content: `${SCAN} 300 20 m 306 20 l 312 40 l 306 40 l 303 26 l 300 40 l 294 40 l h f 320 30 m 320 44 340 44 340 30 c 340 16 320 16 320 30 c h f 350 20 5 20 re f 360 20 m 360 40 l 380 40 380 20 360 20 c h f` },
    // A signature: one long curve.
    { picture: scan(), content: `${SCAN} 300 20 m ${Array.from({ length: 70 }, (_, at) => `${300 + at * 3} ${20 + at % 2 * 15} l`).join(" ")} S` }])));
  assert.equal(result.pages.length, 4);
  for (const page of result.pages) assert.match(notes(page), /not what is drawn as shapes/, `page ${page.page}`);
  assert.equal(result.pages_with_signs_of_missed_text, "1-4");
  assert.match(result.warnings.join(" "), /Page 1-4 may have text that was not read/);
});

test("rules, boxes, table lines and a clipping path do not make a page incomplete", async () => {
  const table = Array.from({ length: 12 }, (_, row) => `20 ${20 + row * 20} 600 1 re f 20 ${20 + row * 20} m 620 ${20 + row * 20} l S`).join(" ");
  const rounded = "40 30 m 600 30 l 610 30 620 40 620 50 c 620 240 l 620 250 610 260 600 260 c 40 260 l 30 260 20 250 20 240 c 20 50 l 20 40 30 30 40 30 c S";
  const result = await read(save("rules.pdf", scanPdf([{ picture: scan(), content: `q ${glyphs(30)} W n Q ${SCAN} ${table} ${rounded} 15 15 620 250 re S` }])));
  readsLetter(result.pages[0]);
  assert.equal(notes(result.pages[0]), "");
  assert.equal(result.pages_with_signs_of_missed_text, undefined);
});

test("stamps, comments and filled fields are reported; links and empty fields are not", async () => {
  const field = (value) => `/Subtype /Widget /FT /Tx /T (total) ${value}`;
  const page = (annotations) => ({ picture: scan(), content: SCAN, annotations: [annotations] });
  const result = await read(save("annotations.pdf", scanPdf([
    // Its only picture is in the stamp.
    { picture: scan(), content: "", stamp: true, annotations: ["/Subtype /Stamp"] },
    page(field("/V (1,250.00)")), page("/Subtype /FreeText /DA (/Helv 9 Tf) /Contents (Paid)"), page("/Subtype /Highlight /QuadPoints [40 240 600 240 40 40 600 40] /Contents (Check this)"),
    page(field("")), page("/Subtype /Link"), page("/Subtype /Stamp /F 2")])));
  assert.equal(result.blank_pages, undefined);
  assert.deepEqual(result.unread_pages.map(({ page: number }) => number), [1]);
  assert.match(result.unread_pages[0].reason, /stamp, note, comment or form field/);
  assert.deepEqual(result.pages.filter((read) => /filled form field, which was not read/.test(notes(read))).map(({ page: number }) => number), [2, 3, 4]);
  assert.deepEqual(result.pages.filter((read) => !read.notes).map(({ page: number }) => number), [5, 6, 7]);
  assert.equal(result.all_pages_read, false);
  assert.ok(!JSON.stringify(result).includes("1,250.00"));
});

test("a picture with fewer rows than its size says is reported as cut off", async () => {
  const { width, height, gray } = letter();
  const half = { width, height, data: deflateSync(gray.subarray(0, width * 280)) };
  const bits = Buffer.alloc(Math.ceil(width / 8) * height, 255);
  for (let at = 0; at < gray.length; at++) if (gray[at] < 128) bits[Math.floor(at / width) * Math.ceil(width / 8) + (at % width >> 3)] &= ~(128 >> (at % width & 7));
  const halfBits = { width, height, bits: 1, data: deflateSync(bits.subarray(0, bits.length / 2)) };
  const result = await read(save("half.pdf", scanPdf([{ picture: half }, { picture: halfBits }, { picture: { width, height, bits: 1, data: deflateSync(bits) } },
    { picture: { width, height, data: bytes("letter.g4").subarray(0, 2_200), filter: "CCITTFaxDecode", bits: 1, extra: `/DecodeParms << /K -1 /Columns ${width} /Rows ${height} >>` } }])));
  for (const page of [result.pages[0], result.pages[1], result.pages[3]]) assert.match(notes(page), /cut off/, `page ${page.page}`);
  readsLetter(result.pages[2]);
  assert.equal(result.pages[2].notes, undefined);
  assert.equal(result.pages_with_signs_of_missed_text, "1-2, 4");
  // A scan with the lid open is black all around.
  const framed = { width: 40, height: 100, kind: 2, data: new Uint8Array(12_000).fill(200) };
  framed.data.fill(0, 0, 1200).fill(0, 10_800);
  assert.equal(endsEarly(framed), false);
  framed.data.fill(200, 0, 1200);
  assert.equal(endsEarly(framed), true);
});

test("a JBIG2 picture without data is unreadable, and one that is all white is blank", async () => {
  const segment = (type, data) => Buffer.concat([Buffer.from([0, 0, 0, 0, type, 0, 1, 0, 0, 0, data.length]), data]);
  const size = (width, height) => { const page = Buffer.alloc(19); page.writeUInt32BE(width, 0); page.writeUInt32BE(height, 4); return page; };
  const jbig2 = (width, height, data) => ({ picture: { width, height, data, filter: "JBIG2Decode", bits: 1 } });
  const result = await read(save("jbig2.pdf", scanPdf([jbig2(1300, 560, Buffer.alloc(0)), jbig2(1300, 561, Buffer.from([0, 1, 2, 3])), jbig2(1300, 562, segment(48, size(1300, 562)))])));
  assert.deepEqual(result.unread_pages.map(({ page }) => page), [1, 2]);
  assert.match(result.unread_pages[1].reason, /damaged/);
  assert.equal(result.blank_pages, "3");
});

test("light marks on a clear picture are not called a blank page", async () => {
  const { width, height } = letter();
  const white = { width, height, data: bytes("letter.g4"), filter: "CCITTFaxDecode", bits: 1, space: null,
    extra: `/ImageMask true /DecodeParms << /K -1 /Columns ${width} /Rows ${height} >>` };
  const result = await read(save("white.pdf", scanPdf([{ picture: white, content: `0 0 1 rg 0 0 650 280 re f 1 1 1 rg ${SCAN}` }])));
  assert.equal(result.blank_pages, undefined);
  assert.match(result.unread_pages[0].reason, /light marks on a clear background/);
});

// An updater up to 6.4 trims PDF.js's own decoders from node_modules, so they
// ship with Gizmo. A copy without them says what is wrong.
test("fax pages are read without PDF.js's decoders, and without any the reason is given", async () => {
  const copy = join(workspace, "copy"), source = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
  mkdirSync(join(copy, "node_modules"), { recursive: true });
  cpSync(source("src/ocr"), join(copy, "ocr"), { recursive: true });
  writeFileSync(join(copy, "package.json"), '{"type":"module"}');
  for (const name of ["tesseract-wasm", "comlink", "@tesseract.js-data"]) symlinkSync(source(`node_modules/${name}`), join(copy, "node_modules", name), "junction");
  cpSync(source("node_modules/pdfjs-dist"), join(copy, "node_modules", "pdfjs-dist"), { recursive: true, filter: (path) => !/pdfjs-dist[\\/](wasm|web|cmaps|types|standard_fonts)/.test(path) });
  const { width, height } = letter();
  const path = save("fax.pdf", scanPdf([{ picture: { width, height, data: bytes("letter.g4"), filter: "CCITTFaxDecode", bits: 1, extra: `/DecodeParms << /K -1 /Columns ${width} /Rows ${height} >>` } },
    { picture: { width, height, data: bytes("letter.jp2"), filter: "JPXDecode" } }]));
  const workerUrl = pathToFileURL(join(copy, "ocr", "worker.js"));
  const good = scanResult(await readScan({ path }, { workerUrl }));
  assert.equal(good.pages.length, 2, JSON.stringify(good.unread_pages));
  good.pages.forEach(readsLetter);
  for (const name of ["jbig2.wasm", "openjpeg.wasm"]) rmSync(join(copy, "ocr", "decoders", name));
  const without = scanResult(await readScan({ path }, { workerUrl }));
  assert.equal(without.unread_pages.length, 2, JSON.stringify(without));
  for (const { reason } of without.unread_pages) assert.match(reason, /needs to be updated or repaired/);
});
