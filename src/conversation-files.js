// Host records of successful file operations, separate from both the text
// of a reply and its shareable receipt. Only an output's location, origin
// and owning reply are saved. Showing an existing file is not a write.
import { basename, isAbsolute, normalize } from "node:path";
import { MAX_OUTPUT_FILES } from "./file-lists.js";
import { isToolFailure } from "./tool-results.js";

const MAX_PATH_CHARS = 4096;
const kinds = new Set(["created", "changed", "moved", "copied", "saved"]);
const replyId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const writes = new Map([
  ["file_created", ["edit_file", "path", "created"]],
  ["file_overwritten", ["edit_file", "path", "changed"]],
  ["modified", ["edit_file", "path", "changed"]],
  ["document_created", ["write_document", "path", "created"]],
  ["document_replaced", ["write_document", "path", "changed"]],
  ["document_edited_copy", ["edit_document", "path", "created"]],
  ["document_edited", ["edit_document", "path", "changed"]],
  ["artifact_created", ["create_artifact", "path", "created"]],
  ["artifact_updated", ["create_artifact", "path", "changed"]],
  ["checklist_created", ["checklist_update", "path", "created"]],
  ["checklist_replaced", ["checklist_update", "path", "changed"]],
  ["checklist_exported", ["checklist_export", "path", "created"]],
  ["checklist_export_replaced", ["checklist_export", "path", "changed"]],
  ["moved", ["move_path", "destination", "moved"]],
  ["copied", ["copy_path", "destination", "copied"]],
]);

export function usableOutputPath(path) {
  return typeof path === "string" && path.length <= MAX_PATH_CHARS && isAbsolute(path) &&
    !/[\x00-\x1f\x7f]/.test(path) && !!basename(path);
}

// A path comparison must never read a directory or follow a link from a
// saved conversation. Keep different folders with the same name distinct.
export function outputKey(path) {
  const key = normalize(path);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

// Pass the tool name at the point of collection. A custom tool returning
// JSON that looks like a built-in tool's result is not evidence of a write.
export function filesFromResult(result, tool) {
  if (!result || typeof result !== "object" || isToolFailure(result) || result.not_executed ||
      result.outcome_unknown || result.denied || result.ok === false || result.type === "dir") return [];
  const from = name => tool === undefined || tool === name;
  const file = (path, kind) => usableOutputPath(path) ? [{ path, kind }] : [];
  const write = writes.get(result.action);
  if (!write) return from("web_fetch") || from("graph_request") ? file(result.saved_path, "saved") : [];
  const [writer, field, kind] = write;
  return from(writer) ? file(result[field], kind) : [];
}

// Preserve the first operation in a reply (created, then edited, is
// created). A later reply can refer to that same path again. Replacing
// the array keeps an in-flight checkpoint immutable.
export function addOutputs(list = [], files, reply, updatedAt) {
  let next = list;
  for (const { path, kind } of files) {
    const key = outputKey(path);
    if (next.some(item => item.replyId === reply && outputKey(item.path) === key)) continue;
    next = [...next, { replyId: reply, path, kind, updatedAt }].slice(-MAX_OUTPUT_FILES);
  }
  return next;
}

export function savedOutputs(value) {
  if (!Array.isArray(value)) return [];
  const files = [], seen = new Set();
  for (const entry of value.slice(-MAX_OUTPUT_FILES)) {
    if (!entry || !usableOutputPath(entry.path) || !kinds.has(entry.kind) ||
        typeof entry.replyId !== "string" || !replyId.test(entry.replyId) ||
        !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt < 1 || !Number.isFinite(new Date(entry.updatedAt).getTime())) continue;
    const { replyId: id, path, kind, updatedAt } = entry;
    const key = id + "\n" + outputKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push({ replyId: id, path, kind, updatedAt });
  }
  return files;
}
