// Reading, comparing and preparing files happens in a worker, so a large
// checklist never holds up the window. The host keeps the approval, the
// destination and the save.
import { createWorkerQueue } from "../worker-queue.js";

export const stigJob = createWorkerQueue(new URL("./worker.js", import.meta.url),
  { label: "Reading the checklist", timeoutMs: 30_000, timeoutIncludesWait: false, scoped: false });
