// Text that is plain to see and was lost without a word (#1602): pale print,
// pen and stamps, white text on a tint. It is read, or its page is listed
// with signs of missed text. Clean pages are never listed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, modelEnv } from "./helpers/fixture-home.js";
import { flatPicture, scanPdf } from "./fixtures/ocr/scan-pdf.js";
import { cropped, fill, inverted, paler, placed, resized, ringed, stamped, struck, tilted } from "./fixtures/ocr/pages.js";
import { readPng } from "../src/ocr/png.js";
import { cleanPage, createRaster, strayMarks } from "../src/ocr/raster.js";
import { garbled, stackedLetters } from "../src/ocr/engine.js";

const { workspace } = fixtureHome("ocr-missed", { workspace: true, env: modelEnv });
const { default: scans, scanResult } = await import("../src/features/scans.js");
const picture = (name) => readPng(readFileSync(new URL(`./fixtures/ocr/${name}`, import.meta.url)), 1e7);
let count = 0;
async function readAll(pages) {
  const path = join(workspace, `missed-${count++}.pdf`);
  writeFileSync(path, scanPdf(pages.map((page) => ({ picture: flatPicture(page), width: page.width / 4, height: page.height / 4 }))));
  const result = await scans.handlers.read_scanned_pages({ path });
  assert.equal(result.pages?.length, pages.length, JSON.stringify(result));
  return result;
}
// An invoice at 300 dpi: a heading at 700, five rows 90 apart, three totals.
const invoice = () => picture("invoice.png");
const HEADING = [180, 700, 2170, 90], TOTALS = [1500, 1300, 850, 260];
const ROWS = ["146.00", "378.00", "51.00", "48.75", "277.20"], SUMS = ["900.95", "180.19", "$1,081.14"];
const has = (page, texts, name) => { for (const text of texts) assert.ok(page.ocr_text.includes(text), `${name}: no ${text} in ${page.ocr_text}`); };
const word = (text, left, top, right, bottom, confidence = 0.9) => ({ text, left, top, right, bottom, confidence });
const MISSED = /look like text were not read, so words or lines can be missing/;

test("no result says that all the text was read", async () => {
  const result = await readAll([picture("letter.png")]);
  assert.equal(result.all_pages_read, true);
  assert.equal("complete" in result, false);
  assert.match(result.note, /can miss pale print, stamps, handwriting and text on colored backgrounds without noticing/);
  assert.match(result.note, /never conclude that something is not on the page because it is not in ocr_text/);
  // Every page was read, and two of them badly or in part.
  const page = (number, more) => ({ page: number, text: "Total", confidence: 95, unsure: [], ...more });
  const doubted = scanResult({ path: "a.pdf", asked: null, pages: [page(1, { missed: true }), page(2), page(3, { confidence: 80 })], document: { sha: "", format: "pdf", pageCount: 3 } });
  assert.equal(doubted.all_pages_read, true);
  assert.equal(doubted.pages_with_signs_of_missed_text, "1, 3");
  assert.equal(scans.present.read_scanned_pages.summary(doubted), "OCR · 3 pages · partly read");
});

test("clean invoices, newsletters and letters are read and never listed", { timeout: 240_000 }, async () => {
  const grid = (page) => {
    for (let row = 0; row <= 6; row++) fill(page, 180, 700 + row * 90, 2170, 3, 0);
    for (const x of [180, 1220, 1520, 1920, 2350]) fill(page, x, 700, 3, 543, 0);
    return page;
  };
  // At 300, 200 and 150 dpi.
  const banded = () => inverted(invoice(), ...HEADING);
  const result = await readAll([invoice(), resized(invoice(), 0.5), resized(grid(invoice()), 0.67), resized(grid(invoice()), 0.5), banded(), resized(banded(), 0.67)]);
  for (const page of result.pages) has(page, [...ROWS, ...SUMS, "Unit price"], `page ${page.page}`);
  const others = await readAll([picture("newsletter.png"), resized(picture("newsletter.png"), 0.75), picture("letter.png"), resized(picture("letter.png"), 0.6)]);
  has(others.pages[0], ["many see room board time after", "of two years after it or"], "newsletter");
  for (const found of [result, others]) {
    assert.equal(found.pages_with_signs_of_missed_text, undefined, JSON.stringify(found.pages.map(({ notes, confidence_percent: sure }) => [notes, sure])));
    assert.equal(found.all_pages_read, true);
  }
});

test("pale print is read beside black print, and on a page that is pale all over", { timeout: 120_000 }, async () => {
  const result = await readAll([...[180, 210].map((shade) => paler(invoice(), shade, TOTALS)), ...[220].map((shade) => paler(resized(invoice(), 0.67), shade))]);
  for (const page of result.pages) has(page, [...ROWS, ...SUMS], `page ${page.page}`);
  assert.equal(cleanPage(paler(picture("letter.png"), 220)).blank, false, "a faded page is not blank");
  assert.equal(cleanPage(fill(createRaster(2000, 2000), 900, 900, 20, 40, 205)).blank, false, "nor one with a single pale mark");
  // The lines of a pale table, and pale totals that end a tilted page.
  const table = invoice();
  for (let row = 0; row <= 6; row++) fill(table, 180, 695 + row * 90, 2170, 6, 0);
  const others = await readAll([paler(resized(table, 0.5), 215), tilted(paler(fill(invoice(), 0, 1570, 2550, 330, 255), 200, TOTALS), 1.5)]);
  for (const page of others.pages) has(page, [...ROWS, ...SUMS], `other page ${page.page}`);
  assert.equal(others.pages_with_signs_of_missed_text, undefined);
});

test("a pen's ring or stroke over figures is reported, and a stamp too", { timeout: 120_000 }, async () => {
  const stamp = () => cropped(invoice(), 1695, 85, 340, 75);
  const pages = { "a ring around the total": ringed(invoice(), 2080, 1515, 230, 60), "a stroke across the table": struck(invoice(), 700, 800, 2250, 1230),
    "a stamp over the totals": stamped(invoice(), stamp(), 1400, 1150, 2.5, -15, 170), "a stamp on empty paper": stamped(invoice(), stamp(), 200, 1250, 2.5, -20, 90) };
  const result = await readAll(Object.values(pages));
  Object.keys(pages).forEach((name, index) => assert.match((result.pages[index].notes ?? []).join(" "), MISSED, name));
  assert.equal(result.pages_with_signs_of_missed_text, "1-4");
  // Two letters of a stamp read as a word do not account for it.
  const page = cropped(stamped(invoice(), stamp(), 1400, 1150, 2.5, -15, 170), 1300, 1000, 1200, 660);
  const print = [word("277.20", 800, 80, 920, 115), word("900.95", 800, 320, 920, 355), word("180.19", 800, 400, 920, 435)];
  assert.ok(strayMarks(page, print) > 0);
  assert.ok(strayMarks(page, [...print, word("Ol", 100, 100, 1000, 560, 0.85)]) > 0);
  // Nor does a word that is only the first part of it.
  const empty = stamped(createRaster(1300, 660), stamp(), 100, 150, 2.5, -15, 170), beside = print.map((each) => ({ ...each, left: each.left + 300, right: each.right + 300 }));
  assert.ok(strayMarks(empty, [...beside, word("Inv", 100, 100, 520, 660)]) > 0);
  assert.equal(strayMarks(empty, [...beside, word("Invoice", 100, 100, 1000, 660)]), 0);
});

test("a made-up word beside clear ones is a sign of missed text, an unsure one is not", () => {
  const line = (top, ...more) => [word("Paper", 0, top, 100, top + 30), ...more.map(([text, sure, tall = 30], at) => word(text, 200 + at * 200, top, 300 + at * 200, top + tall, sure))];
  assert.equal(garbled({ lines: [0, 50, 100, 150].map((top) => line(top, ["A4", 0.5])) }), false, "the same print on four lines");
  assert.equal(garbled({ lines: [0, 50, 100].map((top, at) => line(top, [["A4", "=~", "|1"][at], 0.5])) }), true);
  assert.equal(garbled({ lines: [line(0, ["Ces", 0.5, 70])] }), true, "a ring read as a word");
  const heading = [word("Millhaven", 0, 200, 400, 270), word("Joinery", 420, 200, 700, 270, 0.5)];
  assert.equal(garbled({ lines: [line(0), line(50), line(100), heading] }), false, "an unsure word of a heading");
});

test("white text on a colored heading is read, and dark text on a tint stays", { timeout: 120_000 }, async () => {
  // Black text becomes white and paper the shade.
  const tinted = (shade, ink) => {
    const page = invoice(), [left, top, width, height] = HEADING;
    for (let y = top; y < top + height; y++) for (let at = y * page.width + left; at < y * page.width + left + width; at++) page.gray[at] = shade + (ink - shade) * (255 - page.gray[at]) / 255;
    return page;
  };
  // A table's black line close below the text.
  const [left, top, width] = HEADING, ruled = fill(tinted(170, 255), left, top + 78, width, 12, 0);
  const result = await readAll([tinted(187, 255), tinted(170, 255), tinted(140, 255), tinted(180, 0), ruled]);
  for (const page of result.pages) has(page, ["Description", "Unit price", "Amount", ...ROWS, ...SUMS], `page ${page.page}`);
  assert.equal(result.pages_with_signs_of_missed_text, undefined);
  // A tinted area that is no rectangle is only reported: a heading and a
  // column below it.
  const column = fill(createRaster(330, 560), 0, 0, 330, 560, 170), corner = tinted(170, 255);
  for (const top of [20, 200, 380]) placed(column, cropped(corner, 190, 700, 330, 90), 0, top);
  const { pages: [page] } = await readAll([placed(corner, column, 180, 789)]);
  assert.ok(!page.ocr_text.includes("Description"), "still not read");
  assert.match(page.notes.join(" "), MISSED);
});

test("text up the margin and digits read down a column are signs of missed text", () => {
  const stack = (texts, step) => texts.map((text, row) => [word(text, 100, row * step, 130, row * step + 30)]);
  assert.ok(stackedLetters(stack(["I", "N", "V", "O", "I"], 40)));
  assert.equal(stackedLetters(stack(["4", "2", "1", "7", "3"], 40)), 0, "a column of single figures");
  assert.equal(stackedLetters(stack(["I", "N", "V", "O", "I"], 200)), 0, "too far apart");
  assert.equal(stackedLetters(stack(["I", "a", "paper", "to", "of", "an"], 40)), 0);
  assert.ok(stackedLetters([[word("w", 100, 0, 130, 40), word("NNW", 100, 60, 130, 240)]]), "one line down the page");
  assert.equal(cleanPage(createRaster(1300, 560)).blank, true);
});
