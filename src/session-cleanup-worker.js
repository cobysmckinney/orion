import { serveJobs } from "./worker-queue.js";
import { pruneRecoverySessions } from "./sessions.js";

serveJobs(() => pruneRecoverySessions());
