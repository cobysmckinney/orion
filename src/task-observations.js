// Compare complete, current host reads. A report or task_notes entry can
// explain what was found, but can never establish or advance a baseline.
import { createHash } from "node:crypto";
import { relative } from "node:path";
import { resolveAbsPath } from "./paths.js";
import { workspaceDirectory } from "./workspace.js";
import { canonicalJson, isToolFailure, toolOperationKey } from "./tool-results.js";
import { GENERAL_CAUSE_TEXT } from "./run-causes.js";
import { partialSource, unavailableSource } from "./source-coverage.js";
import { isFailedLook } from "./failed-looks.js";

export const MAX_CHECKS = 16;
export const STEP_PROBLEM = GENERAL_CAUSE_TEXT;
const MAX_FILE_RANGES = 64;
const hashText = text => createHash("sha256").update(text).digest("base64url");
export const fingerprint = value => hashText(canonicalJson(value));
const sources = {
  read_file: "File", file_info: "File details", list_files: "Folder", find_files: "File search",
  search_files: "Text search", extract_document: "Document", web_search: "Web search", web_fetch: "Web page",
  graph_request: "Microsoft 365", app_read: "Connected app", run_shell: "Command output", browser: "Browser page",
};

function incomplete(result, paged, pageFailures) {
  // Final page coverage settles the Graph error or clipping. Still check
  // the rest of the receipt for a refusal, an unknown outcome or other gaps.
  if (paged && pageFailures?.has(result)) {
    const remaining = { ...result, error: undefined, truncated: false };
    return isToolFailure(remaining) || partialSource(remaining, true);
  }
  return isToolFailure(result) || unavailableSource(result) || partialSource(result, paged);
}

const failedRead = result => isToolFailure(result) || unavailableSource(result);
const refusedStep = result => Boolean(!result || result.denied || result.approval_status || result.outcome_unknown ||
  result.sign_in_required || result.sign_in_expired || result.needs_user);
const notFound = result => result?.failure === "not_found" || result?.exists === false || [404, 410].includes(result?.http_status ?? result?.status);

const parsedUrl = value => { try { return new URL(value); } catch { return null; } };

// The names one step goes by, the one it failed under first: a command by its
// text, a browser step by the page it opens or the site its tab is on, any
// other by its arguments.
function attempts(tool, result, tabs) {
  if (tool.name !== "browser") return [`step:${toolOperationKey(tool)}`];
  const { url, tab = result?.tab } = tool.args ?? {};
  const shown = parsedUrl(result?.url);
  if (tab && shown) tabs.set(tab, shown.host);
  const pages = [parsedUrl(url), shown].filter(Boolean).map(page => `page:${page.href}`);
  const inTab = `tab:${tab ?? ""}:${tabs.get(tab) ?? ""}`;
  return url ? [...pages, inTab] : [inTab, ...pages];
}

// Where a missing page or file can turn up under another address: the same
// site, or the same file name in another folder.
function place(tool) {
  const url = parsedUrl(tool.args?.url);
  if (url) return `${tool.name}:${url.host}`;
  const name = String(tool.args?.path ?? tool.args?.filename ?? "").split(/[\\/]/).pop();
  return name ? `${tool.name}:${name.toLowerCase()}` : null;
}

// What is left of a run's problems once Gizmo has allowed for ordinary work,
// for a task that reports what it found and was not asked to watch for
// changes (src/task-continuity.js):
//   failed  a source or step that did not work and was not done after all
//   gaps    a source that answered, but not in a way that can be compared:
//           one page of a long list, a cached copy, too many sources
//   gone    addresses that were not there, when the same tool then found
//           the page on the same site, or the file of that name elsewhere
// A failure is made good only by the same source or command working later.
function createLeniency() {
  const failed = new Map();
  const gaps = new Map();
  const gone = new Map();
  const tabs = new Map();
  let refusals = 0, fresh = false;
  return {
    worked(tool, key, result) {
      fresh ||= Boolean(key);
      for (const id of [key, ...attempts(tool, result, tabs)]) for (const entries of [failed, gaps, gone]) entries.delete(id);
      const where = place(tool);
      if (where) for (const entry of gone.values()) if (entry.where === where) entry.elsewhere = true;
    },
    missed(tool, key, result, problem, didFail) {
      if (isFailedLook(tool)) return;
      const id = key && !["run_shell", "browser"].includes(tool.name) ? key : attempts(tool, result, tabs)[0];
      if (refusedStep(result)) failed.set(`refused:${++refusals}`, problem);
      else if (didFail && key && notFound(result)) gone.set(key, { where: place(tool), elsewhere: false });
      else if (didFail) failed.set(id, problem);
      else {
        fresh = true;
        gaps.set(key ?? id, problem === STEP_PROBLEM ? "A source returned only part of its information." : problem);
      }
    },
    result: () => ({
      failed: failed.values().next().value ?? ([...gone.values()].some(entry => !entry.elsewhere) ? STEP_PROBLEM : undefined),
      gap: gaps.values().next().value, open: [...gaps.keys()], gone: [...gone.keys()], fresh,
    }),
  };
}

function stale(result, start) {
  if (result?.stale || result?.from_cache || result?.cached) return true;
  return [result?.checked_at, result?.fetched_at].some(at =>
    at != null && !(Date.parse(at) >= start && Date.parse(at) <= Date.now()));
}

// A page size and cursor identify a call for loop detection, but never a
// separate file. Prefer the path the host actually read. A plain relative
// path keeps the key of a previous read without paging arguments.
function sourceKey(tool, result) {
  const { name, args } = tool;
  if (!Object.hasOwn(sources, name)) return null;
  if (name === "browser") return args?.operation === "read" ? fingerprint([name, "read", result?.url]) : null;
  if (name === "graph_request" && (args?.method ?? "GET").toUpperCase() !== "GET") return null;
  if (name === "read_file") {
    const path = result?.path || args?.path || args?.filename;
    if (typeof path !== "string" || !path) throw new Error("Missing file identity.");
    return fingerprint(toolOperationKey({ name, args: { path: relative(workspaceDirectory(), resolveAbsPath(path)) } }));
  }
  return fingerprint(toolOperationKey(tool));
}

// Retain only ranges of complete lines for the latest revision. A cursor
// may advance past a line too long to return, so it cannot prove coverage.
function fileReading(result, files, key, args) {
  if (typeof result.content !== "string") return null;
  const { revision, start_line: first, returned_lines: count, total_lines: total } = result;
  const previous = files.get(key);
  if (previous && (previous.revision !== revision || previous.total !== total)) files.delete(key);
  if (first == null && count == null && total == null) {
    files.delete(key);
    return !result.truncated && result.next_start == null && !(args?.start_line > 1) ? revision || result.content : null;
  }
  if (![first, count, total].every(n => Number.isSafeInteger(n) && n > 0) || count > total - first + 1) return null;
  const last = first + count - 1;
  if ((result.next_start != null && (result.next_start !== last + 1 || last === total)) ||
      (result.truncated && last === total)) return null;
  if (typeof revision !== "string" || !revision) return first === 1 && last === total ? result.content : null;
  const file = files.get(key) ?? { revision, total, ranges: [] };
  files.set(key, file);
  // Pages may overlap, repeat or finish out of order. The intervals stay
  // disjoint, so reading a file in sequence needs only one pair of numbers.
  let from = first, to = last;
  file.ranges = file.ranges.filter(([start, end]) => {
    if (end < from - 1 || start > to + 1) return true;
    from = Math.min(from, start);
    to = Math.max(to, end);
    return false;
  });
  if (file.ranges.length >= MAX_FILE_RANGES) throw new Error("Too many disjoint file ranges.");
  file.ranges.push([from, to]);
  return from === 1 && to === total ? revision : null;
}

// Use the returned data, including source dates and revisions. Exclude
// transport metadata and generated bounds. Never store the payload,
// credentials, URLs, shell commands or the operation's arguments.
function reading({ name, args }, result) {
  switch (name) {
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
    case "app_read": {
      // The Google adapter generates a rolling seven-day window when
      // no range is requested. Keep the returned events and time zone.
      if (args.app === "google" && args.action === "calendar_events" && !args.query) {
        const { timeMin, timeMax, ...calendar } = result.data;
        return calendar;
      }
      return result.data;
    }
  }
}

function invalidAppRead(args, result) {
  const data = result.data;
  if (!result.checked_at || result.app !== args?.app || result.action !== args?.action ||
      data?.more_fields || (data?.more === null && data.note)) return true;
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

export function observeTask(start, requiredSources) {
  const brief = Boolean(requiredSources);
  const checks = new Map();
  const files = new Map();
  const aliases = new Map();
  const pages = new Map();
  const omittedPages = new Set();
  const leniency = createLeniency();
  let runProblem;
  // Compare items by selected source as date ranges and page links change.
  // Only the brief's coverage tracker knows when all pages have been read.
  function briefItems(source, query, items, parent) {
    if (!brief || !requiredSources.includes(source)) return;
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
      const key = !brief && sourceKey(tool, result);
      if (key && checks.size >= MAX_CHECKS && !checks.has(key)) {
        runProblem = "This run checked too many sources for a complete comparison.";
        leniency.missed(tool, null, result, failedRead(result) ? STEP_PROBLEM : runProblem, failedRead(result));
        return;
      }
      // Only the line coverage check may consume these two page markers.
      // Keep every other partial, stale and unavailable signal intact.
      const file = key && name === "read_file" && result;
      if (file) result = { ...file, truncated: false, next_start: null };
      let problem;
      // The brief's coverage tracker follows exact next links and checks
      // individual batch responses. Elsewhere an unfinished page is a gap.
      const paged = graph && brief;
      if (stale(result, start) || stale(result?.data, start)) {
        problem = "A source returned stale or cached information.";
      }
      if (!result || incomplete(result, paged, pageFailures) || incomplete(result?.data, paged) ||
          (name === "browser" && (result.page_note || partialSource(result.page))) ||
          (name === "app_read" && invalidAppRead(tool.args, result)) ||
          (graph && result.data?.responses?.some(row => incomplete(row, paged, pageFailures) || incomplete(row?.body, paged, pageFailures)))) {
        problem = STEP_PROBLEM;
      }
      const didFail = failedRead(result) || failedRead(result?.data) ||
        Boolean(graph && result?.data?.responses?.some(row => failedRead(row) || failedRead(row?.body)));
      if (!problem && !key) return leniency.worked(tool, null, result);
      const value = problem ? null : file ? fileReading(file, files, key, tool.args) : reading(tool, result);
      if (value == null) {
        // A fresh read can replace only its own unresolved receipt. A
        // refusal, action or unknown effect still needs review.
        if (problem && checks.get(key)?.hash) files.delete(key);
        problem ??= "A source did not return a comparable result.";
        leniency.missed(tool, key, result, problem, didFail);
        if (!key || name === "run_shell" || result?.denied || result?.approval_status || result?.outcome_unknown) runProblem = problem;
        else checks.set(key, { problem });
        return;
      }
      leniency.worked(tool, key, result);
      // Accept the old, argument-specific key when this exact read repeats
      // after an upgrade. Only the new source key goes into the next save.
      if (file && aliases.size < MAX_CHECKS && (tool.args?.path || tool.args?.filename) && sourceKey(tool) === key) {
        const legacyKey = fingerprint(toolOperationKey(tool));
        if (legacyKey !== key) aliases.set(legacyKey, key);
      }
      const items = result.files ?? result.items ?? result.results ?? result.matches ?? result.data?.items;
      const label = name === "app_read" && /^[a-z0-9_]{1,36}$/.test(result.action) ? result.action.replaceAll("_", " ") : sources[name];
      checks.set(key, { key, label, hash: fingerprint(value), ...(Array.isArray(items) && { count: items.length }) });
    } catch {
      runProblem = "A source could not be compared.";
      leniency.missed(tool, null, result, runProblem, failedRead(result));
    }
  }
  function result() {
    if (omittedPages.size) runProblem ??= "Too many pages for a complete comparison.";
    if (brief && requiredSources.some(source => !pages.get(source)?.size)) {
      runProblem ??= requiredSources.length === 1 ? "The brief did not verify mail." : "The brief did not verify both mail and calendar.";
    }
    for (const [source, collection] of pages) {
      // Each tail already includes every preceding page of its query.
      const tails = new Set(collection.values());
      for (const page of collection.values()) tails.delete(page.parent);
      const rows = [...tails];
      if (rows.some(page => page.conflict)) runProblem ??= "A check returned conflicting versions of the same item.";
      const key = fingerprint(source);
      checks.set(key, { key, label: source === "mail" ? "Mail" : "Calendar",
        hash: fingerprint(rows.map(page => page.hash).sort()), count: rows.reduce((total, page) => total + page.count, 0) });
    }
    const entries = [...checks.values()];
    return { problem: runProblem ?? entries.find(entry => entry.problem)?.problem, checks: entries.filter(entry => !entry.problem), aliases,
      ...(!brief && { lenient: leniency.result() }) };
  }
  return { observe, briefItems, result };
}

export function describeCheck(check) {
  return check.label + (check.count == null ? "" : " · " + check.count + (check.count === 1 ? " item" : " items"));
}

export function compareChecks(previous, { problem, checks, aliases }) {
  if (problem) return { problem };
  if (!checks.length) return { problem: previous && "No fresh check was recorded this time.", missed: Boolean(previous) };
  if (!previous) return { comparison: "First verified check", changes: [] };
  const current = new Set(checks.map(check => check.key));
  const earlier = new Map(previous.checks.map(check => [aliases?.get(check.key) ?? check.key, check]));
  // A search can ask a different question each day. Only new, complete
  // searches can replace earlier queries, one for one. Never compare their
  // contents as though the same question had been asked.
  const missing = [...earlier.keys()].filter(key => !current.has(key));
  const searches = checks.filter(check => check.label === sources.web_search && !earlier.has(check.key));
  if (missing.length > searches.length || missing.some(key => earlier.get(key).label !== sources.web_search)) {
    return { problem: "The run did not repeat all previously verified checks.", missed: true,
      changes: checks.filter(check => earlier.has(check.key) && earlier.get(check.key).hash !== check.hash).map(check => check.label + " · contents changed") };
  }
  const changes = [];
  for (const check of checks) {
    const prior = earlier.get(check.key);
    if (!prior) changes.push("New check · " + describeCheck(check));
    else if (prior.hash !== check.hash) changes.push(check.label + (prior.count != null && check.count != null && prior.count !== check.count
      ? " · " + prior.count + " → " + check.count + " items" : " · contents changed"));
  }
  if (missing.length) return { comparison: "Search criteria changed since the last verified check", changes };
  return { comparison: changes.length ? "Changed since the last verified check" : "No change in verified checks", changes };
}

// The same comparison for a task that was not asked to watch for changes.
// Reading different pages each day, or one page of a long list, is how such
// a task works: the report stands, and only the comparison says what it could
// not cover (soft). A source that failed is still a gap in the report, as is
// one that was there before and is gone.
export function compareLeniently(previous, observed) {
  const { failed, gap, gone, fresh, open } = observed.lenient;
  const before = new Set(previous?.checks.map(check => observed.aliases?.get(check.key) ?? check.key));
  if (failed || gone.some(key => before.has(key))) return { problem: failed ?? STEP_PROBLEM };
  const compared = compareChecks(previous, { checks: observed.checks, aliases: observed.aliases });
  if (!gap && !compared.missed) return compared;
  // The next run compares with what this one read. A source it could only
  // read in part keeps its last complete reading.
  const kept = previous?.checks.filter(check => open.includes(observed.aliases?.get(check.key) ?? check.key)) ?? [];
  return { problem: gap ?? compared.problem, soft: true, fresh, changes: compared.changes ?? [],
    baseline: [...observed.checks, ...kept].slice(0, MAX_CHECKS) };
}
