// Looks at the files memories came from, off the main thread. Only digests
// leave this thread, never a file's text. Nothing here follows a path to
// another computer (src/local-file.js).
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { findLocalFile, isOnlineOnly, localPlaces } from "./local-file.js";
import { createPrivateFileChecker } from "./paths.js";
import { serveJobs } from "./worker-queue.js";

const BUDGET_MS = 3_000;
const MAX_CACHED = 1_000;
// A link or a pipe put there since the check must not be followed or waited on.
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const hashes = new Map();
const buffer = Buffer.allocUnsafe(1 << 20);

// The digest of a file, or undefined when it is over maxBytes or online only.
function digest(path, maxBytes, check) {
  const fd = openSync(path, READ);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error("Not a file.");
    const { size, mtimeMs, ctimeMs, dev, ino } = stats;
    if (size > maxBytes || isOnlineOnly(stats)) return undefined;
    const stamp = [size, mtimeMs, ctimeMs, dev, ino].join(":");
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
// when it is too large or online only), { missing: true }, or {} when it was not checked.
serveJobs(({ paths, maxBytes }, check) => {
  const end = performance.now() + BUDGET_MS;
  const place = localPlaces();
  let isPrivate;
  return paths.map(path => {
    check();
    if (performance.now() > end) return {};
    try {
      const { path: file, stats, missing } = findLocalFile(path, { place });
      if (!file) return missing ? { missing } : {};
      if (!stats.isFile()) return { missing: true };
      isPrivate ??= createPrivateFileChecker();
      if (isPrivate(file)) return {};
      const hash = digest(file, maxBytes, check);
      return { file, ...(hash && { hash }) };
    } catch { check(); return {}; }
  });
});
