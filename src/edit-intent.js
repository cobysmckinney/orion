// What a failed edit was to change in its file. Another successful edit of
// the same file is usually the corrected one, but it can also be an unrelated
// change, and then the failed one is still to be done. So nothing counts as
// its retry (src/task-evidence.js) until
//   - later edits added most of the words it was to add, or removed half of
//     those it was only to remove,
//   - or the whole file was written again,
//   - or the file holds the lines it was to add (src/agent/written-files.js),
//   - or the user sent new instructions and the file was edited after them.
//
// Words, because a retry quotes more or less of the text around the change
// and corrects its marks, quotes and spacing, or the old text it had wrong,
// but writes the same words.
//
// Only in memory and bounded: an edit from before a restart, one that changes
// no word, and one whose lines the file already held are judged by the later
// edits alone.
const MAX_WAITING = 64;
// A very short text could turn up in the file by chance.
const MIN_TEXT = 6;
const waiting = new Map();

export const squash = (text) => text.replace(/[^\S\n]+/g, "");
const linesOf = (text) => squash(String(text ?? "")).split("\n").map((line) => line.trim()).filter(Boolean);

// "fooBar_12" is foo, bar, 12, and "1,000" is 1000: a retry often corrects
// capitals too. A script without word spaces goes by character.
const WORD = /\p{Lu}?\p{Ll}+|\p{Lu}+|\p{N}+|\p{Lo}/gu;
const THOUSANDS = /(\p{N}),(?=\p{N}{3}(?!\p{N}))/gu;
function countWords(lines) {
  const counts = new Map();
  for (const line of lines) {
    for (const [found] of line.replace(THOUSANDS, "$1").matchAll(WORD)) {
      const word = found.toLowerCase();
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return counts;
}

// The words an edit adds or removes, and those it keeps on the same lines.
// Lines it only names to be found say nothing about it.
function wordsOf({ old_str, new_str } = {}) {
  const lines = [old_str, new_str].map((text) => String(text ?? "").split("\n").map((line) => line.trim()));
  const [old, fresh] = lines.map((own) => new Set(own));
  const before = countWords(lines[0].filter((line) => !fresh.has(line)));
  const after = countWords(lines[1].filter((line) => !old.has(line)));
  const added = new Set(), removed = new Set(), kept = new Set();
  for (const word of new Set([...before.keys(), ...after.keys()])) {
    const more = (after.get(word) ?? 0) - (before.get(word) ?? 0);
    (more > 0 ? added : more < 0 ? removed : kept).add(word);
  }
  return { added, removed, kept };
}

const shares = (one, other) => [...one].some((word) => other.has(word));

// The lines new_str has and old_str does not, or null when they are too
// short to recognize.
function addedLines({ old_str, new_str }) {
  const before = new Set(linesOf(old_str));
  const added = linesOf(new_str).filter((line) => !before.has(line));
  return added.join("").length >= MIN_TEXT ? added : null;
}

const holds = (content, lines) => lines !== null && lines.every((line) => content.includes(line));

// content: the squashed file when the edit failed.
export function waitForEdit(actionId, args, content) {
  if (typeof args?.new_str !== "string") return;
  const words = wordsOf(args);
  const lines = addedLines(args);
  const kind = words.added.size ? "added" : "removed";
  if (!words[kind].size || holds(content, lines)) return;
  waiting.set(actionId, { lines, kind, todo: words[kind], kept: words.kept, done: new Set(), earlier: false });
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
  if (!edit.earlier && args.old_str !== "") {
    const { [edit.kind]: words, kept } = wordsOf(args);
    // "qty = 1" to 2 is not "price = 1" to 2.
    const elsewhere = kept.size && edit.kept.size && !shares(kept, edit.kept);
    if (!elsewhere) for (const word of words) if (edit.todo.has(word)) edit.done.add(word);
    // Half of a removal is enough: what followed the name was often a guess.
    const share = edit.done.size / edit.todo.size;
    if (edit.kind === "removed" ? share < 0.5 : share <= 0.5) return;
  }
  waiting.delete(actionId);
}

// Whether the file now holds what the edit was to add.
export function editArrived(actionId, content) {
  if (!waiting.has(actionId) || !holds(content, waiting.get(actionId).lines)) return false;
  waiting.delete(actionId);
  return true;
}
