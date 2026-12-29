import { serveJobs } from './worker-queue.js';
import { readDocumentPage } from './document-extraction.js';

serveJobs(readDocumentPage);
