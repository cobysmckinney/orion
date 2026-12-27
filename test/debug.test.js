import test from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, readdirSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixtureHome } from "./helpers/fixture-home.js";

// Isolated home: debug packs and the event log are written below it.
const { home } = fixtureHome("debug", { env: { ORION_LOG: "1" } });
// The stack frame tests: Gizmo's own folder, and a folder outside it.
const root = fileURLToPath(new URL("../", import.meta.url));
const { safeConfig, encodeDebugPack, decodeDebugPack, collectDebugPack, buildDebugPack, formatDebugPack, parseDebugPackFile,
  saveDebugPack, savedDebugPackText, listDebugPacks, safeStackFrames, setDebugStateProvider, runDebugCli } = await import("../src/debug.js");
const { recordDiagnostic, diagnosticEvents } = await import("../src/diagnostics.js");
const { reportIncident } = await import("../src/incidents.js");
const { appendEventLine, readRecentEvents } = await import("../src/event-log.js");
const { DEBUG_DIR } = await import("../src/constants.js");

test("configuration diagnostics exclude credentials, endpoint paths and arbitrary settings", () => {
  const safe = safeConfig("API_KEY=secret-key\nAPI_URL=https://user:password@example.com/private?token=secret\nMODEL=private-model\nARBITRARY=private-value\nSEARCH_API_KEY=secret-search\nSEARCH_PROVIDER=brave\nMAX_CONTEXT_CHARS=300000");
  assert.equal(safe.api_key_present, true);
  assert.equal(safe.search_api_key_present, true);
  assert.equal(safe.SEARCH_PROVIDER, "brave");
  assert.equal(safe.MAX_CONTEXT_CHARS, 300000);
  assert.equal(safe.endpoint.protocol, "https:");
  assert.doesNotMatch(JSON.stringify(safe), /secret|password|private|example.com/);
});

test("diagnostic events retain failure categories without arguments or error payloads", () => {
  recordDiagnostic("test_failure", { tool: "computer", action: "click", error: "ECONNREFUSED secret-key https://private", args: { password: "secret" }, content: "private" });
  const event = diagnosticEvents().at(-1);
  assert.equal(event.failure, "connection_refused");
  assert.equal(event.tool, "computer");
  assert.doesNotMatch(JSON.stringify(event), /secret|private|args|content/);
});

test("UIA diagnostics classify the warning and retain only its source location", () => {
  recordDiagnostic("uia_failure", { script_line: 1042, error: "UI Automation failed for this window: private content",
    script: "private script", args: { text: "private" } });
  const event = diagnosticEvents().at(-1);
  assert.equal(event.failure, "uia_failure");
  assert.equal(event.script_line, 1042);
  assert.doesNotMatch(JSON.stringify(event), /private|args/);
});

test("diagnostic events are appended to the persistent event log", () => {
  recordDiagnostic("log_probe", { tool: "read_file", duration_ms: 12 });
  const logged = readRecentEvents(50).filter((entry) => entry.event === "log_probe");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].duration_ms, 12);
  assert.ok(logged[0].run);
});

test("debug packs round-trip and snapshots include source/runtime diagnostics", async () => {
  const pack = await collectDebugPack();
  const decoded = decodeDebugPack(encodeDebugPack(pack));
  assert.deepEqual(decoded, JSON.parse(JSON.stringify(pack)));
  assert.equal(decoded.schema, "gizmo-debug-v3");
  assert.ok(decoded.sources["src/agent.js"]);
  assert.equal(decoded.interface, "terminal");
  assert.ok(decoded.recent_log.length > 0);
  assert.ok(Number.isInteger(decoded.data_dir.sessions));
  assert.deepEqual(parseDebugPackFile(formatDebugPack(pack)), decoded);
});

test("stack frames keep Gizmo-relative locations and drop the error message and outside paths", () => {
  const error = new Error("secret message");
  error.stack = "Error: secret message\n    at run (/home/someone/private/app.js:1:2)\n    at step (" + join(process.cwd(), "src", "agent.js") + ":10:4)";
  const frames = safeStackFrames(error);
  assert.deepEqual(frames, ["at run (<external>:1:2)", "at step (src/agent.js:10:4)"]);
});

test("incidents save a debug pack in ~/.edith/debug with agent state, and are throttled per kind", () => {
  setDebugStateProvider(() => ({ active_request: { id: 3 }, tool_timeline: [{ tool: "read_file", ok: false }] }));
  const path = reportIncident("request_failed", { error: new Error("API Error: 500 private body"), phase: "turn" });
  assert.ok(path && path.startsWith(join(home, ".edith", "debug")));
  const pack = parseDebugPackFile(readFileSync(path, "utf8"));
  assert.equal(pack.trigger, "incident");
  assert.equal(pack.incident.kind, "request_failed");
  assert.equal(pack.incident.error.failure, "server_error");
  assert.equal(pack.agent.active_request.id, 3);
  assert.doesNotMatch(JSON.stringify(pack), /private body/);
  assert.equal(reportIncident("request_failed", { error: new Error("again") }), null);
  assert.equal(listDebugPacks()[0].kind, "request_failed");
  setDebugStateProvider(null);
});

test("synthetic debug pack excludes credentials, page text, conversation and tool arguments", () => {
  const secrets = ['synthetic-api-key-DO-NOT-EXPORT', 'synthetic-page-DO-NOT-EXPORT',
    'synthetic-conversation-DO-NOT-EXPORT', 'synthetic-tool-arg-DO-NOT-EXPORT'];
  recordDiagnostic('synthetic_probe', { tool: 'computer', args: { text: secrets[3] },
    content: secrets[1], error: new Error(secrets.join(' ')) });
  setDebugStateProvider(() => ({ active_request: { id: 3 }, tool_timeline: [{ tool: 'computer', ok: false }] }));
  const pack = parseDebugPackFile(formatDebugPack(buildDebugPack({ incident: {
    kind: 'request_failed', phase: secrets[2], error: new Error(secrets[0]),
  } })));
  setDebugStateProvider(null);
  const serialized = JSON.stringify(pack);
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, `Leaked ${secret}`);
  assert.equal(pack.incident.phase, undefined);
  assert.equal(pack.incident.error.failure, 'other');
  assert.equal(pack.agent.active_request.id, 3);
});

test("manual packs are listed newest first and bounded", () => {
  for (let index = 0; index < 3; index++) saveDebugPack({ ...buildDebugPack(), created_at: `2026-01-0${index + 1}T00:00:00.000Z` });
  const packs = listDebugPacks();
  assert.ok(packs.length >= 4);
  assert.ok(readdirSync(join(home, ".edith", "debug")).length <= 40);
});

test("a saved pack's text is read by its listed name, never by a path", () => {
  const path = saveDebugPack({ ...buildDebugPack(), created_at: "2026-02-01T00:00:00.000Z" });
  const name = path.split(/[\\/]/).pop();
  const contents = savedDebugPackText(name, "contents");
  assert.match(contents, /Events:/);
  assert.doesNotMatch(contents, /BEGIN EDITH DEBUG PACK/);
  const file = savedDebugPackText(name, "file");
  assert.equal(file, readFileSync(path, "utf8"));
  for (const bad of ["../config", join(home, ".edith", "debug", name), "edith-debug-x/../../config.txt", 42, null]) {
    assert.throws(() => savedDebugPackText(bad, "contents"), /Unknown debug pack/);
  }
  assert.throws(() => savedDebugPackText("edith-debug-missing-manual.txt"), /no longer saved/);
  assert.throws(() => savedDebugPackText(name, "path"), /contents or its file/);
  // A file with a pack's name that holds no pack is refused, not shown.
  writeFileSync(join(home, ".edith", "debug", "edith-debug-2099-manual.txt"), "not a pack");
  assert.throws(() => savedDebugPackText("edith-debug-2099-manual.txt", "file"), /readable Gizmo debug pack/);
  assert.throws(() => savedDebugPackText("edith-debug-2099-manual.txt", "contents"), /readable Gizmo debug pack/);
});

test("only diagnostic metadata from older logs enters a new pack", () => {
  const fields = { at: "2026-02-01T00:00:00.000Z", run: "abcdef12", elapsed_ms: 25, event: "historic_probe",
    tool: "read_file", count: 3, failure: "permission_denied", error_code: "EACCES", error_fingerprint: "0123456789abcdef" };
  appendEventLine({ ...fields, content: "private text", args: { path: "private" }, error: "private text" });
  appendEventLine({ event: "malformed_probe", error_code: "PRIVATE", error_fingerprint: "private", run: "private", at: "private",
    failure: "private text", tool: ["private"], source: "https://private", duration_ms: "private" });
  const events = buildDebugPack().recent_log;
  assert.deepEqual(events.find(entry => entry.event === "historic_probe"), fields);
  assert.deepEqual(events.find(entry => entry.event === "malformed_probe"), { event: "malformed_probe" });
});

test("diagnostics keep event names and protocols bounded and cannot be changed by the caller", () => {
  const event = recordDiagnostic("status\nprivate text", { count: 9 });
  event.content = "private text";
  const latest = diagnosticEvents().at(-1);
  assert.equal(latest.event, "other");
  assert.equal(latest.count, 9);
  assert.equal(latest.content, undefined);
  assert.doesNotMatch(JSON.stringify(readRecentEvents(1)), /private/);
  const config = safeConfig("API_URL=private:token", { SEARCH_API_KEY: "private" });
  assert.equal(config.search_api_key_present, false, "a search key only in the environment is not used");
  assert.deepEqual(config.endpoint, { valid: false });
});

test("multi-line error text cannot pass as stack frames and errors need not be stringifiable", () => {
  const error = new Error("failed\n    at private text\n    at privateSecret (/private/file.js:1:2)");
  const frames = safeStackFrames(error);
  assert.ok(frames.length > 0);
  assert.doesNotMatch(JSON.stringify(frames), /private/);
  const unknown = Object.create(null);
  assert.doesNotThrow(() => reportIncident("unusual_error", { error: unknown }));
  const broken = { get message() { throw new Error("private"); } };
  assert.doesNotThrow(() => reportIncident("broken_error", { error: broken }));
});

test("saved pack operations ignore links, mismatched files and incomplete blocks", () => {
  const pack = buildDebugPack();
  const directory = DEBUG_DIR;
  mkdirSync(directory, { recursive: true });
  const original = join(home, "other.txt");
  writeFileSync(original, formatDebugPack(pack));
  const linked = "gizmo-debug-link-manual.txt";
  linkSync(original, join(directory, linked));
  assert.ok(!listDebugPacks().some(entry => entry.name === linked));
  assert.throws(() => savedDebugPackText(linked, "file"), /no longer saved/);
  const incomplete = "gizmo-debug-incomplete-manual.txt";
  writeFileSync(join(directory, incomplete), "-----BEGIN GIZMO DEBUG PACK-----\nprivate\n-----END GIZMO DEBUG PACK-----");
  assert.throws(() => savedDebugPackText(incomplete, "file"), /readable Gizmo debug pack/);
  const notes = join(directory, "gizmo-debug-notes.txt");
  writeFileSync(notes, "keep me");
  utimesSync(notes, 1, 1);
  for (let index = 0; index < 41; index++) {
    writeFileSync(join(directory, `gizmo-debug-example-${index}-manual.txt`), formatDebugPack(pack));
  }
  saveDebugPack({ ...pack, created_at: "2030-01-15T12:34:56.000Z" });
  assert.equal(readFileSync(notes, "utf8"), "keep me");
});

test("the debug command checks even its latest file, event limits and pack size", async () => {
  mkdirSync(DEBUG_DIR, { recursive: true });
  const invalid = join(DEBUG_DIR, "gizmo-debug-newest-manual.txt");
  writeFileSync(invalid, "private text");
  const later = new Date(Date.now() + 60_000);
  utimesSync(invalid, later, later);
  const written = [];
  const output = { write: text => written.push(text) };
  await assert.rejects(runDebugCli(["--latest"], output), /readable Gizmo debug pack/);
  for (const args of [["--events"], ["--events", "401"]]) {
    await assert.rejects(runDebugCli(["--read", ...args], output), /needs a number/);
  }
  assert.deepEqual(written, []);
  assert.throws(() => encodeDebugPack({ content: "x".repeat(8_000_000) }), /too large/);
});

test("a debug pack sends this run's events once: in recent_log while the file log is written", async () => {
  recordDiagnostic("dedupe_probe", { tool: "read_file" });
  const pack = await collectDebugPack();
  assert.equal(pack.events, undefined);
  assert.ok(pack.recent_log.some((entry) => entry.event === "dedupe_probe"));
  const previous = process.env.ORION_LOG;
  process.env.ORION_LOG = "0";
  try {
    const offline = await collectDebugPack();
    assert.ok(offline.events.some((entry) => entry.event === "dedupe_probe"));
  } finally { process.env.ORION_LOG = previous; }
});

test("debug packs keep only real stack frames and read config lines with spaces", () => {
  const error = new Error("x");
  error.stack = "Error: Command failed\nat line 1 the password is hunter2\n    at real (C:\\Users\\John (Admin)\\proj\\x.js:10:5)";
  const frames = safeStackFrames(error);
  assert.equal(frames.length, 1);
  assert.ok(!frames[0].includes("hunter2") && !frames[0].includes("John"), frames[0]);
  assert.equal(safeConfig("API_KEY = abc\nAPI_URL = https://api.openai.com/v1\n").api_key_present, true);
});

test('file:// stack frames with percent-encoded spaces map to Gizmo-relative paths', () => {
  const inside = pathToFileURL(join(root, 'src', 'dir with space', 'tool.js')).href;
  const outside = pathToFileURL(join(home, 'private dir', 'app.js')).href;
  assert.match(inside, /%20/);
  const error = new Error('secret');
  error.stack = `Error: secret\n    at run (${inside}:12:5)\n    at ${pathToFileURL(join(root, 'src', 'agent.js')).href}:3:1\n    at other (${outside}:1:2)`;
  assert.deepEqual(safeStackFrames(error), ['at run (src/dir with space/tool.js:12:5)', 'at src/agent.js:3:1', 'at other (<external>:1:2)']);
});
