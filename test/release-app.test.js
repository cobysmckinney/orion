// Exercise the actual distribution away from the checkout. Module resolution
// in the temporary install cannot silently fall back to the repo's packages.
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { on, once } from "node:events";
import { baseConfig, fixtureHome } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";
import { releaseFiles } from "./installer-release.js";
import { APPLICATION, compileApplication, distributionFiles, readPrepared, workingFiles, writePrepared } from "../scripts/release-app.js";
import { loadInstalledCopy } from "../scripts/verify-install.js";
import { generateReleaseKeyPair } from "../src/update/signing.js";
import { lockFingerprint } from "../src/update/updater.js";
import { removeUnusedFiles, trimOcrDistribution, trimPdfDistribution } from "../src/update/unused-modules.js";
import { scanPdf } from "./fixtures/ocr/scan-pdf.js";

const { root, home } = fixtureHome("app-release");
const copy = join(root, "application with spaces #1");
const prepared = join(root, "compiled");
const load = (path) => import(pathToFileURL(join(copy, path)).href);
let inputs, app, shipped;

before(async () => {
  inputs = workingFiles();
  app = await compileApplication(inputs);
  writePrepared(prepared, inputs, app);
  shipped = distributionFiles(inputs, readPrepared(prepared, inputs));
  for (const { path, content } of shipped) {
    const target = join(copy, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
});

test("the source archive contains one application bundle, its launcher, worker entries and assets", () => {
  const paths = shipped.map(({ path }) => path);
  assert.deepEqual(paths.filter((path) => path === APPLICATION), [APPLICATION]);
  assert.equal(new Set(paths).size, paths.length);
  const required = [APPLICATION, "src/main.js", "src/update/boot-guard.js", "src/update/versions.js", "src/desktop/launch.js",
    "src/cli.js", "src/data-dir.js", "src/data-folder-move.js", "src/debug.js", "src/diagnostics.js", "src/entry-point.js",
    "src/incidents.js", "src/desktop/main.js", "src/update/install-release.js", "src/desktop/transfer-worker.js",
    "src/documents/xlsx-worker.js", "src/search-worker.js",
    "src/learning/session-search-worker.js", "src/session-cleanup-worker.js",
    "src/desktop/dist/index.html", "src/desktop/dist/assets/index.js", "src/desktop/dist/assets/pcm-capture-worklet.js",
    "src/desktop/preload.cjs", "src/desktop/crashed.html", "src/desktop/icons/orion.ico", "src/desktop/electron-runtime.json",
    "src/apps/key-worker.js", "src/desktop/history-worker.js", "src/desktop/run-summary-worker.js", "src/desktop/attachment-worker.js",
    "src/desktop/library-counts-worker.js", "src/list-files-worker.js", "src/document-worker.js", "src/memory-conflicts-worker.js", "src/memory-source-worker.js",
    "src/result-store-worker.js",
    "src/script-check-worker.ps1", "src/skills/ask_bot.md", "src/dictation/parakeet-model.json", "src/dictation/worker.js",
    "src/desktop/pdf-print-main.js", "src/pdf-worker.js", "src/ocr/worker.js", "src/ocr/engine.js",
    "src/ocr/jpeg.js", "src/ocr/limits.js", "src/ocr/page-images.js", "src/ocr/png.js", "src/ocr/raster.js", "src/ocr/decoders/jbig2.wasm", "src/ocr/decoders/openjpeg.wasm", "src/ocr/decoders/LICENSE_OPENJPEG", "src/artifacts/preview-worker.js", "src/session-writer.js", "scripts/install-orion.ps1", "README.md"];
  for (const path of required) assert.ok(paths.includes(path), path);
  assert.ok(!paths.some((path) => /^(?:site\/|eval\/|src\/desktop\/renderer\/|src\/agent\/|node_modules\/)/.test(path)));
  // New workers need their own entry. Check the exact set, so an extra
  // unbundled source file cannot hide below a numerical size limit.
  const scripts = files => files.filter(path => /\.[mc]?js$/.test(path)).sort();
  assert.deepEqual(scripts(paths), scripts(required));
  for (const file of ["embeddings.bin", "README.md", "LICENSE-bert", "LICENSE-bge", "LICENSE-model2vec"]) {
    const asset = "vendor/potion-base-8m/" + file;
    assert.deepEqual(readFileSync(join(copy, asset)), readFileSync(new URL("../" + asset, import.meta.url)));
  }
  assert.match(String(app.notices), /openai [\d.]+/);
  assert.match(String(app.notices), /@anthropic-ai\/claude-agent-sdk [\d.]+/);
  assert.ok(!String(app.code).includes(root));
});

test("staging rejects a changed source snapshot and damaged output", () => {
  const changed = inputs.map((file) => file.path === "src/cli.js" ? { ...file, content: Buffer.from("different") } : file);
  assert.throws(() => readPrepared(prepared, changed), /stale or incomplete/);
  writeFileSync(join(prepared, "orion.js"), "incomplete");
  assert.throws(() => readPrepared(prepared, inputs), /stale or incomplete/);
});

test("the installed lock has a distinct cache key and omits bundled packages", () => {
  const path = join(copy, "package-lock.json");
  const lock = JSON.parse(readFileSync(path, "utf8"));
  const pkg = JSON.parse(readFileSync(join(copy, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@tesseract.js-data/eng", "pdfjs-dist", "sherpa-onnx-node", "tesseract-wasm"]);
  assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies);
  assert.equal(lock.packages["node_modules/openai"], undefined);
  assert.equal(lock.packages["node_modules/rolldown"], undefined);
  assert.ok(lock.packages["node_modules/sherpa-onnx-win-x64"]);
  assert.notEqual(lockFingerprint(path), lockFingerprint("package-lock.json"));
});

test("the bundle shares the launcher's settled data directory and resolves assets from the install", async () => {
  const folder = await load("src/data-dir.js");
  const { modules } = await load(APPLICATION);
  const move = await load("src/data-folder-move.js");
  assert.equal(typeof move.settleDataFolderAtStart, "function");
  const expected = join(home, "chosen-data");
  process.env.ORION_HOME = expected;
  try {
    assert.equal(folder.settleDataDir(), expected);
    const constants = await modules["constants.js"]();
    assert.equal(constants.CONFIG_DIR, expected);
    assert.equal(constants.PACKAGE_ROOT, copy);
    assert.equal((await modules["desktop/launch.js"]()).defaultManifestPath, join(copy, "src", "desktop", "electron-runtime.json"));
  } finally { delete process.env.ORION_HOME; }
});

test("installer, bare launcher and full engine load without checkout modules or Electron APIs", async () => {
  assert.equal(existsSync(join(copy, "node_modules")), false);
  const installer = await load("src/update/install-release.js");
  assert.equal(installer.INSTALLER_CONTRACT, 1);
  assert.equal(typeof installer.installRelease, "function");
  const main = await load("src/main.js");
  assert.equal(typeof main.run, "function");
  assert.equal(typeof (await load("src/cli.js")).runCli, "function");
  loadInstalledCopy(copy);
  for (const mode of ["--version", "--help"]) {
    const result = spawnSync(process.execPath, [join(copy, "src", "main.js"), mode], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Gizmo/);
  }
});

test("the bundled installer verifies the signed archive before installing its runtime dependencies", async () => {
  const { installRelease } = await load("src/update/install-release.js");
  const keys = generateReleaseKeyPair();
  const files = Object.fromEntries(shipped.map(({ path, content }) => [path, content]));
  const served = releaseFiles(files, { keys });
  const archive = Object.keys(served).find((path) => path.startsWith("source/"));
  const base = "https://fixture.invalid/", directory = join(root, "new install");
  const downloads = {
    async download(url) {
      const bytes = served[url.slice(base.length)];
      if (!bytes) throw Object.assign(new Error("No envelope"), { notFound: true });
      return bytes;
    },
    async downloadFile(url, path) {
      assert.equal(url, base + archive);
      writeFileSync(path, served[archive]);
    },
  };
  let installs = 0;
  const install = async (folder) => {
    installs++;
    assert.ok(readFileSync(join(folder, APPLICATION)).equals(app.code));
    assert.equal(lockFingerprint(join(folder, "package-lock.json")), lockFingerprint(join(copy, "package-lock.json")));
    mkdirSync(join(folder, "node_modules"));
  };
  const options = { directory, installed: false, base, publicKeys: [keys.publicKey], downloads, install, prepareRuntime: null };
  const bytes = served[archive];
  served[archive] = bytes.subarray(1);
  await assert.rejects(installRelease(options), /checksum/);
  assert.equal(installs, 0);
  assert.equal(existsSync(directory), false);
  served[archive] = bytes;
  const result = await installRelease(options);
  assert.equal(result.status, "installed");
  assert.equal(installs, 1);
  assert.ok(readFileSync(join(directory, APPLICATION)).equals(app.code));
});

test("the installed attachment worker stages and classifies files away from the checkout (#1155)", async () => {
  const source = join(root, "attachment.txt");
  writeFileSync(source, "sample");
  const worker = new Worker(join(copy, "src", "desktop", "attachment-worker.js"));
  try {
    worker.postMessage({ input: { paths: [source] }, scope: { directory: root, botId: null }, stopped: new Int32Array(new SharedArrayBuffer(4)) });
    const [{ result, error }] = await once(worker, "message");
    assert.equal(error, undefined);
    assert.equal(result[0].kind, "text");
    assert.notEqual(result[0].path, source);
    assert.equal(readFileSync(result[0].path, "utf8"), "sample");
  } finally { await worker.terminate(); }
});

test("the installed Welcome worker counts the user's library outside the checkout (#1167)", async () => {
  const data = join(root, "welcome-library");
  for (const name of ["memory", "skills"]) {
    mkdirSync(join(data, name), { recursive: true });
    writeFileSync(join(data, name, "sample.md"), "A saved item.");
  }
  const worker = new Worker(join(copy, "src", "desktop", "library-counts-worker.js"), { env: { ...process.env, GIZMO_HOME: data } });
  try {
    worker.postMessage({ scope: { directory: null, conversationId: null, botId: null }, stopped: new Int32Array(new SharedArrayBuffer(4)) });
    const [reply] = await once(worker, "message");
    assert.deepEqual(reply, { result: { memories: 1, personalSkills: 1 } });
  } finally { await worker.terminate(); }
});

test("the installed workers can build, verify and preview a workbook without the checkout's modules", async () => {
  const { createWorkerQueue } = await import("../src/worker-queue.js");
  const workbook = createWorkerQueue(pathToFileURL(join(copy, "src", "documents", "xlsx-worker.js")),
    { label: "Workbook", timeoutMs: 10_000, scoped: false, idleMs: 1 });
  const sheets = [{ rows: [["<installer>"]] }];
  const { bytes, outline } = await workbook({ sheets });
  assert.match(outline, /<installer>/);
  assert.deepEqual(await workbook({ sheets, bytes }), { cells: 1 });
  const path = join(root, "preview.xlsx");
  writeFileSync(path, bytes);
  const worker = new Worker(join(copy, "src", "artifacts", "preview-worker.js"), { workerData: { kind: "xlsx", path } });
  try {
    const [result] = await once(worker, "message");
    assert.equal(result.problem, undefined);
    assert.match(Buffer.from(result.body).toString(), /&lt;installer&gt;/);
  } finally { await worker.terminate(); }
});

test("the installed app credential worker rejects stray key operations without echoing input", async () => {
  const worker = new Worker(join(copy, "src", "apps", "key-worker.js"), {
    workerData: { operation: "invalid", directory: join(root, "fixture-vault"), name: "app:invalid", value: "never forward" },
  });
  try {
    const [result] = await once(worker, "message");
    assert.deepEqual(result, { failed: true });
  } finally { await worker.terminate(); }
});

test("bundled search, bot history and transfer run in their own workers", async () => {
  const { modules } = await load(APPLICATION);
  const sample = join(root, "sample.txt");
  writeFileSync(sample, "ordinary text\nneedle\n");
  const search = await modules["search-worker.js"]();
  const found = await search.boundedSearchFilesTool({ path: sample, pattern: "needle" });
  assert.equal(found.error, undefined, found.error);
  assert.equal(found.matches[0].line, 2);
  const history = new Worker(join(copy, "src", "desktop", "history-worker.js"), {
    workerData: { kind: "search", owner: null, query: "needle", filter: "chats", offset: 0, live: [] },
  });
  try {
    const [result] = await once(history, "message");
    assert.deepEqual(result.value.items, []);
  } finally { await history.terminate(); }
  const worker = new Worker(join(copy, "src", "desktop", "transfer-worker.js"), { workerData: { kind: "invalid" } });
  try {
    const [result] = await once(worker, "message");
    assert.match(result.error, /Unknown transfer action/);
  } finally { await worker.terminate(); }
});

test("installed workers find a saved chat and prune only its redundant automatic copy", async (t) => {
  const { modules } = await load(APPLICATION);
  // The bundle can already be using the launcher's settled test folder.
  process.env.GIZMO_HOME = (await modules["constants.js"]()).CONFIG_DIR;
  t.after(() => { delete process.env.GIZMO_HOME; });
  const { makeSessionId, saveSession } = await modules["sessions.js"]();
  const { createWorkerQueue } = await import("../src/worker-queue.js");
  const queue = path => createWorkerQueue(pathToFileURL(join(copy, "src", path)),
    { label: path, timeoutMs: 10_000, scoped: false, idleMs: 1 });
  const chat = { conversationId: makeSessionId(), messages: [{ role: "user", content: "Compare marigolds" }] };
  const older = saveSession(chat, { automatic: true });
  const newer = saveSession(chat);
  const { result } = await queue("learning/session-search-worker.js")({ query: "marigolds", limit: 1 });
  assert.equal(result.results.length, 1);
  assert.ok([older.id, newer.id].includes(result.results[0].session_id));
  assert.ok(existsSync(older.file));
  await queue("session-cleanup-worker.js")();
  assert.ok(!existsSync(older.file));
  assert.ok(existsSync(newer.file));
});

test("the installed listing worker pages by size without the checkout", async () => {
  const { modules } = await load(APPLICATION);
  const { TOOL_REGISTRY } = await modules["tools.js"]();
  const path = join(root, "listing");
  mkdirSync(path);
  writeFileSync(join(path, "alpha"), "a");
  writeFileSync(join(path, "beta"), "bb");
  const list = start => TOOL_REGISTRY.list_files({ path, sort: "size", start, max_items: 1 }, { signal: new AbortController().signal });
  const first = await list(1);
  assert.equal(first.error, undefined);
  assert.equal(first.files[0].name, "beta");
  assert.equal((await list(first.next_start)).files[0].name, "alpha");
});

test("the installed file read worker can return successive pages without the checkout", async () => {
  const { modules } = await load(APPLICATION);
  const { TOOL_REGISTRY } = await modules["tools.js"]();
  const path = join(root, "read.csv");
  writeFileSync(path, "ID,Invoice,Invoice\r\n1,paid,paid");
  const context = { signal: new AbortController().signal };
  const read = start_line => TOOL_REGISTRY.read_file({ path, start_line, max_lines: 1 }, context);
  const first = await read(1);
  assert.equal(first.error, undefined);
  assert.equal(first.content, "ID,Invoice,Invoice\r\n");
  const found = await TOOL_REGISTRY.extract_document({ path, query: "invoice" }, context);
  assert.equal(found.error, undefined);
  assert.deepEqual(found.matches.map(hit => hit.location.column_index), [2, 3]);
  const next = await read(first.next_start);
  assert.equal(next.content, "1,paid,paid");
  assert.equal(next.revision, first.revision);
});

test("the installed report reader can serve multiple views without the checkout", async () => {
  const id = "a1234567", data = join(root, "run-history");
  const directory = join(data, "schedule-runs", id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "2026-06-01T08-00-00-000Z.json"), JSON.stringify({ outcome: "Blocked", reply: "Check this." }));
  const worker = new Worker(join(copy, "src", "desktop", "run-summary-worker.js"), { env: { ...process.env, ORION_HOME: data } });
  try {
    for (const review of [false, true]) {
      worker.postMessage({ request: 1, jobs: [{ id }], review });
      const [{ results }] = await once(worker, "message");
      const result = results.get(id);
      assert.equal(review ? result[0].summary : result.recent.values().next().value.report, "Check this.");
    }
  } finally { await worker.terminate(); }
});

// As installed: the shipped worker, and only what the dependencies archive
// keeps of its packages. The canvas package is not among them.
test("the installed OCR worker reads a page with the packages an install keeps", async () => {
  const folder = join(root, "ocr-install"), modules = join(folder, "node_modules");
  cpSync(join(copy, "src", "ocr"), join(folder, "src", "ocr"), { recursive: true });
  writeFileSync(join(folder, "package.json"), readFileSync(join(copy, "package.json")));
  for (const name of ["pdfjs-dist", "tesseract-wasm", "comlink", "@tesseract.js-data/eng"]) {
    cpSync(new URL(`../node_modules/${name}`, import.meta.url), join(modules, name), { recursive: true });
  }
  trimPdfDistribution(modules);
  trimOcrDistribution(modules);
  removeUnusedFiles(modules);
  const page = new URL("./fixtures/ocr/letter.jp2", import.meta.url), path = join(root, "scan.pdf");
  writeFileSync(path, scanPdf([{ picture: { width: 1300, height: 560, data: readFileSync(page), filter: "JPXDecode" } }]));
  const worker = new Worker(join(folder, "src", "ocr", "worker.js"), { env: {}, execArgv: [], stderr: true });
  try {
    worker.postMessage({ path, expected: null, pages: null, limit: 1 });
    let text;
    for await (const [message] of on(worker, "message")) {
      assert.notEqual(message.type, "error", message.message);
      if (message.type === "page") text = message.text;
      if (message.type === "done") break;
    }
    assert.match(text, /Harbor Street Library/);
  } finally { await worker.terminate(); }
});

// When a worker is missing the agent still returns a bounded preview.
// Only a real save and a second call in the same chat exercise the full path.
test("the installed agent saves a large tool result and reads back rows outside its preview", async (t) => {
  assert.equal(existsSync(join(copy, "node_modules")), false);
  assert.equal(existsSync(join(copy, "src", "result-store.js")), false);
  const { modules } = await load(APPLICATION);
  const { CONFIG_DIR, CONFIG_PATH, TOOL_RESULTS_DIR, MAX_TOOL_RESULT_CHARS, SENT_RESULT_CHARS } = await modules["constants.js"]();
  const { createAgent } = await modules["agent.js"]();
  const { finishReply } = await modules["api.js"]();
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig);
  const name = "export_rows";
  const rows = Array.from({ length: 1_000 }, (_, id) => `row ${id} ${"é".repeat(80)}`);
  const receipt = { ok: true, action: "exported", count: rows.length, path: join(root, "export.csv"), revision: "a".repeat(64) };
  const tool = {
    name, execute: () => ({ ...receipt, rows }),
    definition: { type: "function", effect: "mutating",
      function: { name, description: "Export rows", parameters: { type: "object", properties: {} } } },
  };
  const call = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [
    { id: name, type: "function", function: { name, arguments: JSON.stringify(args) } },
  ] }, "tool_calls");
  let step, sent, read;
  const ui = approvingUi({ toolFinished(tool, result) { if (tool.name === name) step = result; } });
  const agent = createAgent(ui, {
    processHooks: false, disableLearning: true,
    loadCustomTools: async () => [tool],
    executeLlmCall: async (messages) => {
      const replies = messages.filter((message) => message.role === "tool");
      if (!replies.length) return call(name, {});
      sent = JSON.parse(replies[0].content);
      if (replies.length === 1 && sent.full_output_path) {
        return call("read_file", { path: sent.full_output_path, start_line: rows.length, max_lines: 12 });
      }
      if (replies[1]) read = JSON.parse(replies[1].content);
      return finishReply({ role: "assistant", content: "Done." }, "stop");
    },
  });
  t.after(() => agent.quit());
  agent.setDirectory(root);
  await agent.start();
  await agent.submit("Export the rows and check the last one");
  assert.ok(sent?.full_output_path, "the bundled worker saved the result");
  assert.equal(dirname(sent.full_output_path), join(TOOL_RESULTS_DIR, agent.conversationId));
  const saved = readFileSync(sent.full_output_path, "utf8");
  assert.deepEqual(JSON.parse(saved), { ...receipt, rows });
  assert.match(sent.full_output_note, /read_file/);
  for (const [view, limit] of [[step, MAX_TOOL_RESULT_CHARS], [sent, SENT_RESULT_CHARS]]) {
    assert.partialDeepStrictEqual(view, { ...receipt, truncated: true, full_output_path: sent.full_output_path, full_output_chars: saved.length });
    assert.ok(JSON.stringify(view).length <= limit);
    assert.ok(view.rows.length > 0 && view.rows.length < rows.length);
    assert.ok(!view.rows.includes(rows.at(-1)));
  }
  assert.ok(read?.content?.includes(rows.at(-1)), read?.error);
});
