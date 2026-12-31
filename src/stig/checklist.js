// A STIG checklist as the tools see it: read from a file, found by rule and
// STIG name, counted, listed and compared. Runs in the worker (worker.js);
// what it returns crosses to the host in pages. Refusals name rules and
// limits only, never a host, an address or a finding.
import { statSync } from "node:fs";
import { extname } from "node:path";
import { readTextBytes } from "../binary.js";
import { itemPage } from "../document-extraction.js";
import { fileRevision } from "../file-writes.js";
import { clipLine } from "../plain-text.js";
import { parseCkl } from "./ckl.js";
import { parseCklb } from "./cklb.js";
import { checklistText, LIMITS, refuse, sameLines, SEVERITIES, shownStatus, STATUS_NAMES, UNKNOWN } from "./format.js";

export const FORMATS = Object.freeze({ ".ckl": "ckl", ".cklb": "cklb" });
export const formatOf = (path) => FORMATS[extname(path).toLowerCase()] ?? null;
const PARSERS = { ckl: parseCkl, cklb: parseCklb };

export function parseChecklist(bytes, format, check) {
  const source = checklistText(bytes);
  return { format, source, ...PARSERS[format](source, check) };
}

// The two files a comparison reads stay parsed for the next page. A file is
// read and hashed every time, so a change is never missed.
const parsed = new Map();
const KEPT = 2;
export function readChecklist(path, { expected, check = () => {} } = {}) {
  const format = formatOf(path);
  let stats;
  try { stats = statSync(path); } catch (error) { refuse(error.code === "ENOENT" ? "The checklist was not found." : "The checklist could not be opened."); }
  if (!stats.isFile()) refuse("The checklist is not a regular file.");
  if (stats.size > LIMITS.bytes) refuse(`The checklist is larger than ${LIMITS.bytes / 1_000_000} MB, the limit.`);
  let bytes;
  try { bytes = readTextBytes(path, stats); } catch { refuse("The checklist could not be read, or changed while it was read. Try again."); }
  if (!bytes) refuse("This is not a readable STIG checklist: it is not a text file.");
  const sha256 = fileRevision(bytes);
  if (expected && expected !== sha256) refuse("The checklist changed since it was read. Read it again.");
  check();
  const key = `${format}:${sha256}`;
  const checklist = parsed.get(key) ?? parseChecklist(bytes, format, check);
  parsed.delete(key);
  parsed.set(key, checklist);
  while (parsed.size > KEPT) parsed.delete(parsed.keys().next().value);
  return { ...checklist, sha256 };
}

// --- Names ------------------------------------------------------------------

// A rule answers to its group id (V-…), rule id (SV-…, with or without
// "_rule") and version (RHEL-08-…).
const plainId = (id) => id.trim().toLowerCase().replace(/^xccdf_mil\.disa\.stig_(?:rule|group)_/, "").replace(/_rule$/, "");
const namesOf = (rule) => new Set([rule.group_id, rule.rule_id, rule.version].filter(Boolean).map(plainId));

// Name -> its rules with their STIG, in the file's order. Kept as long as
// the parsed checklist is.
const indexes = new WeakMap();
function rulesNamed({ stigs }, id) {
  let index = indexes.get(stigs);
  if (!index) {
    indexes.set(stigs, index = new Map());
    for (const stig of stigs) for (const rule of stig.rules) for (const name of namesOf(rule)) {
      if (index.has(name)) index.get(name).push({ rule, stig });
      else index.set(name, [{ rule, stig }]);
    }
  }
  return index.get(plainId(id)) ?? [];
}

export const ruleName = (rule) => rule.group_id || rule.rule_id || rule.version || "without an id";
const stigName = (stig) => clipLine(stig.id || stig.title || stig.uuid || "without a name", 100);

export function stigsNamed({ stigs }, name) {
  if (name === undefined) return stigs;
  const wanted = name.trim().toLowerCase();
  const found = stigs.filter((stig) => [stig.id, stig.title, stig.uuid].some((value) => value && value.trim().toLowerCase() === wanted));
  if (!found.length) refuse(`This checklist has no STIG of that name. It holds: ${stigs.slice(0, 20).map(stigName).join(", ")}.`);
  return found;
}

// The one rule a change names, or a refusal that says how to name it.
export function findRule(checklist, { rule: id, stig }) {
  const stigs = stigsNamed(checklist, stig);
  const found = rulesNamed(checklist, id).filter((item) => stigs.includes(item.stig));
  if (!found.length) refuse(`Rule ${clipLine(id, 60)} is not in ${stig === undefined ? "this checklist" : "that STIG"}.`);
  if (found.length === 1) return found[0];
  const names = [...new Set(found.map((item) => stigName(item.stig)))];
  if (names.length > 1) refuse(`Rule ${clipLine(id, 60)} is in several STIGs: ${names.join(", ")}. Name one in stig.`);
  if (new Set(found.map((item) => item.stig)).size > 1) {
    refuse(`Rule ${clipLine(id, 60)} is in ${found.length} copies of ${names[0]}. Give the copy's uuid in stig: ${found.map((item) => item.stig.uuid || "(none)").join(", ")}.`);
  }
  const ids = [...new Set(found.map((item) => item.rule.rule_id))];
  if (ids.length < found.length) refuse(`${found.length} rules answer to ${clipLine(id, 60)} and share an id, so one cannot be changed apart from the other.`);
  return refuse(`${found.length} rules answer to ${clipLine(id, 60)}. Use the rule_id: ${ids.slice(0, 20).join(", ")}.`);
}

// --- Counts -----------------------------------------------------------------

const ALL_SEVERITIES = [...SEVERITIES, UNKNOWN], ALL_STATUSES = [...STATUS_NAMES, UNKNOWN];
function counts(rules) {
  const tally = (list) => Object.fromEntries(ALL_STATUSES.map((status) => [status, list.filter((rule) => rule.status === status).length]).filter(([, count]) => count));
  return { rules: rules.length, by_status: tally(rules),
    by_severity: Object.fromEntries(ALL_SEVERITIES.map((severity) => [severity, tally(rules.filter((rule) => rule.severity === severity))]).filter(([, tallied]) => Object.keys(tallied).length)) };
}

const described = (stig, repeated) => ({ stig_id: clipLine(stig.id, 200), title: clipLine(stig.title, 300), version: clipLine(stig.version, 60), release: clipLine(stig.release, 200),
  ...(repeated && { uuid: clipLine(stig.uuid, 60) }) });

export function summary(checklist) {
  const { format, sha256, system, stigs } = checklist;
  const repeated = (stig) => stigs.some((other) => other !== stig && other.id === stig.id);
  return { format, source_sha256: sha256, system: Object.fromEntries(Object.entries(system).map(([key, value]) => [key, clipLine(value, 1000)])),
    total: counts(stigs.flatMap((stig) => stig.rules)),
    stigs: stigs.map((stig) => ({ ...described(stig, repeated(stig)), ...counts(stig.rules),
      // STIG Viewer 3 keeps the size of the whole STIG beside the rules it holds.
      ...(stig.size > stig.rules.length && { rules_in_full_stig: stig.size }) })) };
}

// --- Findings ---------------------------------------------------------------

export function selectRules(checklist, { stig, status, severity, rules } = {}) {
  const wanted = rules && new Set(rules.flatMap((id) => rulesNamed(checklist, id).map((item) => item.rule)));
  const selected = stigsNamed(checklist, stig).flatMap((from) => from.rules
    .filter((rule) => (!status || status.includes(rule.status)) && (!severity || severity.includes(rule.severity)) && (!wanted || wanted.has(rule)))
    .map((rule) => ({ rule, stig: from })));
  const missing = rules?.filter((id) => !rulesNamed(checklist, id).length);
  return { selected, ...(missing?.length && { not_in_checklist: missing.map((id) => clipLine(id, 60)) }) };
}

const PAGE_ITEMS = 10_000;
const page = (items, { start = 1, offset, max_items = PAGE_ITEMS }) => {
  if (start > items.length + 1) refuse("start is past the end of the list.");
  return itemPage({ items }, start, max_items, offset);
};

export function findings(checklist, args) {
  const { selected, not_in_checklist } = selectRules(checklist, args);
  const items = selected.map(({ rule: { places, discussion, check, fix, ...rule }, stig }) => ({ stig: stigName(stig), ...rule, ...(args.guidance && { discussion, check, fix }) }));
  return { source_sha256: checklist.sha256, ...(not_in_checklist && { not_in_checklist }), ...page(items, args) };
}

// --- Comparison -------------------------------------------------------------

// A rule id carries a revision that changes with each release of a STIG, so
// rules pair up by STIG and group id. Repeated pairs match in order.
function keyed({ stigs }) {
  const found = new Map(), copies = new Map();
  for (const stig of stigs) for (const rule of stig.rules) {
    const key = JSON.stringify([(stig.id || stig.title).toLowerCase(), plainId(ruleName(rule))]);
    const copy = (copies.get(key) ?? 0) + 1;
    copies.set(key, copy);
    found.set(`${key}#${copy}`, { stig, rule });
  }
  return found;
}

const SHOWN_CHARS = 1000;
export const excerpt = (text) => text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}… (${text.length} characters)` : text;
const COMPARED = ["status", "severity", "finding_details", "comments"];

function ruleChange(before, after, statusOnly) {
  const { rule, stig } = after ?? before;
  const identity = { stig: stigName(stig), group_id: rule.group_id, rule_id: rule.rule_id, version: rule.version, title: rule.title };
  if (!before || !after) return { change: before ? "removed" : "added", ...identity, status: rule.status, severity: rule.severity };
  const [old, now] = [before.rule, after.rule].map((side) => ({ ...side, status: shownStatus(side) }));
  const differ = COMPARED.filter((field) => sameLines(old[field]) !== sameLines(now[field]));
  if (statusOnly ? !differ.includes("status") : !differ.length) return null;
  return { change: "changed", ...identity, ...Object.fromEntries(differ.map((field) => [field, { before: excerpt(old[field]), after: excerpt(now[field]) }])) };
}

export function compare(before, after, args = {}) {
  const old = keyed(before), now = keyed(after);
  const changes = [...new Set([...now.keys(), ...old.keys()])].map((key) => ruleChange(old.get(key), now.get(key), args.status_only)).filter(Boolean);
  const tally = {}, statuses = {};
  for (const item of changes) {
    tally[item.change] = (tally[item.change] ?? 0) + 1;
    if (item.change === "changed" && item.status) statuses[`${item.status.before} to ${item.status.after}`] = (statuses[`${item.status.before} to ${item.status.after}`] ?? 0) + 1;
  }
  const system = [...new Set([...Object.keys(before.system), ...Object.keys(after.system)])].filter((key) => before.system[key] !== after.system[key]);
  return { before_sha256: before.sha256, after_sha256: after.sha256, counts: tally, status_changes: statuses,
    ...(system.length && { system_differs: Object.fromEntries(system.map((key) => [key, { before: clipLine(before.system[key], 200), after: clipLine(after.system[key], 200) }])) }),
    stigs_before: before.stigs.map((stig) => described(stig)), stigs_after: after.stigs.map((stig) => described(stig)), ...page(changes, args) };
}
