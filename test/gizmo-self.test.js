// What Gizmo can say about itself (#1540): settings with their source and
// page, status, the manual and opening Settings, all behind the Lab
// "self-knowledge". The marked values below are in the files the tools read;
// no answer may contain one.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, modelEnv } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const fixture = agentFixture("gizmo-self");
process.env.EDITH_LOG = "1";
const { APPROVALS_PATH, CONFIG_DIR, CONFIG_PATH, SCHEDULE_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { final, callsWith, recordingProvider } = await import("./helpers/model-replies.js");
const { default: feature } = await import("../src/features/gizmo.js");
const { default: opener } = await import("../src/features/gizmo-open.js");
const { allSettings, settingsTarget } = await import("../src/self/settings.js");
const { PREFERENCES } = await import("../src/self/preferences.js");
const { recentProblems } = await import("../src/self/problems.js");
const { gizmoStatus } = await import("../src/self/status.js");
const { shownProvider } = await import("../src/self/shown-values.js");
const { readProviders, saveProvider } = await import("../src/providers.js");
const { MAX_SECTION_CHARS } = await import("../src/self/manual.js");
const { setGizmoHost } = await import("../src/self/host.js");
const { PREFERENCE_KEYS } = await import("../src/desktop/preferences.js");
const { SETTINGS_TABS, settingsDestination, settingsTab } = await import("../src/desktop/renderer/settings-tabs.js");
const { SETTINGS } = await import("../src/settings-registry.js");
const { parseMachinePolicy } = await import("../src/machine-policy.js");
const { setLab } = await import("../src/labs/store.js");
const { definitionsForSkills, TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { toolGroupCatalog } = await import("../src/toolsets.js");
const { readBuiltInSkills } = await import("../src/built-in-skills.js");
const { availableToSubagents } = await import("../src/agent/subagents.js");
const { recordDiagnostic } = await import("../src/diagnostics.js");
const { flushEventLog } = await import("../src/event-log.js");
mkdirSync(CONFIG_DIR, { recursive: true });

const MARK = "do-not-show";
const { gizmo_status: status, gizmo_settings: settings, gizmo_help: help } = feature.handlers;
const configure = (lines = "") => writeFileSync(CONFIG_PATH, baseConfig + lines);
const one = (search) => settings({ search }).settings[0];
const NAMES = ["gizmo_status", "gizmo_settings", "gizmo_help"];

test("a setting comes with its value, default, source and the page that changes it", () => {
  configure("SCHEDULER_ENABLED=0\nMAX_TOKENS=sk-do-not-show\n");
  const paused = one("SCHEDULER_ENABLED");
  assert.deepEqual([paused.value, paused.default, paused.source], ["off", "on", "saved"]);
  assert.match(paused.where, /^Settings, /);
  assert.deepEqual(one("scheduled tasks"), paused, "found by words too");
  const invalid = one("MAX_TOKENS");
  assert.equal(invalid.source, "default");
  assert.match(invalid.problem, /not valid/);

  writeFileSync(join(CONFIG_DIR, "desktop-preferences.json"), JSON.stringify({ version: 1, theme: "dark", botGroups: [{ id: "g1", name: MARK, bots: [] }] }));
  assert.deepEqual([one("theme").value, one("theme").default, one("theme").source], ["dark", "system", "saved"]);
  assert.equal(one("dark mode").setting, "theme");
  assert.equal(one("showUsage").source, "default");
  writeFileSync(join(CONFIG_DIR, "desktop-zoom.json"), JSON.stringify({ zoomLevel: 1 }));
  assert.notEqual(one("change text size").value, one("textSize").default);

  assert.equal(one("GRAPH_TENANT").value, "not set");
  process.env.GRAPH_TENANT = "contoso.example";
  try { assert.deepEqual([one("GRAPH_TENANT").value, one("GRAPH_TENANT").source], ["set", "environment variable GRAPH_TENANT"]); }
  finally { delete process.env.GRAPH_TENANT; }
  assert.match(JSON.stringify(settings({ search: "zebra" })), /No setting matches/);
  assert.doesNotMatch(JSON.stringify([settings({}), ...allSettings()]), new RegExp(MARK));
});

test("every setting and every saved preference is described, with a page that exists", () => {
  configure();
  const listed = settings({}).settings.map((entry) => entry.setting);
  for (const { key } of SETTINGS) assert.ok(listed.includes(key), key);
  // automaticChoiceMade only records that the question was answered.
  for (const key of PREFERENCE_KEYS.filter((name) => name !== "automaticChoiceMade")) assert.ok(PREFERENCES.some((entry) => entry.key === key), key);
  for (const { anchor, place, key } of PREFERENCES) assert.ok(place || settingsDestination(anchor), key);
  for (const entry of allSettings()) {
    assert.ok(entry.name && entry.about && entry.where, entry.setting);
    if (!entry.tab) continue;
    assert.ok(settingsTab(entry.tab), entry.setting);
    assert.equal(settingsTarget(entry.setting)?.tab, entry.tab, entry.setting);
  }
});

test("secrets are only configured or not, and an address is only its host", () => {
  configure();
  writeFileSync(CONFIG_PATH, `API_URL=https://user:${MARK}@models.example.test/${MARK}?key=${MARK}\nAPI_KEY=${MARK}\nMODEL=fixture\nSEARCH_PROVIDER=brave\nSEARCH_API_KEY=${MARK}\n`);
  writeFileSync(join(CONFIG_DIR, "providers.json"), JSON.stringify({ version: 1, active: "p1", providers: [{ id: "p1", name: "Work", url: `https://${MARK}.test/v1`, model: "fixture", key: MARK }] }));
  process.env.API_URL = `https://user:${MARK}@models.example.test/${MARK}?key=${MARK}`;
  assert.deepEqual([one("API_KEY").value, one("API_URL").value], ["configured", "models.example.test"]);
  assert.doesNotMatch(JSON.stringify([settings({}), ...SETTINGS.map(({ key }) => settings({ search: key })), status({}, {})]), new RegExp(MARK));
  rmSync(join(CONFIG_DIR, "providers.json"));
  writeFileSync(CONFIG_PATH, "MODEL=fixture\n");
  delete process.env.API_KEY;
  try { assert.equal(one("API_KEY").value, "not configured"); } finally { Object.assign(process.env, modelEnv); configure(); }
});

test("a tenant, a local model's folder and a private address are not repeated", () => {
  const readAll = (context = {}) => JSON.stringify([settings({}), ...SETTINGS.map(({ key }) => settings({ search: key })), status({}, context)]);
  const env = { ...process.env };
  try {
    for (const key of ["GRAPH_TENANT", "GRAPH_CLIENT_ID", "GRAPH_CLOUD"]) process.env[key] = MARK;
    assert.deepEqual([one("GRAPH_TENANT").value, one("GRAPH_CLIENT_ID").value], ["set", "set"]);
    for (const [model, shown] of [[`C:\\Users\\${MARK}\\models\\qwen3.gguf`, "qwen3.gguf"], [`/home/${MARK}/models/qwen3/`, "qwen3"],
      [`~/${MARK}/qwen3.gguf`, "qwen3.gguf"], [`file:///C:/Users/${MARK}/qwen3.gguf`, "qwen3.gguf"], [`Users/${MARK}/qwen3.gguf`, "qwen3.gguf"],
      ["meta-llama/llama-4", "meta-llama/llama-4"], ["accounts/fireworks/models/glm-5", "accounts/fireworks/models/glm-5"]]) {
      process.env.MODEL = model;
      const context = { model: () => ({ model, providerId: null }) };
      assert.deepEqual([one("MODEL").value, status({}, context).model.name], [shown, shown], model);
      assert.doesNotMatch(readAll(context), new RegExp(MARK), model);
    }
    for (const host of ["localhost:8080", "127.0.0.1", "10.1.2.3", "192.168.1.20:11434", "100.70.1.2", "[fd00::1]:80", "[::ffff:10.0.0.1]",
      `${MARK}-pc:1234`, `llm.${MARK}.internal`, `${MARK}.corp`, `${MARK}.local`, `${MARK}.lan.`, `ai.${MARK}.ts.net`]) {
      process.env.API_URL = `http://${host}/v1`;
      assert.equal(one("API_URL").value, "a custom address", host);
      // A provider without a name of its own is called by its host.
      writeFileSync(join(CONFIG_DIR, "providers.json"), JSON.stringify({ version: 1, active: "p1", providers: [{ id: "p1", apiUrl: process.env.API_URL, model: "fixture", apiKey: "k" }] }));
      assert.equal(status({}, { model: () => ({ model: "fixture", providerId: null }) }).model.provider, "a custom address", host);
      assert.doesNotMatch(readAll(), new RegExp(MARK), host);
    }
    process.env.API_URL = "https://api.openai.com/v1";
    assert.equal(one("API_URL").value, "api.openai.com");
  } finally {
    for (const key of ["GRAPH_TENANT", "GRAPH_CLIENT_ID", "GRAPH_CLOUD", "MODEL", "API_URL"]) { if (key in env) process.env[key] = env[key]; else delete process.env[key]; }
    rmSync(join(CONFIG_DIR, "providers.json"), { force: true });
  }
});

test("a provider's name does not give away a private host", () => {
  const path = join(CONFIG_DIR, "providers.json");
  const shown = (id) => status({}, { model: () => ({ model: "fixture", providerId: id }) }).model.provider;
  const save = (fields) => { saveProvider({ kind: "api", model: "fixture", apiKey: "k", ...fields }); return readProviders().providers.at(-1).id; };
  const fresh = (fields) => { rmSync(path, { force: true }); return save(fields); };
  try {
    // Unnamed: called by its host, which is cut to 40 characters.
    assert.equal(shown(fresh({ apiUrl: `http://${MARK}-workstation.engineering.building-seven.internal/v1` })), "a custom address");
    // An edited address keeps the old host as the name.
    for (const host of [`${MARK}-pc.internal`, `${MARK}-pc`, "10.1.2.3", "[fd00::1]", `${MARK}-workstation.engineering.building-seven.internal`]) {
      const id = fresh({ apiUrl: `http://${host}/v1` });
      const { name } = readProviders().providers.find((entry) => entry.id === id);
      save({ id, name, apiUrl: "https://api.openai.com/v1" });
      assert.equal(readProviders().providers.find((entry) => entry.id === id).name, name, "the saved name stays");
      assert.equal(shown(id), "api.openai.com", host);
      save({ id, name, apiUrl: "http://10.9.9.9/v1" });
      assert.equal(shown(id), "a custom address", host);
    }
    // Names people choose, and public hosts, are shown.
    for (const name of ["Work", "My server", "Qwen 2.5", "OpenRouter", "Lab: main", "api.example.com"]) {
      assert.equal(shown(fresh({ name, apiUrl: "http://10.1.2.3/v1" })), name);
    }
    assert.equal(shownProvider({ kind: "codex", name: "Codex", apiUrl: "" }), "Codex");
    assert.equal(shownProvider({ kind: "claude", name: `${MARK}.internal`, apiUrl: "" }), "Claude Code");
  } finally { rmSync(path, { force: true }); }
});

test("a provider that signs in is said to need no key", () => {
  const { MODEL_RUNTIME: before } = process.env;
  try {
    for (const [runtime, note] of [["claude", /through Claude Code and needs no key/], ["codex", /through Codex and needs no key/], ["api", /^$/]]) {
      process.env.MODEL_RUNTIME = runtime;
      assert.match(one("API_KEY").note ?? "", note, runtime);
    }
  } finally { if (before === undefined) delete process.env.MODEL_RUNTIME; else process.env.MODEL_RUNTIME = before; }
});

test("a name for Settings as a whole opens General, and a page's name its page", () => {
  for (const name of ["Settings", "settings", "the settings page", "Gizmo settings", "Settings, General", "General settings"]) assert.equal(settingsTarget(name)?.tab, "general", name);
  assert.equal(settingsTarget("Settings").anchor, undefined);
  for (const [tab, label] of SETTINGS_TABS) {
    for (const name of [label, `Settings, ${label}`, `${label} settings`]) assert.equal(settingsTarget(name)?.tab, tab, name);
  }
  assert.deepEqual(settingsTarget("Settings, General, Text size"), settingsTarget("Text size"));
  assert.equal(settingsTarget("zebra settings"), null);
  // Pages that are a section of another one now, and a row in a folded one.
  for (const name of ["web", "the web page"]) assert.deepEqual(settingsTarget(name), { tab: "subagents", anchor: "web-search", where: "Settings, Extensions, Web search" });
  assert.deepEqual(settingsTarget("model-details"), { tab: "models", anchor: "message-history", where: "Settings, AI model, Message history" });
  assert.deepEqual(settingsTarget("prices"), { tab: "models", anchor: "prices", where: "Settings, AI model, Token prices" });
});

test("status says why scheduled tasks do not run", () => {
  const context = { headless: () => false, model: () => ({ model: "fixture-large", providerId: null }), approvalMode: () => "auto" };
  configure("SCHEDULER_ENABLED=0\n");
  writeFileSync(SCHEDULE_PATH, JSON.stringify({ version: 1, jobs: [{ id: "a1", name: MARK, prompt: MARK, cron: "0 9 * * *", enabled: false }] }));
  const paused = gizmoStatus(context);
  assert.equal(paused.scheduled_tasks.state, "paused");
  assert.match(paused.scheduled_tasks.reason, /turned off in Settings/);
  assert.match(paused.scheduled_tasks.where, /^Settings, /);
  assert.equal(paused.model.name, "fixture-large");
  assert.equal(paused.running_in, "the terminal");
  assert.match(paused.version, /^Gizmo \d+\.\d+/);
  assert.equal(paused.administrator, undefined);
  configure();
  assert.equal(gizmoStatus(context).scheduled_tasks.state, "not running");

  const policy = parseMachinePolicy({ version: 1, disableScheduledRuns: true, disabledTools: ["run_shell"], disableLabs: true });
  const managed = gizmoStatus({ ...context, scheduled: true }, { policy });
  assert.match(managed.scheduled_tasks.reason, /administrator/);
  assert.equal(managed.scheduled_tasks.where, undefined, "no switch in Settings changes it");
  assert.match(managed.administrator.join(" "), /Scheduled tasks are off\..*Labs are off\..*run_shell/);
  assert.equal(managed.running_in, "a scheduled run");
  assert.equal(allSettings({ policy }).find((entry) => entry.setting === "SCHEDULER_ENABLED").source, "administrator");

  writeFileSync(SCHEDULE_PATH, `{"jobs": [${MARK}`);
  const damaged = gizmoStatus(context);
  assert.ok(damaged.scheduled_tasks.problem && damaged.version && damaged.model.name, "one unreadable part hides nothing else");
  assert.doesNotMatch(JSON.stringify([paused, managed, damaged]), new RegExp(MARK));
  rmSync(SCHEDULE_PATH, { force: true });
});

test("the update state comes from the app and never repeats an error's text", () => {
  const seen = (view) => {
    setGizmoHost({ update: () => view });
    try { return gizmoStatus({}); } finally { setGizmoHost(null); }
  };
  const checkedAt = "2026-12-30T10:00:00.000Z";
  assert.match(seen({ phase: "idle", checkedAt }).update.state, /Up to date/);
  assert.match(seen({ phase: "idle", ready: { version: "27.3.0" } }).update.state, /27\.3 is ready\. Restart/);
  assert.match(seen({ phase: "downloading", available: { version: "27.3.0" } }).update.state, /Downloading/);
  const failed = seen({ phase: "idle", error: `${MARK} C:\\Users\\someone` });
  assert.match(failed.update.state, /failed/);
  assert.equal(failed.running_in, "the desktop app");
  assert.doesNotMatch(JSON.stringify(failed), new RegExp(MARK));
});

test("recent problems are known sentences and counts, never what was logged", () => {
  const now = Date.now();
  const at = (days) => new Date(now - days * 86_400_000).toISOString();
  const problems = recentProblems({ now, events: [
    { at: at(8), event: "incident", kind: "main_stall" },
    { at: at(2), event: "incident", kind: "request_failed", failure: "rate_limit", message: MARK, url: MARK },
    { at: at(1), event: "incident", kind: "request_failed", failure: "rate_limit" },
    { at: at(1), event: "incident", kind: MARK }, { at: at(1), event: MARK }, { at: at(1), event: "constructor" }, { at: "no date", event: "store_write_failed" },
    { at: at(3), event: "update_check", ok: true }, { at: at(3), event: "update_check", ok: false, failure: MARK },
  ] });
  assert.deepEqual(problems, [
    { problem: "A request to the model failed", reason: "too many requests", times: 2, last: at(1) },
    { problem: "Checking for updates failed", times: 1, last: at(3) },
  ]);
  assert.ok(recentProblems({ now, events: Array.from({ length: 40 }, () => ({ at: at(1), event: "store_write_failed" })) }).length === 1);

  recordDiagnostic("provider_usage_limit", { detail: MARK, error: new Error(MARK) });
  flushEventLog();
  const logged = status({}, {});
  assert.ok(logged.recent_problems.some((entry) => /usage limit/.test(entry.problem)), "read from the event log");
  assert.doesNotMatch(JSON.stringify(logged), new RegExp(MARK));
});

test("the manual is searched by words and read a section at a time", () => {
  const { results } = help({ search: "undo a file change" });
  assert.equal(results[0].topic, "undo-something");
  assert.ok(results.length <= 8 && results.every((entry) => entry.excerpt.length <= 250));
  const topic = help({ topic: "desktop" });
  assert.ok(topic.sections.length > 5 && topic.text.length <= MAX_SECTION_CHARS);
  const section = help({ topic: "desktop", section: topic.sections[1] });
  assert.equal(section.section, topic.sections[1]);
  assert.ok(section.text.length > 0);
  assert.ok(help({ topic: "desktop", section: "zebra" }).sections.length);
  assert.ok(help({ topic: "../../package.json" }).topics.includes("desktop"), "only topics of the manual");
  assert.match(help({}).error, /search/);
  assert.match(help({ search: "zebra crossing" }).note, /Nothing/);
});

test("off adds nothing to a request; on adds one catalog line, one skill and on-demand tools", async () => {
  configure();
  const text = () => {
    const definitions = definitionsForSkills([]);
    return { definitions, catalog: toolGroupCatalog(definitions, []), skills: readBuiltInSkills().map((skill) => skill.name) };
  };
  const off = text();
  assert.equal(off.definitions, TOOL_DEFINITIONS);
  assert.doesNotMatch(JSON.stringify(off.definitions) + off.catalog, /gizmo_status|gizmo_settings|gizmo_help|About Gizmo/);
  assert.ok(!off.skills.includes("adjust_gizmo"));
  await setLab("self-knowledge", true);
  try {
    const on = text();
    assert.equal(on.catalog.split("\n").length, off.catalog.split("\n").length + 1);
    assert.deepEqual(on.skills, [...off.skills, "adjust_gizmo"]);
    const added = on.definitions.filter((tool) => !off.definitions.includes(tool) && tool.function.name !== "load_tools");
    assert.deepEqual(added.map((tool) => tool.function.name).sort(), [...NAMES].sort(), "opening Settings needs the desktop app");
    assert.ok(added.every((tool) => tool.group === "gizmo" || tool.function.name), "loaded with their group");
  } finally { await setLab("self-knowledge", false); }
});

async function ask(question, call, dependencies = {}) {
  const flow = recordingProvider(callsWith("load_tools", { groups: ["gizmo"] }), callsWith(...call), final("Done."));
  const prompts = [];
  const ui = recordingUi({ confirmTool: (request) => { prompts.push(request); return true; } });
  const agent = fixture.quitAfter(createAgent(ui, { executeLlmCall: flow.api, loadCustomTools: async () => [], processHooks: false, ...dependencies }));
  await agent.start();
  try {
    await agent.submit(question);
    return { prompts, result: String(agent.conversation.at(-2)?.content), sent: flow.sent };
  } finally { await agent.quit(); }
}

test("the terminal and a scheduled run answer the same questions without asking", async () => {
  configure("SCHEDULER_ENABLED=0\n");
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [] }));
  await setLab("self-knowledge", true);
  try {
    for (const dependencies of [{}, { headless: true, scheduledJob: "job-1" }]) {
      const why = await ask("Why are my scheduled tasks paused?", ["gizmo_status", {}], dependencies);
      assert.match(why.result, /turned off in Settings/);
      assert.match(why.result, /"name":\s*"fixture"/, "the active model");
      const size = await ask("How do I change the text size?", ["gizmo_settings", { search: "text size" }], dependencies);
      assert.match(size.result, /Settings, [^"]*Text size/);
      assert.deepEqual([...why.prompts, ...size.prompts], []);
    }
  } finally { await setLab("self-knowledge", false); }
  const off = await ask("Which model is active?", ["gizmo_status", {}]);
  assert.doesNotMatch(off.result, /"approvals"/, "a call left over from an earlier turn is refused");
});

test("Settings opens for the asking chat only, and otherwise the answer names the page", () => {
  const open = opener.handlers.open_gizmo_settings;
  const chat = { chatId: "chat-aaaaaaaaaaaa", headless: () => false };
  const opened = [];
  let reason = "";
  assert.equal(opener.available(), false, "not in the terminal");
  assert.equal(availableToSubagents(opener.definitions[0]), false);
  assert.match(open({ setting: "text size" }, chat).error, /desktop app/);
  setGizmoHost({ openSettings: (id, page) => { opened.push([id, page]); return reason ? { opened: false, reason } : { opened: true }; } });
  try {
    const result = open({ setting: "text size" }, chat);
    assert.deepEqual(result, { opened: true, where: settingsTarget("text size").where });
    assert.deepEqual(opened, [[chat.chatId, { tab: settingsTarget("text size").tab, anchor: "text-size" }]]);
    for (const context of [{}, { ...chat, scheduled: true }, { ...chat, subagent: true }, { ...chat, headless: () => true }]) {
      const refused = open({ setting: "theme" }, context);
      assert.equal(refused.not_executed, true);
      assert.match(refused.where, /^Settings, /);
    }
    assert.match(open({ setting: "zebra" }, chat).error, /No Settings page/);
    assert.equal(opened.length, 1);
    reason = "The user has an unsent message here.";
    const busy = open({ setting: "theme" }, chat);
    assert.deepEqual([busy.opened, busy.reason], [false, reason]);
    assert.match(busy.where, /^Settings, /);
  } finally { setGizmoHost(null); }
});
