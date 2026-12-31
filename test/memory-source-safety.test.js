// A memory's source comes from the model or from an import, so checking it
// must never contact another computer, wait on one, or read something that is
// not a file (#1615, found in the Windows review of #1620).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, linkSync, mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { agentFixture } from "./helpers/fixture-home.js";

const fixture = agentFixture("memory-source-safety");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { deleteMemory, listMemories, memoryRevision, memorySaveTool, memorySearchTool, readMemory, saveMemory } = await import("../src/memory.js");
const { confirmMemoryFromDesktop, memoriesView, memorySourceFile, memorySourceStates } = await import("../src/desktop/data.js");
const { createAgent } = await import("../src/agent.js");
const { recordingUi } = await import("./helpers/agent-ui.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { APPROVALS_PATH } = await import("../src/constants.js");
const { decideApproval, loadApprovalRules } = await import("../src/approvals.js");
const { validateToolArguments } = await import("../src/protocol.js");

const folder = join(fixture.home, "Files");
const inventory = join(folder, "servers.csv");
const { signal } = new AbortController();
const posix = { skip: process.platform === "win32" && "needs POSIX paths" };
const sha256 = text => createHash("sha256").update(text).digest("hex");
const fact = { name: "scan-server", description: "Compliance scanner host", type: "fact", content: "The compliance scanner runs on SCAN01.", provenance: "user-explicit" };
const stored = (name, path, text = "scanner,SCAN01\n") => saveMemory({ ...fact, name },
  { source: { source_file: path, source_hash: sha256(text), source_at: "2026-10-01T08:00:00.000Z" } });

beforeEach(() => {
  for (const { name } of listMemories()) { try { deleteMemory(name); } catch { /* removed with its chain */ } }
  mkdirSync(folder, { recursive: true });
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(inventory, "scanner,SCAN01\n");
});

async function refused(source, name = "refused") {
  const result = await memorySaveTool({ ...fact, name, source }, { signal });
  assert.match(result.action, /memory_(created|updated)/, source);
  assert.match(result.source_note ?? "", /not recorded/, source);
  assert.equal(readMemory(name).source_file, undefined, source);
}

test("a share named by the model is not recorded, and one from an import is not checked", async () => {
  // The first leads to the local file, so a check would report "same".
  const shares = [(process.platform === "win32" ? "\\\\?\\" : "/") + inventory, "//files.example/share/servers.csv", "\\\\files.example\\share\\servers.csv",
    "\\\\?\\UNC\\files.example\\share\\servers.csv", "\\\\.\\UNC\\files.example\\share\\servers.csv", "\\\\.\\PhysicalDrive0", "\\\\.\\pipe\\gizmo"];
  for (const path of shares) await refused(path);
  deleteMemory("refused");
  shares.forEach((path, index) => stored("share-" + index, path));
  assert.deepEqual(await memorySourceStates(), Object.fromEntries(shares.map((_, index) => ["share-" + index, "unchecked"])));
  const [read] = (await memorySearchTool({ name: "share-0" }, { signal })).memories;
  assert.match(read.source, /\(not checked\)/);
  await assert.rejects(memorySourceFile("share-0"), /can’t show/);
});

test("a link that leads to a share is not followed", posix, async () => {
  const link = join(folder, "linked.csv");
  fs.rmSync(link, { force: true });
  symlinkSync("/" + inventory, link);
  await refused(link);
  stored("linked", link);
  // A link to an ordinary local file still works.
  const local = join(folder, "local.csv");
  fs.rmSync(local, { force: true });
  symlinkSync("servers.csv", local);
  stored("local", local);
  deleteMemory("refused");
  assert.deepEqual(await memorySourceStates(), { linked: "unchecked", local: "same" });
});

test("only a file that was confirmed to be one is recorded", posix, async t => {
  const pipe = join(folder, "queue");
  execFileSync("mkfifo", [pipe]);
  t.after(() => fs.rmSync(pipe, { force: true }));
  await refused(pipe);
  await refused(folder);
  await refused("/dev/null");
  if (process.getuid() === 0) return;
  const closed = join(folder, "closed");
  mkdirSync(closed, { recursive: true });
  writeFileSync(join(closed, "servers.csv"), "x");
  chmodSync(closed, 0);
  t.after(() => chmodSync(closed, 0o700));
  await refused(join(closed, "servers.csv"));
});

// Every path the main thread asks the file system about.
async function watchFiles(t) {
  const { syncBuiltinESMExports } = await import("node:module");
  const touched = [];
  for (const [owner, name] of [[fs.realpathSync, "native"], ...["statSync", "lstatSync", "openSync", "readlinkSync", "existsSync", "readFileSync"].map(name => [fs, name])]) {
    const original = owner[name];
    t.mock.method(owner, name, (path, ...rest) => { touched.push(String(path)); return original.call(owner, path, ...rest); });
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return touched;
}

test("no file call for a source runs on the calling thread", async t => {
  const touched = await watchFiles(t);
  await memorySaveTool({ ...fact, source: inventory }, { signal });
  await memorySourceStates();
  await memorySourceFile(fact.name);
  assert.equal(readMemory(fact.name).source_file, inventory);
  assert.deepEqual(touched.filter(path => path.startsWith(folder)), []);
});

test("a whole chat with a blocked folder never asks about a share named as a source", async t => {
  mkdirSync(join(APPROVALS_PATH, ".."), { recursive: true });
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "*", path: join(folder, "secret").replaceAll("\\", "/") + "/**", decision: "deny" }] }));
  t.after(() => fs.rmSync(APPROVALS_PATH, { force: true }));
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-key\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=auto\n");
  Object.assign(process.env, { TOOL_MODE: "native", LEARNING: "auto" });
  const agent = createAgent(recordingUi({ confirmTool: async () => true }), { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: scripted(callsWith("memory_save", { ...fact, provenance: "inferred", source: "//files.example/share/servers.csv" }), final("Saved.")) });
  await agent.start();
  const touched = await watchFiles(t);
  try { await agent.submit("Which server is in the list?"); } finally { await agent.quit(); }
  assert.equal(readMemory(fact.name).content, fact.content);
  assert.equal(readMemory(fact.name).source_file, undefined);
  assert.deepEqual(touched.filter(path => path.includes("files.example")), []);
  // The rule still guards the folder against being read for a digest.
  const { rules } = loadApprovalRules();
  const decide = source => decideApproval({ name: "memory_save", args: { ...fact, source } }, { rules, workspace: folder }).decision;
  assert.equal(decide(join(folder, "secret", "a.csv")), "deny");
  assert.equal(decide(inventory), "allow");
});

test("a Block or Ask rule on a folder also covers a source that reaches it through a link", async t => {
  const secret = join(folder, "secret"), link = join(folder, "shortcut");
  mkdirSync(secret, { recursive: true });
  writeFileSync(join(secret, "a.csv"), "scanner,SCAN01\n");
  fs.rmSync(link, { recursive: true, force: true });
  symlinkSync(secret, link, "junction");
  t.after(() => { fs.unlinkSync(link); fs.rmSync(APPROVALS_PATH, { force: true }); });
  const rule = (decision, tool = "*") => writeFileSync(APPROVALS_PATH,
    JSON.stringify({ rules: [{ tool, path: secret.replaceAll("\\", "/") + "/**", decision }], note: Math.random() }));
  const paths = { direct: join(secret, "a.csv"), linked: join(link, "a.csv") };
  for (const [name, path] of Object.entries(paths)) stored(name, path);
  const all = state => ({ direct: state, linked: state });
  for (const decision of ["deny", "ask"]) for (const tool of ["*", "memory_save"]) {
    rule(decision, tool);
    for (const path of Object.values(paths)) await refused(path);
    deleteMemory("refused");
    assert.deepEqual(await memorySourceStates(), all("unchecked"), decision + " " + tool);
  }
  // A rule for another tool, and an Allow rule, change nothing here.
  for (const args of [["deny", "delete_path"], ["allow", "memory_save"]]) {
    rule(...args);
    assert.deepEqual(await memorySourceStates(), all("same"), args.join(" "));
  }
});

test("Gizmo's own private files are never read for a digest, under any name", posix, async () => {
  writeFileSync(CONFIG_PATH, "API_KEY=fixture\n");
  const [link, hard] = [join(folder, "link"), join(folder, "hard")];
  for (const path of [link, hard]) fs.rmSync(path, { force: true });
  symlinkSync(CONFIG_PATH, link);
  linkSync(CONFIG_PATH, hard);
  for (const path of [CONFIG_PATH, link, hard]) await refused(path);
  deleteMemory("refused");
  stored("private", CONFIG_PATH, "API_KEY=fixture\n");
  assert.deepEqual(await memorySourceStates(), { private: "unchecked" });
});

test("a build that changes the wording and keeps the source lines leaves no source", async () => {
  await memorySaveTool({ ...fact, source: inventory }, { signal });
  const { path } = readMemory(fact.name);
  const text = readFileSync(path, "utf8");
  // 27.x before this change writes the lines it does not know back unchanged.
  writeFileSync(path, text.replace(fact.content, "The compliance scanner runs on SCAN09."));
  assert.equal(readMemory(fact.name).source_file, undefined);
  assert.deepEqual(await memorySourceStates(), {});
  // A new summary, or other line breaks, is still the same wording.
  writeFileSync(path, text.replace("description: Compliance scanner host", "description: Scanner").replace("scanner runs", "scanner\nruns"));
  assert.equal(readMemory(fact.name).source_file, inventory);
});

test("Still right on a file that is now too large drops the old digest", async () => {
  await memorySaveTool({ ...fact, source: inventory }, { signal });
  const before = readMemory(fact.name);
  truncateSync(inventory, 33 * 1024 * 1024);
  await confirmMemoryFromDesktop(fact.name, memoryRevision(before));
  const after = readMemory(fact.name);
  assert.equal(after.source_file, inventory);
  assert.notEqual(after.source_at, before.source_at);
  assert.equal(after.source_hash, undefined);
  // The file is small again but was never compared: say so, not "changed".
  writeFileSync(inventory, "other\n");
  assert.deepEqual(await memorySourceStates(), { [fact.name]: "unchecked" });
});

test("a blank source is the same as none", async () => {
  for (const source of ["", "  "]) {
    const args = { ...fact, source };
    assert.equal(validateToolArguments("memory_save", args), args);
    const result = await memorySaveTool(args, { signal });
    assert.match(result.action, /memory_(created|updated)/);
    assert.equal(result.source_note, undefined);
  }
});

test("a path with a Unicode line separator keeps its source", async () => {
  const odd = join(folder, "servers\u2028list\u2029\u0085.csv");
  writeFileSync(odd, "x");
  const result = await memorySaveTool({ ...fact, source: odd }, { signal });
  assert.equal(result.source_note, undefined);
  assert.equal(readMemory(fact.name).source_file, odd);
  assert.deepEqual(await memorySourceStates(), { [fact.name]: "same" });
  assert.equal(memoriesView([])[0].source.file, odd);
});
