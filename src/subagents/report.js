// A subagent's report: how it finishes (submit_report), which sources it may
// cite, and the host-checked result Gizmo receives. The model proposes; the
// host decides what stands. A finding may cite only sources this subagent
// actually read, and the record of what it changed comes from the task
// evidence, never from the model's own account.
import { resolveAbsPath } from "../paths.js";
import { recordedActions, wasRetried } from "../task-evidence.js";
import { isToolFailure, unsettledChange } from "../tool-results.js";
import { toolDefinition, param } from "../features/tool-definition.js";
import { checkedQuote } from "../agent/board-quotes.js";

export const SUBMIT_REPORT_NAME = "submit_report";
export const REPORT_STATUSES = ["complete", "partial", "blocked"];
const MAX_SUMMARY_CHARS = 6_000;
const MAX_FINDINGS = 30;
const MAX_GAPS = 20;
const MAX_REFS = 8;

// Only a guest on a board that compares prices is offered this.
const QUOTE = {
  type: "object", description: "One offer's price. Leave out what you didn't find.",
  properties: {
    offer: param.string("Seller or offer name."),
    amount: param.number("Price of the whole quantity before fees."),
    currency: param.string("ISO code."),
    fee: param.number("All mandatory fees. 0 only if included or free."),
    fee_unknown: param.boolean("A mandatory fee is not known."),
    quantity: { type: "number" },
  },
  required: ["offer", "currency"],
  additionalProperties: false,
};

const reportDefinition = (finding = {}) => toolDefinition(SUBMIT_REPORT_NAME,
  "Finish the delegated task and hand your report to Gizmo. Call it exactly once, alone in its reply; nothing runs " +
    "after it. Report only what successful tool results showed.",
  {
    status: param.string("complete: the task is done (and checked). partial: some of it is done or known. blocked: it needs the user's decision or access.", { enum: REPORT_STATUSES }),
    summary: param.string("The answer or outcome for Gizmo, short and specific."),
    findings: {
      type: "array", maxItems: MAX_FINDINGS,
      description: "Facts or results, one per key. refs: the exact file paths or URLs you read that show it.",
      items: {
        type: "object",
        properties: {
          key: param.string("What the finding answers, e.g. 'launch date'."),
          value: { type: "string" },
          refs: { type: "array", maxItems: MAX_REFS, items: { type: "string" } },
          ...finding,
        },
        required: ["key", "value"],
        additionalProperties: false,
      },
    },
    gaps: { type: "array", maxItems: MAX_GAPS, items: { type: "string" },
      description: "What is unfinished, uncertain, conflicting, or needs the user." },
  }, ["status", "summary"], { effect: "read-only" });

export const SUBMIT_REPORT_DEFINITION = reportDefinition();
export const SUBMIT_QUOTES_DEFINITION = reportDefinition({ quote: QUOTE });

function pathForms(ref) {
  try { return [ref, resolveAbsPath(ref)]; } catch { return [ref]; }
}

// The sources a successful call read, in the forms a model may cite them.
// Searches and listings do not show that a source was read. A document that
// web_fetch saved (saved_path) is read only once it is extracted; downloads
// (a Map kept for the run) links that file back to its URLs, so extracting
// it makes the URLs citable too.
export function readSources(tool, result, downloads = null) {
  if (!result || typeof result !== "object" || isToolFailure(result, tool)) return [];
  const args = tool.args ?? {};
  let ref = null;
  if (tool.name === "read_file" && typeof result.content === "string") ref = args.path ?? args.filename;
  else if (tool.name === "web_fetch") {
    const urls = [args.url, result.final_url].filter((value) => typeof value === "string");
    if (typeof result.content === "string") return urls;
    if (downloads && typeof result.saved_path === "string") for (const form of pathForms(result.saved_path)) downloads.set(form, urls);
    return [];
  }
  else if (tool.name === "extract_document" || tool.name === "read_scanned_pages") ref = args.path;
  else if (tool.name === "read_document_excerpt") ref = result.path;
  if (typeof ref !== "string" || !ref) return [];
  const forms = pathForms(ref);
  const urls = forms.flatMap((form) => downloads?.get(form) ?? []);
  return [...new Set([...forms, ...urls])];
}

// The page an address names: "https://a.example" is "https://a.example/",
// and "#fees" is a place on a page. "#/fees" can be a page of its own.
function pageOf(ref) {
  try {
    const url = new URL(ref);
    if (!/^#[/!]/.test(url.hash)) url.hash = "";
    return url.href;
  } catch { return null; }
}

// The source this subagent read that ref names, or null. Another spelling of
// a page's address counts as the address that was read, never as a second source.
function sourceRead(ref, observed) {
  if (typeof ref !== "string" || !ref || ref.length > 4096) return null;
  if (observed.has(ref)) return ref;
  if (/^https?:\/\//i.test(ref)) {
    const page = pageOf(ref);
    return page && ([...observed].find(source => /^https?:\/\//i.test(source) && pageOf(source) === page) ?? null);
  }
  try { return observed.has(resolveAbsPath(ref)) ? ref : null; } catch { return null; }
}

const clean = value => String(value ?? "").trim();

// Validates the model's findings: refs must be sources this subagent read.
// requireSources (researcher): a finding with no valid source is dropped.
// Otherwise it stays, keeping only its valid refs, and the gap says so.
function checkFindings(findings, { observed, requireSources, gaps, field, entries }) {
  const kept = [];
  const values = new Map();
  for (const item of entries(findings, MAX_FINDINGS)) {
    const fullKey = clean(item?.key);
    const value = clean(item?.value);
    if (!fullKey || !value) { gaps.push("A finding without a key or value was omitted."); continue; }
    const key = field(fullKey, 120);
    const claimed = entries(item.refs, MAX_REFS);
    const read = claimed.map((ref) => sourceRead(ref, observed)).filter(Boolean);
    const refs = [...new Set(read)];
    if (read.length < claimed.length) gaps.push(`Finding "${key}": a cited source was not read by this subagent and was removed.`);
    if (!refs.length && requireSources) {
      gaps.push(`Finding "${key}" omitted: no source this subagent read supports it.`);
      continue;
    }
    // A preview can hide the only difference in a date or even in the
    // key. Compare the validated findings before shortening either.
    if (values.has(fullKey) && values.get(fullKey) !== value) gaps.push(`Conflicting findings for ${key}.`);
    values.set(fullKey, value);
    kept.push({ key, value: field(value, 1_000), refs });
  }
  if (findings?.length > MAX_FINDINGS) gaps.push("Finding count exceeded the subagent limit.");
  return kept;
}

// The host's record of what this subagent changed: its own actions in its
// record of the task (src/task-evidence.js), with their current state.
// retried: a failed or refused attempt the subagent then carried out, judged
// as the task judges its own (wasRetried).
export function changesFrom(evidence, actionIds) {
  if (!evidence || !actionIds?.size) return [];
  // The child's IDs are in dispatch order. A snapshot can move any verified
  // edit to the archive while a failed attempt rolls into the pending list.
  const actions = recordedActions(evidence);
  const receipts = new Map(actions.map((action) => [action.id, action]));
  for (const action of evidence.archived ?? []) receipts.set(action.id, { ...action, state: "verified" });
  return Array.from(actionIds, (id) => receipts.get(id)).filter(Boolean).map((action) => ({
    id: action.id, tool: action.name, state: action.state, ...(typeof action.target === "string" ? { target: action.target } : {}),
    ...(wasRetried(action, actions, evidence.archived) ? { retried: true } : {}),
  }));
}

// The report Gizmo receives.
//   outcome: { submission } (submit_report args), { prose } (a final reply
//   without submit_report), or { stopped | failed: reason }.
//   run: { profile, observed, changes, blockedRetries, stats }; blockedRetries:
//   its changes the host refused because a matching earlier change has an
//   unknown effect (src/agent/tool-dispatch.js).
export function buildReport(outcome, { profile, observed, changes, blockedRetries = 0, stats, postLimit }) {
  const gaps = [];
  // A board can deliver a whole draft up to its post limit. Only an
  // ordinary delegation uses the smaller per-field previews. Record any
  // loss so a later revision never starts from an excerpt.
  let truncated = false;
  function field(value, previewLimit) {
    const text = clean(value);
    const limit = outcome.submission && postLimit ? postLimit : previewLimit;
    if (text.length <= limit) return text;
    truncated = true;
    return text.slice(0, limit - 1).toWellFormed() + "…";
  }
  function entries(list, limit) {
    if (!Array.isArray(list)) return [];
    if (list.length > limit) truncated = true;
    return list.slice(0, limit);
  }
  let status;
  let summary;
  let findings = [];
  let quotes = [];
  if (outcome.submission) {
    const submitted = outcome.submission;
    status = REPORT_STATUSES.includes(submitted.status) ? submitted.status : "partial";
    summary = field(submitted.summary, MAX_SUMMARY_CHARS);
    findings = checkFindings(submitted.findings, { observed, requireSources: profile.requireSources === true, gaps, field, entries });
    // Every quote counts, also in a finding that is left out above: a board
    // that misses an offer could name the wrong one as the lowest.
    if (postLimit && Array.isArray(submitted.findings)) quotes = submitted.findings.filter(item => item?.quote != null).map(item => checkedQuote(item.quote));
    for (const gap of entries(submitted.gaps, MAX_GAPS)) {
      const text = field(gap, 500);
      if (text) gaps.push(text);
    }
  } else if (typeof outcome.prose === "string") {
    status = "partial";
    summary = field(outcome.prose, MAX_SUMMARY_CHARS);
    gaps.push("The subagent finished without a structured report; its summary is unchecked prose.");
  } else {
    status = outcome.stopped ? "stopped" : "failed";
    summary = "";
    gaps.push(field(outcome.stopped ?? outcome.failed, 500));
  }
  // Effects the host could not confirm keep the task from being complete.
  // An attempt the subagent then redid is not one of them.
  const unsettled = changes.filter(unsettledChange);
  if (unsettled.length) gaps.push(`${unsettled.length} change${unsettled.length === 1 ? "" : "s"} by this subagent failed, did not run, or had an unknown outcome.`);
  if (blockedRetries > 0) {
    gaps.push(`${blockedRetries} change${blockedRetries === 1 ? " was" : "s were"} not run: a matching earlier change has an unknown effect. Inspect its target before retrying.`);
  }
  if (!summary && !findings.length && !gaps.length) gaps.push("No result returned.");
  const reportedGaps = entries(gaps, MAX_GAPS + 10);
  if (status === "complete" && gaps.length) status = "partial";
  // A board reads the guest's own status apart from what the host cut.
  const ownStatus = status;
  if (status === "complete" && truncated) status = "partial";
  return {
    action: "agent_report",
    agent: profile.name,
    status,
    summary,
    findings,
    ...(quotes.length && { quotes }),
    gaps: reportedGaps,
    ...(truncated && { truncated: true, ...(postLimit && { ownStatus }) }),
    changes,
    // A refused retry has no action of its own in changes.
    ...(blockedRetries > 0 && { blocked_retries: blockedRetries }),
    source_verification: "tool_result_only",
    ...stats,
  };
}
