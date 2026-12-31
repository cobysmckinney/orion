// An existing file a tool is about to replace with a file it built
// (write_document, create_artifact), checked as edit_file checks its target:
// the file a link leads to is the one replaced, never the link; a protected
// file, one of another kind, something that is not a regular file and a
// file with several hard links are never replaced. The write itself is
// atomicWriteFile's (src/file-writes.js), given `previous` from here.
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteFile, fileRevisionOnDisk } from "./file-writes.js";
import { retryWhileBusy } from "./store-file.js";
import { canonicalPath } from "./paths.js";

// ownToolArgs gives an approval and its handler the same object. Remember
// the resolved destination and the revision shown at review time, including
// the absence of a file. An automatic name may still take a free suffix in
// the same folder. An unavailable review (null) cannot authorize a write.
const reviewed = new WeakMap();
function snapshot(target) {
  if (target.named) return { folder: canonicalPath(target.named.folder), name: target.named.name };
  return { path: canonicalPath(target.writePath), previous: target.previous };
}

export function rememberDestination(args, target) {
  reviewed.set(args, target && snapshot(target));
}

export function destinationRefusal(args, target) {
  if (!reviewed.has(args)) return "";
  if (isDeepStrictEqual(reviewed.get(args), snapshot(target))) return "";
  return "The destination changed or could not be checked during approval. Review the file again. Nothing was saved.";
}

// The destination of a file that takes a while to build, held from the start
// of the work. find() resolves it as it is now, or throws. Call recheck()
// just before saving: what is there must still be what was there at the
// start, and what was reviewed, even when it may be replaced.
export function holdDestination(args, find) {
  const reviewedTarget = () => {
    const target = find(), refusal = destinationRefusal(args, target);
    if (refusal) throw new Error(refusal);
    return target;
  };
  const target = reviewedTarget(), held = snapshot(target);
  return { target, recheck() {
    if (!isDeepStrictEqual(snapshot(reviewedTarget()), held)) throw new Error("The destination changed while the file was being prepared. Nothing was saved.");
  } };
}

// { writePath, previous } for an existing `path`, or throws through `refuse`.
// protectionOf(writePath): why it is protected, or "". isKind(writePath):
// whether the file is of the kind being written, named by `extension`.
export function replaceableFile(path, { protectionOf, isKind, extension, refuse }) {
  const writePath = realpathSync(path);
  const protection = protectionOf(writePath);
  if (protection) refuse(protection);
  if (!isKind(writePath)) refuse(`${path} leads to ${writePath}, which is not a ${extension} file; nothing was replaced.`);
  const stats = statSync(writePath);
  if (!stats.isFile()) refuse("The destination is not a regular file.");
  if (stats.nlink > 1) refuse("Refusing to replace a file with several hard links. Manage its links outside Gizmo first.");
  return { writePath, previous: { mode: stats.mode, uid: stats.uid, gid: stats.gid, ino: stats.ino, dev: stats.dev,
    size: stats.size, revision: fileRevisionOnDisk(writePath, stats) } };
}

// What is at the destination of a file about to be saved: null, or where and
// how to replace it (replaceableFile), which needs overwrite.
export function existingFile(path, { overwrite, protectionOf, isKind, extension }) {
  let entry;
  try { entry = lstatSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!entry) {
    if (!existsSync(dirname(path))) throw new Error(`The folder ${dirname(path)} does not exist. Create it with make_directory first.`);
    return null;
  }
  if (!overwrite) throw new Error(`${path} already exists. Pass overwrite: true only if the user asked to replace it; otherwise choose another name.`);
  return replaceableFile(path, { protectionOf, isKind, extension, refuse: (message) => { throw new Error(message); } });
}

const BUSY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const RETRY_MS = [50, 100, 200, 400, 800, 1000];

// File and folder publication can briefly encounter a Windows indexer.
// Retry the entire check and rename, so the next attempt still refuses a
// conflicting destination. The action itself is synchronous. Agent
// requests can stop during the wait.
export function retryBusyFileSync(action) {
  return retryWhileBusy(action, RETRY_MS);
}

export async function retryBusyFile(action, signal, delays = RETRY_MS) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return action(); }
    catch (error) {
      if (!BUSY_CODES.has(error.code) || attempt >= delays.length) throw error;
      await delay(delays[attempt], undefined, { signal });
    }
  }
}

export function writeFileBytesSync(target, bytes, previous) {
  const write = () => atomicWriteFile(target, bytes, previous);
  return previous ? retryBusyFileSync(write) : write();
}

// sharedAs: see atomicWriteFile.
export function writeDocumentBytes(target, bytes, previous, signal, sharedAs) {
  return retryBusyFile(() => atomicWriteFile(target, bytes, previous, sharedAs), signal, previous ? RETRY_MS : []);
}

// What to tell the model when writing a built file failed. `busy` is the
// message for a file that could not be replaced, perhaps because a program
// holds it open.
export function writeFailureMessage(error, { path, replacing, busy }) {
  if (error.code === "EEXIST") return `${path} appeared while the document was being saved; nothing was written.`;
  if (replacing && BUSY_CODES.has(error.code)) return busy;
  return error.message;
}
