// What a run changed on sites in Gizmo's browser, for a run that may wait
// for the user and go on (#1609, src/waiting-runs.js): the operation and the
// host of the page it was done on, never a control's name, which is the
// page's own text, nor what was typed. Every frame's steps are noted as they
// finish, so a subagent's count, and so do those a compaction dropped.
import { hasSignInPath, looksLikeSignIn } from "./sign-in-page.js";
import { failedToolState, toolResultState } from "./tool-results.js";
import { stopsForUser } from "./step-causes.js";

// Steps that may have changed something on a site, unlike opening a page or
// moving between pages and tabs.
const CHANGES = new Set(["click", "type", "press", "select", "fill", "upload", "dialog"]);
// Steps that read alike are one line with a count, so few runs come near it.
const MAX_LINES = 60;

const hostOf = url => URL.canParse(url) ? new URL(url).hostname : "";
const sends = ({ operation, submit, submit_ref: submitRef }) => (operation === "type" && submit === true) || (operation === "fill" && Boolean(submitRef));

// Alike steps as one, by when they were last done.
function counted(steps) {
  const lines = new Map();
  for (const { operation, site, uncertain, count = 1 } of steps) {
    const key = JSON.stringify([operation, site, uncertain]);
    const line = { operation, site, uncertain, count: count + (lines.get(key)?.count ?? 0) };
    lines.delete(key);
    lines.set(key, line);
  }
  return [...lines.values()];
}

// earlier: the lines of the parts before this one.
export function createBrowserSteps(earlier = []) {
  const steps = [];
  const sites = new Map(); // tab -> the host it showed last
  let open = []; // { tab, change }: those its tab has shown no page since
  let lost = false;

  // What a step showed about the changes on its site, its own included. A
  // site can ask for the user before it does what it was told, so a change
  // that led to a sign-in, or whose site asked for one next, may not have
  // been taken. from: the site the step was done on, which may have its
  // sign-in at an address of its own (/login).
  function follow(tab, from, url, change, asksUser) {
    const site = hostOf(url), atSignIn = looksLikeSignIn(url);
    if (change) open.push({ tab, change });
    if (asksUser || (atSignIn && (site !== from || hasSignInPath(url)))) {
      for (const item of open) if (item.change.site === from) item.change.uncertain = true;
    } else if (site && !atSignIn) open = open.filter(item => item.tab !== tab || item.change === change);
    sites.set(tab, site || from);
  }

  function note(tool, result) {
    const args = tool.args ?? {}, { operation, tab = result.tab } = args;
    const state = toolResultState(result, tool);
    const from = hostOf(args.url) || sites.get(tab) || hostOf(result.url);
    const change = CHANGES.has(operation) && state !== "not_executed" ? { operation: sends(args) ? `${operation} and send` : operation, site: from,
      uncertain: failedToolState(state) } : null;
    if (change) steps.push(change);
    if (tab) follow(tab, from, result.url, change, stopsForUser(tool, result));
    for (const opened of result.opened_tabs ?? []) follow(opened.tab, from, opened.url, change, false);
    for (const listed of result.tabs ?? []) if (hostOf(listed.url)) sites.set(listed.tab, hostOf(listed.url));
  }

  const lines = () => counted([...earlier, ...steps]);
  return {
    observe(tool, result) {
      if (tool?.name !== "browser") return;
      try { note(tool, result); } catch { lost = true; }
    },
    lines,
    // Whether nothing is missing. A run without the whole list does not wait.
    complete: () => !lost && lines().length <= MAX_LINES,
  };
}

const lineText = ({ operation, site, count }) => `${operation} on ${site || "an unknown page"}${count > 1 ? ` (${count} times)` : ""}`;

// The lines as the run is told of them, or "".
export function browserStepsText(lines) {
  const [sure, uncertain] = [false, true].map(value => lines.filter(line => Boolean(line.uncertain) === value).map(lineText).join("; "));
  return [
    sure && `In the browser, latest last: ${sure}.`,
    uncertain && `Uncertain, as the step failed or the site needed the user right after it: ${uncertain}.`,
    lines.length && "What was typed or chosen on a page and not sent is gone with its tab.",
  ].filter(Boolean).join(" ");
}
