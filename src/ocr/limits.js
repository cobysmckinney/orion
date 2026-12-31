// Limits for reading text from pictures of pages (src/ocr/). They are
// checked before a file is opened or an image decoded; the host
// (src/ocr/host.js) enforces time and memory from outside the worker.

// Scans are larger than other documents, and only the worker holds the bytes.
export const MAX_SCAN_BYTES = 100_000_000;
// Pages read by OCR in one call. The rest are named, for another call.
export const MAX_OCR_PAGES = 10;
// Pages of a document looked at for a text layer in one call.
export const MAX_PAGES_CHECKED = 500;
// One embedded image: a letter or A4 page at 600 dpi is 35 million pixels.
export const MAX_IMAGE_PIXELS = 40_000_000;
// The page drawn for the engine: letter at 300 dpi is 8.4 million.
export const MAX_RASTER_PIXELS = 12_000_000;
// The engine keeps places as 16-bit numbers.
const MAX_RASTER_SIDE = 30_000;
// How much a page is scaled to be read: one rule for PDF pages, PNG and JPEG.
export const drawnScale = (width, height, most = 1) =>
  Math.min(most, Math.sqrt(MAX_RASTER_PIXELS / (width * height)), MAX_RASTER_SIDE / Math.max(width, height));
// A picture that covers this much of a page with a text layer can be a scan
// that only got a stamp or a page number.
export const LARGE_PICTURE = 0.25;
export const MAX_IMAGES_ON_PAGE = 500;
export const MAX_PAGE_CHARS = 20_000;
