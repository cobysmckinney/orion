// The OCR engine: Tesseract as WebAssembly (tesseract-wasm) with its English
// data (@tesseract.js-data/eng), both read from node_modules. The package
// fetches its program itself unless it is given the bytes, so it always is;
// nothing here uses the network. Runs in the OCR worker (src/ocr/worker.js).
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { cleanPage, hasInk, PALE, rotateRaster, strayMarks, unreadLetters, wordMarks } from "./raster.js";

const PROGRAM = new URL("tesseract-core.wasm", import.meta.resolve("tesseract-wasm"));
const LANGUAGE = new URL(import.meta.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"));
const MAX_LANGUAGE_BYTES = 20_000_000;

// Tesseract's page layouts: found by itself, one block of lines, or one line.
const AUTOMATIC = "3", ONE_BLOCK = "6", ONE_LINE = "7";
const LINE_END = 2;
// Under this, a page may be sideways or upside down, and is turned to check.
const DOUBTFUL = 0.7;

export async function createEngine() {
  const { createOCREngine, supportsFastBuild } = await import("tesseract-wasm");
  if (!supportsFastBuild()) throw new Error("This computer's processor cannot run the text reader.");
  const engine = await createOCREngine({ wasmBinary: readFileSync(PROGRAM) });
  engine.loadModel(gunzipSync(readFileSync(LANGUAGE), { maxOutputLength: MAX_LANGUAGE_BYTES }));
  return engine;
}

function load(engine, { width, height, gray }) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let at = 0, to = 0; at < gray.length; at++, to += 4) data[to] = data[to + 1] = data[to + 2] = gray[at];
  engine.loadImage({ width, height, data });
}

// Words with their line ends, height and confidence (0 to 1).
function recognize(engine, raster, layout) {
  load(engine, raster);
  // The engine resets the layout with each image.
  engine.setVariable("tessedit_pageseg_mode", layout);
  const lines = [], empty = [];
  let line = [];
  for (const { text, confidence, rect, flags } of engine.getTextBoxes("word")) {
    if (text.trim()) line.push({ text: text.trim(), confidence, ...rect });
    else empty.push(rect);
    if (flags & LINE_END && line.length) { lines.push(line); line = []; }
  }
  if (line.length) lines.push(line);
  joinPieces(lines);
  return { lines, empty, confidence: meanConfidence(lines.flat()), words: lines.flat().length };
}

const height = ({ top, bottom }) => bottom - top;
const box = (words) => ({ left: Math.min(...words.map(({ left }) => left)), right: Math.max(...words.map(({ right }) => right)),
  top: Math.min(...words.map(({ top }) => top)), bottom: Math.max(...words.map(({ bottom }) => bottom)) });

// The automatic layout can cut a line in pieces and list them apart. Pieces
// on one line with no more than a word's space between them are put together;
// columns stand further apart.
export function joinPieces(lines) {
  const boxes = lines.map(box);
  for (let index = 0; index < lines.length; index++) for (let other = 0; other < lines.length; other++) {
    if (other === index || !lines[index].length || !lines[other].length) continue;
    const a = boxes[index], b = boxes[other], tall = Math.min(height(a), height(b)), gap = b.left - a.right;
    const together = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > tall * 0.6 && Math.max(height(a), height(b)) < tall * 2;
    if (!together || gap < -tall * 0.5 || gap > tall * 0.8) continue;
    const joined = [...lines[index], ...lines[other]], at = Math.min(index, other);
    // Cut inside a word.
    if (gap < tall * 0.08) {
      const [before, after] = joined.splice(lines[index].length - 1, 2);
      joined.splice(lines[index].length - 1, 0, { ...before, ...box([before, after]), text: before.text + after.text, confidence: Math.min(before.confidence, after.confidence) });
    }
    lines[Math.max(index, other)] = [];
    lines[at] = joined;
    boxes[at] = box(joined);
    // Look for the next piece from the start.
    index = at - 1;
    break;
  }
  for (let index = lines.length - 1; index >= 0; index--) if (!lines[index].length) lines.splice(index, 1);
}

// Longer words count for more.
function meanConfidence(words) {
  let sum = 0, letters = 0;
  for (const { text, confidence } of words) { sum += confidence * text.length; letters += text.length; }
  return letters ? sum / letters : 0;
}

// Automatic layout reads a table without lines column by column and can skip
// a narrow column. Such a page has several rows made of short separate pieces.
export function looksTabular(lines) {
  const pieces = lines.map((words) => ({ words: words.length, top: Math.min(...words.map(({ top }) => top)), bottom: Math.max(...words.map(({ bottom }) => bottom)) }))
    .sort((a, b) => a.top + a.bottom - b.top - b.bottom);
  const rows = [];
  for (const piece of pieces) {
    const row = rows.at(-1), middle = (piece.top + piece.bottom) / 2;
    if (row && middle < row[0].bottom && middle > row[0].top) row.push(piece);
    else rows.push([piece]);
  }
  return rows.filter((row) => row.length > 1 && row.reduce((sum, { words }) => sum + words, 0) / row.length <= 3).length >= 3;
}

// A row of dark marks as short as an amount counts. Pale ones can be a photo's,
// so there have to be more.
const MISSED_DARK = 5, MISSED_PALE = 8, UNSURE = 0.6;

// Text that runs up the margin is read as a letter on each line, and the first
// digits of a column of amounts as one line that runs down the page.
export function stackedLetters(lines) {
  const down = lines.map((words) => ({ ...box(words), letters: words.reduce((sum, { text }) => sum + text.length, 0) }))
    .filter(({ left, right, top, bottom, letters }) => letters >= 3 && bottom - top > (right - left) * 1.5);
  if (down.length) return down.length;
  let longest = 0, run = 0, before = null;
  for (const words of lines) {
    const now = box(words), one = words.length === 1 && words[0].text.length <= 2;
    const below = one && before && now.top >= before.top && now.top - before.bottom < height(now) * 1.5 && now.left < before.right && now.right > before.left;
    run = one ? (below ? run + 1 : 1) : 0;
    if (one && /\d/.test(words[0].text)) run = Math.max(0, run - 0.5);
    longest = Math.max(longest, run);
    before = one ? now : null;
  }
  return longest >= 4 ? longest : 0;
}

// What the engine left out: rows of marks outside the words, pieces of a line
// it cut off and returned without text, and pen or stamps over the text.
function missedLetters(raster, result) {
  const words = result.lines.flat(), dark = unreadLetters(raster, words), pale = unreadLetters(raster, words, PALE);
  const holes = result.empty.filter((rect) => words.some((word) => {
    const tall = Math.min(height(word), height(rect) * 2);
    return height(rect) < height(word) * 2 && Math.min(word.bottom, rect.bottom) - Math.max(word.top, rect.top) > height(rect) * 0.6 &&
      word.left - rect.right < tall && rect.left - word.right < tall;
  }) && hasInk(raster, rect, words)).length;
  return (dark >= MISSED_DARK || pale >= MISSED_PALE ? Math.max(dark, pale) : 0) + holes + strayMarks(raster, words) + stackedLetters(result.lines);
}

// An amount with a pen's ring around it comes back as a made-up word at the
// height of other words, and a line under a stamp as several. A photo's stand
// alone.
export function garbled({ lines }) {
  const words = lines.flat(), sure = words.filter(({ text, confidence }) => confidence > 0.8 && text.length >= 3);
  const beside = [], texts = new Set();
  let large = false;
  for (const word of words.filter(({ confidence }) => confidence < UNSURE)) {
    const near = sure.filter((other) => Math.min(word.bottom, other.bottom) - Math.max(word.top, other.top) > height(other) * 0.5);
    // The same unsure word again and again is print, such as the A4 of a list.
    if (!near.length || texts.has(word.text)) continue;
    texts.add(word.text);
    beside.push(word);
    large ||= word.text.length > 1 && near.every((other) => height(word) > height(other) * 1.8);
  }
  return large || beside.length > 2 || beside.filter(({ text }) => text.length > 3).length > 1 || beside.some(({ text, confidence }) => confidence < 0.35 && text.length > 2);
}

const layoutFor = (grid) => (grid ? ONE_BLOCK : AUTOMATIC);

// Reads a page again in the other layout when the first left something out or
// took a table for columns, and keeps the better result.
function settle(engine, { raster, grid }, first) {
  first.missed = missedLetters(raster, first);
  const doubt = garbled(first);
  if (!first.missed && !doubt && (grid || !looksTabular(first.lines))) return first;
  const second = recognize(engine, raster, layoutFor(!grid));
  second.missed = missedLetters(raster, second);
  second.across = !grid;
  if (first.missed !== second.missed) return second.missed < first.missed && second.confidence > first.confidence - 0.08 ? second : first;
  if (doubt && !garbled(second) && second.confidence > first.confidence) return second;
  return !grid && second.words >= first.words * 0.97 && second.confidence > first.confidence - 0.1 ? second : first;
}

// Whether several pieces of text stand beside each other, as columns, a table
// or a form do. The engine cannot tell which, so their order is a guess.
export function sideBySide(lines) {
  const pieces = lines.flatMap((words) => {
    const tall = Math.max(...words.map(height)), parts = [[words[0]]];
    for (const word of words.slice(1)) { if (word.left - parts.at(-1).at(-1).right > tall * 1.5) parts.push([word]); else parts.at(-1).push(word); }
    return parts.map(box);
  });
  return pieces.filter((a) => pieces.some((b) => b.left - a.right > height(a) * 0.8 && Math.abs(a.top + a.bottom - b.top - b.bottom) / 2 < Math.max(height(a), height(b)) * 1.3)).length >= 3;
}

// Lines as read, a tab for a wide gap (a table's columns) and an empty line
// for a wide space between lines.
function pageText(lines) {
  let text = "", before = null;
  for (const words of lines) {
    const tall = Math.max(...words.map(height)), top = Math.min(...words.map((word) => word.top));
    if (before) text += top - before.bottom > Math.max(tall, before.tall) * 1.2 ? "\n\n" : "\n";
    words.forEach((word, index) => {
      if (index) text += word.left - words[index - 1].right > tall * 1.5 ? "\t" : " ";
      text += word.text;
    });
    before = { bottom: Math.max(...words.map((word) => word.bottom)), tall };
  }
  return text;
}

// The engine can read lines that run up or down the page, but their words then
// come in the wrong order. Such words are taller than they are wide.
const sideways = ({ lines }) => {
  const long = lines.flat().filter(({ text }) => text.length >= 4);
  return long.length > 0 && long.filter((word) => height(word) > word.right - word.left).length > long.length / 2;
};

// The engine sometimes gives a digit twice ("1563.60" for 153.60) and is sure
// of it, or leaves out a point ("29275" for 292.75). A number with more or
// fewer characters than there are on the page is read again by itself, and
// called unsure when that does not settle it.
const NUMBER = /^[$€£(-]{0,2}\d[\d.,/-]*\d[)]?$/;
// In type where every character is as wide as the next, a number falls apart at
// its point or comma: "1,577." for 1,577.64, or "9,710." and "69". The rest
// stands beside it, as a word or as marks nobody read. A sentence that ends in
// "1,200." has neither, and a list may have "1. 25 chairs".
const GROUPS = String.raw`[$€£(-]{0,2}\d{1,3}(?:,\d{3})*`;
const CUT_AFTER = new RegExp(`^${GROUPS}[.,]$`), CUT_BEFORE = /^[.,]\d[\d.,]*[)]?$/, WHOLE_BEFORE = new RegExp(`^${GROUPS}$`);
const restFits = (text, rest) => (text.endsWith(".") ? /^\d\d[)]?$/ : /^\d{3}(?:[.,)]|$)/).test(rest);
function cutShort(raster, word, words) {
  const after = CUT_AFTER.test(word.text);
  if (!after && !CUT_BEFORE.test(word.text)) return false;
  const reach = Math.round(height(word) * 1.2), middle = (word.top + word.bottom) / 2;
  const box = { top: Math.max(0, word.top), bottom: Math.min(raster.height, word.bottom),
    left: Math.max(0, after ? word.right : word.left - reach), right: Math.min(raster.width, after ? word.right + reach : word.left) };
  const beside = words.find((other) => other !== word && other.top < middle && other.bottom > middle && other.left < box.right && other.right > box.left);
  if (beside) return after ? restFits(word.text, beside.text) : WHOLE_BEFORE.test(beside.text);
  return hasInk(raster, box, words);
}

// In smaller print the marks run together or fall apart.
const MAX_READ_AGAIN = 60, COUNTED_HEIGHT = 20;
function checkNumbers(engine, raster, lines) {
  let again = 0;
  const words = lines.flat();
  const items = new Set(lines.filter((line) => line.length > 2 && /^\d{1,2}\.$/.test(line[0].text)).map(([number]) => number));
  for (const word of words) {
    if (!items.has(word) && cutShort(raster, word, words)) { word.confidence = Math.min(word.confidence, 0.5); continue; }
    if (!NUMBER.test(word.text)) continue;
    const { raster: part, count } = wordMarks(raster, word);
    if (word.text.length === count || (word.text.length < count && height(word) < COUNTED_HEIGHT)) continue;
    const text = ++again > MAX_READ_AGAIN ? "" : recognize(engine, part, ONE_LINE).lines.flat().map((piece) => piece.text).join("");
    if (text.length === count && NUMBER.test(text)) word.text = text;
    else word.confidence = Math.min(word.confidence, 0.5);
  }
}

// Several long words read with confidence: the page is the right way up,
// however poor the rest is.
const upright = ({ lines }) => lines.flat().filter(({ text, confidence }) => confidence > 0.85 && /^[a-z]{4,}$/i.test(text)).length >= 6;

// Reads one page: { blank: true } or { text, confidence, words, turned,
// missed, columns, letter }. missed is set when marks that look like letters
// were not read; columns is "across" or "down" when text stands side by side
// and was read that way; letter is the usual height of a word in pixels.
export function readPage(engine, page) {
  const clean = cleanPage(page);
  if (clean.blank && !clean.unread) return { blank: true };
  const layout = layoutFor(clean.grid);
  let best = { ...recognize(engine, clean.raster, layout), turned: 0, raster: clean.raster };
  const turns = sideways(best) ? [90, 270] : best.confidence < DOUBTFUL && !upright(best) ? [180, 90, 270] : [];
  for (const turned of turns) {
    const raster = rotateRaster(clean.raster, turned), result = recognize(engine, raster, layout);
    if (sideways(result)) continue;
    if (result.confidence > best.confidence + (sideways(best) ? -0.1 : 0.1)) best = { ...result, turned, raster };
    if (!sideways(best) && (best.confidence >= DOUBTFUL || upright(best))) break;
  }
  const { turned, raster } = best, result = settle(engine, { raster, grid: clean.grid }, { ...best, across: clean.grid });
  checkNumbers(engine, raster, result.lines);
  const heights = result.lines.flat().map(height).sort((a, b) => a - b);
  return { text: pageText(result.lines), letter: heights[heights.length >> 1], confidence: result.confidence, turned, missed: result.missed > 0 || garbled(result) || clean.unread,
    columns: sideBySide(result.lines) ? (result.across ? "across" : "down") : null,
    words: result.lines.flat().map(({ text, confidence }) => ({ text, confidence })) };
}
