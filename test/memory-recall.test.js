import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs, { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { spyOnFs } from "./helpers/fixture-home.js";

const home = mkdtempSync(join(tmpdir(), "orion-recall-"));
process.env.HOME = process.env.USERPROFILE = home;
process.env.ORION_HOME = join(home, "data");
const { MEMORY_DIR, MIN_CONTEXT_CHARS } = await import("../src/constants.js");
const { measureRequest } = await import("../src/context.js");
assert.equal(MEMORY_DIR, join(home, "data", "memory"));
const { saveMemory, deleteMemory, memorySearchTool, rankMemories, listMemories, relatedMemories, memoryRevision,
  prepareMemorySearch, memorySaveTool, memoryView, memoryIndexText, memorySnapshot, memorySnapshotHolds, setMemoryRecall } = await import("../src/memory.js");
const { embed, similarity, loadEmbeddings } = await import("../src/memory-embedding.js");
const { recallTerms } = await import("../src/memory-recall.js");
const { recalledMemoriesNote: recall } = await import("../src/learning/memory-note.js");
const { applyProposal, rejectSuggestion } = await import("../src/learning/apply.js");
const { buildDigest } = await import("../src/learning/digest.js");
const { createLearner } = await import("../src/learning/learner.js");
const { lastCurated, listSuggestions, reflectionSlotAvailable } = await import("../src/learning/state.js");
beforeEach(() => removeTreeSync(MEMORY_DIR));
after(() => removeTreeSync(home, { maxRetries: 5 }));

const record = (name, content, fields = {}) => ({ name, description: name, type: "fact", content, ...fields });
const save = (...args) => saveMemory(record(...args));
const search = (query, options) => memorySearchTool({ query, ...options }).memories.map(m => m.name);

test("a complete scoped word match avoids loading embeddings, while a match outside the scope does not", async t => {
  save("flowers", "The orchid retreat opens tomorrow.", { project: "north" });
  save("weekly", "The team meets every week.");
  const asyncRead = t.mock.method(fs.promises, "readFile");
  const syncRead = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  const weights = spy => spy.mock.calls.filter(({ arguments: [file] }) => String(file).endsWith("/embeddings.bin")).length;
  try {
    const signal = new AbortController().signal;
    const query = "orchid retreat";
    const found = await memorySearchTool({ query, project: "north" }, { signal });
    assert.equal(found.memories[0].name, "flowers");
    await prepareMemorySearch("team meets", signal);
    await prepareMemorySearch(query, signal, { candidates: listMemories() });
    assert.equal(weights(asyncRead) + weights(syncRead), 0);
    await prepareMemorySearch(query, signal);
    assert.equal(weights(asyncRead), 1, "the scoped note cannot cover an unsolicited recall");
    assert.equal(weights(syncRead), 0);
    await relatedMemories(query);
    assert.equal(weights(asyncRead), 1, "the page shares the prepared model");
  } finally {
    asyncRead.mock.restore();
    syncRead.mock.restore();
    syncBuiltinESMExports();
  }
});

test("one edited or deleted memory does not reread unchanged notes and their backups", t => {
  const kept = save("kept", "Weekly report.");
  const edited = save("edited", "Original report.");
  listMemories();
  writeFileSync(edited.path, "Revised report.");
  const reads = spyOnFs(t, "readFileSync");
  try {
    assert.deepEqual(search("revised"), ["edited"]);
    save("added", "Another report.");
    assert.equal(listMemories().length, 3);
    deleteMemory("edited");
    assert.deepEqual(listMemories().map(item => item.name), ["added", "kept"]);
    assert.equal(reads.spy.mock.calls.filter(({ arguments: [file] }) => file === kept.path || file === kept.path + ".bak").length, 0);
  } finally { reads.restore(); }
});

test("a temporary read failure is retried without needing a file change", t => {
  const saved = save("report", "Weekly report.");
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (path === saved.path) throw Object.assign(new Error("Unavailable"), { code: "EIO" });
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  try { assert.deepEqual(listMemories(), []); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(listMemories()[0]?.content, "Weekly report.");
});

test("editing a memory keeps fields from a newer release out of the body and search results", () => {
  const { path } = save("report", "Draft.");
  const extra = "future_field: stays on disk";
  writeFileSync(path, readFileSync(path, "utf8").replace("name:", extra + "\nname:"));
  save("report", "Ready.");
  assert.match(readFileSync(path, "utf8"), /^future_field: stays on disk$/m);
  const result = memorySearchTool({ name: "report" });
  assert.equal(result.memories[0].content, "Ready.");
  assert.doesNotMatch(JSON.stringify(result), /future_field|stays on disk/);
});

test("an older observation cannot retire a newer fact by choosing another name", () => {
  save("hours", "Open at eight.", { observed_at: "2026-08-01T00:00:00.000Z" });
  assert.throws(() => save("earlier", "Open at nine.", { replaces: "hours", observed_at: "2026-07-01T00:00:00.000Z" }), /older/i);
  assert.deepEqual(search("hours"), ["hours"]);
});

test("a review rechecks retirement under the lock even if the original file did not change", t => {
  const saved = save("hours", "Open at eight.");
  const write = fs.writeFileSync;
  let pending = true;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (pending && path === saved.path + ".lock") {
      pending = false;
      save("latest", "Open at ten.", { replaces: "hours" });
    }
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const memory = record("hours", "Open at nine.", { replaces: "hours" });
    const result = applyProposal({ action: "save_memory", memory }, { mode: "auto" });
    assert.deepEqual(result.reasons, ["stale"]);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(listMemories().map(item => [item.status, item.content]), [["replaced", "Open at eight."], ["active", "Open at ten."]]);
});

test("the pinned neural model normalizes embeddings, handles accents and rejects damaged weights", () => {
  assert.throws(() => loadEmbeddings(Buffer.alloc(20)), /Invalid memory embedding model/);
  assert.equal(embed("..."), null);
  assert.deepEqual(embed("CAFÉ"), embed("cafe"));
  const car = embed("automobile");
  assert.equal(car.length, 256);
  assert.ok(Math.abs(similarity(car, car) - 1) < 1e-6);
  assert.ok(similarity(car, embed("car")) > 0.7);
  assert.ok(similarity(car, embed("cinnamon")) < 0.3);
});

test("missing weights disable embeddings without throwing on startup or search", async () => {
  const copy = join(home, "memory-embedding.mjs");
  copyFileSync(new URL("../src/memory-embedding.js", import.meta.url), copy);
  const missing = await import(pathToFileURL(copy));
  assert.equal(await missing.prepareEmbeddingModel(), false);
  assert.equal(missing.embed("automobile"), null);
  const direct = join(home, "direct-embedding.mjs");
  copyFileSync(new URL("../src/memory-embedding.js", import.meta.url), direct);
  assert.equal((await import(pathToFileURL(direct))).embed("automobile"), null);
});

test("real local embeddings find natural questions with no shared search terms", async () => {
  const cases = [
    ["When is the garbage collected?", "Trash pickup", "Waste removal happens every Wednesday."],
    ["Where can I buy medicine?", "Pharmacy", "Prescriptions are filled at the neighborhood drugstore."],
    ["My laptop is broken", "Computer repair", "Call the IT help desk for hardware failures."],
    ["What's my usual morning beverage?", "Coffee order", "I drink a double espresso before breakfast."],
    ["Where is the nearest hospital?", "Medical emergency", "The closest clinic is on Elm Avenue."],
  ];
  cases.forEach(([, description, body], i) => save("entry-" + i, body, { description }));
  for (const [i, [query, description, body]] of cases.entries()) {
    const indexed = recallTerms("entry-" + i + " " + description + " " + body);
    assert.ok(!recallTerms(query).some(word => indexed.includes(word)), "no keyword shortcut");
    const result = await memorySearchTool({ query, max_results: 1 }, { signal: new AbortController().signal });
    assert.equal(result.memories[0]?.name, "entry-" + i, query);
    assert.equal(result.memories[0].match, "semantic");
    assert.ok(recall(query).includes(body), query);
    assert.doesNotMatch(JSON.stringify(result), /"vector"|"score"|"path"|"focus"/);
  }
  for (const query of ["train timetable", "summer sports", "weather forecast", "briefly summarize this"]) {
    assert.equal(recall(query), "", query);
  }
});

test("a shared term alone cannot promote the wrong topic, but a related second term can", () => {
  save("policy", "Car insurance costs forty dollars.");
  save("garage", "Sam is my car mechanic.", { description: "Vehicle maintenance" });
  assert.match(recall("car repair"), /Sam is my car mechanic/);
  assert.doesNotMatch(recall("car repair"), /insurance/);
  assert.equal(memorySearchTool({ query: "car repair" }).memories[0].match, "hybrid");
  save("manual", "Car repair manual on shelf two.");
  assert.equal(search("car repair")[0], "manual");
  assert.equal(recall("car repair HW-92").includes("Sam"), false);
});

test("the Memory page also requires evidence beyond a single shared word", async () => {
  save("river", "I love sitting on the river bank.");
  save("living-room", "The coffee table is made of wood.");
  assert.deepEqual(await relatedMemories("bank account"), []);
  assert.deepEqual(await relatedMemories("coffee order"), []);
  save("exact", "Garbage collected on Mondays.");
  save("weekly", "Waste removal happens every Wednesday.", { description: "Trash pickup" });
  const hits = await relatedMemories("garbage collected");
  assert.ok(hits.some(hit => hit.name === "weekly"), "a literal hit in another filter cannot suppress alternatives");
});

test("semantic evidence stays inside scopes and follows replacements and edits", async () => {
  const query = "When is the garbage collected?";
  const content = "Trash pickup is on Wednesdays.";
  save("weekly", content, { project: "north" });
  assert.equal(recall(query), "");
  assert.deepEqual(search(query, { project: "south" }), []);
  assert.deepEqual(search(query, { project: "north" }), ["weekly"]);
  const [memory] = listMemories();
  assert.deepEqual(await relatedMemories(query), [{ name: "weekly", revision: memoryRevision(memory) }]);
  save("current", "The team meets on Fridays.", { project: "north", replaces: "weekly" });
  assert.deepEqual(await relatedMemories(query), []);
  assert.deepEqual(search(query), []);
  assert.equal(memorySearchTool({ name: "weekly" }).memories[0].content, content);
  deleteMemory("current");
  assert.deepEqual(search(query), ["weekly"]);
  save("weekly", "The office is blue.");
  assert.deepEqual(search(query), []);
  deleteMemory("weekly");
  assert.deepEqual(await relatedMemories(query), []);
  await assert.rejects(relatedMemories(" "), /Invalid memory query/);
  await assert.rejects(relatedMemories("w".repeat(513)), /Invalid memory query/);
});

test("a cached scoped fact expires by local day without rewriting it or changing replacement links", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2027, 2, 12, 23, 59).getTime() });
  const scope = { project: "north-star", application: "ledger" };
  const query = "When is the garbage collected?";
  save("north", "Pickup at North Gate.", scope);
  save("middle", "Pickup at West Gate.", { ...scope, replaces: "north" });
  const saved = save("south", "Waste removal happens every Wednesday.", {
    ...scope, replaces: "middle", description: "Trash pickup", valid_through: "2027-03-12",
  });
  save("van", "Blue van.", { observed_at: "1990-01-01T00:00:00.000Z" });
  const before = readFileSync(saved.path, "utf8");
  // Older readers know only "replaced" and can reactivate a stale backlink.
  assert.match(before, /^status: replaced$/m);
  assert.doesNotMatch(before, /^replaced_by:|^auto_recall: excluded$/m);
  const snapshot = memorySnapshot(), view = memoryView();
  assert.match(snapshot.text, /1 memory for project=north-star, application=ledger/);
  assert.deepEqual(search(query), ["south"]);
  assert.deepEqual(search("pickup", scope), ["south"]);
  assert.deepEqual(search("", scope), ["south", "van"]);
  assert.match(recall("North Star Ledger, when is the garbage collected?"), /Waste removal.*valid through 2027-03-12/);
  assert.equal(recall("North Star, when is the garbage collected?"), "");
  assert.deepEqual((await relatedMemories(query)).map(item => item.name), ["south"]);
  t.mock.timers.tick(120_000);
  const writes = spyOnFs(t, "writeFileSync");
  try {
    assert.equal(memorySnapshotHolds(snapshot), false);
    assert.notEqual(memoryView().generation, view.generation);
    assert.equal(memoryView().generation, memoryView().generation);
    assert.deepEqual(memoryView().memories.map(item => item.name), ["van"]);
    assert.doesNotMatch(memoryIndexText(), /project=|pickup|south/i);
    assert.doesNotMatch(memoryIndexText(view.memories, scope), /pickup|south/i);
    assert.deepEqual(rankMemories(query, view.memories), []);
    assert.deepEqual(search(query), []);
    assert.deepEqual(search("pickup"), []);
    assert.deepEqual(search("pickup", scope), []);
    assert.deepEqual(search("", scope), ["van"]);
    assert.equal(memorySearchTool({ name: "south" }).count, 0);
    assert.deepEqual(await relatedMemories(query), []);
    assert.equal(recall("North Star Ledger, when is the garbage collected?", view.memories), "");
    assert.deepEqual(listMemories().map(m => [m.name, m.status, m.replaced_by]), [
      ["middle", "replaced", "south"], ["north", "replaced", "middle"], ["south", "active", undefined], ["van", "active", undefined],
    ]);
    assert.equal(writes.spy.mock.calls.length, 0);
    assert.equal(readFileSync(saved.path, "utf8"), before);
  } finally { writes.restore(); }
  // A fresh reader starts with no parsed files, snapshots or cached vectors.
  const restarted = await import("../src/memory.js?cold-start");
  assert.deepEqual(restarted.searchMemories("pickup"), []);
  assert.match(restarted.memoryIndexText(), /van/);
  assert.doesNotMatch(restarted.memoryIndexText(), /north-star/);
  deleteMemory("middle");
  assert.equal(listMemories().find(m => m.name === "north").replaced_by, "south");
  assert.deepEqual(search("pickup"), []);
});

test("the editor can renew or clear a last day, but cannot undo a separate exclusion or another edit", async t => {
  const { memoriesView, saveMemoryFromDesktop } = await import("../src/desktop/data.js");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2027, 2, 13, 0, 1).getTime() });
  const input = record("address", "Pickup at South Gate.");
  const [dated] = await saveMemoryFromDesktop({ ...input, create: true, validThrough: "2027-03-12" });
  assert.equal(dated.expired, true);
  assert.equal(dated.validThrough, "2027-03-12");
  const [renewed] = await saveMemoryFromDesktop({ ...input, revision: dated.revision, validThrough: "2028-02-29" });
  assert.equal(renewed.expired, false);
  assert.notEqual(renewed.revision, dated.revision, "date alone changes the revision at the same timestamp");
  await assert.rejects(saveMemoryFromDesktop({ ...input, revision: dated.revision, validThrough: "" }), /changed elsewhere/);
  assert.deepEqual(search("pickup"), ["address"]);
  await setMemoryRecall(input.name, renewed.revision, false);
  const [edited] = await saveMemoryFromDesktop({ ...input, content: "Pickup after four." });
  assert.equal(edited.validThrough, "2028-02-29");
  assert.ok(edited.excluded);
  t.mock.timers.tick(370 * 86400_000);
  assert.equal(memoriesView()[0].expired, true);
  const [extended] = await saveMemoryFromDesktop({ ...input, revision: edited.revision, validThrough: "2030-12-31" });
  assert.equal(extended.expired, false);
  assert.ok(extended.excluded);
  assert.deepEqual(search("pickup"), []);
  const [cleared] = await saveMemoryFromDesktop({ ...input, revision: extended.revision, validThrough: "" });
  assert.ok(cleared.excluded);
  assert.equal(cleared.validThrough, undefined);
  assert.deepEqual(search("pickup"), []);
  await setMemoryRecall(input.name, cleared.revision, true);
  const after = readFileSync(listMemories()[0].path, "utf8");
  assert.doesNotMatch(after, /^valid_through:|^auto_recall:/m);
  assert.deepEqual(search("pickup"), ["address"]);
});

test("malformed dates never turn temporary facts into permanent memories", async () => {
  const { saveMemoryFromDesktop } = await import("../src/desktop/data.js");
  for (const invalid of ["2027-02-29", "0000-01-01", "2027-11-31", "2027-02-28T00:00:00Z", "next week", null, 1, ["2027-03-12"]]) {
    assert.throws(() => save("pickup", "Temporary", { valid_through: invalid }), /Valid through/);
    await assert.rejects(saveMemoryFromDesktop({ ...record("pickup", "Temporary"), validThrough: invalid }), /Valid through/);
  }
  assert.deepEqual(listMemories(), []);
  const { path } = save("pickup", "Temporary", { valid_through: "2099-03-12" });
  const original = readFileSync(path, "utf8");
  for (const replacement of ["valid_through: 2099-02-30\n", ""]) {
    writeFileSync(path, original.replace("valid_through: 2099-03-12\n", replacement));
    assert.equal(listMemories()[0].valid_through, null);
    assert.deepEqual(search("Temporary"), []);
  }
});

// Saved valid through the first date, then saved again on 3 March 2027.
const PASSED = "2027-02-28", AHEAD = "2027-03-31";
const resaved = [
  { what: "a correction after the day passed", content: "The pickup address is 12 Main St.", was: PASSED, day: undefined, note: /2027-02-28, had passed and was removed/ },
  { what: "a correction from the last day before", content: "Use the side door.", was: "2027-03-02", day: undefined, note: /had passed/ },
  { what: "a correction on the last day itself", content: "Use the side door.", was: "2027-03-03", day: "2027-03-03", note: /keeps its last day, 2027-03-03/ },
  { what: "a correction while the day is ahead", content: "Use the side door.", was: AHEAD, day: AHEAD, note: /keeps its last day/ },
  { what: "a new day with new text", content: "Use the side door.", was: PASSED, given: "2027-04-30", day: "2027-04-30" },
  { what: "a new day for the same text", content: "The pickup address is 3 Elm St.", was: PASSED, given: "2027-04-30", day: "2027-04-30" },
  { what: "an explicit past day", content: "Use the side door.", was: undefined, given: "2027-03-01", day: "2027-03-01" },
  { what: "the same text without a day", content: "The pickup address is 3 Elm St.\n", was: PASSED, day: PASSED, note: /expired after 2027-02-28 and is still not used/ },
  { what: "none after the day passed", content: "The pickup address is 3 Elm St.", was: PASSED, given: "none", day: undefined },
  { what: "none while the day is ahead", content: "The pickup address is 3 Elm St.", was: AHEAD, given: "none", day: undefined },
  { what: "none with new text", content: "Use the side door.", was: AHEAD, given: "none", day: undefined },
  { what: "none where there was no day", content: "Use the side door.", was: undefined, given: "none", day: undefined },
  { what: "text without any day", content: "Use the side door.", was: undefined, day: undefined },
];
for (const { what, content, was, given, day, note } of resaved) test(`the last day after ${what}`, t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2027, 1, 20, 9).getTime() });
  const args = (text, valid_through) => record("pickup-address", text,
    { description: "Pickup address", provenance: "user-explicit", ...(valid_through && { valid_through }) });
  assert.equal(memorySaveTool(args("The pickup address is 3 Elm St.", was)).action, "memory_created");
  t.mock.timers.setTime(new Date(2027, 2, 3, 9).getTime());
  const result = memorySaveTool(args(content, given));
  assert.equal(result.action, "memory_updated", result.error);
  assert.equal(result.valid_through, day);
  if (note) assert.match(result.note, note); else assert.equal(result.note, undefined);
  const [stored] = listMemories();
  assert.deepEqual([stored.content, stored.valid_through], [content.trim(), day]);
  const current = !day || day >= "2027-03-03";
  assert.equal(memorySearchTool({ name: "pickup-address" }).count, current ? 1 : 0);
  assert.deepEqual(search("pickup"), current ? ["pickup-address"] : []);
  assert.equal(memoryIndexText().includes("Pickup address"), current);
  if (!day) assert.doesNotMatch(readFileSync(stored.path, "utf8"), /^valid_through:/m);
});

test("the editor, a review and an inference never save new wording as already expired", async () => {
  const { saveMemoryFromDesktop } = await import("../src/desktop/data.js");
  const { learningView, suggestionFromDesktop } = await import("../src/desktop/learning-data.js");
  const old = { description: "Pickup address", valid_through: "2001-02-28" };
  save("pickup", "3 Elm St.", old);
  const [edited] = await saveMemoryFromDesktop({ ...record("pickup", "12 Main St."), description: "Pickup address" });
  assert.equal(edited.validThrough, undefined);
  for (const queue of [
    memory => applyProposal({ action: "save_memory", memory: { ...memory, replaces: memory.name } }, { mode: "suggest" }),
    memory => memorySaveTool(memory, { inference: () => "suggest" }),
  ]) {
    removeTreeSync(MEMORY_DIR);
    save("pickup", "3 Elm St.", old);
    queue({ ...record("pickup", "12 Main St."), description: "Pickup address" });
    const [review] = learningView().memorySuggestions;
    assert.equal(review.previous.validThrough, "2001-02-28");
    assert.equal(review.validThrough, undefined, "the review shows what will be saved");
    suggestionFromDesktop(review.id, "approve", null, review.revision);
    assert.deepEqual(listMemories().map(item => [item.content, item.valid_through]), [["12 Main St.", undefined]]);
  }
  // Only a confirmed call removes a day that still applies.
  save("pickup", "12 Main St.", { ...old, valid_through: "2099-02-28" });
  assert.match(memorySaveTool({ ...record("pickup", "9 Oak St."), valid_through: "none" }, { inference: () => "auto" }).error, /Only the user can remove/);
  assert.equal(listMemories()[0].valid_through, "2099-02-28");
});

test("a named project and application permit a paraphrase but provide no topic evidence", () => {
  save("weekly", "Waste removal happens every Wednesday.", {
    project: "north-star", application: "portal", description: "Trash pickup",
  });
  assert.equal(recall("When is the garbage collected in North Star?"), "");
  assert.equal(recall("North Star portal summer sports"), "");
  assert.match(recall("North Star portal, when is the garbage collected?"), /Wednesday.*similar meaning/);
});

test("a semantic excerpt can come from the last paragraph of a long memory", () => {
  const answer = "The pharmacy on Oak Street sells prescription drugs.";
  // An uneven number of lines would mix the answer with three filler
  // lines if the final paragraph were simply packed into the last chunk.
  save("directory", "Stationery and office equipment.\n".repeat(199) + answer);
  const query = "Where can I buy medicine?";
  const note = recall(query);
  assert.ok(note.includes(answer));
  assert.match(note, /similar meaning/);
  assert.ok(note.length < 800);
  // Six stronger word matches fill the tool budget. A shortened semantic
  // hit must still show the answer, even with no query words to center on.
  for (let i = 0; i < 6; i++) save("literal-" + i, "How to buy medicine. ".repeat(370));
  const { memories } = memorySearchTool({ query: "Where can I buy medicine locally?" });
  const preview = memories.at(-1);
  assert.equal(preview.name, "directory");
  assert.equal(preview.match, "semantic");
  assert.equal(preview.content_truncated, true);
  assert.ok(preview.content.includes(answer));
  assert.ok(preview.content.length <= 300);
});

test("near-tied semantic alternatives are searchable without volunteering either one", () => {
  save("east", "Trash pickup is on Wednesdays.");
  save("west", "Trash pickup is on Tuesdays.");
  const query = "When is the garbage collected?";
  assert.deepEqual(search(query).sort(), ["east", "west"]);
  assert.equal(recall(query), "");
});

test("a stopped agent search cannot return stale memory results", async () => {
  save("car", "Automobile.");
  await assert.rejects(memorySearchTool({ query: "vehicle" }, { signal: AbortSignal.abort() }), { name: "AbortError" });
  const controller = new AbortController();
  const pending = memorySearchTool({ query: "vehicle" }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("a question can span two records, even among stronger single-word hits", () => {
  save("toner", "Toner for a different device.");
  save("location", "The Harbor team uses PRN01.");
  save("supplies", "PRN01 takes violet toner.");
  assert.deepEqual(search("Harbor toner", { max_results: 2 }).sort(), ["location", "supplies"]);
  const note = recall("Which toner do we use at Harbor?");
  assert.match(note, /Harbor team uses PRN01/);
  assert.match(note, /PRN01 takes violet toner/);
  assert.doesNotMatch(note, /different device/);
  save("direct", "Harbor toner is violet.");
  assert.equal(search("Harbor toner")[0], "direct");
});

test("one hop only, with distinct evidence, a rare identifier or full name and the same scope", () => {
  save("lead", "The summit chair is Maya Chen.");
  save("desk", "Contact Maya Chen about bookings for HQ24.");
  save("office", "HQ24 has a terrace.");
  assert.match(recall("summit bookings"), /about bookings/);
  assert.equal(recall("summit terrace"), "");
  assert.equal(recall("bookings lunch"), "");
  save("lunch", "Maya Chen orders lunch.", { project: "alpha" });
  assert.equal(rankMemories("summit lunch", listMemories()).some(hit => hit.partner), false);
  save("shelf", "Retreat room 214 has a shelf.");
  save("rack", "Retreat room 214 has a rack.");
  assert.equal(recall("shelf rack"), "");
  for (let i = 0; i < 4; i++) save("busy-" + i, "Maya Chen handles other work.");
  assert.equal(recall("summit bookings"), "");
});

test("changing, retiring, restoring and forgetting a record changes its links immediately", () => {
  save("route", "The shuttle stops at BR-481.");
  save("station", "BR-481 is opposite the museum.");
  assert.match(recall("shuttle museum"), /opposite/);
  save("new-route", "The shuttle stops at BR-482.", { replaces: "route" });
  assert.equal(recall("shuttle museum"), "");
  deleteMemory("new-route");
  assert.match(recall("shuttle museum"), /opposite/);
  save("station", "BR-482 is opposite the museum.");
  assert.equal(recall("shuttle museum"), "");
  save("station", "BR-481 is opposite the museum.");
  assert.match(recall("shuttle museum"), /opposite/);
  deleteMemory("station");
  assert.equal(recall("shuttle museum"), "");
});

test("automatic recall requires every named scope, explicit tool search can still explore", () => {
  save("billing", "Invoice prefix is amber.", { project: "north-star", application: "ledger" });
  assert.equal(recall("invoice prefix"), "");
  assert.equal(recall("ledger invoice prefix"), "");
  assert.equal(recall("north star ledger lunch"), "");
  assert.equal(recall("north-star ledgering invoice prefix"), "");
  assert.match(recall("North Star ledger invoice prefix"), /project=north-star, application=ledger.*amber/);
  assert.deepEqual(search("invoice prefix"), ["billing"]);
  assert.deepEqual(search("invoice prefix", { project: "south", application: "ledger" }), []);
});

test("observation date beats edit time on temporal requests, dates stay whole", () => {
  save("first", "Forecast is sunny.", { observed_at: "2026-04-12T00:00:00.000Z" });
  save("second", "Forecast is foggy.", { observed_at: "2026-03-12T00:00:00.000Z" });
  save("numbers", "Room 03 on floor 12.");
  assert.equal(search("latest forecast")[0], "first");
  assert.equal(search("earliest forecast")[0], "second");
  assert.deepEqual(search("2026-03-12"), ["second"]);
  assert.deepEqual(search("2026-04"), ["first"]);
  assert.deepEqual(search("date"), []);
  assert.match(recall("forecast 2026-03"), /foggy.*inferred, observed 2026-03-12/);
  assert.doesNotMatch(recall("forecast 2026-03"), /sunny/);
});

test("an identifier does not pick up other devices or tickets with the same prefix", () => {
  save("small", "PRN01 handles reports on ticket HW-92.");
  save("large", "PRN010 handles invoices on ticket HW-921.");
  assert.deepEqual(search("prn01"), ["small"]);
  assert.deepEqual(search("HW-92"), ["small"]);
  assert.equal(recall("PRN01 invoices"), "");
});

test("time questions distinguish edit dates from observations and put undated notes last", () => {
  const notes = ["2026-05-12", "unknown", "2025-01-01"].map((updated, i) =>
    record("schedule-" + i, "Schedule number " + i, { status: "active", provenance: "legacy", updated }));
  const note = recall("earliest schedule", notes);
  assert.match(note, /schedule-2: Schedule number 2 \[legacy, updated 2025-01-01\]/);
  assert.ok(note.indexOf("schedule-2") < note.indexOf("schedule-0"));
  assert.ok(note.indexOf("schedule-0") < note.indexOf("schedule-1"));
  assert.doesNotMatch(note, /unknown|observed/);
});

test("an answer immediately after the first window is still in the excerpt", () => {
  save("meeting", "x".repeat(585) + " summit code is violet. " + "y".repeat(700));
  assert.match(recall("summit code"), /summit code is violet/);
});

test("direct user statements win ties and duplicate bodies get one slot", () => {
  save("stated", "Chai order is iced.", { provenance: "user-explicit" });
  save("guess", "Chai order is iced.");
  assert.equal(search("chai order")[0], "stated");
  const note = recall("chai order");
  assert.match(note, /stated: Chai order is iced. \[user-explicit\]/);
  assert.doesNotMatch(note, /guess/);
});

test("long notes and truncated tool results show the passage that answers the question", () => {
  for (let i = 0; i < 9; i++) save("long-" + i, "Introduction. ".repeat(540) + "The ferry departs from pier " + i + ".");
  const note = recall("ferry pier");
  assert.equal(note.match(/ferry departs/g).length, 3);
  assert.ok(note.length <= 1700);
  const { memories } = memorySearchTool({ query: "ferry pier", max_results: 9 });
  const previews = memories.filter(item => item.content_truncated);
  assert.ok(previews.length);
  for (const preview of previews) {
    assert.ok(preview.content.length <= 300);
    assert.match(preview.content, /ferry departs/);
    assert.ok(memorySearchTool({ name: preview.name }).memories[0].content.length > 7500);
  }
});

test("automatic snippets redact before cutting legacy text", () => {
  save("anchor", "An unrelated note.");
  writeFileSync(join(MEMORY_DIR, "legacy.md"), "The branch router password=unwanted-value");
  const note = recall("branch router");
  assert.match(note, /branch router password=<redacted>/);
  assert.doesNotMatch(note, /unwanted-value/);
});

test("learning sees matches past its summary limit and avoids exact repeats across slugs", () => {
  const memories = Array.from({ length: 120 }, (_, i) => record("old-" + i, "Other."));
  memories.push(record("zebra", "Cafe closes early."));
  const reviewedMemories = new Map();
  const digest = buildDigest({ userText: "When does the cafe close?" }, { memories, reviewedMemories });
  assert.match(digest, /- zebra /);
  assert.equal(digest.split("EXISTING MEMORIES:\n")[1].split("\n").length, 120);
  assert.equal(reviewedMemories.size, 120);
  assert.equal(reviewedMemories.get("zebra"), memoryRevision(memories.at(-1)));
  assert.ok(!digest.includes(reviewedMemories.get("zebra")));
  save("cafe", "Cafe closes early.", { description: "Hours" });
  const proposal = { action: "save_memory", memory: record("hours", "Cafe closes  early.", { description: "Hours" }) };
  for (const mode of ["suggest", "auto"]) assert.deepEqual(applyProposal(proposal, { mode }).reasons, ["memory_duplicate"]);
  for (const name of ["hours", "cafe"]) {
    const repeated = { ...proposal.memory, name, replaces: "cafe" };
    assert.deepEqual(applyProposal({ action: "save_memory", memory: repeated }, { mode: "auto" }).reasons, ["memory_duplicate"]);
  }
  proposal.memory.project = "other";
  assert.equal(applyProposal(proposal, { mode: "auto" }).status, "applied");
});

// A simulated clock makes short fixture notes exercise the same time
// slices as a full store, without depending on the speed of this machine.
function reviewFixture(t) {
  removeTreeSync(join(home, "data", "learning"));
  const scope = { project: "elsewhere" };
  const example = save("other-0", "Unrelated note.", scope);
  const template = readFileSync(example.path, "utf8");
  for (let i = 1; i < 120; i++) writeFileSync(join(MEMORY_DIR, `other-${i}.md`), template.replaceAll("other-0", "other-" + i));
  const last = save("zebra", "The cafe closes early.", { ...scope, description: "Cafe hours" });
  let clock = 0;
  t.mock.method(performance, "now", () => ++clock);
  const config = { minToolCalls: 1, mode: "suggest", dailyLimit: 20 };
  const learner = createLearner({ readConfig: () => config });
  let beats = 0, timer;
  function heartbeat() {
    beats++;
    timer = setImmediate(heartbeat);
  }
  timer = setImmediate(heartbeat);
  t.after(() => { clearImmediate(timer); learner.close(); });
  const start = (callModel, userText = "cafe close", options = {}) => learner.onRequestFinished({
    kind: "turn", outcome: "Finished", info: { userText, toolLog: [{ name: "read_file" }] }, callModel, ...options,
  });
  return { learner, start, last, config, beats: () => beats };
}

test("a large learning review prepares unnamed projects in slices and uses the latest 120 summaries and revisions", async t => {
  const off = save("disabled", "The cafe closes early.");
  await setMemoryRecall(off.name, memoryRevision(off), false);
  const { learner, start, last, beats } = reviewFixture(t);
  let prompt;
  const receipt = start(async text => {
    prompt = text;
    return { text: JSON.stringify({ action: "save_memory", memory: record(last.name, "Open until noon.",
      { replaces: last.name, project: last.project }) }) };
  });
  assert.equal(receipt.started, true);
  assert.ok(!prompt, "request completion must not rank the whole store synchronously");
  await new Promise(resolve => setImmediate(resolve));
  const edited = save(last.name, last.content, { description: "Updated cafe hours", project: last.project });
  await learner.idle();
  assert.ok(beats() > 3, "ranking continued to yield while preparing the edited project");
  const entries = prompt.split("EXISTING MEMORIES:\n")[1];
  assert.match(entries, /^- zebra \(fact\) \[project=elsewhere\]: Updated cafe hours/);
  assert.equal(entries.match(/^- /gm).length, 120);
  assert.doesNotMatch(entries, /disabled/);
  const [suggestion] = listSuggestions();
  assert.equal(suggestion.expectedMemoryRevision, memoryRevision(edited));
  assert.doesNotMatch(prompt, new RegExp(suggestion.expectedMemoryRevision));
  rejectSuggestion(suggestion.id);
});

test("a review cannot reuse a hidden name forgotten during memory preparation", async t => {
  const off = save("disabled", "The cafe closes early.");
  await setMemoryRecall(off.name, memoryRevision(off), false);
  const { learner, start, config } = reviewFixture(t);
  config.mode = "auto";
  let prompt, activity;
  const review = start(async text => {
    prompt = text;
    return { text: JSON.stringify({ action: "save_memory", memory: record(off.name, "Open until noon.") }) };
  }, "cafe close", { activity: text => { activity = text; } });
  assert.equal(review.started, true);
  assert.equal(prompt, undefined);
  deleteMemory(off.name);
  await learner.idle();
  assert.doesNotMatch(prompt, /disabled/);
  assert.match(activity, /rejected.*stale/);
  assert.ok(!listMemories().some(memory => memory.name === off.name));
  assert.deepEqual(listSuggestions(), []);
});

test("a sliced review fits the current serialized budget and rejects a later edit to a visible match", async t => {
  const { learner, start, last, beats } = reviewFixture(t);
  const skills = Array.from({ length: 70 }, (_, index) => ({
    name: "check-" + index, description: 'Check "queue" in C:\\office and "team" folders. '.repeat(5),
  }));
  let limit = 100_000, prompt;
  const activity = [];
  const review = start(async text => {
    prompt = text;
    save(last.name, "The cafe closes at five.", { description: "Edited after dispatch", project: last.project });
    return { text: JSON.stringify({ action: "save_memory", memory: record(last.name, "Open until noon.",
      { replaces: last.name, project: last.project }) }) };
  }, "cafe close", { skills, reviewBudget: () => limit, activity: text => activity.push(text) });
  assert.equal(review.started, true);
  await new Promise(resolve => setImmediate(resolve));
  limit = MIN_CONTEXT_CHARS;
  save(last.name, last.content, { description: "Edited during preparation", project: last.project });
  await learner.idle();
  assert.ok(beats() > 1);
  assert.ok(measureRequest([{ role: "user", content: prompt }]).chars <= limit);
  const entries = prompt.split("EXISTING MEMORIES:\n")[1].split("\n");
  assert.ok(entries.length > 0 && entries.length < 120);
  assert.match(entries[0], /^- zebra .*Edited during preparation$/);
  assert.equal(listMemories().find(memory => memory.name === last.name).description, "Edited after dispatch");
  assert.deepEqual(listSuggestions(), []);
  assert.match(activity[0], /stale/);
});

test("learning slices word-only and semantic work, ignoring literal matches in disabled and retired notes", async t => {
  const question = "When is the garbage collected?";
  const off = save("disabled", question);
  await setMemoryRecall(off.name, memoryRevision(off), false);
  save("retired", question);
  save("newer", "Another unrelated note.", { replaces: "retired" });
  const { learner, start, last, beats } = reviewFixture(t);
  save(last.name, "PRN038 uses violet toner.", { project: last.project });
  let prompt;
  const review = async text => { prompt = text; return { text: '{"action":"none"}' }; };
  start(review, "Find PRN038 toner");
  await learner.idle();
  const wordBeats = beats();
  assert.ok(wordBeats > 1);
  assert.match(prompt, /EXISTING MEMORIES:\n- zebra /);
  save(last.name, "Waste removal happens every Wednesday.", { project: last.project, description: "Trash pickup" });
  start(review, question);
  await learner.idle();
  assert.ok(beats() - wordBeats > wordBeats, "an excluded match must not suppress the vector preparation pass");
  assert.match(prompt, /EXISTING MEMORIES:\n- zebra .*Trash pickup/);
  assert.doesNotMatch(prompt, /^- (disabled|retired) /m);
});

test("a review rechecks permission after preparing memories and before calling the model", async t => {
  const { learner, start, config } = reviewFixture(t);
  let calls = 0, allowed = true;
  const review = async () => { calls++; return { text: '{"action":"none"}' }; };
  assert.equal(start(review, "cafe close", { canLearn: () => allowed }).started, true);
  allowed = false;
  await learner.idle();
  assert.equal(start(review).started, true);
  config.mode = "off";
  await learner.idle();
  assert.equal(calls, 0);
});

for (const change of ["cancel", "close", "off", "withdrawal"]) {
  test("a stopped preparation leaves the only review for the next task · " + change, async t => {
    const { learner, start, config } = reviewFixture(t);
    config.dailyLimit = 1;
    let calls = 0, allowed = true;
    const review = async () => { calls++; return { text: '{"action":"none"}' }; };
    assert.ok(start(review, "cafe close", { canLearn: () => allowed }).started);
    if (change === "cancel") learner.cancel();
    if (change === "close") learner.close();
    if (change === "off") config.mode = "off";
    if (change === "withdrawal") allowed = false;
    await learner.idle();
    assert.equal(calls, 0);
    assert.ok(reflectionSlotAvailable(1));
    config.mode = "suggest";
    const next = createLearner({ readConfig: () => config });
    t.after(() => next.close());
    assert.ok(next.onRequestFinished({ kind: "turn", outcome: "Finished",
      info: { userText: "cafe close", toolLog: [{ name: "read_file" }] }, callModel: review }).started);
    await next.idle();
    assert.equal(calls, 1);
    assert.equal(reflectionSlotAvailable(1), false);
  });
}

test("a second invalidated preparation defers a large review without ranking a cold list", async t => {
  const { learner, start, last, config } = reviewFixture(t);
  config.dailyLimit = 1;
  let changes = 0, queued = 0;
  start(async () => ({ text: '{"action":"none"}' }), "cafe close", {
    canLearn() {
      save(last.name, "Changed during slice " + ++changes, { project: last.project });
      return true;
    },
    withModel() { queued++; },
  });
  await learner.idle();
  assert.equal(changes, 2);
  assert.equal(queued, 0);
  assert.ok(reflectionSlotAvailable(1));
});

for (const change of ["forget", "disable", "edit", "lower budget", "off", "unchanged"]) {
  test("a large prepared review rechecks the queued request at dispatch · " + change, async t => {
    const { learner, start, last, config } = reviewFixture(t);
    config.dailyLimit = 1;
    let calls = 0, queued = 0, limit = 28_000, available, reachedSend;
    const skills = Array.from({ length: 72 }, (_, i) => ({ name: "queue-" + i, description: '"'.repeat(150) }));
    const withModel = async (_signal, send) => {
      queued++;
      available = reflectionSlotAvailable(1);
      if (change === "forget") deleteMemory(last.name);
      if (change === "disable") await setMemoryRecall(last.name, memoryRevision(last), false);
      if (change === "edit") writeFileSync(last.path, readFileSync(last.path, "utf8").replace("Cafe hours", "Updated times"));
      if (change === "lower budget") limit = MIN_CONTEXT_CHARS;
      if (change === "off") config.mode = "off";
      reachedSend = true;
      return send();
    };
    let sent;
    assert.ok(start(async prompt => {
      sent = prompt;
      calls++;
      return { text: '{"action":"none"}' };
    }, "cafe close", { withModel, skills, reviewBudget: () => limit }).started);
    await learner.idle();
    assert.equal(queued, 1);
    assert.equal(available, true);
    assert.equal(reachedSend, true);
    assert.equal(calls, change === "unchanged" ? 1 : 0);
    assert.equal(reflectionSlotAvailable(1), change !== "unchanged");
    if (sent) {
      assert.ok(measureRequest([{ role: "user", content: sent }]).chars > MIN_CONTEXT_CHARS);
      assert.match(sent, /Cafe hours/);
    }
  });
}

test("cancelling a learning review at its first preparation yield makes no model call", async t => {
  const { learner, start, config } = reviewFixture(t);
  config.curateWeekly = true;
  let calls = 0;
  const previous = lastCurated();
  const stop = setImmediate(() => learner.cancel());
  try {
    assert.equal(start(async () => { calls++; return { text: '{"action":"none"}' }; }).started, true);
    await learner.idle();
    assert.equal(calls, 0);
    assert.equal(lastCurated(), previous, "cancelling the review also stopped the follow-on curator");
    assert.equal(learner.state.running, null);
  } finally { clearImmediate(stop); }
});
