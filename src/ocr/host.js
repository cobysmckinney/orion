// Runs the OCR worker (src/ocr/worker.js) and enforces its limits from
// outside: a page that takes too long or too much memory ends its worker, is
// reported as not read, and the pages after it go to a new one. The worker
// opens the file itself, so a large scan never sits in this process's heap,
// and nothing is written to disk.
import { Worker } from "node:worker_threads";
import { statSync } from "node:fs";
import { isPrivateConfigFile, resolveAbsPath } from "../paths.js";
import { workerStop } from "../worker-stop.js";
import { MAX_OCR_PAGES, MAX_SCAN_BYTES } from "./limits.js";

const WORKER = new URL("./worker.js", import.meta.url);
export const LIMITS = Object.freeze({ startMs: 60_000, pageMs: 60_000, callMs: 180_000, memoryBytes: 900_000_000, memoryCheckMs: 100 });
// Workers one call may lose to difficult pages before it stops.
const MAX_FAILED_WORKERS = 3;
const CANCELLED = "Reading was cancelled.";
// A damaged PDF can claim any number of pages.
const MAX_PAGES_LISTED = 100_000;
const REASONS = { time: "it took too long", call: "it took too long", memory: "it needed too much memory", exit: "the text reader stopped on it" };

// "3", "2-5" or "2-5, 9" as ascending page numbers without repeats.
export function pageList(text) {
  if (text === undefined || String(text).trim() === "") return null;
  const wrong = () => new Error('pages must look like "3", "2-5" or "2-5, 9".');
  const pages = new Set();
  for (const part of String(text).split(",")) {
    const [, first, last = first] = /^\s*(\d{1,6})\s*(?:[-–]\s*(\d{1,6})\s*)?$/.exec(part) ?? [];
    if (!first || Number(first) < 1 || Number(last) < Number(first)) throw wrong();
    if (Number(last) - Number(first) >= 10_000 || pages.size > 10_000) throw new Error("pages names too many pages.");
    for (let page = Number(first); page <= Number(last); page++) pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

function checkedPath(path) {
  if (typeof path !== "string" || !path.trim()) throw new Error("A path to a PDF, PNG or JPEG file is needed.");
  const full = resolveAbsPath(path);
  if (isPrivateConfigFile(full)) throw new Error("Gizmo private configuration is not exposed to the model.");
  const stats = statSync(full);
  if (!stats.isFile()) throw new Error("Path is not a regular file.");
  if (stats.size > MAX_SCAN_BYTES) throw new Error(`The file is larger than ${MAX_SCAN_BYTES / 1_000_000} MB, so it was not opened.`);
  return full;
}

// One document at a time: each uses a processor core and hundreds of
// megabytes. A call that is cancelled while it waits leaves at once.
let last = Promise.resolve();
async function inTurn(signal, run) {
  const before = last;
  let release;
  last = new Promise((resolve) => { release = resolve; });
  // Whoever waits for this call also waits for the ones before it.
  const leave = () => before.then(release);
  try { await untilAborted(before, signal); } catch (error) { leave(); throw error; }
  try { return await run(); } finally { release(); }
}

function untilAborted(promise, signal) {
  if (signal?.aborted) return Promise.reject(new Error(CANCELLED));
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error(CANCELLED));
    signal?.addEventListener("abort", abort, { once: true });
    promise.then(resolve).finally(() => signal?.removeEventListener("abort", abort));
  });
}

// Runs one worker over job.pages and adds what it reports to found. Resolves
// { finished: true }, or { page, reason } for the page it was stopped on.
function runWorker(job, found, { signal, deadline, limits, workerUrl }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(CANCELLED));
    const worker = new Worker(workerUrl, { env: {}, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 } });
    // Discard library warnings: they can name files.
    worker.stdout.unpipe().resume();
    worker.stderr.unpipe().resume();
    const stop = workerStop(worker);
    let page = null, timer, settled = false;
    const settle = (finish, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(memory);
      signal?.removeEventListener("abort", cancel);
      stop();
      finish(value);
    };
    const cancel = () => settle(reject, new Error(CANCELLED));
    const stopped = (reason) => {
      if (page !== null) return settle(resolve, { page, reason });
      // A later worker that never reached a page keeps what others read.
      if (found.document) return settle(resolve, { page: job.pages?.[0] ?? 1, reason: "call" });
      settle(reject, new Error(`The file could not be opened: ${REASONS[reason].replace(" on it", "")}.`));
    };
    const allow = (ms) => {
      clearTimeout(timer);
      const left = deadline - Date.now();
      timer = setTimeout(() => stopped(left < ms ? "call" : "time"), Math.max(0, Math.min(ms, left)));
    };
    // Images live outside the heap limit above. This answers while the worker
    // is busy decoding, which a message to it would not.
    const memory = setInterval(() => {
      worker.getHeapStatistics().then(({ external_memory: external, used_heap_size: heap }) => {
        found.peakBytes = Math.max(found.peakBytes ?? 0, external + heap);
        if (external + heap > limits.memoryBytes) stopped("memory");
      }, () => {});
    }, limits.memoryCheckMs);
    const receive = (message) => {
      if (settled) return;
      switch (message.type) {
        case "ready": worker.postMessage(job); allow(limits.pageMs); break;
        case "document": found.document = { ...message, pageCount: Math.min(message.pageCount, MAX_PAGES_LISTED) }; break;
        case "start": page = message.page; allow(limits.pageMs); break;
        case "page": found.pages.push(message); break;
        case "more": found.leftOutFrom = message.from; break;
        case "error": settle(reject, new Error(message.message)); break;
        case "done": settle(resolve, { finished: true }); break;
        default:
      }
    };
    signal?.addEventListener("abort", cancel, { once: true });
    worker.on("message", receive);
    worker.on("error", (error) => stopped(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "memory" : "exit"));
    worker.once("exit", () => stopped("exit"));
    allow(limits.startMs);
  });
}

// Reads path. Resolves { path, document, pages, leftOutFrom } where pages are
// the worker's reports in order. Rejects when the file cannot be read at all.
// limits and workerUrl are for tests; a tool call never sets them.
export async function readScan({ path, pages }, { signal, limits = LIMITS, workerUrl = WORKER } = {}) {
  const asked = pageList(pages), full = checkedPath(path);
  return inTurn(signal, async () => {
    const found = { path: full, asked, document: null, pages: [], leftOutFrom: null };
    const options = { signal, deadline: Date.now() + limits.callMs, limits, workerUrl };
    let remaining = asked;
    for (let failures = 0; ;) {
      const limit = MAX_OCR_PAGES - found.pages.filter(({ hasText, text, unread }) => !hasText || text || unread).length;
      const result = await runWorker({ path: full, expected: found.document?.sha ?? null, pages: remaining, named: asked !== null, limit }, found, options);
      if (result.finished) return found;
      if (result.reason === "call") { found.leftOutFrom = result.page; found.outOfTime = true; return found; }
      found.pages.push({ page: result.page, unread: REASONS[result.reason] });
      const all = remaining ?? Array.from({ length: found.document.pageCount }, (_, index) => index + 1);
      remaining = all.filter((page) => page > result.page && page <= found.document.pageCount);
      if (!remaining.length) return found;
      if (++failures >= MAX_FAILED_WORKERS) { found.leftOutFrom = remaining[0]; return found; }
    }
  });
}
