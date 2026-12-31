// Looks at the files memories came from, off the main thread. Only digests
// leave this thread, never a file's text. Nothing here follows a path to
// another computer (src/local-file.js).
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { findLocalFile, isOnlineOnly, isSameEntry, localPlaces } from "./local-file.js";
import { canonicalPath, createPrivateFileChecker } from "./paths.js";
import { serveJobs } from "./worker-queue.js";

const BUDGET_MS = 3_000;
const MAX_CACHED = 1_000;
// A link or a pipe put there since the check must not be followed or waited on.
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const hashes = new Map();
const buffer = Buffer.allocUnsafe(1 << 20);

// The digest of the file that was found, or undefined when it is over
// maxBytes or online only.
function digest(path, found, { maxBytes, cloud }, check) {
  if (found.size > maxBytes || isOnlineOnly(path, found, { cloud })) return undefined;
  const fd = openSync(path, READ);
  try {
    const stats = fstatSync(fd, { bigint: true });
    // A link swapped in since the check leads to another file.
    if (!stats.isFile() || !isSameEntry(stats, found)) throw new Error("The file was replaced.");
    const { size, mtimeNs, ctimeNs, dev, ino } = stats;
    const stamp = [size, mtimeNs, ctimeNs, dev, ino].join(":");
    const cached = hashes.get(path);
    if (cached?.stamp === stamp) return cached.hash;
    const sum = createHash("sha256");
    for (let read = 0, count; read <= maxBytes && (count = readSync(fd, buffer, 0, buffer.length, null)) > 0; read += count) {
      sum.update(buffer.subarray(0, count));
      check();
    }
    if (hashes.size >= MAX_CACHED) hashes.clear();
    const hash = sum.digest("hex");
    hashes.set(path, { stamp, hash });
    return hash;
  } finally { closeSync(fd); }
}

// For each path: { file, hash } for a regular file on this computer (no hash
// when it is too large or online only), { missing: true }, or {} when it was
// not checked. guards: the user's Block and Ask rules on folders. They hold
// for the path as it is named and for the file it leads to.
serveJobs(({ paths, maxBytes, cloud, guards }, check) => {
  const end = performance.now() + BUDGET_MS;
  const place = localPlaces();
  const isGuarded = path => guards.some(guard => guard.test(path.replaceAll("\\", "/")));
  let isPrivate;
  return paths.map(path => {
    check();
    if (performance.now() > end) return {};
    try {
      if (isGuarded(path)) return {};
      const { path: file, stats, missing } = findLocalFile(path, { place });
      if (!file) return missing ? { missing } : {};
      if (!stats.isFile()) return { missing: true };
      // The canonical path has long names and one case, like the rules.
      if (isGuarded(file) || isGuarded(canonicalPath(file))) return {};
      isPrivate ??= createPrivateFileChecker();
      if (isPrivate(file)) return {};
      const hash = digest(file, stats, { maxBytes, cloud }, check);
      return { file, ...(hash && { hash }) };
    } catch { check(); return {}; }
  });
});
