// STIG Viewer 3 checklists (.cklb): JSON. JSON.parse checks the file and
// gives its values. JSON.stringify would lose how the file was written, so
// an update replaces only the values it changes: the scanner below finds
// where they stand in text JSON.parse has already accepted.
import { unsupportedCharacter } from "../documents/xml.js";
import { checkCount, checklistRule, damaged, EDITABLE, LIMITS, plainRecord, refuse, textOf, withoutEmpty } from "./format.js";

const SPACE = /[ \t\r\n]*/y;
const SCALAR = /[^\s,\]}]+/y;

function skipSpace(text, at) {
  SPACE.lastIndex = at;
  SPACE.exec(text);
  return SPACE.lastIndex;
}

// The index after the string that starts at `at`.
function stringEnd(text, at) {
  for (let quote = text.indexOf('"', at + 1); ; quote = text.indexOf('"', quote + 1)) {
    let slashes = 0;
    while (text[quote - 1 - slashes] === "\\") slashes++;
    if (slashes % 2 === 0) return quote + 1;
  }
}

function valueEnd(text, at) {
  if (text[at] === '"') return stringEnd(text, at);
  if (text[at] !== "{" && text[at] !== "[") { SCALAR.lastIndex = at; SCALAR.exec(text); return SCALAR.lastIndex; }
  for (let depth = 0; ;) {
    const char = text[at];
    if (char === '"') { at = stringEnd(text, at); continue; }
    if (char === "{" || char === "[") depth++;
    if (char === "}" || char === "]") depth--;
    at++;
    if (!depth) return at;
  }
}

// An object's members in order: { key, at, keyEnd, from, to }.
function members(text, start) {
  const found = [];
  let at = skipSpace(text, start + 1);
  while (text[at] !== "}") {
    const keyEnd = stringEnd(text, at);
    const from = skipSpace(text, skipSpace(text, keyEnd) + 1);
    const to = valueEnd(text, from);
    found.push({ key: JSON.parse(text.slice(at, keyEnd)), at, keyEnd, from, to });
    at = skipSpace(text, to);
    if (text[at] === ",") at = skipSpace(text, at + 1);
  }
  return found;
}

// Where each of an array's values starts.
function elements(text, start) {
  const found = [];
  let at = skipSpace(text, start + 1);
  while (text[at] !== "]") {
    found.push(at);
    at = skipSpace(text, valueEnd(text, at));
    if (text[at] === ",") at = skipSpace(text, at + 1);
  }
  return found;
}

// JSON keeps the last of two members with one name; other readers may not.
function member(list, key) {
  const matches = list.filter((item) => item.key === key);
  if (matches.length > 1) damaged(`it names "${key}" twice in one object`);
  return matches[0] ?? null;
}

export function parseCklb({ text }, check = () => {}) {
  let data;
  try { data = JSON.parse(text); } catch { damaged("its JSON is not complete and valid"); }
  check();
  const list = plainRecord(data).stigs;
  if (!Array.isArray(list) || !list.length) damaged("it holds no STIG");
  checkCount(list.length, LIMITS.stigs, "STIGs");
  const stigsAt = elements(text, member(members(text, skipSpace(text, 0)), "stigs").from);
  const target = plainRecord(data.target_data);
  let count = 0;
  const stigs = list.map((stig, index) => {
    if (plainRecord(stig) !== stig) damaged("a STIG in it is not an object");
    const rules = stig.rules ?? [];
    if (!Array.isArray(rules) || rules.some((rule) => plainRecord(rule) !== rule)) damaged("a STIG has no list of rules");
    checkCount(count += rules.length, LIMITS.rules, "rules");
    const at = rules.length ? elements(text, member(members(text, stigsAt[index]), "rules").from) : [];
    return { id: textOf(stig.stig_id), title: textOf(stig.stig_name) || textOf(stig.display_name), version: textOf(stig.version), release: textOf(stig.release_info),
      uuid: textOf(stig.uuid), ...(Number.isInteger(stig.size) && { size: stig.size }),
      rules: rules.map((rule, position) => { if (!(position & 63)) check(); return cklbRule(rule, members(text, at[position])); }) };
  });
  const system = Object.fromEntries(["host_name", "ip_address", "mac_address", "fqdn", "role", "target_type", "technology_area", "comments", "web_db_site", "web_db_instance"]
    .map((key) => [key, textOf(target[key]).trim()]));
  return { system: withoutEmpty(system), stigs };
}

function cklbRule(rule, list) {
  const override = plainRecord(plainRecord(rule.overrides).severity);
  const last = list.at(-1), before = list.at(-2);
  // A field the file leaves out is added after the last one, spaced alike.
  const added = last && { after: last.to, last, gapFrom: before?.to };
  return checklistRule({
    group_id: textOf(rule.group_id).trim() || textOf(rule.group_id_src).trim(), rule_id: textOf(rule.rule_id_src).trim() || textOf(rule.rule_id).trim(),
    version: textOf(rule.rule_version).trim(), title: textOf(rule.rule_title).trim(), severity: rule.severity, override: override.severity, override_reason: textOf(override.reason),
    status: rule.status, finding_details: textOf(rule.finding_details), comments: textOf(rule.comments),
    discussion: textOf(rule.discussion), check: textOf(rule.check_content), fix: textOf(rule.fix_text),
    places: Object.fromEntries(EDITABLE.map((field) => {
      const found = member(list, field);
      return [field, found ? { from: found.from, to: found.to } : added ?? null];
    })),
  });
}

export function cklbEdit({ text }, rule, field, value) {
  const place = rule.places[field];
  if (!place) refuse("A rule in this file is empty, so it cannot be changed.");
  const character = unsupportedCharacter(value);
  if (character) refuse(`The new ${field} contains ${character}, a character this checklist cannot hold.`);
  const written = JSON.stringify(value);
  if (place.after === undefined) return { from: place.from, to: place.to, text: written };
  const { last, gapFrom } = place;
  const gap = gapFrom === undefined ? "," : text.slice(gapFrom, last.at);
  return { from: place.after, to: place.after, text: `${gap}${JSON.stringify(field)}${text.slice(last.keyEnd, last.from)}${written}` };
}
