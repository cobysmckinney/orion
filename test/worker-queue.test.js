import test from "node:test";
import assert from "node:assert/strict";
import { fileWriter, temporaryFolder } from "./helpers/fixture-home.js";
import { createWorkerQueue } from "../src/worker-queue.js";

// Real worker, deterministic time. A shared gate lets the test advance the
// host clock without making success depend on how fast a worker starts.
const worker = new URL("data:text/javascript," + encodeURIComponent(`
  import { parentPort } from "node:worker_threads";
  parentPort.on("message", ({ input: { gate, value } }) => {
    if (gate) Atomics.wait(gate, 0, 0, 5000);
    parentPort.postMessage({ result: value });
  });
`));
const gate = () => new Int32Array(new SharedArrayBuffer(4));
function release(lock) {
  Atomics.store(lock, 0, 1);
  Atomics.notify(lock, 0);
}

test("eight document tools can each use four seconds of their own five-second allowance", async t => {
  const write = fileWriter(temporaryFolder("document-queue-"));
  // Install the clock before the module creates its shared extraction queue.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { extractDocument } = await import("../src/document-extraction.js");
  const signal = new AbortController().signal;
  const reads = Array.from({ length: 8 }, (_, index) =>
    extractDocument({ path: write(index + ".txt", "Document " + index) }, { signal }));
  for (const [index, pending] of reads.entries()) {
    t.mock.timers.tick(4000);
    const result = await pending;
    assert.equal(result.error, undefined);
    assert.equal(result.items[0].text, "Document " + index);
  }
  t.mock.timers.tick(60_000);
});

test("each queued extraction has its own execution time and queued work still cancels", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const read = createWorkerQueue(worker, { label: "Extraction", timeoutMs: 5000, timeoutIncludesWait: false, scoped: false });
  const a = gate(), b = gate();
  const first = read({ gate: a, value: 1 });
  const stop = new AbortController();
  const cancelled = read({ value: 2 }, stop.signal);
  const last = read({ gate: b, value: 3 });
  stop.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  t.mock.timers.tick(4000);
  release(a);
  assert.equal(await first, 1);
  t.mock.timers.tick(4000);
  release(b);
  assert.equal(await last, 3);
  const timedOut = read({ gate: gate(), value: 4 });
  t.mock.timers.tick(5000);
  await assert.rejects(timedOut, /Extraction time limit exceeded/);
  assert.equal(await read({ value: 5 }), 5);
  t.mock.timers.tick(60_000);
});

test("a cooperative writer releases a result that raced cancellation exactly once (#1155)", async () => {
  const discarded = [];
  const submit = createWorkerQueue(worker, {
    label: "Writer", timeoutMs: 5000, scoped: false, cooperative: true,
    discardResult: result => discarded.push(result),
  });
  const lock = gate(), stop = new AbortController();
  const late = submit({ gate: lock, value: "late" }, stop.signal);
  const queued = submit({ value: "never started" }, stop.signal);
  const next = submit({ value: "keep" });
  stop.abort();
  await Promise.all([late, queued].map(result => assert.rejects(result, { name: "AbortError" })));
  assert.deepEqual(discarded, [], "the caller does not wait for a blocked writer");
  release(lock);
  assert.equal(await next, "keep");
  assert.deepEqual(discarded, ["late"]);
});

test("a background worker outliving a timer scope cannot clear the next request's deadline", async t => {
  const submit = createWorkerQueue(worker, { label: "Recovery", timeoutMs: 120_000, scoped: false, cooperative: true });
  const lock = gate();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = submit({ gate: lock, value: 1 });
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let expired = false;
  setTimeout(() => { expired = true; }, 60_000);
  release(lock);
  assert.equal(await pending, 1);
  t.mock.timers.tick(61_000);
  assert.equal(expired, true);
});

test("a stopped job that has started gets a short grace, and a queued one does not (#1554)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const submit = createWorkerQueue(worker, { label: "Save", timeoutMs: 60_000, scoped: false, cooperative: true, stopGraceMs: 2_000 });
  const a = gate(), b = gate(), stop = new AbortController(), late = new AbortController();
  const started = submit({ gate: a, value: "kept" }, stop.signal);
  const queued = submit({ value: "never started" }, stop.signal);
  const slow = submit({ gate: b, value: "too late" }, late.signal);
  stop.abort();
  await assert.rejects(queued, { name: "AbortError" });
  t.mock.timers.tick(1_900);
  release(a);
  assert.equal(await started, "kept");
  late.abort();
  t.mock.timers.tick(1_999);
  assert.equal(await Promise.race([slow, new Promise(resolve => setImmediate(resolve, "waiting"))]), "waiting");
  t.mock.timers.tick(1);
  await assert.rejects(slow, { name: "AbortError" });
  release(b);
  assert.equal(await submit({ value: "next" }), "next");
  t.mock.timers.tick(60_000);
});

test("a queue bounded by size holds many small jobs and refuses only what would pass its limit (#1554)", async () => {
  const submit = createWorkerQueue(worker, { label: "Save", timeoutMs: 60_000, scoped: false, cooperative: true,
    sizeOf: input => input.size, maxPendingSize: 100 });
  const lock = gate();
  const running = submit({ gate: lock, value: "running", size: 1_000 });
  const small = Array.from({ length: 50 }, (_, value) => submit({ value, size: 2 }));
  await assert.rejects(submit({ value: "over", size: 1 }), /busy/);
  release(lock);
  assert.equal(await running, "running");
  assert.deepEqual(await Promise.all(small), Array.from({ length: 50 }, (_, value) => value));
  // The room comes back, and one job larger than the limit still gets a turn.
  const next = gate();
  const first = submit({ gate: next, value: 1, size: 1 });
  const large = submit({ value: 2, size: 500 });
  await assert.rejects(submit({ value: 3, size: 1 }), /busy/);
  release(next);
  assert.deepEqual(await Promise.all([first, large]), [1, 2]);
});
