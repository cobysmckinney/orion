import { createHash, randomUUID } from "node:crypto";
import { appendEventLine } from "./event-log.js";

const events = [];
const started = Date.now();
// Identifies this process in the persistent event log, so events from
// several runs on the same day can be told apart.
export const RUN_ID = randomUUID().slice(0, 8);

// A model request's failure carries its kind (src/request-failure.js); that
// identifier is kept as it is, never the provider's text.
const REQUEST_FAILURE_KIND = /^[a-z][a-z_]{2,39}$/;
const ERROR_CODE = /\b(?:ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENOTFOUND|ENOENT|EACCES|EPERM|ENOSPC|EINTEGRITY|E404|ETARGET|ERR_MODULE_NOT_FOUND|CERT_HAS_EXPIRED|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_CERT_ALTNAME_INVALID)\b/;

// A rejection can be any value, including one without a string conversion.
function errorText(error) {
  try { return String(error?.message ?? error ?? ""); }
  catch { return "unknown error"; }
}

// A malformed or protocol-violating model request (BridgeProtocolError,
// src/protocol.js), told by its class, so no wording of the message can
// change how it is recorded. Named rather than imported: diagnostics stays
// free of the protocol module.
const isBridgeProtocolError = (error) => error instanceof Error && error.constructor?.name === "BridgeProtocolError";

export function failureKind(error) {
  try {
    if (isBridgeProtocolError(error)) return "protocol_error";
    const kind = error?.failureKind;
    if (typeof kind === "string" && REQUEST_FAILURE_KIND.test(kind)) return kind;
  } catch { return "other"; }
  const text = errorText(error);
  for (const [code, pattern] of [
    ["npm_missing", /npm is missing/i],
    ["package_missing", /cannot find (?:package|module)|module_not_found/i],
    ["connection_refused", /ECONNREFUSED/i], ["dns_failure", /EAI_AGAIN|ENOTFOUND/i],
    ["connection_error", /connection error|ECONNRESET|socket hang up|fetch failed|network error/i],
    ["dependency_integrity", /EINTEGRITY|integrity checksum/i],
    ["package_unavailable", /ETARGET|E404|no matching version/i],
    ["tls_failure", /CERT_HAS_EXPIRED|SELF_SIGNED_CERT|UNABLE_TO_VERIFY|ERR_TLS/i],
    ["disk_full", /ENOSPC|disk.*full/i], ["browser_missing", /No installed Chrome or Edge/i],
    ["startup_cooldown", /startup was already attempted|process is still preparing/i],
    ["timeout", /timeout|timed out/i], ["permission_denied", /EACCES|EPERM|access.*denied/i],
    ["authentication", /\b401\b|unauthorized|invalid.*key/i],
    ["rate_limit", /\b429\b|rate.limit/i], ["ambiguous_target", /unique|more than one|ambiguous/i],
    ["disconnected", /disconnected|has been closed/i],
    ["navigation_race", /execution context was destroyed/i],
    ["uia_failure", /UI Automation failed for this window/i],
    ["stale_target", /unknown or expired window handle/i],
    ["control_missing", /no visible control|not found/i],
    ["protocol_error", /malformed (?:gizmo|orion|wingman|edith) host request|unknown host tool|too many host requests/i],
    ["context_budget", /MAX_CONTEXT_CHARS/i],
    ["tool_round_limit", /tool rounds/i],
    ["no_progress", /identical .* operations/i],
    ["output_limit", /output limit/i],
    ["content_filter", /content filter/i],
    ["server_error", /\b5\d\d\b/],
    ["cancelled", /cancel|abort/i],
  ]) if (pattern.test(text)) return code;
  return text ? "other" : null;
}

export function errorFingerprint(error) {
  return createHash("sha256").update(errorText(error)).digest("hex").slice(0, 16);
}

// Short identifiers only: names of tools, operations, models, phases.
export const NAME_FIELDS = Object.freeze(["tool", "action", "source", "phase", "mode", "kind", "outcome", "job", "provider", "decision", "origin", "store"]);
// Keep qualified names such as mcp:server/tool, never a URL or an absolute path.
const NAME_PATTERN = /^(?!\/|[A-Za-z]:\/)(?!.*\/\/)[a-zA-Z0-9_.:/-]{1,80}$/;
// A source is one word ("rule", "policy"). A custom tool's result can
// name anything as its source, so an address or a path is never recorded.
const FIELD_PATTERNS = { source: /^[a-zA-Z0-9_-]{1,40}$/ };
// Set by sanitizeDiagnostic from the error, never passed in.
export const ERROR_FIELDS = Object.freeze(["failure", "error_code", "error_fingerprint"]);
export const NUMBER_FIELDS = Object.freeze([
  "ok", "attempted", "port", "duration_ms", "status", "exit_code", "tab_count", "selection_required", "script_line",
  "round", "rounds", "tool_calls", "attempt", "retries", "count", "chars", "chars_before", "chars_after", "dropped",
  "messages", "result_chars", "max_result_chars", "bytes", "prompt_tokens", "completion_tokens", "cached_tokens",
  "cache_write_tokens", "reasoning_tokens", "total_tokens", "request", "depth", "items", "images", "cost_microusd",
  "build_ms", "start_to_model_ms", "first_text_ms", "prepare_ms",
  // The watchdog's stalls and process health (src/watchdog.js).
  "cpu_ms", "in_flight", "rss_mb", "heap_used_mb", "open_chats", "working_chats", "shell_hosts", "app_processes", "app_memory_mb",
  "app_cpu_percent", "delay_p99_ms", "delay_max_ms", "loop_busy_percent", "stalls",
]);

// Deliberately store metadata only. Arbitrary error messages can echo passwords,
// shell arguments, page text or provider request bodies and are not exportable.
function metadata(event, fields) {
  const entry = { event: typeof event === "string" && /^[a-z0-9_]{1,64}$/i.test(event) ? event : "other" };
  for (const key of NAME_FIELDS) {
    const value = fields[key];
    if (typeof value === "string" && (FIELD_PATTERNS[key] ?? NAME_PATTERN).test(value)) entry[key] = value;
  }
  for (const key of NUMBER_FIELDS) {
    if (typeof fields[key] === "boolean" || Number.isFinite(fields[key])) entry[key] = fields[key];
  }
  return entry;
}

// The log can also contain events from older releases. Apply the current
// field rules again, without copying unknown fields or reinterpreting text.
export function loggedDiagnostic(fields) {
  const entry = metadata(fields.event, fields);
  const { at, run, elapsed_ms, failure, error_code, error_fingerprint } = fields;
  if (typeof at === "string" && Number.isFinite(Date.parse(at))) entry.at = new Date(at).toISOString();
  if (typeof run === "string" && /^[a-f0-9]{8}$/.test(run)) entry.run = run;
  if (Number.isFinite(elapsed_ms)) entry.elapsed_ms = elapsed_ms;
  if (typeof failure === "string" && REQUEST_FAILURE_KIND.test(failure)) entry.failure = failure;
  if (typeof error_code === "string" && error_code.match(ERROR_CODE)?.[0] === error_code) entry.error_code = error_code;
  if (typeof error_fingerprint === "string" && /^[a-f0-9]{16}$/.test(error_fingerprint)) entry.error_fingerprint = error_fingerprint;
  return entry;
}

export function sanitizeDiagnostic(event, fields = {}) {
  const entry = { at: new Date().toISOString(), elapsed_ms: Date.now() - started, ...metadata(event, fields) };
  if (fields.error) {
    entry.failure = failureKind(fields.error);
    const code = errorText(fields.error).match(ERROR_CODE);
    if (code) entry.error_code = code[0];
    entry.error_fingerprint = errorFingerprint(fields.error);
  }
  return entry;
}

export function recordDiagnostic(event, fields = {}) {
  const entry = sanitizeDiagnostic(event, fields);
  events.push({ ...entry });
  if (events.length > 300) events.shift();
  appendEventLine({ ...entry, run: RUN_ID });
  return entry;
}

export function diagnosticEvents() { return events.map((event) => ({ ...event })); }
