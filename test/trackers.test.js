// Local trackers share a bot's library, even when the two agents below
// have no conversation in common. No model, browser or real user's data.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs, { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const { home, workspace } = agentFixture("trackers");
const { CONFIG_PATH, CONFIG_DIR, BOTS_DIR, SENT_RESULT_CHARS } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { createBot, deleteBot } = await import("../src/bots.js");
const { readJobs, removeJob } = await import("../src/schedule.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { forBot } = await import("../src/desktop/data.js");
const { createTrackerLibrary } = await import("../src/desktop/trackers.js");
const { isPrivateConfigFile } = await import("../src/paths.js");
const { exportData, importData } = await import("../src/data-transfer.js");
const { exportTable, listTrackers, previewTracker, saveTracker, trackerPage, trackerGrid } = await import("../src/trackers/store.js");
const { default: feature } = await import("../src/features/trackers.js");
const { saveCsv } = await import("../src/trackers/csv.js");
const { boundToolResult } = await import("../src/tool-results.js");
const book = join(CONFIG_DIR, "trackers", "tables.json");

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig + "LEARNING=off\n");
});

async function chat(calls, { botId, confirm, ...dependencies } = {}) {
  const ui = approvingUi();
  if (confirm) ui.confirmTool = confirm;
  let step = 0;
  const agent = createAgent(ui, { ...dependencies, loadCustomTools: async () => [], executeLlmCall: async () => {
    const call = calls[step++];
    if (!call) return final();
    return finishReply({ role: "assistant", content: null, tool_calls: [{ id: "call-" + step, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }, "tool_calls");
  } });
  try {
    await agent.start();
    if (botId) agent.featureAction("bindBotChat", botId);
    await agent.submit("Review the inventory.");
    return agent.conversation.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
  } finally { await agent.quit(); }
}

const columns = ["Loan ID", "Item", "Team", "Units", "Status"].map(name => ({ name, type: name === "Units" ? "number" : "text" }));
const header = columns.map(column => column.name).join(",");
const inventory = [header, "A,Adapter,Field,10,On loan", "B,Adapter,Field,5,On loan", "C,Cable,Studio,30,Returned", ""].join("\n");
const blank = { name: "Loans", columns, operation_id: "blank" };
const onLoan = { filter: { column: "Status", value: "On loan" }, group_by: "Team", sum: "Units", max_items: 1 };
const returned = (tracker_id, row_id, operation_id = "return") => ({ tracker_id, action: "edit", row_id, version: 1, operation_id,
  changes: [{ column: "Status", value: "Returned" }] });
const add = (tracker_id, operation_id, value) => ({ tracker_id, operation_id, action: "add", changes: [{ column: "Item", value }] });
const undo = ({ tracker_id, revision }) => ({ action: "undo", tracker_id, revision, operation_id: "undo-" + revision });

function source(file, content = inventory) {
  const path = join(workspace, file);
  writeFileSync(path, content);
  const first = TOOL_REGISTRY.extract_document({ path });
  assert.equal(first.error, undefined);
  return { first, args: { ...blank, path, source_sha256: first.source_sha256 } };
}

const moduleUrl = name => JSON.stringify(new URL("../src/" + name, import.meta.url).href);
function reopen(query, folder = home, owner = null) {
  const code = `import { trackerPage } from ${moduleUrl("trackers/store.js")};
    import { withBotKnowledge } from ${moduleUrl("bot-knowledge.js")};
    console.log(JSON.stringify(withBotKnowledge(${JSON.stringify(owner)}, () => trackerPage(${JSON.stringify(query)}))))`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", code], {
    encoding: "utf8", env: { ...process.env, HOME: folder, USERPROFILE: folder },
  }));
}

async function saveFromAnotherProcess(request) {
  const code = `import { saveTracker } from ${moduleUrl("trackers/store.js")};
    console.log(JSON.stringify(await saveTracker(JSON.parse(process.argv[1]))))`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", code, JSON.stringify(request)]);
  return JSON.parse(stdout);
}

test("the bot reviews a CSV and counts two same-name loans across pages, then rejects a stale preview from another chat", async () => {
  const { args } = source("loans.csv");
  let preview;
  const [created] = await chat([["tracker_create", args]], { confirm: (tool, options) => {
    assert.deepEqual(listTrackers(), []);
    assert.equal(options.allowAlways, false);
    preview = tool;
    return true;
  } });
  assert.equal(created.error, undefined);
  assert.equal(created.row_count, 3);
  assert.match(preview.approval_text, /loans\.csv/);
  assert.match(preview.approval_text, /3 rows/);
  assert.match(preview.approval_text, /"Units" \(number\)/);
  assert.equal(preview.effect.kind, "change_tracker");
  const { tracker_id } = created;
  const query = { tracker_id, ...onLoan };
  const [list, grouped] = await chat([["tracker_read", {}], ["tracker_read", query]]);
  assert.equal(list.trackers[0].tracker_id, tracker_id);
  assert.deepEqual(grouped.items, [{ value: "Field", count: 2, sum: "15" }]);
  for (const start of [1, 2]) {
    const page = trackerGrid({ ...query, start });
    assert.deepEqual(page.filter, onLoan.filter);
    assert.deepEqual(page.rows, [{ row_id: start, version: 1, cells: inventory.split("\n")[start].split(",") }]);
    assert.deepEqual(page.groups, grouped.items);
    assert.equal(page.row_count, 2);
    assert.equal(page.total_rows, 3);
    assert.equal(page.sum, "15");
  }
  const proposed = returned(tracker_id, 2, "stale");
  const success = returned(tracker_id, 2);
  let receipt;
  const [stale, fresh] = await chat([["tracker_change", proposed], ["tracker_read", query]], { confirm: async tool => {
    assert.match(tool.approval_text, /row #2/i);
    assert.match(tool.approval_text, /"B".*"Adapter"/);
    assert.match(tool.approval_text, /"On loan" → "Returned"/);
    [receipt] = await chat([["tracker_change", success]]);
    return true;
  } });
  assert.equal(receipt.version, 2);
  assert.equal(stale.conflict, true);
  assert.equal(stale.not_executed, true);
  assert.match(stale.error, /Refresh/);
  assert.deepEqual(fresh.items, [{ value: "Field", count: 1, sum: "10" }]);
  assert.equal(trackerGrid({ ...query, start: 2 }).start, 1);
  const [repeat] = await chat([["tracker_change", success]]);
  assert.deepEqual(repeat, receipt);
  const [restored] = await chat([["tracker_change", undo(receipt)]]);
  assert.equal(restored.version, 3);
  assert.equal(trackerPage({ tracker_id }).undo, null);
  const { tool_group_loaded, ...saved } = receipt;
  assert.deepEqual(await saveFromAnotherProcess(success), saved);
  assert.throws(() => previewTracker(proposed), /Conflict/);
  assert.equal(reopen(query).sum, "15");
  assert.equal(readFileSync(args.path, "utf8"), inventory);
  assert.deepEqual(readJobs(), []);
});

test("concurrent processes retry identical adds and undos without duplicates or recycled row IDs", async () => {
  const { tracker_id } = await saveTracker({ ...blank, action: "create" });
  const first = add(tracker_id, "one", "Cable");
  const [a, b] = await Promise.all([saveFromAnotherProcess(first), saveFromAnotherProcess(first)]);
  assert.deepEqual(a, b);
  assert.equal(reopen({ tracker_id }).row_count, 1);
  await assert.rejects(saveTracker(add(tracker_id, "one", "Adapter")), /already used/);
  const [removed, repeat] = await Promise.all([saveFromAnotherProcess(undo(a)), saveFromAnotherProcess(undo(a))]);
  assert.deepEqual(repeat, removed);
  assert.equal(removed.row_count, 0);
  assert.equal((await saveTracker(add(tracker_id, "two", "Adapter"))).row_id, 2);
  await assert.rejects(saveTracker({ ...undo(a), operation_id: "different" }), /Conflict/);
  assert.deepEqual(await saveTracker(first), a);
  assert.equal(trackerPage({ tracker_id }).row_count, 1);
});

test("two sliced ticket rows are each one loan across import, model reads and a restart after the later return", async () => {
  // Adapt the exact wide rows from document-paging.test.js. Neither
  // extract_document's empty first items list nor an item slice is a row.
  const rows = Array.from({ length: 60 }, (_, index) => {
    const id = "T-" + (index + 1);
    const length = index === 0 ? 6700 : index === 40 ? 7900 : 0;
    const data = length ? Array.from("abcdefg", letter => letter.repeat(length))
      : ["Summary " + (index + 1), "Detail " + (index + 1) + " " + "d".repeat(200), "", "opened", "none", "ok", "sent"];
    return [id, ...data, length ? "Field" : "Studio", "On loan"];
  });
  const labels = ["Ticket", "Summary", "Detail", "Owner", "State", "Tags", "Health", "Result", "Team", "Status"];
  const { first, args } = source("tickets.csv", [labels, ...rows].map(row => row.join(",")).join("\n"));
  assert.deepEqual(first.items, []);
  assert.equal(first.next_start, 1);
  const later = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 41 });
  assert.equal(later.next_start, 41);
  const [created] = await chat([["tracker_create", { ...args, columns: labels.map(name => ({ name, type: "text" })) }]]);
  assert.equal(created.error, undefined);
  const { tracker_id } = created;
  const query = { tracker_id, filter: onLoan.filter, group_by: "Team" };
  assert.deepEqual(trackerPage(query).items, [{ value: "Field", count: 2 }, { value: "Studio", count: 58 }]);
  const found = [];
  let start = 1, offset = 0, slice = "";
  for (let pageNo = 0; pageNo < 100; pageNo++) {
    const page = boundToolResult(trackerPage({ tracker_id, start, offset, revision: created.revision }), SENT_RESULT_CHARS);
    assert.equal(page.truncated, undefined);
    assert.equal(page.row_count, 60);
    if (page.item_json !== undefined) {
      assert.equal(page.item_offset, slice.length);
      slice += page.item_json;
      if (!page.next_offset) { found.push(JSON.parse(slice)); slice = ""; }
    } else found.push(...page.items);
    if (!page.has_more) break;
    start = page.next_start;
    offset = page.next_offset ?? 0;
  }
  assert.equal(new Set(found.map(row => row.row_id)).size, 60);
  assert.deepEqual(found.map(row => row.cells), rows);
  const ticket = found.find(row => row.cells[0] === "T-41");
  await saveTracker(returned(tracker_id, ticket.row_id));
  unlinkSync(args.path);
  assert.deepEqual(reopen(query).items, [{ value: "Field", count: 1 }, { value: "Studio", count: 58 }]);
});

test("700 rows give complete counts and exact decimal totals on every page of groups", async () => {
  const lines = Array.from({ length: 700 }, (_, i) => [i, "Kit", "Team-" + (i % 35), i < 350 ? "0.10" : "0.2", "On loan"].join(","));
  const { args } = source("many.csv", [header, ...lines].join("\n"));
  const { tracker_id } = await saveTracker({ action: "create", ...args });
  const query = { ...onLoan, tracker_id, max_items: 10 };
  const groups = [];
  for (const start of [1, 11, 21, 31]) {
    const page = trackerPage({ ...query, start });
    assert.equal(page.row_count, 700);
    assert.equal(page.sum, "105");
    assert.equal(page.group_count, 35);
    groups.push(...page.items);
  }
  assert.deepEqual(groups, Array.from({ length: 35 }, (_, i) => ({ value: "Team-" + i, count: 20, sum: "3" })));
  assert.deepEqual(trackerGrid({ ...query, start: 691, group_start: 26 }).groups, groups.slice(25));
  assert.equal(trackerPage({ tracker_id, start: 700, max_items: 1, sum: "Units" }).sum, "105");
  assert.equal(trackerPage({ tracker_id, filter: { column: "Units", value: "0.1000" } }).row_count, 350);
  const empty = trackerPage({ ...query, filter: { column: "Team", value: "Absent" } });
  assert.equal(empty.sum, "0");
  assert.equal(empty.row_count, 0);
  assert.equal(empty.total_rows, 700);
  assert.deepEqual(empty.items, []);
});

test("a bot can only open its own trackers, even with the same name, a copied id or a stale CSV review", async () => {
  const a = createBot({ name: "Stock", mission: "Manage loans." });
  const b = createBot({ name: "Events", mission: "Manage events." });
  const jobs = readJobs();
  const { args } = source("owner.csv");
  const library = createTrackerLibrary({ chooseCsv: async () => args.path });
  const open = forBot(library.choose), create = forBot(library.create);
  const review = await open(a.id);
  assert.equal(review.count, 3);
  assert.equal(review.path, undefined);
  assert.deepEqual(review.sample.map(row => row[0]), ["A", "B", "C"]);
  const request = { ...blank, review_id: review.review_id };
  await assert.rejects(create(b.id, request), /Review the CSV/);
  await assert.rejects(create(null, request), /Review the CSV/);
  await assert.rejects(create(a.id, args), /Invalid tracker fields/);
  const first = await create(a.id, request);
  assert.deepEqual(await create(a.id, request), first);
  await assert.rejects(create(a.id, { ...request, name: "Another" }), /receipt/);
  const [other] = await chat([["tracker_create", blank]], { botId: b.id });
  assert.equal(other.row_count, 0);
  assert.notEqual(first.tracker_id, other.tracker_id);
  assert.deepEqual(listTrackers(), []);
  const tracker_id = first.tracker_id;
  const [mine] = await chat([["tracker_read", { tracker_id, ...onLoan }]], { botId: a.id });
  assert.equal(mine.sum, "15");
  const [theirs, wrongId, wrongWrite] = await chat([["tracker_read", {}], ["tracker_read", { tracker_id }],
    ["tracker_change", returned(tracker_id, 2)]], { botId: b.id });
  assert.deepEqual(theirs.trackers.map(table => table.tracker_id), [other.tracker_id]);
  for (const result of [wrongId, wrongWrite]) assert.match(result.error, /unavailable for this bot/);
  assert.throws(() => forBot(library.read)(b.id, { tracker_id }), /unavailable/);
  await assert.rejects(forBot(library.exportCsv)(b.id, tracker_id, 1), /unavailable/);
  assert.throws(() => forBot(library.list)(undefined), /unavailable/);
  assert.deepEqual(readJobs(), jobs);
  const path = join(BOTS_DIR, a.id, "trackers", "tables.json");
  assert.equal(isPrivateConfigFile(path), true);
  await withBotKnowledge(a.id, async () => {
    const proposal = returned(tracker_id, 1);
    previewTracker(proposal);
    deleteBot(a.id);
    await assert.rejects(saveTracker(proposal), /unavailable/);
    assert.equal(existsSync(path), false);
  });
  assert.equal(forBot(library.list)(b.id).length, 1);
});

test("a declined, changed, cancelled or unattended request cannot create a tracker", async () => {
  const { args } = source("changed.csv");
  const [unattended] = await chat([["tracker_create", args]], { headless: true, confirm: () => assert.fail("asked an unattended run") });
  assert.equal(unattended.not_executed, true);
  const [declined] = await chat([["tracker_create", args]], { confirm: () => false });
  assert.equal(declined.not_executed, true);
  const [changed] = await chat([["tracker_create", args]], { confirm: () => {
    writeFileSync(args.path, inventory.replace("Field", "Studio"));
    return true;
  } });
  assert.equal(changed.not_executed, true);
  assert.match(changed.error, /CSV changed/);
  const create = feature.definitions.find(definition => definition.function.name === "tracker_create");
  const write = feature.handlers.tracker_create;
  const context = { headless: () => false };
  assert.equal((await write(blank, context)).not_executed, true);
  for (const extra of [{ headless: () => true }, { scheduled: true }, { subagent: true }]) {
    create.approvalDetail(blank, context);
    assert.equal((await write(blank, { ...context, ...extra })).not_executed, true);
  }
  const altered = { ...blank };
  create.approvalDetail(altered, context);
  altered.name = "Changed";
  assert.equal((await write(altered, context)).not_executed, true);
  const controller = new AbortController();
  create.approvalDetail(blank, { signal: controller.signal });
  controller.abort();
  await assert.rejects(write(blank, { ...context, signal: controller.signal }), /aborted/i);
  assert.deepEqual(listTrackers(), []);
  assert.equal(existsSync(book), false);
});

test("a file picker cannot outlive the owner or authorize two imports from one review", async () => {
  const bot = createBot({ name: "Clerk", mission: "Manage records." });
  const { args } = source("review.csv");
  const output = join(workspace, "removed.csv");
  const library = createTrackerLibrary({
    chooseCsv: async () => args.path,
    chooseExport: async () => {
      // The profile disappears before its directory can be cleaned up.
      removeJob(bot.id);
      return output;
    },
  });
  const { review_id } = await forBot(library.choose)(bot.id);
  const importAs = name => forBot(library.create)(bot.id, { ...blank, review_id, name });
  const [first, second] = await Promise.allSettled([importAs("First"), importAs("Second")]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  assert.deepEqual(forBot(library.list)(bot.id).map(item => item.name), ["First"]);
  await assert.rejects(forBot(library.exportCsv)(bot.id, first.value.tracker_id, 1), /unavailable/);
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(join(BOTS_DIR, bot.id, "trackers", "tables.json")), true);
});

test("a setup transfer retains independent tracker libraries and their histories", async () => {
  const bot = createBot({ name: "Loan clerk", mission: "Keep inventory." });
  const make = async value => {
    const { tracker_id } = await saveTracker({ ...blank, action: "create" });
    await saveTracker(add(tracker_id, "one", value));
    return { tracker_id };
  };
  const main = await make("Local record");
  const specialist = await withBotKnowledge(bot.id, () => make("Specialist record"));
  const destination = join(workspace, "destination");
  mkdirSync(destination);
  const { folder } = exportData(join(workspace, "transfer"), { home });
  const { imported } = importData(folder, { home: destination });
  assert.ok(imported.some(category => category.id === "trackers"));
  assert.ok(imported.some(category => category.id === "bots"));
  const first = reopen(main, destination);
  assert.equal(first.items[0].cells[1], "Local record");
  assert.deepEqual(first.undo, { row_id: 1, action: "add" });
  assert.equal(reopen(specialist, destination, bot.id).items[0].cells[1], "Specialist record");
});

test("export reviews the whole revision, leaves original bytes alone and preserves a competing writer", async t => {
  const { args } = source("keep.csv");
  const { tracker_id, revision } = await saveTracker({ ...args, action: "create" });
  const output_path = join(workspace, "approved.csv");
  const fields = { tracker_id, revision, output_path };
  const [denied] = await chat([["tracker_export", fields]], { confirm: () => false });
  assert.equal(denied.not_executed, true);
  assert.equal(existsSync(output_path), false);
  const [appeared] = await chat([["tracker_export", fields]], { confirm: tool => {
    assert.ok(tool.approval_text.includes(output_path.replaceAll("\\", "\\\\")));
    assert.match(tool.approval_text, /all 3 rows/);
    writeFileSync(output_path, "a different writer");
    return true;
  } });
  assert.equal(appeared.not_executed, true);
  assert.match(appeared.error, /already exists/);
  assert.equal(readFileSync(output_path, "utf8"), "a different writer");

  const target = join(workspace, "concurrent.csv");
  const request = { ...fields, output_path: target };
  const exportTool = feature.definitions.find(definition => definition.function.name === "tracker_export");
  const context = { headless: () => false };
  exportTool.approvalDetail(request, context);
  const conflict = t.mock.method(fs, "linkSync", () => {
    writeFileSync(target, "another writer");
    throw Object.assign(new Error("Exists"), { code: "EEXIST" });
  });
  syncBuiltinESMExports();
  let result;
  try { result = await feature.handlers.tracker_export(request, context); }
  finally { conflict.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(result.not_executed, true);
  assert.match(result.error, /appeared/);
  assert.equal(readFileSync(target, "utf8"), "another writer");
  assert.ok(!readdirSync(workspace).some(file => file.endsWith(".tmp")));

  const fresh = join(workspace, "fresh.csv");
  const write = ["tracker_export", { ...fields, output_path: fresh }];
  const [outdated] = await chat([write], { confirm: async () => {
    await saveTracker(returned(tracker_id, 2));
    return true;
  } });
  assert.equal(outdated.conflict, true);
  assert.equal(existsSync(fresh), false);
  const [saved] = await chat([["tracker_export", { ...write[1], revision: 2 }]]);
  assert.equal(saved.row_count, 3);
  assert.equal(saved.path, fresh);
  assert.equal(readFileSync(fresh, "utf8").replaceAll("\r\n", "\n"), inventory.replace("5,On loan", "5,Returned"));
  assert.equal(readFileSync(args.path, "utf8"), inventory);
  const table = exportTable(tracker_id, 2);
  await assert.rejects(saveCsv(table, fresh), /already exists/);
  await assert.rejects(saveCsv(table, join(workspace, "gone", "x.csv")), /existing folder/);
  await assert.rejects(saveCsv(table, join(CONFIG_DIR, "trackers", "new.csv")), /private/);
  await assert.rejects(saveCsv(table, join(workspace, "new.txt")), /\.csv/);
  unlinkSync(args.path);
  await assert.rejects(saveCsv(table, args.path), /original CSV/);
  assert.equal(existsSync(args.path), false);
});

test("new CSV quotes multiline text and guards formula markers while preserving signed decimals", async () => {
  const { tracker_id } = await saveTracker({ ...blank, action: "create" });
  const changes = ["0007", 'First, "Kit"\nSecond', " =1+1", "-2.50", "@sample"]
    .map((value, i) => ({ column: columns[i].name, value }));
  const row = await saveTracker({ tracker_id, operation_id: "add1", action: "add", changes });
  const result = await saveCsv(exportTable(tracker_id, row.revision), join(workspace, "formatted.csv"));
  const doc = TOOL_REGISTRY.extract_document({ path: result.path });
  assert.deepEqual(doc.items[0].cells, ["0007", 'First, "Kit"\nSecond', "' =1+1", "-2.50", "'@sample"]);
  assert.equal(trackerPage({ tracker_id, sum: "Units" }).sum, "-2.5");
});

test("blank and CSV input is validated as a whole before a review or write", async () => {
  const template = { ...blank, action: "create" };
  for (const fields of [
    { name: " " }, { name: "tab\tname" }, { owner: "injected" }, { operation_id: "" },
    { columns: [] }, { columns: [...columns, { name: "team", type: "text" }] },
    { columns: [{ name: "What", type: "boolean" }] }, { columns: [{ name: "API_Key", type: "text" }] },
    { columns: [{ name: "Access_Token", type: "text" }] }, { path: "unreviewed.csv" },
  ]) await assert.rejects(saveTracker({ ...template, ...fields }));
  const { args } = source("malformed.csv");
  await assert.rejects(saveTracker({ ...args, action: "create", columns: columns.toReversed() }), /original order/);
  const tooMany = source("incomplete.csv", "Name\n" + "Kit\n".repeat(10_001));
  assert.equal(tooMany.first.complete, false);
  await assert.rejects(saveTracker({ ...tooMany.args, action: "create", columns: [{ name: "Name", type: "text" }] }), /complete CSV/);
  const invalid = source("bad-count.csv", inventory.replace("Studio,30", "Studio,30a"));
  const [refused] = await chat([["tracker_create", invalid.args]], { confirm: () => assert.fail("invalid CSV reached approval") });
  assert.match(refused.error, /Row 3, Units/);
  const review = createTrackerLibrary({ chooseCsv: async () => args.path });
  const { review_id } = await review.choose();
  writeFileSync(args.path, inventory.replace("On loan", "Returned"));
  await assert.rejects(review.create({ ...blank, review_id }), /CSV changed/);
  assert.throws(() => review.change({ ...blank, action: "create" }), /Invalid row change/);
  assert.deepEqual(listTrackers(), []);
  assert.equal(existsSync(book), false);

  const { tracker_id } = await saveTracker({ ...template, columns: [...columns, { name: "Due", type: "date" }] });
  const row = add(tracker_id, "invalid", "Example");
  for (const [column, value] of [["No such field", "X"], ["Units", NaN], ["Units", 3], ["Units", "1.2.3"], ["Units", "1e3"],
    ["Units", "0.1234567891"], ["Due", "2025-02-29"], ["Due", "2026-04-31"], ["Due", "June"],
    ["Item", "\u0000"], ["Item", "sk-" + "a".repeat(200)], ["Item", "password=fixture-value"], ["Item", "x".repeat(8001)]]) {
    await assert.rejects(saveTracker({ ...row, changes: [{ column, value }] }));
  }
  await assert.rejects(saveTracker({ ...row, changes: [...row.changes, ...row.changes] }), /once/);
  await assert.rejects(saveTracker({ ...row, revision: 1 }), /Invalid tracker fields/);
  await assert.rejects(saveTracker({ ...row, action: "edit" }), /row_id and version/);
  assert.equal(trackerPage({ tracker_id }).row_count, 0);
  const saved = await saveTracker({ ...row, changes: [{ column: "Due", value: "2028-02-29" }, { column: "Units", value: "0.000000001" }] });
  assert.equal(saved.version, 1);
  assert.equal(trackerPage({ tracker_id, sum: "Units" }).sum, "0.000000001");
  for (const query of [{ max_items: 26 }, { offset: -1 }, { filter: { column: "Due", value: "tomorrow" } },
    { group_by: "Unknown" }, { sum: "Item" }, { start: 10 }, { botId: null }]) assert.throws(() => trackerPage({ tracker_id, ...query }));
  assert.throws(() => trackerPage({ tracker_id, revision: 1 }), /changed between pages/);
  assert.throws(() => trackerGrid({ tracker_id, offset: 0 }), /Invalid tracker fields/);
});

test("the private store preserves forward fields, rejects links and restores a malformed file from backup", async () => {
  const { tracker_id } = await saveTracker({ ...blank, action: "create" });
  const original = JSON.parse(readFileSync(book, "utf8"));
  writeFileSync(book, JSON.stringify({ ...original, later: { keep: 1 } }));
  await saveTracker(add(tracker_id, "private", "Loan item"));
  const persisted = JSON.parse(readFileSync(book, "utf8"));
  assert.deepEqual(persisted.later, { keep: 1 });
  for (const path of [book, book + ".bak"]) assert.equal(isPrivateConfigFile(path), true);
  const damaged = structuredClone(persisted);
  damaged.tables[0].rows.push(damaged.tables[0].rows[0]);
  writeFileSync(book, JSON.stringify(damaged));
  assert.equal(trackerPage({ tracker_id }).row_count, 1);
  assert.ok(readdirSync(join(CONFIG_DIR, "trackers")).some(name => name.startsWith("tables.json.unreadable-")));
  writeFileSync(book, JSON.stringify({ ...persisted, owner: "00000000" }));
  assert.throws(listTrackers, /another bot/);
  writeFileSync(book, JSON.stringify(persisted));
  const alias = join(workspace, "alias.csv");
  linkSync(book, alias);
  assert.equal(isPrivateConfigFile(alias), true);
  assert.throws(listTrackers, /regular library file/);
  unlinkSync(alias);
  const link = join(workspace, "linked-folder");
  const target = join(workspace, "true-folder");
  mkdirSync(target);
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(saveCsv(exportTable(tracker_id, 2), join(link, "file.csv")), /symbolic link/);
  assert.equal(existsSync(join(target, "file.csv")), false);
});

test("receipts stay bounded in a tracker in daily use, and recent and creating requests can still be repeated", async () => {
  const a = createBot({ name: "Inventory", mission: "Count loans." });
  const save = forBot(args => saveTracker(args));
  const created = await save(a.id, { action: "create", ...blank });
  const { tracker_id } = created;
  const added = await save(a.id, { action: "add", operation_id: "add", tracker_id, changes: [{ column: "Item", value: "Adapter" }, { column: "Units", value: "0" }] });
  const edit = version => ({ action: "edit", operation_id: "edit-" + version, tracker_id, row_id: added.row_id, version, changes: [{ column: "Units", value: String(version) }] });
  // A file from before the limit holds more. The next change trims it.
  const path = join(BOTS_DIR, a.id, "trackers", "tables.json");
  await save(a.id, edit(1));
  const old = JSON.parse(readFileSync(path, "utf8"));
  const [table] = old.tables;
  const last = table.receipts.pop();
  for (let i = 0; i < 3_000; i++) table.receipts.push({ ...last, key: i.toString(16).padStart(64, "0") });
  table.receipts.push(last);
  writeFileSync(path, JSON.stringify(old) + "\n");
  let latest;
  for (let version = 2; version <= 12; version++) latest = await save(a.id, edit(version));
  const { receipts, rows, undo } = JSON.parse(readFileSync(path, "utf8")).tables[0];
  assert.equal(receipts.length, 200);
  assert.deepEqual([receipts[0].action, rows[0].version, undo.length], ["create", 13, 13]);
  assert.deepEqual(await save(a.id, edit(12)), latest);
  assert.deepEqual(await save(a.id, { action: "create", ...blank }), created);
  // A forgotten edit still cannot run twice: its row has another version.
  await assert.rejects(save(a.id, { ...edit(1), operation_id: "forgotten" }), /row changed/);
});
