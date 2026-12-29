import { parentPort } from 'node:worker_threads';
// The "document" names what the fixture does.
parentPort.once('message', ({ job, bytes }) => {
  const mode = Buffer.from(bytes).toString();
  if (mode === 'stall') while (true) {} // deterministic noncooperative decode simulation
  if (mode === 'heap') { const arrays = []; while (true) arrays.push(Array(1_000_000).fill(arrays.length)); }
  if (mode === 'oversize') parentPort.postMessage({ job, result: { items: [{ page: 1, text: 'PRIVATE'.repeat(200_000) }], warnings: [], complete: true } });
  if (mode === 'late') setTimeout(() => parentPort.postMessage({ job, result: { items: [{ page: 1, text: 'PRIVATE' }], warnings: [], complete: true } }), 60);
});
