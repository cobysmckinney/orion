// Main-thread fs spies do not see a worker's opens or metadata reads. Start
// the real worker entry after installing a counter for one fixture directory.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import threads, { isMainThread, workerData } from "node:worker_threads";

export function watchWorkerFs(t, entry, method, directory) {
  const state = new Int32Array(new SharedArrayBuffer(8));
  const Worker = threads.Worker;
  const spy = t.mock.method(threads, "Worker", function (url, options) {
    if (url.href !== entry.href) return new Worker(url, options);
    return new Worker(new URL(import.meta.url), { ...options, workerData: { entry: url.href, method, directory, state } });
  });
  syncBuiltinESMExports();
  function release() {
    Atomics.store(state, 1, 0);
    Atomics.notify(state, 1);
  }
  t.after(() => {
    release();
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    count: () => Atomics.load(state, 0),
    // Hold the next matching operation until the host timer fires or the
    // caller cancels it. No assumption about how fast this disk is.
    pauseNext() {
      Atomics.store(state, 1, 1);
      return Atomics.waitAsync(state, 0, Atomics.load(state, 0), 10_000).value;
    },
    release,
  };
}

if (!isMainThread) {
  const { entry, method, directory, state } = workerData;
  const original = fs[method];
  fs[method] = (path, ...args) => {
    if (typeof path === "string" && dirname(path) === directory) {
      Atomics.add(state, 0, 1);
      Atomics.notify(state, 0);
      Atomics.wait(state, 1, 1, 10_000);
    }
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  await import(entry);
}
