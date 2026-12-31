// What Gizmo can settle about a task's files by looking at them itself,
// before it reports how the task ended. Asking the model to read back a file
// Gizmo just wrote costs a reply and leaves the task Partial when it forgets.
//   - A file that still holds exactly what was written is verified.
//   - An edit that failed because its text was not found, when the file has
//     since gained the lines it was to add (a corrected edit, a script), was
//     done another way (src/edit-intent.js).
// Anything else stays open: a file that changed since, one that cannot be
// read, and every action whose effect is unknown.
import { lstatSync, readFileSync } from "node:fs";
import { decodeText } from "../binary.js";
import { editArrived, laterEdit, newInstructions, squash, stillWaiting, waitForEdit } from "../edit-intent.js";
import { fileRevisionOnDisk } from "../file-writes.js";
import { isVerifiable, openActions } from "../task-evidence.js";

const MAX_CHECKED_BYTES = 10 * 1024 * 1024;
// This runs on the window's thread, so never wait for a network share.
const isLocal = (path) => !/^[\\/]{2}/.test(path);

function look(path) {
  try {
    const stats = lstatSync(path);
    return isLocal(path) && stats.isFile() ? stats : null;
  } catch { return null; }
}

function revisionOf(path) {
  const stats = isLocal(path) && look(path);
  if (!stats || stats.size > MAX_CHECKED_BYTES) return null;
  try { return fileRevisionOnDisk(path, stats); } catch { return null; }
}

// The edit itself did not work out (its text was not found). One the user or
// a rule refused was not done another way, whatever the file holds now.
const couldNotEdit = (action) => action.name === "edit_file" && action.target &&
  (action.state === "failed" || action.state === "not_executed" && !action.approvalStatus);

function contentOf(path) {
  const stats = isLocal(path) && look(path);
  if (!stats || stats.size > MAX_CHECKED_BYTES) return null;
  try { return squash(decodeText(readFileSync(path)).text); } catch { return null; }
}

const waitingEdits = (evidence) => openActions(evidence).filter((action) => couldNotEdit(action) && stillWaiting(action.id));

// After every edit_file call: what a failed one was to do, and which failed
// ones a successful one put right.
export function noteEdit(evidence, action, args) {
  if (couldNotEdit(action)) {
    const content = contentOf(action.target);
    if (content !== null) waitForEdit(action.id, args, content);
  } else if (action.state === "submitted") {
    for (const failed of waitingEdits(evidence)) if (failed.target === action.target) laterEdit(failed.id, args);
  }
}

export function noteInstructions(evidence) {
  for (const action of waitingEdits(evidence)) newInstructions(action.id);
}

// Settles the failed edits whose text a script or another tool put in the
// file after all. Reads each file once.
function settleEdits(evidence) {
  const contents = new Map();
  let settled = false;
  for (const { id, target } of waitingEdits(evidence)) {
    if (!contents.has(target)) contents.set(target, contentOf(target));
    if (contents.get(target) === null || !editArrived(id, contents.get(target))) continue;
    evidence.settle(id);
    settled = true;
  }
  return settled;
}

export function checkWrittenFiles(evidence) {
  const written = new Set(openActions(evidence).filter((action) => action.state === "submitted" && action.target && isVerifiable(action))
    .map((action) => action.target));
  for (const target of written) {
    const revision = revisionOf(target);
    if (revision) evidence.attestRevision(target, revision);
  }
  return settleEdits(evidence) || written.size > 0;
}
