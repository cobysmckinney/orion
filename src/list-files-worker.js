import { serveJobs } from "./worker-queue.js";
import { listFilesTool } from "./file-tools.js";

serveJobs(args => listFilesTool(args));
