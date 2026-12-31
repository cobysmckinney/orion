// Makes the list of Possible conflicts off the main thread, and remembers
// what each text says for as long as it runs.
import { conflictPairs, memoryFacts, pairKey } from "./memory-conflicts.js";
import { serveJobs } from "./worker-queue.js";

let read = new Map();

serveJobs(({ memories, kept }, check) => {
  const now = new Map();
  const facts = memory => {
    check();
    const key = JSON.stringify([memory.name, memory.description, memory.content]);
    if (!now.has(key)) now.set(key, read.get(key) ?? memoryFacts(memory));
    return now.get(key);
  };
  const keep = new Set(kept);
  const { pairs, more } = conflictPairs(memories, { facts, keep: (a, b) => keep.has(pairKey(a, b)) });
  read = now;
  const places = new Map(memories.map((memory, index) => [memory, index]));
  return { pairs: pairs.map(pair => pair.map(memory => places.get(memory))), more };
});
