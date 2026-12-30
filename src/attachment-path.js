// A saved conversation may have been imported. Resolve an attachment only
// inside the actual copy store, including the day folder's real location.
import { isAbsolute, relative } from "node:path";
import { ATTACHMENTS_DIR } from "./constants.js";
import { canonicalPath } from "./paths.js";

const copy = /^\d{4}-\d\d-\d\d[\\/][a-f0-9]{8}-[^\\/]+$/;

// The host appends paths and sometimes file contents for the model.
// Only the text before that appendix was written by the person.
export function messageBeforeAttachments(message) {
  if (typeof message?.content !== "string") return "";
  if (!message.attachments?.length) return message.content;
  return message.content.split(/\r?\n\r?\nATTACHED FILES \(copies saved by /, 1)[0];
}

export function savedAttachmentPath(file) {
  const path = file?.path;
  if (typeof path !== "string" || !isAbsolute(path) || !copy.test(relative(ATTACHMENTS_DIR, path))) return null;
  try {
    return copy.test(relative(canonicalPath(ATTACHMENTS_DIR), canonicalPath(path))) ? path : null;
  } catch { return null; }
}
