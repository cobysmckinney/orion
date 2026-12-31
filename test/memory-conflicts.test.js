// Point out when a new memory conflicts with a saved one (#1614).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { TUNING, HELD_OUT, LONG_NOTES } from "./fixtures/memory-conflict-sets.js";

fixtureHome("memory-conflicts");
const { MEMORY_DIR } = await import("../src/constants.js");
const { conflictPairs, pairKey, similarMemories } = await import("../src/memory-conflicts.js");
const { deleteMemory, listMemories, memoryConflicts, memoryIndexText, memoryRevision, memorySaveTool, readMemory, saveMemory } = await import("../src/memory.js");
const { memoriesView, memoryConflictsView, keepMemoriesFromDesktop } = await import("../src/desktop/data.js");
const { createBot } = await import("../src/bots.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");

const fact = (name, content, more = {}) => ({ name, description: content, type: "fact", content, provenance: "user-explicit", ...more });
const agrees = (a, b) => conflictPairs([fact("first", a), fact("second", b)]).pairs.length === 0;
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

test("a scheduled run saves both and leaves the pair for the Memory page", async t => {
  fresh(t);
  memorySaveTool(fact("scan-server", "The compliance scanner runs on SCAN01."));
  const saved = memorySaveTool(fact("scanner-host", "The compliance scanner runs on SCAN02."), { scheduled: true });
  assert.equal(saved.action, "memory_created");
  assert.match(saved.similar_note, /Do not ask or delete/);
  assert.doesNotMatch(saved.similar_note, /show the user/);
  const { pairs, more } = await memoryConflictsView();
  assert.deepEqual([pairs.map(pair => pair.map(memory => memory.name).sort()), more], [[["scan-server", "scanner-host"]], false]);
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

test("another project, app or bot, and a retired or expired memory, is never a conflict", async t => {
  fresh(t);
  const scanner = host => `The compliance scanner runs on ${host}.`;
  memorySaveTool(fact("scan-alpha", scanner("SCAN01"), { project: "alpha" }));
  memorySaveTool(fact("scan-app", scanner("SCAN03"), { application: "ledger" }));
  assert.equal(memorySaveTool(fact("scan-beta", scanner("SCAN02"), { project: "beta" })).similar, undefined);
  assert.equal(memorySaveTool(fact("scan-general", scanner("SCAN04"))).similar, undefined);
  saveMemory(fact("scan-beta-2", scanner("SCAN05"), { project: "beta", replaces: "scan-beta" }));
  saveMemory(fact("scan-beta-old", scanner("SCAN06"), { project: "beta", valid_through: "2020-01-01" }));
  assert.deepEqual(await memoryConflicts(), { pairs: [], more: false });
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
  assert.equal(view.length, 2);
  assert.deepEqual((await memoryConflictsView()).pairs, []);
  assert.deepEqual(files(), before);
  saveMemory(fact("scanner-host", "The compliance scanner runs on SCAN03."));
  assert.equal((await memoryConflicts()).pairs.length, 1);
});

// The measured rates (docs/web-and-memory.md). A change of the rules that
// warns more often, or finds less, has to change these numbers on purpose.
function measure({ memories, conflicts }) {
  const key = names => [...names].sort().join(" + ");
  const wanted = new Set(conflicts.map(key));
  const found = conflictPairs(memories).pairs.map(pair => key(pair.map(memory => memory.name)));
  return { memories: memories.length, found: found.filter(pair => wanted.has(pair)).length, of: wanted.size,
    false: found.filter(pair => !wanted.has(pair)) };
}

test("false warnings on 239 made-up memories stay at two pairs", () => {
  assert.deepEqual(measure(TUNING), { memories: 107, found: 7, of: 8, false: [] });
  assert.deepEqual(measure(HELD_OUT), { memories: 92, found: 8, of: 8, false: ["website + website-host"] });
  assert.deepEqual(measure(LONG_NOTES), { memories: 40, found: 2, of: 3, false: ["meeting-ops + meeting-projects"] });
});

test("a pair the user keeps is not reported again in chat", async t => {
  fresh(t);
  memorySaveTool(fact("badge-printer", "The badge printer runs on PRT01."));
  const second = fact("badge-host", "The badge printer runs on PRT02.");
  assert.equal(memorySaveTool(second).similar.length, 1);
  const [a, b] = ["badge-printer", "badge-host"].map(readMemory);
  await keepMemoriesFromDesktop(a.name, memoryRevision(a), b.name, memoryRevision(b));
  const again = memorySaveTool(second);
  assert.equal(again.action, "memory_updated");
  assert.equal(again.similar, undefined);
  assert.equal(again.similar_note, undefined);
  assert.equal(memorySaveTool(fact("badge-host", "The badge printer runs on PRT03.")).similar.length, 1);
});

test("editing a retired memory reports no conflict with its replacement", t => {
  fresh(t);
  saveMemory(fact("scan-server", "The compliance scanner runs on SCAN01."));
  saveMemory(fact("scanner-host", "The compliance scanner runs on SCAN02.", { replaces: "scan-server" }));
  const edited = memorySaveTool(fact("scan-server", "The compliance scanner runs on SCAN03."));
  assert.equal(edited.action, "memory_updated");
  assert.equal(readMemory("scan-server").status, "replaced");
  assert.equal(edited.similar, undefined);
});

test("facts about different environments are not conflicts", () => {
  const note = (name, description, content) => ({ ...fact(name, content), description });
  for (const [a, b] of [
    [note("web-prod", "Production web server", "The web server is in Dallas."), note("web-dev", "Development web server", "The web server is in Austin.")],
    [note("web-a", "The production web server is in Dallas", "Rack 4."), note("web-b", "The development web server is in Austin", "Rack 9.")],
    [note("db-prod", "Production database", "The database is on SQL05."), note("db-reports", "Reporting database", "The database is on SQL06.")],
    [note("db-main", "Where the database is", "The database is on SQL05."), note("db-reports", "Database for reporting", "The database is on SQL06.")],
    [fact("db", "The database is on SQL05"), fact("db-reports", "The database is on SQL06 for reporting")],
    [note("url-dev", "Dev portal", "The portal address is https://dev.example."), note("url-uat", "UAT portal", "The portal address is https://uat.example.")],
  ]) assert.deepEqual(conflictPairs([a, b]).pairs, [], `${a.description} | ${b.description}`);
  // One environment with two answers is still a conflict, and production is
  // what a note means when it names none.
  for (const [a, b] of [
    [note("db-reports", "Reporting database", "The database is on SQL06."), note("db-reports-2", "Reporting database", "The database is on SQL07.")],
    [note("db-prod", "Production database", "The database is on SQL05."), note("db-main", "Database", "The database is on SQL07.")],
  ]) assert.equal(conflictPairs([a, b]).pairs.length, 1, `${a.description} | ${b.description}`);
});

test("an environment counts only where it describes the subject", () => {
  const note = (name, description, content) => ({ ...fact(name, content), description });
  const scanner = host => `The compliance scanner runs on ${host}.`;
  const plain = note("scan-server", "Compliance scanner host", scanner("SCAN01"));
  // Said in passing, the word must not hide a real conflict.
  for (const heading of ["Compliance scanner host, seen while testing the update", "Compliance scanner host, needed for reporting to audit", "Testing the compliance scanner",
    "Compliance scanner host from the training session", "Compliance scanner host as shown in the demo last week", "Testing compliance scanner updates",
    "Compliance scanner host (reporting line: Omar)", "Compliance scanner reporting problems"]) {
    assert.equal(conflictPairs([plain, note("scanner-host", heading, scanner("SCAN02"))]).pairs.length, 1, heading);
  }
  const conflict = (a, b) => conflictPairs([a, b].map((text, index) => fact("note-" + index, text))).pairs.length === 1;
  // No environment is production, wherever production is named.
  assert.ok(conflict("The production ERP database runs on SQL03", "The ERP database runs on SQL04"));
  assert.ok(conflict("The ERP database runs on SQL03 in production", "The ERP database runs on SQL04"));
  assert.ok(conflict("The prod ERP database runs on SQL03", "The ERP database for production runs on SQL04"));
  assert.equal(conflictPairs([note("erp", "Production ERP", "The database is on SQL03."), note("erp-2", "ERP", "The database is on SQL04.")]).pairs.length, 1);
  // Short and long forms are one environment.
  assert.ok(conflict("The dev ERP database runs on SQL03", "The development ERP database runs on SQL04"));
  assert.ok(conflict("The ERP database runs on SQL03 for testing", "The test ERP database runs on SQL04"));
  assert.equal(conflictPairs([note("web-dev", "Dev web server", "The web server is WEB01."), note("web-dev-2", "Development web server", "The web server is WEB02.")]).pairs.length, 1);
  assert.ok(conflict("The ERP database runs on SQL03 for dev", "The ERP database runs on SQL04 for development"));
  // Two environments, or one beside production, stay apart.
  for (const [a, b] of [["The dev ERP database runs on SQL03", "The ERP database runs on SQL04"], ["The ERP database (test) runs on SQL03", "The production ERP database runs on SQL04"],
    ["The ERP database runs on SQL03 for reporting", "The ERP database runs on SQL04"], ["The training ERP server is SQL03", "The demo ERP server is SQL04"],
    ["The development environment database is SQL03", "The database is SQL04"], ["The ERP test database runs on SQL03", "The ERP database runs on SQL04"]]) assert.ok(!conflict(a, b), a + " | " + b);
  // A note about an environment itself, or a meeting that has such a name.
  assert.ok(conflict("The training budget is 1500 euros", "The training budget is 1800 euros"));
  assert.ok(conflict("Testing starts on Monday", "Testing starts on Thursday"));
});

test("kept pairs do not use up the list, and a cut list says so", async t => {
  const hosts = Array.from({ length: 16 }, (_, n) => fact("host-" + n, `The compliance scanner runs on SCAN${n + 10}`));
  const all = conflictPairs(hosts);
  assert.equal(all.pairs.length, 100);
  assert.equal(all.more, true);
  const kept = new Set(all.pairs.map(pair => pairKey(...pair)));
  const rest = conflictPairs(hosts, { keep: (a, b) => kept.has(pairKey(a, b)) });
  assert.equal(rest.pairs.length, 20);
  assert.equal(rest.more, false);
  assert.ok(rest.pairs.every(pair => !kept.has(pairKey(...pair))));
  fresh(t);
  for (const host of hosts) saveMemory(host);
  const view = await memoryConflictsView();
  assert.equal(view.pairs.length, 100);
  assert.equal(view.more, true);
});

test("the Memory page's list of conflicts never holds up the main thread", async t => {
  fresh(t);
  // Notes that share their subjects and agree were the slow case: every pair
  // was compared in full.
  for (let n = 0; n < 300; n++) saveMemory(fact("printer-" + n, `The print server is PRT01. The default driver is Universal. Retention is 30 days. The vendor is Finlo. It is printer PRN${n}.`));
  listMemories();
  memoriesView([]);
  const { performance } = await import("node:perf_hooks");
  const measured = async run => {
    const start = performance.eventLoopUtilization();
    await run();
    return performance.eventLoopUtilization(start).active;
  };
  const page = await measured(async () => memoriesView([]));
  const conflicts = await measured(memoryConflictsView);
  t.diagnostic(`main thread: list ${page.toFixed(0)} ms, conflicts ${conflicts.toFixed(0)} ms`);
  assert.ok(conflicts < 250, `the main thread was busy for ${conflicts.toFixed(0)} ms`);
});
