// Reads and hashes the files memories came from, off the main thread. Only
// digests leave this thread, never a file's text.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { serveJobs } from "./worker-queue.js";

const BUDGET_MS = 3_000;
const MAX_CACHED = 1_000;
const hashes = new Map();
const buffer = Buffer.allocUnsafe(1 << 20);

function digest(path, maxBytes, check) {
  // Checked by name first: opening a pipe would wait for a writer.
  if (!statSync(path).isFile()) return { missing: true };
  const fd = openSync(path, "r");
  try {
    const { size, mtimeMs, ctimeMs, dev, ino } = fstatSync(fd);
    if (size > maxBytes) return {};
    const stamp = [size, mtimeMs, ctimeMs, dev, ino].join(":");
    const cached = hashes.get(path);
    if (cached?.stamp === stamp) return { hash: cached.hash };
    const hash = createHash("sha256");
    for (let read = 0, count; read <= maxBytes && (count = readSync(fd, buffer, 0, buffer.length, null)) > 0; read += count) {
      hash.update(buffer.subarray(0, count));
      check();
    }
    if (hashes.size >= MAX_CACHED) hashes.clear();
    hashes.set(path, { stamp, hash: hash.digest("hex") });
    return { hash: hashes.get(path).hash };
  } finally { closeSync(fd); }
}

serveJobs(({ paths, maxBytes }, check) => {
  const end = performance.now() + BUDGET_MS;
  return paths.map(path => {
    check();
    if (performance.now() > end) return {};
    try { return digest(path, maxBytes, check); }
    catch (error) {
      check();
      return ["ENOENT", "ENOTDIR"].includes(error.code) ? { missing: true } : {};
    }
  });
});
