// Persistent PowerShell session per chat (src/ps-session.js, the
// shell-session feature) and full command output saved to files. Real
// powershell.exe cases run on Windows only; the protocol and spool cases run
// everywhere.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fixtureHome } from "./helpers/fixture-home.js";
import { spawnPowerShellSync } from "./powershells.js";

const windows = process.platform === "win32";
// Long path form, as PowerShell reports locations.
// Set HOME and the workspace before importing src/. After the tests the
// harness restores the environment and removes the folder with retries.
const { root: fixture, home, workspace } = fixtureHome("ps-session", { workspace: true });

const { CONFIG_DIR, MAX_TOOL_RESULT_CHARS } = await import("../src/constants.js");
const { PowerShellSession, createMarkerReader, buildSessionScript, launchLocalHost, livePowerShellHosts, SESSION_HOST_SCRIPT, PIPE_PREFIX } = await import("../src/ps-session.js");
const { powerShellPath } = await import("../src/windows-system.js");
const { POWERSHELL_HOST } = await import("../src/constants.js");
const { createOutputSpool, OUTPUT_DIR } = await import("../src/output-files.js");
const { createShellCapture, createOutputBuffer } = await import("../src/shell.js");
const { boundToolResult } = await import("../src/tool-results.js");
const { toolStepDetail } = await import("../src/tool-presentation.js");
const features = await import("../src/features/index.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { validateToolArguments } = await import("../src/protocol.js");

const sessions = [];
function newSession(options = {}) {
  // Exercise the actual stop grace period, including the native child cleanup.
  const session = new PowerShellSession({ cwd: workspace, ...options });
  sessions.push(session);
  return session;
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitUntilGone(pid, ms = 10_000) {
  const until = Date.now() + ms;
  while (isAlive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  return !isAlive(pid);
}

// Each test owns its own hosts. Keeping them until file teardown leaves
// more than a dozen PowerShell runtimes competing with the cleanup tests.
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
});

// ---- portable cases ------------------------------------------------------

test("the marker reader streams short progress while a split reply is still pending", () => {
  const stream = new PassThrough();
  const reader = createMarkerReader(stream);
  const id = "a".repeat(24);
  const chunks = [], payloads = [];
  reader.expect({ id, onText: text => chunks.push(text), onMarker: value => payloads.push(value) });
  stream.write("working\n");
  assert.deepEqual(chunks, ["working"], "only the newline could start a marker");
  stream.write("\n");
  assert.deepEqual(chunks, ["working", "\n"], "the marker's newline releases the line ending");
  for (const char of "\u0001EDITH-END:" + id + ":PAYLOAD") stream.write(char);
  assert.deepEqual(payloads, [], "the reply still needs its final newline");
  stream.write("\n");
  reader.release();
  assert.deepEqual(chunks, ["working", "\n"]);
  assert.deepEqual(payloads, ["PAYLOAD"]);
});

test("marker reader routes text per request and finds markers split across chunks", () => {
  const stream = new PassThrough();
  const reader = createMarkerReader(stream);
  let text = "";
  let payload = null;
  reader.expect({ id: "abc", onText: (chunk) => { text += chunk; }, onMarker: (value) => { payload = value; } });
  for (const chunk of ["hello ", "world\n\u0001EDI", "TH-END:ab", "c:PAYLOAD\nlate output"]) stream.write(chunk);
  assert.equal(text, "hello world");
  assert.equal(payload, "PAYLOAD");
  // A forged marker with another id is ordinary output.
  let second = "";
  reader.expect({ id: "xyz", onText: (chunk) => { second += chunk; }, onMarker: () => {} });
  stream.write("fake \n\u0001EDITH-END:");
  assert.equal(second, "fake ");
  stream.write("abc:NOPE\nreal\n");
  assert.equal(second, "fake \n\u0001EDITH-END:abc:NOPE\nreal");
  reader.release();
  assert.equal(second, "fake \n\u0001EDITH-END:abc:NOPE\nreal\n");
});

test("the marker suffix preserves whole UTF-8 characters in memory, across the spill and on disk", () => {
  const symbol = "🚀";
  for (const length of [100, 24_000, 25_000]) {
    const stream = new PassThrough();
    const reader = createMarkerReader(stream);
    const capture = createShellCapture();
    const chunks = [];
    reader.expect({ id: "a".repeat(24), onText(text) { chunks.push(text); capture.append("stdout", text); }, onMarker() {} });
    const prefix = "x".repeat(length);
    stream.write(Buffer.from(prefix));
    assert.equal(chunks.join(""), prefix);
    const bytes = Buffer.from(symbol + ".".repeat(35));
    stream.write(bytes.subarray(0, 2));
    stream.write(bytes.subarray(2));
    const suffix = "-".repeat(46);
    stream.write(Buffer.from(suffix));
    reader.release();
    stream.end();
    const expected = prefix + bytes.toString() + suffix;
    assert.ok(chunks.every(text => text.isWellFormed()));
    assert.equal(chunks.join(""), expected);
    const result = capture.applyTo({});
    assert.ok(result.stdout.includes(symbol));
    if (length === 100) assert.equal(result.stdout, expected);
    else {
      const saved = readFileSync(result.full_output_path);
      assert.ok(saved.includes(Buffer.from(expected)));
      assert.ok(!saved.includes(Buffer.from("\ufffd")));
      assert.match(result.note, /complete stdout and stderr/);
      assert.equal(result.full_output_truncated, undefined);
    }
  }
  const shown = createOutputBuffer(3, 3);
  shown.append(`ab${symbol}middle${symbol}cd`);
  assert.equal(shown.text(), "ab\n… [10 characters omitted] …\ncd");
});

test("a capped shell output file is described as incomplete", () => {
  const capture = createShellCapture({ spool: options => createOutputSpool({ ...options, maxBytes: 25_000 }) });
  capture.append("stdout", "x".repeat(26_000) + "END-MARKER");
  const result = capture.applyTo({});
  assert.equal(result.full_output_truncated, true);
  assert.doesNotMatch(readFileSync(result.full_output_path, "utf8"), /END-MARKER/);
  assert.match(result.note, /full_output_path.*incomplete.*narrow.*redirect/);
  assert.doesNotMatch(result.note, /complete stdout and stderr/);
});

test("shell guidance uses the actual saved byte count to choose a reader", async () => {
  const { MAX_TEXT_FILE_BYTES } = await import("../src/binary.js");
  for (const bytes of [MAX_TEXT_FILE_BYTES, MAX_TEXT_FILE_BYTES + 1]) {
    const capture = createShellCapture({ spool: () => ({
      append() {}, finish: () => ({ path: "saved.txt", bytes, truncated: false }),
    }) });
    capture.append("stdout", "🚀".repeat(13_000));
    const result = capture.applyTo({});
    assert.equal(result.full_output_path, "saved.txt");
    assert.match(result.note, /complete stdout and stderr/);
    if (bytes > MAX_TEXT_FILE_BYTES) {
      assert.match(result.note, /run_shell/);
      assert.doesNotMatch(result.note, /read_file|search_files/);
    } else assert.match(result.note, /read_file.*search_files/);
  }
});

test("session script keeps the one-off exit-code rules and quotes cwd literally", () => {
  const script = buildSessionScript("Write-Output hi", "C:\\it's [odd]");
  assert.match(script, /\$__edith_ok = \$\?/);
  assert.match(script, /if \(\$LASTEXITCODE\) \{ \$global:__edith_exit = \$LASTEXITCODE \}/);
  assert.match(script, /Set-Location -LiteralPath 'C:\\it''s \[odd\]'/);
  assert.match(script, /\$ErrorActionPreference = 'Stop'/);
});

test("every quote character PowerShell recognises is doubled, so a folder name cannot end the string", async () => {
  const { psQuote } = await import("../src/powershell-quote.js");
  assert.equal(psQuote("C:\\John\u2019s Files"), "'C:\\John\u2019\u2019s Files'");
  assert.equal(psQuote("a'b\u2018c\u2019d\u201ae\u201bf"), "'a''b\u2018\u2018c\u2019\u2019d\u201a\u201ae\u201b\u201bf'");
  const hostile = "C:\\x\\a\u2019;Write-Output INJECTED;\u2018b";
  const line = buildSessionScript("Write-Output hi", hostile).split("\n").find((entry) => entry.startsWith("Set-Location"));
  assert.equal(line, `Set-Location -LiteralPath 'C:\\x\\a\u2019\u2019;Write-Output INJECTED;\u2018\u2018b'`);
});

test("embedded text reaches PowerShell unchanged, as letters, digits and + / = only", { skip: !windows }, async () => {
  const { psEmbeddedText } = await import("../src/powershell-quote.js");
  const text = "a'b’c\"d $(calc) `e\r\né\u{1F600}";
  const expression = psEmbeddedText(text);
  assert.match(expression, /FromBase64String\('[A-Za-z0-9+/=]*'\)/);
  assert.doesNotMatch(expression, /calc/);
  const script = `[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; [Console]::Out.Write(${expression})`;
  const result = spawnSync(powerShellPath(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
  assert.equal(result.stdout, text, result.stderr);
});

test("a folder named with a typographic quote works as cwd and runs nothing from its name", { skip: !windows }, async () => {
  const plain = join(workspace, "John\u2019s Files");
  const hostile = join(workspace, "a\u2019;Write-Output INJECTED-BY-FOLDER-NAME;\u2018b");
  mkdirSync(plain, { recursive: true });
  mkdirSync(hostile, { recursive: true });
  const session = newSession();
  for (const cwd of [plain, hostile]) {
    const result = await session.run({ command: "Write-Output hello", cwd });
    assert.equal(result.exit_code, 0, JSON.stringify(result));
    assert.equal(result.stdout.trim(), "hello");
    assert.equal(result.cwd, cwd);
  }
});

test("output spool keeps small output in memory and streams large output to one labeled file", () => {
  const root = join(fixture, "spool");
  const small = createOutputSpool({ root, threshold: 100 });
  small.append("stdout", "short");
  assert.equal(small.finish(), null);
  assert.equal(existsSync(root), false, "nothing written for small output");

  const large = createOutputSpool({ root, threshold: 100 });
  large.append("stderr", "early-error\n");
  for (let i = 0; i < 50; i++) large.append("stdout", `line ${i}\n`);
  assert.equal(existsSync(root), true, "large output is written as it arrives");
  const saved = large.finish({ header: "header line" });
  const body = readFileSync(saved.path, "utf8");
  assert.match(body, /^header line\n/);
  assert.match(body, /===== stdout \(\d+ bytes\) =====\nline 0\n[\s\S]*line 49\n/);
  assert.match(body, /===== stderr \(\d+ bytes\) =====\nearly-error\n/);
  assert.deepEqual(readdirSync(join(root, readdirSync(root)[0])).filter((name) => name.endsWith(".part")), [], "part files removed");

  const capped = createOutputSpool({ root, threshold: 10, maxBytes: 64 });
  capped.append("stdout", "x".repeat(500));
  const cappedSaved = capped.finish();
  assert.equal(cappedSaved.truncated, true);
  assert.match(readFileSync(cappedSaved.path, "utf8"), /output file truncated/);

  const discarded = createOutputSpool({ root, threshold: 10 });
  discarded.append("stdout", "y".repeat(50));
  discarded.discard();
  for (const day of readdirSync(root)) {
    assert.deepEqual(readdirSync(join(root, day)).filter((name) => name.endsWith(".part")), []);
  }
});

test("run_shell accepts fresh, and shell_session is offered only where a session persists", () => {
  assert.doesNotThrow(() => validateToolArguments("run_shell", { command: "x", fresh: true }));
  assert.throws(() => validateToolArguments("run_shell", { command: "x", fresh: "yes" }));
  // Elsewhere every call is its own process: the tool could only say so.
  assert.equal(TOOL_DEFINITIONS.some((definition) => definition.function.name === "shell_session"), windows);
  if (windows) assert.doesNotThrow(() => validateToolArguments("shell_session", { action: "status" }));
  assert.throws(() => validateToolArguments("shell_session", { action: "explode" }));
});

// ---- Windows PowerShell cases ---------------------------------------------

test("state persists: variables, functions, location and imported modules", { skip: !windows }, async () => {
  const session = newSession();
  const moduleDir = join(fixture, "mods");
  mkdirSync(moduleDir, { recursive: true });
  const modulePath = join(moduleDir, "EdithFixture.psm1");
  writeFileSync(modulePath, "function Get-EdithFixture { 'from-module' }\nExport-ModuleMember -Function Get-EdithFixture\n");
  const sub = join(workspace, "sub dir");
  mkdirSync(sub, { recursive: true });

  let result = await session.run({ command: `$kept = 41 + 1; function Get-Kept { "fn-$kept" }; Set-Location -LiteralPath '${sub}'; Import-Module -Name '${modulePath}'` });
  assert.equal(result.exit_code, 0, JSON.stringify(result));
  assert.equal(result.cwd, sub);
  result = await session.run({ command: "Write-Output \"$kept|$(Get-Kept)|$((Get-Location).Path)|$(Get-EdithFixture)\"" });
  assert.equal(result.exit_code, 0, JSON.stringify(result));
  assert.equal(result.stdout.trim(), `42|fn-42|${sub}|from-module`);
  // Native programs start in the session location too.
  result = await session.run({ command: "cmd /c cd" });
  assert.equal(result.stdout.trim(), sub);
  const status = await session.status();
  assert.equal(status.running, true);
  assert.equal(status.cwd, sub);
  assert.ok(status.modules.includes("EdithFixture"), JSON.stringify(status));
  // The resolver's edition: PowerShell 7 when installed, else 5.1.
  assert.match(status.ps_version, POWERSHELL_HOST.edition === "core" ? /^7\./ : /^5\.1\./);
});

test("the session host starts without Gizmo's API key in its environment", { skip: !windows }, async () => {
  const saved = process.env.API_KEY;
  process.env.API_KEY = "sk-fixture-not-a-secret";
  try {
    const result = await newSession().run({ command: 'Write-Output "[$env:API_KEY|$env:USERPROFILE]"' });
    assert.equal(result.stdout.trim(), `[|${home}]`, JSON.stringify(result));
  } finally {
    if (saved === undefined) delete process.env.API_KEY; else process.env.API_KEY = saved;
  }
});

test("exit codes match the one-off wrapper", { skip: !windows }, async () => {
  const session = newSession();
  const cases = [
    ["cmd /c exit 7", 7],
    ["cmd /c exit 7; Write-Output after", 7],
    ["Write-Output fine", 0],
    ["Write-Error boom", 1],
    ["throw 'thrown'", 1],
    ["Invoke-EdithDefinitelyMissingCmdlet", 1],
    ["Get-Item C:\\definitely-missing-edith -ErrorAction SilentlyContinue", 1],
    ["exit 4", 4],
    ["if (1) {", 1],
    ["Write-Output recovered", 0],
  ];
  for (const [command, expected] of cases) {
    const result = await session.run({ command });
    assert.equal(result.exit_code, expected, `${command}: ${JSON.stringify(result)}`);
  }
  const thrown = await session.run({ command: "throw 'thrown-message'" });
  assert.match(thrown.stderr, /thrown-message/);
  const parse = await session.run({ command: "if (1) {" });
  assert.match(parse.stderr, /Missing closing/);
});

test("errors render like a console: message and the command's own position, never the wrapper", { skip: !windows }, async () => {
  const session = newSession();
  const wrapperText = /__edith|\$ProgressPreference|Remove-Variable|FromBase64String|EnvironmentNewLine/;
  const nonTerminating = await session.run({ command: "$ErrorActionPreference = 'Continue'\nGet-Item -LiteralPath C:\\definitely-missing-edith-x\nWrite-Error 'soft-error'\n'still-running'" });
  assert.equal(nonTerminating.exit_code, 0, JSON.stringify(nonTerminating));
  assert.match(nonTerminating.stdout, /still-running/);
  assert.match(nonTerminating.stderr, /Get-Item : Cannot find path/);
  assert.match(nonTerminating.stderr, /At line:2 char:1\r?\n\+ Get-Item -LiteralPath C:\\definitely-missing-edith-x/);
  assert.match(nonTerminating.stderr, /soft-error/);
  assert.doesNotMatch(nonTerminating.stderr, wrapperText);

  const thrown = await session.run({ command: "$a = 1\nthrow 'thrown-here'" });
  assert.equal(thrown.exit_code, 1);
  assert.match(thrown.stderr, /thrown-here\r?\nAt line:2 char:1\r?\n\+ throw 'thrown-here'/);
  assert.doesNotMatch(thrown.stderr, wrapperText);

  const topLevel = await session.run({ command: "Write-Error 'top-level-error'" });
  assert.equal(topLevel.exit_code, 1);
  assert.match(topLevel.stderr, /^top-level-error/);
  assert.doesNotMatch(topLevel.stderr, wrapperText);
  assert.equal(topLevel.stdout, "", "errors go to stderr only");

  const parse = await session.run({ command: "'ok'\nif (1) {" });
  assert.equal(parse.exit_code, 1);
  assert.match(parse.stderr, /At line:2 char:\d+[\s\S]*Missing closing/);
  assert.doesNotMatch(parse.stderr, wrapperText);

  const returned = await session.run({ command: "'before'; return; 'after'" });
  assert.equal(returned.exit_code, 0, "return ends the command like a script");
  assert.equal(returned.stdout.trim(), "before");
});

test("stderr, warnings and UTF-8 text are captured", { skip: !windows }, async () => {
  const session = newSession();
  const result = await session.run({ command: "cmd /c \"echo native-err 1>&2\"; Write-Warning 'careful'; $word = 'héllo ✓ 日本'; Write-Output $word" });
  assert.equal(result.exit_code, 0, "benign native stderr is not failure");
  assert.match(result.stderr, /native-err/);
  assert.match(result.stdout, /WARNING: careful/);
  assert.match(result.stdout, /héllo ✓ 日本/);
  const again = await session.run({ command: "Write-Output $word.Length" });
  assert.equal(again.stdout.trim(), "10");
});

test("timeout stops the command and its native children while keeping session state", { skip: !windows }, async () => {
  const session = newSession();
  await session.run({ command: "$keep = 'kept'" });
  const pid = session.pid;
  let result = await session.run({ command: "Start-Sleep -Seconds 30", timeout_ms: 1_000 });
  assert.equal(result.timed_out, true);
  assert.equal(result.session_reset, undefined, JSON.stringify(result));
  assert.ok(result.duration_ms < 8_000, `took ${result.duration_ms}ms`);
  result = await session.run({ command: "cmd /c \"ping -n 30 127.0.0.1 >nul\"", timeout_ms: 1_500 });
  assert.equal(result.timed_out, true);
  assert.equal(result.session_reset, undefined, JSON.stringify(result));
  // taskkill /F returns before Windows has finished ending the processes, so
  // a stopped child may still be listed for a moment. The ping it ran would
  // last 30 seconds: one still there after a few seconds really survived.
  // Windows can reuse the PID of a parent that exited long ago. Its surviving
  // children (even winlogon) predate this session and cannot be ours.
  const children = `
    $started = [System.Diagnostics.Process]::GetCurrentProcess().StartTime
    @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $PID" -ErrorAction Stop |
      Where-Object { $_.Name -ne 'conhost.exe' -and $_.CreationDate -ge $started } |
      ForEach-Object { $_.Name + ':' + $_.ProcessId }) -join ','
  `;
  let left;
  for (let attempt = 0; attempt < 20; attempt++) {
    result = await session.run({ command: children });
    assert.equal(result.exit_code, 0, JSON.stringify(result));
    left = result.stdout.trim();
    if (!left) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal(left, "", "native child terminated");
  result = await session.run({ command: "$keep" });
  assert.equal(result.stdout.trim(), "kept", "variable kept");
  assert.equal(session.pid, pid, "same session process");
});

test("a command that cannot be stopped restarts the session and says state was lost", { skip: !windows }, async () => {
  const session = newSession({ stopGraceMs: 1_500 });
  await session.run({ command: "$keep = 'kept'" });
  const pid = session.pid;
  const result = await session.run({ command: "[Threading.Thread]::Sleep(60000)", timeout_ms: 1_000 });
  assert.equal(result.timed_out, true);
  assert.equal(result.session_reset, true);
  assert.match(result.note, /state .* was lost/);
  assert.ok(await waitUntilGone(pid), "old session process is gone");
  const next = await session.run({ command: "if ($keep) { 'still' } else { 'fresh' }" });
  assert.equal(next.stdout.trim(), "fresh");
  assert.notEqual(session.pid, pid);
});

// SHELL_IDLE_MINUTES (#770): an unused host is ended to free memory, and
// the next command says the earlier state is gone.
test("a session left idle past its limit ends, and the next command says so", { skip: !windows }, async () => {
  const session = newSession({ idleTimeoutMs: 1_500 });
  const hostsBefore = livePowerShellHosts();
  await session.run({ command: "$keep = 'kept'" });
  const pid = session.pid;
  assert.equal(livePowerShellHosts(), hostsBefore + 1);
  // Used again before the limit: still the same process.
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal((await session.run({ command: "$keep" })).stdout.trim(), "kept");
  assert.equal(session.pid, pid);
  assert.ok(await waitUntilGone(pid), "the idle session process ends");
  await session.status(); // after the idle stop, which waits for the exit
  assert.equal(session.running, false);
  assert.equal(livePowerShellHosts(), hostsBefore);
  const next = await session.run({ command: "if ($keep) { 'still' } else { 'fresh' }" });
  assert.equal(next.stdout.trim(), "fresh");
  assert.equal(next.session_reset, true);
  assert.match(next.note, /had not been used for less than a minute, so Gizmo ended it/);
  const after = await session.run({ command: "'again'" });
  assert.equal(after.session_reset, undefined, "said once");
});

test("cancellation through AbortSignal stops the command promptly", { skip: !windows }, async () => {
  const session = newSession();
  await session.run({ command: "$keep = 'kept'" });
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 500);
  const result = await session.run({ command: "Start-Sleep -Seconds 30" }, { signal: controller.signal });
  assert.equal(result.cancelled, true);
  assert.ok(Date.now() - started < 8_000, `took ${Date.now() - started}ms`);
  const before = await session.run({ command: "$keep" }, { signal: AbortSignal.abort() });
  assert.match(before.error, /Cancelled before execution/);
  assert.equal((await session.run({ command: "$keep" })).stdout.trim(), "kept");
});

// A session process that starts but never reports ready.
function silentHost() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.unref = () => {};
  child.kill = () => { setImmediate(() => child.emit("exit", null)); return true; };
  return child;
}

// Exercise the session's real control pipe and both marker readers. Only
// these stand-ins can receive a command or a tree termination request.
function simulatedHost({ stopGraceMs = 1_000, onTreeStop = child => child.emit("exit", 1) } = {}) {
  const child = silentHost();
  child.pid = 12345;
  const run = Promise.withResolvers();
  const stop = Promise.withResolvers();
  const operations = [];
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64");
  const marker = id => `\n\u0001EDITH-END:${id}:`;
  let id;
  function spawn(_file, args, options) {
    if (args[0] === "/PID") {
      operations.push("taskkill");
      const killer = silentHost();
      setImmediate(() => { killer.emit("close", 1); onTreeStop(child); });
      return killer;
    }
    const config = JSON.parse(Buffer.from(options.env.ORION_PS_CONFIG, "base64"));
    const pipe = createConnection(PIPE_PREFIX + config.pipe, () => {
      pipe.write(config.token + "\n");
      child.stdout.write(marker(config.token) + encode({ ready: true, cwd: workspace }) + "\n");
    });
    pipe.on("close", () => child.emit("exit", 0));
    child.once("exit", () => pipe.destroy());
    createInterface({ input: pipe }).on("line", line => {
      const message = JSON.parse(Buffer.from(line, "base64"));
      operations.push(message.op);
      if (message.op === "run") { id = message.id; run.resolve(); }
      if (message.op === "stop" && message.id === id) stop.resolve();
    });
    return child;
  }
  const session = newSession({ spawn, stopGraceMs, onStartFailure: error => { throw error; } });
  const controller = new AbortController();
  return {
    session, operations, started: run.promise, stop: stop.promise,
    run: timeout_ms => session.run({ command: "fixture", timeout_ms }, { signal: controller.signal }),
    abort: () => controller.abort(),
    reply: payload => child.stdout.write("output" + marker(id) + encode(payload) + "\n"),
    drain: () => child.stderr.write("diagnostic" + marker(id) + "\n"),
  };
}

for (const reason of ["cancel", "timeout"]) {
  test(`a late ${reason} preserves completion before the shell acknowledges Stop`, async () => {
    const host = simulatedHost();
    const running = host.run(reason === "timeout" ? 20 : undefined);
    await host.started;
    if (reason === "cancel") host.abort();
    await host.stop;
    host.reply({ stopped: false, exit_code: 0 });
    host.drain();
    const result = await running;
    assert.equal(result.exit_code, 0);
    assert.equal(result.stop_requested, reason);
    assert.equal(result.stop_acknowledged, false);
    assert.equal(result.cancelled, undefined);
    assert.equal(result.timed_out, undefined);
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, "output");
    assert.equal(result.stderr, "diagnostic");
    assert.match(toolStepDetail({ name: "run_shell" }, result), /did not acknowledge Stop[\s\S]*exit 0/i);
    assert.match(result.warnings.join(" "), /completed.*exit code 0/i);
    assert.doesNotMatch(JSON.stringify(result), /was stopped|terminated|was cancelled/i);
    assert.deepEqual(host.operations, ["run", "stop"]);
  });
}

test("Stop after the stdout marker leaves completion alone while stderr drains", async () => {
  const host = simulatedHost();
  const running = host.run();
  await host.started;
  host.reply({ stopped: false, exit_code: 7 });
  host.abort();
  await new Promise(resolve => setImmediate(resolve));
  host.drain();
  const result = await running;
  assert.equal(result.exit_code, 7);
  assert.equal(result.stop_requested, undefined);
  assert.equal(result.error, undefined);
  assert.equal(result.stderr, "diagnostic");
  assert.deepEqual(host.operations, ["run"]);
});

test("a stop reply disarms the session kill even if stderr outlasts the grace period", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = simulatedHost({ stopGraceMs: 10 });
  const running = host.run();
  await host.started;
  host.abort();
  await host.stop;
  host.reply({ stopped: true, pipeline_stopped: false, exit_code: 9, child_cleanup: "none_found" });
  t.mock.timers.tick(40);
  host.drain();
  const result = await running;
  t.mock.timers.reset();
  assert.deepEqual(host.operations, ["run", "stop"]);
  assert.equal(result.exit_code, 9);
  assert.equal(result.stop_acknowledged, true);
  assert.equal(result.pipeline_stopped, false);
  assert.match(toolStepDetail({ name: "run_shell" }, result), /acknowledged Stop.*completed with exit code 9/i);
  assert.equal(result.session_reset, undefined);
  assert.equal(result.stderr, "diagnostic");
  assert.equal(host.session.running, true);
});

test("Stop acknowledgement alone proves neither pipeline stop nor child cleanup", async () => {
  const host = simulatedHost();
  const running = host.run();
  await host.started;
  host.abort();
  await host.stop;
  host.drain();
  host.reply({ stopped: true, exit_code: null });
  const result = await running;
  assert.equal(result.stop_acknowledged, true);
  assert.equal(result.pipeline_stopped, undefined);
  assert.equal(result.child_cleanup, "unconfirmed");
  assert.equal(result.outcome_unknown, true);
  assert.match(result.error, /acknowledged Stop/);
  assert.doesNotMatch(result.error, /was stopped|terminated|was cancelled/);
});

test("a confirmed pipeline stop reports unsuccessful child cleanup separately", async () => {
  const host = simulatedHost();
  const running = host.run(20);
  await host.stop;
  host.drain();
  host.reply({ stopped: true, pipeline_stopped: true, child_cleanup: "unconfirmed", exit_code: null });
  const result = await running;
  assert.equal(result.timed_out, true);
  assert.equal(result.pipeline_stopped, true);
  assert.equal(result.child_cleanup, "unconfirmed");
  assert.match(result.error, /timeout.*pipeline.*stopped.*child.*unconfirmed/is);
  assert.doesNotMatch(result.error, /terminated/i);
});

test("a native exit during child cleanup preserves both the timeout and the code", async () => {
  const host = simulatedHost();
  const running = host.run(20);
  await host.stop;
  host.drain();
  host.reply({ stopped: true, pipeline_stopped: false, child_cleanup: "reported_success", exit_code: 1 });
  const result = await running;
  assert.equal(result.timed_out, true);
  assert.equal(result.exit_code, 1);
  assert.equal(result.pipeline_stopped, false);
  assert.equal(result.child_cleanup, "reported_success");
  assert.match(result.error, /reported exit code 1.*taskkill reported success/i);
  assert.doesNotMatch(result.error, /terminated|completed|pipeline stopped/i);
});

test("an unresponsive session can exit without proof that its children were cleaned up", async () => {
  const host = simulatedHost({ stopGraceMs: 15 });
  const running = host.run();
  await host.started;
  host.abort();
  const result = await running;
  assert.deepEqual(host.operations, ["run", "stop", "taskkill"]);
  assert.equal(result.stop_acknowledged, false);
  assert.equal(result.session_reset, true);
  assert.equal(result.session_exit_confirmed, true);
  assert.equal(result.outcome_unknown, true);
  assert.equal(result.child_cleanup, "unconfirmed");
  assert.doesNotMatch(result.error, /was stopped|terminated|was cancelled/i);
});

test("a late completion during forced cleanup still reports that the session was reset", async () => {
  const host = simulatedHost({
    stopGraceMs: 15,
    onTreeStop(child) {
      host.reply({ stopped: false, exit_code: 0 });
      host.drain();
      child.emit("exit", 0);
    },
  });
  const running = host.run();
  await host.started;
  host.abort();
  const result = await running;
  assert.equal(result.exit_code, 0);
  assert.equal(result.session_reset, true);
  assert.equal(result.session_exit_confirmed, true);
  assert.equal(result.child_cleanup, "unconfirmed");
});

test("a failed host kill and an expired exit wait do not confirm a session exit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = simulatedHost({
    stopGraceMs: 15,
    onTreeStop(child) {
      t.after(() => child.emit("exit", 0));
      child.kill = () => { child.emit("error", new Error("denied")); return false; };
    },
  });
  const running = host.run();
  await host.started;
  host.abort();
  await host.stop;
  t.mock.timers.tick(15);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5_000);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5_000);
  const result = await running;
  t.mock.timers.reset();
  assert.equal(result.session_reset, true);
  assert.equal(result.session_exit_confirmed, false);
  assert.equal(result.child_cleanup, "unconfirmed");
  assert.match(result.note, /may still be running/);
});

// Parse the whole host, but run only its selection and wait logic. Neither
// the real CIM query nor the function that launches taskkill is available
// to this fixture.
const helperHost = windows ? POWERSHELL_HOST : { path: "/usr/bin/pwsh", edition: "core" };
test("the host stop helper excludes earlier children and checks every cleanup result", {
  skip: !existsSync(helperHost.path) && "no PowerShell for the isolated helper fixture",
}, () => {
  const helper = SESSION_HOST_SCRIPT.match(/^function Stop-EdithChildren\b[\s\S]*?^}/m)[0];
  assert.doesNotMatch(helper, /::Start\(|taskkill\.exe/i);
  assert.match(SESSION_HOST_SCRIPT, /\$since = \[DateTime\]::Now\r?\n  \$async = \$ps\.BeginInvoke\(\)/);
  const script = `
$ErrorActionPreference = 'Stop'
[void][scriptblock]::Create([Console]::In.ReadToEnd())
${helper}
$start = [DateTime]::Now
function Get-CimInstance {
  if ($scenario -eq 'query_error') { throw 'query failed' }
  [pscustomobject]@{ ProcessId = 1; Name = 'previous.exe'; CreationDate = $start.AddMilliseconds(-10) }
  [pscustomobject]@{ ProcessId = 2; Name = 'conhost.exe'; CreationDate = $start.AddMilliseconds(5) }
  if ($scenario -eq 'previous') { return }
  $created = if ($scenario -eq 'unknown') { $null } elseif ($scenario -eq 'same_time') { $start } else { $start.AddMilliseconds(10) }
  [pscustomobject]@{ ProcessId = 3; Name = 'current.exe'; CreationDate = $created }
  if ($scenario -eq 'denied') {
    [pscustomobject]@{ ProcessId = 4; Name = 'also.exe'; CreationDate = $start.AddMilliseconds(20) }
  }
}
function Start-ChildTreeStop($ProcessId) {
  $script:targets += $ProcessId
  if ($scenario -eq 'start_error') { throw 'could not start' }
  $code = if ($scenario -eq 'denied' -and $ProcessId -eq 3) { 1 } else { 0 }
  $process = [pscustomobject]@{ ExitCode = $code }
  $process | Add-Member ScriptMethod WaitForExit { param($ms) $ms -gt 0 -and $script:scenario -ne 'timeout' }
  $process | Add-Member ScriptMethod Kill { $script:endedWait = $true }
  $process | Add-Member ScriptMethod Dispose { }
  return $process
}
$results = @{}
foreach ($scenario in 'previous','unknown','same_time','query_error','start_error','denied','timeout','success') {
  $targets = @()
  $endedWait = $false
  $outcome = Stop-EdithChildren $start
  $results[$scenario] = @($outcome, ($targets -join ','), $endedWait)
}
ConvertTo-Json -InputObject $results -Compress
`;
  const run = spawnPowerShellSync(helperHost, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    input: SESSION_HOST_SCRIPT, encoding: "utf8", cwd: workspace,
    env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    previous: ["none_found", "", false], unknown: ["unconfirmed", "", false],
    same_time: ["unconfirmed", "", false], query_error: ["unconfirmed", "", false],
    start_error: ["unconfirmed", "3", false], denied: ["unconfirmed", "3,4", false],
    timeout: ["unconfirmed", "3", true], success: ["reported_success", "3", false],
  });
});

test("Stop answers at once while a session is starting, and nothing runs", { skip: !windows }, async () => {
  const starts = [];
  const session = newSession({ startupTimeoutMs: 1_000, spawn: (...args) => { starts.push(args); return silentHost(); } });
  const controller = new AbortController();
  const started = Date.now();
  const running = session.run({ command: "'ran'" }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  const result = await running;
  assert.ok(Date.now() - started < 800, `took ${Date.now() - started}ms`);
  assert.deepEqual(result, { command: "'ran'", error: "Cancelled before execution; the command was not run." });
  await session.reset(); // after the start was given up on
  assert.equal(starts.length, 1);
});

test("Stop answers at once for a command waiting behind another, which keeps running", { skip: !windows }, async () => {
  const session = newSession();
  await session.run({ command: "$count = 0" });
  const first = session.run({ command: "Start-Sleep -Seconds 3; $count++; 'first'" });
  let firstDone = false;
  first.then(() => { firstDone = true; });
  const controller = new AbortController();
  const waiting = session.run({ command: "$count = 100" }, { signal: controller.signal });
  controller.abort();
  assert.match((await waiting).error, /Cancelled before execution/);
  assert.equal(firstDone, false);
  assert.equal((await first).stdout.trim(), "first");
  assert.equal((await session.run({ command: "$count" })).stdout.trim(), "1");
});

test("closing a session while it fails to start never runs the command on its own", { skip: !windows }, async () => {
  let fail;
  const start = new Promise((_, reject) => { fail = reject; });
  let fallbacks = 0;
  const session = newSession({ launcher: () => start, onStartFailure: () => { fallbacks++; return { ran: true }; } });
  const running = session.run({ command: "'ran'" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await session.dispose();
  fail(new Error("no host"));
  const result = await running;
  assert.match(result.error, /session was closed; the command was not run/);
  assert.equal(result.not_executed, true);
  assert.equal(fallbacks, 0);
});

test("interactive prompts fail fast instead of hanging", { skip: !windows }, async () => {
  const session = newSession();
  for (const command of ["Read-Host 'Name'", "pause", "Get-Credential", "$host.UI.PromptForChoice('t', 'm', @('&Yes', '&No'), 0)"]) {
    const started = Date.now();
    const result = await session.run({ command, timeout_ms: 20_000 });
    assert.equal(result.timed_out, undefined, `${command}: ${JSON.stringify(result)}`);
    assert.equal(result.exit_code, 1, `${command}: ${JSON.stringify(result)}`);
    assert.ok(Date.now() - started < 10_000);
  }
  const readHost = await session.run({ command: "Read-Host 'Name'" });
  assert.match(readHost.stderr, /NonInteractive/);
  // Native programs reading stdin see end-of-file, not the protocol pipe.
  const native = await session.run({ command: "cmd /c \"set /p answer=Answer? & echo got:[%answer%]\"", timeout_ms: 20_000 });
  assert.equal(native.timed_out, undefined, JSON.stringify(native));
  assert.equal((await session.run({ command: "Write-Output alive" })).stdout.trim(), "alive");
});

test("two agents get separate sessions and quitting one ends only its process", { skip: !windows }, async () => {
  const statesA = features.createFeatureStates("agent-a");
  const statesB = features.createFeatureStates("agent-b");
  const a = features.bindFeatureHandlers(statesA, "agent-a");
  const b = features.bindFeatureHandlers(statesB, "agent-b");
  await a.run_shell({ command: "$who = 'A'" });
  await b.run_shell({ command: "$who = 'B'" });
  const pidA = Number((await a.run_shell({ command: "$PID" })).stdout.trim());
  const pidB = Number((await b.run_shell({ command: "$PID" })).stdout.trim());
  assert.notEqual(pidA, pidB);
  assert.equal((await a.run_shell({ command: "$who" })).stdout.trim(), "A");
  assert.equal((await b.run_shell({ command: "$who" })).stdout.trim(), "B");
  assert.equal((await a.shell_session({ action: "status" })).pid, pidA);

  await features.disposeFeatureStates(statesA);
  assert.ok(await waitUntilGone(pidA), "agent A's powershell.exe exited");
  assert.ok(isAlive(pidB), "agent B's session is untouched");
  // /new resets the session: the process ends and state starts over.
  await features.resetFeatureStates(statesB);
  assert.ok(await waitUntilGone(pidB), "agent B's powershell.exe exited on reset");
  assert.equal((await b.run_shell({ command: "if ($who) { $who } else { 'none' }" })).stdout.trim(), "none");
  await features.disposeFeatureStates(statesB);
});

test("concurrent calls on one session run one at a time in order", { skip: !windows }, async () => {
  const session = newSession();
  await session.run({ command: "$global:order = @()" });
  const first = session.run({ command: "$global:order += 'a-start'; Start-Sleep -Milliseconds 700; $global:order += 'a-end'" });
  const second = session.run({ command: "$global:order += 'b'; $global:order -join ','" });
  const [, result] = await Promise.all([first, second]);
  assert.equal(result.stdout.trim(), "a-start,a-end,b");
});

test("fresh: true runs in an isolated one-off process", { skip: !windows }, async () => {
  const states = features.createFeatureStates("agent-fresh");
  const tools = features.bindFeatureHandlers(states, "agent-fresh");
  try {
    await tools.run_shell({ command: "$isolated = 'session'" });
    const sessionPid = (await tools.shell_session({ action: "status" })).pid;
    const fresh = await tools.run_shell({ command: "$fresh = 1; if ($isolated) { 'leak' } else { \"clean $PID\" }", fresh: true });
    assert.equal(fresh.session, "one-off");
    assert.match(fresh.stdout, /^clean \d+/);
    assert.notEqual(Number(fresh.stdout.trim().split(" ")[1]), sessionPid);
    const back = await tools.run_shell({ command: "if ($fresh) { 'leak' } else { $isolated }" });
    assert.equal(back.stdout.trim(), "session");
  } finally {
    await features.disposeFeatureStates(states);
  }
});

test("large output keeps head and tail and saves everything to full_output_path", { skip: !windows }, async () => {
  const session = newSession();
  const command = "1..20000 | ForEach-Object { \"line $_\" }; Write-Output 'END-MARKER'; cmd /c \"echo err-marker 1>&2\"";
  const result = await session.run({ command });
  assert.equal(result.exit_code, 0);
  assert.equal(result.truncated, true);
  assert.match(result.stdout, /^line 1\r?\n/);
  assert.match(result.stdout, /END-MARKER/);
  assert.match(result.note, /full_output_path/);
  assert.ok(result.full_output_path.startsWith(join(CONFIG_DIR, "outputs")), result.full_output_path);
  const body = readFileSync(result.full_output_path, "utf8");
  for (const line of ["line 1\r\n", "line 10000\r\n", "line 20000\r\n", "END-MARKER", "===== stdout", "===== stderr", "err-marker"]) {
    assert.ok(body.includes(line), `full output has ${JSON.stringify(line)}`);
  }
  assert.ok(!body.includes("characters omitted"), "the file is not the shortened text");
  assert.ok(!body.includes(command), "the command text is not written to the file");
  assert.ok(JSON.stringify(boundToolResult(result)).length <= MAX_TOOL_RESULT_CHARS);
  assert.equal(boundToolResult(result).stdout, result.stdout, "fits the result budget without further cuts");

  const small = await session.run({ command: "Write-Output small" });
  assert.equal(small.full_output_path, undefined);

  // The one-off path saves full output the same way.
  const states = features.createFeatureStates("agent-large");
  const tools = features.bindFeatureHandlers(states, "agent-large");
  const oneOff = await tools.run_shell({ command, fresh: true });
  assert.ok(existsSync(oneOff.full_output_path));
  assert.ok(readFileSync(oneOff.full_output_path, "utf8").includes("line 10000"));
  await features.disposeFeatureStates(states);
  assert.ok(readdirSync(OUTPUT_DIR).length >= 1);
});

test("dispose ends the session process, also while a command runs", { skip: !windows }, async () => {
  const idle = newSession();
  await idle.run({ command: "Write-Output up" });
  const idlePid = idle.pid;
  await idle.dispose();
  assert.ok(await waitUntilGone(idlePid), "idle session process exited");
  assert.match((await idle.run({ command: "Write-Output again" })).error, /closed/);

  const busy = newSession();
  await busy.run({ command: "Write-Output up" });
  const busyPid = busy.pid;
  const running = busy.run({ command: "cmd /c \"ping -n 60 127.0.0.1 >nul\"" });
  await new Promise((resolve) => setTimeout(resolve, 800));
  await busy.dispose();
  const result = await running;
  assert.equal(result.session_reset, true, JSON.stringify(result));
  assert.ok(await waitUntilGone(busyPid), "busy session process exited");
});

test("shell_session reset starts a fresh session", { skip: !windows }, async () => {
  const states = features.createFeatureStates("agent-reset");
  const tools = features.bindFeatureHandlers(states, "agent-reset");
  try {
    const before = await tools.shell_session({ action: "status" });
    assert.equal(before.running, false);
    await tools.run_shell({ command: "$v = 'x'" });
    const pid = (await tools.shell_session({ action: "status" })).pid;
    const reset = await tools.shell_session({ action: "reset" });
    assert.equal(reset.ended_running_session, true);
    assert.ok(await waitUntilGone(pid));
    assert.equal((await tools.run_shell({ command: "if ($v) { 'old' } else { 'new' }" })).stdout.trim(), "new");
  } finally {
    await features.disposeFeatureStates(states);
  }
});

// A bare name is looked up in the working folder first (the chat folder, where
// the host also sets the process's current directory): a planted
// powershell.exe or taskkill.exe there must never be what runs.
test("the session host and its child kills start programs by full path", async () => {
  assert.doesNotMatch(SESSION_HOST_SCRIPT, /ProcessStartInfo 'taskkill(\.exe)?'/);
  assert.match(SESSION_HOST_SCRIPT, /\[Environment\]::SystemDirectory, 'taskkill\.exe'/);
  const calls = [];
  const fakeSpawn = (executable, args, options) => {
    calls.push({ executable, cwd: options.cwd });
    throw new Error("not started in this test");
  };
  await assert.rejects(launchLocalHost({ config: {}, cwd: workspace, spawn: fakeSpawn }), /not started/);
  assert.deepEqual(calls, [{ executable: powerShellPath(), cwd: workspace }]);
  assert.match(calls[0].executable, /^[A-Z]:\\.+\\(pwsh|powershell)\.exe$/i);
});

// The host script and the per-command wrapper run in Windows PowerShell 5.1
// and PowerShell 7 alike (checked by text here; Windows CI runs them).
test("the session runs under either PowerShell edition", async () => {
  // The console host's private fields: 'name' in 5.1, '_name' in 7.
  assert.match(SESSION_HOST_SCRIPT, /GetField\(\$Name, \$edithFlags\)/);
  assert.match(SESSION_HOST_SCRIPT, /GetField\('_' \+ \$Name, \$edithFlags\)/);
  assert.match(SESSION_HOST_SCRIPT, /Get-EdithHostField \$type 'setShouldExitCalled'/);
  assert.match(SESSION_HOST_SCRIPT, /Get-EdithHostField \$type 'exitCodeFromRunspace'/);
  // Plain text, and a native exit code never becomes a PowerShell error.
  assert.match(SESSION_HOST_SCRIPT, /try \{ if \(\$PSStyle\) \{ \$PSStyle\.OutputRendering = 'PlainText' \} \} catch \{ \}/);
  assert.match(SESSION_HOST_SCRIPT, /\$PSNativeCommandUseErrorActionPreference = \$false/);
  const wrapper = buildSessionScript("x", null);
  assert.ok(wrapper.indexOf("$PSNativeCommandUseErrorActionPreference = $false") < wrapper.indexOf("$ErrorActionPreference = 'Stop'"));
  assert.match(wrapper, /\$PSStyle\.OutputRendering = 'PlainText'/);
  // PowerShell 7 sends no telemetry and checks for no update.
  let env = null;
  const fakeSpawn = (executable, args, options) => { env = options.env; throw new Error("not started in this test"); };
  await assert.rejects(launchLocalHost({ config: {}, cwd: workspace, spawn: fakeSpawn }), /not started/);
  assert.equal(env.POWERSHELL_TELEMETRY_OPTOUT, "1");
  assert.equal(env.POWERSHELL_UPDATECHECK, "Off");
});
