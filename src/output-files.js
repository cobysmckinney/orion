// Tool output saved separately from the short result shown in the chat.
// Files live under outputs/<YYYY-MM-DD>/ in the data folder. Old days are pruned.
import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { copyFileInto, writeAll, writeExclusiveFile } from "./file-writes.js";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";
import { MAX_TEXT_FILE_BYTES } from "./binary.js";

export const OUTPUT_DIR = join(CONFIG_DIR, "outputs");
export const OUTPUT_RETENTION_DAYS = 14;
const MAX_OUTPUT_FILE_BYTES = 64 * 1024 * 1024;
let prunedOn = "";

function localDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function safeKind(kind) {
  return String(kind || "output").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40) || "output";
}

// Removes day folders older than the retention window, at most once a day.
export function pruneOutputFiles({ root = OUTPUT_DIR, now = new Date(), days = OUTPUT_RETENTION_DAYS } = {}) {
  const today = localDate(now);
  if (prunedOn === today && root === OUTPUT_DIR) return;
  if (root === OUTPUT_DIR) prunedOn = today;
  const cutoff = now.getTime() - days * 86_400_000;
  let entries = [];
  try { entries = readdirSync(root); } catch { return; }
  for (const entry of entries) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry)) continue;
    try {
      if (statSync(join(root, entry)).mtimeMs < cutoff) removeTreeSync(join(root, entry));
    } catch { /* best effort */ }
  }
}

// A time as text for a file name: 20261201T093000 (UTC).
export const fileStamp = (date = new Date()) => date.toISOString().replace(/[-:]/g, "").replace(/\..*/, "");

// A new, unused base path (without extension) in today's output folder.
function outputBase({ kind, root, now }) {
  pruneOutputFiles({ root, now });
  const directory = join(root, localDate(now));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return join(directory, `${fileStamp(now)}-${safeKind(kind)}-${randomBytes(3).toString("hex")}`);
}

// Preserve the line endings in an already serialized JSON Lines file.
function* lines(text) {
  let start = 0;
  for (let lf = text.indexOf("\n"); lf >= 0; lf = text.indexOf("\n", start)) {
    yield text.slice(start, lf + 1);
    start = lf + 1;
  }
  if (start < text.length) yield text.slice(start);
}

function writeText(fd, path, value, maxBytes) {
  if (Buffer.byteLength(value) <= maxBytes) return { path, bytes: writeAll(fd, Buffer.from(value)), truncated: false };
  const notice = "\n[Gizmo: output file truncated]\n";
  const footer = maxBytes >= notice.length ? notice : "";
  // Buffer.write stops before a UTF-8 character that will not fit.
  const body = Buffer.allocUnsafe(maxBytes);
  let end = body.write(value, 0, maxBytes - footer.length, "utf8");
  end += body.write(footer, end);
  return { path, bytes: writeAll(fd, body, end), truncated: true };
}

// Records include their delimiters. Stop pulling from the producer at the
// first record that will not fit. Never add a plain-text footer to JSON Lines.
export function writeOutputFile({
  kind = "output", text = "", records, extension = "txt", root = OUTPUT_DIR, now = new Date(),
  maxBytes = MAX_OUTPUT_FILE_BYTES,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_OUTPUT_FILE_BYTES) throw new Error("Invalid output file limit.");
  const suffix = extension.replace(/[^a-z0-9]/gi, "") || "txt";
  const path = `${outputBase({ kind, root, now })}.${suffix}`;
  if (suffix.toLowerCase() === "jsonl") records ??= lines(String(text));
  return writeExclusiveFile(path, fd => {
    if (!records) return writeText(fd, path, String(text), maxBytes);
    let bytes = 0;
    for (const record of records) {
      if (Buffer.byteLength(record) > maxBytes - bytes) return { path, bytes, truncated: true };
      bytes += writeAll(fd, Buffer.from(record));
    }
    return { path, bytes, truncated: false };
  });
}

export function outputReaderAdvice(saved) {
  return saved.bytes > MAX_TEXT_FILE_BYTES
    ? `Use run_shell to inspect a small byte range of full_output_path. The file exceeds the ${MAX_TEXT_FILE_BYTES / 1_000_000} MB text tool limit.`
    : "Read it in pages with read_file or search it with search_files.";
}

// A file can omit records even when the query or individual hosts did not.
export function saveOutputRecords(result, writeOutput, options) {
  try {
    const saved = writeOutput(options);
    result.full_output_path = saved.path;
    if (saved.truncated) result.full_output_truncated = true;
    if (saved.bytes > MAX_TEXT_FILE_BYTES) result.full_output_note = outputReaderAdvice(saved);
  } catch (error) { result.full_output_error = error.message; }
}

// The longest prefix of `bytes` (UTF-8) of at most `limit` bytes that does
// not end inside a character.
function utf8Prefix(bytes, limit) {
  if (bytes.length <= limit) return bytes;
  let end = limit;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

// Streaming variant of writeOutputFile for output that arrives in chunks
// (command stdout/stderr). Small outputs stay in memory and are never
// written; once any stream passes `threshold` characters, everything so far
// and everything after goes to per-stream part files on disk, so memory stays
// bounded however long the command runs. finish() joins the parts into one
// file with a labeled section per stream and returns { path, bytes,
// truncated }, or null when nothing spilled. Total bytes are capped at 64 MB.
// An error from the disk is thrown once; the spool is then closed, its part
// files and any half-written output file are removed, and each descriptor is
// closed exactly once.
export function createOutputSpool({
  kind = "output", streams = ["stdout", "stderr"], threshold = 24_000, root = OUTPUT_DIR, now = new Date(),
  maxBytes = MAX_OUTPUT_FILE_BYTES,
} = {}) {
  const pending = Object.fromEntries(streams.map((name) => [name, { chunks: [], chars: 0 }]));
  let parts = null;
  let base = "";
  let writtenBytes = 0;
  let truncated = false;
  let closed = false;

  function writePart(name, text) {
    if (!text || truncated) return;
    const room = maxBytes - writtenBytes;
    if (room <= 0) { truncated = true; return; }
    let bytes = Buffer.from(text, "utf8");
    if (bytes.length > room) { bytes = utf8Prefix(bytes, room); truncated = true; }
    if (!bytes.length) return;
    writeAll(parts[name].fd, bytes);
    parts[name].bytes += bytes.length;
    writtenBytes += bytes.length;
  }

  function spill() {
    base = outputBase({ kind, root, now });
    parts = {};
    for (const name of streams) {
      const path = `${base}.${name}.part`;
      parts[name] = { path, fd: openSync(path, "wx", 0o600), bytes: 0 };
    }
    for (const name of streams) {
      writePart(name, pending[name].chunks.join(""));
      pending[name].chunks = [];
    }
  }

  // Forget the descriptor before closing it. Its number may be reused
  // even if close reports an error.
  function closePart(part) {
    const fd = part.fd;
    part.fd = null;
    if (fd !== null) closeSync(fd);
  }

  function closeParts() {
    if (closed) return;
    closed = true;
    for (const name of streams) pending[name].chunks = [];
    if (!parts) return;
    for (const part of Object.values(parts)) {
      try { closePart(part); } catch { /* best effort */ }
      try { unlinkSync(part.path); } catch { /* best effort */ }
    }
  }

  // Runs a step that writes; on any error the spool is closed and cleaned up
  // before the error is rethrown.
  function guarded(step) {
    try { return step(); } catch (error) { closeParts(); throw error; }
  }

  function joinParts(header) {
    for (const part of Object.values(parts)) closePart(part);
    const path = `${base}.txt`;
    return writeExclusiveFile(path, fd => {
      let bytes = 0;
      const write = (text) => { bytes += writeAll(fd, Buffer.from(text, "utf8")); };
      if (header) write(`${header.trimEnd()}\n\n`);
      for (const name of streams) {
        write(`===== ${name} (${parts[name].bytes.toLocaleString("en-US")} bytes) =====\n`);
        bytes += copyFileInto(fd, parts[name].path);
        write(`\n===== end of ${name} =====\n\n`);
      }
      if (truncated) write(`[Gizmo: output file truncated at ${Math.round(maxBytes / 1024 / 1024)} MB]\n`);
      return { path, bytes, truncated };
    });
  }

  return {
    append(name, text) {
      if (!text || closed || !pending[name]) return;
      if (parts) return guarded(() => writePart(name, text));
      pending[name].chunks.push(text);
      pending[name].chars += text.length;
      if (pending[name].chars > threshold) guarded(spill);
    },
    // `header` is written first; it must not contain secrets.
    finish({ header = "" } = {}) {
      if (!parts || closed) return null;
      try { return joinParts(header); } finally { closeParts(); }
    },
    discard() { closeParts(); },
  };
}
