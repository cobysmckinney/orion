import { parentPort } from 'node:worker_threads';
// The "document" names what the fixture does. One never finishes starting.
parentPort.once('message', ({ job, bytes }) => {
  const mode = Buffer.from(bytes).toString();
  if (mode === 'never starts') { setInterval(() => {}, 1000); return; }
  if (mode !== 'slow start') parentPort.postMessage({ ready: true });
  if (mode === 'stall') while (true) {} // deterministic noncooperative decode simulation
  if (mode === 'heap') { const arrays = []; while (true) arrays.push(Array(1_000_000).fill(arrays.length)); }
  if (mode === 'oversize') parentPort.postMessage({ job, result: { items: [{ page: 1, text: 'PRIVATE'.repeat(200_000) }], warnings: [], complete: true } });
  if (mode === 'slow start') setTimeout(() => {
    parentPort.postMessage({ ready: true });
    parentPort.postMessage({ job, result: { items: [{ page: 1, text: 'Read' }], warnings: [], complete: true } });
  }, 400);
  if (mode === 'late') setTimeout(() => parentPort.postMessage({ job, result: { items: [{ page: 1, text: 'PRIVATE' }], warnings: [], complete: true } }), 60);
});
