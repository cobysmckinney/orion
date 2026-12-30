import { serveJobs } from "./worker-queue.js";
import { resultViews } from "./result-store.js";

serveJobs(resultViews);
