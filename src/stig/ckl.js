// STIG Viewer 2 checklists (.ckl): XML, read with the repository's streaming
// parser. It opens no other file and no address. A document type
// declaration is refused, so there are no entities beyond XML's own five.
// The reader notes where each status, finding details and comments stands,
// and an update replaces only the text between those tags.
import { SaxesParser } from "saxes";
import { unsupportedCharacter, xmlText } from "../documents/xml.js";
import { checkCount, checkField, checklistRule, damaged, LIMITS, refuse, STATUSES, withoutEmpty } from "./format.js";

const MAX_DEPTH = 32;
const CHUNK = 4096;
const VULN = "/CHECKLIST/STIGS/iSTIG/VULN";
const SI_DATA = "/CHECKLIST/STIGS/iSTIG/STIG_INFO/SI_DATA";
// What a rule is known by and shown with. Its other data can repeat (CCI_REF).
const SINGLE = new Set(["Vuln_Num", "Rule_ID", "Rule_Ver", "Rule_Title", "Severity", "Vuln_Discuss", "Check_Content", "Fix_Text"]);
const EDITABLE = { [`${VULN}/STATUS`]: "status", [`${VULN}/FINDING_DETAILS`]: "finding_details", [`${VULN}/COMMENTS`]: "comments" };
const SYSTEM = { HOST_NAME: "host_name", HOST_IP: "ip_address", HOST_MAC: "mac_address", HOST_FQDN: "fqdn", ROLE: "role", ASSET_TYPE: "target_type",
  MARKING: "marking", TECH_AREA: "technology_area", TARGET_COMMENT: "comments", WEB_DB_SITE: "web_db_site", WEB_DB_INSTANCE: "web_db_instance" };

export function parseCkl({ text, encoding }, check = () => {}) {
  const parser = new SaxesParser({ xmlns: false });
  const system = {}, stigs = [], open = [];
  let rules = 0, stig, info, rule, attribute;

  function start(tag) {
    if (open.length >= MAX_DEPTH) damaged("its elements are nested too deeply");
    const parent = open.at(-1);
    if (parent) parent.hasElements = true;
    else if (tag.name !== "CHECKLIST") damaged("it does not start with a CHECKLIST element");
    const path = `${parent?.path ?? ""}/${tag.name}`;
    open.push({ path, name: tag.name, text: "", from: parser.position, closed: tag.isSelfClosing });
    if (path === "/CHECKLIST/STIGS/iSTIG") { stig = { info: {}, rules: [] }; stigs.push(stig); checkCount(stigs.length, LIMITS.stigs, "STIGs"); }
    if (path === SI_DATA) info = {};
    if (path === VULN) { rule = { attributes: {}, fields: {}, places: {} }; checkCount(++rules, LIMITS.rules, "rules"); }
    if (path === `${VULN}/STIG_DATA`) attribute = {};
  }

  // Where an element's own text stands: between its tags, or the whole of
  // one written <COMMENTS/>.
  function place(element) {
    if (element.closed) return { from: text.lastIndexOf("<", element.from - 1), to: element.from, closed: element.name };
    return { from: element.from, to: text.lastIndexOf("</", parser.position - 1) };
  }

  function end() {
    const element = open.pop();
    const { path, name } = element;
    const field = EDITABLE[path];
    if (field || path === `${VULN}/SEVERITY_OVERRIDE` || path === `${VULN}/SEVERITY_JUSTIFICATION`) {
      if (element.hasElements || Object.hasOwn(rule.fields, name)) damaged(`a rule has an unusual ${name}`);
      rule.fields[name] = element.text;
      if (field) rule.places[field] = place(element);
    } else if (path === `/CHECKLIST/ASSET/${name}`) {
      if (Object.hasOwn(SYSTEM, name)) system[SYSTEM[name]] ??= element.text.trim();
    } else if (path === `${SI_DATA}/SID_NAME`) info.name = element.text.trim();
    else if (path === `${SI_DATA}/SID_DATA`) info.data = element.text.trim();
    else if (path === SI_DATA) { if (info.name) stig.info[info.name] ??= info.data ?? ""; }
    else if (path === `${VULN}/STIG_DATA/VULN_ATTRIBUTE`) attribute.name = element.text.trim();
    else if (path === `${VULN}/STIG_DATA/ATTRIBUTE_DATA`) attribute.data = element.text;
    else if (path === `${VULN}/STIG_DATA`) addAttribute(rule.attributes, attribute);
    else if (path === VULN) stig.rules.push(cklRule(rule));
  }

  const characters = (value) => {
    const element = open.at(-1);
    // Space between elements is indentation, never part of a field.
    if (element && !(element.hasElements && !value.trim())) element.text = checkField(element.text + value);
  };
  parser.on("xmldecl", (declaration) => checkEncoding(declaration.encoding, encoding));
  parser.on("doctype", () => refuse("This checklist has a document type declaration, which Gizmo never reads. Nothing was read."));
  parser.on("opentag", start);
  parser.on("text", characters);
  parser.on("cdata", characters);
  parser.on("closetag", end);
  parser.on("error", () => damaged("its XML is not complete and valid"));
  for (let at = 0; at < text.length; at += CHUNK) { check(); parser.write(text.slice(at, at + CHUNK)); }
  parser.close();
  if (!stigs.length) damaged("it holds no STIG");
  return { system: withoutEmpty(system), stigs: stigs.map(({ info, rules }) => ({
    id: info.stigid ?? "", title: info.title ?? "", version: info.version ?? "", release: info.releaseinfo ?? "", uuid: info.uuid ?? "", rules })) };
}

function addAttribute(attributes, { name, data = "" }) {
  if (!name) return;
  if (SINGLE.has(name) && Object.hasOwn(attributes, name)) damaged(`a rule names "${name}" twice`);
  attributes[name] ??= data;
}

// The bytes decided the encoding. A declaration that says otherwise would
// make another program read the text differently.
function checkEncoding(declared, encoding) {
  const name = declared?.toLowerCase();
  if (!name) return;
  if (encoding === "utf-8" ? name !== "utf-8" : name !== "utf-16" && name !== encoding) {
    damaged("its XML declaration names an encoding other than UTF-8 or UTF-16, or not the one it is saved in");
  }
}

function cklRule({ attributes, fields, places }) {
  return checklistRule({
    group_id: (attributes.Vuln_Num ?? "").trim(), rule_id: (attributes.Rule_ID ?? "").trim(), version: (attributes.Rule_Ver ?? "").trim(),
    title: (attributes.Rule_Title ?? "").trim(), severity: attributes.Severity, override: fields.SEVERITY_OVERRIDE, override_reason: fields.SEVERITY_JUSTIFICATION,
    status: fields.STATUS, finding_details: fields.FINDING_DETAILS ?? "", comments: fields.COMMENTS ?? "",
    discussion: attributes.Vuln_Discuss ?? "", check: attributes.Check_Content ?? "", fix: attributes.Fix_Text ?? "", places,
  });
}

// The edit that gives a rule's field a new value: { from, to, text }.
export function cklEdit({ text, lineBreak }, rule, field, value) {
  const place = rule.places[field];
  if (!place) refuse(`Rule ${rule.group_id || rule.rule_id} has no ${field} field in this file. Save the checklist in STIG Viewer first.`);
  const character = unsupportedCharacter(value);
  if (character) refuse(`The new ${field} contains ${character}, a character this checklist cannot hold.`);
  const written = field === "status" ? STATUSES[value].ckl : xmlText(value).replaceAll("\n", lineBreak);
  if (!place.closed) return { from: place.from, to: place.to, text: written };
  const tag = text.slice(place.from, place.to).replace(/\s*\/>$/, "");
  return { from: place.from, to: place.to, text: `${tag}>${written}</${place.closed}>` };
}
