import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { MAX_VIEW_BYTES } from "./kinds.js";

// A replacement or an edit in another app need not change the artifact's
// version, size or modification time. Use bigint stats for the full file ID.
export function artifactIdentity(info) {
  return info?.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/") : null;
}

// The SHA-256 of a file's bytes, the revision its preview and its review
// notes carry, or null when it cannot be read whole. Read in chunks, so a
// large file never holds up the window.
export async function contentRevision(path, signal) {
  let file;
  try {
    // A path that is now a pipe must not wait inside open for a writer.
    file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > MAX_VIEW_BYTES) return null;
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      if (signal?.aborted) return null;
      hash.update(chunk);
    }
    return artifactIdentity(await file.stat({ bigint: true })) === artifactIdentity(before) ? hash.digest("hex") : null;
  } catch { return null; }
  finally { await file?.close().catch(() => {}); }
}
