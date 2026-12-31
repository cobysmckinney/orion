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
import { editArrived, squash, stillWaiting, waitForEdit } from "../edit-intent.js";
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
  try { return squash(readFileSync(path, "utf8")); } catch { return null; }
}

// After an edit_file call that did not work out.
export function noteFailedEdit(action, args) {
  const content = action && couldNotEdit(action) ? contentOf(action.target) : null;
  if (content !== null) waitForEdit(action.id, args, content);
}

// Settles the failed edits whose text a later step put in the file after all.
export function settleEdits(evidence) {
  let settled = false;
  for (const action of openActions(evidence)) {
    if (!couldNotEdit(action) || !stillWaiting(action.id)) continue;
    const content = contentOf(action.target);
    if (content === null || !editArrived(action.id, content)) continue;
    evidence.settle(action.id);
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
