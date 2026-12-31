// A change to part of an existing Word or Excel file: the file's bytes and
// what to change in, the changed file and what changed out. It runs in the
// documents worker (src/documents/xlsx-worker.js) and touches no file.
import { isWordFormat, openPackage, verifyUnchanged, writePackage } from "./package-edit.js";
import { editWorkbook } from "./xlsx-edit.js";
import { editWordDocument } from "./docx-edit.js";

const NOT_READ_BACK = "Gizmo read the changed file back and it was not as intended, so nothing was saved. This is a fault in Gizmo.";

// { bytes, changes: [{ where, old, new }], rows: [{ where, after, rows }],
// notes }. Throws with a message for the model when the file or the change
// is not one Gizmo can make safely.
export function editDocument({ bytes, format, request }, check) {
  const before = openPackage(bytes, format, check);
  const { parts, changes, rows = [], notes, verify } = (isWordFormat(format) ? editWordDocument : editWorkbook)(before, request);
  const changed = writePackage(before, parts);
  const after = openPackage(changed, format, check);
  verifyUnchanged(before, after, parts);
  if (!verify(after)) throw new Error(NOT_READ_BACK);
  return { bytes: changed, changes, rows, notes };
}
