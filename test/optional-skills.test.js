import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const fixture = agentFixture("optional-skills");
const { CONFIG_DIR, CONFIG_PATH, SKILLS_DIR, SUBAGENTS_DIR, MAX_WORKFLOW_CHARS } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { subagentDefinitions } = await import("../src/agent/subagents.js");
const { createBot, deleteBot } = await import("../src/bots.js");
const { botKnowledge, withBotKnowledge } = await import("../src/bot-knowledge.js");
const { forBot, optionalSkills, changeOptionalSkill, skillsView } = await import("../src/desktop/data.js");
const { createSubagentFromDesktop, subagentsView } = await import("../src/desktop/subagents-data.js");
const { checkArguments } = await import("../src/desktop/ipc/contract.js");
const { methodForChannel } = await import("../src/desktop/ipc/index.js");
const { isPrivateConfigFile } = await import("../src/paths.js");
const { readBuiltInSkills, readBundledSkills, readUserSkillFiles, buildSkillsPromptContext } = await import("../src/extensions.js");
const { skillIndex } = await import("../src/built-in-skills.js");
const { activeWorkflows } = await import("../src/optional-skills/workflows.js");
const { TOOL_DEFINITIONS, ALL_TOOL_DEFINITIONS, definitionsForSkills, isReservedToolName, providerToolDefinitions } = await import("../src/tool-definitions.js");
const { OPTIONAL_SKILLS, OPTIONAL_SKILL_NAMES } = await import("../src/optional-skills/catalog.js");
const { setOptionalSkill } = await import("../src/optional-skills/library.js");
const { default: feature } = await import("../src/features/optional-skills.js");
const { final, recordingProvider, callsWith } = await import("./helpers/model-replies.js");
const { APP_INFO } = await import("../src/apps/directory.js");
const { validateToolArguments } = await import("../src/protocol.js");
const { checkSourceSkill } = await import("../src/learning/from-source.js");
const { checkSkillText } = await import("../src/learning/safety.js");
const { skillSource } = await import("../src/learning/skill-edit.js");

const design = "front-end-design";
const network = "network-engineering";
const settings = () => join(botKnowledge().learning, "optional-skills.json");
const choice = forBot(changeOptionalSkill);
const view = forBot(optionalSkills);
const skills = forBot(skillsView);
const tools = id => definitionsForSkills(skills(id)).filter(definition => definition.optionalSkills).map(definition => definition.function.name).sort();
const bot = name => createBot({ name, mission: "Organize work." });
const args = { cidr: "192.0.2.18/24", split_prefix: 26 };
const dispatch = (allows = () => true) => feature.handlers.network_subnet(args, { allows });

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  process.env.TOOL_MODE = "native";
  writeFileSync(CONFIG_PATH, baseConfig + "LEARNING=off\n");
});

test("all workflows start off, preview only known apps, and cannot be impersonated by a personal skill", async () => {
  assert.equal(OPTIONAL_SKILLS.length, 23);
  assert.deepEqual(view(null), { enabled: [], conflicts: [] });
  assert.equal(skills(null).length, readBuiltInSkills().length);
  assert.equal(existsSync(settings()), false);
  assert.equal(new Set(OPTIONAL_SKILL_NAMES).size, OPTIONAL_SKILLS.length);
  assert.equal(definitionsForSkills([{ name: network }]), TOOL_DEFINITIONS);
  assert.equal(ALL_TOOL_DEFINITIONS.filter(tool => !tool.lab).length - TOOL_DEFINITIONS.length, 9);
  for (const { name, title, summary, example, apps } of OPTIONAL_SKILLS) {
    for (const id of apps) assert.ok(APP_INFO[id] || ["microsoft", "github"].includes(id), id);
    assert.match(name, /^[a-z]+(?:-[a-z]+)*$/);
    await choice(null, name, true);
    const [active] = skills(null).filter(entry => entry.optional);
    assert.equal(active.name, name);
    assert.ok(active.builtIn && active.description && active.example === example && active.summary === summary);
    assert.ok(active.content.startsWith("# " + title + "\n") && active.content.length > 400);
    assert.ok(!active.content.includes("undefined"));
    await choice(null, name, false);
    assert.deepEqual(tools(null), []);
  }
  for (const { function: fn, effect, optionalSkills: required } of feature.definitions.map(tool =>
    ALL_TOOL_DEFINITIONS.find(candidate => candidate.function.name === tool.function.name))) {
    assert.ok(isReservedToolName(fn.name));
    assert.equal(effect, "read-only");
    assert.ok(required.every(name => OPTIONAL_SKILL_NAMES.includes(name)));
  }
  assert.doesNotMatch(JSON.stringify(providerToolDefinitions(ALL_TOOL_DEFINITIONS)), /"optionalSkills"/);
});

test("the whole catalog fits the skill index, and every workflow can be delivered intact", () => {
  const all = [...readBuiltInSkills(), ...activeWorkflows(OPTIONAL_SKILL_NAMES, [])];
  assert.equal(new Set(all.map(skill => skill.name)).size, all.length);
  assert.doesNotMatch(buildSkillsPromptContext(skillIndex(all)), /workflows omitted/);
  for (const { name, content } of all) {
    assert.ok(`### Skill: ${name}\n${content}`.length <= MAX_WORKFLOW_CHARS, name);
    assert.deepEqual(checkSkillText(content), { ok: true, reasons: [] }, name);
  }
});

test("older personal files remain intact and a new reserved name surfaces a warning", () => {
  mkdirSync(SKILLS_DIR, { recursive: true });
  const body = "# My own method\n\nRead the private checklist.\n";
  const reserved = join(SKILLS_DIR, "Create_Bot.md");
  writeFileSync(reserved, body);
  writeFileSync(join(SKILLS_DIR, "ticket-triage.md"), body);
  const { skills: personal, failures } = readUserSkillFiles();
  assert.deepEqual(personal.map(skill => skill.name), ["ticket-triage"]);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].filename, "Create_Bot.md");
  assert.match(failures[0].error, /Rename the file/);
  assert.equal(readFileSync(reserved, "utf8"), body);
  assert.equal(skills(null).filter(skill => skill.name.toLowerCase() === "create_bot").length, 1);
  assert.throws(() => skillSource("Create_Bot"), /built-in skill/);
});

test("persistent selections stay with the chosen bot, including overlapping helpers, stale editors and private files", async () => {
  const a = bot("Design"), b = bot("Operations");
  await Promise.all([choice(a.id, design, true), choice(a.id, "accessibility-review", true),
    choice(b.id, "windows-server", true), choice(null, network, true)]);
  assert.deepEqual(tools(a.id), ["design_contrast", "design_grid", "design_type"]);
  assert.deepEqual(tools(b.id), ["windows_maintenance_review", "windows_restart_timeline", "windows_update_code"]);
  assert.deepEqual(tools(null), ["network_subnet", "network_transfer"]);
  await choice(a.id, design, false);
  assert.deepEqual(tools(a.id), ["design_contrast"]);
  await choice(b.id, "windows-rollout", true);
  assert.deepEqual(tools(b.id), ["windows_maintenance_review", "windows_restart_timeline", "windows_rollout_summary", "windows_update_code"]);
  assert.equal(isPrivateConfigFile(settings()), true);
  const path = withBotKnowledge(a.id, settings);
  assert.equal(isPrivateConfigFile(path), true);
  assert.deepEqual(JSON.parse(readFileSync(path)).enabled, ["accessibility-review"]);
  assert.throws(() => view("../"), /unavailable/);
  deleteBot(a.id);
  assert.throws(() => choice(a.id, design, true), /unavailable/);
  await assert.rejects(withBotKnowledge(a.id, () => setOptionalSkill(design, true, [])), /unavailable/);
  assert.equal(existsSync(path), false);
  assert.deepEqual(view(null).enabled, [network]);
});

test("settings retain future fields, recover a good backup, and keep unknown choices inactive", async () => {
  await choice(null, design, true);
  const stored = { enabled: ["future-skill", design], extra: { flag: true } };
  writeFileSync(settings(), JSON.stringify(stored));
  assert.deepEqual(view(null).enabled, [design]);
  await choice(null, network, true);
  const saved = JSON.parse(readFileSync(settings()));
  assert.deepEqual(saved, { ...stored, enabled: [...stored.enabled, network] });
  writeFileSync(settings(), '{"enabled":true}');
  assert.deepEqual(view(null).enabled, [design, network]);
  await choice(null, design, false);
  assert.deepEqual(view(null).enabled, [network]);
  assert.deepEqual(JSON.parse(readFileSync(settings())), { ...stored, enabled: ["future-skill", network] });
});

test("pre-existing and later personal files win over optional choices without changing their contents", async () => {
  mkdirSync(SKILLS_DIR, { recursive: true });
  const filename = join(SKILLS_DIR, "Front-End-Design.md");
  const body = "# My own design\n\nUse the personal process.\n";
  writeFileSync(filename, body);
  assert.deepEqual(view(null), { enabled: [], conflicts: [design] });
  await assert.rejects(choice(null, design, true), /personal skill/);
  unlinkSync(filename);
  await choice(null, design, true);
  writeFileSync(filename, body);
  const matches = skills(null).filter(skill => skill.name.toLowerCase() === design);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].builtIn, false);
  assert.deepEqual(tools(null), []);
  assert.deepEqual(view(null), { enabled: [design], conflicts: [design] });
  await choice(null, design, false);
  assert.equal(readFileSync(filename, "utf8"), body);
});

test("learning cannot replace an enabled workflow, and an externally added personal file stays editable", async () => {
  const proposed = { name: network, content: "# My checklist\n\nReview a submitted set of notes.\n" };
  await choice(null, network, true);
  assert.match(checkSourceSkill(proposed).error, /built-in skill/);
  assert.throws(() => skillSource(network), /built-in skill/);
  const other = bot("Other");
  assert.equal(forBot(checkSourceSkill)(other.id, proposed).error, undefined);
  const file = join(SKILLS_DIR, network + ".md");
  writeFileSync(file, proposed.content);
  assert.equal(skillSource(network).text, proposed.content);
  assert.equal(checkSourceSkill(proposed).existing.path, file);
  assert.deepEqual(tools(null), []);
  unlinkSync(file);
  await choice(null, network, false);
  assert.equal(checkSourceSkill(proposed).error, undefined);
});

test("a linked preferences file cannot activate a skill or redirect an edit", async () => {
  const external = join(CONFIG_DIR, "foreign.json");
  const content = JSON.stringify({ enabled: [network] });
  writeFileSync(external, content);
  mkdirSync(botKnowledge().learning, { recursive: true });
  linkSync(external, settings());
  assert.throws(() => view(null));
  assert.deepEqual(readBundledSkills([]), readBuiltInSkills());
  assert.equal(dispatch().not_executed, true);
  await assert.rejects(choice(null, network, false));
  assert.equal(readFileSync(external, "utf8"), content);
});

test("only validated bot, skill and boolean arguments can change choices", async () => {
  const method = methodForChannel("optional-skill-set");
  assert.deepEqual(checkArguments(method, [null, network, true]), [null, network, true]);
  for (const values of [[null, network, "true"], [null, "__proto__", true], ["../", design, false], [null, design], [null, {}, true]]) {
    assert.throws(() => checkArguments(method, values));
  }
  await assert.rejects(choice(null, "__proto__", true), /Invalid optional/);
  await assert.rejects(choice(null, design, "true"), /Invalid optional/);
  assert.equal(existsSync(settings()), false);
});

test("one calculation is unavailable outside its scope, after disabling or when host policy refuses it", async () => {
  assert.equal(dispatch().not_executed, true);
  assert.throws(() => validateToolArguments("network_subnet", args), /Unknown/);
  await choice(null, network, true);
  const definitions = definitionsForSkills(readBundledSkills([]));
  assert.doesNotThrow(() => validateToolArguments("network_subnet", args, definitions));
  assert.throws(() => validateToolArguments("network_subnet", { ...args, host: "example.invalid" }, definitions));
  assert.equal(dispatch().split.total, "4");
  assert.equal(dispatch(() => false).not_executed, true);
  assert.equal(feature.handlers.network_subnet(args).not_executed, true);
  await choice(null, network, false);
  assert.equal(dispatch().not_executed, true);
});

test("a personal subagent can name optional helpers without enabling them for its bot", async () => {
  for (const access of ["read-only", "act"]) {
    const name = "planner-" + access;
    createSubagentFromDesktop({ name, description: "Compute subnets", access, tools: "list",
      toolList: "network_subnet", instructions: "Compare the supplied prefixes." });
    const profile = subagentsView().profiles.find(row => row.name === name);
    assert.equal(profile.tools, "network_subnet");
    assert.equal(profile.readOnly, access === "read-only");
  }
  writeFileSync(join(SUBAGENTS_DIR, "planner.md"),
    "---\ndescription: Compute subnets\ntools: network_subnet\n---\nCompare the supplied prefixes.\n");
  assert.equal(subagentsView().profiles.find(row => row.name === "planner").readOnly, true);
  const available = () => subagentDefinitions({ tools: ["network_subnet"] }, definitionsForSkills(skills(null)));
  assert.deepEqual(view(null).enabled, []);
  assert.deepEqual(available().missing, ["network_subnet"]);
  assert.equal(dispatch().not_executed, true);
  await choice(null, network, true);
  assert.deepEqual(available().definitions.map(tool => tool.function.name), ["network_subnet", "submit_report"]);
  await choice(null, network, false);
  assert.deepEqual(available().missing, ["network_subnet"]);
});

test("/tools shows enabled helpers for the current bot and respects the host's exclusions", async () => {
  const ui = approvingUi();
  const agent = fixture.quitAfter(createAgent(ui, { processHooks: false, excludeTools: ["network_transfer"],
    loadCustomTools: async () => [] }));
  await agent.start();
  const owner = bot("Planning");
  agent.featureAction("bindBotChat", owner.id);
  const report = async () => {
    ui.events.length = 0;
    await agent.submit("/tools status");
    return ui.events.filter(([kind]) => kind === "notice" || kind === "message").map(row => row.slice(1).join(" ")).join("\n");
  };
  await choice(null, "windows-client", true);
  assert.doesNotMatch(await report(), /network_subnet|windows_update_code/);
  await choice(owner.id, network, true);
  const enabled = await report();
  assert.match(enabled, /network_subnet/);
  assert.doesNotMatch(enabled, /network_transfer|windows_update_code/);
  await choice(owner.id, network, false);
  assert.doesNotMatch(await report(), /network_subnet/);
});

const requestText = ({ messages, options }) => JSON.stringify({ messages, tools: options.tools });

test("a personal name conflict blocks both use_skill and named delivery without enabling an optional replacement", async () => {
  await choice(null, design, true);
  const first = join(SKILLS_DIR, "Front-End-Design.md");
  const second = join(SKILLS_DIR, "front-end-design.TXT");
  writeFileSync(first, "# Personal design\n\nPersonal checklist.\n\nFIRST-PROCEDURE");
  writeFileSync(second, "# Other process\n\nOther checklist.\n\nSECOND-PROCEDURE");
  assert.deepEqual(view(null), { enabled: [design], conflicts: [design] });
  assert.deepEqual(tools(null), []);
  assert.throws(() => skillSource(design), /conflict/i);
  assert.match(checkSourceSkill({ name: design, content: "# Design\n\nRead my notes." }).error, /conflict/i);
  const load = callsWith("use_skill", { name: design });
  const { api, sent } = recordingProvider(load, final(), load, final());
  const agent = fixture.quitAfter(createAgent(approvingUi(), { processHooks: false,
    loadCustomTools: async () => [], executeLlmCall: api }));
  await agent.start();
  await agent.submit("Use front-end-design for this page.");
  assert.equal(sent.length, 2);
  assert.match(requestText(sent[1]), /No skill named front-end-design/);
  for (const request of sent) assert.doesNotMatch(requestText(request), /FIRST-PROCEDURE|SECOND-PROCEDURE|Personal checklist|Other checklist|design_grid/);
  unlinkSync(second);
  await agent.submit("Review a new page.");
  assert.equal(sent.length, 4);
  assert.match(requestText(sent[3]), /skill_loaded.*WORKFLOW Front-End-Design.*FIRST-PROCEDURE/);
  assert.doesNotMatch(requestText(sent[3]), /SECOND-PROCEDURE|design_grid/);
  await agent.quit();
});

test("one bot can load meeting prep while all bots keep the same Gizmo skills and permissions", async () => {
  const owner = bot("Planning");
  const other = bot("Editor");
  const { api, sent } = recordingProvider(final(), final());
  const agent = fixture.quitAfter(createAgent(approvingUi(), { processHooks: false,
    loadCustomTools: async () => [], executeLlmCall: api }));
  await agent.start();
  agent.featureAction("bindBotChat", owner.id);
  await agent.submit("/skills run meeting-prep Prepare for the kickoff.");
  assert.equal(sent.length, 0);
  await agent.submit("Show my options");
  assert.doesNotMatch(requestText(sent[0]), /meeting-prep/);
  await choice(owner.id, "meeting-prep", true);
  await agent.submit("/skills run meeting-prep Prepare for the kickoff.");
  assert.match(requestText(sent[1]), /Find the right occurrence by organizer/);
  assert.deepEqual(sent[1].options.tools, sent[0].options.tools);
  assert.deepEqual(skills(other.id).map(skill => skill.name), readBuiltInSkills().map(skill => skill.name));
  assert.deepEqual(skills(null).map(skill => skill.name), readBuiltInSkills().map(skill => skill.name));
  await agent.quit();
});
for (const mode of ["native", "bridge"]) {
  test(`a running ${mode} agent follows bot choices and loads the real workflow and helper only when enabled`, async () => {
    process.env.TOOL_MODE = mode;
    const owner = bot("Planning");
    await choice(null, "windows-rollout", true);
    const reply = mode === "native" ? callsWith("network_subnet", args) : final("gizmo: network_subnet(" + JSON.stringify(args) + ")");
    const { api, sent } = recordingProvider(final(), reply, final(), final());
    const agent = fixture.quitAfter(createAgent(approvingUi(), { processHooks: false,
      loadCustomTools: async () => [], executeLlmCall: api }));
    await agent.start();
    agent.featureAction("bindBotChat", owner.id);
    await agent.submit("What skills can I use?");
    assert.equal(sent[0].options.mode, mode);
    assert.doesNotMatch(requestText(sent[0]), /network_subnet|network-engineering|windows_rollout_summary|windows-rollout/);
    await choice(owner.id, network, true);
    await agent.submit("/skills run network-engineering Split a /24 into four blocks.");
    assert.match(JSON.stringify(sent[1].messages), /Place the largest allocations/);
    assert.match(requestText(sent[1]), /network_subnet/);
    assert.doesNotMatch(requestText(sent[1]), /windows_rollout_summary|windows-rollout/);
    assert.match(JSON.stringify(sent[2].messages), /192\.0\.2\.192\/26/);
    await choice(owner.id, network, false);
    await agent.submit("What other tasks can you help with?");
    const last = sent.at(-1);
    assert.doesNotMatch(JSON.stringify(last.options.tools), /network_subnet/);
    assert.doesNotMatch(JSON.stringify(last.messages[0]), /Place the largest allocations|network_subnet/);
    await agent.quit();
  });
}
