// The optional evidence brief refreshes a saved report with the same tools
// as any other workflow. Exercise the refresh against a real artifact.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("structured-research");

const { readBuiltInSkills } = await import("../src/built-in-skills.js");
const { MAX_WORKFLOW_CHARS } = await import("../src/constants.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { readFileTool } = await import("../src/tools.js");
const { default: feature, createArtifactTool } = await import("../src/features/artifacts.js");
const { default: bots } = await import("../src/features/bots.js");

const { activeWorkflows } = await import("../src/optional-skills/workflows.js");
const [brief] = activeWorkflows(["evidence-brief"], []);
const [mail] = activeWorkflows(["mail-digest"], []);

test("the optional brief covers claim ids, source dates, freshness, conflicts and open questions", () => {
  assert.ok(!readBuiltInSkills().some(skill => [brief.name, mail.name].includes(skill.name)));
  assert.match(brief.description, /^Use for research/);
  assert.match(brief.content, /id \(C1, C2/);
  assert.match(brief.content, /source URL and title, source date or “undated”/);
  assert.match(brief.content, /date you fetched it/);
  assert.match(brief.content, /Mark unsupported claims unavailable/);
  assert.match(brief.content, /Never guess a date/);
  assert.match(brief.content, /current, aging or stale/);
  assert.match(brief.content, /conflicts and open questions/);
  assert.match(brief.content, /what could not be verified/);
});

test("a refresh re-reads the earlier report and sources, with explicit handling of incomplete checks", () => {
  assert.match(brief.content, /open the earlier report with read_file, then web_fetch every public source again/);
  assert.match(brief.content, /unchanged, changed \(old to new\), newly stale, new or dropped/);
  assert.match(brief.content, /changes since last verified run/i);
  assert.match(brief.content, /same path with overwrite: true when authorized/);
  assert.match(brief.content, /missing or unreadable baseline/);
  assert.match(brief.content, /preserve the last verified date/);
});

test("a recurring run gets a self-contained prompt and says when an unattended save was skipped", () => {
  assert.match(brief.content, /schedule_task with a self-contained prompt covering topic, criteria, sources, path/);
  assert.match(brief.content, /saving needs approval unattended, return the findings in the run report and say the file was not saved/);
});

test("the optional digest can compare runs without enabling a second skill", () => {
  assert.match(mail.content, /sender, subject and received date/);
  assert.match(mail.content, /last verified report/);
  assert.match(mail.content, /new, changed and resolved threads/);
  assert.match(mail.content, /unattended run keep the mailbox read-only/);
});

test("both workflows fit one request's workflow budget together", () => {
  const sections = [brief, mail].map(skill => `### Skill: ${skill.name}\n${skill.content}`).join("\n\n");
  assert.ok(sections.length <= MAX_WORKFLOW_CHARS);
});

test("the tools used to refresh the research report exist", () => {
  const known = new Set(TOOL_DEFINITIONS.map((definition) => definition.name ?? definition.function?.name));
  for (const definition of [...feature.definitions, ...bots.definitions]) known.add(definition.name ?? definition.function?.name);
  for (const name of ["create_artifact", "read_file", "web_fetch", "web_search", "extract_document", "schedule_task"]) {
    assert.ok(brief.content.includes(name) && known.has(name), name);
  }
});

test("the report is a real artifact file that a refresh reads back and replaces at the same path", async () => {
  const folder = join(fixture, "reports");
  mkdirSync(folder);
  const state = feature.createState({ ui: {} });
  const context = { state, ui: {} };
  const page = (verified, ledger) => `<!doctype html><h1>Trackers</h1><p>Last verified: ${verified}</p><table><tr><td>C1</td><td>${ledger}</td></tr></table>` +
    "<h2>Changes since last verified run</h2><p>none</p>";

  const first = await createArtifactTool({ type: "html", title: "Trackers", path: folder, html: page("2026-12-01", "Pro plan $10") }, context);
  assert.equal(first.ok, true, first.error);
  assert.equal(first.action, "artifact_created");

  // The earlier report is read back with the file tool, as the workflow says.
  const earlier = readFileTool({ path: first.path });
  assert.match(JSON.stringify(earlier), /Last verified: 2026-12-01/);
  assert.match(JSON.stringify(earlier), /Pro plan \$10/);

  // Saving over it needs overwrite: true; without it nothing changes.
  const refused = await createArtifactTool({ type: "html", title: "Trackers", path: first.path, html: page("2026-12-19", "Pro plan $12") }, context);
  assert.match(refused.error, /already exists/);
  assert.match(readFileSync(first.path, "utf8"), /2026-12-01/);

  const second = await createArtifactTool({ type: "html", title: "Trackers", path: first.path, overwrite: true, html: page("2026-12-19", "Pro plan $12") }, context);
  assert.equal(second.action, "artifact_updated", second.error);
  assert.equal(second.path, first.path);
  assert.equal(second.id, first.id, "a refresh is the same artifact, one version on");
  assert.match(readFileSync(first.path, "utf8"), /Last verified: 2026-12-19/);

  // A report that is gone is not invented: the read says so.
  const missing = readFileTool({ path: join(folder, "never-saved.html") });
  assert.match(missing.error, /ENOENT/);
});
