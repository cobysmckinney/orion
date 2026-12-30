// PDF.js runs in a bounded worker; the host retains source hashes and handles.
import { Worker } from 'node:worker_threads';
import { workerStop } from './worker-stop.js';

const MAX_WORKER_RESULT = 1_000_000;
const PDF_WORKER = new URL('./pdf-worker.js', import.meta.url);
const SAFE_ERRORS = new Set([
  'Encrypted PDF; password-protected extraction unavailable.',
  'Malformed or unsupported PDF; extraction unavailable.',
]);

// A tool batch can otherwise start eight copies of PDF.js at once, each
// competing for the same CPU and memory until all their timers expire.
// Queue before loading bytes or starting the document's deadline.
const MAX_ACTIVE_PDFS = 2;
// Keep PDF.js loaded for a batch, never the document. Retire even a busy
// reader periodically to bound the lifetime of library caches.
const IDLE_MS = 30_000;
// Loading PDF.js can take many seconds on a busy Windows PC, longer than
// reading the document. It has its own limit, so a slow start never uses up
// the document's.
const START_MS = 60_000;
const MAX_DOCUMENTS = 32;
const idle = new Set();
let activePdfs = 0;
const waiting = new Set();

function waitForSlot(signal) {
  return new Promise((resolve, reject) => {
    const resume = () => {
      waiting.delete(resume);
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    const cancel = () => {
      waiting.delete(resume);
      reject(new Error('Extraction cancelled.'));
    };
    waiting.add(resume);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

export async function withPdfSlot(signal, read) {
  if (signal?.aborted) throw new Error('Extraction cancelled.');
  if (activePdfs < MAX_ACTIVE_PDFS) activePdfs++;
  else await waitForSlot(signal);
  try {
    if (signal?.aborted) throw new Error('Extraction cancelled.');
    return await read();
  } finally {
    // Hand the slot directly to the oldest waiter, even on failure.
    const next = waiting.values().next().value;
    if (next) next();
    else activePdfs--;
  }
}

function retire(reader) {
  idle.delete(reader);
  clearTimeout(reader.timer);
  reader.stop();
}

function acquire(workerUrl) {
  const available = workerUrl === PDF_WORKER && idle.values().next().value;
  if (available) {
    idle.delete(available);
    clearTimeout(available.timer);
    available.worker.ref();
    return available;
  }
  const worker = new Worker(workerUrl, {
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    execArgv: [],
  });
  // Discard PDF.js startup warnings (including absolute paths). Capturing
  // stdio in the Worker options keeps Node alive even after worker.unref().
  worker.stdout.unpipe().resume();
  worker.stderr.unpipe().resume();
  const reader = { worker, stop: workerStop(worker), job: 0, ready: false };
  const failed = message => {
    if (reader.fail) reader.fail(new Error(message));
    else retire(reader);
  };
  worker.on('error', error => failed(error.code === 'ERR_WORKER_OUT_OF_MEMORY'
    ? 'PDF worker resource limit exceeded.' : 'PDF worker unavailable.'));
  worker.once('exit', () => failed('PDF worker exited before extraction completed.'));
  return reader;
}

function release(reader) {
  if (reader.job >= MAX_DOCUMENTS || idle.size >= MAX_ACTIVE_PDFS) return retire(reader);
  idle.add(reader);
  reader.worker.unref();
  reader.timer = setTimeout(() => retire(reader), IDLE_MS);
  reader.timer.unref?.();
}

// workerUrl: tests run noncooperative fixture workers through the same
// limits; tool callers never control it. Only the file reader hands over
// ownership of a dedicated buffer. Never transfer a caller's Buffer pool.
// timeoutMs runs from when the worker is ready; onStart gets the time that took.
export function runPdfWorker(bytes, signal, timeoutMs,
  { workerUrl = PDF_WORKER, transfer = false, checkPages = false, startMs = START_MS, onStart } = {}) {
  if (signal?.aborted) return Promise.reject(new Error('Extraction cancelled.'));
  if (timeoutMs <= 0) return Promise.reject(new Error('Extraction time limit exceeded.'));
  return new Promise((resolve, reject) => {
    let reader;
    try { reader = acquire(workerUrl); }
    catch { return reject(new Error('PDF worker unavailable.')); }
    const job = ++reader.job;
    const finish = (error, result) => {
      if (reader.fail !== finish) return;
      reader.fail = null;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      reader.worker.off('message', receive);
      if (error || workerUrl !== PDF_WORKER) retire(reader);
      else release(reader);
      if (error) reject(error);
      else resolve(result);
    };
    const cancel = () => finish(new Error('Extraction cancelled.'));
    const receive = message => {
      if (signal?.aborted) return cancel();
      if (message?.ready && !reader.ready) return started();
      if (message?.job !== job) return finish(new Error('PDF worker unavailable.'));
      if (message.error) return finish(new Error(SAFE_ERRORS.has(message.error) ? message.error : 'PDF worker unavailable.'));
      const result = message?.result;
      if (checkPages) {
        if (!Number.isSafeInteger(result) || result < 1) return finish(new Error('PDF has no readable pages.'));
        return finish(null, result);
      }
      if (!result || !Array.isArray(result.items) || JSON.stringify(result).length > MAX_WORKER_RESULT)
        return finish(new Error('PDF worker output limit exceeded.'));
      finish(null, result);
    };
    const limit = (ms, message) => setTimeout(() => finish(new Error(message)), ms);
    const began = Date.now();
    const started = () => {
      reader.ready = true;
      clearTimeout(timer);
      timer = limit(timeoutMs, 'Extraction time limit exceeded.');
      onStart?.(Date.now() - began);
    };
    let timer = reader.ready ? limit(timeoutMs, 'Extraction time limit exceeded.')
      : limit(startMs, 'The PDF reader took too long to start. Try again.');
    reader.fail = finish;
    signal?.addEventListener('abort', cancel, { once: true });
    reader.worker.on('message', receive);
    if (signal?.aborted) return cancel();
    try {
      const owned = transfer && bytes.constructor === Uint8Array && bytes.byteLength === bytes.buffer.byteLength;
      const data = owned ? bytes : new Uint8Array(bytes);
      reader.worker.postMessage({ job, bytes: data, checkPages }, [data.buffer]);
    } catch { finish(new Error('PDF worker unavailable.')); }
  });
}

// The caller moves its deadline by the time onStart reports, and checks it.
export async function parsePdf(bytes, check, signal, deadline, onStart) {
  check();
  if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new Error('Malformed PDF.');
  return runPdfWorker(bytes, signal, deadline - Date.now(), { transfer: true, onStart });
}
