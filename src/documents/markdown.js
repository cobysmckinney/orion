// The Markdown subset write_document turns into a Word document, parsed into
// blocks of styled runs. Searches for closing delimiters remember what they
// found and what they failed to find, so a line full of unmatched "*", "["
// or "<" is not scanned again for every one of them.
//
// Blocks: heading { level, lines }, paragraph { lines }, quote { lines },
// item { ordered, level, list, start, lines }, table { line, align, header, rows },
// code { lines: [string] } and rule. lines is an array of run arrays (a
// single newline in a paragraph is a line break). A run is
// { text, bold, italic, code, link }.
import { MAX_PART } from "../ooxml-package.js";

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const WORD_CHARACTER = /[\p{L}\p{N}]/u;
const LINK_SCHEMES = /^(?:https?:\/\/|mailto:)[^\s<>"]+$/i;
const MAX_LINK_CHARS = 2_000;
const MAX_LIST_LEVEL = 8;
// Even an empty cell takes more than 64 bytes in word/document.xml.
// Bound the padded grid before allocating a run array for every blank.
const MAX_TABLE_CELLS = Math.floor(MAX_PART / 64);

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
// The heading's text is taken whole and trimmed in code (headingText): a lazy
// capture before [ \t]*$ is quadratic in a long run of inner spaces.
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
// A table's separator row is checked cell by cell (startsTable): one pattern
// for the whole row has adjacent runs of optional blanks, which backtrack
// cubically on a long line that is almost a separator.
const SEPARATOR_CHARACTERS = /^[ \t|:-]*$/;
const SEPARATOR_CELL = /^:?-+:?$/;

function sameStyle(a, b) {
  return a.bold === b.bold && a.italic === b.italic && a.code === b.code && a.link === b.link;
}

function pushRun(runs, text, style) {
  if (!text) return;
  const last = runs.at(-1);
  if (last && sameStyle(last, style)) last.text += text;
  else runs.push({ text, bold: Boolean(style.bold), italic: Boolean(style.italic), code: Boolean(style.code), link: style.link ?? null });
}

const usableLink = (url) => url.length <= MAX_LINK_CHARS && LINK_SCHEMES.test(url);
const isBlank = (character) => character === " " || character === "\t";

// Only an optional title and the closing parenthesis may follow the URL.
// A parenthesis in a quoted title does not belong to the address.
const LINK_TAIL = /^[ \t]*(?:(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))[ \t]*)?\)/;

// Pair parentheses once per line. Only the innermost open destination
// can end at a blank before a title. Any enclosing URL is unbalanced.
function linkTargets(text) {
  const open = [], targets = new Map();
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === "\\") { at++; continue; }
    if (char === "(") {
      open.push(at);
      while (isBlank(text[at + 1])) at++;
      continue;
    }
    if (!open.length || (char !== ")" && !isBlank(char))) continue;
    const start = open.pop();
    if (isBlank(char)) open.length = 0;
    if (text[start - 1] !== "]") continue;
    const raw = text.slice(start + 1, at).trimStart();
    if (raw.length > 2 * MAX_LINK_CHARS) continue; // At most one escape per character.
    const url = raw.replace(/\\([()\\])/g, "$1");
    if (!usableLink(url)) continue;
    const tail = LINK_TAIL.exec(text.slice(at));
    if (tail) targets.set(start - 1, { url, end: at + tail[0].length });
  }
  return targets;
}

// Searches in one text. Openers are met left to right, so the next "]" (or
// ">") after one opener is reused for the openers before it, and an
// emphasis marker with no valid closer after some position has none after
// any later position either: whether a closer is valid depends only on the
// characters around it.
function scanner(text) {
  const next = new Map();
  const noCloserAfter = new Map();
  // `from` only grows for each character, so -1 stays true.
  const nextOf = (char, from) => {
    const known = next.get(char);
    if (known !== undefined && (known < 0 || known >= from)) return known;
    const found = text.indexOf(char, from);
    next.set(char, found);
    return found;
  };
  // Where the emphasis opened at `at` with `marker` closes, or -1. "_" only
  // opens and closes at word boundaries, so snake_case stays as written.
  const closingEmphasis = (at, marker) => {
    const char = marker[0];
    const width = marker.length;
    if (!text[at + width] || /\s/.test(text[at + width])) return -1;
    if (char === "_" && at > 0 && WORD_CHARACTER.test(text[at - 1])) return -1;
    if (at >= (noCloserAfter.get(marker) ?? Infinity)) return -1;
    for (let from = at + width; ;) {
      const found = text.indexOf(marker, from);
      if (found < 0) { noCloserAfter.set(marker, at); return -1; }
      // A single "*" inside "**bold**" is not the closing one.
      if (width === 1 && text[found + 1] === char) { from = found + 2; continue; }
      const after = text[found + width];
      if (!/\s/.test(text[found - 1]) && found > at + width &&
          !(char === "_" && after && WORD_CHARACTER.test(after))) return found;
      from = found + width;
    }
  };
  // Every "[" before one "]" shares its target, indexed by that "]".
  let targets;
  // [label](url) or <url> at `at`, or null.
  const linkAt = (at) => {
    if (text[at] === "<") {
      const end = nextOf(">", at + 1);
      const url = end < 0 ? "" : text.slice(at + 1, end);
      return url && usableLink(url) && /^https?:/i.test(url) ? { label: url, url, end: end + 1 } : null;
    }
    const close = nextOf("]", at + 1);
    if (close < 0 || text[close + 1] !== "(") return null;
    targets ??= linkTargets(text);
    const target = targets.get(close);
    const label = target ? text.slice(at + 1, close) : "";
    return label ? { label, ...target } : null;
  };
  return { closingEmphasis, linkAt };
}

function markerAt(text, at) {
  const char = text[at];
  let width = 0;
  while (text[at + width] === char && width < 3) width++;
  return char.repeat(width);
}

const EMPHASIS = { 1: { italic: true }, 2: { bold: true }, 3: { bold: true, italic: true } };

export function parseInline(text, style = {}, runs = []) {
  const { closingEmphasis, linkAt } = scanner(text);
  let literal = "";
  const flush = () => { pushRun(runs, literal, style); literal = ""; };
  for (let at = 0; at < text.length;) {
    const char = text[at];
    if (char === "\\" && PUNCTUATION.test(text[at + 1] ?? "")) { literal += text[at + 1]; at += 2; continue; }
    if (char === "`") {
      const ticks = markerAt(text, at);
      const end = text.indexOf(ticks, at + ticks.length);
      if (end > at + ticks.length) {
        flush();
        const inner = text.slice(at + ticks.length, end);
        pushRun(runs, /^ .* $/.test(inner) ? inner.slice(1, -1) : inner, { ...style, code: true });
        at = end + ticks.length;
        continue;
      }
      literal += ticks; at += ticks.length; continue;
    }
    if ((char === "[" || char === "<") && !style.link) {
      const link = linkAt(at);
      if (link) {
        flush();
        parseInline(link.label, { ...style, link: link.url }, runs);
        at = link.end;
        continue;
      }
    }
    if (char === "*" || char === "_") {
      const marker = markerAt(text, at);
      const end = closingEmphasis(at, marker);
      if (end > 0) {
        flush();
        parseInline(text.slice(at + marker.length, end), { ...style, ...EMPHASIS[marker.length] }, runs);
        at = end + marker.length;
        continue;
      }
      literal += marker; at += marker.length; continue;
    }
    literal += char; at++;
  }
  flush();
  return runs;
}

// Cells of a pipe-table row: outer pipes dropped, "\|" kept as a pipe.
function tableCells(line) {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let at = 0; at < body.length; at++) {
    if (body[at] === "\\" && body[at + 1] === "|") { cell += "|"; at++; }
    else if (body[at] === "|") { cells.push(cell.trim()); cell = ""; }
    else cell += body[at];
  }
  cells.push(cell.trim());
  return cells;
}

function alignment(cell) {
  const left = cell.startsWith(":"), right = cell.endsWith(":");
  return left && right ? "center" : right ? "right" : left ? "left" : null;
}

const indentWidth = (space) => space.replace(/\t/g, "    ").length;

// A pipe-table header: a line with "|" over a separator row with as many
// cells ("a | b" over "---" is a paragraph and a rule).
function startsTable(line, next) {
  if (!line.includes("|") || next === undefined || !SEPARATOR_CHARACTERS.test(next)) return false;
  const cells = tableCells(next);
  return cells.every((cell) => SEPARATOR_CELL.test(cell)) && cells.length === tableCells(line).length;
}

function startsBlock(line, next) {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || ITEM.test(line) || QUOTE.test(line) ||
    startsTable(line, next);
}

// Keep each parent's list while visiting its children. Returning to the
// parent ends the child list. Switching between bullets and numbers ends
// only the list at that indentation.
class ListContext {
  constructor() { this.reset(); this.count = 0; }
  reset() { this.levels = []; }
  item(indent, ordered, number) {
    while (this.levels.at(-1)?.indent > indent) this.levels.pop();
    if (this.levels.at(-1)?.indent !== indent) this.levels.push({ indent });
    const current = this.levels.at(-1);
    if (current.ordered !== ordered) {
      current.ordered = ordered;
      current.list = ++this.count;
      current.start = number;
    }
    return { list: current.list, start: current.start, level: Math.min(this.levels.length - 1, MAX_LIST_LEVEL) };
  }
}

function readFence(lines, at) {
  const fence = FENCE.exec(lines[at])[1];
  const code = [];
  let line = at + 1;
  for (; line < lines.length; line++) {
    const marker = FENCE.exec(lines[line]);
    if (marker?.[1].startsWith(fence) && /^[ \t]*$/.test(lines[line].slice(marker[0].length))) break;
    code.push(lines[line]);
  }
  return { block: { type: "code", lines: code }, next: line + 1 };
}

function readTable(lines, at, budget) {
  const header = tableCells(lines[at]);
  const align = tableCells(lines[at + 1]).map(alignment);
  const rows = [];
  const parseRow = (cells) => {
    // Pad short rows and keep every cell of a wider one so the writer can
    // point to the mismatch before it creates a file.
    const length = Math.max(header.length, cells.length);
    budget.cells -= length;
    if (budget.cells < 0) throw new Error("Too many table cells in the document, including blank cells. Split the tables into separate files.");
    return Array.from({ length }, (_, column) => parseInline(cells[column] ?? ""));
  };
  const headings = parseRow(header);
  let line = at + 2;
  for (; line < lines.length && lines[line].includes("|") && lines[line].trim(); line++) {
    rows.push(parseRow(tableCells(lines[line])));
  }
  return { block: { type: "table", line: at + 1, align, header: headings, rows }, next: line };
}

// Lines that continue the block started at `at` (paragraph text, or an
// indented line under a list item), up to a blank line or another block.
function continuation(lines, at, { indented }) {
  const taken = [];
  let line = at;
  for (; line < lines.length; line++) {
    const text = lines[line];
    if (!text.trim() || startsBlock(text, lines[line + 1])) break;
    if (indented && !/^[ \t]/.test(text)) break;
    taken.push(text.trim());
  }
  return { taken, next: line };
}

const trimBlankEnd = (text, end = text.length) => { while (end && isBlank(text[end - 1])) end--; return text.slice(0, end); };

// A heading's text without trailing blanks and an optional closing run of
// "#" ("Title ##" is "Title"; "##" alone is empty). Scanned from the end, so
// the time stays linear however long the line's runs of spaces are.
function headingText(raw = "") {
  const text = trimBlankEnd(raw);
  let hashes = text.length;
  while (hashes && text[hashes - 1] === "#") hashes--;
  if (!hashes) return "";
  if (hashes === text.length || !isBlank(text[hashes - 1])) return text;
  return trimBlankEnd(text, hashes);
}

export function parseMarkdown(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  const lists = new ListContext();
  const tableBudget = { cells: MAX_TABLE_CELLS };
  for (let at = 0; at < lines.length;) {
    const line = lines[at];
    if (!line.trim()) { at++; continue; }
    if (FENCE.test(line)) { const { block, next } = readFence(lines, at); blocks.push(block); at = next; continue; }
    const heading = HEADING.exec(line);
    if (heading) {
      const text = headingText(heading[2]);
      blocks.push({ type: "heading", level: heading[1].length, lines: [parseInline(text)] });
      at++; continue;
    }
    if (RULE.test(line)) { blocks.push({ type: "rule" }); at++; continue; }
    if (startsTable(line, lines[at + 1])) {
      const { block, next } = readTable(lines, at, tableBudget);
      blocks.push(block); at = next; continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      if (blocks.at(-1)?.type !== "item") lists.reset();
      const ordered = /\d/.test(item[2]);
      const place = lists.item(indentWidth(item[1]), ordered, ordered ? Number.parseInt(item[2], 10) : 1);
      const { taken, next } = continuation(lines, at + 1, { indented: true });
      blocks.push({ type: "item", ordered, ...place, lines: [item[3].trim(), ...taken].map((text) => parseInline(text)) });
      at = next; continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      for (; at < lines.length && QUOTE.test(lines[at]); at++) quoted.push(QUOTE.exec(lines[at])[1].trim());
      blocks.push({ type: "quote", lines: quoted.map((text) => parseInline(text)) });
      continue;
    }
    const { taken, next } = continuation(lines, at + 1, { indented: false });
    blocks.push({ type: "paragraph", lines: [line.trim(), ...taken].map((text) => parseInline(text)) });
    at = next;
  }
  return blocks;
}

// The text a block's line shows, without Markdown markers.
export const runsText = (runs) => runs.map((run) => run.text).join("");
