import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { workerStop } from "../worker-stop.js";
import { artifactIdentity } from "./file-identity.js";

const PREVIEW_TIME_MS = 20_000;
const OUTLINE_TIME_MS = 10_000;
const failed = Object.freeze({ problem: "The file preview could not start or stopped unexpectedly. Reload it to try again." });
const startPreview = workerData => new Worker(new URL("./preview-worker.js", import.meta.url), { workerData });
const fileRevision = path => stat(path, { bigint: true }).then(artifactIdentity, () => null);

// The panel can open just after show_artifact received its outline. Keep at
// most one small, successful presentation briefly for that second reader.
const KEEP_MS = 5_000;
const KEEP_BYTES = 8 * 1024 * 1024;

export function createPreviewReader(startWorker = startPreview) {
  const pending = new Map();
  let recent;

  function start(data, key) {
    const worker = startWorker(data);
    const stop = workerStop(worker);
    const readers = new Set();
    function finish(result) {
      // Ignore an exit after the reply, or a late reply after cancellation.
      if (!readers.size) return;
      if (key) pending.delete(key);
      if (key && result.body?.byteLength <= KEEP_BYTES && result.outline) {
        clearTimeout(recent?.timer);
        const timer = setTimeout(() => { recent = null; }, KEEP_MS);
        timer.unref?.();
        recent = { key, result, timer };
      }
      for (const receive of readers) receive(result);
      readers.clear();
    }
    worker.once("message", finish);
    worker.once("error", () => finish(failed));
    worker.once("exit", () => finish(failed));
    function subscribe(receive) {
      readers.add(receive);
      return () => {
        if (!readers.delete(receive) || readers.size) return;
        if (key) pending.delete(key);
        stop();
      };
    }
    if (key) pending.set(key, subscribe);
    return subscribe;
  }

  // The deadline includes looking up the revision. Each caller owns its
  // own clock and cancellation, even when both are waiting on one parse.
  return function readPreview({ path, kind, title }, {
    signal, stamp, outline = false, timeoutMs = outline ? OUTLINE_TIME_MS : PREVIEW_TIME_MS,
  } = {}) {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      let settled = false, leave;
      function finish(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolve(value);
      }
      function receive(result) {
        if (kind !== "pptx") return finish(result);
        if (outline && result.outline) return finish({ ...result.outline });
        if (result.problem) return finish({ problem: result.problem });
        // A caller can mutate or transfer its bytes. Keep the cached copy private.
        finish({ body: recent?.result === result ? result.body.slice() : result.body, note: result.note, revision: result.revision });
      }
      function cancel() { leave?.(); finish(null); }
      const timer = setTimeout(() => {
        leave?.();
        finish({ problem: "The file takes too long to read for a preview." });
      }, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      async function join() {
        // Reuse the panel's attachment stamp for a regular file. A link has
        // no attachment stamp, so identify the file the reader will open.
        let revision = null;
        if (kind === "pptx") {
          if (stamp) revision = await stamp;
          if (!revision && !settled) revision = await fileRevision(path);
        }
        if (settled) return;
        // The title is embedded in the page. Without a revision, start a
        // fresh worker so it can report the file problem.
        const key = revision && JSON.stringify({ path, revision, title });
        if (key && recent?.key === key) return receive(recent.result);
        const subscribe = pending.get(key) ?? start({ path, kind, title, revision }, key);
        leave = subscribe(receive);
        if (settled) leave();
      }
      join().catch(() => finish(failed));
    });
  };
}

export const readPreview = createPreviewReader();
