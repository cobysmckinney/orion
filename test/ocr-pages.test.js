// What the OCR clean-up does to a page before it is read (#1602): tilt, ruled
// tables, dark areas, a desk under the paper, and what it says when part of
// the page was not read.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, modelEnv } from "./helpers/fixture-home.js";
import { flatPicture, pngFile, scanPdf } from "./fixtures/ocr/scan-pdf.js";
import { cropped, fill, inverted, photo, photographed, placed, tilted } from "./fixtures/ocr/pages.js";
import { readPng } from "../src/ocr/png.js";
import { drawnScale } from "../src/ocr/limits.js";
import { cleanPage, createRaster, paintImage, shrink } from "../src/ocr/raster.js";
import { joinPieces, readPage, sideBySide } from "../src/ocr/engine.js";

const { workspace } = fixtureHome("ocr-pages", { workspace: true, env: modelEnv });
const { default: scans } = await import("../src/features/scans.js");
const picture = (name) => readPng(readFileSync(new URL(`./fixtures/ocr/${name}`, import.meta.url)), 1e7);
const save = (name, data) => { const path = join(workspace, name); writeFileSync(path, data); return path; };
const read = (path) => scans.handlers.read_scanned_pages({ path });
let count = 0;
const readAll = async (pages) => {
  const result = await read(save(`pages-${count++}.pdf`, scanPdf(pages.map((page) => ({ picture: flatPicture(page), width: page.width / 4, height: page.height / 4 })))));
  assert.equal(result.pages?.length, pages.length, JSON.stringify(result));
  return result;
};
// The mono font's o and w look the same in both sizes.
const figures = (page) => rows(page).map((row) => row.replaceAll("\t", " ").toLowerCase());
const rows = (page) => page.ocr_text.split("\n").filter(Boolean);

// Eleven lines of 50-pixel letters, 85 pixels apart, on a letter page at 300 dpi.
const LINES = ["finished customer reading annual cost delivery", "figures library repair delivery committee figures", "the supply budget harbor 27.83 repair",
  "the figures service library office committee", "$59,975.37 payment harbor table harbor service", "payment quarter repair shelving summary $43,917.92",
  "office printed manager order meeting members", "printed schedule address review letter street", "manager $85,520.13 council payment service council",
  "schedule council delivery $79,607.74 letter review", "early printed harbor the order balance"];
const LETTER = ["Harbor Street Library", "The committee met on Tuesday to review the plan", "for the new reading room. The roof repair cost",
  "$18,450 and finished two weeks early.", "Shelving order HS-2047 is due by 2 April."];
const FIGURES = ["Item Qty Unit price Total Order", "Water 20 1618.83 198.09 2195.12", "Council 75 238.64 880.04 353.55", "Contract 9 986.11 2258.54 243.72",
  "Cost 29 2584.80 2388.07 2364.74", "Schedule 7 906.05 2281.17 1187.53", "Weeks 70 483.73 1264.71 2794.23", "Repair 75 2340.81 770.47 400.70", "Reading 73 245.79 844.63 2787.68"].map((row) => row.toLowerCase());

test("a page tilted either way is straightened, and every line is read", { timeout: 120_000 }, async () => {
  const page = picture("lines.png");
  // A quarter of the pixels is enough to find the angle.
  const small = shrink({ ...page, alpha: null }, 2, 2);
  for (const degrees of [1, 2, 3, 4, 5, 6, 7, 8]) for (const turn of [degrees, -degrees]) {
    const { tilt } = cleanPage(tilted(small, turn));
    assert.ok(Math.abs(tilt - turn) < 0.2, `${turn} degrees was taken for ${tilt}`);
  }
  assert.equal(cleanPage(small).tilt, 0, "a straight page is not drawn again");
  const result = await readAll([4, -4, 6, 8, -8].map((degrees) => tilted(page, degrees)));
  result.pages.forEach((read) => assert.deepEqual(rows(read), LINES));
  assert.equal(result.pages_with_signs_of_missed_text, undefined);
});

test("a photo of a page on a dark desk is read without the desk", async () => {
  const sheet = fill(createRaster(1500, 1300), 0, 0, 1500, 1300, 225), letter = picture("letter.png");
  letter.gray = letter.gray.map((value) => value * 225 / 255);
  for (const top of [60, 660]) placed(sheet, letter, 100, top);
  const result = await readAll([4, 30].map((degrees) => photographed(tilted(sheet, degrees, { width: 2400, height: 2400, ground: 80 }))));
  result.pages.forEach((page) => assert.deepEqual(rows(page), [...LETTER, ...LETTER]));
  assert.equal(result.pages_with_signs_of_missed_text, undefined);
});

test("text under a deep shadow is never taken for the desk", async () => {
  const page = fill(createRaster(1700, 1400), 0, 0, 1700, 1400, 255);
  placed(page, picture("letter.png"), 100, 100);
  for (let y = 0, at = 0; y < page.height; y++) for (let x = 0; x < page.width; x++, at++) page.gray[at] = page.gray[at] * (0.3 + 0.7 * Math.min(1, x / 1500)) * 0.9 + 10;
  assert.deepEqual(rows((await readAll([page])).pages[0]), LETTER);
});

test("a photo or a logo beside the text does not make the page incomplete", async () => {
  const page = (extra, left, top) => placed(placed(createRaster(1700, 1500), picture("letter.png"), 100, 60), extra, left, top);
  const logo = inverted(fill(fill(createRaster(500, 300), 0, 0, 220, 220, 0), 260, 60, 200, 60, 90), 60, 60, 100, 100);
  const result = await readAll([page(photo(1300, 700), 200, 720), page(logo, 300, 900)]);
  for (const read of result.pages) {
    assert.deepEqual(rows(read).slice(0, 5), LETTER);
    assert.equal(read.low_confidence, undefined, `${read.confidence_percent}: ${read.ocr_text}`);
    assert.ok(!(read.notes ?? []).some((note) => /not read/.test(note)), read.notes?.join(" "));
  }
  assert.equal(result.pages_with_signs_of_missed_text, undefined);
});

test("table lines of any width leave the figures as they are", { timeout: 60_000 }, async () => {
  const ruled = (width) => {
    const page = picture("figures.png");
    for (let row = 0; row <= 9; row++) fill(page, 60, 60 + row * 90 - (width >> 1), 2100, width, 0);
    for (let column = 0; column <= 5; column++) fill(page, 60 + column * 420 - (width >> 1), 60, width, 810, 0);
    return page;
  };
  const result = await readAll([0, 1, 2, 4, 6, 8].map(ruled));
  result.pages.forEach((page, index) => assert.deepEqual(figures(page), FIGURES, `table ${index}`));
});

test("the lines and boxes of a form leave no letters behind", async () => {
  const page = createRaster(2550, 1000), letter = picture("letter.png");
  const box = (left, top, width, height) => {
    for (const y of [top, top + height]) fill(page, left, y, width + 4, 4, 0);
    for (const x of [left, left + width]) fill(page, x, top, 4, height, 0);
  };
  [69, 151, 233, 314, 397].forEach((top, index) => {
    placed(page, cropped(letter, 0, top, 1300, 42), 300, 124 + index * 150);
    box(250, 100 + index * 150, 1400, 90);
    box(1800, 100 + index * 150, 100, 90);
  });
  assert.deepEqual(rows((await readAll([page])).pages[0]), LETTER);
});

test("light text in a dark heading is read, and in a dark area of another shape at least reported", async () => {
  const table = () => picture("figures.png");
  const heading = inverted(table(), 60, 62, 2100, 86);
  // A dark column and a dark row together: no rectangle to turn.
  const angle = inverted(inverted(table(), 40, 40, 2140, 110), 40, 150, 330, 740);
  const result = await readAll([heading, angle]);
  assert.deepEqual(figures(result.pages[0]), FIGURES);
  assert.ok(!/Weeks/.test(result.pages[1].ocr_text), "still not read");
  assert.match(result.pages[1].notes.join(" "), /not read, so words or lines can be missing/);
  assert.equal(result.pages_with_signs_of_missed_text, "2");
  assert.match(result.warnings.join(" "), /Page 2 may have text that was not read/);
});

// An engine that returns what the test says: one list of lines for each time
// a page is recognized. A word is [text, left, top, right, bottom, confidence].
const engineWith = (...answers) => ({ layouts: [], loadImage() {}, setVariable(_name, value) { this.layouts.push(value); },
  getTextBoxes: () => answers.shift().flatMap((line) => line.map(([text, left, top, right, bottom, confidence = 0.95], index) =>
    ({ text, confidence, rect: { left, top, right, bottom }, flags: index === line.length - 1 ? 2 : 0 }))) });
// Two lines of eight marks the size of letters.
const twoLines = () => {
  const page = createRaster(2000, 1000);
  for (const top of [200, 400]) for (let mark = 0; mark < 8; mark++) fill(page, 200 + mark * 50, top, 25, 40, 0);
  return page;
};
const FIRST = [["abcd", 195, 195, 380, 245], ["efgh", 395, 195, 580, 245]], SECOND = [["ijkl", 195, 395, 380, 445], ["mnop", 395, 395, 580, 445]];

test("a line the engine skips is read in another layout, or reported", () => {
  const retried = engineWith([FIRST], [FIRST, SECOND]);
  const found = readPage(retried, twoLines());
  assert.deepEqual(retried.layouts, ["3", "6"]);
  assert.equal(found.text.replace(/\n+/g, "|"), "abcd efgh|ijkl mnop");
  assert.equal(found.missed, false);
  assert.equal(readPage(engineWith([FIRST], [FIRST]), twoLines()).missed, true);
  assert.equal(readPage(engineWith([FIRST, SECOND]), twoLines()).missed, false);
  // So is a made-up word beside clear ones, unless the other layout has it clear.
  const madeUp = [FIRST, [["ijkl", 195, 395, 380, 445], ["Coosoa", 395, 395, 580, 445, 0.3]]];
  assert.equal(readPage(engineWith(madeUp, madeUp), twoLines()).missed, true);
  assert.equal(readPage(engineWith(madeUp, [FIRST, SECOND]), twoLines()).missed, false);
});

test("a piece of a line that comes back empty counts as not read", () => {
  const cut = [["389", 195, 195, 330, 245], ["", 345, 195, 430, 245], ["325", 445, 195, 580, 245]];
  assert.equal(readPage(engineWith([cut, SECOND], [cut, SECOND]), twoLines()).missed, true);
  // An empty box with no ink in it is only a gap.
  const gap = [...FIRST, ["", 590, 195, 620, 245]];
  assert.equal(readPage(engineWith([gap, SECOND]), twoLines()).missed, false);
});

test("a number with more or fewer characters than the page has is read again, and else called unsure", () => {
  // Six marks: three digits, a point and two digits, the first two touching.
  const number = () => {
    const page = fill(twoLines(), 190, 190, 400, 60, 255);
    for (const [left, wide] of [[200, 58], [264, 26], [328, 26], [360, 26]]) fill(page, left, 200, wide, 40, 0);
    return fill(page, 306, 230, 8, 10, 0);
  };
  const line = (text) => [[[text, 195, 195, 390, 245, 0.96]], SECOND];
  const words = (...answers) => readPage(engineWith(...answers), number()).words.slice(0, 1);
  assert.deepEqual(words(line("1563.60"), [[["153.60", 20, 20, 200, 60, 0.9]]]), [{ text: "153.60", confidence: 0.96 }]);
  assert.deepEqual(words(line("1563.60"), [[["1563.60", 20, 20, 200, 60, 0.9]]]), [{ text: "1563.60", confidence: 0.5 }]);
  assert.deepEqual(words(line("153.60")), [{ text: "153.60", confidence: 0.96 }], "read once");
  // A point left out.
  assert.deepEqual(words(line("15360"), [[["153.60", 20, 20, 200, 60, 0.9]]]), [{ text: "153.60", confidence: 0.96 }]);
  assert.deepEqual(words(line("15360"), [[["15360", 20, 20, 200, 60, 0.9]]]), [{ text: "15360", confidence: 0.5 }]);
});

test("a number cut at its point or comma is called unsure, a sentence that ends in one is not", () => {
  // "1,577" and a point, and in some pages two digits after it.
  const page = (rest) => {
    const drawn = fill(twoLines(), 190, 190, 400, 60, 255);
    for (const left of [200, 240, 272, 304]) fill(drawn, left, 200, 26, 40, 0);
    fill(drawn, 229, 230, 8, 14, 0); fill(drawn, 336, 232, 8, 8, 0);
    if (rest) for (const left of [362, 394]) fill(drawn, left, 200, 26, 40, 0);
    return drawn;
  };
  const sure = (rest, ...words) => readPage(engineWith([words, SECOND]), page(rest)).words.filter(({ confidence }) => confidence > 0.5).map(({ text }) => text).slice(0, -2);
  const amount = ["1,577.", 195, 195, 346, 245], cents = ["64", 358, 195, 424, 245];
  assert.deepEqual(sure(true, amount), [], "the cents were not read");
  assert.deepEqual(sure(true, amount, cents), ["64"], "the cents stand apart");
  assert.deepEqual(sure(false, amount), ["1,577."], "the end of a sentence");
  assert.deepEqual(sure(true, amount, ["We", 358, 195, 424, 245]), ["1,577.", "We"], "the next sentence");
  assert.deepEqual(sure(true, ["In", 200, 195, 260, 245], ["2026,", 268, 195, 346, 245], ["14", 358, 195, 424, 245]), ["In", "2026,", "14"], "a year and a number");
  const item = (text) => [text, 195, 195, 346, 245];
  assert.deepEqual(sure(true, item("1."), cents, ["chairs", 440, 195, 580, 245]), ["1.", "64", "chairs"], "an item of a list");
  assert.deepEqual(sure(true, item("9."), cents), ["64"], "a short amount in two pieces");
  // The first digits are missing.
  assert.deepEqual(sure(true, [",577.64", 227, 195, 424, 245]), []);
  assert.deepEqual(sure(true, ["1", 195, 195, 226, 245], [",577.64", 227, 195, 424, 245]), ["1"]);
});

test("a line cut in pieces is put together, and columns stay apart", () => {
  const word = (text, left, right, top = 0) => ({ text, left, right, top, bottom: top + 40, confidence: 0.9 });
  const lines = [[word("ivery", 262, 340)], [word("next", 0, 80, 100)], [word("report", 0, 120), word("del", 200, 260)], [word("column", 500, 620)]];
  joinPieces(lines);
  assert.deepEqual(lines.map((words) => words.map(({ text }) => text).join(" ")), ["report delivery", "next", "column"]);
  const pair = (top) => [[word("a", 0, 100, top)], [word("b", 400, 500, top)]];
  assert.equal(sideBySide([0, 100, 200].flatMap(pair)), true);
  assert.equal(sideBySide([[word("a", 0, 100), word("b", 120, 220)], [word("c", 0, 100, 100)]]), false);
});

test("the result says how text side by side was read", async () => {
  const page = createRaster(2900, 700), letter = picture("letter.png");
  placed(placed(page, letter, 60, 60), letter, 1540, 60);
  const [columns, table] = (await readAll([page, picture("figures.png")])).pages;
  assert.match(columns.notes[0], /one column after the other/);
  assert.match(table.notes[0], /straight across.*columns of text, their lines are mixed/);
});

test("PDF pages, PNG and JPEG are drawn to one size, and small print that was shrunk is reported", { timeout: 60_000 }, async () => {
  assert.equal(drawnScale(620, 8_000), 1, "a tall receipt keeps its size");
  assert.ok(Math.abs(drawnScale(3_000, 12_000) - Math.sqrt(1 / 3)) < 1e-9);
  assert.equal(drawnScale(100, 60_000), 0.5, "the engine's longest side");
  const small = createRaster(2_800, 14_000), letter = picture("letter.png");
  paintImage(small, { ...letter, alpha: null }, [letter.width * 0.8, 0, 0, -letter.height * 0.8, 100, 100 + letter.height * 0.8]);
  const file = (page) => pngFile({ width: page.width, height: page.height, rows: Array.from({ length: page.height }, (_, row) => ({ bytes: page.gray.subarray(row * page.width, (row + 1) * page.width) })) });
  const png = await read(save("small.png", file(small)));
  assert.match(png.pages[0].notes.join(" "), /drawn smaller .* points and commas can be missing/);
  assert.equal(png.pages_with_signs_of_missed_text, "1");
  const pdf = await readAll([small]);
  assert.match(pdf.pages[0].notes.join(" "), /drawn smaller/);
});

test("clear parts of a PNG get the ground its marks stand out from", async () => {
  const letter = picture("letter.png");
  const clear = (shade, extra = () => null) => pngFile({ width: letter.width, height: letter.height, color: 4,
    rows: Array.from({ length: letter.height }, (_, y) => ({ bytes: Array.from({ length: letter.width }, (__, x) => extra(x, y) ?? [shade, 255 - letter.gray[y * letter.width + x]]).flat() })) });
  for (const shade of [255, 0]) {
    const { pages: [page], ...rest } = await read(save(`clear-${shade}.png`, clear(shade)));
    assert.deepEqual(rows(page), LETTER);
    assert.equal(rest.pages_with_signs_of_missed_text, undefined);
  }
  // Black lines and white ones on nothing: one of them is lost.
  const mixed = await read(save("mixed.png", clear(0, (x, y) => (y < 280 ? [255, 255 - letter.gray[y * letter.width + x]] : null))));
  assert.match(mixed.pages[0].notes.join(" "), /light marks on a clear background, which were not read/);
  assert.equal(mixed.pages_with_signs_of_missed_text, "1");
});
