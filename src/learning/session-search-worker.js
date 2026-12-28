import { serveJobs } from "../worker-queue.js";
import { searchSessions } from "./session-index.js";

serveJobs(({ query, limit }, check) => {
  let indexMs, changes;
  const result = searchSessions(query, limit, check, (duration, count) => {
    indexMs = duration;
    changes = count;
  });
  return { result, indexMs, changes };
});
