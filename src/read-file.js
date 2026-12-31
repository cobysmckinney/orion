// The decoded text, its revision and sparse line index stay together in
// the reader. Only the requested page crosses the worker boundary.
import { statSync } from "node:fs";
import { DEFAULT_READ_MAX_LINES } from "./constants.js";
import { isPrivateConfigFile } from "./paths.js";
import { MAX_TEXT_FILE_BYTES, readTextBytes, decodeText, lineEndingStyle } from "./binary.js";
import { nextLineBreak } from "./core/text-lines.js";
import { isBinaryDocument } from "./document-extraction.js";
import { fileRevision } from "./file-writes.js";
import { failureField } from "./run-causes.js";

const READ_MAX_LINES_CEILING = 20_000;
// Below the 60,000-character tool result budget, leaving room for metadata
// and JSON escaping, so a page is normally returned exactly as described.
export const READ_MAX_CHARS = 40_000;
const READ_CACHE_ENTRIES = 4;
// Share the old four 8 MB allowances so a single larger file can be paged
// without hashing and decoding it again. Count the source bytes, not lines.
const READ_CACHE_BYTES = MAX_TEXT_FILE_BYTES;
// Decoded line index per file revision, so paging a large file does not
// re-read, re-hash and re-index it for every page.
const readCache = new Map();

function readRange(args) {
  const rawStart = args.start_line;
  const rawLines = args.max_lines;
  const startLine = rawStart === undefined || rawStart === null || rawStart === ""
    ? 1
    : Number(rawStart);
  const maxLines = rawLines === undefined || rawLines === null || rawLines === ""
    ? DEFAULT_READ_MAX_LINES
    : Number(rawLines);

  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new Error("read_file start_line must be a whole number of at least 1.");
  }
  if (!Number.isInteger(maxLines) || maxLines < 1) {
    throw new Error("read_file max_lines must be a whole number of at least 1.");
  }

  return { startLine, maxLines: Math.min(maxLines, READ_MAX_LINES_CEILING) };
}

function rememberRead(key, entry) {
  readCache.delete(key);
  readCache.set(key, entry);
  let bytes = 0;
  for (const file of readCache.values()) bytes += file.sourceBytes;
  for (const [path, file] of readCache) {
    if (readCache.size <= READ_CACHE_ENTRIES && bytes <= READ_CACHE_BYTES) break;
    readCache.delete(path);
    bytes -= file.sourceBytes;
  }
}

// Index one line in each block. A few megabytes of short lines can use
// hundreds of megabytes if every line gets its own string in the cache.
const LINE_BLOCK = 256;
function indexLines(text) {
  const blocks = [0];
  let totalLines = 1;
  for (let next = nextLineBreak(text, 0); next !== -1 && next < text.length; next = nextLineBreak(text, next)) {
    if (totalLines % LINE_BLOCK === 0) blocks.push(next);
    totalLines++;
  }
  return { text, blocks, totalLines };
}

// Reused while size, timestamps and inode are unchanged. edit_file still
// checks the revision against the bytes on disk.
function fileLines(fullPath, stats) {
  const stamp = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
  const cached = readCache.get(fullPath);
  if (cached?.stamp === stamp) {
    rememberRead(fullPath, cached);
    return cached;
  }
  const rawBytes = readTextBytes(fullPath, stats);
  if (!rawBytes) return null;
  const decoded = decodeText(rawBytes);
  const entry = {
    stamp,
    sourceBytes: rawBytes.length,
    revision: fileRevision(rawBytes),
    ...indexLines(decoded.text),
    eol: lineEndingStyle(decoded.text),
    encoding: decoded.encoding,
    bom: decoded.bom,
  };
  rememberRead(fullPath, entry);
  return entry;
}

// Locate the page within its block, then slice the original text once so
// mixed LF, CRLF and CR terminators can be copied into exact edits.
function selectPage({ text, blocks, totalLines }, startLine, maxLines) {
  const offset = startLine - 1;
  let start = blocks[Math.floor(offset / LINE_BLOCK)];
  for (let i = 0; i < offset % LINE_BLOCK; i++) start = nextLineBreak(text, start);

  const count = Math.min(maxLines, totalLines - offset);
  const limit = Math.min(text.length, start + READ_MAX_CHARS);
  let end = start;
  let consumed = 0;
  while (consumed < count) {
    const afterBreak = nextLineBreak(text, end, limit);
    const next = afterBreak === -1 ? text.length : afterBreak;
    if (next > limit) break;
    end = next;
    consumed++;
  }
  if (!consumed) {
    // A single longer line returns a prefix. Keep surrogate pairs and
    // CRLF terminators intact.
    end = start + READ_MAX_CHARS;
    if ((text.charCodeAt(end - 1) & 0xfc00) === 0xd800 || (text[end - 1] === "\r" && text[end] === "\n")) end--;
  }
  return { content: text.slice(start, end), consumed, partialLine: !consumed, limitedByChars: consumed < count };
}

function pageNote({ startLine, lastLine, totalLines, partialLine, limitedByChars }) {
  if (partialLine) {
    const next = startLine < totalLines ? ` The next line is start_line ${startLine + 1}.` : "";
    return `Line ${startLine} exceeds the ${READ_MAX_CHARS.toLocaleString("en-US")}-character page limit. Only its beginning is returned and it is not complete. Use a bounded character-range inspection for the rest of this line.${next}`;
  }
  const reason = limitedByChars ? ` (stopped before the ${READ_MAX_CHARS.toLocaleString("en-US")}-character page limit)` : "";
  return `Returned complete lines ${startLine}-${lastLine} of ${totalLines}${reason}. Request the next range with start_line ${lastLine + 1}.`;
}

export function readFilePage(args) {
  const fullPath = args.path;
  // Recheck access in the current conversation and bot even on cache hits.
  try {
    if (isPrivateConfigFile(fullPath)) {
      return { path: fullPath, error: "Gizmo private configuration is not exposed to the model." };
    }

    const stats = statSync(fullPath);
    if (!stats.isFile()) {
      return {
        path: fullPath,
        error: "Path is not a regular file. Use list_files or find_files for directories.",
      };
    }
    if (stats.size > MAX_TEXT_FILE_BYTES) {
      return { path: fullPath, size_bytes: stats.size,
        error: "File exceeds the 32 MB read_file limit. Use run_shell for a targeted inspection." };
    }
    const { startLine, maxLines } = readRange(args);
    const file = fileLines(fullPath, stats);
    if (!file) {
      return {
        path: fullPath,
        size_bytes: stats.size,
        error: isBinaryDocument(fullPath)
          ? "This is a PDF or Office document, not plain text, so read_file cannot show it. Read its text with extract_document."
          : "File looks like binary data, so its contents were not returned. Use run_shell for a hex or text dump.",
      };
    }

    const { totalLines } = file;

    if (startLine > totalLines) {
      return {
        path: fullPath,
        total_lines: totalLines,
        error: `start_line ${startLine} is past the end of the file (${totalLines} lines).`,
      };
    }

    const page = selectPage(file, startLine, maxLines);
    const lastLine = startLine - 1 + page.consumed;
    const result = {
      path: fullPath,
      total_lines: totalLines,
      revision: file.revision,
      eol: file.eol,
      encoding: file.encoding,
      ...(file.bom ? { bom: true } : {}),
      start_line: startLine,
      returned_lines: page.consumed,
      content: page.content,
    };
    if (page.partialLine || lastLine < totalLines) {
      const next = page.partialLine ? startLine + 1 : lastLine + 1;
      result.truncated = true;
      // The line to pass as start_line for the next page.
      if (next <= totalLines) result.next_start = next;
      result.note = pageNote({ startLine, lastLine, totalLines, ...page });
    }
    return result;
  } catch (err) {
    return {
      path: fullPath,
      error: err.message,
      ...failureField(err),
    };
  }
}
