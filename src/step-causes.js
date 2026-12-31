// Why a run's steps left it incomplete, from the results the host saw. Each
// failed step is one entry until the same thing succeeds: a page, item or
// file that was read after all, in whichever way, is not the cause. The keys
// that match them hold addresses, paths and arguments, so they stay in this
// run's memory. Only the checked causes (src/run-causes.js) leave it.
import { resolve } from "node:path";
import { browserOperationEffect } from "./browser/operations.js";
import { isGraphBatch, parseGraphPath, batchRequests } from "./graph/policy.js";
import { resolveAbsPath } from "./paths.js";
import { isKnownCause, isSignInCause, runAccounts, runCauses, OTHER_CAUSE } from "./run-causes.js";
import { asksForSignIn, SHORT_PAGE_TEXT } from "./sign-in-page.js";
import { unavailableSource } from "./source-coverage.js";
import { isToolFailure, toolOperationKey } from "./tool-results.js";

const MAX_FAILURES = 100;
const MAX_TABS = 50;
const FILE_TOOLS = new Set(["read_file", "file_info", "list_files", "find_files", "search_files", "extract_document"]);
const APP_REASONS = { unconfigured: "sign_in_needed", expired: "sign_in_expired", permissions: "access_denied", disabled: "access_denied",
  missing: "not_found", timeout: "timed_out" };
const STATUSES = { 401: "sign_in_needed", 403: "access_denied", 404: "not_found", 408: "timed_out", 410: "not_found", 504: "timed_out" };

// The browser holds the page until the user signs in or chooses a certificate.
const asksUserInBrowser = (result) => Boolean(result.certificate_request || result.sign_in_request);

function failureCause(name, result) {
  if (result.approval_status || result.denied) return "blocked";
  if (isKnownCause(result.failure)) return result.failure;
  if (result.sign_in_expired) return "sign_in_expired";
  if (result.sign_in_required || asksUserInBrowser(result)) return "sign_in_needed";
  if (result.missing_permission) return "access_denied";
  if (name === "app_read" && Object.hasOwn(APP_REASONS, result.reason)) return APP_REASONS[result.reason];
  const status = result.http_status ?? result.status;
  if (status === 401 && name === "graph_request") return "sign_in_expired";
  if (Object.hasOwn(STATUSES, status)) return STATUSES[status];
  if (result.timed_out || result.timeout) return "timed_out";
  return OTHER_CAUSE;
}

const failedStep = (tool, result) => isToolFailure(result, tool) || unavailableSource(result);

// The text of the whole page a browser step returned: its length, or null
// when it returned none, or only a part of it.
function pageTextLength({ operation, ref, query } = {}, result) {
  if (operation === "read") return !ref && !result.offset && Number.isInteger(result.total_chars) ? result.total_chars : null;
  const outline = operation === "snapshot" ? result : result.page;
  return typeof outline?.content === "string" && !query && !outline.offset && outline.next_offset === undefined ? outline.content.length : null;
}

// Only an opened address says which page was asked for. A link or a button
// may lead to a page about sign-ins, so there its text has to say.
function showsSignIn({ name, args = {} }, result) {
  if (name === "web_fetch") return asksForSignIn({ requestedUrl: args.url, finalUrl: result.final_url });
  if (name !== "browser") return false;
  const length = pageTextLength(args, result);
  return asksForSignIn({ requestedUrl: args.url ?? result.url, finalUrl: result.url, short: length !== null && length < SHORT_PAGE_TEXT });
}

// The cause of one result, or null when the step did what it was asked. A
// page that asks for a sign-in was delivered, but not the one asked for.
function causeOf(tool, result) {
  if (failedStep(tool, result)) {
    const cause = failureCause(tool.name, result);
    return cause === OTHER_CAUSE && showsSignIn(tool, result) ? "sign_in_needed" : cause;
  }
  if (isKnownCause(result.failure)) return result.failure;
  return asksUserInBrowser(result) || showsSignIn(tool, result) ? "sign_in_needed" : null;
}

// Someone or a rule said no to this very action.
const isRefusal = result => Boolean(result.approval_status || result.denied);

const SCRIPT = /\.(?:ps1|cmd|bat|sh|py|m?js|cjs|rb|pl)$/;
const INTERPRETER = /^(?:cmd|powershell|pwsh|(?:ba|z|da)?sh|py|python[\d.]*|node|ruby|perl)(?:\.exe)?$/;

// What a command runs: its program, or the script an interpreter was given.
// A line of several commands, or one that names neither, is only itself.
function commandKey(command) {
  const text = command.trim().replace(/^&\s*/, "").replace(/\d?>&\d/g, "");
  const [program, ...rest] = (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(word => word.replace(/^["']|["']$/g, "").split(/[\\/]/).at(-1).toLowerCase());
  const runs = !program || /[\n;|&]/.test(text) ? null : INTERPRETER.test(program) ? rest.find(word => SCRIPT.test(word)) : program;
  return runs ? `runs:${runs}` : `command:${command.trim()}`;
}

// The whole path: a file of the same name in another folder is another file.
function fileKey(path) {
  const full = resolve(resolveAbsPath(path));
  return `file:${process.platform === "linux" ? full : full.toLowerCase()}`;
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
  const working = new Set(); // the accounts whose latest step had a usable sign-in
  const tabs = new Map(); // tab -> { asked, now }: the page last asked for in it, and the one it shows

  function settle(keys, account) {
    for (const key of keys) failures.delete(key);
    if (!account) return;
    working.add(account);
    for (const [key, failure] of failures) if (failure.account === account && isSignInCause(failure.cause)) failures.delete(key);
  }

  // keys: every name the step's item goes by; the first one names a failure.
  // A refusal goes by the exact action instead, and only that action settles
  // it: reading an item does not make the change that was refused.
  function note(cause, keys, { action, refused, ...target }) {
    const refusal = `refused:${action}`;
    if (!cause) return settle([...keys, refusal], target.account);
    if (isSignInCause(cause)) working.delete(target.account);
    const key = refused ? refusal : keys[0];
    failures.delete(key);
    if (failures.size < MAX_FAILURES) failures.set(key, { ...target, cause });
  }

  function graphStep(tool, result, target) {
    target = { ...target, account: "microsoft" };
    let path;
    try { path = parseGraphPath(tool.args.path, { version: tool.args.version }); } catch { return note(causeOf(tool, result), [target.action], target); }
    const item = (method, segments) => `graph:${String(method ?? "GET").toUpperCase()}:${segments.join("/").toLowerCase()}`;
    const responses = result.data?.responses;
    if (!isGraphBatch(path.segments) || !Array.isArray(responses)) return note(causeOf(tool, result), [item(tool.args.method, path.segments)], target);
    for (const request of batchRequests(tool.args.body)) {
      const row = responses.find(response => String(response?.id).toLowerCase() === request.id.toLowerCase());
      const { segments } = parseGraphPath(request.url, { relativeOnly: true, version: path.version });
      note(causeOf(tool, { status: row?.status ?? 0 }), [item(request.method, segments)], target);
    }
  }

  function browserStep(tool, result, { action, refused, ...target }) {
    const { operation, tab = result.tab, url } = tool.args ?? {};
    const asked = address(url), now = address(result.url);
    const known = tabs.get(tab);
    // A ref or a point is a control of the page it was on.
    action += `@${known?.now?.page}`;
    // After a redirect to a sign-in page, the site is still the one asked for.
    const page = asked ?? known?.asked ?? now;
    if (tab && !refused) {
      tabs.delete(tab);
      tabs.set(tab, { asked: page, now: now ?? known?.now });
      if (tabs.size > MAX_TABS) tabs.delete(tabs.keys().next().value);
    }
    if (refused) return note("blocked", [], { ...target, action, refused });
    target = { ...target, action, site: page?.site };
    const cause = causeOf(tool, result);
    const step = `tab:${tab}:${browserOperationEffect(operation)}`;
    if (!cause) return note(null, [step, asked?.page, now?.page].filter(Boolean), target);
    note(cause, [(asked || isSignInCause(cause)) && page ? page.page : step], target);
  }

  function step(tool, result) {
    const { name, args = {} } = tool;
    const target = { tool: name, action: toolOperationKey(tool), refused: isRefusal(result) };
    if (name === "graph_request") return graphStep(tool, result, target);
    if (name === "browser") return browserStep(tool, result, target);
    if (name === "app_read") {
      return note(causeOf(tool, result), [`app:${args.app}:${args.action}:${args.id ?? ""}`], { ...target, account: runAccounts([args.app])[0] });
    }
    if (name === "web_fetch") {
      const page = address(args.url), final = address(result.final_url);
      return note(causeOf(tool, result), [page?.page, final?.page, target.action].filter(Boolean), { ...target, ...(!target.refused && { site: page?.site }) });
    }
    // The same file may be read by another tool.
    const path = FILE_TOOLS.has(name) && (args.path || result.path);
    const key = typeof path === "string" && path ? fileKey(path)
      : name === "run_shell" && typeof args.command === "string" ? commandKey(args.command) : target.action;
    return note(causeOf(tool, result), [key], target);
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
    working: () => [...working],
  };
}
