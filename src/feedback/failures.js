// Which kind of failure a bug report may state. src/diagnostics.js reads most
// kinds from loose text: "line 401" looks like a rejected sign-in, "room 429"
// like a rate limit. That is good enough for a log. A public report must not
// say something false, so a kind that blames a service needs evidence here.
const FROM_A_SERVER = new Set(["authentication", "rate_limit", "server_error"]);
// About a whole request. A step only prints or passes on such words.
const ABOUT_A_REQUEST = new Set(["content_filter", "context_budget", "no_progress", "tool_round_limit"]);

function answered(result) {
  const status = Number.isInteger(result?.status) ? result.status : Number(/\bHTTP (?:status )?(\d{3})\b/i.exec(result?.error)?.[1]);
  if (status === 401) return "authentication";
  if (status === 429) return "rate_limit";
  return status >= 500 && status < 600 ? "server_error" : null;
}

const guessedDiskFull = ({ failure, error_code }) => failure === "disk_full" && error_code !== "ENOSPC";

// entry: the step's diagnostic record. state: src/tool-results.js.
export function stepFailure(result, entry, state) {
  // What a command prints is its own business. That it failed is a fact.
  if (result?.exit_code && !result.error) return "command_failed";
  if (entry.error_code === "ENOENT") return "not_found";
  const unnamed = state === "outcome_unknown" ? state : result?.exit_code ? "command_failed" : "other";
  if (FROM_A_SERVER.has(entry.failure)) return answered(result) ?? unnamed;
  if (ABOUT_A_REQUEST.has(entry.failure) || guessedDiskFull(entry)) return unnamed;
  return ["other", "cancelled"].includes(entry.failure) ? unnamed : entry.failure;
}

// A model service's failure carries its own kind (src/request-failure.js).
export function requestFailure(error, entry) {
  if (typeof error?.failureKind === "string") return entry.failure;
  if (entry.error_code === "ENOENT") return "not_found";
  return FROM_A_SERVER.has(entry.failure) || entry.failure === "content_filter" || guessedDiskFull(entry) ? "other" : entry.failure;
}
