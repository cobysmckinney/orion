import { serveJobs } from "../worker-queue.js";
import { searchSessions } from "./session-index.js";

serveJobs(({ query, limit }, check) => {
  let indexMs, changes, saveError;
  const result = searchSessions(query, limit, check, (duration, count, error) => {
    indexMs = duration;
    changes = count;
    saveError = error?.message;
  });
  return { result, indexMs, changes, saveError };
});
