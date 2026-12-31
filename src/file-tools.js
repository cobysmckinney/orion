import {
  readdirSync, existsSync, statSync, lstatSync,
  rmdirSync, mkdirSync, mkdtempSync, renameSync, cpSync, readlinkSync, symlinkSync,
  chmodSync, linkSync, utimesSync, constants as fsConstants,
} from "node:fs";
import { copyFile, cp, link, mkdtemp, readdir, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { removeTree, removeTreeSync } from "./core/remove-tree.js";
import { lineContentEnd, nextLineBreak } from "./core/text-lines.js";
import { createWorkerQueue } from "./worker-queue.js";
import { failureField } from "./run-causes.js";
import { workspaceConversation, workspaceDirectory } from "./workspace.js";
import { botKnowledge } from "./bot-knowledge.js";
import { deleteApprovalChanged, destructiveTarget, moveSourceRevision } from "./file-change-preview.js";
import { retryBusyFile, retryBusyFileSync } from "./file-destination.js";
import { finishLinkedMove, moveFileByCopy } from "./file-move.js";
import { beforeFileChange, rememberFileChange } from "./file-undo.js";
import { moveToTrash, trashAvailable, TRASH_NAME } from "./trash.js";
import { join, basename, dirname, relative } from "node:path";
import {
  MAX_SEARCH_RESULTS, MAX_GLOB_RESULTS, DEFAULT_SEARCH_TIMEOUT_MS,
} from "./constants.js";
import {
  resolveAbsPath, describeProtection, describeDestructivePath, isPrivateConfigFile,
  createPrivateFileChecker, holdsConfigDirectory, isCaseOnlyRename, wildcardToRegExp, isOtherConversationResultPath,
} from "./paths.js";
import { MAX_TEXT_FILE_BYTES, isProbablyBinaryFile, readTextBytes, decodeText, lineCount } from "./binary.js";

// The search worker is killed at DEFAULT_SEARCH_TIMEOUT_MS. Walks stop on
// their own earlier so they can still return partial results.
export const SEARCH_WORK_BUDGET_MS = DEFAULT_SEARCH_TIMEOUT_MS - 5_000;
const SEARCH_BUDGET_LABEL = `${SEARCH_WORK_BUDGET_MS / 1000} second`;

// Shared walking limits keep a search from stalling the agent loop on a huge
// tree. The deadline is a wall-clock budget, not a per-file timeout. This
// list is deliberately conservative: only directories that are near-universally
// build output, dependency trees, or VCS/tooling metadata, never something a
// project might keep source in (e.g. "vendor" is excluded on purpose).
const SKIPPED_DIRECTORIES = new Set([
  ".git", "node_modules", "$RECYCLE.BIN", "System Volume Information",
  ".svn", ".hg", "__pycache__", ".venv", "venv", "dist", "build", ".next", ".cache",
  "bin", "obj", "target", ".gradle", ".idea", ".vs", ".vscode",
  ".pytest_cache", ".tox", ".mypy_cache", ".ruff_cache", "coverage",
  ".turbo", ".parcel-cache", ".nuxt", ".output", ".svelte-kit",
]);

function isSkipped(name, includeSkipped) {
  if (includeSkipped) return false;
  return SKIPPED_DIRECTORIES.has(name);
}

// A walk reads files up to the first limit so one huge log cannot use up the
// time budget. A file named as the search path is deliberate, so it is read
// up to read_file's limit.
const MAX_WALKED_FILE_BYTES = 4_000_000;
const MAX_LISTED_SKIPPED_FOLDERS = 20;

const counted = (count, noun) => `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;

// What a search left out, for its result. "No matches" must not read as "not
// there" when part of the tree was never looked at: the result names it,
// says how to include it, and is not complete. Binary files are the
// exception: a text search has nothing to find in them, so they are counted
// without making the result incomplete.
function describeSkipped({ folders = [], moreFolders = 0, unreadable = 0, largeFiles = 0, binaryFiles = 0 }) {
  const skipped = {};
  const parts = [];
  if (folders.length) {
    skipped.folders = folders;
    if (moreFolders) skipped.more_folders = moreFolders;
    parts.push(`${counted(folders.length + moreFolders, "folder")} skipped by default (include_skipped: true searches them)`);
  }
  if (largeFiles) {
    skipped.large_files = largeFiles;
    parts.push(`${counted(largeFiles, "file")} over ${MAX_WALKED_FILE_BYTES / 1_000_000} MB (pass one as path to search it)`);
  }
  if (unreadable) {
    skipped.unreadable = unreadable;
    parts.push(`${counted(unreadable, "item")} that could not be read`);
  }
  if (binaryFiles) {
    skipped.binary_files = binaryFiles;
    parts.push(`${counted(binaryFiles, "binary file")} (extract_document reads PDF and Office files)`);
  }
  return {
    fields: parts.length ? { skipped } : {},
    note: parts.length ? `Not searched: ${parts.join("; ")}.` : "",
    incomplete: Boolean(folders.length || largeFiles || unreadable),
  };
}

// Wildcard patterns are translated into a regular expression so no external
// program (findstr, Get-ChildItem -Filter, ripgrep) has to be present. Names
// match case-insensitively and support {a,b} alternatives.
export function globToRegExp(pattern) {
  const source = String(pattern ?? "").trim();
  if (!source) throw new Error("A wildcard or name pattern is required.");
  return wildcardToRegExp(source);
}

export function compileSearchPattern(pattern, caseSensitive) {
  const source = String(pattern ?? "");
  if (!source) throw new Error("A search pattern is required.");
  try {
    return new RegExp(source, caseSensitive ? "" : "i");
  } catch (err) {
    throw new Error(`Invalid regular expression: ${err.message}`);
  }
}

function globToMatcher(glob) {
  return glob === undefined ? null : globToRegExp(glob);
}

function checkedSearchRoot(path, isPrivate) {
  if (isPrivate(path)) throw new Error(describeProtection(path));
  const stats = statSync(path, { throwIfNoEntry: false });
  if (!stats) throw Object.assign(new Error("Search path does not exist."), { code: "ENOENT" });
  if (!stats.isFile() && !stats.isDirectory()) throw new Error("Search path must be a regular file or directory.");
  return stats;
}

// Returns whether the walk was cut short, and what it did not enter: `folders`
// (paths below root that are skipped by default, the first few by name and
// the rest as a count) and the number of folders that could not be listed.
function walk(root, { includeDirectories = false, onFile, onDirectory, isPrivate, deadline, includeSkipped = false }) {
  const stack = [root];
  let visited = 0;
  const outcome = { truncated: false, folders: [], moreFolders: 0, unreadable: 0 };

  while (stack.length) {
    if (deadline && Date.now() > deadline) {
      outcome.truncated = true;
      break;
    }

    const directory = stack.pop();
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      outcome.unreadable++;
      continue;
    }

    for (const entry of entries) {
      if (++visited > 200_000 || Date.now() > deadline) {
        outcome.truncated = true;
        return outcome;
      }

      const fullPath = join(directory, entry.name);

      if (entry.isDirectory()) {
        // A skipped folder can still be found by its name; it is not entered.
        if (includeDirectories && onDirectory?.(fullPath, entry.name) === false) return outcome;
        if (!isSkipped(entry.name, includeSkipped)) stack.push(fullPath);
        else if (isPrivate(fullPath)) continue;
        else if (outcome.folders.length < MAX_LISTED_SKIPPED_FOLDERS) outcome.folders.push(relative(root, fullPath));
        else outcome.moreFolders++;
      } else if (entry.isFile()) {
        if (onFile?.(fullPath, entry.name) === false) return outcome;
      }
    }
  }

  return outcome;
}

// Keep the match in view even on a single-line file. If the match itself
// is wider than the excerpt, show its beginning.
function searchExcerpt(line, match) {
  const width = 400;
  if (line.length <= width) return line;
  const before = Math.max(0, Math.floor((width - match[0].length) / 2));
  let start = Math.max(0, Math.min(match.index - before, line.length - width));
  let end = start + width;
  if (start > 0 && (line.charCodeAt(start) & 0xfc00) === 0xdc00) start--;
  if ((line.charCodeAt(end - 1) & 0xfc00) === 0xd800) end++;
  return (start ? "..." : "") + line.slice(start, end) + (end < line.length ? "..." : "");
}

export function searchFilesTool(args = {}) {
  const pattern = args.pattern;
  const rootPath = resolveAbsPath(args.path || ".");
  const maxResults = Math.min(
    Math.max(Number.isInteger(args.max_results) && args.max_results > 0 ? args.max_results : 100, 1),
    MAX_SEARCH_RESULTS,
  );
  const deadline = Date.now() + SEARCH_WORK_BUDGET_MS;

  let regex;
  let matcher;
  let isPrivate;
  let rootStats;
  try {
    isPrivate = createPrivateFileChecker();
    rootStats = checkedSearchRoot(rootPath, isPrivate);
    regex = compileSearchPattern(pattern, args.case_sensitive === true);
    matcher = globToMatcher(args.glob);
  } catch (err) {
    return { path: rootPath, error: err.message, ...failureField(err), complete: false };
  }

  const matches = [];
  let filesScanned = 0;
  let stopReason = "";
  const left = { largeFiles: 0, binaryFiles: 0, unreadable: 0 };
  const namedFile = rootStats.isFile();
  if (namedFile && rootStats.size > MAX_TEXT_FILE_BYTES) {
    return { pattern: String(pattern ?? ""), path: rootPath, size_bytes: rootStats.size, complete: false,
      error: `File is larger than the ${MAX_TEXT_FILE_BYTES / 1_000_000} MB search_files limit, so it was not searched. Use run_shell for a targeted search.` };
  }

  const inspectFile = (fullPath, name) => {
    if (matcher && !matcher.test(name)) return undefined;
    let content;
    try {
      const stats = namedFile ? rootStats : statSync(fullPath);
      // Private files are left out without a trace.
      if (!namedFile && isPrivate(fullPath, stats)) return undefined;
      if (!namedFile && stats.size > MAX_WALKED_FILE_BYTES) { left.largeFiles++; return undefined; }
      const bytes = readTextBytes(fullPath, stats);
      if (!bytes) {
        if (namedFile) throw new Error("File looks like binary data, so it was not searched. extract_document reads PDF and Office files; use run_shell for other formats.");
        left.binaryFiles++;
        return undefined;
      }
      content = decodeText(bytes).text;
    } catch (error) {
      if (namedFile) throw error;
      left.unreadable++;
      return undefined;
    }
    filesScanned++;

    // Walk one line at a time, including the empty line after a final break.
    let start = 0;
    for (let number = 1; ; number++) {
      if (Date.now() > deadline) {
        stopReason = `Search stopped at the ${SEARCH_BUDGET_LABEL} time budget; results are partial.`;
        return false;
      }
      const next = nextLineBreak(content, start);
      const line = content.slice(start, lineContentEnd(content, next));
      const match = regex.exec(line);
      if (match) matches.push({ file: fullPath, line: number, text: searchExcerpt(line, match) });
      if (matches.length >= maxResults) {
        stopReason = `Stopped at ${maxResults} matches (max_results cap).`;
        return false;
      }
      if (next === -1) break;
      start = next;
    }
    return undefined;
  };

  let walkResult = { truncated: false };
  try {
    if (namedFile) inspectFile(rootPath, basename(rootPath));
    else walkResult = walk(rootPath, { onFile: inspectFile, isPrivate, deadline, includeSkipped: args.include_skipped === true });
  } catch (err) {
    return { pattern, path: rootPath, error: err.message, ...failureField(err), complete: false };
  }

  const skipped = describeSkipped({ ...walkResult, ...left, unreadable: left.unreadable + (walkResult.unreadable ?? 0) });
  const limit = stopReason || (walkResult.truncated ? "Directory walk was cut short by the search limits." : "");
  const nothing = skipped.note ? "No matches in what was searched." : "No matches found. Widen the pattern or drop the glob filter.";
  const note = [limit || (matches.length ? "" : nothing), skipped.note].filter(Boolean).join(" ");

  return {
    pattern: String(pattern ?? ""),
    path: rootPath,
    files_scanned: filesScanned,
    ...(matches.length ? { match_count: matches.length } : {}),
    matches,
    complete: !limit && !skipped.incomplete,
    ...skipped.fields,
    ...(note ? { note } : {}),
  };
}

export function findFilesTool(args = {}) {
  const rootPath = resolveAbsPath(args.path || ".");
  const maxResults = Math.min(
    Math.max(Number.isInteger(args.max_results) && args.max_results > 0 ? args.max_results : 100, 1),
    MAX_GLOB_RESULTS,
  );
  const includeDirectories = args.include_directories === true;

  // A pattern with no wildcard becomes an exact, case-insensitive name match,
  // so "main.js" does not accidentally become a substring search.
  let matcher;
  let isPrivate;
  let rootStats;
  try {
    matcher = globToMatcher(String(args.pattern ?? "").trim());
    isPrivate = createPrivateFileChecker();
    rootStats = checkedSearchRoot(rootPath, isPrivate);
  } catch (err) {
    return { path: rootPath, error: err.message, ...failureField(err), complete: false };
  }

  const found = [];
  // capped: stopped at max_results. cutShort: the walk ran out of its time or
  // entry budget, so names may exist that were never reached.
  let capped = false, cutShort = false;
  const collect = (fullPath, name) => {
    if (matcher.test(name) && !isPrivate(fullPath)) {
      found.push(fullPath);
      if (found.length >= maxResults) {
        capped = true;
        return false;
      }
    }
    return undefined;
  };

  let walkResult = {};
  try {
    if (rootStats.isFile()) {
      if (matcher.test(basename(rootPath))) found.push(rootPath);
    } else {
      walkResult = walk(rootPath, {
        includeDirectories,
        onFile: collect,
        onDirectory: collect,
        isPrivate,
        deadline: Date.now() + SEARCH_WORK_BUDGET_MS,
        includeSkipped: args.include_skipped === true,
      });
      cutShort = !capped && walkResult.truncated === true;
    }
  } catch (err) {
    return { pattern: String(args.pattern ?? ""), path: rootPath, error: err.message, complete: false };
  }

  const skipped = describeSkipped(walkResult);
  const limit = capped ? `Stopped at ${maxResults} results (max_results cap).`
    : cutShort ? "Directory walk was cut short by the search limits; names may exist that were not reached. Search a narrower directory." : "";
  const nothing = skipped.note ? "No names matched in what was searched." : "No names matched. Widen the pattern or search a different directory.";
  const note = [limit || (found.length ? "" : nothing), skipped.note].filter(Boolean).join(" ");

  return {
    pattern: String(args.pattern ?? ""),
    path: rootPath,
    count: found.length,
    files: found,
    complete: !limit && !skipped.incomplete,
    ...(limit ? { truncated: true } : {}),
    ...skipped.fields,
    ...(note ? { note } : {}),
  };
}

// --- Listing a folder ----------------------------------------------------------

const DEFAULT_LIST_ITEMS = 200;
const MAX_LIST_ITEMS = 500;
// Ordering by date or size reads the details of every entry first.
const MAX_SORTED_ENTRIES = 20_000;
const LIST_ORDERS = ["name", "modified", "size"];
const listInWorker = createWorkerQueue(new URL("./list-files-worker.js", import.meta.url),
  { label: "Folder listing", timeoutMs: DEFAULT_SEARCH_TIMEOUT_MS });
const LISTING_LIFETIME_MS = 30_000;
const MAX_LISTINGS = 4;
const listings = new Map();

function entryType(entry) {
  return entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "link" : entry.isFile() ? "file" : "other";
}

// One entry as the model sees it. Whole seconds tell files apart and keep a
// long listing short; a folder's own size says nothing about its contents,
// so only files have one. An entry that cannot be read keeps its name and type.
function describeEntry(directory, entry) {
  const described = { name: entry.name, type: entryType(entry) };
  try {
    const stats = lstatSync(join(directory, entry.name));
    if (described.type === "file") described.size_bytes = stats.size;
    described.modified = stats.mtimeMs;
  } catch {}
  return described;
}

// The same order on every system: by name without regard to case.
function byName(a, b) {
  const left = a.name.toLowerCase(), right = b.name.toLowerCase();
  return left < right ? -1 : left > right ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
// Newest or largest first; entries without the detail come last, by name.
const descendingBy = (field) => (a, b) => {
  if (a[field] === undefined || b[field] === undefined) return (a[field] === undefined) - (b[field] === undefined) || byName(a, b);
  return a[field] < b[field] ? 1 : a[field] > b[field] ? -1 : byName(a, b);
};
const LIST_COMPARATORS = { modified: descendingBy("modified"), size: descendingBy("size_bytes") };

function wholeNumber(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

// A changed directory or link target invalidates a continuation. In-place
// writes to children need not change the directory, so the first page always
// takes a fresh snapshot and subsequent pages have a short, fixed lifetime.
function directoryStamp(path) {
  const { dev, ino, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return `${dev}:${ino}:${mtimeNs}:${ctimeNs}`;
}

function rememberListing(key, snapshot) {
  listings.set(key, snapshot);
  let count = 0;
  for (const { entries } of listings.values()) count += entries.length;
  for (const [oldest, { entries }] of listings) {
    if (listings.size <= MAX_LISTINGS && count <= MAX_SORTED_ENTRIES) break;
    listings.delete(oldest);
    count -= entries.length;
  }
}

function cachedListing(key, stamp, start) {
  const cached = listings.get(key);
  listings.delete(key);
  if (start > 1 && cached?.stamp === stamp && Date.now() < cached.expires) {
    listings.set(key, cached);
    return cached;
  }
}

function orderedListing(path, order, start) {
  const byMetadata = order !== "name";
  const key = byMetadata && JSON.stringify([workspaceDirectory(), workspaceConversation(), botKnowledge().id, path, order]);
  const stamp = byMetadata && directoryStamp(path);
  const cached = byMetadata ? cachedListing(key, stamp, start) : null;
  const entries = cached?.entries ?? readdirSync(path, { withFileTypes: true });
  const total = entries.length;
  if (start > Math.max(total, 1)) {
    return { total_items: total, error: `start ${start} is past the end of the listing (${total} entries).` };
  }
  if (cached) return cached;
  if (!byMetadata) return { entries: entries.sort(byName) };
  if (total > MAX_SORTED_ENTRIES) {
    return { total_items: total,
      error: `This folder has ${total.toLocaleString("en-US")} entries; ordering by ${order} is limited to ${MAX_SORTED_ENTRIES.toLocaleString("en-US")}. List it by name, or narrow it with find_files.` };
  }
  const sorted = entries.map(entry => describeEntry(path, entry)).sort(LIST_COMPARATORS[order]);
  const snapshot = { entries: sorted, stamp, expires: Date.now() + LISTING_LIFETIME_MS };
  // Even a page containing every entry can be shortened by boundToolResult.
  if (total > 1 && stamp === directoryStamp(path)) rememberListing(key, snapshot);
  return snapshot;
}

export function listFilesTool(args = {}, { signal } = {}) {
  const fullPath = resolveAbsPath(args.path || ".");
  const order = args.sort ?? "name";
  if (!LIST_ORDERS.includes(order)) return { path: fullPath, error: `sort must be one of: ${LIST_ORDERS.join(", ")}.` };
  const start = wholeNumber(args.start, 1);
  const maxItems = Math.min(wholeNumber(args.max_items, DEFAULT_LIST_ITEMS), MAX_LIST_ITEMS);
  // Agent calls carry a signal. Keep direct library calls synchronous.
  if (signal) {
    return listInWorker({ path: fullPath, sort: order, start, max_items: maxItems }, signal)
      .catch(error => ({ path: fullPath, error: signal.aborted ? "Folder listing cancelled." : error.message, ...(!signal.aborted && failureField(error)) }));
  }
  // Check the current owner and link target even on a cached continuation.
  if (isOtherConversationResultPath(fullPath)) return { path: fullPath, error: describeProtection(fullPath) };

  try {
    const listing = orderedListing(fullPath, order, start);
    if (listing.error) return { path: fullPath, ...listing };
    const total = listing.entries.length;
    const page = listing.entries.slice(start - 1, start - 1 + maxItems).map(entry => {
      // Look up only the requested names. For metadata sorts, format a copy
      // so overlapping pages keep the original, full-precision timestamps.
      const copy = order === "name" ? describeEntry(fullPath, entry) : { ...entry };
      if (copy.modified !== undefined) copy.modified = new Date(copy.modified).toISOString().replace(/\.\d+Z$/, "Z");
      return copy;
    });
    const end = start - 1 + page.length;
    return {
      path: fullPath,
      total_items: total,
      start,
      files: page,
      ...(end < total ? {
        truncated: true,
        next_start: end + 1,
        // The result budget can change next_start before the model sees it.
        note: `Ordered by ${order}. Pass next_start as start and keep the same sort for the next page.`,
      } : {}),
    };
  } catch (err) {
    return { path: fullPath, error: err.message, ...failureField(err) };
  }
}

export function fileInfoTool(args = {}) {
  const target = resolveAbsPath(args.path || ".");
  let stats;
  try {
    stats = lstatSync(target);
  } catch (err) {
    return { path: target, exists: false, error: err.message, ...failureField(err) };
  }

  const info = {
    path: target,
    exists: true,
    type: stats.isDirectory() ? "dir" : stats.isSymbolicLink() ? "link" : stats.isFile() ? "file" : "other",
    size_bytes: stats.size,
    modified: stats.mtime.toISOString(),
    created: stats.birthtime?.toISOString?.() ?? null,
  };

  const protection = describeProtection(target);
  if (protection) info.note = protection;

  if (stats.isDirectory()) {
    try {
      info.entries = readdirSync(target).length;
    } catch {}
    return info;
  }

  if (!stats.isFile() || isPrivateConfigFile(target)) return info;
  if (stats.size > MAX_WALKED_FILE_BYTES) {
    info.binary = isProbablyBinaryFile(target);
    return info;
  }
  try {
    const bytes = readTextBytes(target, stats);
    info.binary = !bytes;
    if (bytes) {
      const content = decodeText(bytes).text;
      info.lines = lineCount(content);
      info.characters = content.length;
      info.crlf = content.includes("\r\n");
    }
  } catch { /* Only the metadata is available. */ }
  return info;
}

// Puts the item in the Recycle Bin or Trash where the desktop app offers it
// (src/trash.js), and otherwise deletes it for good, as the result says.
// Returns a promise only in the first case.
export function deletePathTool(args = {}, { signal } = {}) {
  let target;
  try { target = destructiveTarget(args.path || "."); }
  catch (error) { return { path: resolveAbsPath(args.path || "."), error: error.message, not_executed: true }; }
  const recursive = args.recursive === true;

  if (signal?.aborted) return { path: target, error: "Deletion cancelled. Nothing was deleted.", not_executed: true };
  if (target === resolveAbsPath(".")) {
    return { path: target, error: "Refusing to delete the working directory itself." };
  }
  const protection = describeDestructivePath(target);
  if (protection) return { path: target, error: protection };
  let stats;
  try {
    stats = lstatSync(target);
  } catch (err) {
    return { path: target, ...(err.code === "ENOENT" ? { exists: false } : {}), error: err.message, ...failureField(err) };
  }
  if (deleteApprovalChanged(args, target)) {
    return { path: target, error: "The file or folder changed or could not be checked during approval. Review it again. Nothing was deleted.", not_executed: true };
  }

  let empty = false;
  if (stats.isDirectory()) {
    let entries = [];
    try {
      entries = readdirSync(target);
      empty = !entries.length;
    } catch {}
    if (entries.length > 0 && !recursive) {
      return {
        path: target,
        error: `Directory is not empty (${entries.length} entries). Pass recursive: true to delete it and its contents.`,
      };
    }
  }
  // A link holds nothing to get back, and a trash may follow it.
  if (trashAvailable() && !stats.isSymbolicLink()) return trashPath(target, stats, empty);
  return deletePermanently(target, stats, recursive);
}

const deleted = (target, stats) => ({
  path: target,
  action: stats.isDirectory() ? "directory_deleted" : "file_deleted",
  deleted_type: stats.isDirectory() ? "dir" : "file",
  size_bytes: stats.isDirectory() ? null : stats.size,
});

const isGone = (path) => { try { lstatSync(path); return false; } catch (error) { return error.code === "ENOENT"; } };

function sameItem(path, before) {
  try {
    const now = lstatSync(path);
    return now.ino === before.ino && now.size === before.size && now.mtimeMs === before.mtimeMs;
  } catch { return false; }
}

async function trashPath(target, stats, empty) {
  try {
    await moveToTrash(target);
    return { ...deleted(target, stats), moved_to: TRASH_NAME };
  } catch (error) {
    if (isGone(target)) {
      return { path: target, error: `The ${TRASH_NAME} reported a problem (${error.message}), but the item is no longer in its folder. Look for it in the ${TRASH_NAME}.` };
    }
    // Another program may have saved or replaced it meanwhile.
    if (!stats.isDirectory() && !sameItem(target, stats)) {
      return { path: target, error: `The file changed while Gizmo tried to move it to the ${TRASH_NAME}. Nothing was deleted. Look at it again.` };
    }
    // One file goes as it always did. A whole folder is too much to lose for
    // good when the user expects to find it again, so an empty one is removed
    // only while it still is empty.
    if (!stats.isDirectory() || empty) return deletePermanently(target, stats, false);
    return { path: target, error: `The folder could not be moved to the ${TRASH_NAME} (${error.message}). ` +
      "Look at the folder before anything else. Deleting it for good needs a shell command the user approves.", ...failureField(error) };
  }
}

function deletePermanently(target, stats, recursive) {
  try {
    // A link (also a junction) is removed itself, never what it points to.
    if (stats.isDirectory() && !recursive) rmdirSync(target);
    else removeTreeSync(target);
    return { ...deleted(target, stats), permanent: true };
  } catch (err) {
    return { path: target, error: err.message };
  }
}

const MOVE_CANCELLED = "Move cancelled. Nothing was moved.";

export function movePathTool(args = {}, context = {}) {
  const { signal } = context;
  if (!args.source || !args.destination) {
    return { error: "move_path needs both source and destination." };
  }
  const destination = resolveAbsPath(args.destination);
  let source;
  try { source = destructiveTarget(args.source); }
  catch (error) { return { source: resolveAbsPath(args.source), destination, error: error.message, not_executed: true }; }
  if (signal?.aborted) return { source, destination, error: MOVE_CANCELLED };
  const protection = describeDestructivePath(source) || describeDestructivePath(destination);
  if (protection) return { source, destination, error: protection };

  try {
    // lstat: a link whose target is gone is still an entry, to move or to find in the way.
    const entry = lstatSync(source, { throwIfNoEntry: false, bigint: true });
    if (!entry) return { source, destination, error: `Source does not exist: ${source}`, failure: "not_found" };
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    if (existing && !isCaseOnlyRename(source, destination)) {
      return { source, destination, error: `Destination already exists: ${destination}. Gizmo never overwrites on move.` };
    }
    const change = signal && beforeFileChange(context, source);
    if (signal?.aborted) return { source, destination, error: MOVE_CANCELLED };
    if (!existing && entry.isFile()) {
      try { linkSync(source, destination); }
      catch (err) {
        if (err.code === "EEXIST") return { source, destination, error: `Destination already exists: ${destination}. Gizmo never overwrites on move.` };
        // FAT volumes and some shares cannot create hard links. The copy
        // path also creates the file exclusively, even on the same drive.
        if (!["EXDEV", "ENOTSUP", "ENOSYS", "EISDIR", "EPERM", "UNKNOWN"].includes(err.code)) throw err;
        const stagedCopy = signal && (async () => {
          await copySingleFile(source, destination, signal, MOVE_CANCELLED);
          if (signal.aborted) throw new Error(`Copied to ${destination}. Move cancelled. The source was not removed.`);
        });
        return moveFileByCopy(source, destination, entry, err.code === "EXDEV", stagedCopy);
      }
      finishLinkedMove(source, destination, entry);
    } else {
      // Keep native rename semantics for folders, links and a change in
      // spelling of the same directory entry.
      try { renameSync(source, destination); }
      catch (err) {
        if (err.code !== "EXDEV") throw err;
        return copyThenRemove(source, destination, signal);
      }
    }
    const result = { source, destination, action: "moved" };
    return change ? rememberFileChange(change, result) : result;
  } catch (err) {
    return { source, destination, error: err.message };
  }
}

// Copy into a private sibling. Until publication another program can create
// the requested folder and write into it. Never merge into that folder or
// remove it while cleaning up a cancelled or failed copy.
const copyPrefix = (destination) => join(dirname(destination), ".copy-");
function publishFolder(staging, destination) {
  if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error(`Destination already exists: ${destination}.`);
  renameSync(staging, destination);
}

// rename cannot cross drives or volumes (EXDEV). Copy without overwriting,
// then delete the source; a failed copy removes only what it created.
// Links keep their targets as written (verbatimSymlinks): fs.cp would
// otherwise point a relative link into the source, which is then deleted.
const COPY_TREE_OPTIONS = Object.freeze({ recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
const COPY_CLEANUP = { maxRetries: 4, retryDelay: 50 };
const PRIVATE_SOURCE = "Gizmo private configuration is not exposed to the model.";

// A move that copies a hard link also creates an independent, readable
// file. Apply the same per-entry checks as a folder copy.
function checkCopyEntry(isPrivate, signal) {
  return entry => {
    signal?.throwIfAborted();
    if (isPrivate(entry)) throw new Error(`${PRIVATE_SOURCE} The folder contains ${entry}.`);
    return true;
  };
}

// Only the staging root exists, never an entry passed to cp. Some Node
// releases apply errorOnExist to the top-level folder too.
async function copyEntries(source, staging, options) {
  for (const name of await readdir(source)) await cp(join(source, name), join(staging, name), options);
}

function publishedRevision(path) {
  return moveSourceRevision(path, { renamedRoot: true });
}

function stillMatches(path, expected, read) {
  try { return read(path) === expected; } catch { return false; }
}

function finishMove(source, destination, before, destinationMatches) {
  // Publication itself can race an editor save or a change at the
  // destination. Once published, never retry or clean up either name.
  if (!destinationMatches) {
    return { source, destination, error: "The destination changed or could not be checked during the move. The source was not removed. Check both locations before retrying." };
  }
  if (!stillMatches(source, before, moveSourceRevision)) {
    return { source, destination, error: `Copied to ${destination}, but the source changed or could not be checked during the copy. The source was not removed. Check both locations before retrying.` };
  }
  try { removeTreeSync(source); }
  catch (err) { return { source, destination, error: `Copied to ${destination} but could not finish removing the source: ${err.message}` }; }
  return { source, destination, action: "moved", note: "Moved across volumes by copying and then deleting the source." };
}

function copyThenRemove(source, destination, signal) {
  const before = moveSourceRevision(source);
  let staging;
  const failed = (err) => {
    const reason = signal?.aborted ? "Move cancelled." : `Cross-volume move failed while copying: ${err.message}`;
    if (staging) {
      try { removeTreeSync(staging, COPY_CLEANUP); }
      catch { return { source, destination, error: `${reason} The source was not changed. A partial copy may remain at ${staging}.` }; }
    }
    return { source, destination, error: `${reason} The source was not changed.` };
  };
  try {
    const stats = lstatSync(source);
    if (stats.isSymbolicLink()) {
      const text = readlinkSync(source);
      symlinkSync(text, destination);
      return finishMove(source, destination, before, stillMatches(destination, text, readlinkSync));
    }
    if (!stats.isDirectory()) throw new Error("Only files, folders and links can be moved across volumes.");
    staging = mkdtempSync(copyPrefix(destination));
    const options = { ...COPY_TREE_OPTIONS, preserveTimestamps: true, filter: checkCopyEntry(createPrivateFileChecker(), signal) };
    const ready = () => {
      signal?.throwIfAborted();
      if (process.platform !== "win32") chmodSync(staging, stats.mode & 0o777);
      utimesSync(staging, stats.atime, stats.mtime);
      const published = publishedRevision(staging);
      const publish = () => {
        publishFolder(staging, destination);
        return finishMove(source, destination, before, stillMatches(destination, published, publishedRevision));
      };
      return signal ? retryBusyFile(publish, signal) : retryBusyFileSync(publish);
    };
    if (signal) return copyEntries(source, staging, options).then(ready).catch(failed);
    for (const name of readdirSync(source)) cpSync(join(source, name), join(staging, name), options);
    return ready();
  } catch (err) { return failed(err); }
}

// --- Copying -------------------------------------------------------------------

const COPY_CANCELLED = "Copy cancelled. Nothing was copied.";

// copyFile cannot be interrupted. If the request can be stopped, copy to a
// separate name first. Unlinking the public path after cancellation could
// delete a replacement that another program has already put there.
async function copySingleFile(source, destination, signal, cancelled = COPY_CANCELLED) {
  if (!signal) return copyFile(source, destination, fsConstants.COPYFILE_EXCL);
  const staging = `${copyPrefix(destination)}${randomUUID()}.tmp`;
  await copyFile(source, staging, fsConstants.COPYFILE_EXCL);
  let failure;
  try {
    if (signal.aborted) throw new Error(cancelled);
    try { await link(staging, destination); }
    catch (error) {
      if (error.code === "EEXIST") throw error;
      // Some drives have no hard links. The exclusive copy still refuses
      // any intervening file. Once publishing starts, keep the result.
      if (signal.aborted) throw new Error(cancelled);
      await copyFile(staging, destination, fsConstants.COPYFILE_EXCL);
    }
  } catch (error) { failure = error; }
  try { await unlink(staging); }
  catch (error) {
    if (error.code !== "ENOENT") {
      const status = failure ? failure.message : "The file was copied.";
      throw new Error(`${status} A temporary copy may remain at ${staging}.`, { cause: failure ?? error });
    }
  }
  if (failure) throw failure;
}

// A folder is copied entry by entry without blocking other chats. Each entry
// is checked first: a private file anywhere in the tree (also one reached by a
// link) stops the copy, and so does stopping the request.
async function copyTree(source, destination, { isPrivate, signal, mode }) {
  const staging = await mkdtemp(copyPrefix(destination));
  const options = { ...COPY_TREE_OPTIONS, filter: checkCopyEntry(isPrivate, signal) };
  try {
    await copyEntries(source, staging, options);
    // The filter never runs for an empty folder or after the last entry.
    if (signal?.aborted) throw new Error("Copy cancelled.");
    if (process.platform !== "win32") chmodSync(staging, mode & 0o777 & ~process.umask());
    await retryBusyFile(() => publishFolder(staging, destination), signal);
  } catch (err) {
    const reason = signal?.aborted ? "Copy cancelled." : err.message;
    try { await removeTree(staging, COPY_CLEANUP); }
    catch { throw new Error(`${reason} A partial copy may remain at ${staging}.`); }
    throw new Error(`${reason} Nothing was copied.`);
  }
}

// Like move_path, a copy never replaces what is already there. It is also a
// second way to read a file, so it follows the read rules for its source and
// the write rules for its destination.
export async function copyPathTool(args = {}, context = {}) {
  if (!args.source || !args.destination) return { error: "copy_path needs both source and destination." };
  const source = resolveAbsPath(args.source);
  const destination = resolveAbsPath(args.destination);
  try {
    if (context.signal?.aborted) return { source, destination, error: COPY_CANCELLED };
    const isPrivate = createPrivateFileChecker();
    if (isPrivate(source)) return { source, destination, error: PRIVATE_SOURCE };
    const protection = describeProtection(destination);
    if (protection) return { source, destination, error: protection };
    if (!existsSync(source)) return { source, destination, error: `Source does not exist: ${source}`, failure: "not_found" };
    // lstat: a dangling link at the destination is still something there.
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      return { source, destination, error: `Destination already exists: ${destination}. Gizmo never overwrites on copy.` };
    }
    const stats = statSync(source);
    if (stats.isFile()) {
      await copySingleFile(source, destination, context.signal);
      return { source, destination, action: "copied", type: "file", size_bytes: stats.size };
    }
    if (!stats.isDirectory()) return { source, destination, error: "Only regular files and folders can be copied." };
    if (holdsConfigDirectory(source)) {
      return { source, destination, error: "This folder contains Gizmo's own directory, which holds private configuration. Copy a narrower folder." };
    }
    await copyTree(source, destination, { isPrivate, signal: context.signal, mode: stats.mode });
    return { source, destination, action: "copied", type: "dir" };
  } catch (err) {
    return { source, destination, error: err.message };
  }
}

export function makeDirectoryTool(args = {}, { signal, singleDirectory = false } = {}) {
  const target = resolveAbsPath(args.path || "");
  if (!args.path) return { error: "make_directory needs a path." };
  if (signal?.aborted) return { path: target, error: "Folder creation cancelled.", not_executed: true };
  const protection = describeProtection(target);
  if (protection) return { path: target, error: protection };
  try {
    const existed = existsSync(target);
    // A reviewed proposal is for one absent leaf. Even a late change of
    // state must not turn it into a recursive operation or a silent no-op.
    mkdirSync(target, { recursive: !singleDirectory });
    return { path: target, action: existed ? "directory_ready" : "directory_created" };
  } catch (err) {
    return { path: target, error: err.message };
  }
}
