// Compare complete, current host reads. A report or task_notes entry can
// explain what was found, but can never establish or advance a baseline.
import { createHash } from "node:crypto";
import { canonicalJson, isToolFailure, toolOperationKey } from "./tool-results.js";
import { partialSource, unavailableSource } from "./source-coverage.js";

export const MAX_CHECKS = 16;
const hashText = text => createHash("sha256").update(text).digest("base64url");
export const fingerprint = value => hashText(canonicalJson(value));
const sources = {
  read_file: "File", file_info: "File details", list_files: "Folder", find_files: "File search",
  search_files: "Text search", extract_document: "Document", web_search: "Web search", web_fetch: "Web page",
  graph_request: "Microsoft 365", app_read: "Connected app", run_shell: "Command output", browser: "Browser page",
};

function incomplete(result, paged, pageFailures) {
  if (result?.denied || result?.not_executed || result?.outcome_unknown) return true;
  // The final source checks decide whether an unavailable or clipped
  // Graph page was recovered. Keep all other signals of incomplete work.
  if (paged && pageFailures?.has(result)) return partialSource({ ...result, truncated: false }, true);
  return isToolFailure(result) || unavailableSource(result) || partialSource(result, paged);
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

// Tanium returns a single record. A full question page can have
// truncated: null, so only an explicit false establishes a complete summary.
function completeTaniumRead({ action, id }, data) {
  if (typeof id !== "string" || !id || data?.id !== id || data.items !== undefined) return false;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const date = value => value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
  if (action === "get_patch_deployment") {
    const { schedule } = data;
    return [data.status, data.type, data.platform].every(value => typeof value === "string" && value) &&
      typeof data.restart === "boolean" && date(data.updated_at) && date(data.stopped_at) &&
      (schedule === null || (typeof schedule?.type === "string" && date(schedule.start) && date(schedule.end) &&
        typeof schedule.overrides_maintenance_windows === "boolean"));
  }
  if (action === "get_report") {
    return date(data.created_at) && date(data.definition_modified_at) && count(data.column_count) &&
      data.column_count > 0 && Array.isArray(data.status_columns) && data.status_columns.length <= data.column_count &&
      data.status_columns.every(name => typeof name === "string" && name);
  }
  if (data.truncated !== false || !count(data.rows) || !Array.isArray(data.counts)) return false;
  if (action === "get_report_summary") {
    if (!count(data.grouped_rows) || data.grouped_rows > data.rows || (!data.grouped_rows && data.rows)) return false;
  } else if (action === "get_question_summary") {
    if (!count(data.total) || data.total < data.rows || (!data.rows && data.total) ||
        (data.count_basis === "result_rows" ? data.total !== data.rows : data.count_basis !== "tanium_count")) return false;
  } else return false;
  // Each recognized status column accounts for the entire sample. There
  // can be none, in which case Tanium supplies only the overall total.
  const total = action === "get_report_summary" ? data.rows : data.total;
  return data.counts.every(entry => {
    if (!entry || typeof entry.column !== "string" || !count(entry.position) || entry.position < 1 ||
        !entry.totals || typeof entry.totals !== "object" || Array.isArray(entry.totals)) return false;
    const values = Object.values(entry.totals);
    return values.every(count) && values.reduce((sum, value) => sum + value, 0) === total;
  });
}

function invalidAppRead(args, result) {
  const data = result.data;
  if (!result.checked_at || result.app !== args?.app || result.action !== args?.action ||
      data?.more_fields || (data?.more === null && data.note)) return true;
  if (result.app === "tanium") return !completeTaniumRead(args, data);
  return !Array.isArray(data?.items) ||
    data.items.some(row => row?.truncated || row?.partial || row?.stale || row?.bodyUnavailable || row?.outcome_unknown);
}

// Hash the same JSON array as a single-page read, without retaining mail
// or event contents. A copy of the parent's unfinished hash lets a retry
// replace just this page and its descendants. IDs are local to one search.
function graphPage(items, parent) {
  const stream = parent ? parent.stream.copy() : createHash("sha256").update("[");
  const page = { parent, stream, count: parent?.count ?? 0, ids: new Map(), conflict: parent?.conflict };
  for (const item of items) {
    const json = canonicalJson(item);
    if (typeof item?.id === "string" && item.id) {
      const id = fingerprint(item.id);
      const hash = hashText(json);
      let previous = page;
      while (previous && !previous.ids.has(id)) previous = previous.parent;
      if (previous) {
        if (previous.ids.get(id) !== hash) page.conflict = true;
        continue;
      }
      page.ids.set(id, hash);
    }
    if (page.count) stream.update(",");
    stream.update(json);
    page.count++;
  }
  page.hash = stream.copy().update("]").digest("base64url");
  return page;
}

export function observeTask(start, brief) {
  const checks = new Map();
  const pages = new Map();
  const omittedPages = new Set();
  let problem;
  // A daily brief checks mail and calendar, even as the local date range
  // and opaque page links change. Compare returned items by source. Only
  // the brief's coverage tracker knows when all pages have been read.
  function briefItems(source, query, items, parent) {
    const key = fingerprint(query);
    omittedPages.delete(key);
    if (items === null) return pages.get(source)?.delete(key);
    if (!pages.has(source)) pages.set(source, new Map());
    const collection = pages.get(source);
    const prefix = parent && collection.get(fingerprint(parent));
    if ((parent && !prefix) || (!collection.has(key) && collection.size >= 32)) {
      omittedPages.add(key);
      return;
    }
    if (parent === undefined) collection.set(key, { count: items.length, hash: fingerprint(items) });
    else collection.set(key, graphPage(items, prefix));
  }
  function observe(tool, result, pageFailures) {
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
      if (!result || incomplete(result, paged, pageFailures) || incomplete(result?.data, paged) ||
          (name === "browser" && (result.page_note || partialSource(result.page))) ||
          (name === "app_read" && invalidAppRead(tool.args, result)) ||
          (graph && result.data?.responses?.some(row => incomplete(row, paged, pageFailures) || incomplete(row?.body, paged, pageFailures)))) {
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
    if (omittedPages.size) problem ??= "Too many pages for a complete comparison.";
    if (brief && (!pages.get("mail")?.size || !pages.get("calendar")?.size)) problem ??= "The brief did not verify both mail and calendar.";
    for (const [source, collection] of pages) {
      // Each tail already includes every preceding page of its query.
      const tails = new Set(collection.values());
      for (const page of collection.values()) tails.delete(page.parent);
      const rows = [...tails];
      if (rows.some(page => page.conflict)) problem ??= "A check returned conflicting versions of the same item.";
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
