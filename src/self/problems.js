// Recent problems in plain words, for the tool that reports Gizmo's status
// (#1540). It reads the metadata-only event log (src/event-log.js) and passes
// on only what is listed here: a fixed sentence, a known kind of failure, how
// often and when. Never a log line, a message, a path or a tool's arguments.
import { loggedDiagnostic } from "../diagnostics.js";
import { readRecentEvents } from "../event-log.js";

const DAYS = 7;
const EVENTS_READ = 2_000;
const MAX_PROBLEMS = 8;

const INCIDENTS = {
  request_failed: "A request to the model failed",
  scheduled_job_failed: "A scheduled task failed",
  scheduled_job_crashed: "A scheduled task ended unexpectedly",
  recovery_checkpoint_failed: "A conversation could not be saved for recovery",
  tool_exception: "A tool stopped with an error",
  startup_failure: "Gizmo did not start properly",
  update_rollback: "An update did not start, so the earlier version runs",
  main_stall: "Gizmo did not respond for a while",
  renderer_gone: "The app window crashed", renderer_error: "The app window had an error",
  renderer_reload_failed: "The app window could not reload", child_process_gone: "One of the app's processes ended unexpectedly",
};
const failed = (text) => (entry) => (entry.ok === false ? text : "");
const EVENTS = {
  incident: (entry) => INCIDENTS[entry.kind] ?? "",
  provider_usage_limit: () => "The provider's usage limit was reached",
  store_unreadable: () => "A damaged data file was set aside",
  store_write_failed: () => "A data file could not be saved",
  scheduler_tick_failed: () => "Scheduled tasks could not be checked",
  update_check: failed("Checking for updates failed"),
  update_install: failed("Installing an update failed"),
};

// What src/diagnostics.js calls a kind of failure, for people.
const REASONS = {
  connection_refused: "the server refused the connection", dns_failure: "the server's name was not found", connection_error: "the connection was lost",
  tls_failure: "the server's certificate was not accepted", timeout: "it took too long", authentication: "the key or sign-in was not accepted",
  rate_limit: "too many requests", server_error: "the server had an error", disk_full: "the disk is full", permission_denied: "access was denied",
  context_budget: "the request was too large", content_filter: "the provider's content filter",
};

export function recentProblems({ events = readRecentEvents(EVENTS_READ), now = Date.now() } = {}) {
  const found = new Map();
  for (const event of events) {
    const entry = loggedDiagnostic(event);
    const at = Date.parse(entry.at ?? "");
    const problem = Object.hasOwn(EVENTS, entry.event) ? EVENTS[entry.event](entry) : "";
    if (!problem || !(at >= now - DAYS * 86_400_000)) continue;
    const reason = Object.hasOwn(REASONS, entry.failure ?? "") ? REASONS[entry.failure] : "";
    const key = `${problem}|${reason}`;
    const known = found.get(key);
    found.set(key, { problem, ...(reason && { reason }), times: (known?.times ?? 0) + 1, last: new Date(Math.max(at, known?.at ?? 0)).toISOString(), at: Math.max(at, known?.at ?? 0) });
  }
  return [...found.values()].sort((a, b) => b.at - a.at).slice(0, MAX_PROBLEMS).map(({ at, ...problem }) => problem);
}
