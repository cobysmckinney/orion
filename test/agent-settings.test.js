// The Settings command's provider answers (src/agent/settings.js).

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { agentFixture, modelEnv } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";
agentFixture("agent-settings");
delete process.env.MODEL_RUNTIME;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH, PROVIDERS_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { readSavedConfig, loadConfig } = await import("../src/config.js");
const { final } = await import("./helpers/model-replies.js");
mkdirSync(CONFIG_DIR, { recursive: true });
// LEARNING=off: these tests count model calls; a background learning review would add one.
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n";
function config(extra = "", base = baseConfig) { writeFileSync(CONFIG_PATH, base + extra); }
beforeEach(() => {
  config();
  Object.assign(process.env, modelEnv);
  rmSync(APPROVALS_PATH, { force: true }); rmSync(PROVIDERS_PATH, { force: true });
});
async function agentWith(api, tools = [], ui = approvingUi(), extra = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...extra });
  await agent.start();
  return { agent, ui };
}
// 12, 13, 21. Settings.
function settingsUi(choices, answer) {
  const ui = approvingUi();
  ui.pickSetting = async () => choices.shift() ?? "close";
  ui.ask = async (question, secret, options = {}) => answer || options.initial || "";
  return ui;
}

test("an empty Settings API key answer keeps the current key and saves nothing", async () => {
  config("", "API_URL=https://fixture.invalid/v1\nMODEL=fixture\nTOOL_MODE=native\n");
  process.env.API_KEY = "environment-key";
  const { agent } = await agentWith(async () => final(), [], settingsUi(["api_key"], ""));
  await agent.submit("/settings");
  assert.doesNotMatch(readFileSync(CONFIG_PATH, "utf8"), /API_KEY/);
});

test("a Settings key for an environment endpoint stays in the session and leaves the saved provider intact", async t => {
  Object.assign(process.env, { API_URL: "https://alternate.invalid/v1", API_KEY: "alternate-fixture" });
  const { agent, ui } = await agentWith(async () => final(), [], settingsUi(["api_key"], "typed-fixture"));
  t.after(() => agent.quit());
  await agent.submit("/settings");
  assert.equal(process.env.API_KEY, "typed-fixture");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), baseConfig);
  assert.ok(ui.events.some(([event, text]) => event === "activity" && /this session/.test(text)));
  assert.doesNotMatch(JSON.stringify(ui.events), /typed-fixture|alternate-fixture/);
  delete process.env.API_URL;
  delete process.env.API_KEY;
  const restarted = await loadConfig({});
  assert.equal(restarted.API_URL, modelEnv.API_URL);
  assert.equal(restarted.API_KEY, modelEnv.API_KEY);
});

test("a Settings key for the same endpoint is saved without reformatting its address", async t => {
  process.env.API_URL = "https://FIXTURE.invalid:443/v1/";
  const { agent } = await agentWith(async () => final(), [], settingsUi(["api_key"], "typed-fixture"));
  t.after(() => agent.quit());
  await agent.submit("/settings");
  const saved = readSavedConfig();
  assert.equal(saved.API_URL, modelEnv.API_URL);
  assert.equal(saved.API_KEY, "typed-fixture");
  assert.equal(process.env.API_KEY, "typed-fixture");
});

test("a session-only Settings notice is accurate even when no address was ever saved", async t => {
  const before = "LEARNING=off\n";
  config("", before);
  const { agent, ui } = await agentWith(async () => final(), [], settingsUi(["api_key"], "typed-fixture"));
  t.after(() => agent.quit());
  await agent.submit("/settings");
  assert.equal(process.env.API_KEY, "typed-fixture");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
  const activity = ui.events.find(([event, text]) => event === "activity" && /this session/.test(text));
  assert.ok(activity);
  assert.doesNotMatch(activity[1], /different address|typed-fixture/);
});

test("a different provider saved while the Settings key prompt is open keeps its key", async t => {
  const changed = "API_URL=https://fixture.invalid/other\nAPI_KEY=other-fixture\nMODEL=other\n";
  const ui = settingsUi(["api_key"], "");
  ui.ask = async () => { config("", changed); return "typed-fixture"; };
  const { agent } = await agentWith(async () => final(), [], ui);
  t.after(() => agent.quit());
  await agent.submit("/settings");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), changed);
  assert.equal(process.env.API_KEY, "typed-fixture");
});

test("a change of active endpoint during a Settings prompt discards the pending key", async t => {
  const ui = settingsUi(["api_key"], "");
  ui.ask = async () => {
    Object.assign(process.env, { API_URL: "https://other.invalid/v1", API_KEY: "other-fixture" });
    return "typed-fixture";
  };
  const { agent } = await agentWith(async () => final(), [], ui);
  t.after(() => agent.quit());
  await agent.submit("/settings");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), baseConfig);
  assert.equal(process.env.API_KEY, "other-fixture");
  assert.ok(ui.events.some(([event, , text]) => event === "notice" && /address changed/.test(text)));
});

test("Settings model and tool-mode changes update the active saved provider", async () => {
  const { agent } = await agentWith(async () => final(), [], settingsUi(["model", "tool_mode"], "settings-model"));
  await agent.submit("/settings");
  const saved = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8"));
  const active = saved.providers.find((provider) => provider.id === saved.active);
  assert.equal(active.models[0], "settings-model");
  assert.equal(active.toolMode, "bridge");
  assert.equal(agent.toolMode, "bridge");
  assert.match(readFileSync(CONFIG_PATH, "utf8"), /MODEL=settings-model/);
});

test("Settings model picker uses the injected model listing", async () => {
  const ui = settingsUi(["model_pick"], "");
  let listed = 0;
  ui.pickModel = async (models) => models[0];
  const { agent } = await agentWith(async () => final(), [], ui, { fetchAvailableModels: async () => { listed++; return ["picked-model"]; } });
  await agent.submit("/settings");
  assert.equal(listed, 1);
  assert.equal(process.env.MODEL, "picked-model");
});
