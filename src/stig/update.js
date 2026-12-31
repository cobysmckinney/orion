// Changes to a checklist: which rules, what they were, and the file with
// only those values replaced. Every edit is a splice of the original text,
// and the result is read back and compared with the original before anything
// is saved.
import { isDeepStrictEqual } from "node:util";
import { encodeText } from "../binary.js";
import { cklEdit } from "./ckl.js";
import { cklbEdit } from "./cklb.js";
import { excerpt, findRule, parseChecklist, ruleName } from "./checklist.js";
import { closedStatus, EDITABLE, LIMITS, refuse, sameLines, STATUS_NAMES, UNKNOWN, wordsOf } from "./format.js";
import { clipLine } from "../plain-text.js";

export const MAX_CHANGES = 200;
const EDITS = { ckl: cklEdit, cklb: cklbEdit };
const FIELDS = new Set(["rule", "stig", ...EDITABLE]);

// Text that has only these words says the status again, or nothing.
const EMPTY_WORDS = new Set(("this it the rule check status result finding findings is was a an as to set mark marked not no notafinding notapplicable nf naf n na applicable none " +
  "compliant pass passed passes ok okay yes done tbd see comment comments details").split(" "));
// What a check can answer in those same words: "Check result: none", "not set".
const SHORT_RESULT = /\b(?:check|results?)\b.*\b(?:none|no|yes)\b|\b(?:not|none) set\b/;
function saysSomething(text) {
  const words = wordsOf(text);
  return words.some((word) => !EMPTY_WORDS.has(word)) || SHORT_RESULT.test(words.join(" "));
}

// A rule that ends in one of these counts as closed, so someone reviews
// every change to it with what supports it: `fields` hold that, `needs` asks
// for it.
const CLOSED = {
  not_a_finding: { fields: ["finding_details"], needs: "evidence in finding_details to be Not a Finding: what was checked and what it showed" },
  not_applicable: { fields: ["finding_details", "comments"], needs: "the reason in finding_details or comments to be Not Applicable" },
};

// A new status is supported by the request itself, so it is reviewed and
// then saved. A rule that keeps its status is supported by what it will say.
function checkSupport(rule, closes, values) {
  const { fields, needs } = CLOSED[closes];
  const said = values.status === undefined || values.status === rule.status ? { ...rule, ...values } : values;
  if (!fields.some((field) => saysSomething(said[field] ?? ""))) refuse(`Rule ${ruleName(rule)} needs ${needs}. Ask the user for it. Never infer it.`);
}

// Checked before the file is read.
export function checkChanges(changes) {
  if (!Array.isArray(changes) || !changes.length) refuse("Name at least one rule to change.");
  if (changes.length > MAX_CHANGES) refuse(`Change at most ${MAX_CHANGES} rules at a time.`);
  for (const change of changes) {
    if (!change || typeof change !== "object" || Object.keys(change).some((key) => !FIELDS.has(key))) refuse("A change has rule, stig, status, finding_details and comments, and nothing else.");
    if (typeof change.rule !== "string" || !change.rule.trim()) refuse("Each change needs a rule id.");
    const name = clipLine(change.rule, 60);
    if (change.stig !== undefined && typeof change.stig !== "string") refuse(`The stig of rule ${name} must be text.`);
    if (change.status !== undefined && !STATUS_NAMES.includes(change.status)) refuse(`The status of rule ${name} can be ${STATUS_NAMES.join(", ")}.`);
    for (const field of ["finding_details", "comments"]) {
      if (change[field] === undefined) continue;
      if (typeof change[field] !== "string") refuse(`The ${field} of rule ${name} must be text.`);
      if (change[field].length > LIMITS.writtenChars) refuse(`The ${field} of rule ${name} is longer than ${LIMITS.writtenChars.toLocaleString("en-US")} characters, the limit.`);
    }
    if (EDITABLE.every((field) => change[field] === undefined)) refuse(`Say what to change for rule ${name}: status, finding_details or comments.`);
  }
}

// The text that stays in the file and supports a closed rule, or speaks
// against it.
const existingSupport = (rule, closes, values) => Object.fromEntries(CLOSED[closes].fields
  .filter((field) => values[field] === undefined && rule[field].trim()).map((field) => [field, excerpt(sameLines(rule[field]))]));

// The rules as they are and as they will be: { review, edits, expected }.
export function planUpdate(checklist, changes) {
  checkChanges(changes);
  const seen = new Set(), edits = [], review = [], expected = new Map();
  for (const change of changes) {
    const { rule, stig } = findRule(checklist, change);
    if (seen.has(rule)) refuse(`Rule ${ruleName(rule)} is named twice. Put its changes together.`);
    seen.add(rule);
    const status = change.status ?? rule.status;
    const values = Object.fromEntries(EDITABLE.filter((field) => change[field] !== undefined).map((field) => [field, sameLines(change[field])]));
    const changed = EDITABLE.filter((field) => values[field] !== undefined && values[field] !== sameLines(rule[field]));
    // The status it ends in when that is a closed one, or null.
    const closes = changed.length ? closedStatus(change.status ? { status } : rule) : null;
    if (closes) checkSupport(rule, closes, values);
    for (const field of changed) edits.push(EDITS[checklist.format](checklist.source, rule, field, values[field]));
    expected.set(rule, Object.fromEntries(changed.map((field) => [field, values[field]])));
    review.push({ stig: clipLine(stig.id || stig.title, 100), rule: ruleName(rule), rule_id: rule.rule_id, title: clipLine(rule.title, 160), severity: rule.severity,
      old_status: rule.status, new_status: status, changed, closes, ...(closes && { existing: existingSupport(rule, closes, values) }), ...(rule.status_in_file && { old_in_file: rule.status_in_file }), replaces: changed.filter((field) => field !== "status" && rule[field].trim()),
      ...Object.fromEntries(["finding_details", "comments"].filter((field) => values[field] !== undefined).map((field) => [field, values[field]])) });
  }
  if (!edits.length) refuse("The checklist already says all of this. There is nothing to change.");
  return { review, edits, expected };
}

function splice(text, edits) {
  const parts = [];
  let at = 0;
  for (const { from, to, text: written } of edits.toSorted((a, b) => a.from - b.from)) {
    parts.push(text.slice(at, from), written);
    at = to;
  }
  return parts.join("") + text.slice(at);
}

const comparable = ({ places, status_in_file, ...rule }) => ({ ...rule, ...(rule.status === UNKNOWN && { status_in_file }), finding_details: sameLines(rule.finding_details), comments: sameLines(rule.comments) });

// The new file's bytes, read back whole: the same system, STIGs and rules,
// with nothing different but what was asked for.
export function updatedBytes(checklist, { edits, expected }, check) {
  const bytes = encodeText(splice(checklist.source.text, edits), checklist.source);
  if (bytes.length > LIMITS.bytes) refuse(`The updated checklist would be larger than ${LIMITS.bytes / 1_000_000} MB, the limit.`);
  const written = parseChecklist(bytes, checklist.format, check);
  const same = isDeepStrictEqual(written.system, checklist.system) && written.stigs.length === checklist.stigs.length && checklist.stigs.every((stig, index) => {
    const { rules, ...about } = stig, { rules: writtenRules, ...writtenAbout } = written.stigs[index];
    return isDeepStrictEqual(about, writtenAbout) && rules.length === writtenRules.length &&
      rules.every((rule, at) => isDeepStrictEqual(comparable({ ...rule, ...expected.get(rule) }), comparable(writtenRules[at])));
  });
  if (!same) refuse("Gizmo did not read the updated checklist back as it meant to write it, so nothing was saved. This is a fault in Gizmo.");
  return bytes;
}
