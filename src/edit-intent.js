// What a failed edit was to add to its file. Another successful edit of the
// same file is usually the corrected one, but it can also be an unrelated
// change, and then the failed one is still to be done. So while the file
// lacks the lines the edit was to add, nothing counts as its retry
// (src/task-evidence.js). src/agent/written-files.js looks at the file.
//
// Only in memory and bounded: an edit from before a restart, or one that only
// removes text, is judged by the later edits alone.
const MAX_WAITING = 64;
// A very short text could turn up in the file by chance.
const MIN_TEXT = 6;
const waiting = new Map();

// Spacing is the usual reason an edit does not find its text.
export const squash = (text) => text.replace(/[^\S\n]+/g, "");
const linesOf = (text) => squash(text).split("\n").map((line) => line.trim()).filter(Boolean);

// The lines new_str has and old_str does not, or null when they are too
// short to recognize.
function addedLines({ old_str, new_str } = {}) {
  if (typeof new_str !== "string") return null;
  const before = new Set(linesOf(String(old_str ?? "")));
  const added = linesOf(new_str).filter((line) => !before.has(line));
  return added.join("").length >= MIN_TEXT ? added : null;
}

const holds = (content, lines) => lines.every((line) => content.includes(line));

// content: the squashed file when the edit failed.
export function waitForEdit(actionId, args, content) {
  const lines = addedLines(args);
  if (!lines || holds(content, lines)) return;
  waiting.set(actionId, lines);
  if (waiting.size > MAX_WAITING) waiting.delete(waiting.keys().next().value);
}

export const stillWaiting = (actionId) => waiting.has(actionId);

// Whether the file now holds what the edit was to add.
export function editArrived(actionId, content) {
  if (!waiting.has(actionId) || !holds(content, waiting.get(actionId))) return false;
  waiting.delete(actionId);
  return true;
}
