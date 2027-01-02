// Why a scheduled run was incomplete. The causes are this fixed list. They
// are set from fields the tools return (src/step-causes.js), never from the
// model's text or an error message, and name no more than an account, a
// site's host or a built-in tool: never page content, arguments or paths.
// Pure: the renderer imports it too. A cause this version does not know
// shows the general text.
import { APP_INFO } from "./apps/directory.js";
import { REVIEW_KINDS } from "./run-review-facts.js";

const LABELS = Object.freeze({
  sign_in_needed: "Sign-in needed", sign_in_expired: "Sign-in expired", access_denied: "Access denied",
  not_found: "Not found", timed_out: "Timed out", network: "Network unavailable",
  blocked: "Blocked by approval or policy", page_changed: "Page changed",
  needs_user: "Needs you",
});
export const OTHER_CAUSE = "other";
export const GENERAL_CAUSE_TEXT = "A step failed or returned incomplete information.";
const MAX_CAUSES = 4;
const MAX_ACCOUNTS = 16;

const { other: _other, ...actions } = REVIEW_KINDS;
const TOOLS = Object.freeze({
  ...actions, read_file: "File", file_info: "File details", list_files: "Folder", find_files: "File search",
  search_files: "Text search", extract_document: "Document", read_document_excerpt: "Document", read_scanned_pages: "Document",
  web_search: "Web search", web_fetch: "Web page", app_read: "Connected app", delegate_task: "Subagent",
});
// Host names and IP addresses only, with odd characters escaped and the port
// of a sign-in prompt (src/browser/http-sign-in.js): no sign-in, path or query.
export const HOST = /^(?=.{1,262}$)(?:(?:[a-z0-9_.-]|%[0-9A-F]{2})+|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?$/;

export const isKnownCause = value => typeof value === "string" && Object.hasOwn(LABELS, value);
export const isSignInCause = value => value === "sign_in_needed" || value === "sign_in_expired";
// What only the user can settle: a sign-in, or a step on a site (a check that
// a person is there, a review) that Gizmo handed over.
export const isUserCause = value => isSignInCause(value) || value === "needs_user";
const isAccount = id => typeof id === "string" && (id === "microsoft" || Object.hasOwn(APP_INFO, id));
export const accountName = id => id === "microsoft" ? "Microsoft 365" : APP_INFO[id]?.name;

// A site as texts name it. proxy: it is the network's proxy that asks.
export const siteName = ({ site, proxy }) => proxy ? `the proxy ${site}` : site;

// One cause with what it concerns: { cause, account? | site?, proxy? | tool? }.
function causeOf(value) {
  if (!isKnownCause(value?.cause)) return { cause: OTHER_CAUSE };
  const { cause, account, site, proxy, tool } = value;
  if (isAccount(account)) return { cause, account };
  if (typeof site === "string" && HOST.test(site)) return { cause, site, ...(proxy === true && { proxy }) };
  if (typeof tool === "string" && Object.hasOwn(TOOLS, tool)) return { cause, tool };
  return { cause };
}

// The causes of a saved record or of a run's steps, checked. Two that read
// alike, from tools the report calls the same, are one. "other" says nothing
// beside a cause that is known.
export function runCauses(value) {
  if (!Array.isArray(value)) return [];
  const causes = new Map();
  for (const item of value.map(causeOf)) if (!causes.has(causeText(item))) causes.set(causeText(item), item);
  const known = [...causes.values()].filter(item => item.cause !== OTHER_CAUSE);
  return known.length ? known.slice(0, MAX_CAUSES) : [...causes.values()].slice(0, 1);
}

// The accounts a run read from, by their fixed ids.
export function runAccounts(value) {
  return Array.isArray(value) ? [...new Set(value.filter(isAccount))].slice(0, MAX_ACCOUNTS) : [];
}

// Runs with an equal key stopped for the same reasons; "" when none is known.
export function causesKey(value) {
  return runCauses(value).filter(item => item.cause !== OTHER_CAUSE).map(causeText).sort().join("|");
}

export function causeText({ cause, account, site, proxy, tool }) {
  if (!isKnownCause(cause)) return GENERAL_CAUSE_TEXT;
  const target = accountName(account) ?? siteName({ site, proxy }) ?? TOOLS[tool];
  return LABELS[cause] + (target ? `: ${target}` : "");
}

// The accounts whose sign-in stopped working during a run, which only the user can settle.
export const expiredSignIns = value => runCauses(value).filter(({ cause, account }) => cause === "sign_in_expired" && account);

export const causesText = value => runCauses(value).map(causeText).join(". ").replace(/([^.])$/, "$1.");

// The causes a report's page still has to say: not one its outcome already
// is, nor the general text beside errors or a report that explains itself.
export function shownCauses(run) {
  return runCauses(run.causes).filter(item => {
    const text = causeText(item);
    return item.cause === OTHER_CAUSE ? !run.errors?.length && !run.report?.trim() : text !== run.outcome;
  });
}

// A report that opens with its causes (src/task-continuity.js) need not
// repeat them under the page's own list.
export function reportWithoutCauses({ causes, report }) {
  const lead = `${causesText(causes)}\n\n`;
  return causesKey(causes) && report?.startsWith(lead) ? report.slice(lead.length) : report;
}

// What the user can do about a cause: { label, tab } opens a Settings
// section, { hint } says it. null: nothing to offer.
export function causeStep({ cause, account, site }) {
  if (isSignInCause(cause)) return account ? { label: "Sign in", tab: "connections" }
    : site ? { hint: "Sign in to it in this bot’s Browser panel before the next run." } : null;
  if (cause === "needs_user") return site ? { hint: "Do what it asks in this bot’s Browser panel before the next run." } : null;
  if (cause === "access_denied" && account) return { label: "Check access", tab: "connections" };
  // A site is named only for an address web_fetch never reads. A refused step names its tool.
  if (cause === "blocked") return site ? { hint: "Web reads cover only public addresses. No setting changes this." } : { label: "Check permissions", tab: "permissions" };
  return null;
}

// --- The field a tool sets ----------------------------------------------------

const NOT_FOUND = new Set(["ENOENT", "ENOTDIR"]);
const DENIED = new Set(["EACCES", "EPERM"]);
const TIMED_OUT = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const NETWORK = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "EPIPE", "UND_ERR_SOCKET"]);

// { failure } for a result whose tool caught this error, from the error's
// code alone; {} when the code says nothing.
export function failureField(error) {
  if (error?.name === "TimeoutError") return { failure: "timed_out" };
  const code = error?.code ?? error?.cause?.code;
  const failure = NOT_FOUND.has(code) ? "not_found" : DENIED.has(code) ? "access_denied"
    : TIMED_OUT.has(code) ? "timed_out" : NETWORK.has(code) ? "network" : null;
  return failure ? { failure } : {};
}
