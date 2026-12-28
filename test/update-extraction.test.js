// No real downloads, installations or Windows programs. The stand-in child
// can hold files open after reporting an error, as spawn does on abort.
import "./helpers/machine-guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, win32 } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { temporaryFolder } from "./helpers/fixture-home.js";
import { prepareElectronRuntime, runtimeFolderName, TESTED_ELECTRON_VERSION } from "../src/desktop/launch.js";
import { createUpdateController } from "../src/desktop/updates.js";
import { addModules, extractZipAsync, stageVersion } from "../src/update/updater.js";
import { machineFolders, windowsPowerShell, windowsSystemTool } from "../src/windows-system.js";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bytes = Buffer.from("fixture archive");
const archive = { file: "fixture.zip", size: bytes.length, sha256: sha(bytes) };
const retrieve = async (_url, chunk) => chunk(bytes);
const release = { commit: "aaaa1234", source: archive, files: [{ path: "src/main.js", size: 4, sha256: sha("main") }] };

function mockBuiltin(t, module, name, replacement) {
  const mock = t.mock.method(module, name, replacement);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return mock;
}

function mockExtractor(t, started) {
  mockBuiltin(t, childProcess, "spawnSync", () => { throw new Error("Unexpected synchronous program"); });
  return mockBuiltin(t, childProcess, "spawn", (command, args, options) => {
    const child = new EventEmitter();
    const zip = options.env?.ORION_ZIP ?? args[command === "unzip" ? 2 : 1];
    const destination = options.env?.ORION_DEST ?? args.at(-1);
    started({ child, zip, destination, options });
    return child;
  });
}

test("closing the desktop during extraction keeps the archive, staging folder and lock until the child closes", async t => {
  const root = temporaryFolder("orion-extract-close-", t);
  const started = Promise.withResolvers();
  const extract = mockExtractor(t, started.resolve);
  let staging;
  const controller = createUpdateController({ root, packageRoot: root, platform: "linux", env: { ORION_NODE: process.execPath },
    downloads: { retrieve }, check: async () => ({ available: true, latest: release }),
    stage: (manifest, options) => { staging = stageVersion(manifest, { ...options, record: () => {} }); return staging; } });
  t.after(() => controller.dispose());
  await controller.checkNow();
  const { child, zip, destination, options } = await Promise.race([started.promise, staging]);
  const lock = join(root, "versions", ".staging.lock");
  assert.equal(controller.view().progress.phase, "unpacking");
  assert.equal(options.timeout, 600_000);
  assert.equal(options.windowsHide, true);
  controller.dispose();
  assert.equal(options.signal.aborted, true);
  child.emit("error", new Error("spawn reported abort"));
  await nextTurn();
  assert.ok(existsSync(zip) && existsSync(destination) && existsSync(lock));
  child.emit("close", null, "SIGKILL");
  await assert.rejects(staging, error => error === options.signal.reason);
  assert.equal(extract.mock.callCount(), 1, "no fallback after cancellation");
  assert.deepEqual(readdirSync(join(root, "versions")), []);
});

test("staging awaits extraction and checks the archive and each file before publishing", async t => {
  const root = temporaryFolder("orion-extract-verify-", t);
  let content = "bad!";
  const extract = mockExtractor(t, ({ child, destination }) => {
    setImmediate(() => {
      mkdirSync(join(destination, "src"));
      writeFileSync(join(destination, "src", "main.js"), content);
      child.emit("close", 0);
    });
  });
  const options = { root, retrieve, record: () => {} };
  await assert.rejects(stageVersion({ ...release, source: { ...archive, sha256: sha("other") } }, options), /signed checksum/);
  assert.equal(extract.mock.callCount(), 0);
  await assert.rejects(stageVersion(release, options), /file src\/main\.js did not match its signed checksum/);
  assert.deepEqual(readdirSync(join(root, "versions")), []);
  content = "main";
  const { directory } = await stageVersion(release, options);
  assert.equal(readFileSync(join(directory, "src", "main.js"), "utf8"), content);
  assert.deepEqual(readdirSync(join(root, "versions")), [release.commit]);
});

test("file-by-file staging can stop while verifying either the local file or its copy", async t => {
  const root = temporaryFolder("orion-extract-local-", t);
  const original = join(root, "src", "main.js");
  mkdirSync(dirname(original));
  writeFileSync(original, "main");
  const read = fs.createReadStream;
  let cancel, target;
  const reads = mockBuiltin(t, fs, "createReadStream", (path, options) => {
    const stream = read(path, options);
    if (path === target) stream.once("open", () => cancel.abort(new Error("stop local verification")));
    return stream;
  });
  const copy = join(root, "versions", `.staging-${release.commit}`, "src", "main.js");
  for (const file of [original, copy]) {
    target = file;
    cancel = new AbortController();
    const downloads = t.mock.fn(() => assert.fail("no download after cancellation"));
    await assert.rejects(stageVersion({ ...release, source: null }, { root, retrieve: downloads, signal: cancel.signal, record: () => {} }),
      error => error === cancel.signal.reason);
    const [lastRead, options] = reads.mock.calls.at(-1).arguments;
    assert.equal(lastRead, target, "cancelling the source read prevents copying");
    assert.equal(options.signal, cancel.signal);
    assert.equal(downloads.mock.callCount(), 0);
    assert.deepEqual(readdirSync(join(root, "versions")), []);
    assert.equal(readFileSync(original, "utf8"), "main");
  }
});

test("dependency extraction awaits the child and honours a cancellation even when it exits successfully", async t => {
  const folder = temporaryFolder("orion-extract-modules-", t);
  const manifest = { modules: { fingerprint: "abc", builds: { test: archive } } };
  const started = Promise.withResolvers();
  mockExtractor(t, started.resolve);
  const cancel = new AbortController();
  const adding = addModules(manifest, "abc", folder, { retrieve, platformKey: "test", signal: cancel.signal });
  const { child, zip, destination, options } = await Promise.race([started.promise, adding]);
  await nextTurn();
  assert.ok(existsSync(zip));
  assert.equal(options.signal, cancel.signal);
  mkdirSync(join(destination, "node_modules"));
  cancel.abort(new Error("window closed"));
  child.emit("close", 0);
  await assert.rejects(adding, error => error === cancel.signal.reason);
  assert.equal(existsSync(zip), false);
});

test("asynchronous tar fallback clears only an empty destination and uses the trusted PowerShell host", async t => {
  const base = temporaryFolder("orion-extract-fallback-", t);
  mockBuiltin(t, childProcess, "spawnSync", () => ({ status: 1 })); // No registry queries on Windows.
  const tar = windowsSystemTool("tar.exe");
  const pwsh = win32.join(machineFolders().programFiles, "PowerShell", "7", "pwsh.exe");
  const env = { ProgramW6432: "X:\\Untrusted", PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules;keeping" };
  for (const empty of [true, false]) {
    const destination = join(base, empty ? "source" : "dependencies");
    mkdirSync(destination);
    if (!empty) writeFileSync(join(destination, "release"), "keep me");
    const calls = [];
    const run = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      if (command === tar) writeFileSync(join(destination, "partial"), "incomplete");
      setImmediate(() => child.emit("close", command === tar ? 1 : 0));
      return child;
    };
    const exists = file => file === tar || (empty && file === pwsh);
    assert.equal(await extractZipAsync("a.zip", destination, { env, platform: "win32", run, exists }), "Expand-Archive");
    assert.deepEqual(calls.map(call => call.command), [tar, empty ? pwsh : windowsPowerShell()]);
    assert.deepEqual(calls[0].args, ["-xf", "a.zip", "-C", destination]);
    const childEnv = calls[1].options.env;
    assert.equal(childEnv.ORION_ZIP, "a.zip");
    assert.equal(childEnv.ORION_DEST, destination);
    assert.equal(childEnv.PSModulePath, empty ? env.PSModulePath : "keeping");
    assert.deepEqual(readdirSync(destination).sort(), empty ? [] : ["partial", "release"]);
  }
});

function runtimeFixture(t) {
  const root = temporaryFolder("orion-extract-runtime-", t);
  const name = `electron-v${TESTED_ELECTRON_VERSION}-win32-x64.zip`;
  const manifest = { ...archive, platform: "win32", arch: "x64", version: TESTED_ELECTRON_VERSION,
    archive: name, url: `https://fixture.invalid/${name}` };
  const path = join(root, "runtime.json");
  writeFileSync(path, JSON.stringify(manifest));
  const cacheDirectory = join(root, "cache");
  const options = { env: {}, programFiles: join(root, "machine"), cacheDirectory, platform: "win32", arch: "x64", downloads: { retrieve } };
  const prepare = (signal) => prepareElectronRuntime(path, { ...options, signal });
  return { prepare, cacheDirectory, folder: join(cacheDirectory, runtimeFolderName(manifest)) };
}

test("the staged desktop runtime stops unpacking on abort and cleans up only after close", async t => {
  const { prepare, cacheDirectory } = runtimeFixture(t);
  const cancel = new AbortController();
  const started = Promise.withResolvers();
  const extract = mockExtractor(t, started.resolve);
  const preparing = prepare(cancel.signal);
  const { child, zip, destination, options } = await Promise.race([started.promise, preparing]);
  assert.equal(options.timeout, 300_000);
  assert.equal(options.signal, cancel.signal);
  cancel.abort(new Error("stop extraction"));
  child.emit("error", new Error("aborted"));
  await nextTurn();
  assert.ok(existsSync(zip) && existsSync(destination));
  child.emit("close", null, "SIGKILL");
  await assert.rejects(preparing, error => error === cancel.signal.reason);
  assert.equal(extract.mock.callCount(), 1);
  assert.deepEqual(readdirSync(cacheDirectory), []);
});

test("a launch that finishes during update extraction keeps its verified runtime untouched", async t => {
  const { prepare, folder } = runtimeFixture(t);
  const started = Promise.withResolvers();
  mockExtractor(t, started.resolve);
  const preparing = prepare();
  const { child, destination } = await Promise.race([started.promise, preparing]);
  mkdirSync(folder);
  for (const directory of [folder, destination]) {
    writeFileSync(join(directory, "version"), TESTED_ELECTRON_VERSION);
    writeFileSync(join(directory, "electron.exe"), "runtime");
  }
  writeFileSync(join(folder, "electron.exe.sha256"), sha("runtime"));
  writeFileSync(join(folder, "already-running"), "keep");
  child.emit("close", 0);
  assert.equal(await preparing, join(folder, "electron.exe"));
  assert.equal(readFileSync(join(folder, "already-running"), "utf8"), "keep");
});

test("runtime hashing is cancellable for both a fresh extraction and a cached executable without a stamp", async t => {
  const { prepare, folder, cacheDirectory } = runtimeFixture(t);
  const extract = mockExtractor(t, ({ child, destination }) => {
    writeFileSync(join(destination, "version"), TESTED_ELECTRON_VERSION);
    writeFileSync(join(destination, "electron.exe"), "runtime");
    setImmediate(() => child.emit("close", 0));
  });
  const read = fs.createReadStream;
  let cancel, closed;
  mockBuiltin(t, fs, "createReadStream", (path, options) => {
    if (!cancel || !path.endsWith("electron.exe")) return read(path, options);
    assert.equal(options.signal, cancel.signal);
    const stream = read(path, options);
    stream.once("open", () => cancel.abort(new Error("stop hashing")));
    stream.once("close", () => { closed = true; });
    return stream;
  });
  for (const cached of [false, true]) {
    if (cached) {
      mkdirSync(folder);
      writeFileSync(join(folder, "version"), TESTED_ELECTRON_VERSION);
      writeFileSync(join(folder, "electron.exe"), "runtime");
      writeFileSync(join(folder, "electron.exe.sha256"), sha("runtime"));
    }
    cancel = new AbortController();
    closed = false;
    await assert.rejects(prepare(cancel.signal), error => error === cancel.signal.reason);
    assert.ok(closed, "the executable is closed before returning");
    assert.equal(existsSync(join(folder, "electron.exe.verified")), false);
    if (!cached) assert.deepEqual(readdirSync(cacheDirectory), []);
  }
  cancel = null;
  assert.equal(dirname(await prepare()), folder);
  assert.ok(existsSync(join(folder, "electron.exe.verified")));
  assert.equal(extract.mock.callCount(), 1, "the cached runtime is rechecked in place");
});
