// What a failed edit was to add to its file. Another successful edit of the
// same file is usually the corrected one, but it can also be an unrelated
// change, and then the failed one is still to be done. So nothing counts as
// its retry (src/task-evidence.js) until
//   - later edits changed much the same lines, whatever their final wording,
//   - or making their replacements in the failed edit gives what it was to
//     write (a retry with a shorter snippet),
//   - or the file holds the lines it was to add (src/agent/written-files.js),
//   - or the user sent new instructions and the file was edited after them.
//
// Only in memory and bounded: an edit from before a restart, one that adds
// next to nothing, and one whose lines the file already held are judged by
// the later edits alone.
const MAX_WAITING = 64;
const MAX_LINES = 40;
const MAX_LATER_LINES = 400;
// A very short text could turn up in the file by chance.
const MIN_TEXT = 6;
const SIMILAR = 0.5;
const waiting = new Map();

// Spacing is the usual reason an edit does not find its text.
export const squash = (text) => text.replace(/[^\S\n]+/g, "");
const linesOf = (text) => squash(String(text ?? "")).split("\n").map((line) => line.trim()).filter(Boolean);

// The lines new_str has and old_str does not, or null when they are too
// short to recognize.
function addedLines({ old_str, new_str } = {}) {
  if (typeof new_str !== "string") return null;
  const before = new Set(linesOf(old_str));
  const added = linesOf(new_str).filter((line) => !before.has(line)).slice(0, MAX_LINES);
  return added.join("").length >= MIN_TEXT ? added : null;
}

const pairsOf = (line) => new Set(Array.from({ length: Math.max(1, line.length - 1) }, (_, index) => line.slice(index, index + 2)));
function similar(one, other) {
  let shared = 0;
  for (const pair of one) if (other.has(pair)) shared++;
  return 2 * shared / (one.size + other.size) >= SIMILAR;
}

// Letters and digits only: a snippet is often misremembered in its marks.
const wordsOf = (text) => String(text ?? "").replace(/[^\p{L}\p{N}]+/gu, "");

// The lines the edit changes, without the ones it only names to be found.
function changedLines({ old_str, new_str }) {
  const before = linesOf(old_str), after = linesOf(new_str);
  const later = new Set(after);
  const kept = new Set(before.filter((line) => later.has(line)));
  return [...before, ...after].filter((line) => !kept.has(line));
}

const holds = (content, lines) => lines.every((line) => content.includes(line));

// content: the squashed file when the edit failed.
export function waitForEdit(actionId, args, content) {
  const lines = addedLines(args);
  if (!lines || holds(content, lines)) return;
  const text = wordsOf(args.old_str);
  // A line that differs only in its marks cannot be told from the old text.
  const open = lines.map((line) => ({ pairs: pairsOf(line), words: text.includes(wordsOf(line)) ? null : wordsOf(line) }));
  waiting.set(actionId, { lines, open, text, earlier: false });
  if (waiting.size > MAX_WAITING) waiting.delete(waiting.keys().next().value);
}

export const stillWaiting = (actionId) => waiting.has(actionId);

// The user sent new instructions: they may have dropped or changed the edit.
export function newInstructions(actionId) {
  const edit = waiting.get(actionId);
  if (edit) edit.earlier = true;
}

// A later edit of the same file succeeded.
export function laterEdit(actionId, args = {}) {
  const edit = waiting.get(actionId);
  if (!edit) return;
  const lines = changedLines(args);
  // The whole file was written again.
  const rewritten = args.old_str === "" || lines.length > MAX_LATER_LINES;
  if (!edit.earlier && !rewritten) {
    const pairs = lines.map(pairsOf);
    const from = wordsOf(args.old_str);
    const replaced = Boolean(from) && edit.text.includes(from);
    if (replaced) edit.text = edit.text.replace(from, () => wordsOf(args.new_str));
    edit.open = edit.open.filter((line) => !pairs.some((other) => similar(line.pairs, other)) &&
      !(replaced && line.words && edit.text.includes(line.words)));
    if (edit.open.length * 2 > edit.lines.length) return;
  }
  waiting.delete(actionId);
}

// Whether the file now holds what the edit was to add.
export function editArrived(actionId, content) {
  if (!waiting.has(actionId) || !holds(content, waiting.get(actionId).lines)) return false;
  waiting.delete(actionId);
  return true;
}
