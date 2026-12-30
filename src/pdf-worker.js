// Untrusted PDF parsing is isolated from the agent event loop.
import { parentPort } from 'node:worker_threads';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const MAX_PAGES = 100;
// Totals bound the worker's work; one dense page is truncated, not fatal.
const MAX_TEXT_ITEMS = 200_000;
const MAX_TEXT_CHARS = 8_000;
const MAX_OUTPUT = 1_000_000;

// Repeating the same warning on 100 pages can crowd the first excerpt
// out of the model's request. Keep the affected page numbers as ranges.
function pageRanges(pages) {
  const ranges = [];
  for (let i = 0; i < pages.length; i++) {
    const first = pages[i];
    while (pages[i + 1] === pages[i] + 1) i++;
    ranges.push([first, pages[i]]);
  }
  return ranges;
}

function pageWarnings(truncated, noText) {
  const warnings = pageRanges(truncated).map(([first, last]) => first === last
    ? `Page ${first} text truncated at ${MAX_TEXT_CHARS} characters.`
    : `Pages ${first}-${last} each had text truncated at ${MAX_TEXT_CHARS} characters.`);
  if (noText.length) {
    const ranges = pageRanges(noText).map(([first, last]) => first === last ? first : `${first}-${last}`);
    const subject = noText.length === 1 ? `Page ${noText[0]} has` : `Pages ${ranges.join(', ')} have`;
    warnings.push(`${subject} no extractable text layer (possibly image-only); OCR unavailable.`);
  }
  return warnings;
}

// Escaping quotes and control characters can put an otherwise valid PDF
// over the worker message limit. Keep the longest prefix of whole pages.
function boundedResult(items, pages, warnings, truncated, noText) {
  // Measure the items once, excluding the brackets already in the envelope.
  let chars = JSON.stringify(items).length - 2;
  let last = pages;
  for (;;) {
    const kept = page => page <= last;
    const notes = [...warnings, ...pageWarnings(truncated.filter(kept), noText.filter(kept))];
    if (last < pages) notes.push(`PDF output limit reached; pages ${last + 1}-${pages} omitted.`);
    const result = { items: [], header: null, warnings: notes, complete: notes.length === 0 };
    if (chars + JSON.stringify(result).length <= MAX_OUTPUT) return { ...result, items };
    const removed = items.pop();
    last = removed.page - 1;
    chars -= JSON.stringify(removed).length + (items.length ? 1 : 0);
  }
}

// getTextContent collects an entire page before we can enforce either
// limit. Count the stream instead, even after the visible text is full.
async function pageText(page, remaining) {
  const reader = page.streamTextContent().getReader();
  let text = '', truncated = false, count = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    count += chunk.value.items.length;
    if (count > remaining) {
      await reader.cancel(new Error('PDF text item limit reached.'));
      return null;
    }
    if (truncated) continue;
    for (const { str, hasEOL } of chunk.value.items) {
      if (typeof str !== 'string') continue;
      const value = text ? str : str.trimStart();
      const room = MAX_TEXT_CHARS - text.length;
      text += value.slice(0, room);
      if (value.length > room && /\S/.test(value.slice(room))) {
        truncated = true;
        break;
      }
      if (text && hasEOL && text.length < MAX_TEXT_CHARS) text += '\n';
    }
  }
  if (truncated && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return { text: text.trimEnd(), truncated, count };
}

async function parse(bytes, checkPages) {
  let task;
  try {
    task = getDocument({ data: bytes, useSystemFonts: false,
      disableFontFace: true, isEvalSupported: false, verbosity: 0,
      stopAtErrors: true });
    const document = await task.promise;
    if (checkPages) {
      // A readable catalog can still refer to missing pages. Resolve the
      // page dictionaries without extracting text or decoding any images.
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number);
        page.cleanup();
      }
      return document.numPages;
    }
    const items = [], warnings = [], noText = [], truncatedPages = [];
    // A longer document is read up to the page limit; the rest is named as omitted.
    const pages = Math.min(document.numPages, MAX_PAGES);
    if (document.numPages > MAX_PAGES) {
      warnings.push(`PDF page limit reached: the document has ${document.numPages} pages; pages ${MAX_PAGES + 1}-${document.numPages} omitted.`);
    }
    let textCount = 0, pagesRead = 0;
    for (let pageNumber = 1; pageNumber <= pages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await pageText(page, MAX_TEXT_ITEMS - textCount);
      page.cleanup();
      if (!content) {
        warnings.push(`PDF text item limit reached; pages ${pageNumber}-${pages} omitted.`);
        break;
      }
      pagesRead = pageNumber;
      textCount += content.count;
      const { text, truncated } = content;
      // getOperatorList can decode every scan at full resolution just to
      // distinguish an image from a blank page. Report what the text layer tells us.
      if (!text) { noText.push(pageNumber); continue; }
      if (truncated) truncatedPages.push(pageNumber);
      items.push({ page: pageNumber, text });
    }
    return boundedResult(items, pagesRead, warnings, truncatedPages, noText);
  } catch (error) {
    if (error.name === 'PasswordException' || /password/i.test(error.name)) throw new Error('Encrypted PDF; password-protected extraction unavailable.');
    throw new Error('Malformed or unsupported PDF; extraction unavailable.');
  } finally {
    if (task) await task.destroy();
  }
}

// One job at a time. parse destroys its loading task before we reply, so a
// worker can serve the next document without keeping the previous one open.
parentPort.on('message', async ({ job, bytes, checkPages }) => {
  try {
    const result = await parse(bytes, checkPages);
    parentPort.postMessage({ job, result });
  } catch (error) {
    parentPort.postMessage({ job, error: error.message });
  }
});
// PDF.js is loaded. The host starts a document's time limit from here.
parentPort.postMessage({ ready: true });
