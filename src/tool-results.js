import { MAX_TOOL_RESULT_CHARS } from "./constants.js";
import { isRecord } from "./is-record.js";
import { appendTail } from "./desktop/step-progress.js";
import { nextLineBreak } from "./core/text-lines.js";

// What a failed call did, in the words dispatch, recovery, the context
// summary and the task record read (src/task-evidence.js). Build such a
// result with one of these, so the words never drift:
//   notExecuted     nothing was done: refused, or stopped before anything was
//                   sent. Safe to correct and try again.
//   outcomeUnknown  it may have taken effect: check before repeating it.
// details: more fields of the result (a diagnostic, the tab, ...).
export const notExecuted = (error, details = {}) => ({ error, ...details, not_executed: true });
export const outcomeUnknown = (error, details = {}) => ({ error, ...details, outcome_unknown: true });

// A partial report may only lack a citation. Judge the worker's changes
// from the host receipts, ignoring attempts it successfully redid.
export function unsettledChange(change) {
  return change?.retried !== true && change?.state !== "verified" && change?.state !== "submitted";
}

// A completed read can report that a condition was not met. Only the
// feature that owns a wait knows which calls can return such a receipt.
const waits = new Map();
export function declareToolWaits(entries = {}) {
  for (const [name, check] of Object.entries(entries)) waits.set(name, check);
}

// One interpretation of a receipt for the task record, dispatch and UI.
// A submitted action may still need verification. An error by itself says
// less than an explicit account of whether the action ran.
export function toolResultState(result, tool) {
  if (result?.not_executed || result?.denied) return "not_executed";
  if (result?.outcome_unknown || result?.cancelled || result?.timeout || result?.interrupted || result?.result_omitted) return "outcome_unknown";
  const failed = result?.error || result?.ok === false || (typeof result?.exit_code === "number" && result.exit_code !== 0);
  if (!failed && result?.ok === true && typeof result.satisfied === "boolean") {
    const wait = waits.get(tool?.name)?.(tool?.args, result);
    if (wait === "unmet" || wait === "waiting") return wait;
  }
  if (result?.timed_out) return "outcome_unknown";
  if (result?.action === "agent_report") {
    const changes = Array.isArray(result.changes) ? result.changes.filter(unsettledChange) : [];
    if ((Number.isInteger(result.blocked_retries) && result.blocked_retries > 0) ||
        changes.some(change => change?.state === "outcome_unknown")) return "outcome_unknown";
    if (changes.length || ["failed", "stopped", "blocked"].includes(result.status)) return "failed";
  }
  return failed ? "failed" : "submitted";
}

export function failedToolState(state) {
  return state !== "submitted" && state !== "unmet" && state !== "waiting";
}

export function isToolFailure(result, tool) {
  return failedToolState(toolResultState(result, tool));
}

// What to say about a failure that carries no error text. Empty when its
// exit code already says it.
export function failureStateText(result) {
  const state = toolResultState(result);
  if (state === "not_executed") return "not executed";
  if (state === "outcome_unknown") return "outcome unknown";
  return result?.exit_code ? "" : "failed";
}

// Never slice serialized JSON or alter revisions, paths, exit status or errors.
// Paging metadata must describe the shortened payload, not the original page.
//
// Every paged result says where its page begins and, as next_start, where the
// next one does: the value to pass back as the tool's start parameter. So the
// shortener needs to know the unit of a page, not the tool it came from:
//   lines       text with start_line (read_file)
//   characters  text with total_chars (web_fetch); with offset, the next
//               page is next_offset (the browser's read)
//   items       a list with start (extract_document, list_files)
// A tool that returns pages in one of these forms needs no code here.
function shortenLinePage(result, field, length) {
  const text = result[field];
  let end = 0, completeLines = 0;
  for (let next; (next = nextLineBreak(text, end, length)) !== -1;) {
    end = next;
    completeLines++;
  }
  // A prefix of one overlong line must not expose half a CRLF.
  if (!end) end = text[length - 1] === "\r" && text[length] === "\n" ? length - 1 : length;
  result[field] = text.slice(0, end);
  result.returned_lines = completeLines;
  if (completeLines) result.next_start = result.start_line + completeLines;
  else delete result.next_start;
  result.note = completeLines
    ? `Returned complete lines ${result.start_line}-${result.start_line + completeLines - 1}. Request the next range with start_line ${result.start_line + completeLines}.`
    : `Only a prefix of line ${result.start_line} fits; no complete lines returned. Re-read start_line ${result.start_line} with max_lines 1. If that line still exceeds the limit, use a bounded byte/character-range inspection; do not skip this line.`;
}

// next_start must follow the characters actually returned, or the omitted
// ones would be skipped silently.
function shortenCharacterPage(result, field, length) {
  // A page that says where it began as offset (the browser's read) goes on
  // from offset + what is kept, under its own next_offset.
  if (Number.isInteger(result.offset) && !Number.isInteger(result.next_start)) {
    const end = result.offset + length;
    result[field] = result[field].slice(0, length);
    result.next_offset = end;
    result.note = `Returned characters ${result.offset}-${end} of ${result.total_chars}. Call again with offset ${end} for more.`;
    return;
  }
  const removed = result[field].length - length;
  const end = (Number.isInteger(result.next_start) ? result.next_start : result.total_chars) - removed;
  const start = end - length;
  result[field] = result[field].slice(0, length);
  result.next_start = end;
  result.note = `Returned characters ${start}-${end} of ${result.total_chars}. Call the tool again with start ${end} for more.`;
}

// Fill the request with whole items. Halving a page of seven 5,000-character
// items twice would send just one when two fit, costing another model round.
function shortenItemPage(result, field, limit) {
  const items = result[field];
  const more = "has_more" in result ? { has_more: true } : {};
  // Count the envelope once, replacing the placeholder 0 with the actual
  // next_start (which can gain a digit as we add items).
  let used = JSON.stringify({ ...result, [field]: [], ...more, next_start: 0 }).length - 1;
  let count = 0;
  for (const item of items) {
    used += JSON.stringify(item).length + (count ? 1 : 0);
    if (used + String(result.start + count + 1).length > limit) break;
    count++;
  }
  if (!count && field === "items" && result.handle && result.source_sha256 && result.format) {
    // A single document item may fit the extraction budget but not the
    // request. Its handle accepts offsets into exactly this JSON.
    const json = JSON.stringify(items[0]);
    const sliced = { ...result, items: [], item_json: json, item_offset: 0, item_chars: json.length };
    if (shortenItemSlice(sliced, limit)) return Object.assign(result, sliced);
  }
  // Another payload field may still shrink. Never claim to advance past
  // an item that was not returned, or return an empty page with no progress.
  const kept = Math.max(1, count);
  if (kept < items.length) Object.assign(result, { [field]: items.slice(0, kept), ...more, next_start: result.start + kept });
}

// What a slice of one oversized item is, and how to get the next one.
// `end` is where this slice stops; `last` when it completes the item.
export function itemSliceNote(item, offset, end, total, last) {
  return `Item ${item} is larger than one page. item_json holds characters ${offset}-${end} of its ${total}-character JSON text; ` +
    `join the slices in order to read the item.${last ? "" : ` Continue with start ${item} and offset ${end}.`}`;
}

// A slice of one oversized item (extract_document): the next page continues
// where the shortened slice ends, inside the same item.
function shortenItemSlice(result, limit) {
  const slice = length => {
    const end = result.item_offset + length;
    return { ...result, item_json: result.item_json.slice(0, length), has_more: true,
      next_start: result.start, next_offset: end, note: itemSliceNote(result.start, result.item_offset, end, result.item_chars, false) };
  };
  // Both the escaped slice and its continuation note count against the limit.
  let low = 0, high = Math.min(result.item_json.length, limit + 1);
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (JSON.stringify(slice(mid)).length <= limit) low = mid;
    else high = mid;
  }
  if ((result.item_json.charCodeAt(low - 1) & 0xfc00) === 0xd800) low--;
  if (!low) return false;
  Object.assign(result, slice(low));
  return true;
}

// Command output keeps its beginning and its end, where errors usually are.
function shortenStream(value, length) {
  const half = Math.floor(length / 2);
  const omitted = value.length - half * 2;
  return `${value.slice(0, half)}\n… [${omitted.toLocaleString("en-US")} characters omitted to fit the result budget] …\n${value.slice(value.length - half)}`;
}

function shortenField(bounded, field, limit) {
  const value = bounded[field];
  const length = Math.floor(value.length / 2);
  const text = typeof value === "string" && field !== "stdout" && field !== "stderr";
  if (field === "item_json" && typeof value === "string" && Number.isInteger(bounded.item_offset) && Number.isInteger(bounded.start)) {
    shortenItemSlice(bounded, limit);
  } else if (text && Number.isInteger(bounded.start_line)) {
    shortenLinePage(bounded, field, length);
  } else if (text && Number.isInteger(bounded.total_chars)) {
    shortenCharacterPage(bounded, field, length);
  } else if (Array.isArray(value) && Number.isInteger(bounded.start)) {
    shortenItemPage(bounded, field, limit);
  } else if ((field === "stdout" || field === "stderr") && typeof value === "string") {
    bounded[field] = shortenStream(value, length);
  } else {
    bounded[field] = value.slice(0, length);
  }
}

// Take one snapshot, including any custom toJSON. Dispatch can send the
// exact text to a worker without first rebuilding a large object on the host.
export function toolResultSnapshot(result) {
  if (result === null || ["string", "number", "boolean"].includes(typeof result)) result = { result };
  try {
    const text = JSON.stringify(result);
    if (text !== undefined) return { text };
  } catch {
    return { problem: outcomeUnknown("Tool returned a non-JSON-serializable result. It may already have performed its operation.") };
  }
  return { problem: outcomeUnknown("Tool returned no JSON result. It may already have performed its operation.") };
}

// The whole result as plain JSON data, or null when it is not JSON.
export function toolResultData(result) {
  const { text } = toolResultSnapshot(result);
  return text === undefined ? null : JSON.parse(text);
}

const PAYLOAD_FIELDS = ["content", "stdout", "stderr", "text", "files", "matches", "results", "rows", "items", "item_json", "memories", "lines", "entries"];
const SHORTENED = {
  truncated: true,
  result_notice: "Payload shortened by Gizmo; request a smaller page/range for omitted data. File revisions remain unchanged; paging instructions describe the returned content.",
};
// Appending these fields replaces their opening and closing braces with a comma.
const SHORTENED_CHARS = JSON.stringify(SHORTENED).length - 1;

// Always an object (or an array): a custom tool may return null or a plain
// value, which is kept under `result` so callers can read fields safely.
// A result that cannot be returned at all says nothing about what the call
// did: its outcome is unknown, so a changing call is not repeated blindly.
export function boundToolResult(result, limit = MAX_TOOL_RESULT_CHARS) {
  const { text, problem } = toolResultSnapshot(result);
  return problem ?? boundResultData(JSON.parse(text), limit, text.length);
}

// Only for plain JSON data. Shortening replaces top-level fields, so a
// shallow copy leaves the snapshot intact. Measure only after a field changes.
export function boundResultData(result, limit = MAX_TOOL_RESULT_CHARS, chars = JSON.stringify(result).length) {
  if (chars <= limit) return result;
  if (!isRecord(result)) return omittedResult();
  const bounded = { ...result, ...SHORTENED };
  let size = "truncated" in result || "result_notice" in result || chars === 2
    ? JSON.stringify(bounded).length : chars + SHORTENED_CHARS;
  for (const field of PAYLOAD_FIELDS) {
    while (size > limit && bounded[field]?.length) {
      const value = bounded[field];
      if (typeof value !== "string" && !Array.isArray(value)) break;
      const before = size;
      shortenField(bounded, field, limit);
      size = JSON.stringify(bounded).length;
      // A marker can outweigh a tiny remainder; stop instead of looping.
      if (size >= before) break;
    }
  }
  return size <= limit ? bounded : omittedResult(bounded, limit);
}

function omittedResult(bounded, limit) {
  const omitted = outcomeUnknown("Tool result omitted: required metadata or custom payload exceeds the result budget. The operation may have completed; do not repeat mutations blindly. Inspect state with a smaller read-only request.",
    { result_omitted: true });
  // A saved file remains inspectable even if the metadata itself is too
  // large. The result store can still try a smaller preview (#1191, #1192).
  if (typeof bounded?.full_output_path !== "string" || !bounded.full_output_path) return omitted;
  const linked = { ...omitted, full_output_path: bounded.full_output_path, full_output_chars: bounded.full_output_chars };
  if (bounded.full_output_truncated) linked.full_output_truncated = true;
  return JSON.stringify(linked).length <= limit ? linked : omitted;
}

// JSON with every object's keys sorted, so equal values give equal text.
export function canonicalJson(value) {
  const canonical = (item) => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === "object" ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])])) : item;
  return JSON.stringify(canonical(value));
}

export function toolOperationKey(tool) {
  return `${tool.name}:${canonicalJson(tool.args)}`;
}

// Ignore only the call's own timing. Dates in text and fields inside
// returned records (such as a deployment's finished_at) are evidence of
// progress, even when they are the only values that changed.
export function toolResultFingerprint(result, toolName, snapshot) {
  if (!isRecord(result)) return snapshot ?? JSON.stringify(result);
  const stable = { ...result };
  if (Number.isFinite(stable.duration_ms)) delete stable.duration_ms;
  if (Number.isFinite(stable.elapsed_ms)) delete stable.elapsed_ms;
  if (toolName === "app_read") delete stable.checked_at;
  if (toolName === "web_fetch") delete stable.fetched_at;
  // Reuse the exact snapshot when none of these fields was removed.
  if (snapshot !== undefined && Object.keys(stable).length === Object.keys(result).length) return snapshot;
  return JSON.stringify(stable);
}

// Extension code may ignore cancellation. Detach its eventual result without
// letting it update history/UI. Its signal remains aborted for cooperative work.
export function awaitWithSignal(promise, signal) {
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// Plain-text view of a tool result for the desktop step details. Shows the
// part a person would look at first, capped so a large result cannot flood
// the window. Never HTML: the renderer inserts it as text.
export const MAX_TOOL_DETAIL_CHARS = 4_000;

// Keep a failed command's last lines, where compilers and other programs
// commonly explain the failure. Neither cut should split a surrogate pair.
function fitDetail(text, limit, tail = false) {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit === 1) return "…";
  return tail ? "…" + text.slice(1 - limit).replace(/^[\udc00-\udfff]/, "")
    : text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…";
}

function failedHostLine(row) {
  const status = row.not_executed ? "not executed" : row.outcome_unknown ? "outcome unknown" : row.timed_out ? "timed out" : row.cancelled ? "cancelled"
    : row.exit_code ? `exit ${row.exit_code}` : "failed";
  const message = fitDetail(String(row.error ?? "").trim().replace(/\s+/g, " "), 300);
  const output = row.stderr_tail || row.output_tail || row.output_head || "";
  const tail = fitDetail(String(output).trim().replace(/\s+/g, " "), 180, true);
  return [row.host, status, message, tail !== message && tail].filter(Boolean).join(" · ");
}

// Shared by expanded steps and the error that stays in terminal scrollback.
// Reserve the receipt and failed hosts before sharing space between streams.
// Other kinds of failure keep their own detail and terminal wording. So does
// a subagent's report, even when a long one was saved to a file.
export function commandFailureDetail(result, limit = MAX_TOOL_DETAIL_CHARS) {
  if (result.action === "agent_report") return null;
  const hosts = Array.isArray(result.results)
    ? result.results.filter(row => row?.host && isToolFailure(row)) : [];
  const streams = ["stdout", "stderr"].filter(name => typeof result[name] === "string" && result[name].trim());
  const exit = typeof result.exit_code === "number" ? `Exit ${result.exit_code}` : "";
  const saved = result.full_output_path
    ? `Saved output${result.full_output_truncated ? " (incomplete)" : ""} — ${result.full_output_path}`
    : result.full_output_error ? `Could not save output — ${result.full_output_error}` : "";
  if (!hosts.length && !streams.length && !exit && !saved) return null;
  const title = [exit, result.error || result.error_summary || failureStateText(result)].filter(Boolean).join(" · ");
  const lines = [fitDetail(title, Math.floor(limit / 3)), fitDetail(saved, Math.floor(limit / 2), true)];
  for (const row of hosts) lines.push(failedHostLine(row));
  let text = lines.filter(Boolean).join("\n");
  if (streams.length) {
    const share = Math.floor((limit - text.length) / streams.length);
    for (const name of streams) {
      const label = `\n\n${name}\n`;
      if (share <= label.length) continue;
      const tail = appendTail("", result[name].trimEnd(), { maxLines: 20, maxChars: Infinity });
      text += label + fitDetail(tail, share - label.length, true);
    }
  }
  return fitDetail(text, limit);
}

function resultDetailText(result) {
  if (!result || typeof result !== "object") return String(result ?? "");
  const parts = [];
  if (result.error) parts.push(String(result.error));
  if (typeof result.exit_code === "number") {
    if (!result.error) parts.push(`exit ${result.exit_code}`);
    if (result.stdout) parts.push(String(result.stdout).trimEnd());
    if (result.stderr) parts.push(String(result.stderr).trimEnd());
    return parts.join("\n\n");
  }
  if (typeof result.content === "string") parts.push(result.content);
  else if (Array.isArray(result.files)) parts.push(result.files.map((file) => typeof file === "string" ? file : file?.name ?? JSON.stringify(file)).join("\n"));
  else if (Array.isArray(result.matches)) parts.push(result.matches.map((match) => `${match.file}:${match.line}: ${match.text}`).join("\n"));
  else if (!result.error) parts.push(JSON.stringify(result, null, 2));
  return parts.join("\n\n");
}

export function toolResultDetail(result, limit = MAX_TOOL_DETAIL_CHARS) {
  const text = resultDetailText(result);
  return text.length > limit ? `${text.slice(0, limit)}\n… (${(text.length - limit).toLocaleString("en-US")} more characters)` : text;
}
