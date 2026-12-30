import { unlink } from "node:fs/promises";
import { assertAttachmentRoom, assertPastedSize } from "../attachment-limits.js";
import { createWorkerQueue } from "../worker-queue.js";

// A cancelled or superseded request owns only its new, exclusive copies.
// A file still in use will be retried by normal retention cleanup.
async function discardCopies(files) {
  await Promise.allSettled(files.map(file => unlink(file.path)));
}

// One bounded queue across chats. A slow drive can keep the worker in a
// copy after cancellation. Let it unwind and clean up between files.
const copyBatch = createWorkerQueue(new URL("./attachment-worker.js", import.meta.url), {
  label: "Attaching files", timeoutMs: 120_000, cooperative: true, discardResult: discardCopies,
});

export async function stageDesktopAttachments(staged, input, { signal, copy = copyBatch } = {}) {
  signal?.throwIfAborted();
  const count = input.paths?.length ?? 1;
  assertAttachmentRoom(staged.size, count);
  if (!count) return [];
  if (!input.paths) assertPastedSize(input.bytes.byteLength);
  const files = await copy(input, signal);
  try {
    // A paste can take the last slot while a selection is being copied.
    // Recheck and publish in the same turn, without yielding in between.
    signal?.throwIfAborted();
    assertAttachmentRoom(staged.size, files.length);
    for (const file of files) staged.set(file.id, file);
    return files;
  } catch (error) {
    await discardCopies(files);
    throw error;
  }
}
