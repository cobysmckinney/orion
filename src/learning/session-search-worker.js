import { serveJobs } from "../worker-queue.js";
import { searchSessions } from "./session-index.js";

serveJobs(({ query, limit }, check) => searchSessions(query, limit, check));
