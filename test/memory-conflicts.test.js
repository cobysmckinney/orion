// Point out when a new memory conflicts with a saved one (#1614).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { TUNING, HELD_OUT, LONG_NOTES } from "./fixtures/memory-conflict-sets.js";

fixtureHome("memory-conflicts");
const { MEMORY_DIR } = await import("../src/constants.js");
const { conflictPairs, similarMemories } = await import("../src/memory-conflicts.js");
const { deleteMemory, listMemories, memoryConflicts, memoryIndexText, memoryRevision, memorySaveTool, readMemory, saveMemory } = await import("../src/memory.js");
const { memoriesView, keepMemoriesFromDesktop } = await import("../src/desktop/data.js");
const { createBot } = await import("../src/bots.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");

const fact = (name, content, more = {}) => ({ name, description: content, type: "fact", content, provenance: "user-explicit", ...more });
const agrees = (a, b) => conflictPairs([fact("first", a), fact("second", b)]).length === 0;
function fresh(t) {
  const clear = () => { for (const { name } of listMemories()) { try { deleteMemory(name); } catch { /* removed with its chain */ } } };
  clear();
  t.after(clear);
}

test("two servers for one service are found, whatever the memories are called", t => {
  fresh(t);
  assert.equal(memorySaveTool(fact("scan-server", "The compliance scanner runs on SCAN01.")).similar, undefined);
  const saved = memorySaveTool(fact("compliance-scanner-host", "The compliance scanner runs on SCAN02."));
  assert.equal(saved.action, "memory_created");
  assert.deepEqual(saved.similar, [{ name: "scan-server", description: "The compliance scanner runs on SCAN01.",
    content: "The compliance scanner runs on SCAN01.", may_conflict: true }]);
  assert.match(saved.similar_note, /show the user the old and new facts together and ask/);
  // Both stay as they are, active and in the index.
  assert.deepEqual(listMemories().map(memory => [memory.name, memory.status]), [["compliance-scanner-host", "active"], ["scan-server", "active"]]);
  assert.match(memoryIndexText(), /SCAN01[\s\S]*SCAN02|SCAN02[\s\S]*SCAN01/);
});

test("a scheduled run saves both and leaves the pair for the Memory page", t => {
  fresh(t);
  memorySaveTool(fact("scan-server", "The compliance scanner runs on SCAN01."));
  const saved = memorySaveTool(fact("scanner-host", "The compliance scanner runs on SCAN02."), { scheduled: true });
  assert.equal(saved.action, "memory_created");
  assert.match(saved.similar_note, /Do not ask or delete/);
  assert.doesNotMatch(saved.similar_note, /show the user/);
  assert.deepEqual(memoriesView([]).map(memory => memory.conflictsWith), [["scan-server"], ["scanner-host"]]);
});

test("facts that agree, or answer other questions, are not conflicts", () => {
  for (const [a, b] of [
    ["The compliance scanner runs on SCAN01", "The compliance scanner reports to SIEM02"],
    ["The compliance scanner runs on SCAN01", "The compliance scanner is updated on Monday"],
    ["PRN01 is in the Harbor office", "PRN02 is in the Harbor office"],
    ["The team uses Slack", "The team uses Teams"],
    ["The primary controller is DC01", "The secondary controller is DC02"],
    ["The scanner was on SCAN01", "The scanner is on SCAN02"],
    ["The scan host is SCAN01 for staff", "The scan host is SCAN02 for contractors"],
    ["Prefers morning meetings", "Prefers evening flights"],
  ]) assert.ok(agrees(a, b), `${a} | ${b}`);
  for (const [a, b] of [
    ["The office is in Berlin", "The office is in Austin"],
    ["The VPN is enabled", "The VPN is not enabled"],
    ["Omar Diaz is the network lead", "The network lead is Sofia Berg"],
  ]) assert.ok(!agrees(a, b), `${a} | ${b}`);
});

test("another project, app or bot, and a retired or expired memory, is never a conflict", t => {
  fresh(t);
  const scanner = host => `The compliance scanner runs on ${host}.`;
  memorySaveTool(fact("scan-alpha", scanner("SCAN01"), { project: "alpha" }));
  memorySaveTool(fact("scan-app", scanner("SCAN03"), { application: "ledger" }));
  assert.equal(memorySaveTool(fact("scan-beta", scanner("SCAN02"), { project: "beta" })).similar, undefined);
  assert.equal(memorySaveTool(fact("scan-general", scanner("SCAN04"))).similar, undefined);
  saveMemory(fact("scan-beta-2", scanner("SCAN05"), { project: "beta", replaces: "scan-beta" }));
  saveMemory(fact("scan-beta-old", scanner("SCAN06"), { project: "beta", valid_through: "2020-01-01" }));
  assert.deepEqual(memoryConflicts(), []);
  // A replacement names what it retires. That is not a conflict to report.
  assert.equal(memorySaveTool(fact("scan-alpha-2", scanner("SCAN07"), { project: "alpha", replaces: "scan-alpha" })).similar, undefined);
  const bot = createBot({ name: "Audit", mission: "Check the servers." });
  const theirs = withBotKnowledge(bot.id, () => memorySaveTool(fact("scanner", scanner("SCAN08"))));
  assert.equal(theirs.action, "memory_created");
  assert.equal(theirs.similar, undefined);
});

test("saving the same fact again is an update, and a copy under a new name is shown as a copy", t => {
  fresh(t);
  const text = "The compliance scanner runs on SCAN01.";
  memorySaveTool(fact("scan-server", text));
  const again = memorySaveTool(fact("scan-server", text));
  assert.equal(again.action, "memory_updated");
  assert.equal(again.similar, undefined);
  const copy = memorySaveTool(fact("scanner", text));
  assert.deepEqual(copy.similar.map(({ name, may_conflict }) => [name, may_conflict]), [["scan-server", undefined]]);
  assert.equal(copy.similar_note, undefined);
});

test("a save returns at most three memories, conflicts first", () => {
  const others = [1, 2, 3, 4, 5].map(n => fact("host-" + n, `The compliance scanner runs on SCAN0${n}`));
  const found = similarMemories(fact("new", "The compliance scanner runs on SCAN01"), others);
  assert.equal(found.length, 3);
  assert.ok(found.every(item => item.conflict));
});

test("the save result hides a credential an old memory still holds", t => {
  fresh(t);
  memorySaveTool(fact("scan-server", "The compliance scanner runs on SCAN01."));
  const { path } = readMemory("scan-server");
  const secret = "sk-" + "a".repeat(30);
  writeFileSync(path, readFileSync(path, "utf8") + `\napi_key = ${secret}\n`);
  const saved = memorySaveTool(fact("scanner-host", "The compliance scanner runs on SCAN02."));
  assert.equal(saved.similar.length, 1);
  assert.doesNotMatch(JSON.stringify(saved), new RegExp(secret));
});

test("Keep both leaves the files alone and lasts until one of them changes", async t => {
  fresh(t);
  saveMemory(fact("scan-server", "The compliance scanner runs on SCAN01."));
  saveMemory(fact("scanner-host", "The compliance scanner runs on SCAN02."));
  const files = () => readdirSync(MEMORY_DIR).filter(name => name.endsWith(".md")).map(name => readFileSync(join(MEMORY_DIR, name), "utf8"));
  const before = files();
  const [a, b] = ["scan-server", "scanner-host"].map(readMemory);
  await assert.rejects(keepMemoriesFromDesktop(a.name, "0".repeat(64), b.name, memoryRevision(b)), /changed elsewhere/);
  await assert.rejects(keepMemoriesFromDesktop(a.name, memoryRevision(a), a.name, memoryRevision(a)), /Invalid/);
  const view = await keepMemoriesFromDesktop(b.name, memoryRevision(b), a.name, memoryRevision(a));
  assert.ok(view.every(memory => memory.conflictsWith === undefined));
  assert.deepEqual(files(), before);
  saveMemory(fact("scanner-host", "The compliance scanner runs on SCAN03."));
  assert.equal(memoryConflicts().length, 1);
});

// The measured rates (docs/web-and-memory.md). A change of the rules that
// warns more often, or finds less, has to change these numbers on purpose.
function measure({ memories, conflicts }) {
  const key = names => [...names].sort().join(" + ");
  const wanted = new Set(conflicts.map(key));
  const found = conflictPairs(memories).map(pair => key(pair.map(memory => memory.name)));
  return { memories: memories.length, found: found.filter(pair => wanted.has(pair)).length, of: wanted.size,
    false: found.filter(pair => !wanted.has(pair)) };
}

test("false warnings on 239 made-up memories stay at two pairs", () => {
  assert.deepEqual(measure(TUNING), { memories: 107, found: 7, of: 8, false: [] });
  assert.deepEqual(measure(HELD_OUT), { memories: 92, found: 8, of: 8, false: ["website + website-host"] });
  assert.deepEqual(measure(LONG_NOTES), { memories: 40, found: 2, of: 3, false: ["meeting-ops + meeting-projects"] });
});
