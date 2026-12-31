import { fileRevision } from "./file-writes.js";
import { writeDocumentBytes, writeFileBytesSync } from "./file-destination.js";
import { beforeFileChange, rememberFileChange } from "./file-undo.js";
import { statSync, lstatSync, realpathSync } from "node:fs";
import { SHELL_TOOL_NAME, DEFAULT_SEARCH_TIMEOUT_MS } from "./constants.js";
import { describeProtection, resolveAbsPath } from "./paths.js";
import { MAX_TEXT_FILE_BYTES, readTextBytes, decodeText, encodeText, isLosslessText, lineCount, lineEndingStyle } from "./binary.js";
import { readFilePage } from "./read-file.js";
import { createWorkerQueue } from "./worker-queue.js";
import { runShellTool } from "./shell.js";
import {
  listFilesTool, fileInfoTool, deletePathTool, movePathTool, copyPathTool, makeDirectoryTool,
} from "./file-tools.js";
import { boundedSearchFilesTool, boundedFindFilesTool } from "./search-worker.js";
import {
  READ_CLIPBOARD_TOOL_NAME, WRITE_CLIPBOARD_TOOL_NAME, readClipboardTool, writeClipboardTool,
} from "./clipboard.js";
import { NOTIFY_TOOL_NAME, notifyExecute } from "./notify.js";
import { readBundledSkills } from "./extensions.js";
import { LEARNED_NAME, checkSkillText, safetyReasonText } from "./learning/safety.js";
import { readSkillFile, saveSkillText, skillPath } from "./learning/skill-store.js";
import { bodyDescription } from "./learning/skill-file.js";
import { saveSourceSkill } from "./learning/from-source.js";
import { saveRequestedSkill } from "./learning/requested-skill.js";
import { webFetchTool, webSearchTool } from "./web.js";
import { memorySaveTool, memorySearchTool, memoryDeleteTool } from "./memory.js";
import { extractDocument, readDocumentExcerpt } from "./document-extraction.js";

export { READ_MAX_CHARS } from "./read-file.js";

const readInWorker = createWorkerQueue(new URL("./document-worker.js", import.meta.url),
  { label: "File read", timeoutMs: DEFAULT_SEARCH_TIMEOUT_MS });

function dispatchFileRead(args = {}, read) {
  // "filename" is the parameter's old name. It is no longer advertised, but
  // saved sessions and learned skills still call with it.
  const requested = typeof args.path === "string" && args.path ? args.path : args.filename;
  if (!requested) {
    return { error: "read_file needs a path." };
  }
  return read({ path: resolveAbsPath(requested), start_line: args.start_line, max_lines: args.max_lines });
}

// Keep the synchronous library entry for direct callers. The agent always
// uses the queue, including when no cancellation signal was supplied.
export function readFileTool(args) {
  return dispatchFileRead(args, readFilePage);
}

function boundedReadFileTool(args, { signal } = {}) {
  return dispatchFileRead(args, input => readInWorker({ kind: "read_file", ...input }, signal)
    .catch(error => ({ path: input.path, error: signal?.aborted ? "File read cancelled." : error.message })));
}

// Every file result names its file once, as the absolute `path`: the same
// spelling in every tool, and one the model can pass straight to the next call
// whatever folder the chat works in.
function editResult(fullPath, extra) {
  return { path: fullPath, ...extra };
}

function unchangedEdit(fullPath) {
  return editResult(fullPath, {
    action: "unchanged",
    note: "The replacement text is identical to the existing text, so the file was left alone.",
  });
}

function countOccurrences(haystack, needle, firstIndex) {
  let count = 0;
  let index = firstIndex;
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

// A split per match can allocate millions of strings for a small text
// file. Join in batches and treat replacement dollars literally.
function replaceMatches(text, oldStr, newStr, firstIndex) {
  const parts = [];
  let result = "", start = 0;
  for (let i = firstIndex; i !== -1; i = text.indexOf(oldStr, start)) {
    parts.push(text.slice(start, i), newStr);
    start = i + oldStr.length;
    if (parts.length >= 8192) {
      result += parts.join("");
      parts.length = 0;
    }
  }
  return result + parts.join("") + text.slice(start);
}

// An edit_file error returned before any write began is a clean refusal: the
// file was not touched, so the call is marked not_executed and a linked batch
// row stays open for a corrected call. A failure during the write is not.
export function editFileTool(args = {}, context = {}) {
  const { signal } = context;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const plan = {};
  const result = prepareEdit(args, plan);
  if (result.error) return { ...result, not_executed: true };
  if (!plan.write) return result;
  const { target, bytes, previous, originalBytes } = plan.write;
  // Retry only the planned write. Recomputing the edit could apply it to
  // different text if another program saved the file while we waited.
  const failed = error => {
    if (signal?.aborted) throw error;
    return editResult(result.path, { error: error.message });
  };
  // Agent calls have a signal and can yield to other chats or be stopped.
  if (signal) {
    const change = originalBytes && beforeFileChange(context, target, originalBytes);
    return writeDocumentBytes(target, bytes, previous, signal).then(written => rememberFileChange(change, result, written), failed);
  }
  // Direct callers without a request keep the synchronous interface.
  try {
    writeFileBytesSync(target, bytes, previous);
    return result;
  } catch (error) { return failed(error); }
}

function prepareEdit(args, plan) {
  if (typeof args.path !== "string" || !args.path.trim()) {
    return { error: "edit_file needs a path." };
  }
  if (typeof args.new_str !== "string") {
    return { path: args.path, error: "edit_file needs new_str as text. Pass an empty string to write nothing." };
  }

  const oldStr = typeof args.old_str === "string" ? args.old_str : "";
  const fullPath = resolveAbsPath(args.path);
  const replaceAll = args.replace_all === true;
  const tooLarge = () => editResult(fullPath, { error: "File exceeds the 32 MB text edit limit. Nothing changed." });

  try {
    const protection = describeProtection(fullPath);
    if (protection) return editResult(fullPath, { error: protection });
    if (!oldStr.isWellFormed() || !args.new_str.isWellFormed()) {
      return editResult(fullPath, { error: "old_str and new_str must contain complete Unicode characters. Nothing changed." });
    }
    if (args.expected_revision !== undefined && (typeof args.expected_revision !== "string" || !/^[a-f0-9]{64}$/.test(args.expected_revision))) {
      return editResult(fullPath, { error: "expected_revision must be a SHA-256 revision from read_file." });
    }
    let entry;
    try { entry = lstatSync(fullPath); } catch (err) { if (err.code !== "ENOENT") throw err; }
    if (!entry) {
      if (oldStr !== "" || args.expected_revision !== undefined) {
        return editResult(fullPath, { action: "file_not_found", error: "File does not exist. Use empty old_str without expected_revision to create it." });
      }
      const bytes = Buffer.byteLength(args.new_str);
      if (bytes > MAX_TEXT_FILE_BYTES) return tooLarge();
      plan.write = { target: fullPath, bytes: args.new_str, previous: null };
      return editResult(fullPath, { action: "file_created", bytes_written: bytes, revision: fileRevision(args.new_str) });
    }

    // Resolve the existing target, not the link itself, so replacement preserves
    // symlink identity. Dangling links fail rather than becoming regular files.
    const writePath = realpathSync(fullPath);
    const targetProtection = describeProtection(writePath);
    if (targetProtection) return editResult(fullPath, { error: targetProtection });
    const stats = statSync(writePath);
    if (!stats.isFile()) return editResult(fullPath, { error: "Path is not a regular file." });
    if (stats.nlink > 1) return editResult(fullPath, { error: "Refusing to replace a multiply hardlinked file. Manage its links explicitly outside edit_file first." });
    if (stats.size > MAX_TEXT_FILE_BYTES) return tooLarge();
    const originalBytes = readTextBytes(writePath, stats);
    if (!originalBytes) {
      return editResult(fullPath, { error: "File looks like binary data, so Gizmo refused to rewrite it as UTF-8 text." });
    }
    const decoded = decodeText(originalBytes);
    if (decoded.encoding !== "utf-8" && !decoded.encoding.startsWith("utf-16")) {
      return editResult(fullPath, { error: `File is not valid UTF-8 or UTF-16 text (it decodes as ${decoded.encoding}); refusing a lossy rewrite. Convert it to UTF-8 first.` });
    }
    if (!isLosslessText(originalBytes, decoded)) {
      return editResult(fullPath, { error: `File is not valid ${decoded.encoding} text; refusing a lossy rewrite.` });
    }
    // Writes keep the original encoding and byte order mark.
    const encode = (text) => encodeText(text, decoded);
    const original = decoded.text;
    const revision = fileRevision(originalBytes);
    const previous = { mode: stats.mode, uid: stats.uid, gid: stats.gid, ino: stats.ino, dev: stats.dev, size: stats.size, revision };
    if (args.expected_revision !== undefined && args.expected_revision !== revision) {
      return editResult(fullPath, { error: "Stale expected_revision. File changed since read_file; read it again. Nothing changed." });
    }
    const eolStyle = lineEndingStyle(original);
    // Models usually emit LF. Preserve a uniform file's original endings,
    // and require an exact match for a file with mixed endings.
    const ending = { LF: "\n", CRLF: "\r\n", CR: "\r" }[eolStyle];
    const normalizeText = (text) => ending ? text.replace(/\r\n?|\n/g, ending) : text;
    if (oldStr === "") {
      if (args.overwrite !== true || args.expected_revision === undefined) {
        return editResult(fullPath, { error: "File already exists. Whole-file replacement requires overwrite:true and expected_revision from read_file. Use nonempty old_str for an exact edit." });
      }
      const replacementBytes = encode(normalizeText(args.new_str));
      if (replacementBytes.length > MAX_TEXT_FILE_BYTES) return tooLarge();
      // An atomic rewrite would invalidate the last undoable file identity.
      if (replacementBytes.equals(originalBytes)) return unchangedEdit(fullPath);
      plan.write = { target: writePath, bytes: replacementBytes, previous, originalBytes };
      return editResult(fullPath, { action: "file_overwritten", bytes_before: originalBytes.length, bytes_written: replacementBytes.length, revision: fileRevision(replacementBytes) });
    }
    const normalizedOld = normalizeText(oldStr);
    const firstIndex = original.indexOf(normalizedOld);

    if (firstIndex === -1) {
      const generic = eolStyle === "mixed" && original.replace(/\r\n?/g, "\n").includes(oldStr.replace(/\r\n?/g, "\n"));
      return editResult(fullPath, {
        action: "old_str_not_found",
        error: generic
          ? "old_str was found only after normalizing line endings, so the file was not modified. Re-read the file and copy the exact text."
          : "old_str was not found in the file. Nothing changed. Read the file again and copy the exact current text.",
      });
    }

    // A second starting position makes a single edit ambiguous, even
    // when it overlaps the first. replace_all consumes whole matches.
    const occurrences = countOccurrences(original, normalizedOld, firstIndex);
    if (!replaceAll && occurrences === 1 && normalizedOld.length > 1 && original.indexOf(normalizedOld, firstIndex + 1) !== -1) {
      return editResult(fullPath, {
        action: "multiple_matches",
        error: "old_str matches at overlapping positions. Include more surrounding text to make it unique.",
      });
    }
    if (occurrences > 1 && !replaceAll) {
      return editResult(fullPath, {
        action: "multiple_matches",
        occurrences,
        error: `old_str matches ${occurrences} places. Include more surrounding text to make it unique, or pass replace_all: true to change every occurrence.`,
      });
    }

    const newStr = normalizeText(args.new_str);
    if (newStr === normalizedOld) return unchangedEdit(fullPath);
    const byteLength = text => decoded.encoding === "utf-8" ? Buffer.byteLength(text) : text.length * 2;
    const size = originalBytes.length + occurrences * (byteLength(newStr) - byteLength(normalizedOld));
    if (size > MAX_TEXT_FILE_BYTES) return tooLarge();
    const replacement = occurrences > 1
      ? replaceMatches(original, normalizedOld, newStr, firstIndex)
      : original.slice(0, firstIndex) + newStr + original.slice(firstIndex + normalizedOld.length);

    const replacementBytes = encode(replacement);
    plan.write = { target: writePath, bytes: replacementBytes, previous, originalBytes };

    const linesBefore = lineCount(original);
    // An edit can join a CR and LF into one break, or split one in two.
    const linesAfter = lineCount(replacement);

    return editResult(fullPath, {
      action: "modified",
      revision: fileRevision(replacementBytes),
      ...(args.expected_revision === undefined ? { note: "Compatibility exact edit: matching text was checked, but no read revision was supplied; unrelated stale changes are not detected." } : {}),
      replacements: occurrences,
      first_line: lineCount(original, firstIndex),
      lines_before: linesBefore,
      lines_after: linesAfter,
      line_delta: linesAfter - linesBefore,
      bytes_written: replacementBytes.length,
      eol: lineEndingStyle(replacement),
      ...(decoded.encoding !== "utf-8" || decoded.bom ? { encoding: decoded.encoding, bom: decoded.bom } : {}),
    });
  } catch (err) {
    return editResult(fullPath, { error: err.message });
  }
}

export const TOOL_REGISTRY = {
  save_skill: saveSkillTool,
  read_file: boundedReadFileTool,
  extract_document: extractDocument,
  read_document_excerpt: readDocumentExcerpt,
  list_files: listFilesTool,
  edit_file: editFileTool,
  search_files: boundedSearchFilesTool,
  find_files: boundedFindFilesTool,
  file_info: fileInfoTool,
  delete_path: deletePathTool,
  move_path: movePathTool,
  copy_path: copyPathTool,
  make_directory: makeDirectoryTool,
  [SHELL_TOOL_NAME]: runShellTool,
  [READ_CLIPBOARD_TOOL_NAME]: readClipboardTool,
  [WRITE_CLIPBOARD_TOOL_NAME]: writeClipboardTool,
  [NOTIFY_TOOL_NAME]: notifyExecute,
  web_search: webSearchTool,
  web_fetch: webFetchTool,
  memory_save: memorySaveTool,
  memory_search: memorySearchTool,
  memory_delete: memoryDeleteTool,
};

export function saveSkillTool(args = {}, context = {}) {
  // During a /learn task the model names the skills and may update them.
  if (context.learningSource) return saveSourceSkill(args, { source: context.learningSource, conversationId: context.conversationId });
  if (!context.authorizedSkillName) return saveRequestedSkill(args, context);
  // The interview is about one skill, unless the user asked for another
  // (authoredSkillName in src/learning/skill-request.js).
  if (typeof args.name !== "string" || !LEARNED_NAME.test(args.name) || args.name !== context.authorizedSkillName) {
    return { error: `Start /author-skill for this name before saving it. The user is teaching ${context.authorizedSkillName}, the only skill that can be saved now.` };
  }
  return saveAuthoredSkill(args.name, args.content, context.conversationId);
}

// save_skill during /author-skill: a new skill only. It passes the checks
// every learned skill passes (no credentials, no instructions to skip
// approvals, nothing that changes Gizmo's settings, the size limit) and is
// written through the versioned skill store, so History and /skills undo work.
function saveAuthoredSkill(name, content, conversationId = "") {
  if (readBundledSkills().some((skill) => skill.name.toLowerCase() === name.toLowerCase())) {
    return { error: "This name belongs to a built-in skill. Choose a different name." };
  }
  const text = typeof content === "string" ? content.replace(/\r\n/g, "\n") : "";
  const checked = checkSkillText(text);
  if (!checked.ok) return { name, error: `Not saved: ${safetyReasonText(checked.reasons)}. Nothing changed.`, not_executed: true };
  try {
    if (readSkillFile(name)) return { name, error: "A skill with this name already exists; choose another name." };
    const saved = saveSkillText({ name, description: bodyDescription(text) || name, body: text, sessionId: conversationId ?? "", mode: "create", authored: true });
    return { action: "skill_saved", name, path: skillPath(name), version: saved.version, bytes_written: Buffer.byteLength(text, "utf8") };
  } catch (error) {
    return { name, error: `Not saved: ${error.message}` };
  }
}
