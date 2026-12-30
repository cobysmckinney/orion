// First-run setup (#755): what Connect offers and sends, what
// "I don't have a key" says, and what the last screen saves.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FIRST_RUN_SERVICES, BLANK_CONNECTION, serviceOf, connectionAddress, missingForCheck, checkFields, saveFields, checkPassed, modelQueryReady,
  NO_KEY_REQUEST, KEY_STORAGE_HINT, connectionDraft, setupConnection, checkFailed,
} from "../src/desktop/renderer/first-run-view.js";
import { PROVIDER_PRESETS, PLACEHOLDER_KEY, OFFERED_PRESETS } from "../src/provider-presets.js";

const connection = (changes) => ({ ...BLANK_CONNECTION, ...changes });

test("Connect offers the listed services, another server and both local sign-ins", () => {
  assert.deepEqual(FIRST_RUN_SERVICES.map((service) => service.id), [...OFFERED_PRESETS, "other", "codex", "claude"]);
  assert.equal(FIRST_RUN_SERVICES.find((service) => service.id === "other").name, "Other (OpenAI- or Google-compatible)");
  // The Google format of Other, and services no longer offered, are still known by id.
  assert.deepEqual([serviceOf("google-other").id, serviceOf("google-other").kind], ["google-other", "api"]);
  assert.equal(serviceOf("azure").id, "azure");
  assert.deepEqual(FIRST_RUN_SERVICES.filter((service) => service.kind !== "api").map((service) => [service.id, service.kind]), [["codex", "codex"], ["claude", "claude"]]);
  assert.equal(BLANK_CONNECTION.service, PROVIDER_PRESETS[0].id);
  assert.equal(serviceOf("nope").id, PROVIDER_PRESETS[0].id, "an unknown service is the first preset");
});

test("a preset needs only its key; Azure its resource; another server its address", () => {
  assert.equal(missingForCheck(connection({ service: "openai" })), "Paste the key.");
  assert.equal(missingForCheck(connection({ service: "openai", apiKey: " sk-1 " })), "");
  assert.equal(connectionAddress(connection({ service: "openai" })), "https://api.openai.com/v1");
  assert.equal(missingForCheck(connection({ service: "azure", apiKey: "k" })), "Enter the resource name.");
  assert.equal(missingForCheck(connection({ service: "azure", apiKey: "k", resource: "bad name" })), "Enter the resource name.");
  assert.equal(connectionAddress(connection({ service: "azure", resource: "Contoso-AI" })), "https://contoso-ai.openai.azure.com/openai/v1");
  assert.match(missingForCheck(connection({ service: "envision", apiKey: "k" })), /query URL/);
  assert.equal(connectionAddress(connection({ service: "envision", apiUrl: " https://fixture.invalid/query?version=1 " })), "https://fixture.invalid/query?version=1");
  assert.equal(missingForCheck(connection({ service: "other", apiKey: "k" })), "Enter the server address.");
  assert.equal(missingForCheck(connection({ service: "other", apiKey: "k", apiUrl: " https://models.example/v1 " })), "");
  assert.equal(missingForCheck(connection({ service: "ollama" })), "", "a local server needs no key");
  assert.equal(missingForCheck(connection({ service: "codex" })), "");
  assert.equal(missingForCheck(connection({ service: "claude" })), "");
});

test("the check sends only what a check takes; the save adds what the check found (#791)", () => {
  const values = connection({ service: "openai", apiKey: "sk-1", model: "gpt-x" });
  assert.deepEqual(checkFields(values), { kind: "api", name: "OpenAI", model: "", apiUrl: "https://api.openai.com/v1", apiKey: "sk-1" });
  assert.deepEqual(checkFields(values, " gpt-x "), { kind: "api", name: "OpenAI", model: "gpt-x", apiUrl: "https://api.openai.com/v1", apiKey: "sk-1" });
  assert.deepEqual(saveFields(values, { toolMode: "bridge", instructionRole: "user" }),
    { kind: "api", name: "OpenAI", model: "gpt-x", apiUrl: "https://api.openai.com/v1", apiKey: "sk-1", dialect: "openai", toolMode: "bridge", instructionRole: "user" });
  assert.deepEqual(saveFields(values, { toolMode: "native", instructionRole: "" }).instructionRole, "", "a provider that takes system messages says so");
  assert.equal("instructionRole" in saveFields(values, null), false, "nothing found, nothing saved");
  assert.equal(saveFields(values, null).toolMode, "native", "the preset's tool mode until a check says otherwise");
  // A keyless local server is sent the placeholder key.
  assert.equal(checkFields(connection({ service: "lmstudio" })).apiKey, PLACEHOLDER_KEY);
  // Another server is named by its address (src/providers.js), not by the form.
  assert.equal(checkFields(connection({ service: "other", apiUrl: "https://models.example/v1", apiKey: "k" })).name, "");
  // The local sign-ins send no address or key, and use the text bridge.
  assert.deepEqual(saveFields(connection({ service: "claude", model: "sonnet" }), null), { kind: "claude", name: "Claude Code", model: "sonnet", toolMode: "bridge" });
  assert.deepEqual(checkFields(connection({ service: "codex", apiKey: "typed by mistake" })), { kind: "codex", name: "Codex", model: "" });
});

test("Connect lists the models on its own once the connection is complete, and Other asks for its format", () => {
  // A keyless local server and a local sign-in at once; a keyed service once its key is in.
  assert.equal(modelQueryReady(connection({ service: "ollama" })), true);
  assert.equal(modelQueryReady(connection({ service: "codex" })), true);
  assert.equal(modelQueryReady(connection({ service: "openai" })), false);
  assert.equal(modelQueryReady(connection({ service: "openai", apiKey: "k" })), true);
  // Another server needs a whole address; Foundry generates by RID and lists nothing.
  assert.equal(modelQueryReady(connection({ service: "other", apiUrl: "https://", apiKey: "k" })), false);
  assert.equal(modelQueryReady(connection({ service: "other", apiUrl: "https://models.example/v1", apiKey: "k" })), true);
  assert.equal(modelQueryReady(connection({ service: "palantir", apiUrl: "https://foundry.example", apiKey: "k" })), false);
  // The Google format of Other sends the Google dialect to the typed address.
  const google = checkFields(connection({ service: "google-other", apiUrl: " https://models.example/v1beta ", apiKey: "k" }));
  assert.deepEqual([google.apiUrl, google.dialect, google.name], ["https://models.example/v1beta", "google", ""]);
  assert.equal(missingForCheck(connection({ service: "google-other", apiKey: "k" })), "Enter the server address.");
  assert.equal(modelQueryReady(connection({ service: "google-other", apiUrl: "https://models.example/v1beta", apiKey: "k" })), true);
});

test("Continue needs an answer from this model, independently of discovery and native tools", () => {
  assert.equal(checkPassed(null), false);
  assert.equal(checkPassed({ running: "Checking…" }), false);
  assert.equal(checkPassed({ error: "Unreachable" }), false);
  assert.equal(checkPassed({ reachable: false }), false);
  assert.equal(checkPassed({ reachable: true, auth: "rejected" }), false);
  const listed = { reachable: true, auth: "ok", models: ["missing"] };
  assert.equal(checkPassed(listed), false);
  assert.equal(checkFailed(listed), false, "a listing is an intermediate state");
  const missing = { ...listed, kind: "model_not_found", model: "missing" };
  assert.equal(checkPassed(missing), false);
  assert.equal(checkFailed(missing), true);
  assert.equal(checkPassed({ ...listed, generation: "fail" }), false);
  assert.equal(checkPassed({ ...listed, generation: "pass", nativeTools: "fail", toolMode: "bridge", models: [] }), true);
  assert.equal(checkPassed({ ...listed, generation: "pass", nativeTools: "pass" }), true);
  assert.equal(checkPassed({ ...listed, generation: "pass", auth: "rejected" }), false);
});

test("no-key shortcuts initialize the editor and its first query without borrowing the managed server's fields", () => {
  const server = connection({ service: "other", apiUrl: "https://models.example/v1", apiKey: "fixture-token", model: "manual" });
  const draft = connectionDraft(server);
  for (const [kind, name] of [["codex", "Codex"], ["claude", "Claude Code"]]) {
    const client = setupConnection(kind, server);
    assert.deepEqual([client.kind, client.service, client.apiUrl, client.apiKey, client.model], [kind, kind, "", "", ""]);
    assert.equal(modelQueryReady(client), true);
    assert.deepEqual(checkFields(client), { kind, name, model: "" });
    assert.deepEqual(saveFields({ ...client, model: "chosen" }), { kind, name, model: "chosen", toolMode: "bridge" });
  }
  for (const [id, url] of [["ollama", "http://localhost:11434/v1"], ["lmstudio", "http://localhost:1234/v1"]]) {
    const local = setupConnection(id, server);
    assert.deepEqual([local.kind, local.service, local.apiUrl, local.apiKey, local.model], ["api", id, url, "", ""]);
    assert.deepEqual([checkFields(local).apiUrl, checkFields(local).apiKey], [url, PLACEHOLDER_KEY]);
    assert.equal(modelQueryReady(local), true);
    assert.equal(saveFields(local).apiKey, PLACEHOLDER_KEY);
  }
  const resumed = setupConnection(draft.service, draft);
  assert.deepEqual([resumed.apiUrl, resumed.model, resumed.apiKey], [server.apiUrl, server.model, ""]);
  assert.equal(modelQueryReady(resumed), false);
  assert.equal(missingForCheck(resumed), "Paste the key.");
  const google = setupConnection("google-other", server);
  assert.deepEqual([google.apiUrl, google.apiKey, google.model], [server.apiUrl, server.apiKey, server.model]);
  assert.equal(checkFields(google).dialect, "google");
  assert.equal(setupConnection("openai", google).apiKey, "");
});

test("Back retains non-secret fields and never carries an API key or URL credentials", () => {
  const values = connection({ service: "google-other", apiUrl: "https://models.example/v1beta", apiKey: "fixture-token", resource: "team", model: "manual" });
  assert.deepEqual(connectionDraft(values), { ...values, apiKey: "" });
  for (const apiUrl of ["https://key:token@models.example", "https://models.example/?token=x", "https://models.example/#secret"]) {
    assert.equal(connectionDraft({ ...values, apiUrl }).apiUrl, "");
  }
  assert.match(KEY_STORAGE_HINT, /plain-text copy.*compatibility/);
  assert.match(KEY_STORAGE_HINT, /^Gizmo uses the system key store.*your Gizmo data folder/);
  assert.doesNotMatch(KEY_STORAGE_HINT, /readable only by you/);
});

test("\"I don't have a key\" says what to ask for, and nothing about an employer", () => {
  assert.match(NO_KEY_REQUEST, /^I'd like to use Gizmo, a general-purpose AI agent/);
  assert.match(NO_KEY_REQUEST, /Gizmo keeps the key on this computer/);
  for (const words of ["address", "key", "which model", "keeps the key on this computer"]) assert.match(NO_KEY_REQUEST, new RegExp(words));
  assert.doesNotMatch(NO_KEY_REQUEST, /help desk|employer|government|organization/i);
  assert.match(NO_KEY_REQUEST, /opt in.*quota fallback.*load balancing/);
  assert.doesNotMatch(NO_KEY_REQUEST, /sends my requests only to/);
});

test("setup describes autonomy without changing any settings", () => {
  const setup = readFileSync(new URL("../src/desktop/renderer/FirstRun.jsx", import.meta.url), "utf8");
  assert.match(setup, /works on its own and asks before sensitive actions/);
  assert.doesNotMatch(setup, /first-run-mode"|confirmTools|modeSettings/);
});
