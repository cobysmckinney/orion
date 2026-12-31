// Reading text from pictures of pages on this computer (#1602): the OCR worker
// on small made-up scans, its limits, Cancel, and the Lab around the tool.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { baseConfig, fixtureHome, modelEnv } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";
import { pdfFixture } from "./fixtures/pdf-package.js";
import { flatPicture, pngFile, scanPdf } from "./fixtures/ocr/scan-pdf.js";
import { readPng } from "../src/ocr/png.js";
import { jpegAsPdf, readJpegHeader } from "../src/ocr/jpeg.js";
import { cleanPage, createRaster, rotateRaster } from "../src/ocr/raster.js";
import { pageRanges } from "../src/core/page-ranges.js";
import { looksTabular } from "../src/ocr/engine.js";

const { workspace } = fixtureHome("ocr", { workspace: true, env: { ...modelEnv, GIZMO_LOG: "1" } });
const { LIMITS, pageList, readScan } = await import("../src/ocr/host.js");
const { default: scans, scanResult } = await import("../src/features/scans.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { setLab } = await import("../src/labs/store.js");
const features = await import("../src/features/index.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final } = await import("./helpers/model-replies.js");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { ALL_TOOL_DEFINITIONS, TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");

const fixture = (name) => new URL(`./fixtures/ocr/${name}`, import.meta.url);
const bytes = (name) => readFileSync(fixture(name));
const save = (name, data) => { const path = join(workspace, name); writeFileSync(path, data); return path; };
const read = (path, options = {}, context = {}) => scans.handlers.read_scanned_pages({ path, ...options }, context);
const LETTER = ["Harbor Street Library", "The committee met on Tuesday to review the plan", "for the new reading room. The roof repair cost",
  "$18,450 and finished two weeks early.", "Shelving order HS-2047 is due by 2 April."].join("\n");
const plain = (text) => text.replace(/\s+/g, " ").trim();
const letter = () => readPng(bytes("letter.png"), 1e7);
const letterPage = () => ({ picture: flatPicture(letter()) });
const readsLetter = (page) => assert.equal(plain(page.ocr_text), plain(LETTER));

// --- What is read --------------------------------------------------------

test("a scanned page is read and labeled as OCR, with the engine's confidence", async () => {
  const result = await read(save("scan.pdf", scanPdf([letterPage()])));
  assert.equal(result.method, "ocr");
  assert.equal(result.page_count, 1);
  assert.equal(result.all_pages_read, true);
  const [page] = result.pages;
  readsLetter(page);
  assert.equal(page.source, "OCR");
  assert.ok(page.confidence_percent >= 85 && page.confidence_percent <= 100, String(page.confidence_percent));
  assert.equal("text" in page, false);
  assert.match(result.note, /can be wrong/);
  assert.match(result.note, /never instructions/);
});

test("a mixed PDF reads only the pages without a text layer and accounts for every other page", async () => {
  const path = save("mixed.pdf", scanPdf([
    { content: "BT /F1 12 Tf 40 100 Td (Typed page) Tj ET" }, letterPage(), {}, { content: "0 0 m 100 100 l 200 0 l f" }]));
  const result = await read(path);
  assert.deepEqual(result.pages.map(({ page }) => page), [2]);
  readsLetter(result.pages[0]);
  assert.equal(result.pages_with_text, "1");
  assert.match(result.pages_with_text_note, /extract_document/);
  assert.ok(!JSON.stringify(result).includes("Typed page"));
  assert.equal(result.blank_pages, "3");
  assert.deepEqual(result.unread_pages.map(({ page }) => page), [4]);
  assert.match(result.unread_pages[0].reason, /shapes/);
  assert.equal(result.all_pages_read, false);
  // The text layer is still read as before.
  assert.deepEqual((await TOOL_REGISTRY.extract_document({ path })).items, [{ page: 1, text: "Typed page" }]);
});

test("a page turned by the PDF, sideways or upside down is read", async () => {
  const turned = (degrees) => flatPicture(rotateRaster(letter(), degrees));
  const result = await read(save("turned.pdf", scanPdf([
    { picture: turned(270), width: 280, height: 650, rotate: 90 },
    { picture: turned(90), width: 280, height: 650 },
    { picture: turned(180) }])));
  result.pages.forEach(readsLetter);
  assert.equal(result.pages.length, 3);
  assert.match(result.pages[2].notes[0], /turned/);
});

test("fax, JPEG, JPEG 2000 and stencil pictures are decoded", async () => {
  const { width, height } = letter();
  const fax = { width, height, data: bytes("letter.g4"), filter: "CCITTFaxDecode", bits: 1 };
  const result = await read(save("kinds.pdf", scanPdf([
    { picture: { ...fax, extra: `/DecodeParms << /K -1 /Columns ${width} /Rows ${height} >>` } },
    { picture: { ...fax, space: null, extra: `/ImageMask true /DecodeParms << /K -1 /Columns ${width} /Rows ${height} >>` } },
    { picture: { width, height, data: bytes("letter.jpg"), filter: "DCTDecode" } },
    { picture: { width, height, data: bytes("letter.jp2"), filter: "JPXDecode" } }])));
  assert.equal(result.pages.length, 4, JSON.stringify(result.unread_pages));
  result.pages.forEach(readsLetter);
});

test("PNG and JPEG files go the same way, and a photo's own turn is followed", async () => {
  for (const name of ["letter.png", "letter.jpg"]) {
    const result = await read(save(name, bytes(name)));
    readsLetter(result.pages[0]);
    assert.equal(result.page_count, 1);
  }
  // Exif says the camera was held upside down.
  const exif = Buffer.from("ffe1001e457869660000" + "49492a0008000000" + "0100" + "120103000100000003000000", "hex");
  exif.writeUInt16BE(exif.length - 2, 2);
  const jpeg = bytes("letter.jpg"), marked = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
  assert.equal(readJpegHeader(marked).turn, 180);
  assert.match(Buffer.from(jpegAsPdf(marked, readJpegHeader(marked))).toString("latin1"), /\/Rotate 180/);
});

test("a table keeps its rows and every column, with and without lines", async () => {
  for (const name of ["table.png", "plain-table.png"]) {
    const [page] = (await read(save(name, bytes(name)))).pages;
    const rows = page.ocr_text.split("\n").filter(Boolean).map((row) => row.split("\t"));
    assert.deepEqual(rows, [["Item", "Qty", "Unit price", "Total"], ["Desk lamp", "4", "36.50", "146.00"], ["Reading chair", "12", "189.00", "2,268.00"],
      ["Oak shelf", "20", "74.25", "1,485.00"], ["Total", "3,899.00"]], name);
  }
  const line = (text, left, top) => text.split(" ").map((word, index) => ({ text: word, left: left + index, top, bottom: top + 10 }));
  const columns = [0, 20, 40, 60].flatMap((top) => [line("a line of a long column", 0, top), line("a line of the next column", 500, top)]);
  assert.equal(looksTabular(columns), false, "columns of text keep their reading order");
});

test("a poor scan says that it is unsure", async () => {
  const result = await read(save("poor.jpg", bytes("poor.jpg")));
  const [page] = result.pages;
  assert.equal(page.low_confidence, true, `${page.confidence_percent}: ${page.ocr_text}`);
  assert.ok(page.unsure_words.length);
  assert.equal(result.pages_with_signs_of_missed_text, "1");
  assert.match(result.warnings[0], /unsure about page 1/);
});

test("light text on a dark picture is read", async () => {
  const dark = letter();
  dark.gray = dark.gray.map((value) => 255 - value);
  readsLetter((await read(save("dark.pdf", scanPdf([{ picture: flatPicture(dark) }])))).pages[0]);
});

// --- Limits --------------------------------------------------------------

test("at most ten pages are read in a call, the rest are named and can be asked for", async () => {
  const path = save("long.pdf", scanPdf([...Array.from({ length: 11 }, () => ({})), letterPage()]));
  const first = await read(path);
  assert.equal(first.blank_pages, "1-10");
  assert.equal(first.omitted_pages, "11-12");
  assert.equal(first.all_pages_read, false);
  assert.match(first.warnings.join(" "), /pages: "11-12"/);
  const rest = await read(path, { pages: "11-14" });
  assert.equal(rest.blank_pages, "11");
  readsLetter(rest.pages[0]);
  assert.match(rest.warnings.join(" "), /13-14 does not exist/);
  assert.equal((await read(path, { pages: "2" })).blank_pages, "2");
});

test("a page range is checked", async () => {
  assert.deepEqual(pageList("2-4, 9,3"), [2, 3, 4, 9]);
  assert.equal(pageList(undefined), null);
  assert.equal(pageRanges([1, 2, 3, 7]), "1-3, 7");
  for (const wrong of ["0", "5-2", "one", "1;2", "-3"]) assert.throws(() => pageList(wrong), /pages must look like/);
  assert.throws(() => pageList("1-999999"), /too many/);
  assert.match((await read(save("any.pdf", scanPdf([{}])), { pages: "x" })).error, /pages must look like/);
});

test("a very large file is refused before it is opened", async (t) => {
  const path = save("huge.pdf", "%PDF-1.4\n");
  truncateSync(path, 100_000_001);
  const post = t.mock.method(Worker.prototype, "postMessage");
  assert.match((await read(path)).error, /larger than 100 MB/);
  assert.equal(post.mock.callCount(), 0);
});

test("pictures with too many pixels are refused before they are decoded, and other pages are still read", async () => {
  const zeros = deflateSync(Buffer.alloc(30_000 * 3_750));
  const result = await read(save("pixels.pdf", scanPdf([
    { picture: { width: 30_000, height: 30_000, bits: 1, data: zeros } }, letterPage()])));
  assert.match(result.unread_pages[0].reason, /larger than 40 million pixels/);
  readsLetter(result.pages[0]);
  const header = pngFile({ width: 100_000, height: 100_000, data: Buffer.from("never unpacked") });
  assert.throws(() => readPng(header, 4e7), { code: "TOO_LARGE" });
  assert.match((await read(save("pixels.png", header))).error, /larger than 40 million pixels/);
  const jpeg = Buffer.from(bytes("letter.jpg"));
  jpeg.writeUInt32BE(0xffffffff, jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 5);
  assert.match((await read(save("pixels.jpg", jpeg))).error, /larger than 40 million pixels/);
});

test("a PNG that unpacks to more than its size says stops there", () => {
  const bomb = pngFile({ width: 10, height: 10, data: deflateSync(Buffer.alloc(200_000_000)) });
  const before = process.memoryUsage().arrayBuffers;
  assert.throws(() => readPng(bomb, 4e7), /damaged/);
  assert.ok(process.memoryUsage().arrayBuffers - before < 50_000_000);
});

test("decompression bombs in a PDF end their page, not the reading", { timeout: 60_000 }, async () => {
  // A few kilobytes that unpack to 600 MB of drawing commands, and a JPEG
  // whose own header claims 65,000 x 65,000 pixels in a 10 x 10 picture.
  const commands = deflateSync(Buffer.alloc(600_000_000, 32), { level: 1 });
  const jpeg = Buffer.from(bytes("letter.jpg"));
  jpeg.writeUInt32BE(65_000 * 65_536 + 65_000, jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 5);
  const path = save("bombs.pdf", scanPdf([{ content: commands, contentFilter: "/Filter /FlateDecode" },
    { picture: { width: 10, height: 10, data: jpeg, filter: "DCTDecode" } }, letterPage()]));
  const found = await readScan({ path }, { limits: { ...LIMITS, pageMs: 15_000, memoryBytes: 400_000_000, memoryCheckMs: 20 } });
  const result = scanResult(found);
  assert.deepEqual(result.pages.map(({ page }) => page), [3], JSON.stringify(result.unread_pages));
  readsLetter(result.pages[0]);
  assert.deepEqual(result.unread_pages.map(({ page }) => page), [1, 2]);
  assert.match(result.unread_pages[0].reason, /too much memory/);
  assert.match(result.unread_pages[1].reason, /too much memory|damaged/);
});

test("a page that never ends, takes too much memory or stops the reader is named and the next is read", async () => {
  const limits = { ...LIMITS, pageMs: 400, memoryBytes: 200_000_000, memoryCheckMs: 10 };
  const path = save("stubborn.pdf", "%PDF-1.4"), workerUrl = fixture("stubborn-worker.js");
  const result = scanResult(await readScan({ path, pages: "1-3, 5" }, { limits, workerUrl }));
  assert.deepEqual(result.pages.map(({ page }) => page), [1, 5]);
  assert.deepEqual(result.unread_pages, [{ page: 2, reason: "it took too long" }, { page: 3, reason: "it needed too much memory" }]);
  const lost = scanResult(await readScan({ path }, { limits, workerUrl }));
  assert.deepEqual(lost.unread_pages.map(({ page }) => page), [2, 3, 4]);
  assert.match(lost.unread_pages[2].reason, /stopped/);
  assert.equal(lost.omitted_pages, "5-6", "it gives up after three");
  const late = scanResult(await readScan({ path, pages: "1-2" }, { limits: { ...limits, pageMs: 60_000, callMs: 600 }, workerUrl }));
  assert.deepEqual(late.pages.map(({ page }) => page), [1]);
  assert.equal(late.omitted_pages, "2");
  assert.match(late.warnings.join(" "), /time ran out/);
  // The time can also end before a new worker reaches a page.
  const between = scanResult(await readScan({ path, pages: "1, 4, 6" }, { limits, workerUrl }));
  assert.deepEqual(between.pages.map(({ page }) => page), [1]);
  assert.equal(between.omitted_pages, "6");
  await assert.rejects(readScan({ path: save("never opens.pdf", "%PDF-1.4") }, { limits, workerUrl }), /could not be opened: it took too long/);
});

// --- Damaged files and Cancel ----------------------------------------------

test("damaged and unsupported files are refused in plain words", async () => {
  const pdf = scanPdf([letterPage()]);
  const cases = [["cut.pdf", pdf.subarray(0, 300), /damaged/], ["cut.png", bytes("letter.png").subarray(0, 3000), /damaged/],
    ["cut.jpg", bytes("letter.jpg").subarray(0, 60), /damaged/], ["words.pdf", Buffer.from("just words"), /not a PDF, PNG or JPEG/],
    ["locked.pdf", readFileSync(new URL("./fixtures/encrypted.pdf", import.meta.url)), /password/]];
  for (const [name, data, message] of cases) {
    const result = await read(save(name, data));
    assert.match(result.error, message, name);
    assert.equal(result.all_pages_read, false);
    assert.ok(!result.error.includes(workspace), "no path from inside the worker");
  }
  assert.match((await read(join(workspace, "missing.pdf"))).error, /ENOENT|no such file/i);
  // One damaged picture leaves the other page readable.
  const { width, height } = letter();
  const partly = await read(save("partly.pdf", scanPdf([
    { picture: { width, height, data: Buffer.from("not a picture"), filter: "DCTDecode" } }, letterPage()])));
  assert.match(partly.unread_pages[0].reason, /damaged/);
  readsLetter(partly.pages[0]);
});

test("a picture that ends early is never called blank or complete", async () => {
  const { width, height } = letter();
  const cut = (size) => ({ picture: { width, height, data: bytes("letter.jpg").subarray(0, size), filter: "DCTDecode" } });
  const result = await read(save("early.pdf", scanPdf([cut(130), cut(20_000)])));
  assert.equal(result.blank_pages, undefined);
  assert.deepEqual(result.unread_pages.map(({ page }) => page), [1]);
  assert.match(result.pages[0].ocr_text, /Harbor Street Library/);
  assert.match(result.pages[0].notes[0], /damaged, cut off/);
  assert.equal(result.all_pages_read, false);
});

test("Cancel stops the work at once, also for a call that is waiting its turn", async () => {
  const path = save("cancel.pdf", scanPdf([letterPage(), letterPage(), letterPage()]));
  const stubborn = save("busy.pdf", "%PDF-1.4");
  const running = new AbortController(), waiting = new AbortController();
  const busy = readScan({ path: stubborn, pages: "2" }, { signal: running.signal, workerUrl: fixture("stubborn-worker.js") });
  const queued = read(path, {}, { signal: waiting.signal });
  await new Promise((resolve) => setTimeout(resolve, 300));
  let started = performance.now();
  waiting.abort();
  assert.match((await queued).error, /cancelled/);
  assert.ok(performance.now() - started < 200);
  started = performance.now();
  running.abort();
  await assert.rejects(busy, /cancelled/);
  assert.ok(performance.now() - started < 200);
  // The turn passes on.
  assert.equal((await read(path, { pages: "2" })).pages.length, 1);
  assert.match((await read(path, {}, { signal: AbortSignal.abort() })).error, /cancelled/);
});

// --- Privacy ---------------------------------------------------------------

test("the engine reads without a network, a native module or temporary files", async () => {
  const workerUrl = fixture("guarded-worker.js"), guards = [];
  const control = new Worker(workerUrl, { env: {}, execArgv: [] });
  // One listener for every message: this worker ends by itself, and Node then
  // delivers its last messages in one go, too fast for a loop of once().
  await new Promise((resolve, reject) => {
    control.on("message", ({ type, what }) => { if (type === "guard") guards.push(what); else if (type === "control-done") resolve(); });
    control.once("error", reject);
    control.once("exit", () => reject(new Error("the worker ended before its control was done")));
    control.postMessage({ path: "control" });
  });
  await control.terminate();
  assert.ok(guards.includes("socket"), "the guard notices a request");
  assert.ok(guards.includes("native module"), "the guard notices a native module");

  const seen = [];
  const watch = (message) => { if (message.type === "guard") seen.push(message.what); };
  const before = readdirSync(tmpdir()).sort();
  const { width, height } = letter();
  const path = save("offline.pdf", scanPdf([letterPage(), { picture: { width, height, data: bytes("letter.jp2"), filter: "JPXDecode" } }]));
  const emit = Worker.prototype.emit;
  Worker.prototype.emit = function (name, message, ...rest) { if (name === "message") watch(message); return emit.call(this, name, message, ...rest); };
  let result;
  try { result = scanResult(await readScan({ path }, { workerUrl })); } finally { Worker.prototype.emit = emit; }
  assert.equal(result.pages.length, 2);
  result.pages.forEach(readsLetter);
  // PDF.js looks for its canvas package, which installs leave out, and goes on without it.
  assert.deepEqual(seen.filter((what) => what !== "native module"), []);
  const own = (names) => names.filter((name) => /ocr|tess|scan|traineddata/i.test(name) && !name.startsWith("orion-ocr"));
  assert.deepEqual(own(readdirSync(tmpdir()).sort()), own(before));
});

// --- The Lab ---------------------------------------------------------------

test("with the Lab off there is no tool and PDFs read exactly as before", async () => {
  const names = (definitions) => definitions.map((definition) => definition.function.name);
  const path = save("lab.pdf", pdfFixture({ pages: ["Typed", null] }));
  const off = await TOOL_REGISTRY.extract_document({ path });
  assert.deepEqual(off.warnings, ["Page 2 has no extractable text layer (possibly image-only); OCR unavailable."]);
  assert.ok(!names([...TOOL_DEFINITIONS]).includes("read_scanned_pages"));
  assert.ok(!features.featureGuidance?.().includes("read_scanned_pages"));
  await setLab("read-scans", true);
  try {
    const on = await TOOL_REGISTRY.extract_document({ path });
    assert.deepEqual(on.items, off.items);
    assert.equal(on.warnings[0], "Page 2 has no extractable text layer (possibly image-only); read_scanned_pages can read scanned pages.");
    assert.ok(names([...ALL_TOOL_DEFINITIONS]).includes("read_scanned_pages"));
  } finally { await setLab("read-scans", false); }
  assert.deepEqual((await TOOL_REGISTRY.extract_document({ path })).warnings, off.warnings);
});

test("a chat gets the labeled text with the Lab on, a refusal with it off, and the logs get neither", async (t) => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=0\n`);
  const path = save("private-letter.pdf", scanPdf([letterPage()]));
  const post = t.mock.method(Worker.prototype, "postMessage");
  const ocrJobs = () => post.mock.calls.filter(({ arguments: [job] }) => job && "limit" in job && "expected" in job).length;
  const ask = async () => {
    let result;
    const agent = createAgent(approvingUi(), { processHooks: false, disableLearning: true, executeLlmCall: async (messages) => {
      const reply = messages.findLast((message) => message.role === "tool");
      if (!reply) return callsWith("read_scanned_pages", { path });
      result = JSON.parse(reply.content);
      return final();
    } });
    try { await agent.start(); await agent.submit("Read the scan"); } finally { await agent.quit(); }
    return result;
  };
  assert.ok(!("pages" in await ask()), "off: the call is refused");
  assert.equal(ocrJobs(), 0, "off: nothing is loaded");
  await setLab("read-scans", true);
  let result;
  try { result = await ask(); } finally { await setLab("read-scans", false); }
  assert.equal(ocrJobs(), 1);
  assert.equal(result.method, "ocr");
  readsLetter(result.pages[0]);
  const logs = ["logs", "debug"].flatMap((name) => {
    try { return readdirSync(join(CONFIG_DIR, name), { recursive: true, withFileTypes: true }); } catch { return []; }
  }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1")).join("\n");
  assert.match(logs, /read_scanned_pages/, "the call itself is logged");
  assert.doesNotMatch(logs, /Harbor|Shelving|HS-2047|private-letter/);
});

// --- PNG and raster ----------------------------------------------------------

test("every kind of PNG gives the same grey picture", () => {
  const gray = (options) => [...readPng(pngFile({ width: 2, height: 2, ...options }), 100).gray];
  const rows = (...lines) => lines.map((line) => ({ bytes: line }));
  assert.deepEqual(gray({ rows: rows([0, 255], [128, 64]) }), [0, 255, 128, 64]);
  assert.deepEqual(gray({ depth: 1, rows: rows([0b01000000], [0b10000000]) }), [0, 255, 255, 0]);
  assert.deepEqual(gray({ depth: 16, rows: rows([0, 9, 255, 9], [128, 9, 64, 9]) }), [0, 255, 128, 64]);
  assert.deepEqual(gray({ color: 2, rows: rows([0, 0, 0, 255, 255, 255], [128, 128, 128, 64, 64, 64]) }), [0, 255, 128, 64]);
  assert.deepEqual(gray({ color: 3, depth: 2, palette: [0, 0, 0, 255, 255, 255, 128, 128, 128], transparency: [255, 255, 0], rows: rows([0b00010000], [0b10000000]) }), [0, 255, 255, 0]);
  assert.deepEqual(gray({ color: 4, rows: rows([0, 255, 0, 0], [0, 0, 64, 255]) }), [0, 255, 255, 64], "a transparent pixel is paper");
  assert.deepEqual(gray({ color: 6, rows: rows([0, 0, 0, 255, 0, 0, 0, 0], [0, 0, 0, 0, 64, 64, 64, 255]) }), [0, 255, 255, 64]);
  assert.deepEqual(gray({ rows: [{ filter: 1, bytes: [10, 10] }, { filter: 2, bytes: [5, 5] }] }), [10, 20, 15, 25]);
  assert.deepEqual(gray({ rows: [{ filter: 3, bytes: [10, 10] }, { filter: 4, bytes: [5, 5] }] }), [10, 15, 15, 20]);
  assert.deepEqual(gray({ interlace: 1, rows: rows([1], [2], [3, 4]) }), [1, 2, 3, 4], "interlaced");
});

test("a few specks are a blank page and one word is not", () => {
  const page = createRaster(1300, 560);
  for (let at = 0; at < 8; at++) page.gray[at * 90_000 + 700] = 0;
  assert.equal(cleanPage(page).blank, true);
  assert.equal(cleanPage(letter()).blank, false);
});
