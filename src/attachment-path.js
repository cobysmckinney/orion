// A saved conversation may have been imported. Resolve an attachment only
// inside the actual copy store, including the day folder's real location.
import { isAbsolute, relative } from "node:path";
import { ATTACHMENTS_DIR } from "./constants.js";
import { canonicalPath } from "./paths.js";

const copy = /^\d{4}-\d\d-\d\d[\\/][a-f0-9]{8}-[^\\/]+$/;

export function savedAttachmentPath(file) {
  const path = file?.path;
  if (typeof path !== "string" || !isAbsolute(path) || !copy.test(relative(ATTACHMENTS_DIR, path))) return null;
  try {
    return copy.test(relative(canonicalPath(ATTACHMENTS_DIR), canonicalPath(path))) ? path : null;
  } catch { return null; }
}
