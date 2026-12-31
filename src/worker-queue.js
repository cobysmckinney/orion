// A small, serial queue for CPU-heavy tools. Keep one worker per workload
// warm for paging and incremental searches. Never send the tool context
// (which includes functions and host state) to a worker.
import { Worker, parentPort } from "node:worker_threads";
import { workerStop } from "./worker-stop.js";
import { botKnowledge, withBotKnowledge } from "./bot-knowledge.js";
import { DATA_DIR_VARIABLES } from "./data-dir.js";
import { runInWorkspace, workspaceConversation, workspaceDirectory } from "./workspace.js";

export function serveJobs(run) {
  parentPort.on("message", async ({ input, scope, stopped }) => {
    const check = () => {
      if (Atomics.load(stopped, 0)) throw new DOMException("Cancelled.", "AbortError");
    };
    try {
      check();
      const result = await runInWorkspace(scope, () => withBotKnowledge(scope.botId, () => run(input, check)));
      parentPort.postMessage({ result });
    } catch (error) {
      parentPort.postMessage({ error: error.message, code: typeof error.code === "string" ? error.code : undefined });
    }
  });
}

// For a writer use cooperative cancellation so an interrupt cannot strand
// its file lock. Read-only work may be interrupted even inside a sync parser.
// Both settle the caller immediately. A caller with a per-document parsing
// budget can exclude the queue wait, just as the PDF reader does. A writer
// can finish just before it sees the stop flag. Let it release a result
// whose caller already left (e.g. copies made for a closed chat).
//
// stopGraceMs lets a job that has started finish for that long after its
// caller's signal aborts; a queued one still ends at once. capacity counts
// the jobs a queue takes. One whose inputs are large is bounded instead by
// sizeOf(input) and maxPendingSize, the total its waiting jobs may hold. A
// job past that limit is only taken while no other waits.
export function createWorkerQueue(url, {
  label, timeoutMs, timeoutIncludesWait = true, cooperative = false, idleMs = 60_000, scoped = true, discardResult,
  stopGraceMs = 0, sizeOf = null, maxPendingSize = Infinity, capacity = sizeOf ? Infinity : 32,
}) {
  // A process-wide worker can outlive a request's clock (including a test
  // clock). Always create and clear its timers on the same clock.
  const { setTimeout: schedule, clearTimeout: unschedule } = globalThis;
  let worker, stop, current, idle;
  const pending = [];

  function retire() {
    unschedule(idle);
    worker = null;
    stop?.();
    stop = null;
  }

  function start() {
    // File tools need the same home and platform folders, never API keys.
    const names = [...DATA_DIR_VARIABLES, "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATH", "SystemRoot",
      "ProgramFiles", "ProgramW6432", "TEMP", "TMP", "TMPDIR", "LANG", "TZ", "NODE_TEST_CONTEXT"];
    const env = Object.fromEntries(names.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    const thread = worker = new Worker(url, { env });
    stop = workerStop(thread);
    const fail = error => {
      if (thread !== worker) return;
      retire();
      finish(error);
    };
    thread.on("error", fail);
    thread.once("exit", code => fail(new Error(label + " worker exited (" + code + ").")));
    thread.on("message", ({ result, error, code }) => {
      if (thread === worker) finish(error ? Object.assign(new Error(error), code && { code }) : null, result);
    });
  }

  function finish(error, result) {
    const job = current;
    current = null;
    if (job?.cancelled && !error && discardResult) {
      // Cleanup failure must not stop the queue or reject a second time.
      Promise.resolve().then(() => discardResult(result)).catch(() => {});
    } else job?.settle(error, result);
    pump();
  }

  function pump() {
    if (current) return;
    unschedule(idle);
    current = pending.shift();
    if (!current) {
      if (worker) {
        worker.unref();
        idle = schedule(retire, idleMs);
        idle.unref();
      }
      return;
    }
    try {
      if (!timeoutIncludesWait) current.startTimer();
      if (!worker) start();
      worker.ref();
      worker.postMessage(current.message);
    } catch (error) { finish(error); }
  }

  function full(size) {
    if (pending.length + Number(Boolean(current)) >= capacity) return true;
    return pending.length > 0 && pending.reduce((total, job) => total + job.size, size) > maxPendingSize;
  }

  function submit(input, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const size = sizeOf?.(input) ?? 0;
    if (full(size)) return Promise.reject(new Error(label + " is busy. Try again shortly."));
    const scope = scoped ? { directory: workspaceDirectory(), conversationId: workspaceConversation(), botId: botKnowledge().id }
      : { directory: null, conversationId: null, botId: null };
    const stopped = new Int32Array(new SharedArrayBuffer(4));
    return new Promise((resolve, reject) => {
      let timer, grace;
      const job = {
        size,
        message: { input, scope, stopped },
        startTimer() {
          timer = schedule(() => cancel(new Error(label + " time limit exceeded.")), timeoutMs);
        },
        settle(error, result) {
          unschedule(timer);
          unschedule(grace);
          signal?.removeEventListener("abort", abort);
          if (error) reject(error);
          else resolve(result);
        },
      };
      const cancel = error => {
        Atomics.store(stopped, 0, 1);
        job.cancelled = true;
        job.settle(error);
        if (job !== current) {
          const index = pending.indexOf(job);
          if (index >= 0) pending.splice(index, 1);
        } else if (!cooperative) {
          retire();
          current = null;
          pump();
        }
      };
      const abort = () => {
        const stop = () => cancel(new DOMException(label + " cancelled.", "AbortError"));
        if (job === current && stopGraceMs) grace = schedule(stop, stopGraceMs);
        else stop();
      };
      if (timeoutIncludesWait) job.startTimer();
      signal?.addEventListener("abort", abort, { once: true });
      pending.push(job);
      pump();
    });
  }

  return submit;
}
