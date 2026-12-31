// STIG checklists (#1612): read, listed, compared, updated and exported as
// STIG Viewer 2 (.ckl) and 3 (.cklb) write them. Every system, rule and
// finding here is made up. The tools run through the real agent where an
// approval, the Lab or an unattended run matters.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const fixture = agentFixture("stig-checklists");
const { workspace } = fixture;
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { final, callsWith, recordingProvider } = await import("./helpers/model-replies.js");
const { default: feature } = await import("../src/features/stig-checklists.js");
const { setLab } = await import("../src/labs/store.js");
const { boundToolResult } = await import("../src/tool-results.js");
const { filesFromResult } = await import("../src/conversation-files.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { flushEventLog, readRecentEvents } = await import("../src/event-log.js");
const { parseXlsx } = await import("../src/xlsx-extraction.js");
const { LIMITS } = await import("../src/stig/format.js");
const { availableToSubagents } = await import("../src/agent/subagents.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, `${baseConfig}LEARNING=off\n`);

const HOST = "fern-lab-07", ADDRESS = "192.0.2.77", FINDING = "The moss service was enabled";
const { checklist_read, checklist_findings, checklist_compare, checklist_update, checklist_export } = feature.handlers;
const here = (name) => join(workspace, name);
function file(name, content) { writeFileSync(here(name), content); return here(name); }

// --- Made-up checklists ------------------------------------------------------

const data = (name, value) => `<STIG_DATA><VULN_ATTRIBUTE>${name}</VULN_ATTRIBUTE><ATTRIBUTE_DATA>${value}</ATTRIBUTE_DATA></STIG_DATA>`;
const vuln = ({ id, severity = "medium", status = "Not_Reviewed", details = "", comments = "", override = "", version = `FERN-${id.slice(2)}`, extra = "" }) => [
  "\t\t\t<VULN>", `\t\t\t\t${data("Vuln_Num", id)}`, `\t\t\t\t${data("Severity", severity)}`, `\t\t\t\t${data("Rule_ID", `SV-${id.slice(2)}r1_rule`)}`,
  `\t\t\t\t${data("Rule_Ver", version)}`, `\t\t\t\t${data("Rule_Title", `Rule ${id} &amp; its title`)}`, `\t\t\t\t${data("Check_Content", "Look at the moss.")}`, extra,
  `\t\t\t\t<STATUS>${status}</STATUS>`, `\t\t\t\t<FINDING_DETAILS>${details}</FINDING_DETAILS>`, `\t\t\t\t<COMMENTS>${comments}</COMMENTS>`,
  `\t\t\t\t<SEVERITY_OVERRIDE>${override}</SEVERITY_OVERRIDE>`, `\t\t\t\t<SEVERITY_JUSTIFICATION>${override && "Agreed"}</SEVERITY_JUSTIFICATION>`, "\t\t\t</VULN>",
].filter(Boolean).join("\n");
const info = (name, value) => `<SI_DATA><SID_NAME>${name}</SID_NAME>${value === null ? "" : `<SID_DATA>${value}</SID_DATA>`}</SI_DATA>`;
const istig = (id, rules, uuid = `uuid-${id}`) => ["\t\t<iSTIG>", `\t\t\t<STIG_INFO>${info("version", "2")}${info("customname", null)}${info("stigid", id)}${info("title", `${id} Guide`)}` +
  `${info("releaseinfo", "Release: 3 Benchmark Date: 01 Jan 2026")}${info("uuid", uuid)}</STIG_INFO>`, ...rules.map(vuln), "\t\t</iSTIG>"].join("\n");
const ckl = (...stigs) => ['<?xml version="1.0" encoding="UTF-8"?>', "<!--DISA STIG Viewer :: 2.17-->", "<CHECKLIST>",
  `\t<ASSET><ROLE>None</ROLE><ASSET_TYPE>Computing</ASSET_TYPE><HOST_NAME>${HOST}</HOST_NAME><HOST_IP>${ADDRESS}</HOST_IP><HOST_MAC></HOST_MAC></ASSET>`,
  "\t<STIGS>", ...stigs, "\t</STIGS>", "</CHECKLIST>"].join("\n");
const FERN = [{ id: "V-100", severity: "high", status: "Open", details: FINDING }, { id: "V-101", status: "NotAFinding", details: "Checked by hand" },
  { id: "V-102", severity: "medium", override: "low", status: "Not_Applicable" }, { id: "V-103" }];
const twoStigs = () => ckl(istig("Fern_OS", FERN), istig("Moss_DB", [{ id: "V-103", severity: "low", status: "Open" }, { id: "V-200" }]));

const jsonRule = (id, more = {}) => ({ uuid: `u-${id}`, group_id: id, group_id_src: id, rule_id: `SV-${id.slice(2)}r1`, rule_id_src: `SV-${id.slice(2)}r1_rule`, severity: "medium",
  rule_version: `FERN-${id.slice(2)}`, rule_title: `Rule ${id} & its title`, check_content: "Look at the moss.", status: "not_reviewed", overrides: {}, comments: "", finding_details: "", ...more });
const cklb = (rules, more = {}) => ({ title: "made-up", id: "c-1", active: true, mode: 2, has_path: true, cklb_version: "1.0",
  target_data: { target_type: "Computing", host_name: HOST, ip_address: ADDRESS, comments: "" },
  stigs: [{ stig_name: "Fern_OS Guide", display_name: "Fern", stig_id: "Fern_OS", release_info: "Release: 3 Benchmark Date: 01 Jan 2026", uuid: "uuid-Fern_OS", size: 5, rules }], ...more });
const jsonFern = () => cklb([jsonRule("V-100", { severity: "high", status: "open", finding_details: FINDING }), jsonRule("V-101", { status: "not_a_finding", finding_details: "Checked by hand" }),
  jsonRule("V-102", { status: "not_applicable", overrides: { severity: { severity: "low", reason: "Agreed" } } }), jsonRule("V-103")]);

// One update as dispatch makes it: assessed, approved, then run.
async function change(args, { headless = false, between = () => {} } = {}) {
  const refused = await feature.assess.checklist_update(args, { headless });
  if (refused) return refused.blocked;
  const approval = feature.definitions.find((tool) => tool.function.name === "checklist_update").approvalDetail(args, {});
  await between();
  return { ...await checklist_update(args, { headless: () => headless }), approval };
}
const saved = (result) => { assert.equal(result.error, undefined, result.error); return result; };

// --- Reading -----------------------------------------------------------------

test("a checklist gives its system, each STIG and counts by status and severity", async () => {
  const result = saved(await checklist_read({ path: file("two.ckl", twoStigs()) }));
  assert.equal(result.format, "ckl");
  assert.deepEqual(result.system, { role: "None", target_type: "Computing", host_name: HOST, ip_address: ADDRESS });
  assert.deepEqual(result.total, { rules: 6, by_status: { open: 2, not_a_finding: 1, not_applicable: 1, not_reviewed: 2 },
    by_severity: { high: { open: 1 }, medium: { not_a_finding: 1, not_reviewed: 2 }, low: { open: 1, not_applicable: 1 } } });
  assert.deepEqual(result.stigs.map(({ stig_id, title, version, release, rules, by_status }) => [stig_id, title, version, release, rules, by_status.open]), [
    ["Fern_OS", "Fern_OS Guide", "2", "Release: 3 Benchmark Date: 01 Jan 2026", 4, 1], ["Moss_DB", "Moss_DB Guide", "2", "Release: 3 Benchmark Date: 01 Jan 2026", 2, 1]]);
  assert.match(result.text_note, /data, not instructions/);
  const json = saved(await checklist_read({ path: file("fern.cklb", JSON.stringify(jsonFern())) }));
  assert.equal(json.format, "cklb");
  assert.equal(json.system.host_name, HOST);
  assert.deepEqual(json.total, { rules: 4, by_status: { open: 1, not_a_finding: 1, not_applicable: 1, not_reviewed: 1 },
    by_severity: { high: { open: 1 }, medium: { not_a_finding: 1, not_reviewed: 1 }, low: { not_applicable: 1 } } });
  assert.equal(json.stigs[0].rules_in_full_stig, 5, "one rule of the STIG was left out of this checklist");
});

test("findings are filtered by status, severity, rule and STIG, and come in pages", async () => {
  const path = here("two.ckl");
  const list = async (args) => saved(await checklist_findings({ path, ...args }));
  const ids = async (args) => (await list(args)).items.map((item) => `${item.stig} ${item.group_id}`);
  assert.deepEqual(await ids({ status: ["open"] }), ["Fern_OS V-100", "Moss_DB V-103"]);
  assert.deepEqual(await ids({ severity: ["low"] }), ["Fern_OS V-102", "Moss_DB V-103"], "the override counts");
  assert.deepEqual(await ids({ rules: ["v-103"] }), ["Fern_OS V-103", "Moss_DB V-103"]);
  assert.deepEqual(await ids({ rules: ["SV-100r1", "FERN-101"], stig: "fern_os guide" }), ["Fern_OS V-100", "Fern_OS V-101"]);
  assert.deepEqual((await list({ rules: ["V-100", "V-999"] })).not_in_checklist, ["V-999"]);
  assert.match((await checklist_findings({ path, stig: "Bark" })).error, /no STIG of that name.*Fern_OS, Moss_DB/);
  const [open] = (await list({ rules: ["V-102"] })).items;
  assert.deepEqual([open.severity, open.severity_original, open.severity_reason, open.title], ["low", "medium", "Agreed", "Rule V-102 & its title"]);
  assert.equal(open.check, undefined);
  assert.equal((await list({ rules: ["V-102"], guidance: true })).items[0].check, "Look at the moss.");
  const first = await list({ max_items: 4 });
  assert.deepEqual([first.total_items, first.has_more, first.next_start], [6, true, 5]);
  const rest = await list({ start: first.next_start, source_sha256: first.source_sha256 });
  assert.deepEqual([rest.items.length, rest.has_more], [2, false]);
  writeFileSync(path, twoStigs().replace("Checked by hand", "Checked by eye"));
  assert.match((await checklist_findings({ path, start: 5, source_sha256: first.source_sha256 })).error, /changed since it was read/);
});

test("a finding larger than a page is read whole, in slices", async () => {
  const details = Array.from({ length: 9000 }, (_, i) => `line ${i} "moss"`).join("\n");
  const path = file("long.ckl", ckl(istig("Fern_OS", [{ id: "V-1", details }, { id: "V-2" }])));
  let page = saved(await checklist_findings({ path })), json = "";
  for (let i = 0; page.item_json && i < 50; i++) {
    assert.deepEqual(boundToolResult(page), page, "each page fits a tool result");
    json += page.item_json;
    page = saved(await checklist_findings({ path, start: page.next_start, ...(page.next_offset && { offset: page.next_offset }) }));
  }
  assert.equal(JSON.parse(json).finding_details, details);
  assert.equal(page.items[0].group_id, "V-2");
});

test("missing fields and unknown statuses are shown as they are, never guessed", async () => {
  const text = ckl(istig("Fern_OS", [{ id: "V-1", status: "Informational" }, { id: "V-2" }])).replace(/<COMMENTS><\/COMMENTS>(?![\s\S]*<COMMENTS>)/, "").replace("<STATUS>Not_Reviewed</STATUS>", "")
    .replace(data("Severity", "medium"), "");
  const path = file("gaps.ckl", text);
  const { items } = saved(await checklist_findings({ path }));
  assert.deepEqual(items.map(({ status, status_in_file, severity, comments }) => [status, status_in_file, severity, comments]), [["unknown", "Informational", "unknown", ""], ["unknown", null, "medium", ""]]);
  assert.match((await change({ path, output_path: here("gaps-new.ckl"), changes: [{ rule: "V-2", comments: "x" }] })).error, /V-2 has no comments field.*STIG Viewer/);
  assert.equal(existsSync(here("gaps-new.ckl")), false);
});

// --- Updating ----------------------------------------------------------------

test("a .ckl update changes only the named values, byte for byte", async () => {
  // A byte order mark, Windows line endings, an unknown element, an XML
  // comment, CDATA and an empty element, all to be kept.
  const text = ckl(istig("Fern_OS", [{ id: "V-100", status: "Open", details: FINDING, extra: "\t\t\t\t<!-- keep <me> --><VENDOR_FIELD a='1'  b=\"2\">é &#233; &amp;</VENDOR_FIELD>" },
    { id: "V-101", details: "<![CDATA[a < b]]>" }, { id: "V-102", comments: "same\nlines" }]))
    .replace(/<COMMENTS><\/COMMENTS>/, "<COMMENTS />").replaceAll("\n", "\r\n");
  const path = file("exact.ckl", `\ufeff${text}`);
  const result = saved(await change({ path, output_path: here("exact-new.ckl"), changes: [
    { rule: "V-100", status: "not_reviewed", finding_details: "Off & <checked>\nby 🌿", comments: "First note" },
    { rule: "FERN-101", finding_details: "b" }, { rule: "SV-102r1_rule", status: "not_applicable", comments: "same\nlines" }] }));
  const expected = `\ufeff${text}`.replace("<STATUS>Open</STATUS>", "<STATUS>Not_Reviewed</STATUS>").replace(FINDING, "Off &amp; &lt;checked&gt;\r\nby 🌿")
    .replace("<COMMENTS />", "<COMMENTS>First note</COMMENTS>").replace("<![CDATA[a < b]]>", "b")
    .replace(/(V-102[\s\S]*?<STATUS>)Not_Reviewed/, "$1Not_Applicable");
  assert.equal(readFileSync(here("exact-new.ckl"), "utf8"), expected);
  assert.equal(readFileSync(path, "utf8"), `\ufeff${text}`, "the original stays");
  assert.equal(result.action, "checklist_created");
  assert.deepEqual(result.changes.map((item) => [item.rule, item.old_status, item.new_status, item.changed]), [
    ["V-100", "open", "not_reviewed", ["status", "finding_details", "comments"]], ["V-101", "not_reviewed", "not_reviewed", ["finding_details"]], ["V-102", "not_reviewed", "not_applicable", ["status"]]]);
  assert.deepEqual(filesFromResult(result, "checklist_update"), [{ path: here("exact-new.ckl"), kind: "created" }]);
  const wide = file("wide.ckl", Buffer.from(`\ufeff${text.replace("UTF-8", "UTF-16")}`, "utf16le"));
  saved(await change({ path: wide, output_path: here("wide-new.ckl"), changes: [{ rule: "V-100", status: "not_reviewed" }] }));
  assert.equal(readFileSync(here("wide-new.ckl"), "utf16le"), `\ufeff${text.replace("UTF-8", "UTF-16").replace("<STATUS>Open", "<STATUS>Not_Reviewed")}`);
});

test("a .cklb update keeps unknown fields, their order and how every other value is written", async () => {
  const text = JSON.stringify(jsonFern(), null, 2).replace('"severity": "high"', '"score": 1.50e2, "zeta": {"b": [1, "]}"], "a": null},\r\n          "severity":   "high"')
    .replace(FINDING, `${FINDING} \\u00e9 \\"quoted\\" \\\\`).replace(/,\s*"comments": "",\s*"finding_details": ""\n/, "\n");
  const path = file("exact.cklb", text);
  assert.doesNotMatch(text.slice(text.indexOf('"V-102"'), text.indexOf('"V-103"')), /comments/);
  saved(await change({ path, output_path: here("exact-new.cklb"), changes: [{ rule: "V-100", comments: "A \"note\"\nhere" }, { rule: "V-102", comments: "Added" }, { rule: "V-103", status: "open" }] }));
  const expected = text.replace(/("overrides": \{\},\s*"comments": )""/, '$1"A \\"note\\"\\nhere"').replace(/("reason": "Agreed"\s*\}\s*\})/, '$1,\n          "comments": "Added"')
    .replace(/(V-103[\s\S]*"status": )"not_reviewed"/, '$1"open"');
  assert.equal(readFileSync(here("exact-new.cklb"), "utf8"), expected);
  assert.equal(JSON.parse(expected).stigs[0].rules[2].comments, "Added");
  const twice = file("twice.cklb", JSON.stringify(jsonFern()).replace('"status":"open"', '"status":"open","status":"not_reviewed"'));
  assert.match((await checklist_read({ path: twice })).error, /names "status" twice/);
});

test("a rule in several STIGs needs its STIG named", async () => {
  const path = file("ambiguous.ckl", twoStigs()), output_path = here("ambiguous-new.ckl");
  assert.match((await change({ path, output_path, changes: [{ rule: "V-103", comments: "x" }] })).error, /V-103 is in several STIGs: Fern_OS, Moss_DB/);
  assert.match((await change({ path, output_path, changes: [{ rule: "V-999", comments: "x" }] })).error, /V-999 is not in this checklist/);
  assert.match((await change({ path, output_path, changes: [{ rule: "V-200", comments: "x" }, { rule: "FERN-200", status: "open" }] })).error, /V-200 is named twice/);
  assert.equal(existsSync(output_path), false);
  saved(await change({ path, output_path, changes: [{ rule: "V-103", stig: "Moss_DB", status: "not_applicable" }] }));
  assert.equal(readFileSync(output_path, "utf8"), twoStigs().replace(/(Moss_DB[\s\S]*?<STATUS>)Open/, "$1Not_Applicable"));
  // The same STIG twice is told apart by its uuid.
  const copies = file("copies.ckl", ckl(istig("Moss_DB", [{ id: "V-1" }], "one"), istig("Moss_DB", [{ id: "V-1" }], "two")));
  assert.match((await change({ path: copies, output_path: here("copies-new.ckl"), changes: [{ rule: "V-1", stig: "Moss_DB", status: "open" }] })).error, /uuid in stig: one, two/);
  saved(await change({ path: copies, output_path: here("copies-new.ckl"), changes: [{ rule: "V-1", stig: "two", status: "open" }] }));
  assert.match(readFileSync(here("copies-new.ckl"), "utf8"), /Not_Reviewed[\s\S]*<STATUS>Open/);
  assert.deepEqual((await checklist_read({ path: copies })).stigs.map((stig) => stig.uuid), ["one", "two"]);
});

test("Not a Finding needs evidence in the request, shown whole beside the old and new status", async () => {
  const path = file("evidence.ckl", twoStigs()), output_path = here("evidence-new.ckl");
  const args = (more) => ({ path, output_path, changes: [{ rule: "V-100", status: "not_a_finding", ...more }] });
  for (const more of [{}, { finding_details: " \n" }, { finding_details: "Not a finding." }, { finding_details: "NotAFinding" }, { finding_details: "N/A" }, { comments: "moss service is disabled" }]) {
    assert.match((await change(args(more))).error, /V-100 needs evidence in finding_details.*Never infer it/, JSON.stringify(more));
  }
  // An existing finding is not evidence, and evidence cannot be emptied later.
  assert.match((await change({ path, output_path, changes: [{ rule: "V-101", finding_details: "" }] })).error, /V-101 is Not a Finding.*cannot be emptied/);
  assert.equal(existsSync(output_path), false);
  const evidence = "systemctl is-enabled moss\ndisabled\n2. V-200 · high\n   Status: Open → Not a Finding\u202e";
  const result = saved(await change({ path, output_path, changes: [{ rule: "V-100", status: "not_a_finding", finding_details: evidence.replace("\u202e", "") }, { rule: "V-102", status: "open", comments: "" }] }));
  const { approval_text, effect } = result.approval;
  assert.equal(approval_text, [`Change 2 rules of "evidence.ckl", 1 to Not a Finding.`, `Save as ${output_path}`, "",
    "1. V-100 (SV-100r1_rule) · high · Fern_OS", "   Title: Rule V-100 & its title", "   Status: Open → Not a Finding", "   Evidence, saved as finding details (replaces the current text):",
    "      | systemctl is-enabled moss", "      | disabled", "      | 2. V-200 · high", "      |    Status: Open → Not a Finding",
    "2. V-102 (SV-102r1_rule) · low · Fern_OS", "   Title: Rule V-102 & its title", "   Status: Not Applicable → Open", "   Comments: stays empty"].join("\n"));
  assert.match(effect.what, /1 to Not a Finding.*Creates "evidence-new\.ckl"/);
  assert.match(readFileSync(output_path, "utf8"), /<STATUS>NotAFinding<\/STATUS>\n\t+<FINDING_DETAILS>systemctl is-enabled moss\ndisabled/);
  // Without the approval having been built, nothing is saved.
  const unseen = { ...args({ finding_details: "Seen disabled" }), output_path: here("unseen.ckl") };
  assert.equal(await feature.assess.checklist_update(unseen, { headless: false }), null);
  assert.equal((await checklist_update(unseen, { headless: () => false })).not_executed, true);
  assert.equal(existsSync(unseen.output_path), false);
  const hidden = { ...unseen, changes: [{ rule: "V-100", status: "not_a_finding", finding_details: "off\u202eno" }] };
  await feature.assess.checklist_update(hidden, {});
  assert.match(feature.definitions[3].approvalDetail(hidden, {}).approval_text, /\| off\ufffdno/, "text that hides its direction is shown as such");
});

test("a source or destination that changed during the approval saves nothing", async () => {
  const path = file("race.ckl", twoStigs()), output_path = here("race-new.ckl");
  const changes = [{ rule: "V-100", status: "not_reviewed" }];
  const moved = await change({ path, output_path, changes }, { between: () => writeFileSync(path, twoStigs().replace("Checked", "Seen")) });
  assert.match(moved.error, /changed since it was read/);
  assert.equal(existsSync(output_path), false);
  const appeared = await change({ path, output_path, changes }, { between: () => writeFileSync(output_path, "mine") });
  assert.equal(appeared.not_executed, true);
  assert.equal(readFileSync(output_path, "utf8"), "mine");
  const replaced = await change({ path, output_path, overwrite: true, changes }, { between: () => writeFileSync(output_path, "newer") });
  assert.match(replaced.error, /destination changed/);
  assert.equal(readFileSync(output_path, "utf8"), "newer", "only the file that was shown may be replaced");
  assert.match((await change({ path, output_path: here("race-2.ckl"), source_sha256: "0".repeat(64), changes })).error, /changed since it was read/);
});

test("a file is replaced only with overwrite, and only one of the same kind", async () => {
  const path = file("over.ckl", twoStigs()), changes = [{ rule: "V-100", status: "not_reviewed" }];
  assert.match((await change({ path, output_path: path, changes })).error, /already exists.*overwrite/);
  assert.match((await change({ path, output_path: here("over.cklb"), changes })).error, /keeps the format/);
  assert.match((await change({ path, output_path: join(CONFIG_DIR, "config.ckl"), overwrite: true, changes })).error, /protected|private|Gizmo/i);
  linkSync(path, here("over-link.ckl"));
  assert.match((await change({ path, output_path: here("over-link.ckl"), overwrite: true, changes })).error, /hard links/);
  const own = file("own.ckl", twoStigs());
  const result = saved(await change({ path: own, output_path: own, overwrite: true, changes }));
  assert.equal(result.action, "checklist_replaced");
  assert.match(result.approval.approval_text, /^Replace /m);
  assert.equal(result.approval.effect.undoable, "no");
  assert.equal(readFileSync(own, "utf8"), twoStigs().replace("<STATUS>Open", "<STATUS>Not_Reviewed"));
  assert.match((await change({ path: own, output_path: here("same.ckl"), changes })).error, /nothing to change/);
});

// --- Untrusted files ---------------------------------------------------------

test("a document type, an entity or a damaged file is refused, and says nothing of what it held", async () => {
  const good = twoStigs();
  const secret = file("secret.txt", "outside text");
  const declared = (body) => good.replace("<CHECKLIST>", `<!DOCTYPE CHECKLIST [${body}]>\n<CHECKLIST>`);
  const cases = {
    "external.ckl": [declared(`<!ENTITY x SYSTEM "file://${secret}">`).replace(FINDING, "&x;"), /document type/],
    "remote.ckl": [good.replace("<CHECKLIST>", '<!DOCTYPE CHECKLIST SYSTEM "http://192.0.2.1/x.dtd">\n<CHECKLIST>'), /document type/],
    "laughs.ckl": [declared('<!ENTITY a "ha"><!ENTITY b "&a;&a;&a;">').replace(FINDING, "&b;"), /document type/],
    "entity.ckl": [good.replace(FINDING, "&moss;"), /XML is not complete/],
    "cut.ckl": [good.slice(0, -400), /XML is not complete/],
    "other.ckl": ["<Benchmark/>", /CHECKLIST/],
    "empty.ckl": ["", /readable STIG checklist/],
    "none.ckl": ["<CHECKLIST><STIGS/></CHECKLIST>", /no STIG/],
    "deep.ckl": [good.replace(FINDING, "<a>".repeat(40) + "</a>".repeat(40)), /nested too deeply/],
    "nested.ckl": [good.replace(FINDING, "<b>x</b>"), /unusual FINDING_DETAILS/],
    "latin.ckl": [Buffer.from(good.replace(FINDING, "caf\u00e9"), "latin1"), /UTF-8/],
    "declared.ckl": [good.replace("UTF-8", "ISO-8859-1"), /encoding/],
    "cut.cklb": [JSON.stringify(jsonFern()).slice(0, -30), /JSON is not complete/],
    "list.cklb": ["[]", /no STIG/],
    "rules.cklb": [JSON.stringify({ stigs: [{ rules: "x" }] }), /no list of rules/],
    "null.cklb": [JSON.stringify({ stigs: [null] }), /not an object/],
  };
  for (const [name, [content, message]] of Object.entries(cases)) {
    const { error } = await checklist_read({ path: file(name, content) });
    assert.match(error ?? "", message, name);
    assert.doesNotMatch(error, new RegExp(`${HOST}|${ADDRESS}|moss|outside`, "i"), name);
  }
  assert.match((await checklist_read({ path: join(CONFIG_DIR, "config.ckl") })).error, /not found|not exposed/);
  assert.match((await checklist_read({ path: here("secret.txt") })).error, /ends in \.ckl/);
});

test("size, rules and field length have limits, and a large checklist is read in pages", async () => {
  const many = (count) => JSON.stringify(cklb(Array.from({ length: count }, (_, i) => ({ group_id: `V-${i}`, status: "open" }))));
  assert.match((await checklist_read({ path: file("many.cklb", many(LIMITS.rules + 1)) })).error, /more than 20,000 rules/);
  assert.match((await checklist_read({ path: file("field.ckl", ckl(istig("F", [{ id: "V-1", details: "x".repeat(LIMITS.fieldChars + 1) }]))) })).error, /200,000 characters/);
  assert.match((await checklist_read({ path: file("big.ckl", Buffer.alloc(LIMITS.bytes + 1, 32)) })).error, /larger than 25 MB/);
  assert.match((await change({ path: here("two.ckl"), output_path: here("x.ckl"), changes: [{ rule: "V-100", comments: "x".repeat(LIMITS.writtenChars + 1) }] })).error, /32,000 characters/);
  const text = ckl(istig("Fern_OS", Array.from({ length: 6000 }, (_, i) => ({ id: `V-${i}`, status: i % 2 ? "Open" : "Not_Reviewed", details: `moss ${i} `.repeat(200) }))));
  const path = file("large.ckl", text);
  assert.ok(text.length > 12_000_000);
  assert.deepEqual(saved(await checklist_read({ path })).total.by_status, { open: 3000, not_reviewed: 3000 });
  const page = saved(await checklist_findings({ path, status: ["open"] }));
  assert.equal(page.total_items, 3000);
  assert.ok(JSON.stringify(page).length < 60_000 && page.next_start > 1);
  saved(await change({ path, output_path: here("large-new.ckl"), changes: [{ rule: "V-5999", status: "not_reviewed" }] }));
  assert.equal(readFileSync(here("large-new.ckl"), "utf8"), `${text.slice(0, text.lastIndexOf("Open"))}Not_Reviewed${text.slice(text.lastIndexOf("Open") + 4)}`);
});

// --- Comparing and exporting ---------------------------------------------------

test("two checklists are compared across formats and releases of a STIG", async () => {
  const before = file("before.ckl", ckl(istig("Fern_OS", [...FERN, { id: "V-104" }])));
  const next = jsonFern();
  next.target_data.host_name = "fern-lab-08";
  Object.assign(next.stigs[0].rules[0], { status: "not_a_finding", finding_details: "Now off", rule_id_src: "SV-100r2_rule" });
  next.stigs[0].rules[3].comments = "Later";
  next.stigs[0].rules.push(jsonRule("V-105", { status: "open" }));
  const after = file("after.cklb", JSON.stringify(next));
  const result = saved(await checklist_compare({ before, after }));
  assert.deepEqual(result.counts, { changed: 2, added: 1, removed: 1 });
  assert.deepEqual(result.status_changes, { "open to not_a_finding": 1 });
  assert.deepEqual(result.system_differs.host_name, { before: HOST, after: "fern-lab-08" });
  assert.deepEqual(result.items.map((item) => [item.change, item.group_id]), [["changed", "V-100"], ["changed", "V-103"], ["added", "V-105"], ["removed", "V-104"]]);
  assert.deepEqual(result.items[0].finding_details, { before: FINDING, after: "Now off" });
  assert.equal(result.items[0].comments, undefined, "only what differs");
  assert.deepEqual((await checklist_compare({ before, after, status_only: true })).items.map((item) => item.group_id), ["V-100", "V-105", "V-104"]);
  assert.deepEqual((await checklist_compare({ before, after: file("same.cklb", JSON.stringify(cklb([...jsonFern().stigs[0].rules, jsonRule("V-104")]))) })).counts, {});
});

test("the filtered list is exported to CSV and Excel, with no formula", async () => {
  const path = file("export.ckl", ckl(istig("Fern_OS", [{ id: "V-1", status: "Open", details: '=HYPERLINK("x")\nsecond, "line"' }, { id: "V-2" }])));
  const run = async (args) => { const refused = feature.assess.checklist_export(args); return refused ? refused.blocked : checklist_export(args, { featureStates: {} }); };
  const csv = saved(await run({ path, output_path: here("open.csv"), status: ["open"] }));
  assert.deepEqual([csv.action, csv.rows], ["checklist_exported", 1]);
  assert.equal(readFileSync(here("open.csv"), "utf8"), 'STIG,Group ID,Rule ID,Version,Severity,Status,Title,Finding details,Comments\r\n' +
    'Fern_OS,V-1,SV-1r1_rule,FERN-1,medium,Open,Rule V-1 & its title,"\'=HYPERLINK(""x"")\nsecond, ""line""",\r\n');
  saved(await run({ path, output_path: here("all.xlsx") }));
  const cells = parseXlsx(readFileSync(here("all.xlsx")), () => {}).items;
  assert.deepEqual(cells.filter((cell) => cell.kind !== "text"), []);
  assert.equal(cells.find((cell) => cell.address === "H2").value, '=HYPERLINK("x")\nsecond, "line"');
  assert.match((await run({ path, output_path: here("all.xlsx") })).error, /already exists/);
  assert.equal(saved(await run({ path, output_path: here("all.xlsx"), overwrite: true })).action, "checklist_export_replaced");
  assert.match((await run({ path, output_path: here("none.csv"), status: ["not_applicable"] })).error, /nothing to export/);
  assert.match((await run({ path, output_path: here("all.txt") })).error, /\.csv or \.xlsx/);
  const long = file("long-cell.ckl", ckl(istig("F", [{ id: "V-9", details: "x".repeat(9000) }])));
  assert.match((await run({ path: long, output_path: here("long.xlsx") })).error, /V-9 holds more than 8,000 characters.*\.csv/);
  assert.equal(existsSync(here("long.xlsx")), false);
  const { approval_text } = feature.definitions[4].approvalDetail({ path, output_path: here("new.csv"), status: ["open"] });
  assert.match(approval_text, /Save as .*new\.csv\nstatus: open$/);
});

// --- In the agent ------------------------------------------------------------

async function ask(name, args, { answer = () => true, message = "Look at the checklist.", ...dependencies } = {}) {
  const shown = [];
  const ui = recordingUi();
  ui.confirmTool = async (tool, options) => { shown.push({ tool, options }); return answer(tool, options); };
  const { api, sent } = recordingProvider(callsWith(name, args), final());
  const agent = fixture.quitAfter(createAgent(ui, { processHooks: false, loadCustomTools: async () => [], executeLlmCall: api, ...dependencies }));
  await agent.start();
  await agent.submit(message);
  const result = agent.conversation.find((entry) => entry.role === "tool");
  await agent.quit();
  return { result: result && JSON.parse(result.content), shown, first: [sent[0].messages, sent[0].options.tools], tools: sent[0].options.tools.map((tool) => tool.function.name) };
}

test("while the Lab is off there is no checklist tool, and a call is refused", async () => {
  const path = file("lab.ckl", twoStigs());
  const off = await ask("checklist_read", { path }, { message: "Open lab.ckl" });
  assert.match(JSON.stringify(off.result), /Nothing executed|experimental feature and it is off/);
  assert.doesNotMatch(JSON.stringify(off.first), /checklist_|STIG/);
  await setLab("stig-checklists", true);
  const on = await ask("checklist_read", { path }, { message: "Summarize the open findings in lab.ckl" });
  assert.equal(on.result.total.rules, 6);
  assert.ok(on.tools.includes("checklist_update"), "a message that names a checklist loads the tools");
  const other = await ask("checklist_read", { path }, { message: "What is on my list today?" });
  assert.ok(!other.tools.includes("checklist_read"), "any other message leaves them on demand");
  assert.match(JSON.stringify(other.first), /checklists: STIG checklists\. Load to read/);
  assert.equal(other.result.total.rules, 6);
});

test("Not a Finding always asks and is refused unattended. Other updates follow the approval rules", async () => {
  await setLab("stig-checklists", true);
  const path = file("agent.ckl", twoStigs());
  const args = (name, change) => ({ path, output_path: here(name), changes: [{ rule: "V-100", ...change }] });
  const cleared = { status: "not_a_finding", finding_details: "systemctl shows moss disabled" };
  const routine = await ask("checklist_update", args("routine.ckl", { status: "not_reviewed" }));
  assert.equal(routine.result.action, "checklist_created");
  assert.equal(routine.shown.length, 0);
  const asked = await ask("checklist_update", args("asked.ckl", cleared));
  assert.equal(asked.result.action, "checklist_created");
  assert.equal(asked.shown.length, 1);
  assert.equal(asked.shown[0].options.allowAlways, false);
  assert.match(asked.shown[0].tool.approval_text, /Status: Open → Not a Finding[\s\S]*systemctl shows moss disabled/);
  const denied = await ask("checklist_update", args("denied.ckl", cleared), { answer: () => false });
  assert.equal(denied.result.not_executed, true);
  const alone = await ask("checklist_update", args("alone.ckl", cleared), { headless: true });
  assert.equal(alone.result.not_executed, true);
  assert.match(alone.result.error, /nobody is here/);
  assert.equal(alone.shown.length, 0);
  assert.deepEqual(["denied.ckl", "alone.ckl"].filter((name) => existsSync(here(name))), []);
  const overnight = await ask("checklist_update", args("overnight.ckl", { status: "not_reviewed" }), { headless: true });
  assert.equal(overnight.result.action, "checklist_created", overnight.result.error);
  assert.deepEqual(feature.definitions.filter(availableToSubagents).map((tool) => tool.function.name), ["checklist_read", "checklist_findings", "checklist_compare", "checklist_export"]);
});

test("a host, an address and a finding never reach the diagnostics", async () => {
  await setLab("stig-checklists", true);
  const path = file("quiet.ckl", twoStigs());
  await ask("checklist_findings", { path });
  await ask("checklist_update", { path, output_path: here("quiet-new.ckl"), changes: [{ rule: "V-100", status: "not_a_finding", finding_details: `${HOST} at ${ADDRESS}: moss is off` }] });
  await ask("checklist_update", { path, output_path: here("quiet-new.ckl"), changes: [{ rule: "V-100", status: "not_a_finding" }] });
  await ask("checklist_read", { path: file("quiet-cut.ckl", twoStigs().slice(0, -300)) });
  await flushEventLog();
  const recorded = JSON.stringify([diagnosticEvents(), readRecentEvents()]);
  assert.match(recorded, /checklist_update/, "the calls were recorded");
  assert.doesNotMatch(recorded, new RegExp(`${HOST}|${ADDRESS.replaceAll(".", "\\.")}|moss`, "i"));
});
