// Compare complete, current host reads. A report or task_notes entry can
// explain what was found, but can never establish or advance a baseline.
import { createHash } from "node:crypto";
import { canonicalJson, isToolFailure, toolOperationKey } from "./tool-results.js";
import { partialSource, unavailableSource } from "./source-coverage.js";

export const MAX_CHECKS = 16;
export const fingerprint = value => createHash("sha256").update(canonicalJson(value)).digest("base64url");
const sources = {
  read_file: "File", file_info: "File details", list_files: "Folder", find_files: "File search",
  search_files: "Text search", extract_document: "Document", web_search: "Web search", web_fetch: "Web page",
  graph_request: "Microsoft 365", app_read: "Connected app", run_shell: "Command output", browser: "Browser page",
};

function incomplete(result, paged) {
  return isToolFailure(result) || result?.denied || result?.not_executed || result?.outcome_unknown ||
    unavailableSource(result) || partialSource(result, paged);
}

function stale(result, start) {
  if (result?.stale || result?.from_cache || result?.cached) return true;
  return [result?.checked_at, result?.fetched_at].some(at =>
    at != null && !(Date.parse(at) >= start && Date.parse(at) <= Date.now()));
}

// Use the returned data, including source dates and revisions. Exclude only
// transport metadata (for example checked_at). Never store the payload,
// credentials, URLs, shell commands or the operation's arguments.
function reading({ name, args }, result) {
  switch (name) {
    case "read_file": return result.start_line > 1 || result.returned_lines < result.total_lines ||
      typeof result.content !== "string" ? null : result.revision || result.content;
    case "file_info": return result.exists === true && result.type && Number.isFinite(Date.parse(result.modified)) &&
      Number.isSafeInteger(result.size_bytes) ? [result.type, result.modified, result.size_bytes, result.entries] : null;
    case "list_files":
    case "find_files": return result.start > 1 || !Array.isArray(result.files) || result.files.length < result.total_items ? null : result.files;
    case "search_files": return Array.isArray(result.matches) ? result.matches : null;
    case "extract_document": return result.complete === true && !result.warnings?.length &&
      (Array.isArray(result.items) || Array.isArray(result.matches)) &&
      !(result.matches?.length < result.total_matches) && !(result.items?.length < result.total_items) ? result.source_sha256 : null;
    case "web_search": return Array.isArray(result.results) ? result.results : null;
    case "browser": {
      // Tab ids and page references change each run. Only compare the
      // complete visible text of a page, never a selected field or an
      // outline that may have omitted rows. Navigation alone isn't a check.
      if (result.ok !== true || args.ref || args.offset || result.offset !== 0 || result.loading ||
          typeof result.text !== "string" || !result.text.trim() || result.total_chars !== result.text.length ||
          typeof result.url !== "string") return null;
      const url = new URL(result.url);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
      return result.text;
    }
    case "web_fetch": return typeof result.content === "string" && !(args?.start > 0) && !(result.shown < result.matched)
      ? [result.final_url, result.content] : null;
    case "run_shell": return result.exit_code === 0 && typeof result.stdout === "string" ? [result.stdout, result.stderr] : null;
    case "graph_request": return Number.isInteger(result.status) && (result.items === undefined || Array.isArray(result.items))
      ? result.items ?? result.data ?? result.text : null;
    case "app_read": return result.data;
  }
}

function invalidAppRead(args, result) {
  const data = result.data;
  return !result.checked_at || result.app !== args?.app || result.action !== args?.action ||
    !Array.isArray(data?.items) || data.more_fields || (data.more === null && data.note) ||
    data.items.some(row => row?.truncated || row?.partial || row?.stale || row?.bodyUnavailable || row?.outcome_unknown);
}

export function observeTask(start, brief) {
  const checks = new Map();
  const pages = new Map();
  let problem;
  // A daily brief checks mail and calendar, even as the local date range
  // and opaque page links change. Compare returned items by source. Only
  // the brief's coverage tracker knows when all pages have been read.
  function briefItems(source, query, items) {
    if (!pages.has(source)) pages.set(source, new Map());
    const collection = pages.get(source);
    const key = fingerprint(query);
    if (!collection.has(key) && collection.size >= 32) {
      problem = "Too many pages for a complete comparison.";
      return;
    }
    collection.set(key, { count: items.length, hash: fingerprint(items) });
  }
  function observe(tool, result) {
    try {
      const name = tool.name;
      const graph = name === "graph_request";
      // The brief's coverage tracker follows exact next links and checks
      // individual batch responses. Elsewhere an unfinished page is a gap.
      const paged = graph && brief;
      if (stale(result, start) || stale(result?.data, start)) {
        problem = "A source returned stale or cached information.";
        return;
      }
      if (!result || incomplete(result, paged) || incomplete(result?.data, paged) ||
          (name === "browser" && (result.page_note || partialSource(result.page))) ||
          (name === "app_read" && invalidAppRead(tool.args, result)) ||
          (graph && result.data?.responses?.some(row => incomplete(row, paged) || incomplete(row?.body, paged)))) {
        problem = "A step failed or returned incomplete information.";
        return;
      }
      if (brief || !Object.hasOwn(sources, name)) return;
      if (name === "browser" && tool.args?.operation !== "read") return;
      if (graph && !paged && (tool.args?.method ?? "GET").toUpperCase() !== "GET") return;
      const value = reading(tool, result);
      if (value == null) { problem = "A source did not return a comparable result."; return; }
      const key = fingerprint(name === "browser" ? [name, "read", result.url] : toolOperationKey(tool));
      if (checks.size >= MAX_CHECKS && !checks.has(key)) {
        problem = "This run checked too many sources for a complete comparison.";
        return;
      }
      const items = result.files ?? result.items ?? result.results ?? result.matches ?? result.data?.items;
      const label = name === "app_read" && /^[a-z0-9_]{1,36}$/.test(result.action) ? result.action.replaceAll("_", " ") : sources[name];
      checks.set(key, { key, label, hash: fingerprint(value), ...(Array.isArray(items) && { count: items.length }) });
    } catch { problem = "A source could not be compared."; }
  }
  function result() {
    if (brief && (!pages.has("mail") || !pages.has("calendar"))) problem ??= "The brief did not verify both mail and calendar.";
    for (const [source, collection] of pages) {
      const rows = [...collection.values()];
      const key = fingerprint(source);
      checks.set(key, { key, label: source === "mail" ? "Mail" : "Calendar",
        hash: fingerprint(rows.map(page => page.hash).sort()), count: rows.reduce((total, page) => total + page.count, 0) });
    }
    return { problem, checks: [...checks.values()] };
  }
  return { observe, briefItems, result };
}

export function describeCheck(check) {
  return check.label + (check.count == null ? "" : " · " + check.count + (check.count === 1 ? " item" : " items"));
}

export function compareChecks(previous, { problem, checks }) {
  if (problem) return { problem };
  if (!checks.length) return { problem: previous && "No fresh check was recorded this time." };
  if (!previous) return { comparison: "First verified check", changes: [] };
  const current = new Map(checks.map(check => [check.key, check]));
  const earlier = new Map(previous.checks.map(check => [check.key, check]));
  if (previous.checks.some(check => !current.has(check.key))) {
    return { problem: "The run did not repeat all previously verified checks." };
  }
  const changes = [];
  for (const check of checks) {
    const prior = earlier.get(check.key);
    if (!prior) changes.push("New check · " + describeCheck(check));
    else if (prior.hash !== check.hash) changes.push(check.label + (prior.count != null && check.count != null && prior.count !== check.count
      ? " · " + prior.count + " → " + check.count + " items" : " · contents changed"));
  }
  return { comparison: changes.length ? "Changed since the last verified check" : "No change in verified checks", changes };
}
