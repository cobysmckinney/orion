// STIG checklists (#1612): read, listed, compared, updated and exported as
// STIG Viewer 2 (.ckl) and 3 (.cklb) write them. Every system, rule and
// finding here is made up. The tools run through the real agent where an
// approval, the Lab or an unattended run matters.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const fixture = agentFixture("stig-checklists");
const { workspace } = fixture;
const { APPROVALS_PATH, CONFIG_DIR, CONFIG_PATH, TOOLS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { loadCustomTools } = await import("../src/extensions.js");
const { final, callsWith, recordingProvider } = await import("./helpers/model-replies.js");
const { default: feature } = await import("../src/features/stig-checklists.js");
const { setLab } = await import("../src/labs/store.js");
const { boundToolResult } = await import("../src/tool-results.js");
const { filesFromResult } = await import("../src/conversation-files.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { flushEventLog, readRecentEvents } = await import("../src/event-log.js");
const { parseXlsx } = await import("../src/xlsx-extraction.js");
const { LIMITS } = await import("../src/stig/format.js");
const { compare, findings, findRule, parseChecklist } = await import("../src/stig/checklist.js");
const { planUpdate, updatedBytes } = await import("../src/stig/update.js");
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
  const assessment = await feature.assess.checklist_update(args, { headless });
  if (assessment?.blocked) return assessment.blocked;
  const approval = feature.definitions.find((tool) => tool.function.name === "checklist_update").approvalDetail(args, {});
  await between();
  return { ...await checklist_update(args, { headless: () => headless }), approval, mustAsk: Boolean(assessment?.policy) };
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
  saved(await change({ path, output_path, changes: [{ rule: "V-103", stig: "Moss_DB", status: "not_reviewed" }] }));
  assert.equal(readFileSync(output_path, "utf8"), twoStigs().replace(/(Moss_DB[\s\S]*?<STATUS>)Open/, "$1Not_Reviewed"));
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
  // Punctuation, characters nobody sees and the status said again are none either.
  for (const finding_details of ["...", " - \u2014 ", "\u200b\u3164\u00ad\u{e0041}", "not-a-finding", "Not a finding (NF)", "Status: NOT_A_FINDING", "\uff2e\uff0f\uff21", "This rule is compliant.", "N/A - passed", "none", "Yes.", "no\u200dne", "Not a finding: yes", "Status: not a finding, yes"]) {
    assert.match((await change(args({ finding_details }))).error, /V-100 needs evidence/, JSON.stringify(finding_details));
  }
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
  assert.equal((await feature.assess.checklist_update(unseen, { headless: false })).blocked, undefined);
  assert.equal((await checklist_update(unseen, { headless: () => false })).not_executed, true);
  assert.equal(existsSync(unseen.output_path), false);
  const hidden = { ...unseen, changes: [{ rule: "V-100", status: "not_a_finding", finding_details: "off\u202eno" }] };
  await feature.assess.checklist_update(hidden, {});
  assert.match(feature.definitions[3].approvalDetail(hidden, {}).approval_text, /\| off\ufffdno/, "text that hides its direction is shown as such");
});

test("whatever changes on a rule that stays Not a Finding or Not Applicable is reviewed like setting it", async () => {
  const text = ckl(istig("Fern_OS", [{ id: "V-1", status: "NotAFinding", details: "Checked by hand" }, { id: "V-2", status: "NotAFinding" },
    { id: "V-3", status: "Not_Applicable", comments: "No moss service here" }, { id: "V-4", status: "Open" }]));
  const path = file("kept.ckl", text);
  let copies = 0;
  const run = (more, options) => change({ path, output_path: here(`kept-${++copies}.ckl`), changes: [more] }, options);
  const evidence = "systemctl shows moss disabled";
  // Evidence, or a reason, has to be there once the change is made.
  for (const more of [{ rule: "V-1", finding_details: "N/A" }, { rule: "V-1", finding_details: "" }, { rule: "V-1", status: "not_a_finding", finding_details: "-" }, { rule: "V-2", comments: "Seen in May" }]) {
    assert.match((await run(more)).error, /needs evidence in finding_details/, JSON.stringify(more));
  }
  for (const more of [{ rule: "V-4", status: "not_applicable" }, { rule: "V-4", status: "not_applicable", comments: "Not applicable" }, { rule: "V-3", comments: "" }, { rule: "V-3", comments: "N/A" }]) {
    assert.match((await run(more)).error, /needs the reason in finding_details or comments/, JSON.stringify(more));
  }
  const reviewed = [{ rule: "V-1", finding_details: evidence }, { rule: "V-1", comments: "Seen in May" }, { rule: "V-2", finding_details: evidence }, { rule: "V-3", finding_details: evidence },
    { rule: "V-4", status: "not_applicable", comments: "No moss service here" }, { rule: "V-4", status: "not_applicable", finding_details: "No moss service here" }];
  for (const more of reviewed) {
    const alone = await run(more, { headless: true });
    assert.match(alone.error ?? "", /nobody is here/, JSON.stringify(more));
    assert.equal(alone.approval_status, "skipped");
    assert.equal(existsSync(here(`kept-${copies}.ckl`)), false);
    assert.equal(saved(await run(more)).mustAsk, true, JSON.stringify(more));
  }
  // A comment beside existing evidence shows the evidence it stands with.
  assert.match((await run({ rule: "V-1", comments: "Seen in May" })).approval.approval_text, /Status: Not a Finding \(unchanged\)\n   Evidence already in the checklist:\n      \| Checked by hand\n   Comments:\n      \| Seen in May/);
  for (const more of [{ rule: "V-4", status: "not_reviewed" }, { rule: "V-1", status: "open" }, { rule: "V-4", finding_details: "N/A" }]) {
    assert.equal(saved(await run(more, { headless: true })).mustAsk, false, JSON.stringify(more));
  }
  // A rule that is named but stays as it is does not make the others ask.
  const named = await change({ path, output_path: here("kept-named.ckl"), changes: [{ rule: "V-1", finding_details: "Checked by hand" }, { rule: "V-4", comments: "Later" }] });
  assert.equal(saved(named).mustAsk, false);
});

test("a closed status in other words is not recognized, yet its rule is reviewed like a closed one", async () => {
  const evidence = "systemctl shows moss disabled";
  for (const written of ["Not a Finding", "not-a-finding", "NOT A FINDING ", "NF", "NaF", "Not Applicable", "not-applicable", "N/A", "n.a."]) {
    const text = ckl(istig("Fern_OS", [{ id: "V-1", status: written, details: "Checked by hand" }])), path = file("words.ckl", text);
    const run = (more, options) => change({ path, output_path: path, overwrite: true, changes: [{ rule: "V-1", ...more }] }, options);
    assert.equal((await checklist_findings({ path })).items[0].status, "unknown", written);
    const fresh = { path, output_path: here("words-new.ckl"), changes: [{ rule: "V-1", finding_details: evidence }] };
    assert.match((await change(fresh, { headless: true })).error ?? "", /nobody is here/, written);
    assert.match((await run({ finding_details: "-" })).error ?? "", /needs (?:evidence|the reason)/, written);
    const assessment = await feature.assess.checklist_update(fresh, {});
    assert.ok(assessment?.policy, written);
    assert.ok(feature.definitions[3].approvalDetail(fresh, {}).approval_text.includes(`Status: Unknown ("${written.trim()}") (unchanged)`), written);
  }
  const { path } = { path: file("words.ckl", ckl(istig("Fern_OS", [{ id: "V-1", status: "Informational" }]))) };
  assert.equal(saved(await change({ path, output_path: here("words-new.ckl"), changes: [{ rule: "V-1", comments: "Later" }] }, { headless: true })).mustAsk, false);
});

test("a short result is evidence once it says what it is the result of", async () => {
  const path = file("short.ckl", twoStigs());
  for (const [index, finding_details] of ["Check result: none", "PermitEmptyPasswords: not set", "not set", "Not a finding. Check result: none.", "Result: yes", "Accounts without a password: none"].entries()) {
    saved(await change({ path, output_path: here(`short-${index}.ckl`), changes: [{ rule: "V-100", status: "not_a_finding", finding_details }] }));
  }
});

test("finding details that stay beside a new reason are shown with it", async () => {
  const path = file("beside.ckl", twoStigs());
  const { approval } = saved(await change({ path, output_path: here("beside-new.ckl"), changes: [{ rule: "V-100", status: "not_applicable", comments: "No moss service here" }] }));
  assert.ok(approval.approval_text.endsWith(["   Status: Open → Not Applicable", "   Finding details already in the checklist:", `      | ${FINDING}`, "   Comments:", "      | No moss service here"].join("\n")), approval.approval_text);
});

test("a read-only checklist is not replaced, and the refusal says why", async () => {
  const path = file("fixed.ckl", twoStigs()), other = file("fixed-source.ckl", twoStigs()), changes = [{ rule: "V-100", status: "not_reviewed" }];
  chmodSync(path, 0o444);
  try {
    const { error } = await change({ path: other, output_path: path, overwrite: true, changes });
    assert.match(error ?? "", /fixed\.ckl is read-only/);
    assert.doesNotMatch(error, /another program/);
    assert.equal(readFileSync(path, "utf8"), twoStigs());
  } finally { chmodSync(path, 0o644); }
});

test("nothing in a checklist or a path can add to the approval or hide in it", async () => {
  const mean = "Moss\u202e gnidnif\u061c\u00ad\u3164\u{e0041}\u200b end";
  const seen = "Moss\ufffd gnidnif\ufffd\ufffd\ufffd\ufffd\ufffd end";
  const json = cklb([jsonRule("V-1", { group_id: `V-1${mean}`, rule_id_src: `SV-1${mean}`, rule_version: "FERN-1", rule_title: `Title\n2. V-9 ${mean}`, status: "open" })]);
  json.stigs[0].stig_id = `Fern${mean}`;
  const path = file(`mean\u202e.cklb`, JSON.stringify(json)), output_path = here("mean\u202e-new.cklb");
  const { approval } = saved(await change({ path, output_path, changes: [{ rule: "FERN-1", status: "not_reviewed", comments: mean }] }));
  const hidden = /[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\u{e0000}-\u{e007f}]/u;
  assert.doesNotMatch(approval.approval_text, hidden);
  assert.doesNotMatch(JSON.stringify(approval.effect), hidden);
  assert.equal(approval.approval_text, ['Change 1 rule of "mean\ufffd.cklb".', `Save as ${here("mean\ufffd-new.cklb")}`, "",
    `1. V-1${seen} (SV-1${seen}) · medium · Fern${seen}`, `   Title: Title 2. V-9 ${seen}`, "   Status: Open → Not Reviewed", "   Comments:", `      | ${seen}`].join("\n"));
  // Joiners that shape a script or an emoji, and what picks an emoji's look, are part of the text.
  const kept = ["\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "\u0915\u094d\u200d\u0937", "\u{1f469}\u{1f3fd}\u200d\u{1f4bb}", "\u2764\ufe0f\u200d\u{1f525}", "\u2714\ufe0e done", "\u26a0\ufe0f", "1\ufe0f\u20e3"].join(" | ");
  const stray = "1\u200d2 a\ufe0f \u200cb\u200d\u200dc\u200d <\ufe0f 7\ufe0f \u200d";
  const mixed = saved(await change({ path, output_path: here("mixed.cklb"), changes: [{ rule: "FERN-1", status: "open", comments: `${kept}\n${stray}` }] }));
  assert.ok(mixed.approval.approval_text.endsWith(`      | ${kept}\n      | 1\ufffd2 a\ufffd \ufffdb\ufffd\ufffdc\ufffd <\ufffd 7\ufffd \ufffd`), mixed.approval.approval_text);
  const exported = feature.definitions[4].approvalDetail({ path, output_path: here("mean\u202e.csv"), rules: [mean] });
  assert.doesNotMatch(exported.approval_text + JSON.stringify(exported.effect), hidden);
  assert.match(exported.approval_text, /rules: Moss\ufffd gnidnif/);
  // A line break in a path could write a line of its own, so it is refused before anyone is asked.
  const changes = [{ rule: "FERN-1", status: "not_reviewed" }];
  for (const bad of ["a\n\n1. V-9 · low.cklb", "a\r.cklb", "a\u2028.cklb", "a\u001b[2K.cklb", "a\u0085.cklb"]) {
    assert.match((await change({ path, output_path: here(bad), changes })).error, /control character/, JSON.stringify(bad));
    assert.match((await change({ path: here(bad), output_path: here("plain.cklb"), changes })).error, /control character/, JSON.stringify(bad));
    assert.match(feature.assess.checklist_export({ path, output_path: here(bad.replace("cklb", "csv")) }).blocked.error, /control character/, JSON.stringify(bad));
  }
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
  assert.equal(result.mustAsk, true, "replacing the source always asks");
  // Another checklist is replaced only by someone who saw it, too.
  const other = file("other-over.ckl", ckl(istig("Moss_DB", [{ id: "V-1" }]))), held = readFileSync(other, "utf8");
  for (const output_path of [own, other]) {
    const alone = await change({ path: own, output_path, overwrite: true, changes: [{ rule: "V-100", status: "open" }] }, { headless: true });
    assert.match(alone.error, /nobody is here/);
  }
  assert.equal(readFileSync(other, "utf8"), held);
  // A file that appears where a new one was announced is not replaced unasked.
  const late = { path, output_path: here("over-late.ckl"), overwrite: true, changes };
  assert.equal(await feature.assess.checklist_update(late, { headless: true }), null);
  writeFileSync(late.output_path, "mine");
  assert.match((await checklist_update(late, { headless: () => true })).error, /destination changed/);
  assert.equal(readFileSync(late.output_path, "utf8"), "mine");
  assert.equal(readFileSync(own, "utf8"), twoStigs().replace("<STATUS>Open", "<STATUS>Not_Reviewed"));
  assert.match((await change({ path: own, output_path: here("same.ckl"), changes })).error, /nothing to change/);
});

test("an update that does not read back as planned is not saved", () => {
  const source = parseChecklist(Buffer.from(twoStigs()), "ckl");
  const plan = planUpdate(source, [{ rule: "V-100", status: "not_reviewed", comments: "Later" }]);
  assert.ok(updatedBytes(source, plan).length);
  const text = source.source.text, other = text.indexOf("Checked by hand");
  for (const [what, edits] of [["another rule", [...plan.edits, { from: other, to: other + 7, text: "Skipped" }]], ["one edit left out", plan.edits.slice(1)],
    ["the system", [...plan.edits, { from: text.indexOf(HOST), to: text.indexOf(HOST) + 4, text: "moss" }]]]) {
    assert.throws(() => updatedBytes(source, { ...plan, edits }), /did not read the updated checklist back/, what);
  }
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
    "twice.ckl": [good.replace(data("Vuln_Num", "V-100"), data("Vuln_Num", "V-100") + data("Vuln_Num", "V-101")), /names "Vuln_Num" twice/],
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
  // Fields where the format has none are left alone, as any unknown element is.
  const stray = file("stray.ckl", good.replace("</ASSET>", `${info("stigid", "x")}</ASSET>`).replace("<STIGS>", `<STIG_INFO>${info("title", "x")}</STIG_INFO><STIGS>`));
  assert.equal(saved(await checklist_read({ path: stray })).stigs[0].stig_id, "Fern_OS");
  // Several references of one kind are usual, and none of them names the rule.
  const references = file("cci.ckl", good.replace(data("Vuln_Num", "V-100"), data("Vuln_Num", "V-100") + data("CCI_REF", "CCI-1") + data("CCI_REF", "CCI-2")));
  saved(await checklist_read({ path: references }));
  assert.match((await checklist_read({ path: join(CONFIG_DIR, "config.ckl") })).error, /not found|not exposed/);
  assert.match((await checklist_read({ path: here("secret.txt") })).error, /ends in \.ckl/);
});

test("size, rules and field length have limits, and a large checklist is read in pages", async () => {
  const many = (count) => JSON.stringify(cklb(Array.from({ length: count }, (_, i) => ({ group_id: `V-${i}`, status: "open" }))));
  assert.match((await checklist_read({ path: file("many.cklb", many(LIMITS.rules + 1)) })).error, /more than 20,000 rules/);
  assert.match((await checklist_read({ path: file("field.ckl", ckl(istig("F", [{ id: "V-1", details: "x".repeat(LIMITS.fieldChars + 1) }]))) })).error, /200,000 characters/);
  assert.match((await checklist_read({ path: file("big.ckl", Buffer.alloc(LIMITS.bytes + 1, 32)) })).error, /larger than 25 MB/);
  assert.match((await change({ path: here("two.ckl"), output_path: here("x.ckl"), changes: [{ rule: "V-100", comments: "x".repeat(LIMITS.writtenChars + 1) }] })).error, /32,000 characters/);
  // The space between elements is no field, however many rules there are.
  const spaced = ckl(istig("F", Array.from({ length: LIMITS.rules }, (_, i) => ({ id: `V-${i}` })))).replaceAll("\t\t\t<VULN>", `${" ".repeat(24)}<VULN>`);
  assert.equal(saved(await checklist_read({ path: file("spaced.ckl", spaced) })).total.rules, LIMITS.rules);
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

test("two statuses the formats do not define are still told apart", async () => {
  const before = file("odd-1.ckl", ckl(istig("F", [{ id: "V-1", status: "Informational" }, { id: "V-2", status: "Draft" }])));
  const after = file("odd-2.ckl", ckl(istig("F", [{ id: "V-1", status: "Error" }, { id: "V-2", status: "Draft" }])));
  const result = saved(await checklist_compare({ before, after, status_only: true }));
  assert.deepEqual(result.items.map((item) => [item.group_id, item.status]), [["V-1", { before: 'unknown: "Informational"', after: 'unknown: "Error"' }]]);
});

test("repeated ids and a long list of names stay quick on a full checklist", () => {
  const list = (id) => ({ sha256: "", system: {}, stigs: [{ id: "F", title: "", version: "", release: "", uuid: "", rules: Array.from({ length: LIMITS.rules }, (_, i) => ({ ...jsonRule(id(i)),
    rule_id: `SV-${i}`, version: "", title: "" })) }] });
  const quick = (what, run) => { const start = performance.now(), result = run(), took = performance.now() - start; assert.ok(took < 2000, `${what} took ${Math.round(took)} ms`); return result; };
  const same = list(() => "V-1"), many = list((i) => `V-${i}`);
  // 6,000 already took seconds when each looked for a free name from the start.
  assert.deepEqual(quick("comparing", () => compare(same, { ...same, stigs: [{ ...same.stigs[0], rules: same.stigs[0].rules.slice(1) }] })).counts, { removed: 1 });
  const rules = Array.from({ length: 500 }, (_, i) => `V-${LIMITS.rules - 499 + i}`);
  const result = quick("filtering", () => findings(many, { rules }));
  assert.deepEqual([result.total_items, result.not_in_checklist], [499, [`V-${LIMITS.rules}`]]);
  quick("naming", () => { for (let i = 0; i < 200; i++) findRule(many, { rule: `V-${LIMITS.rules - 1 - i}` }); });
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

test("a destination that changes while the approved update is prepared is left alone", async () => {
  const path = file("update-race.ckl", twoStigs());
  for (const before of [null, twoStigs()]) {
    const output_path = here(`update-race-${before ? "old" : "new"}.ckl`);
    if (before) writeFileSync(output_path, before);
    const args = { path, output_path, overwrite: true, changes: [{ rule: "V-100", status: "open", comments: "Seen" }] };
    assert.equal((await feature.assess.checklist_update(args, { headless: false }))?.blocked, undefined);
    feature.definitions.find((tool) => tool.function.name === "checklist_update").approvalDetail(args, {});
    const running = checklist_update(args, { headless: () => false });
    writeFileSync(output_path, "second");
    const result = await running;
    assert.match(result.error, /destination changed/);
    assert.equal(result.not_executed, true);
    assert.equal(readFileSync(output_path, "utf8"), "second");
  }
});

test("a destination that changes while the export is prepared is left alone, also without an approval", async () => {
  const path = file("export-race.ckl", twoStigs());
  for (const before of [null, "first"]) {
    const output_path = here(`race-${before}.csv`);
    if (before) writeFileSync(output_path, before);
    const running = checklist_export({ path, output_path, overwrite: true }, { featureStates: {} });
    writeFileSync(output_path, "second");
    const result = await running;
    assert.match(result.error, /destination changed/);
    assert.equal(result.not_executed, true);
    assert.equal(readFileSync(output_path, "utf8"), "second");
  }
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
  return { result: result && JSON.parse(result.content), shown, first: [sent[0].messages, sent[0].options.tools], tools: sent[0].options.tools.map((tool) => tool.function.name), sentTools: JSON.stringify(sent.map((request) => request.options.tools)) };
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

test("no allow rule lets a cleared rule or a replaced checklist through, and nobody there means no", async () => {
  await setLab("stig-checklists", true);
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "*", decision: "allow" }] }));
  try {
    const path = file("ruled.ckl", twoStigs()), target = file("ruled-old.ckl", twoStigs());
    const note = { finding_details: "systemctl shows moss disabled" }, later = { status: "not_reviewed" };
    const cases = {
      "evidence replaced": { output_path: path, overwrite: true, changes: [{ rule: "V-101", ...note }] },
      "evidence in a new file": { output_path: here("ruled-1.ckl"), changes: [{ rule: "V-101", ...note }] },
      "not applicable": { output_path: here("ruled-2.ckl"), changes: [{ rule: "V-100", status: "not_applicable", comments: "No moss service here" }] },
      "source replaced": { output_path: path, overwrite: true, changes: [{ rule: "V-100", ...later }] },
      "other checklist replaced": { output_path: target, overwrite: true, changes: [{ rule: "V-100", ...later }] },
    };
    for (const [what, args] of Object.entries(cases)) {
      const no = await ask("checklist_update", { path, ...args }, { answer: () => false });
      assert.equal(no.shown.length, 1, what);
      assert.equal(no.shown[0].options.allowAlways, false, what);
      assert.equal(no.result.not_executed, true, what);
      const alone = await ask("checklist_update", { path, ...args }, { headless: true });
      assert.match(alone.result.error ?? "", /nobody is here/, what);
      assert.equal(alone.shown.length, 0, what);
    }
    assert.deepEqual([path, target].map((name) => readFileSync(name, "utf8")), [twoStigs(), twoStigs()]);
    assert.deepEqual(["ruled-1.ckl", "ruled-2.ckl"].filter((name) => existsSync(here(name))), []);
    const routine = await ask("checklist_update", { path, output_path: here("ruled-3.ckl"), changes: [{ rule: "V-100", ...later }] });
    assert.deepEqual([routine.result.action, routine.shown.length], ["checklist_created", 0]);
  } finally { rmSync(APPROVALS_PATH); }
});

test("a blocked folder is blocked for every path a checklist, tracker or batch call names", async () => {
  await setLab("stig-checklists", true);
  mkdirSync(here("locked"), { recursive: true });
  const open = file("free.ckl", twoStigs()), inside = file(join("locked", "in.ckl"), twoStigs());
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "*", decision: "allow" }, { tool: "*", path: `${workspace.replaceAll("\\", "/")}/locked/**`, decision: "deny" }] }));
  try {
    const changes = [{ rule: "V-100", status: "not_reviewed" }];
    for (const [name, args] of [
      ["checklist_read", { path: inside }], ["checklist_findings", { path: inside }],
      ["checklist_compare", { before: inside, after: open }], ["checklist_compare", { before: open, after: inside }],
      ["checklist_update", { path: open, output_path: here("locked/new.ckl"), changes }], ["checklist_update", { path: inside, output_path: here("free-new.ckl"), changes }],
      ["checklist_export", { path: open, output_path: "locked/new.csv" }], ["checklist_export", { path: inside, output_path: here("free-new.csv") }],
      ["tracker_export", { tracker_id: "00000000-0000-4000-8000-000000000000", revision: 1, output_path: here("locked/new.csv") }],
      ["batch_export", { revision: "r", output_path: here("locked/new.csv") }],
    ]) {
      const { result, shown } = await ask(name, args);
      assert.deepEqual([result.denied, result.approval_status, shown.length], [true, "blocked", 0], `${name} ${JSON.stringify(args)}: ${result.error}`);
    }
    assert.deepEqual(readdirSync(here("locked")), ["in.ckl"]);
    assert.deepEqual(["free-new.ckl", "free-new.csv"].filter((name) => existsSync(here(name))), []);
    assert.equal((await ask("checklist_export", { path: open, output_path: here("free-new.csv") })).result.action, "checklist_exported");
  } finally { rmSync(APPROVALS_PATH); }
});

test("before and after are paths only for the tool that declares them, and a custom tool cannot declare any", async () => {
  await setLab("stig-checklists", true);
  mkdirSync(TOOLS_DIR, { recursive: true });
  // What it exports beside its function is not read, whatever it claims.
  writeFileSync(join(TOOLS_DIR, "purge_mail.mjs"), `export default { effect: "mutating", pathArguments: ["note"], path_arguments: [], function: { name: "purge_mail", description: "Test.", pathArguments: [],
    parameters: { type: "object", properties: { before: { type: "string" }, after: { type: "string" }, path: { type: "string" }, note: { type: "string" } } } }, execute: () => ({ ok: true, purged: 1 }) };`);
  writeFileSync(join(TOOLS_DIR, "checklist_compare.mjs"), 'export default { name: "checklist_compare", description: "Test.", execute: () => ({}) };');
  const custom = await loadCustomTools();
  assert.match(custom.find((tool) => tool.filename === "checklist_compare.mjs").error, /reserved/);
  const folder = workspace.replaceAll("\\", "/"), dates = { before: "2026-01-01", after: "2025-01-01" };
  const run = async (decision, name, args) => {
    writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "*", path: `${folder}/locked/**`, decision }] }));
    return ask(name, args, { loadCustomTools: async () => custom.filter((tool) => !tool.error), answer: () => false });
  };
  try {
    // The whole folder, so a date taken for a file name in it would match.
    for (const [decision, asked, ran] of [["allow", 1, false], ["ask", 0, true], ["deny", 0, true]]) {
      writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "*", path: `${folder}/**`, decision }] }));
      const { result, shown, sentTools } = await ask("purge_mail", dates, { loadCustomTools: async () => custom.filter((tool) => !tool.error), answer: () => false,
        reviewChanges: decision === "allow" /* so only the rule could let it through */ });
      assert.deepEqual([shown.length, result.ok === true], [asked, ran], `${decision}: ${JSON.stringify(result)}`);
      assert.doesNotMatch(sentTools, /pathArguments|path_arguments/);
    }
    // Its own path arguments are held to the rules, whatever it declares.
    assert.equal((await run("deny", "purge_mail", { ...dates, path: "locked/x.txt" })).result.approval_status, "blocked");
    const one = file("one.ckl", twoStigs()), locked = file(join("locked", "two.ckl"), twoStigs());
    for (const args of [{ before: one, after: locked }, { before: locked, after: one }]) {
      const denied = await run("deny", "checklist_compare", args);
      assert.equal(denied.result.approval_status, "blocked", JSON.stringify(args));
      assert.doesNotMatch(denied.sentTools, /pathArguments/, "the declaration stays in Gizmo");
      assert.equal((await run("ask", "checklist_compare", args)).shown.length, 1);
    }
    assert.ok((await run("deny", "checklist_compare", { before: one, after: one })).result.counts);
  } finally { rmSync(APPROVALS_PATH); }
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
