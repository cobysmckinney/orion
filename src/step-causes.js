// Why a run's steps left it incomplete, from the results the host saw. Each
// failed step is one entry until the same thing succeeds: a page, item or
// file that was read after all, in whichever way, is not the cause. The keys
// that match them hold addresses, paths and arguments, so they stay in this
// run's memory. Only the checked causes (src/run-causes.js) leave it.
import { resolve } from "node:path";
import { browserOperationEffect } from "./browser/operations.js";
import { isGraphBatch, parseGraphPath, batchRequests } from "./graph/policy.js";
import { resolveAbsPath } from "./paths.js";
import { isKnownCause, isSignInCause, isUserCause, runAccounts, runCauses, OTHER_CAUSE } from "./run-causes.js";
import { asksForSignIn, hasSignInField, hasSignInPath, looksLikeSignIn, BARE_PAGE_TEXT, SHORT_PAGE_TEXT } from "./sign-in-page.js";
import { unavailableSource } from "./source-coverage.js";
import { isToolFailure, toolOperationKey } from "./tool-results.js";

const MAX_FAILURES = 100;
const MAX_TABS = 50;
const FILE_TOOLS = new Set(["read_file", "file_info", "list_files", "find_files", "search_files", "extract_document", "read_scanned_pages"]);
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
  if (result.needs_user) return "needs_user";
  if (result.missing_permission) return "access_denied";
  if (name === "app_read" && Object.hasOwn(APP_REASONS, result.reason)) return APP_REASONS[result.reason];
  const status = result.http_status ?? result.status;
  if (status === 401 && name === "graph_request") return "sign_in_expired";
  if (Object.hasOwn(STATUSES, status)) return STATUSES[status];
  if (result.timed_out || result.timeout) return "timed_out";
  return OTHER_CAUSE;
}

const failedStep = (tool, result) => isToolFailure(result, tool) || unavailableSource(result);

// Whether the whole page a browser step returned has next to nothing on it,
// or little more than the field a password goes in. False when the step
// returned no page, or only a part of it.
function isBarePage({ operation, ref, query } = {}, result) {
  if (operation === "read") return !ref && !result.offset && Number.isInteger(result.total_chars) && result.total_chars < BARE_PAGE_TEXT;
  const outline = operation === "snapshot" ? result : result.page;
  if (typeof outline?.content !== "string" || query || outline.offset || outline.next_offset !== undefined) return false;
  return outline.content.length < (hasSignInField(outline.content) ? SHORT_PAGE_TEXT : BARE_PAGE_TEXT);
}

// Only an opened address says which page was asked for. A link or a button
// may lead to a page about sign-ins, so there its text has to say.
function showsSignIn({ name, args = {} }, result) {
  if (name === "web_fetch") return asksForSignIn({ requestedUrl: args.url, finalUrl: result.final_url });
  if (name !== "browser") return false;
  return asksForSignIn({ requestedUrl: args.url ?? result.url, finalUrl: result.url, short: isBarePage(args, result) });
}

// The cause of one result, or null when the step did what it was asked. A
// page that asks for a sign-in was delivered, but not the one asked for.
function causeOf(tool, result) {
  if (failedStep(tool, result) || asksUserInBrowser(result)) {
    const cause = failureCause(tool.name, result);
    return cause === OTHER_CAUSE && showsSignIn(tool, result) ? "sign_in_needed" : cause;
  }
  if (isKnownCause(result.failure)) return result.failure;
  return showsSignIn(tool, result) ? "sign_in_needed" : null;
}

// Whether the browser stopped at a sign-in or a step only the user can do.
export function stopsForUser(tool, result) {
  try { return tool.name === "browser" && Boolean(result) && isUserCause(causeOf(tool, result)); } catch { return false; }
}

// Someone or a rule said no to this very action.
const isRefusal = result => Boolean(result.approval_status || result.denied);

const SCRIPT = /\.(?:ps1|cmd|bat|sh|py|m?js|cjs|rb|pl)$/i;
const INTERPRETER = /^(?:cmd|powershell|pwsh|(?:ba|z|da)?sh|py|python[\d.]*|node|ruby|perl)(?:\.exe)?$/i;

const WINDOWS_NAME = /\\|^[a-z]:|\.(?:ps1|cmd|bat|exe)$/i;

// A word of a command as a name: whole, as the same name in another folder is
// another program. Upper and lower case differ only on Linux.
function commandName(word) {
  const name = word.replaceAll("\\", "/").replace(/^(?:\.\/+)+/, "");
  return process.platform === "linux" && !WINDOWS_NAME.test(word) ? name : name.toLowerCase();
}

// What a command runs: its program, or the script an interpreter was given.
// A line of several commands, or one that names neither, is only itself.
function commandKey({ command, cwd }) {
  const text = command.trim().replace(/^&\s*/, "").replace(/\d?>&\d/g, "");
  const [program, ...rest] = (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(word => commandName(word.replace(/^["']|["']$/g, "")));
  const runs = !program || /[\n;|&]/.test(text) ? null : INTERPRETER.test(program.split("/").at(-1)) ? rest.find(word => SCRIPT.test(word)) : program;
  if (!runs) return `command:${command.trim()}`;
  // A script named without its folder is the one in the folder it ran in.
  const folder = SCRIPT.test(runs) && !/^(?:\/|~|[a-z]:)/i.test(runs) && typeof cwd === "string" ? fileKey(cwd) : "";
  return `runs:${folder}:${runs}`;
}

// The whole path: a file of the same name in another folder is another file.
function fileKey(path) {
  const full = resolve(resolveAbsPath(path));
  return `file:${process.platform === "linux" ? full : full.toLowerCase()}`;
}

function address(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? { site: url.hostname, origin: url.origin, page: `page:${url.host}${url.pathname}${url.search}`, signIn: looksLikeSignIn(value) } : null;
  } catch { return null; }
}

// The page a tab is on for: the one last asked for, also while it shows the
// sign-in page it was sent to. A step that led to another site moves it there.
function pageFor(asked, now, known, needsUser) {
  const shown = now ?? known?.now;
  const moved = now && known?.now && now.site !== known.now.site && !now.signIn;
  const page = asked ?? (moved ? now : known?.asked) ?? now;
  // The tab went on by itself since its last step, and stands on this site.
  const stopped = needsUser?.site ? address(`https://${needsUser.site}`) : null;
  return stopped && stopped.site !== shown?.site && !stopped.signIn ? stopped : page;
}

// Who asks for a name and password through the browser itself (#1606): it may
// be a proxy, or another site than the page's. page: that page's host.
function promptAsker({ sign_in_request: request }, page) {
  if (!request) return null;
  const origin = address(request.origin)?.origin, site = request.proxy ?? request.site;
  return { site, ...(request.proxy && { proxy: true }), ...(origin && { origin }), ...(page && page.site !== site && { page: page.site }) };
}

// The sites a page that asks for nothing shows to be open to the run. One
// whose address looks like a sign-in's counts when it is the site asked for,
// as accounts.example.com with its invoices.
const reachedSites = (page, now, url) => !now.signIn ? [page, now] : page.site === now.site && !hasSignInPath(url) ? [now] : [];

export function observeCauses({ clock = Date.now } = {}) {
  const failures = new Map(); // what was tried -> { cause, tool, account?, site? }
  const accounts = new Set();
  const working = new Map(); // account -> when (ms) its latest step had a usable sign-in
  const sites = new Map(); // site -> when (ms) the browser last showed a page of it that asks for no sign-in
  const tabs = new Map(); // tab -> { asked, now }: the page last asked for in it, and the one it shows

  function settle(keys, account) {
    for (const key of keys) failures.delete(key);
    if (!account) return;
    working.set(account, clock());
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
    const page = pageFor(asked, now, known, result.needs_user);
    if (tab && !refused) {
      tabs.delete(tab);
      tabs.set(tab, { asked: page, now: now ?? known?.now });
      if (tabs.size > MAX_TABS) tabs.delete(tabs.keys().next().value);
    }
    if (refused) return note("blocked", [], { ...target, action, refused });
    target = { ...target, action, site: page?.site, origin: page?.origin, ...promptAsker(result, page) };
    let cause = causeOf(tool, result);
    // Handed over while it asks for a sign-in, that is what the user has to do.
    if (cause === "needs_user" && ((now ?? known?.now)?.signIn || isSignInCause(failures.get(page?.page)?.cause))) cause = "sign_in_needed";
    if (isUserCause(cause)) sites.delete(page?.site);
    else if (!cause && now) for (const { site } of reachedSites(page, now, result.url)) sites.set(site, clock());
    const step = `tab:${tab}:${browserOperationEffect(operation)}`;
    if (!cause) return note(null, [step, asked?.page, now?.page].filter(Boolean), target);
    note(cause, [(asked || isUserCause(cause)) && page ? page.page : step], target);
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
      : name === "run_shell" && typeof args.command === "string" ? commandKey(args) : target.action;
    return note(causeOf(tool, result), [key], target);
  }

  return {
    observe(tool, result) {
      if (!tool?.name || !result || typeof result !== "object") return;
      for (const id of runAccounts([tool.name === "graph_request" ? "microsoft" : tool.name === "app_read" ? tool.args?.app : null])) accounts.add(id);
      // A malformed call still goes through the normal tool error path.
      try { step(tool, result); } catch { /* nothing to name */ }
    },
    causes: () => runCauses([...failures.values()].sort((a, b) => isUserCause(b.cause) - isUserCause(a.cause))),
    accounts: () => [...accounts],
    working: () => new Map(working),
    sites: () => new Map(sites),
    // The site in Gizmo's browser where only the user can go on: the cause,
    // its host, and its address without a path or query. proxy: it is the
    // network's proxy, and the address one behind it. page: the host of the
    // page that needs it, if another. Null when none is left.
    stop() {
      const stop = [...failures.values()].find(({ tool, cause, site, origin }) => tool === "browser" && isUserCause(cause) && site && origin);
      if (!stop) return null;
      const { cause, site, origin, proxy, page } = stop;
      return { cause, site, origin, ...(proxy && { proxy }), ...(page && { page }) };
    },
  };
}
