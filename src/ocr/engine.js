// The OCR engine: Tesseract as WebAssembly (tesseract-wasm) with its English
// data (@tesseract.js-data/eng), both read from node_modules. The package
// fetches its program itself unless it is given the bytes, so it always is;
// nothing here uses the network. Runs in the OCR worker (src/ocr/worker.js).
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { cleanPage, rotateRaster } from "./raster.js";

const PROGRAM = new URL("tesseract-core.wasm", import.meta.resolve("tesseract-wasm"));
const LANGUAGE = new URL(import.meta.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"));
const MAX_LANGUAGE_BYTES = 20_000_000;

// Tesseract's page layouts: found by itself, or one block of lines.
const AUTOMATIC = "3", ONE_BLOCK = "6";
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
  const lines = [];
  let line = [];
  for (const { text, confidence, rect, flags } of engine.getTextBoxes("word")) {
    if (text.trim()) line.push({ text: text.trim(), confidence, ...rect });
    if (flags & LINE_END && line.length) { lines.push(line); line = []; }
  }
  if (line.length) lines.push(line);
  return { lines, confidence: meanConfidence(lines.flat()), words: lines.flat().length };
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

function read(engine, { raster, grid }) {
  const first = recognize(engine, raster, grid ? ONE_BLOCK : AUTOMATIC);
  if (grid || !looksTabular(first.lines)) return first;
  const second = recognize(engine, raster, ONE_BLOCK);
  return second.words >= first.words && second.confidence > first.confidence - 0.1 ? second : first;
}

const height = ({ top, bottom }) => bottom - top;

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

// Reads one page: { blank: true } or { text, confidence, words, turned }.
export function readPage(engine, page) {
  const clean = cleanPage(page);
  if (clean.blank) return { blank: true };
  let best = { ...read(engine, clean), turned: 0 };
  if (best.confidence < DOUBTFUL) {
    for (const turned of [90, 180, 270]) {
      const result = read(engine, { grid: clean.grid, raster: rotateRaster(clean.raster, turned) });
      if (result.confidence > best.confidence + 0.1) best = { ...result, turned };
      if (best.confidence >= DOUBTFUL) break;
    }
  }
  const words = best.lines.flat();
  return { text: pageText(best.lines), confidence: best.confidence, turned: best.turned,
    words: words.map(({ text, confidence }) => ({ text, confidence })) };
}
