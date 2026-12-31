// Stands in for the OCR worker. Page 2 never ends, page 3 takes memory without
// end and page 4 stops the worker; the others are read. A worker started again
// for page 6 alone, or for the file named "never opens", gets no further.
import { parentPort } from "node:worker_threads";
parentPort.once("message", ({ path, pages }) => {
  if (/never opens/.test(path) || (pages?.length === 1 && pages[0] === 6)) for (;;) { /* never answers */ }
  parentPort.postMessage({ type: "document", sha: "0".repeat(64), format: "pdf", pageCount: 6 });
  for (const page of pages ?? [1, 2, 3, 4, 5, 6]) {
    parentPort.postMessage({ type: "start", page });
    if (page === 2) for (;;) { /* never answers */ }
    if (page === 3) for (const held = [];;) held.push(new Uint8Array(20_000_000).fill(1));
    if (page === 4) process.exit(1);
    parentPort.postMessage({ type: "page", page, text: `Page ${page}`, confidence: 90, unsure: [], cut: false, turned: 0, damaged: false, shapesLeftOut: false });
  }
  parentPort.postMessage({ type: "done" });
});
parentPort.postMessage({ type: "ready" });
