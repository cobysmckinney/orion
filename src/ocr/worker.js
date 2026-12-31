// Reads the text in pictures of pages, one job per worker, away from the
// agent's thread. The host (src/ocr/host.js) stops it for time, memory and
// Cancel, so a page that never finishes ends with it.
//
// In:  { path, expected, pages, limit }. expected is the file's SHA-256 from
//      an earlier worker for the same call, or null; pages the ones to look
//      at, in order, or null for all; limit how many to read.
// Out: { type: "document", ... }, then { type: "start", page } and one
//      { type: "page", ... } for each page, then { type: "done" }, or
//      { type: "error", message }.
import { parentPort } from "node:worker_threads";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isPng, readPng } from "./png.js";
import { isJpeg, jpegAsPdf, readJpegHeader } from "./jpeg.js";
import { MAX_IMAGE_PIXELS, MAX_PAGE_CHARS, MAX_PAGES_CHECKED, MAX_RASTER_PIXELS, MAX_SCAN_BYTES } from "./limits.js";

// Nothing in this worker has a reason to use the network.
for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) {
  Object.defineProperty(globalThis, name, { configurable: true, value: () => { throw new Error("The OCR worker does not use the network."); } });
}

// PDF.js and the engine log what they skipped. The list is read after each
// page (src/ocr/page-images.js) and never leaves the worker.
const warnings = [];
console.warn = (text) => { if (warnings.length < 1_000) warnings.push(String(text).slice(0, 200)); };

const TOO_LARGE = `its picture is larger than ${MAX_IMAGE_PIXELS / 1_000_000} million pixels`;
const EMPTY = {
  shapes: "its content is drawn as shapes, not a picture, so OCR cannot see it",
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

async function openPdf(bytes) {
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // JBIG2, fax and JPEG 2000 pictures are decoded by PDF.js's own WebAssembly.
  // It wants a path that ends in "/", on Windows too.
  const wasmUrl = fileURLToPath(new URL("../../wasm/", import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs"))).replaceAll("\\", "/");
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, disableFontFace: true, isEvalSupported: false,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false, useWorkerFetch: false, wasmUrl,
    maxImageSize: MAX_IMAGE_PIXELS, verbosity: 1, stopAtErrors: false });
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

// Opens the file as { format, pageCount, page(number) }. page resolves
// { text: true }, { unread: reason }, { blank: true } or { raster, ... }.
async function openSource(bytes) {
  if (isPng(bytes)) {
    return { format: "png", pageCount: 1, page: async () => {
      try { return { raster: readPng(bytes, MAX_IMAGE_PIXELS) }; }
      catch (error) { throw new ScanError(error.code === "TOO_LARGE" ? `The image was not read: ${TOO_LARGE}.` : "The PNG file is damaged or not a kind Gizmo can read."); }
    } };
  }
  const jpeg = isJpeg(bytes);
  let data = bytes;
  if (jpeg) {
    let header;
    try { header = readJpegHeader(bytes); } catch (error) { throw new ScanError(error.message); }
    if (header.width * header.height > MAX_IMAGE_PIXELS) throw new ScanError(`The image was not read: ${TOO_LARGE}.`);
    data = jpegAsPdf(bytes, header);
  } else if (bytes.toString("latin1", 0, 5) !== "%PDF-") throw new ScanError("The file is not a PDF, PNG or JPEG.");
  const { document, OPS } = await openPdf(data);
  const { drawPageImages } = await import("./page-images.js");
  return { format: jpeg ? "jpeg" : "pdf", pageCount: document.numPages, page: async (number) => {
    let page;
    warnings.length = 0;
    try {
      page = await document.getPage(number);
      if (!jpeg && await hasText(page)) return { text: true };
      const drawn = await drawPageImages(page, OPS, warnings);
      if (drawn.empty === "blank") return { blank: true };
      return drawn.empty ? { unread: EMPTY[drawn.empty] } : drawn;
    } catch {
      return { unread: "it is damaged" };
    } finally { page?.cleanup(); }
  } };
}

// The engine keeps up to MAX_RASTER_PIXELS; a larger picture is drawn smaller.
async function fitted(raster) {
  const pixels = raster.width * raster.height;
  if (pixels <= MAX_RASTER_PIXELS) return raster;
  const { createRaster, paintImage } = await import("./raster.js");
  const scale = Math.sqrt(MAX_RASTER_PIXELS / pixels);
  const smaller = createRaster(Math.max(1, Math.floor(raster.width * scale)), Math.max(1, Math.floor(raster.height * scale)));
  paintImage(smaller, { ...raster, alpha: null }, [smaller.width, 0, 0, -smaller.height, 0, smaller.height]);
  return smaller;
}

const percent = (share) => Math.round(share * 100);
const UNSURE_WORD = 0.6, MAX_UNSURE_WORDS = 20;

function pageResult(page, drawn, read) {
  if (read.blank) return drawn.damaged ? { page, unread: EMPTY.damaged } : { page, blank: true };
  if (!read.text) return { page, unread: "no text was recognized in its picture" };
  const text = read.text.slice(0, MAX_PAGE_CHARS);
  return { page, text, confidence: percent(read.confidence), cut: text.length < read.text.length, turned: read.turned,
    unsure: [...new Set(read.words.filter(({ confidence }) => confidence < UNSURE_WORD).map(({ text: word }) => word.slice(0, 40)))].slice(0, MAX_UNSURE_WORDS),
    damaged: Boolean(drawn.damaged), shapesLeftOut: Boolean(drawn.shapesLeftOut) };
}

async function run({ path, expected, pages, limit }) {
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
    const drawn = await source.page(number);
    if (drawn.text) { send({ type: "page", page: number, hasText: true }); continue; }
    done++;
    if (!drawn.raster) { send({ type: "page", page: number, ...drawn }); continue; }
    engine ??= await createEngine();
    const { raster, ...rest } = drawn;
    send({ type: "page", ...pageResult(number, rest, readPage(engine, await fitted(raster))) });
  }
  send({ type: "done" });
}

parentPort.once("message", (job) => {
  run(job).catch((error) => parentPort.postMessage({ type: "error", message: error instanceof ScanError ? error.message : "The text reader failed." }));
});
parentPort.postMessage({ type: "ready" });
