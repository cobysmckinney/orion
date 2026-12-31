// What Gizmo can settle about a task's files by looking at them itself,
// before it reports how the task ended. Asking the model to read back a file
// Gizmo just wrote costs a reply and leaves the task Partial when it forgets.
//   - A file that still holds exactly what was written is verified.
//   - An edit that failed, on a file a later successful step then changed
//     (a script, another tool), was done another way.
// Anything else stays open: a file that changed since, one that cannot be
// read, and every action whose effect is unknown.
import { lstatSync } from "node:fs";
import { fileRevisionOnDisk } from "../file-writes.js";
import { isKnowledgeWrite, isVerifiable, openActions, recordedActions } from "../task-evidence.js";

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
const couldNotEdit = (action) => action.state === "failed" || action.state === "not_executed" && !action.approvalStatus;
const LATER = new Set(["submitted", "verified"]);
// Whether a change recorded after this failure succeeded and could have
// written the file since.
function doneAnotherWay(action, changes) {
  const failedAt = Date.parse(action.observedAt);
  const changedSince = changes.some((item) => LATER.has(item.state) && !item.unchanged && !isKnowledgeWrite(item.name) &&
    Date.parse(item.observedAt) > failedAt && (!item.target || item.target === action.target));
  return changedSince && look(action.target)?.mtimeMs > failedAt;
}

export function checkWrittenFiles(evidence) {
  const open = openActions(evidence);
  const written = new Set(open.filter((action) => action.state === "submitted" && action.target && isVerifiable(action)).map((action) => action.target));
  for (const target of written) {
    const revision = revisionOf(target);
    if (revision) evidence.attestRevision(target, revision);
  }
  const failed = open.filter((action) => action.name === "edit_file" && couldNotEdit(action) && action.target);
  if (failed.length) {
    const changes = evidence.records().flatMap(recordedActions);
    for (const action of failed) if (doneAnotherWay(action, changes)) evidence.settle(action.id);
  }
  return written.size + failed.length > 0;
}
