// First-run setup (src/agent/setup.js).

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fixtureHome } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";
// Modules that read ~/.edith load after HOME points at a fixture.
fixtureHome("setup");
const { interactiveSetup } = await import("../src/agent/setup.js");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { loadConfig } = await import("../src/config.js");
const { desktopSettingsSnapshot } = await import("../src/desktop/settings.js");
const original = { API_URL: "https://original.invalid/v1", API_KEY: "original-fixture", MODEL: "fixture", TOOL_MODE: "native" };
const alternate = "https://alternate.invalid/v1";
beforeEach(() => {
  for (const key of ["API_URL", "API_KEY", "API_DIALECT", "MODEL", "MODEL_RUNTIME", "TOOL_MODE"]) delete process.env[key];
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "");
});

function savedProvider() {
  const text = Object.entries(original).map(([key, value]) => `${key}=${value}\n`).join("");
  writeFileSync(CONFIG_PATH, text);
  return text;
}

test("cancelling setup at the key prompt leaves the current address and key together", async () => {
  Object.assign(process.env, original);
  for (let attempt = 0; attempt < 2; attempt++) {
    const ui = { message() {}, activity() {}, ask: async (_, secret) => {
      if (secret) throw new Error("Setup cancelled.");
      return alternate;
    } };
    await assert.rejects(interactiveSetup(ui), /Setup cancelled/);
    assert.equal(process.env.API_URL, original.API_URL);
    assert.equal(process.env.API_KEY, original.API_KEY);
    assert.equal(readFileSync(CONFIG_PATH, "utf8"), "");
  }
});

test("setup cannot borrow a different connection's key while the address prompt is open", async () => {
  const before = savedProvider();
  Object.assign(process.env, original);
  const ui = recordingUi({ async ask() {
    Object.assign(process.env, { API_URL: alternate, API_KEY: "alternate-fixture" });
    return original.API_URL;
  } });
  await assert.rejects(interactiveSetup(ui), /connection changed/);
  assert.equal(process.env.API_URL, alternate);
  assert.equal(process.env.API_KEY, "alternate-fixture");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
});

test("an environment address override needs its own key in Settings and at startup", async () => {
  const before = savedProvider();
  process.env.API_URL = alternate;
  await assert.rejects(loadConfig({}), /address changed/);
  assert.equal(process.env.API_KEY, undefined);
  assert.equal(desktopSettingsSnapshot(original, process.env).keyConfigured, false);
  process.env.API_KEY = "alternate-fixture";
  assert.equal(desktopSettingsSnapshot(original, process.env).keyConfigured, true);
  assert.equal((await loadConfig({})).API_KEY, "alternate-fixture");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
});

test("startup asks for a new provider key and leaves the old connection intact on cancellation", async t => {
  const before = savedProvider();
  const { createAgent } = await import("../src/agent.js");
  process.env.API_URL = alternate;
  const prompts = [];
  const ui = recordingUi({ async ask(_, secret) {
    prompts.push(secret);
    if (secret) throw new Error("Setup cancelled.");
    return "";
  } });
  const agent = createAgent(ui, { loadCustomTools: async () => [] });
  t.after(() => agent.quit());
  await assert.rejects(agent.start(), /Setup cancelled/);
  assert.deepEqual(prompts, [false, true]);
  assert.equal(process.env.API_KEY, undefined);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
});

test("cancelling after entering a replacement key discards all pending settings", async () => {
  Object.assign(process.env, original);
  const answers = ["palantir", "https://alternate.invalid", "new-fixture"];
  const ui = { activity() {}, message() {}, ask: async () => {
    if (!answers.length) throw new Error("Setup cancelled.");
    return answers.shift();
  } };
  await assert.rejects(interactiveSetup(ui), /Setup cancelled/);
  for (const [key, value] of Object.entries(original)) assert.equal(process.env[key], value);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), "");
});

test("equivalent spelling of the same endpoint still uses its configured key", async () => {
  savedProvider();
  process.env.API_URL = "https://ORIGINAL.invalid:443/v1/";
  assert.equal(desktopSettingsSnapshot(original, process.env).keyConfigured, true);
  assert.equal((await loadConfig({})).API_KEY, original.API_KEY);
});

test("startup never saves a prompted key under a different address supplied by the file", async () => {
  const before = `API_URL=${original.API_URL}\nMODEL=fixture\n`;
  writeFileSync(CONFIG_PATH, before);
  process.env.API_URL = alternate;
  const ui = recordingUi({ ask: async () => "typed-fixture" });
  const active = await loadConfig(ui);
  assert.equal(active.API_URL, alternate);
  assert.equal(active.API_KEY, "typed-fixture");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
  assert.ok(ui.events.some(([type, message]) => type === "activity" && /this session/.test(message)));
});

test("a saved key with no saved address is not offered to an environment endpoint", async () => {
  writeFileSync(CONFIG_PATH, "API_KEY=orphan-fixture\nMODEL=fixture\n");
  process.env.API_URL = alternate;
  await assert.rejects(loadConfig({}), /address changed/);
  assert.equal(process.env.API_KEY, undefined);
  assert.equal(desktopSettingsSnapshot({ API_KEY: "orphan-fixture" }, process.env).keyConfigured, false);
});

test("setup with a different provider in the environment leaves the saved provider intact", async () => {
  const before = savedProvider();
  Object.assign(process.env, { API_URL: alternate, API_KEY: "alternate-fixture", MODEL: "other" });
  const config = await interactiveSetup({ ask: async () => "", activity() {}, message() {} });
  assert.equal(config.API_URL, alternate);
  assert.equal(config.API_KEY, "alternate-fixture");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
});

test("dismissing the first-run runtime choice cancels setup instead of continuing as API setup", async () => {
  // HOME is an empty fixture, so setup asks which runtime to use first.
  const asked = [];
  const ui = { pickSetting: async () => null, ask: async (label) => { asked.push(label); return "x"; }, setState() {}, activity() {}, message() {} };
  await assert.rejects(interactiveSetup(ui), /Setup cancelled/);
  assert.deepEqual(asked, [], "no API question follows a dismissed choice");
  // Choosing a runtime still continues setup.
  const chosen = { ...ui, pickSetting: async () => "api", ask: async () => { throw new Error("Cancelled."); } };
  await assert.rejects(interactiveSetup(chosen), /Cancelled/);
});
