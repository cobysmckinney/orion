// Use the same readers as the library pages, including replacements,
// built-in name conflicts and malformed files. Only counts leave this thread.
import { readUserSkills } from '../extensions.js';
import { listMemories } from '../memory.js';
import { memoryExpired } from '../memory-validity.js';
import { serveJobs } from '../worker-queue.js';

serveJobs(() => ({
  memories: listMemories().filter(memory => memory.status !== 'replaced' && !memoryExpired(memory.valid_through)).length,
  personalSkills: readUserSkills().length,
}));
