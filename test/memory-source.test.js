// Record where a memory came from and offer to recheck old facts (#1615).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";
import { formatMemory as format64, parseMemory as parse64 } from "./fixtures/memory-6.4.js";

const fixture = agentFixture("memory-source");
const { CONFIG_DIR, CONFIG_PATH, LOG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { deleteMemory, listMemories, memoryIndexText, memoryRevision, memorySaveTool, memorySearchTool, parseMemory, readMemory, saveMemory } = await import("../src/memory.js");
const { sourceStates } = await import("../src/memory-source.js");
const { needsRecheck, RECHECK_DAYS } = await import("../src/memory-validity.js");
const { confirmMemoryFromDesktop, memoriesView, memorySourceFile, memorySourceStates, saveMemoryFromDesktop } = await import("../src/desktop/data.js");
const { collectDebugPack } = await import("../src/debug.js");
const { flushEventLog } = await import("../src/event-log.js");
const { listSuggestions } = await import("../src/learning/state.js");
const { approveSuggestion } = await import("../src/learning/apply.js");

const folder = join(fixture.home, "Private Project");
const inventory = join(folder, "inventory list.csv");
const { signal } = new AbortController();
const sha256 = text => createHash("sha256").update(text).digest("hex");
const fact = { name: "scan-server", description: "Compliance scanner host", type: "fact", content: "The compliance scanner runs on SCAN01.", provenance: "user-explicit" };
const read = async name => (await memorySearchTool({ name }, { signal })).memories[0];

beforeEach(() => {
  for (const { name } of listMemories()) { try { deleteMemory(name); } catch { /* removed with its chain */ } }
  mkdirSync(folder, { recursive: true });
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(inventory, "scanner,SCAN01,TOPSECRETROW\n");
});

test("a fact read from a file keeps its path and digest, never its text", async () => {
  const result = await memorySaveTool({ ...fact, source: inventory }, { conversationId: "chat-1", signal });
  assert.equal(result.action, "memory_created");
  assert.equal(result.source_note, undefined);
  assert.doesNotMatch(JSON.stringify(result), /inventory/);
  const stored = readMemory(fact.name);
  assert.equal(stored.source_file, inventory);
  assert.equal(stored.source_hash, sha256("scanner,SCAN01,TOPSECRETROW\n"));
  assert.equal(stored.learned_from, "chat-1");
  assert.doesNotMatch(readFileSync(stored.path, "utf8"), /TOPSECRETROW/);
  // The model sees it when it reads the memory, not in the index.
  assert.doesNotMatch(memoryIndexText(), /inventory|sha|chat-1/);
  assert.equal((await read(fact.name)).source, `file ${inventory} (unchanged since)`);
  const [found] = (await memorySearchTool({ query: "compliance scanner" }, { signal })).memories;
  assert.match(found.source, /unchanged since/);
});

test("a changed, moved and deleted source file", async () => {
  await memorySaveTool({ ...fact, source: inventory }, { signal });
  writeFileSync(inventory, "scanner,SCAN02\n");
  assert.deepEqual(await memorySourceStates(), { [fact.name]: "changed" });
  assert.match((await read(fact.name)).source, /changed since, so check it again/);
  renameSync(inventory, inventory + ".old");
  assert.deepEqual(await memorySourceStates(), { [fact.name]: "missing" });
  assert.match((await read(fact.name)).source, /not on this computer/);
  await assert.rejects(memorySourceFile(fact.name), /not on this computer/);
  rmSync(inventory + ".old");
  assert.deepEqual(await memorySourceStates(), { [fact.name]: "missing" });
  // The memory itself is untouched and still used.
  assert.match(memoryIndexText(), /scan-server/);
});

test("a memory brought from another computer says so, and is not called changed", async () => {
  for (const [name, path] of [["from-windows", "C:\\Users\\maya\\servers.xlsx"], ["from-mac", "/Users/maya/servers.xlsx"]]) {
    saveMemory({ ...fact, name }, { source: { source_file: path, source_hash: "a".repeat(64), source_at: "2026-10-01T08:00:00.000Z" } });
    assert.equal(readMemory(name).source_file, path);
  }
  assert.deepEqual(await memorySourceStates(), { "from-windows": "missing", "from-mac": "missing" });
});

test("a file over the size limit is recorded but not read", async () => {
  truncateSync(inventory, 33 * 1024 * 1024);
  await memorySaveTool({ ...fact, source: inventory }, { signal });
  assert.equal(readMemory(fact.name).source_file, inventory);
  assert.equal(readMemory(fact.name).source_hash, undefined);
  assert.deepEqual(await memorySourceStates(), { [fact.name]: "unchecked" });
});

test("a command keeps the tool and time, and an unknown source is not recorded", async () => {
  const at = "2026-12-30T10:00:00.000Z";
  const toolCalls = () => [{ name: "run_shell", at, failed: false }, { name: "web_fetch", at, failed: true }];
  await memorySaveTool({ ...fact, source: "run_shell" }, { toolCalls, signal });
  const stored = readMemory(fact.name);
  assert.deepEqual([stored.source_tool, stored.source_at, stored.source_file], ["run_shell", at, undefined]);
  assert.equal((await read(fact.name)).source, "run_shell on 2026-12-30");
  // CONFIG_PATH holds keys, so it is never read for a digest either.
  writeFileSync(CONFIG_PATH, "API_KEY=fixture\n");
  for (const source of ["web_fetch", "graph_request", join(folder, "gone.csv"), folder, "https://example.test/a", CONFIG_PATH]) {
    const result = await memorySaveTool({ ...fact, name: "other", content: "Unsourced " + source.length, source }, { toolCalls, signal });
    assert.match(result.action, /memory_(created|updated)/);
    assert.match(result.source_note, /not recorded/, source);
    assert.equal(readMemory("other").source_file ?? readMemory("other").source_tool, undefined);
  }
});

test("a source goes with its wording: new text without one has none", async () => {
  await memorySaveTool({ ...fact, source: inventory }, { signal });
  memorySaveTool({ ...fact, description: "Where the scanner runs" });
  assert.equal(readMemory(fact.name).source_file, inventory);
  memorySaveTool({ ...fact, content: "The compliance scanner runs on SCAN09." });
  const { path, source_file } = readMemory(fact.name);
  assert.equal(source_file, undefined);
  assert.doesNotMatch(readFileSync(path, "utf8"), /source_|inventory/);
});

test("Still right confirms the memory, reads the file again and keeps the saved time", async () => {
  await memorySaveTool({ ...fact, provenance: "inferred", source: inventory }, { signal });
  writeFileSync(inventory, "scanner,SCAN01,moved row\n");
  const before = readMemory(fact.name);
  await assert.rejects(confirmMemoryFromDesktop(fact.name, "0".repeat(64)), /changed elsewhere/);
  const [view] = await confirmMemoryFromDesktop(fact.name, memoryRevision(before));
  const after = readMemory(fact.name);
  assert.equal(after.updated, before.updated);
  assert.equal(after.content, before.content);
  assert.equal(view.provenance, "user-explicit");
  assert.ok(view.confirmedAt);
  assert.deepEqual(await memorySourceStates(), { [fact.name]: "same" });
});

test("only old facts about systems and versions are offered, and none is hidden for its age", () => {
  const now = Date.parse("2026-12-30T00:00:00.000Z");
  const day = days => new Date(now - days * 86_400_000).toISOString();
  const old = { status: "active", type: "fact", description: "Scanner host", content: "The scanner runs on SCAN01.", updated: day(RECHECK_DAYS + 1) };
  assert.ok(needsRecheck(old, now));
  assert.ok(needsRecheck({ ...old, description: "Runtime", content: "The intranet needs Node 22.4." }, now));
  for (const change of [{ updated: day(RECHECK_DAYS - 1) }, { confirmed_at: day(3) }, { type: "preference" }, { type: "user" },
    { valid_through: "2027-05-01" }, { status: "replaced" }, { updated: "" },
    { description: "Birthday", content: "His birthday is in May." }]) {
    assert.equal(needsRecheck({ ...old, ...change }, now), false, JSON.stringify(change));
  }
  const { path } = saveMemory(fact);
  writeFileSync(path, readFileSync(path, "utf8").replace(/^updated: .*$/m, "updated: 2020-01-01T00:00:00.000Z"));
  assert.equal(memoriesView([])[0].recheck, true);
  assert.equal(memoriesView([])[0].status, "active");
  assert.match(memoryIndexText(), /scan-server/);
});

test("a memory without a source keeps working, and a damaged source line reads as none", async () => {
  const { path } = saveMemory(fact);
  assert.equal((await read(fact.name)).source, undefined);
  assert.equal(memoriesView([])[0].source, undefined);
  for (const lines of ["source_file: not json", 'source_file: ["/a"]', 'source_file: "/a\\nb"', "source_tool: run shell; rm", "source_tool: run_shell"]) {
    const parsed = parseMemory(readFileSync(path, "utf8").replace("---\n", `---\n${lines}\n`));
    assert.equal(parsed.source_file ?? parsed.source_tool, undefined, lines);
    assert.equal(parsed.content, fact.content);
  }
});

test("6.4 reads a memory with a source, and this release reads what 6.4 writes back", async () => {
  await memorySaveTool({ ...fact, source: inventory }, { conversationId: "chat-1", signal });
  const { path } = (await confirmMemoryFromDesktop(fact.name, memoryRevision(readMemory(fact.name))), readMemory(fact.name));
  const old = parse64(readFileSync(path, "utf8"), fact.name);
  assert.deepEqual([old.name, old.description, old.content, old.status, old.provenance, old.learned_from],
    [fact.name, fact.description, fact.content, "active", "user-explicit", "chat-1"]);
  writeFileSync(path, format64(old));
  assert.equal(readMemory(fact.name).content, fact.content);
  assert.equal(readMemory(fact.name).source_file, undefined);
});

async function chat(replies, message, { mode = "auto", ...dependencies } = {}) {
  writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-key\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=${mode}\n`);
  Object.assign(process.env, { TOOL_MODE: "native", LEARNING: mode });
  const agent = createAgent(recordingUi({ confirmTool: async () => true }),
    { processHooks: false, loadCustomTools: async () => [], ...dependencies, executeLlmCall: scripted(...replies) });
  await agent.start();
  try { await agent.submit(message); return agent.conversationId; } finally { await agent.quit(); }
}

test("a chat records its conversation, the file it read and nothing private in diagnostics", async t => {
  process.env.ORION_LOG = "1";
  t.after(() => { delete process.env.ORION_LOG; });
  const id = await chat([callsWith("read_file", { path: inventory }),
    callsWith("memory_save", { ...fact, provenance: "inferred", source: inventory }), final("Saved.")], "Which server is in the list?");
  const stored = readMemory(fact.name);
  assert.deepEqual([stored.learned_from, stored.source_file], [id, inventory]);
  const [view] = memoriesView(undefined);
  assert.equal(view.source.file, inventory);
  assert.ok(view.learnedFrom.sessionId, "the page can open the conversation");
  assert.match((await read(fact.name)).source, /; conversation \S+$/);
  // A deleted conversation leaves the memory and its file source.
  assert.equal(memoriesView([])[0].learnedFrom.sessionId, null);
  const pack = JSON.stringify(await collectDebugPack());
  assert.doesNotMatch(pack, /Private Project|inventory list|TOPSECRETROW/);
  flushEventLog();
  const logs = readdirSync(LOG_DIR).filter(name => name.startsWith("events-")).map(name => readFileSync(join(LOG_DIR, name), "utf8")).join("");
  assert.match(logs, /memory_save/);
  assert.doesNotMatch(logs, /Private Project|inventory list|TOPSECRETROW/);
});

test("a chat names a command by its tool and time, without the command", async () => {
  await chat([callsWith("run_shell", { command: "echo SCAN01-from-shell" }),
    callsWith("memory_save", { ...fact, provenance: "inferred", source: "run_shell" }), final("Saved.")], "Which server runs it?");
  const stored = readMemory(fact.name);
  assert.equal(stored.source_tool, "run_shell");
  assert.ok(Date.now() - Date.parse(stored.source_at) < 60_000);
  assert.doesNotMatch(readFileSync(stored.path, "utf8"), /echo|from-shell/);
});

test("a memory held for review keeps its source until it is approved", async () => {
  await chat([callsWith("memory_save", { ...fact, provenance: "inferred", source: inventory }), final("Suggested.")], "Which server is in the list?", { mode: "suggest" });
  assert.equal(readMemory(fact.name), null);
  const [suggestion] = listSuggestions();
  assert.equal(suggestion.memory.source, undefined);
  approveSuggestion(suggestion.id);
  assert.equal(readMemory(fact.name).source_file, inventory);
});

test("an edit on the Memory page still works beside a source", async () => {
  await memorySaveTool({ ...fact, source: inventory }, { signal });
  const revision = memoryRevision(readMemory(fact.name));
  const [view] = await saveMemoryFromDesktop({ name: fact.name, description: fact.description, type: "fact", content: "It runs on SCAN03.", revision }, []);
  assert.equal(view.source, undefined);
  assert.equal((await sourceStates(listMemories())).size, 0);
});
