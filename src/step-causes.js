// Why a run's steps left it incomplete, from the results the host saw. Each
// failed step is one entry until the same thing succeeds: a page, item or
// file that was read after all, in whichever way, is not the cause. The keys
// that match them hold addresses and file names, so they stay in this run's
// memory. Only the checked causes (src/run-causes.js) leave it.
import { basename } from "node:path";
import { browserOperationEffect } from "./browser/operations.js";
import { isGraphBatch, parseGraphPath, batchRequests } from "./graph/policy.js";
import { isKnownCause, isSignInCause, runAccounts, runCauses, OTHER_CAUSE } from "./run-causes.js";
import { looksLikeSignIn } from "./sign-in-page.js";
import { unavailableSource } from "./source-coverage.js";
import { isToolFailure, toolOperationKey } from "./tool-results.js";

const MAX_FAILURES = 100;
const MAX_TABS = 50;
const FILE_TOOLS = new Set(["read_file", "file_info", "list_files", "find_files", "search_files", "extract_document"]);
const APP_REASONS = { unconfigured: "sign_in_needed", expired: "sign_in_expired", permissions: "access_denied", disabled: "access_denied",
  missing: "not_found", timeout: "timed_out" };
const STATUSES = { 401: "sign_in_needed", 403: "access_denied", 404: "not_found", 408: "timed_out", 410: "not_found", 504: "timed_out" };

function failureCause(name, result) {
  if (result.approval_status || result.denied) return "blocked";
  if (isKnownCause(result.failure)) return result.failure;
  if (result.sign_in_expired) return "sign_in_expired";
  if (result.sign_in_required || result.certificate_request) return "sign_in_needed";
  if (result.missing_permission) return "access_denied";
  if (name === "app_read" && Object.hasOwn(APP_REASONS, result.reason)) return APP_REASONS[result.reason];
  const status = result.http_status ?? result.status;
  if (status === 401 && name === "graph_request") return "sign_in_expired";
  if (Object.hasOwn(STATUSES, status)) return STATUSES[status];
  if (result.timed_out || result.timeout) return "timed_out";
  return OTHER_CAUSE;
}

const failedStep = (tool, result) => isToolFailure(result, tool) || unavailableSource(result);

// The cause of one result, or null when the step did what it was asked. A
// page that asks for a sign-in was delivered, but not the one asked for.
function causeOf(tool, result) {
  if (failedStep(tool, result)) {
    const cause = failureCause(tool.name, result);
    return cause === OTHER_CAUSE && looksLikeSignIn(result.url) ? "sign_in_needed" : cause;
  }
  if (isKnownCause(result.failure)) return result.failure;
  if (result.certificate_request || (tool.name === "browser" && looksLikeSignIn(result.url))) return "sign_in_needed";
  return null;
}

function address(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? { site: url.hostname, page: `page:${url.host}${url.pathname}${url.search}` } : null;
  } catch { return null; }
}

export function observeCauses() {
  const failures = new Map(); // what was tried -> { cause, tool, account?, site? }
  const accounts = new Set();
  const tabs = new Map(); // tab -> the address last asked for in it

  function settle(keys, { tool, account, site }) {
    for (const key of keys) failures.delete(key);
    for (const [key, failure] of failures) {
      const same = failure.tool === tool && failure.account === account && failure.site === site;
      // Nothing ties a command, or a failure without a known cause, to one
      // item: a later success of the same kind is taken as another way.
      if ((same && (failure.cause === OTHER_CAUSE || (tool === "run_shell" && failure.cause !== "blocked"))) ||
          (account && failure.account === account && isSignInCause(failure.cause))) failures.delete(key);
    }
  }

  // keys: every name the step's item goes by; the first one names a failure.
  function note(cause, keys, target) {
    if (!cause) return settle(keys, target);
    failures.delete(keys[0]);
    if (failures.size < MAX_FAILURES) failures.set(keys[0], { ...target, cause });
  }

  function graphStep(tool, result) {
    const target = { tool: tool.name, account: "microsoft" };
    let path;
    try { path = parseGraphPath(tool.args.path, { version: tool.args.version }); } catch { return note(causeOf(tool, result), [toolOperationKey(tool)], target); }
    const item = segments => `graph:${segments.join("/").toLowerCase()}`;
    const responses = result.data?.responses;
    if (!isGraphBatch(path.segments) || !Array.isArray(responses)) return note(causeOf(tool, result), [item(path.segments)], target);
    for (const request of batchRequests(tool.args.body)) {
      const row = responses.find(response => String(response?.id).toLowerCase() === request.id.toLowerCase());
      const { segments } = parseGraphPath(request.url, { relativeOnly: true, version: path.version });
      note(causeOf(tool, { status: row?.status ?? 0 }), [item(segments)], target);
    }
  }

  function browserStep(tool, result) {
    const { operation, tab = result.tab, url } = tool.args ?? {};
    const asked = address(url);
    if (asked && tab) {
      tabs.delete(tab);
      tabs.set(tab, asked);
      if (tabs.size > MAX_TABS) tabs.delete(tabs.keys().next().value);
    }
    // After a redirect to a sign-in page, the site is still the one asked for.
    const now = address(result.url);
    const page = asked ?? tabs.get(tab) ?? now;
    const target = { tool: tool.name, site: page?.site };
    const cause = causeOf(tool, result);
    const step = `tab:${tab}:${browserOperationEffect(operation)}`;
    if (!cause) return note(null, [step, asked?.page, now?.page].filter(Boolean), target);
    note(cause, [(asked || isSignInCause(cause)) && page ? page.page : step], target);
  }

  function step(tool, result) {
    const { name, args = {} } = tool;
    if (name === "graph_request") return graphStep(tool, result);
    if (name === "browser") return browserStep(tool, result);
    if (name === "app_read") {
      return note(causeOf(tool, result), [`app:${args.app}:${args.action}:${args.id ?? ""}`], { tool: name, account: runAccounts([args.app])[0] });
    }
    if (name === "web_fetch") {
      const page = address(args.url), final = address(result.final_url);
      return note(causeOf(tool, result), [page?.page, final?.page, toolOperationKey(tool)].filter(Boolean), { tool: name, site: page?.site });
    }
    // The same file may be found under another folder, or by another tool.
    const path = FILE_TOOLS.has(name) && (args.path || result.path);
    const key = typeof path === "string" && path ? `file:${basename(path).toLowerCase()}` : toolOperationKey(tool);
    return note(causeOf(tool, result), [key], { tool: name });
  }

  return {
    observe(tool, result) {
      if (!tool?.name || !result || typeof result !== "object") return;
      for (const id of runAccounts([tool.name === "graph_request" ? "microsoft" : tool.name === "app_read" ? tool.args?.app : null])) accounts.add(id);
      // A malformed call still goes through the normal tool error path.
      try { step(tool, result); } catch { /* nothing to name */ }
    },
    causes: () => runCauses([...failures.values()].sort((a, b) => isSignInCause(b.cause) - isSignInCause(a.cause))),
    accounts: () => [...accounts],
  };
}
