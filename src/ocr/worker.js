// Reads the text in pictures of pages, one job per worker, away from the
// agent's thread. The host (src/ocr/host.js) stops it for time, memory and
// Cancel, so a page that never finishes ends with it.
//
// In:  { path, expected, pages, named, limit }. expected is the file's SHA-256
//      from an earlier worker for the same call, or null; pages the ones to
//      look at, in order, or null for all; named whether the caller chose
//      them; limit how many to read.
// Out: { type: "document", ... }, then { type: "start", page } and one
//      { type: "page", ... } for each page, then { type: "done" }, or
//      { type: "error", message }.
import { parentPort } from "node:worker_threads";
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isPng, readPng } from "./png.js";
import { isJpeg, jpegAsPdf, readJpegHeader } from "./jpeg.js";
import { drawnScale, LARGE_PICTURE, MAX_IMAGE_PIXELS, MAX_PAGE_CHARS, MAX_PAGES_CHECKED, MAX_SCAN_BYTES } from "./limits.js";

// Nothing in this worker has a reason to use the network.
for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) {
  Object.defineProperty(globalThis, name, { configurable: true, value: () => { throw new Error("The OCR worker does not use the network."); } });
}

// PDF.js and the engine log what they skipped. The list is read after each
// page (src/ocr/page-images.js) and never leaves the worker.
const warnings = [];
console.warn = (text) => { if (warnings.length < 1_000) warnings.push(String(text).slice(0, 200)); };

const TOO_LARGE = `its picture is larger than ${MAX_IMAGE_PIXELS / 1_000_000} million pixels`;
// Pixels of a picture too small to be a scanned page, about 50 dpi.
const SMALL_PICTURE = 250_000;
const EMPTY = {
  shapes: "its content is drawn as shapes, not a picture, so OCR cannot see it",
  annotations: "its content is a stamp, note, comment or form field on the page, which OCR does not read",
  pale: "its picture has light marks on a clear background, which cannot be seen",
  decoder: "the decoder for its picture is missing from this installation, so Gizmo needs to be updated or repaired",
  damaged: "its picture is damaged or in a format Gizmo cannot decode",
  images: "it has too many separate pictures",
  tooLarge: TOO_LARGE,
};
// Messages the host passes on. Anything else could hold a path.
class ScanError extends Error {}

function loadFile(path) {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size > MAX_SCAN_BYTES) throw new ScanError(`The file is larger than ${MAX_SCAN_BYTES / 1_000_000} MB.`);
    const bytes = Buffer.alloc(size);
    let at = 0;
    for (let count; at < size && (count = readSync(fd, bytes, at, size - at, null)) > 0;) at += count;
    if (at !== size) throw new ScanError("The file changed while it was read. Try again.");
    return bytes;
  } finally { closeSync(fd); }
}

// JBIG2, fax and JPEG 2000 pictures are decoded by PDF.js's own WebAssembly.
// The files ship with Gizmo: an updater up to 6.4 removes them from
// node_modules. PDF.js wants a path that ends in "/", on Windows too.
const DECODERS = new URL("./decoders/", import.meta.url);
const hasDecoders = () => ["jbig2.wasm", "openjpeg.wasm"].every((name) => existsSync(new URL(name, DECODERS)));

// Takes data over. maxImageSize: larger pictures are left out undecoded.
async function openPdf(data, maxImageSize) {
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data, useSystemFonts: false, disableFontFace: true, isEvalSupported: false,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false, useWorkerFetch: false,
    wasmUrl: fileURLToPath(DECODERS).replaceAll("\\", "/"), maxImageSize, verbosity: 1, stopAtErrors: false });
  try { return { document: await task.promise, OPS }; }
  catch (error) {
    if (/password/i.test(error.name)) throw new ScanError("The PDF is encrypted and needs a password.");
    throw new ScanError("The PDF is damaged or not one Gizmo can read.");
  }
}

async function hasText(page) {
  const reader = page.streamTextContent().getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return false;
      if (value.items.some(({ str }) => typeof str === "string" && /\S/.test(str))) return true;
    }
  } finally { reader.cancel(new Error("Enough text.")).catch(() => {}); }
}

// Opens the file as { format, pageCount, page(number, named) }. page resolves
// { hasText: true, picture }, { unread: reason }, { blank: true } or
// { raster, ... }. A page with a text layer is read only when it is named and
// has a large picture; picture says that it has one that was not read.
async function openSource(bytes) {
  if (isPng(bytes)) {
    return { format: "png", pageCount: 1, page: async () => {
      try { return await fitted(readPng(bytes, MAX_IMAGE_PIXELS)); }
      catch (error) { throw new ScanError(error.code === "TOO_LARGE" ? `The image was not read: ${TOO_LARGE}.` : "The PNG file is damaged or not a kind Gizmo can read."); }
    } };
  }
  if (isJpeg(bytes)) {
    let header;
    try { header = readJpegHeader(bytes); } catch (error) { throw new ScanError(error.message); }
    if (header.width * header.height > MAX_IMAGE_PIXELS) throw new ScanError(`The image was not read: ${TOO_LARGE}.`);
    const { document, OPS } = await openPdf(jpegAsPdf(bytes, header), MAX_IMAGE_PIXELS);
    // The decoder says when a JPEG ends early, and one can have a black edge.
    return { format: "jpeg", pageCount: 1, page: (number) => readable(document, number, (page) => draw(page, OPS, { whole: true })) };
  }
  if (bytes.toString("latin1", 0, 5) !== "%PDF-") throw new ScanError("The file is not a PDF, PNG or JPEG.");
  // Before PDF.js takes the bytes.
  const { emptyJbig2, pictureShare } = await import("./page-images.js"), empty = emptyJbig2(bytes);
  // Pages are looked at in a copy without larger pictures, so a long document
  // with text and photos is not decoded to find its scans.
  const look = await openPdf(new Uint8Array(bytes), SMALL_PICTURE);
  const { document, OPS } = await openPdf(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), MAX_IMAGE_PIXELS);
  const picture = async (number) => {
    const small = await readable(look.document, number, (page) => pictureShare(page, OPS));
    if (small >= LARGE_PICTURE) return true;
    return warnings.some((warning) => /exceeded maximum allowed size/.test(warning)) &&
      await readable(document, number, async (page) => await pictureShare(page, OPS) >= LARGE_PICTURE || warnings.some((warning) => /exceeded maximum allowed size/.test(warning)));
  };
  return { format: "pdf", pageCount: document.numPages, page: async (number, named) => {
    const text = await readable(look.document, number, hasText);
    if (typeof text === "object") return text;
    if (!text) return readable(document, number, (page) => draw(page, OPS, { empty }));
    // A page that cannot be looked at still has its text layer.
    if (await picture(number) === false) return { hasText: true };
    return named ? { ...await readable(document, number, (page) => draw(page, OPS, { hasText: true, empty })), hasText: true } : { hasText: true, picture: true };
  } };
}

// What use makes of a page, or { unread } when it is damaged.
async function readable(document, number, use) {
  let page;
  warnings.length = 0;
  try {
    page = await document.getPage(number);
    return await use(page);
  } catch { return { unread: "it is damaged" }; } finally { page?.cleanup(); }
}

async function draw(page, OPS, options) {
  const { drawPageImages } = await import("./page-images.js");
  const drawn = await drawPageImages(page, OPS, warnings, options);
  if (drawn.empty === "blank") return { blank: true };
  if (drawn.empty === "damaged" && !hasDecoders()) return { unread: EMPTY.decoder };
  return drawn.empty ? { unread: EMPTY[drawn.empty] } : drawn;
}

// The engine keeps up to MAX_RASTER_PIXELS; a larger picture is drawn smaller.
async function fitted({ pale, ...raster }) {
  const scale = drawnScale(raster.width, raster.height);
  if (scale === 1) return { raster, pale, shrunk: 1 };
  const { createRaster, paintImage } = await import("./raster.js");
  const smaller = createRaster(Math.max(1, Math.floor(raster.width * scale)), Math.max(1, Math.floor(raster.height * scale)));
  paintImage(smaller, { ...raster, alpha: null }, [smaller.width, 0, 0, -smaller.height, 0, smaller.height]);
  return { raster: smaller, pale, shrunk: scale };
}

const percent = (share) => Math.round(share * 100);
const UNSURE_WORD = 0.6, MAX_UNSURE_WORDS = 20;
// Where this share of the letters is in unsure words, part of the page is not
// what it reads, whatever the average says.
const UNSURE_SHARE = 0.04;
// Letters this low that were drawn smaller lose their points and commas.
const SMALL_LETTER = 16;

function pageResult(page, drawn, read) {
  const { hasText = false, damaged, pale, shapesLeftOut, annotationsLeftOut, shrunk } = drawn;
  if (read.blank || !read.text) {
    const left = damaged ? "damaged" : pale ? "pale" : shapesLeftOut ? "shapes" : annotationsLeftOut ? "annotations" : null;
    if (left || !read.blank) return { page, hasText, unread: left ? EMPTY[left] : "no text was recognized in its picture" };
    return hasText ? { page, hasText } : { page, blank: true };
  }
  const text = read.text.slice(0, MAX_PAGE_CHARS), unsure = read.words.filter(({ confidence }) => confidence < UNSURE_WORD);
  const letters = (words) => words.reduce((sum, { text: word }) => sum + word.length, 0);
  return { page, hasText, text, confidence: percent(read.confidence), cut: text.length < read.text.length, turned: read.turned,
    unsure: [...new Set(unsure.map(({ text: word }) => word.slice(0, 40)))].slice(0, MAX_UNSURE_WORDS),
    doubtful: letters(unsure) > letters(read.words) * UNSURE_SHARE, missed: Boolean(read.missed), columns: read.columns,
    tooSmall: shrunk < 0.9 && read.letter < SMALL_LETTER, damaged: Boolean(damaged), pale: Boolean(pale),
    shapesLeftOut: Boolean(shapesLeftOut), annotationsLeftOut: Boolean(annotationsLeftOut) };
}

async function run({ path, expected, pages, named, limit }) {
  const send = (message) => parentPort.postMessage(message);
  const bytes = loadFile(path), sha = createHash("sha256").update(bytes).digest("hex");
  if (expected && sha !== expected) throw new ScanError("The file changed while it was read. Try again.");
  const source = await openSource(bytes);
  send({ type: "document", sha, format: source.format, pageCount: source.pageCount });
  const { createEngine, readPage } = await import("./engine.js");
  let engine, done = 0, checked = 0;
  for (const number of pages ?? Array.from({ length: Math.min(source.pageCount, MAX_PAGES_CHECKED + 1) }, (_, index) => index + 1)) {
    if (number > source.pageCount) continue;
    if (done >= limit || checked >= MAX_PAGES_CHECKED) { send({ type: "more", from: number }); break; }
    send({ type: "start", page: number });
    checked++;
    const drawn = await source.page(number, Boolean(named));
    if (drawn.hasText && !drawn.raster && !drawn.unread) { send({ type: "page", page: number, hasText: true, picture: Boolean(drawn.picture) }); continue; }
    done++;
    if (!drawn.raster) { send({ type: "page", page: number, ...drawn }); continue; }
    engine ??= await createEngine();
    const { raster, ...rest } = drawn;
    send({ type: "page", ...pageResult(number, rest, readPage(engine, raster)) });
  }
  send({ type: "done" });
}

parentPort.once("message", (job) => {
  run(job).catch((error) => parentPort.postMessage({ type: "error", message: error instanceof ScanError ? error.message : "The text reader failed." }));
});
parentPort.postMessage({ type: "ready" });
