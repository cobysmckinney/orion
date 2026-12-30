import { serveJobs } from './worker-queue.js';
import { readDocumentPage } from './document-extraction.js';
import { readFilePage } from './read-file.js';

// The two queues share this entry point. Each owns its own worker, so a
// long text read cannot delay extraction or evict its parsed documents.
serveJobs(input => input.kind === 'read_file' ? readFilePage(input) : readDocumentPage(input));
