// What turns HTML into a PDF: Chromium's own printing. The desktop app does
// it in its artifact view's session (src/desktop/artifact-view.js) and
// registers itself here at startup. A process without a window (the
// terminal, a scheduled run) starts the desktop runtime just for the print
// (src/artifacts/pdf-runtime.js).
//
// A host supplies printPdf(html, options, { signal }) and optionally
// confirmPreview(chatId, record, signal), resolved by the native viewer.
import { printPdfWithRuntime } from "./pdf-runtime.js";
import { MAX_VIEW_BYTES } from "./kinds.js";
import { runPdfWorker, withPdfSlot } from "../pdf-extraction.js";

const PDF_CHECK_TIMEOUT_MS = 15_000;
let host = null;

export function setArtifactHost(next) {
  if (next !== null && typeof next?.printPdf !== "function") throw new Error("An artifact host needs a printPdf function.");
  host = next;
}

// A file can be created successfully even when its preview cannot load.
// "requested" means we did not get confirmation, e.g. for a background chat.
export async function previewResult(announcement, record, { chatId, signal } = {}) {
  let status = await announcement;
  if (status === "requested" && chatId && host?.confirmPreview) {
    try { status = await host.confirmPreview(chatId, record, signal); }
    catch { status = "failed"; }
  }
  const notes = {
    shown: "The file loaded in the Files panel.",
    requested: record.kind === "pdf"
      ? "A PDF preview was requested. The viewer cannot confirm that the pages rendered. Give the user the file path."
      : "A preview was requested. Display is unconfirmed. Give the user the file path.",
    unavailable: "This interface has no Files panel. Tell the user where the file is.",
    too_large: `The file was saved but is larger than ${MAX_VIEW_BYTES / 1024 / 1024} MB, too large for the Files panel. Give the user the file path.`,
    failed: "The preview failed. Give the user the file path. They can reload the preview without recreating the file.",
  };
  return { shown_to_user: status === "shown", preview_status: status, note: notes[status] };
}

export const PDF_PAGE_SIZES = Object.freeze(["Letter", "A4", "Legal", "Tabloid", "A3", "A5"]);
const MAX_PDF_MARGIN_MM = 60;

// The page settings of a PDF, checked: { size, landscape, marginMm }.
// marginMm null leaves the margins to the page's own CSS (@page), or
// Chromium's default.
export function pdfPageOptions(page) {
  if (page === undefined || page === null) return { size: "Letter", landscape: false, marginMm: null };
  if (typeof page !== "object" || Array.isArray(page)) throw new Error("page must be an object: { size, landscape, margin_mm }.");
  if (Object.keys(page).some(key => !["size", "landscape", "margin_mm"].includes(key) && page[key] != null)) {
    throw new Error("The only PDF page settings are size, landscape and margin_mm.");
  }
  const size = page.size ?? "Letter";
  const match = typeof size === "string" && PDF_PAGE_SIZES.find((name) => name.toLowerCase() === size.toLowerCase());
  if (!match) throw new Error(`page.size must be one of ${PDF_PAGE_SIZES.join(", ")}.`);
  if (page.landscape !== undefined && typeof page.landscape !== "boolean") throw new Error("page.landscape must be true or false.");
  const margin = page.margin_mm;
  if (margin !== undefined && margin !== null && !(typeof margin === "number" && margin >= 0 && margin <= MAX_PDF_MARGIN_MM)) {
    throw new Error(`page.margin_mm must be a number from 0 to ${MAX_PDF_MARGIN_MM}.`);
  }
  return { size: match, landscape: page.landscape === true, marginMm: margin ?? null };
}

// Prints HTML to PDF bytes with whichever Chromium this process can reach.
export function printPdf(html, options, context = {}) {
  return host ? host.printPdf(html, options, context) : printPdfWithRuntime(html, options, context);
}

// PDF.js can recover a truncated file. Require a complete trailer on a
// fresh print. Return the number of readable pages, or zero on failure.
export async function validatePrintedPdf(bytes, signal) {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(bytes) || bytes.toString("latin1", 0, 5) !== "%PDF-") return 0;
  const tail = bytes.toString("latin1", Math.max(0, bytes.length - 1024));
  if (!/(?:^|[\r\n])startxref\s+\d+\s+%%EOF\s*$/.test(tail)) return 0;
  try {
    return await withPdfSlot(signal, () => runPdfWorker(bytes, signal, PDF_CHECK_TIMEOUT_MS, { checkPages: true }));
  } catch {
    signal?.throwIfAborted();
    return 0;
  }
}

// How many pages a PDF written by Chromium has (0 when it cannot be told).
export function pdfPageCount(bytes) {
  const matches = bytes.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g);
  return matches ? matches.length : 0;
}
