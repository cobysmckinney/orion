// The technical facts Gizmo adds to a bug report. Each one is looked up in a
// fixed table and comes out as a word of TECHNICAL_SCHEMA (./report.js).
// Anything a table does not know is left out or becomes "another ...", so
// no name, message, path or address can pass through. A provider Gizmo does
// not know, including an organization's own, is only "Other service".
import * as os from "node:os";
import { POWERSHELL_HOST } from "../constants.js";
import { diagnosticEvents } from "../diagnostics.js";
import { OTHER_PROBLEM, OTHER_TOOL, TECHNICAL_SCHEMA } from "./report.js";

const { failed_steps, failed_requests, repeated_approvals } = TECHNICAL_SCHEMA.properties;
const TOOLS = new Set(failed_steps.items.properties.tool.enum);
const CODES = new Set(failed_steps.items.properties.code.enum);

// Failure kinds of src/diagnostics.js, src/request-failure.js and src/telemetry.js.
const PROBLEMS = new Map(Object.entries({
  timeout: "timed out", command_failed: "stopped with an error code", outcome_unknown: "outcome not confirmed",
  permission_denied: "permission denied", authentication: "sign-in rejected", connection_refused: "connection refused",
  connection_error: "connection lost", disconnected: "connection lost", dns_failure: "address not found",
  tls_failure: "certificate problem", disk_full: "disk full", control_missing: "not found", not_found: "not found",
  ambiguous_target: "more than one match", navigation_race: "page changed during the step",
  protocol_error: "invalid tool request", no_progress: "same step repeated without progress",
  tool_round_limit: "too many steps", output_limit: "output limit reached", content_filter: "blocked by the content filter",
  rate_limit: "rate limited", usage_limit: "usage limit reached", payment_required: "payment required",
  model_not_found: "model not found", context_overflow: "conversation too long for the model",
  context_budget: "conversation too long for the model", bad_request: "request refused by the model service",
  server_error: "model service error", npm_missing: "package or module missing", package_missing: "package or module missing",
}));
const INCIDENTS = new Map(Object.entries({
  main_stall: "Gizmo stopped responding for a while", renderer_gone: "The window's process ended",
  renderer_error: "The window reported an error", renderer_reload_failed: "The window could not reload",
  renderer_crash_loop: "The window crashed repeatedly", child_process_gone: "A helper process ended",
  uncaught_exception: "An unexpected error in Gizmo", unhandled_rejection: "An unexpected error in Gizmo",
  tool_exception: "A tool crashed", previous_run_unclean: "Gizmo did not close cleanly last time",
  startup_failure: "Gizmo failed to start", update_rollback: "An update was rolled back",
  recovery_checkpoint_failed: "A recovery checkpoint could not be saved", store_unreadable: "A saved file could not be read",
  scheduled_job_failed: "A scheduled task failed", scheduled_job_crashed: "A scheduled task crashed",
}));
const MODELS = new Map(Object.entries({
  "runtime-claude": "Claude Code", "runtime-codex": "Codex", "openai-api": "Cloud API", local: "Local server",
}));
const MACOS = { 23: "macOS 14", 24: "macOS 15", 25: "macOS 26", 26: "macOS 27" };

function systemName({ platform, release, version }) {
  if (platform === "darwin") return MACOS[Number.parseInt(release, 10)] ?? "macOS";
  if (platform === "linux") return "Linux";
  if (platform !== "win32") return null;
  if (/\bServer\b/.test(version)) return "Windows Server";
  const [major, , build] = release.split(".").map(Number);
  return major === 10 ? (build >= 22_000 ? "Windows 11" : "Windows 10") : "Windows";
}

const range = count => count > 5 ? "more than 5 times" : count > 1 ? "2 to 5 times" : "once";

// The most frequent first, each with how often it happened as a range.
function tally(items, limit, least = 1) {
  const counts = new Map();
  for (const item of items) {
    const key = JSON.stringify(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= least).sort((a, b) => b[1] - a[1]).slice(0, limit)
    .map(([key, count]) => ({ ...JSON.parse(key), times: range(count) }));
}

const toolWord = tool => TOOLS.has(tool) ? tool : OTHER_TOOL;
const problemOf = ({ failure, code }) =>
  ({ problem: PROBLEMS.get(failure) ?? (code === "ENOENT" ? "not found" : OTHER_PROBLEM), ...(CODES.has(code) ? { code } : {}) });

// The model service answers requests, not steps: a step met another server.
const stepProblem = step => ({ ...problemOf(step), ...(step.failure === "server_error" && { problem: "server error" }) });

const thisComputer = () => ({ platform: process.platform, arch: process.arch, release: os.release(), version: os.version(),
  edition: POWERSHELL_HOST?.edition });

// work: the chat's workFacts (src/agent/tool-dispatch.js). exclude: the
// reporting tool itself, whose earlier attempts are not part of the bug.
export function technicalFacts(work = {}, { exclude, computer = thisComputer(), events = diagnosticEvents() } = {}) {
  const { steps = [], requests = [], approvals = [], compactions = 0, toolMode, profile } = work;
  const other = tool => tool !== exclude;
  const errors = events.map(({ event, kind }) => INCIDENTS.get(event === "incident" ? kind : event)).filter(Boolean);
  const facts = {
    system: systemName(computer),
    processor: ["x64", "arm64"].includes(computer.arch) ? computer.arch : null,
    shell: computer.platform !== "win32" ? "bash" : computer.edition === "core" ? "PowerShell 7" : "Windows PowerShell 5.1",
    model: profile ? MODELS.get(profile) ?? "Other service" : null,
    tool_calls: { native: "native tool calls", bridge: "text-bridge tool calls" }[toolMode],
    failed_steps: tally(steps.filter(step => other(step.tool)).map(step => ({ tool: toolWord(step.tool), ...stepProblem(step) })), failed_steps.maxItems),
    failed_requests: tally(requests.map(problemOf), failed_requests.maxItems),
    // Being asked once is how approvals work. Only a repeat says something.
    repeated_approvals: tally(approvals.filter(other).map(tool => ({ tool: toolWord(tool) })), repeated_approvals.maxItems, 2),
    shortened: compactions > 0 ? range(compactions) : null,
    app_errors: [...new Set(errors.reverse())].slice(0, TECHNICAL_SCHEMA.properties.app_errors.maxItems),
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => Array.isArray(value) ? value.length : value));
}
