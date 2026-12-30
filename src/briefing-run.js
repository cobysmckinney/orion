// Source coverage comes from completed tools on this run, never the report,
// the conversation, or a helper's account of what it did. Keep only status
// and time in the summary. A successful empty list is a real check.
import { sharedGraphConnection } from "./graph/connection.js";
import { cloudNamed } from "./graph/clouds.js";
import { graphPageFilter } from "./graph/briefing-links.js";
import { ownerOf } from "./bot-tasks.js";
import { MAIN_BOT_IDENTITY } from "./bot-mentions.js";
import { lacksPermission, requiredPermission } from "./graph/permissions.js";
import { appService } from "./apps/index.js";
import { googleRetryReason } from "./apps/google-oauth.js";
import { RUN_ONCE_LABEL } from "./approval-wording.js";
import { batchRequests, isGraphBatch, normalizeMethod, parseGraphPath } from "./graph/policy.js";
import { MAIL_ONLY, requiredBriefSources } from "./daily-brief.js";
import { fingerprint } from "./task-observations.js";

const sources = { mail: "Mail", calendar: "Calendar" };
const success = status => Number.isInteger(status) && status >= 200 && status < 300;

// Only the signed-in user's mailbox can count toward the selected checks.
function ownPath(segments, username) {
  const [owner, user] = segments;
  const root = owner.toLowerCase();
  const me = root === "me" ? 1 : root === "users" && username && user?.toLowerCase() === username.toLowerCase() ? 2 : 0;
  return me ? segments.slice(me).join("/") : "";
}

// Folder metadata and a single old message or event are not collections.
function collection(segments, username) {
  const path = ownPath(segments, username);
  if (/^(?:mailFolders\/[^/]+\/(?:childFolders\/[^/]+\/)*)?messages(?:\/delta)?$/i.test(path)) return "mail";
  if (/^(?:calendar\/|(?:calendarGroups\/[^/]+\/)?calendars\/[^/]+\/)?(?:events|calendarView)(?:\/delta)?$/i.test(path)) return "calendar";
  return null;
}

// For a mail-only check, keep both direct requests and every member of a
// batch in the selected mailbox. A detail read can inform the summary but
// only a collection counts toward coverage. Don't expand related events.
function mailRequest(args, username) {
  function mail(path, query) {
    const keys = [...new URLSearchParams(path.search).keys(), ...Object.keys(query ?? {})];
    return !keys.some(key => /^\$?expand$/i.test(key)) &&
      /^(?:mailFolders\/[^/]+\/(?:childFolders\/[^/]+\/)*)?messages(?:\/[^/]+)?$/i.test(ownPath(path.segments, username));
  }
  try {
    const path = parseGraphPath(args.path, { version: args.version });
    const method = normalizeMethod(args.method);
    if (!isGraphBatch(path.segments)) return method === "GET" && mail(path, args.query);
    return method === "POST" && batchRequests(args.body).every(request => normalizeMethod(request.method) === "GET" &&
      mail(parseGraphPath(request.url, { relativeOnly: true, version: path.version })));
  } catch { return false; }
}

// Graph accepts the query in the URL, in a separate object or both. Keep
// opaque cursors in memory only and distinguish versions, filters and folders.
function pageKey({ version, segments, search }, query, root = false) {
  const params = new URLSearchParams(search);
  for (const [name, value] of Object.entries(query ?? {})) params.append(name, value);
  // Changing page size restarts the same search. A continuation must
  // still match every parameter of the link Graph actually returned.
  if (root) params.delete("$top");
  params.sort();
  return JSON.stringify([version, segments, params.toString()]);
}

// Tell the task observer which failures the page checks already account
// for. They can be resolved by a later GET of that exact page. Everything
// else (for example a failed Drive read) still needs its own review.
function graphReads(args, result, check) {
  const path = parseGraphPath(args.path, { version: args.version });
  const method = normalizeMethod(args.method);
  if (!isGraphBatch(path.segments)) {
    if (method === "GET" && check(path, args.query, result)) return new Set([result]);
    return;
  }
  if (method !== "POST") return;
  // Graph can reorder replies. An outer 200 may hide a failed, duplicated
  // or missing subresponse. Don't lose the other successful checks.
  const responses = result?.data?.responses;
  const usable = success(result?.status) && !result.truncated && Array.isArray(responses);
  const requests = batchRequests(args.body);
  const tracked = new Set();
  const byId = new Map();
  const expected = new Set(requests.map(request => request.id.toLowerCase()));
  let covered = usable;
  for (const entry of usable ? responses : []) {
    const id = typeof entry?.id === "string" ? entry.id.toLowerCase() : null;
    if (!expected.has(id) || byId.has(id)) {
      covered = false;
      byId.set(id, null);
    } else byId.set(id, entry);
  }
  let failed = false;
  for (const request of requests) {
    const entry = byId.get(request.id.toLowerCase());
    let pageFailed = false;
    if (normalizeMethod(request.method) === "GET") {
      const inner = parseGraphPath(request.url, { relativeOnly: true, version: path.version });
      pageFailed = check(inner, undefined, entry
        ? { status: entry.status, items: entry.body?.value, error: entry.body?.error, next_link: entry.body?.["@odata.nextLink"] }
        : { ...result, items: undefined });
    }
    if (pageFailed && entry) {
      tracked.add(entry);
      if (entry.body) tracked.add(entry.body);
    }
    if (!success(entry?.status)) {
      failed = true;
      if (!pageFailed) covered = false;
    }
  }
  // batchOutcome also sets an outer error on HTTP 200. Only defer that
  // error when all the failed requests are represented in coverage.
  if (failed && covered) tracked.add(result);
  return tracked;
}

function graphStatus(result) {
  if (result?.sign_in_expired || result?.status === 401) return { status: "unavailable", reason: "sign-in" };
  if (result?.sign_in_required) return { status: "unconfigured" };
  if (result?.missing_permission || result?.status === 403) return { status: "unavailable", reason: "permission" };
  if (!success(result?.status) || result.error || result.truncated || result.not_executed ||
      result.denied || !Array.isArray(result.items)) return { status: "unavailable" };
  return { status: "checked" };
}

const localTime = iso => new Date(iso).toLocaleString(undefined, {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});

const inAccounts = action => `${action} in Settings → Accounts, then choose ${RUN_ONCE_LABEL}.`;

function recoveryFor(checks) {
  if (checks.some(check => check.reason === "sign-in")) return "Sign in to Microsoft 365 again";
  if (checks.some(check => check.status === "unconfigured")) return "Sign in to Microsoft 365";
  const permissions = checks.filter(check => check.reason === "permission").map(check => sources[check.source]);
  return permissions.length ? `Check read access to ${permissions.join(" and ")}` : "Check Microsoft 365 access";
}

function coverageReport(checks, provider) {
  const partial = checks.some(check => check.status !== "checked");
  const summary = checks.map(({ source, status, at }) =>
    `${sources[source]} ${status}${at ? ` · ${localTime(at)}` : ""}`).join(". ");
  const recovery = !partial ? "" : checks.filter(c => c.status !== "checked").every(c => c.reason === "limit")
    ? " More results were available. Narrow the date range and run the brief again."
    : ` ${provider.recover(checks)}`;
  return { checks, partial, text: `${provider.name} · ${summary}.${recovery}` };
}

function microsoftSource(connection, mailOnly) {
  let status;
  try { status = connection(); }
  catch { status = { problem: true }; }
  const account = status?.account;
  // Only an exact link can extend a search. Remember advertised cursors
  // without the page size too, so a resized copy cannot become a second
  // search, even after the original query has been restarted.
  const chains = new Map();
  const cursors = new Set();
  const chainFor = key => [...chains.values()].find(chain => chain.keys.includes(key));
  const waitingFor = key => [...chains.values()].find(chain => chain.next === key);
  function missing(source) {
    if (status?.problem) return { status: "unavailable", reason: "sign-in" };
    if (status?.signedIn === false) return { status: "unconfigured" };
    const segments = ["me", source === "mail" ? "messages" : "calendarView"];
    return lacksPermission(account?.permissions, requiredPermission({ segments, effect: "read" }))
      ? { status: "unavailable", reason: "permission" } : { status: "not checked" };
  }
  const pages = graphPageFilter();
  function nextPage(response, path, source) {
    if (response.next_link == null) return;
    try {
      const next = parseGraphPath(response.next_link, { origin: cloudNamed(account?.cloud).graph, version: path.version });
      if (next.version === path.version && collection(next.segments, account?.username) === source) return next;
    } catch { /* an invalid next link leaves this page incomplete */ }
  }
  function discard(root, source, record) {
    const old = chains.get(root);
    if (!old) return;
    chains.delete(root);
    for (const key of old.keys) record(source, key, null);
  }
  function observePage(path, query, response, record) {
    const source = collection(path.segments, account?.username);
    if (!source) return;
    const key = pageKey(path, query);
    const check = graphStatus(response);
    const root = pageKey(path, query, true);
    const owner = waitingFor(key) ?? chainFor(key);
    const next = check.status === "checked" && nextPage(response, path, source);
    if (!owner && cursors.has(root)) {
      // Following links from that copy cannot add its tail either. A
      // fresh exact link from the real search still takes precedence.
      if (next) {
        const tail = pageKey(next, undefined, true);
        if (!chains.has(tail)) cursors.add(tail);
      }
      return check.status !== "checked";
    }
    const chain = owner ?? { keys: [] };
    if (chains.get(root) !== chain) discard(root, source, record);
    const index = chain.keys.indexOf(key);
    if (index !== -1) {
      for (const old of chain.keys.splice(index)) record(source, old, null);
    }
    if (!chain.keys.length) chains.set(root, chain);
    const parent = chain.keys.at(-1) ?? null;
    chain.next = null;
    chain.keys.push(key);
    chain.failed = check.status !== "checked";
    if (chain.failed) {
      record(source, key, check);
      return true;
    }
    if (parent) record(source, parent, check);
    if (response.next_link == null) return record(source, key, check, response.items, parent);
    record(source, key, { status: "partial", reason: "limit" }, response.items, parent);
    if (!next) return;
    const expected = pageKey(next);
    const cursor = pageKey(next, undefined, true);
    const earlier = chainFor(expected);
    // Never accept a cycle or take a continuation from another search.
    if (chains.get(cursor) === chain || waitingFor(expected) ||
        (earlier && (earlier === chain || earlier.keys[0] !== expected))) return;
    chain.next = expected;
    cursors.add(cursor);
    // An earlier standalone result is now obsolete. A failed standalone
    // request still needs an actual retry before it can be cleared.
    if (!chains.get(cursor)?.failed) discard(cursor, source, record);
  }
  return {
    name: "Microsoft 365", missing, recover: checks => inAccounts(recoveryFor(checks)), reportText: pages.reportText,
    accountKey: status?.signedIn && account?.username
      ? fingerprint(["microsoft", account.cloud, account.tenant, account.username]) : null,
    allows: args => !mailOnly || mailRequest(args, account?.username),
    instruction: "Load the graph tools. Check recent mail (including sent replies) with GET /me/messages" +
      (mailOnly ? "" : " and today's meetings with GET /me/calendarView for the local day") +
      ". Follow next_link until done or report missing pages.",
    observe(tool, result, record) {
      if (tool?.name !== "graph_request") return;
      pages.observe(result);
      return graphReads(tool.args, result, (path, query, response) => observePage(path, query, response, record));
    },
  };
}

const googleChecks = { mail: "gmail", calendar: "calendar" };
function googleRecovery(checks) {
  if (checks.some(check => check.status === "unconfigured")) return inAccounts("Connect Google Workspace");
  if (checks.some(check => check.reason === "disabled")) return inAccounts("Allow scheduled reads for Google Workspace");
  if (checks.some(check => check.reason === "invalid_client")) return inAccounts("Check the Desktop app client and reconnect Google Workspace");
  if (checks.some(check => check.reason === "sign-in")) return inAccounts("Reconnect Google Workspace");
  const missing = checks.filter(check => check.reason === "permission").map(check => check.source === "mail" ? "Gmail" : "Calendar");
  if (missing.length) return inAccounts(`Grant Google Workspace access to ${missing.join(" and ")}`);
  const retry = checks.map(check => googleRetryReason(check.reason)).find(Boolean);
  return retry ? `${retry} Wait a little, then choose ${RUN_ONCE_LABEL} to try again.` : inAccounts("Check Google Workspace access");
}

function googleSource(connection, owner, mailOnly) {
  let account;
  try { account = connection(); }
  catch { account = { problem: true }; }
  const available = account && !account.removing && (!account.botIds || account.botIds.includes(owner));
  function missing(source) {
    if (!available) return { status: "unconfigured" };
    if (account.problem) return { status: "unavailable", reason: "sign-in" };
    if (!account.scheduled || account.session) return { status: "unavailable", reason: "disabled" };
    return account.granted?.includes(googleChecks[source])
      ? { status: "not checked" } : { status: "unavailable", reason: "permission" };
  }
  function status(action, result) {
    if (result?.reason === "unconfigured") return { status: "unconfigured" };
    if (result?.reason === "invalid_client" || googleRetryReason(result?.reason)) return { status: "unavailable", reason: result.reason };
    const reason = { permissions: "permission", expired: "sign-in", disabled: "disabled" }[result?.reason];
    if (reason) return { status: "unavailable", reason };
    if (result?.error || result?.app !== "google" || result.action !== action || result.truncated ||
        result.not_executed || !Array.isArray(result.data?.items)) return { status: "unavailable" };
    if (result.data.more) return { status: "partial", reason: "limit" };
    return { status: "checked" };
  }
  return {
    name: "Google Workspace", missing, recover: googleRecovery,
    accountKey: available && account.account ? fingerprint(["google", account.account]) : null,
    instruction: "Load the apps tools. Use apps_list with app google, then app_read with app google. " +
      "Use gmail_search with a recent date filter that includes sent replies" +
      (mailOnly ? "" : " and calendar_events for today's local day (ISO start/end with time zone offsets)") +
      ". Use limit 25. Report any remaining pages.",
    observe(tool, result, record) {
      if (tool?.name !== "app_read" || tool.args?.app !== "google") return;
      const { action, parent, query } = tool.args;
      const source = action === "gmail_search" ? "mail" : action === "calendar_events" ? "calendar" : null;
      if (source) record(source, JSON.stringify([action, parent, query]), status(action, result), result?.data?.items);
    },
  };
}

// A newer release may have saved a source this one does not recognize.
// Never silently substitute a different account.
const unavailable = {
  name: "Saved source", missing: { status: "unavailable" }, recover: () => inAccounts("Check the saved account"),
  instruction: "The configured source is unavailable in this version. Do not use another account.", observe() {},
};

export function createBriefingRun(job, { now = () => new Date(), onItems,
  connection = () => sharedGraphConnection().session.status(),
  google = () => appService.directory().apps.find(app => app.id === "google")?.connection } = {}) {
  const { briefSource = "microsoft" } = job;
  const required = requiredBriefSources(job);
  const mailOnly = required === MAIL_ONLY;
  const provider = briefSource === "microsoft" ? microsoftSource(connection, mailOnly)
    : briefSource === "google" ? googleSource(google, ownerOf(job) ?? MAIN_BOT_IDENTITY.id, mailOnly) : unavailable;
  const checks = new Map();
  function record(source, key, check, items, parent) {
    if (!required.includes(source)) return;
    const existed = checks.delete(key);
    if (check === null) {
      if (existed) onItems?.(source, key, null);
      return;
    }
    checks.set(key, { source, ...check, at: now().toISOString() });
    if (Array.isArray(items)) onItems?.(source, key, items, parent);
  }
  function observe(tool, result) {
    // A malformed tool request still goes through the normal tool error
    // path. Do not let it invent a check or interfere with saving the run.
    try { return provider.observe(tool, result, record); }
    catch { /* no identifiable source */ }
  }
  function report() {
    const completed = [...checks.values()];
    return coverageReport(required.map(source => {
      const attempts = completed.filter(check => check.source === source);
      const missing = typeof provider.missing === "function" ? provider.missing(source) : provider.missing;
      return attempts.find(check => check.status === "unavailable" || check.status === "unconfigured")
        ?? attempts.find(check => check.status !== "checked") ?? attempts.at(-1) ?? { source, ...missing, at: null };
    }), provider);
  }
  const purpose = mailOnly ? "mail-only inbox check" : "daily brief";
  const instruction = `This is a read-only ${purpose}. ${provider.instruction} Report any source you cannot check. Never change data, files, or settings.`;
  // Bind the account choice across all frames. Other read-only tools
  // (such as reading the user's pre-read) can still support the briefing.
  function admit({ name, args }) {
    if (name === "graph_request" || name === "graph_status") {
      if (briefSource === "microsoft" && (name === "graph_status" || provider.allows(args))) return null;
    } else if (name === "apps_list" || name === "app_read") {
      if (briefSource === "google" && args?.app === "google" &&
          (name === "apps_list" || ["gmail_search", "gmail_read"].includes(args.action) ||
           (!mailOnly && args.action === "calendar_events"))) return null;
    } else return null;
    return { error: mailOnly ? "This inbox check can only read mail from the selected account."
      : "This daily brief can only use the selected mail and calendar connection.", not_executed: true };
  }
  return { observe, report, instruction, admit, reportText: provider.reportText, accountKey: provider.accountKey ?? null };
}
