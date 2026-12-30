import { serveJobs } from "../worker-queue.js";
import { workbookJob } from "../features/documents.js";

serveJobs(workbookJob);
