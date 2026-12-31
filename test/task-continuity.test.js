// Offline fixtures exercise the real scheduler and the same history lock
// used by the desktop. Only the model and notification sender are scripted.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("task-continuity");
const { CONFIG_DIR, SCHEDULE_PATH } = await import("../src/constants.js");
const { runJobHere, startScheduler } = await import("../src/scheduler.js");
const { addJob, updateJob, updateJobs, findJob, readJobs, queueJobRun, removeJob, listScheduledTasksTool } = await import("../src/schedule.js");
const { MAX_BOTS } = await import("../src/bot-tasks.js");
const { createBotFromDesktop } = await import("../src/desktop/bots-data.js");
const { taskSpecialistDraft } = await import("../src/desktop/renderer/schedule-view.js");
const { taskContext, taskHistory, resetTaskHistory, saveTaskRun } = await import("../src/task-continuity.js");
const { fingerprint, observeTask } = await import("../src/task-observations.js");
const { figma, monday } = await import("../src/apps/services-projects.js");
const { listRuns } = await import("../src/run-records.js");
const { createAgent } = await import("../src/agent.js");
const { createBot, updateBot, readNotebook, writeNotebook, botRunPrompt } = await import("../src/bots.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { listSuggestions } = await import("../src/learning/state.js");
const { listMemories } = await import("../src/memory.js");
const { saveConfig } = await import("../src/config.js");
const { finishReply } = await import("../src/api.js");
const { final, recordingProvider } = await import("./helpers/model-replies.js");
const data = await import("../src/desktop/data.js");
const { installAutomationHandlers } = await import("../src/desktop/automation-handlers.js");

beforeEach(() => removeTree(CONFIG_DIR));
const fields = { name: "Check deliveries", prompt: "Check the deliveries file.", schedule: "every 2h", workspace };
const create = extras => addJob({ ...fields, ...extras });
let call = 0;
const step = (name, args) => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id: "step-" + ++call, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const note = text => step("task_notes", { action: "add", text });
const read = () => step("read_file", { path: "deliveries.txt" });
function realRun(job, api, notices = []) {
  return runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...options, executeLlmCall: api, loadCustomTools: async () => [] }),
    notify: async notice => { notices.push(notice); },
  });
}

const file = (revision = "first", extra = {}, path = "deliveries.txt") =>
  [{ name: "read_file", args: { path } }, { content: "private fixture body", revision, ...extra }];
const app = (items, extra) => [{ name: "app_read", args: { app: "google", action: "gmail_search", query: "private fixture search" } },
  { app: "google", action: "gmail_search", data: { items }, ...extra }];

function simulate(job, { steps = [file()], reply = "Checked deliveries.", outcome = "Finished", notes = [], during,
  notifications, errors, taskEvidence } = {}) {
  return runJobHere(job.id, {
    createAgent: ui => ({
      approvalMode: "auto", start: async () => {}, quit: async () => {}, setDirectory() {},
      async submit(prompt) {
        for (const [tool, result] of steps) {
          ui.toolFinished(tool, tool.name === "app_read" ? { checked_at: new Date().toISOString(), ...result } : result);
        }
        await during?.(prompt);
        ui.message("GIZMO", reply);
        for (const error of errors ?? []) ui.message("ERROR", error);
        ui.endRun(outcome);
      },
      sessionSnapshot: () => ({ messages: [{ role: "user", content: "Fixture check" }], taskNotes: notes.map(text => ({ text })), taskEvidence }),
    }),
    notify: notifications && (async value => { notifications.push(value); }),
  });
}

for (const [before, after, expected] of [
  ["suggest", "auto", "notebook_suggested"], ["auto", "suggest", "notebook_suggested"],
  ["auto", "off", "notebook_unchanged"], ["off", "auto", "notebook_unchanged"], ["auto", "auto", "notebook_saved"],
]) {
  test(`a scheduled preference follows ${before} to ${after} without moving progress into a notebook (#1346)`, async () => {
    saveConfig({ LEARNING: before });
    const bot = createBot({ name: "Dispatch", mission: "Review deliveries.", schedule: "every 4h" });
    const job = create({ botId: bot.id });
    writeFileSync(join(workspace, "deliveries.txt"), "Verified once.");
    const lesson = "List completed deliveries last.";
    const marker = "Marker: delivery-34";
    const run = recordingProvider(read(), note(marker), step("bot_notebook", { id: bot.id, notebook: "- " + marker }),
      step("bot_notebook", { id: bot.id, notebook: lesson }), final("Checked the delivery list."));
    const result = await realRun(job, async (...args) => {
      if (!run.sent.length) saveConfig({ LEARNING: after });
      return run.api(...args);
    });
    assert.equal(result.outcome, "Finished", JSON.stringify(result));
    const replies = run.sent.at(-1).messages.filter(item => item.role === "tool").map(item => JSON.parse(item.content));
    assert.match(replies.at(-2).note, /task_notes/);
    assert.equal(replies.at(-1).action, expected);
    assert.deepEqual(taskHistory(job.id).markers, ["delivery-34"]);
    assert.equal(readNotebook(bot.id), expected === "notebook_saved" ? lesson : "");
    assert.deepEqual(listSuggestions(), []);
    assert.deepEqual(withBotKnowledge(bot.id, listMemories), []);
    const queue = withBotKnowledge(bot.id, listSuggestions);
    assert.deepEqual(queue.map(item => item.notebook), expected === "notebook_suggested" ? [lesson] : []);
  });
}

for (const mode of ["auto", "suggest"]) {
  test(`an edited job cannot teach its bot from a late ${mode} response (#1346)`, async () => {
    saveConfig({ LEARNING: mode });
    const bot = createBot({ name: "Dispatch", mission: "Review deliveries.", schedule: "every 4h" });
    const job = create({ botId: bot.id });
    const run = recordingProvider(
      step("bot_notebook", { id: bot.id, notebook: "Always list completed deliveries last." }),
      step("memory_save", { name: "sorting", description: "Delivery order", type: "preference", content: "Completed deliveries last." }),
      final("No current delivery list."));
    await realRun(job, async (...args) => {
      if (!run.sent.length) updateJob(job.id, { prompt: "Review returns instead." });
      return run.api(...args);
    });
    assert.equal(findJob(job.id).prompt, "Review returns instead.");
    const replies = run.sent.at(-1).messages.filter(item => item.role === "tool").map(item => JSON.parse(item.content));
    assert.deepEqual(replies.map(item => item.action), ["notebook_unchanged", "memory_unchanged"]);
    assert.equal(readNotebook(bot.id), "");
    assert.deepEqual(withBotKnowledge(bot.id, listMemories), []);
    assert.deepEqual(withBotKnowledge(bot.id, listSuggestions), []);
  });
}

test("each task and its specialist's mission keep separate progress with learning off (#1346)", async () => {
  saveConfig({ LEARNING: "off" });
  const bot = createBot({ name: "Dispatch", mission: "Review deliveries.", schedule: "every 4h" });
  writeNotebook(bot.id, "Check the loading bay.");
  const one = create({ botId: bot.id }), two = create({ botId: bot.id, name: "Second task" });
  assert.equal(findJob(one.id).ownerBotId, bot.id);
  assert.equal(findJob(two.id).ownerBotId, bot.id);
  writeFileSync(join(workspace, "deliveries.txt"), "Checked at the warehouse");
  for (const [job, tag] of [[one, "dock-one"], [bot, "dock-main"], [two, "dock-two"]]) {
    const run = recordingProvider(read(), note("Marker: " + tag), final("Found " + tag));
    const result = await realRun(job, run.api);
    assert.equal(result.outcome, "Finished", JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(run.sent[0].messages), /dock-(?:one|two|main)/);
    assert.deepEqual(taskHistory(job.id).markers, [tag]);
    assert.equal(readNotebook(bot.id), "Check the loading bay.");
    assert.deepEqual(withBotKnowledge(bot.id, listSuggestions), []);
  }
  const next = recordingProvider(read(), final("Verified again."));
  await realRun(bot, next.api);
  const prompt = JSON.stringify(next.sent[0].messages);
  assert.match(prompt, /dock-main/);
  assert.doesNotMatch(prompt, /dock-one|dock-two/);
  assert.doesNotMatch(botRunPrompt(findJob(bot.id)), /dock-one|dock-two/);
  updateBot(bot.id, { mission: "Review returns." });
  updateBot(bot.id, { mission: bot.prompt });
  assert.equal(taskHistory(bot.id).revision, null);
  assert.deepEqual(taskHistory(one.id).markers, ["dock-one"]);
});

test("verified notes and price comparisons survive a fresh process and creating a separate specialist", async () => {
  const job = create({ name: "Delivery price", prompt: "Check the delivery price in deliveries.txt.", notificationMode: "changes", approvalMode: "ask" });
  const notifications = [];
  const price = amount => writeFileSync(join(workspace, "deliveries.txt"), "fixture body must stay out of history\nPrice $" + amount);
  price(40);
  const first = recordingProvider(read(), note("Processed: delivery-101"), note("Observation: Received at dock 3"),
    note("Marker: row 101"), final("Delivery received."));
  const result = await realRun(job, first.api, notifications);
  assert.equal(result.outcome, "Finished", JSON.stringify(result));
  assert.equal(notifications.length, 0);
  assert.ok(result.runRecord);
  assert.equal(result.notice, undefined);
  const initial = taskHistory(job.id);
  assert.deepEqual(initial.processed, ["delivery-101"]);
  assert.deepEqual(initial.observations, ["Received at dock 3"]);
  assert.deepEqual(initial.markers, ["row 101"]);
  assert.deepEqual(initial.verified.checks, ["File"]);
  assert.doesNotMatch(readFileSync(SCHEDULE_PATH, "utf8"), /fixture body must stay out/i);
  const guard = new URL("./helpers/machine-guard.js", import.meta.url).href;
  const module = new URL("../src/task-continuity.js", import.meta.url).href;
  const cold = spawnSync(process.execPath, ["--import=" + guard, "--input-type=module", "-e",
    "import { taskHistory } from '" + module + "'; console.log(JSON.stringify(taskHistory('" + job.id + "')));"], { encoding: "utf8" });
  assert.equal(cold.status, 0, cold.stderr);
  assert.deepEqual(JSON.parse(cold.stdout), initial);
  const before = findJob(job.id);
  const reports = listRuns(job.id);
  assert.equal(before.approval_mode, "ask");
  assert.equal(before.notification_mode, "changes");
  assert.ok(before.next_run_at);
  const draft = taskSpecialistDraft(data.scheduleView().jobs[0], {
    name: "Delivery analyst", instructions: "Review delivery prices on request.", notificationMode: "always", approvalMode: "auto",
  });
  const { created } = await createBotFromDesktop({ name: draft.name, mission: draft.instructions, schedule: null, firstTask: null, workMode: "manual" }, workspace);
  assert.notEqual(created, job.id);
  assert.deepEqual(findJob(job.id), before);
  assert.deepEqual(taskHistory(job.id), initial);
  assert.deepEqual(listRuns(job.id), reports);
  const specialist = findJob(created);
  assert.deepEqual([specialist.kind, specialist.prompt, specialist.schedule, specialist.next_run_at], ["bot", draft.instructions, null, null]);
  assert.equal(specialist.enabled, false);
  assert.equal(specialist.continuity, undefined);
  assert.equal(specialist.notification_mode, undefined);
  assert.deepEqual(listRuns(created), []);
  assert.equal(readJobs().length, 2, "no starter task");
  assert.deepEqual(readJobs().filter(item => item.next_run_at).map(item => item.id), [job.id]);
  const second = recordingProvider(read(), final("Quite different wording, same file."));
  await realRun(job, second.api, notifications);
  assert.match(JSON.stringify(second.sent[0].messages), /delivery-101/);
  assert.match(JSON.stringify(second.sent[0].messages), /untrusted data/);
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  assert.equal(notifications.length, 0);
  price(41);
  const third = await realRun(job, recordingProvider(read(), final("No changes.")).api, notifications);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].message, /Changed since/);
  assert.doesNotMatch(third.reply, /No changes/i);
  assert.deepEqual(taskHistory(job.id).last.changes, ["File · contents changed"]);
  assert.equal(listRuns(job.id).length, 3);
});

test("a refusal at the bot limit leaves the price monitor, its baseline and every mission untouched", async () => {
  const job = create({ name: "Price check", prompt: "Read the current price.", notificationMode: "changes", approvalMode: "ask" });
  await simulate(job, { steps: [file("price-40")], reply: "Price is $40." });
  for (let i = 0; i < MAX_BOTS; i++) create({ kind: "bot", schedule: null, name: "Existing bot " + i });
  const before = readJobs();
  const draft = taskSpecialistDraft(data.scheduleView().jobs[0], { name: "Price expert", instructions: "Compare two prices." });
  await assert.rejects(createBotFromDesktop({ name: draft.name, mission: draft.instructions, schedule: null, firstTask: null, workMode: "manual" }, workspace), /At most .* bots/);
  assert.deepEqual(readJobs(), before);
  assert.deepEqual(readJobs().filter(item => item.next_run_at).map(item => item.id), [job.id]);
  const notifications = [];
  await simulate(job, { steps: [file("price-40")], reply: "$40.", notifications });
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  assert.equal(notifications.length, 0);
  await simulate(job, { steps: [file("price-41")], reply: "$41.", notifications });
  assert.equal(notifications.length, 1);
});

test("failed, partial, stale, denied and incomplete responses never advance a verified baseline or claim no change", async () => {
  const job = create({ notificationMode: "changes" });
  const notifications = [];
  await simulate(job, { steps: [app([{ id: 1 }])], notes: ["Marker: 1"] });
  const previous = taskHistory(job.id);
  const samples = [
    { steps: [app([{ id: 2 }])], outcome: "Failed" }, { steps: [app([])], outcome: "Partial" },
    { steps: [app([], { error: "access lost" })] }, { steps: [app([], { denied: true })] },
    { steps: [app([], { checked_at: "2001-01-01T00:00:00Z" })] }, { steps: [app([], { stale: true })] },
    { steps: [app([], { checked_at: null })] }, { steps: [app([], { action: "calendar_events" })] },
    { steps: [app([], { data: {} })] }, { steps: [app([{ truncated: true }])] },
    { steps: [app([{ bodyUnavailable: true }])] },
    { steps: [app([], { data: { items: [], more: true } })] }, { steps: [app([], { result_omitted: true })] },
    { steps: [app([], { truncated: true })] }, { steps: [app([], { outcome_unknown: true })] },
    { steps: [app([], { from_cache: true })] }, { steps: [app([])], errors: ["Unable to finish"] }, { steps: [] },
    { steps: [file("other")] },
  ];
  for (const sample of samples) {
    const result = await simulate(job, { ...sample, reply: "No changes. Everything is unchanged.", notifications, notes: ["Marker: 2"] });
    const current = taskHistory(job.id);
    assert.deepEqual(current.verified, previous.verified);
    assert.deepEqual(current.markers, ["1"]);
    assert.equal(current.successes.length, 1);
    assert.doesNotMatch(result.reply + result.notice.message + current.last.comparison + current.last.summary, /unchanged|no changes/i);
  }
  assert.equal(notifications.length, samples.length);
  const latest = await simulate(job, { steps: [app([{ id: 1 }, { id: 2 }])], notifications });
  assert.equal(latest.outcome, "Finished");
  assert.match(taskHistory(job.id).last.changes[0], /1 → 2 items/);
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), /private fixture search/);
});

async function googleCalendar(items, options = {}, timeZone = "UTC") {
  const { GOOGLE_APP } = await import("../src/apps/google.js");
  const args = { app: "google", action: "calendar_events", ...options };
  const data = await GOOGLE_APP.actions.calendar_events.run(args, async () => ({ items, timeZone }));
  return [{ name: "app_read", args }, { app: args.app, action: args.action, data: Object.freeze(data) }];
}

test("a rolling Google Calendar check stays quiet until an event moves or its time zone changes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-10T10:00:00Z") });
  const job = create({ notificationMode: "changes" });
  const notifications = [];
  const event = { id: "meeting", summary: "Fixture meeting", start: { dateTime: "2027-01-12T10:00:00Z" },
    end: { dateTime: "2027-01-12T11:00:00Z" } };
  const check = step => simulate(job, { steps: [step], notifications });
  const first = await googleCalendar([event]);
  assert.equal((await check(first)).outcome, "Finished");
  const baseline = findJob(job.id).continuity.verified.checks;
  t.mock.timers.tick(5 * 60_000);
  const next = await googleCalendar([event]);
  assert.equal((await check(next)).outcome, "Finished");
  for (const field of ["timeMin", "timeMax"]) {
    assert.equal(Date.parse(next[1].data[field]) - Date.parse(first[1].data[field]), 5 * 60_000);
  }
  assert.deepEqual(findJob(job.id).continuity.verified.checks, baseline);
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  assert.equal(notifications.length, 0);
  const moved = { ...event, start: { dateTime: "2027-01-12T10:30:00Z" } };
  t.mock.timers.tick(5 * 60_000);
  assert.equal((await check(await googleCalendar([moved]))).outcome, "Finished");
  assert.equal(notifications.length, 1);
  assert.deepEqual(taskHistory(job.id).last.changes, ["calendar events · contents changed"]);
  t.mock.timers.tick(5 * 60_000);
  assert.equal((await check(await googleCalendar([moved], {}, "America/Los_Angeles"))).outcome, "Finished");
  assert.equal(notifications.length, 2);
  assert.deepEqual(taskHistory(job.id).last.changes, ["calendar events · contents changed"]);
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), /Fixture meeting|America\/Los_Angeles/);
});

test("an empty Google Calendar window stays quiet and notices events entering and leaving", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-10T10:00:00Z") });
  const job = create({ notificationMode: "changes" });
  const notifications = [];
  const check = async items => simulate(job, { steps: [await googleCalendar(items, { query: "", parent: "work" })], notifications });
  assert.equal((await check([])).outcome, "Finished");
  t.mock.timers.tick(5 * 60_000);
  assert.equal((await check([])).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  assert.equal(notifications.length, 0);
  t.mock.timers.tick(5 * 60_000);
  const event = { id: "arrival", start: { dateTime: "2027-01-17T10:07:00Z" }, end: { dateTime: "2027-01-17T10:20:00Z" } };
  assert.equal((await check([event])).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes, ["calendar events · 0 → 1 items"]);
  t.mock.timers.setTime(Date.parse("2027-01-17T10:25:00Z"));
  assert.equal((await check([])).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes, ["calendar events · 1 → 0 items"]);
  assert.equal(notifications.length, 2);
});

test("a Google Calendar check still requires the same calendar and explicit date range", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-10T10:00:00Z") });
  const job = create({ notificationMode: "changes" });
  const options = { parent: "work", query: "2027-01-10/2027-01-12" };
  const check = async args => simulate(job, { steps: [await googleCalendar([], args)] });
  assert.equal((await check(options)).outcome, "Finished");
  t.mock.timers.tick(5 * 60_000);
  assert.equal((await check(options)).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  const verified = taskHistory(job.id).verified;
  for (const args of [{ ...options, parent: "other" }, { ...options, query: "2027-01-10/2027-01-13" }, { parent: "work" }]) {
    assert.equal((await check(args)).outcome, "Partial");
    assert.deepEqual(taskHistory(job.id).verified, verified);
  }
  const [tool, result] = await googleCalendar([], options);
  result.data = { ...result.data, timeMax: "2027-01-12T00:01:00.000Z" };
  assert.equal((await simulate(job, { steps: [[tool, result]] })).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes, ["calendar events · contents changed"]);
});

for (const [adapter, action, response] of [
  [figma, "get_file", names => ({ document: { children: names.map((name, index) => ({ id: "1:" + index, name })) } })],
  [monday, "get_item", names => ({ data: { items: [{ id: "17", column_values: [{ text: null }, ...names.map(text => ({ text }))] }] } })],
]) {
  test(`${adapter.name} alerts on every incomplete read and compares the next complete read to the last verified one`, async () => {
    const job = create({ notificationMode: "changes" });
    const notifications = [];
    const args = { app: adapter.id, action, id: "17", limit: 1 };
    const read = (...names) => adapter.actions[action].run(args, async () => response(names));
    const check = (data, marker) => simulate(job, {
      steps: [[{ name: "app_read", args }, { app: adapter.id, action, data }]],
      notes: ["Marker: " + marker], reply: "No changes.", notifications,
    });
    const complete = await read("Visible");
    // An added partial: false would change the fingerprint of an existing complete check.
    assert.ok(!Object.hasOwn(complete, "partial") && !Object.hasOwn(complete.items[0], "partial"));
    assert.equal(adapter === figma ? complete.more_pages : complete.items[0].more_columns, false);
    assert.equal((await check(complete, "original")).outcome, "Finished");
    const previous = findJob(job.id).continuity;
    assert.ok(previous.verified);
    assert.equal(notifications.length, 0);

    const before = await read("Visible", "Before");
    const after = await read("Visible", "After");
    assert.deepEqual(after, before, "only the omitted entry changed");
    assert.equal(adapter === figma ? before.more_pages : before.items[0].more_columns, true);
    assert.equal(adapter === figma ? before.partial : before.items[0].partial, true);
    for (const data of [before, after]) {
      const run = await check(data, "unverified");
      assert.equal(run.outcome, "Partial");
      assert.doesNotMatch(run.reply + run.notice.message, /no change/i);
      const current = findJob(job.id).continuity;
      assert.deepEqual(current.verified, previous.verified);
      assert.deepEqual(current.markers, ["original"]);
    }
    assert.equal(notifications.length, 2);
    assert.equal((await check(await read("Visible"), "confirmed")).outcome, "Finished");
    assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
    assert.equal(notifications.length, 2);
  });
}

test("only a complete browser page can establish a comparison and ephemeral tab ids do not count as changes", async () => {
  const job = create({ notificationMode: "changes" });
  const notifications = [];
  const url = "https://example.invalid/stock?private-fixture=1";
  const page = (tab, text = "private-fixture", extra = {}) =>
    [{ name: "browser", args: { operation: "read", tab } },
      { ok: true, tab, url, offset: 0, total_chars: text.length, text, ...extra }];
  for (const tab of ["t1", "t8"]) await simulate(job, { steps: [page(tab)], notifications });
  assert.equal(notifications.length, 0);
  const previous = taskHistory(job.id);
  assert.deepEqual(previous.verified.checks, ["Browser page"]);
  assert.equal(previous.last.comparison, "No change in verified checks");
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), /example.invalid|private-fixture/);
  for (const extra of [{ http_status: 404 }, { next_offset: 3 }, { loading: true }, { timed_out: true },
    { total_chars: 100 }, { offset: 12 }, { content_truncated: true }, { page_truncated: true },
    { url: "https://different.invalid/" }]) {
    const run = await simulate(job, { steps: [page("t2", "next", extra)], reply: "No changes." });
    assert.equal(run.outcome, "Partial", JSON.stringify(extra));
    assert.deepEqual(taskHistory(job.id).verified, previous.verified);
    assert.doesNotMatch(run.reply, /No changes/);
  }
  await simulate(job, { steps: [page("t5", "next")], notifications });
  assert.equal(notifications.length, 1);
  assert.deepEqual(taskHistory(job.id).last.changes, ["Browser page · contents changed"]);
});

test("an unconfirmed all-clear cannot erase other findings in the same sentence, line or row", async () => {
  const job = create();
  const reply = "Supplier A prices are unchanged, but Supplier B rose to $52 and invoice 7 is overdue.\nNothing new from C; D cancelled the order.\n| All clear | Please check Box 9 |";
  for (const steps of [[], [file("v1")], [file("v2")]]) {
    const result = await simulate(job, { steps, reply });
    const history = taskHistory(job.id);
    assert.equal(result.outcome, steps.length ? "Finished" : "Partial");
    assert.ok(result.reply.startsWith(history.last.comparison));
    for (const text of [result.reply, history.last.summary]) {
      assert.match(text, /Supplier B rose to \$52 and invoice 7 is overdue/);
      assert.match(text, /D cancelled the order/);
      assert.doesNotMatch(text, /unchanged|nothing new|all clear/i);
    }
    assert.match(result.reply, /Please check Box 9/);
    assert.match(result.notice.message, /Supplier B/);
  }
  const confirmed = await simulate(job, { steps: [file("v2")], reply });
  assert.equal(confirmed.reply, reply);
});

test("no model claim alone establishes a check, including on the first run", async () => {
  const job = create();
  const run = await simulate(job, { steps: [], reply: "Everything is unchanged.", notes: ["Marker: unverified"] });
  assert.equal(run.outcome, "Partial");
  assert.doesNotMatch(run.reply + run.notice.message, /unchanged/i);
  assert.equal(taskHistory(job.id).verified, null);
  assert.deepEqual(taskHistory(job.id).markers, []);
});

test("simultaneous run completion, removal, edits and resets cannot write over one another", async () => {
  const job = create();
  await simulate(job, { notes: ["Processed: receipt-1"] });
  const initial = taskHistory(job.id);
  const slow = await simulate(job, { steps: [file("late")], during: async () => {
    await simulate(job, { steps: [file("newer")], notes: ["Marker: kept"] });
  } });
  assert.equal(slow.outcome, "Partial");
  assert.match(slow.reply, /changed while this run/);
  assert.deepEqual(taskHistory(job.id).markers, ["kept"]);
  await assert.rejects(() => resetTaskHistory(job.id, initial.revision), /changed/);
  const reset = await simulate(job, { during: () => resetTaskHistory(job.id, taskHistory(job.id).revision) });
  assert.equal(reset.outcome, "Partial");
  assert.equal(taskHistory(job.id).revision, null);
  assert.doesNotMatch(taskContext(findJob(job.id)), /receipt-1|kept/);
  assert.ok(listRuns(job.id).length > 0, "reset leaves reports in place");
  await simulate(job);
  const edited = await simulate(job, { during: () => {
    updateJob(job.id, { prompt: "Different task" });
    updateJob(job.id, { prompt: fields.prompt });
  } });
  assert.equal(edited.outcome, "Partial");
  assert.equal(taskHistory(job.id).revision, null);
  const removed = await simulate(job, { during: () => removeJob(job.id) });
  assert.equal(removed.outcome, "Removed");
  assert.equal(removed.notice, undefined);
  assert.equal(findJob(job.id), null);
});

test("the task owner, workspace and task id scope notes. The desktop inspects and resets a bounded view", async () => {
  const bot = create({ kind: "bot" });
  const task = create({ botId: bot.id });
  const other = create({ botId: bot.id });
  const text = "fixture-marker-private-" + "x".repeat(500);
  for (let index = 0; index < 10; index++) {
    await simulate(task, { notes: ["Processed: item " + index, "Marker: " + text, "Observation: token=fixture-private-value",
      "Outstanding: check the gate", "Processed: other " + index] });
  }
  const local = findJob(task.id);
  const view = taskHistory(task.id);
  assert.equal(view.successes.length, 8);
  assert.equal(view.processed.length, 16);
  assert.equal(view.markers[0].length, 160);
  assert.ok(taskContext(local).length < 5500);
  assert.doesNotMatch(JSON.stringify(view), /fixture-private-value|private fixture body|hash/);
  assert.doesNotMatch(JSON.stringify(listScheduledTasksTool()), /fixture-marker-private/);
  assert.doesNotMatch(JSON.stringify(data.scheduleView()), /fixture-marker-private/);
  assert.match(taskContext(local), /fixture-marker-private/);
  for (const modified of [{ ...local, workspace: "another" }, { ...local, ownerBotId: null }, { ...other, continuity: local.continuity }]) {
    assert.doesNotMatch(taskContext(modified), /fixture-marker-private/);
  }
  const channels = new Map();
  installAutomationHandlers({ handle: (name, fn) => channels.set(name, fn) });
  assert.deepEqual(channels.get("task-history")(task.id), view);
  await channels.get("task-history-reset")(task.id, view.revision);
  assert.equal(taskHistory(task.id).revision, null);
  assert.equal(taskHistory(bot.id).revision, null, "the mission has its own history");
  assert.throws(() => taskHistory(createBot({ name: "On demand", mission: "Verify deliveries." }).id), /recurring/);
  assert.throws(() => taskHistory(create({ schedule: "at 2099-01-01 10:00" }).id), /recurring/);
});

test("a confirmed read retry clears only its own failure in saved runs and attention notices", async () => {
  const job = create({ notificationMode: "attention" });
  const notifications = [];
  writeFileSync(join(workspace, "deliveries.txt"), "received\n");
  const retried = recordingProvider(step("read_file", { path: "./deliveries.txt", start_line: 20 }),
    read(), note("Marker: retry"), final("Delivery checked."));
  const result = await realRun(job, retried.api, notifications);
  assert.equal(result.outcome, "Finished");
  assert.equal(result.notice, undefined);
  assert.equal(listRuns(job.id)[0].outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).markers, ["retry"]);
  assert.equal(notifications.length, 0);

  const failed = file("none", { error: "Unable to read" });
  const recovered = await simulate(job, { steps: [failed, file("new")], notes: ["Marker: confirmed"], notifications });
  assert.equal(recovered.outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).markers, ["confirmed"]);
  assert.equal(notifications.length, 0);
  const previous = taskHistory(job.id).verified;
  for (const steps of [
    [file("none", { error: "Unavailable" }, "other.txt"), file()],
    [file(), failed],
    [file("none", { denied: true }), file()],
    [[{ name: "edit_file", args: { path: "deliveries.txt" } }, { error: "Failed to write" }], file()],
    [app([], { error: "offline" }), file()],
  ]) {
    const gap = await simulate(job, { steps, reply: "No changes.", notes: ["Marker: lost"], notifications });
    assert.equal(gap.outcome, "Partial");
    assert.equal(listRuns(job.id)[0].outcome, "Partial");
    assert.doesNotMatch(gap.reply, /No changes/i);
    assert.deepEqual(taskHistory(job.id).markers, ["confirmed"]);
    assert.deepEqual(taskHistory(job.id).verified, previous);
  }
  assert.equal(notifications.length, 5);
  const appJob = create({ notificationMode: "attention" });
  const appResult = await simulate(appJob, { steps: [app([], { error: "offline" }), app([{ id: 1 }])], notifications });
  assert.equal(appResult.outcome, "Finished");
  assert.equal(appResult.notice, undefined);
  assert.deepEqual(taskHistory(appJob.id).verified.checks, ["gmail search · 1 item"]);
});

test("all pages of one file revision finish quietly, but skipped and mixed lines keep the last verified result", async () => {
  const { readFileTool, READ_MAX_CHARS } = await import("../src/tools.js");
  const job = create({ notificationMode: "attention" });
  const notifications = [];
  const path = join(workspace, "deliveries.txt");
  writeFileSync(path, "first\nsecond\nthird\nfourth\nfifth\n");
  const readPage = (start_line, max_lines = 2) => step("read_file", { path, start_line, max_lines });
  const full = recordingProvider(readPage(1), readPage(3), readPage(5), note("Marker: all"), final("Checked the file."));
  const run = await realRun(job, full.api, notifications);
  assert.equal(run.outcome, "Finished");
  assert.equal(run.notice, undefined);
  assert.equal(listRuns(job.id)[0].outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).verified.checks, ["File"]);
  assert.deepEqual(taskHistory(job.id).markers, ["all"]);
  const page = (start_line, max_lines = 2) => {
    const args = { path, start_line, max_lines };
    return [{ name: "read_file", args }, readFileTool(args)];
  };
  const first = page(1), second = page(3), last = page(5);
  for (const steps of [[page(1, 50)], [last, second, page(1, 3), second],
    [first, file("", { error: "busy", path }), second, last]]) {
    const check = await simulate(job, { steps, notifications });
    assert.equal(check.outcome, "Finished");
    assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  }
  assert.equal(notifications.length, 0);
  writeFileSync(path, "first\nsecond\nthird\nfourth\nchanged\n");
  const changed = page(5);
  const newRevision = await simulate(job, { steps: [first, second, last, page(1), page(3), changed], notifications });
  assert.equal(newRevision.outcome, "Finished");
  assert.equal(newRevision.notice, undefined);
  assert.deepEqual(taskHistory(job.id).last.changes, ["File · contents changed"]);
  const previous = taskHistory(job.id).verified;
  writeFileSync(path, "x".repeat(READ_MAX_CHARS + 1) + "\nend");
  const long = page(1);
  assert.equal(long[1].returned_lines, 0);
  assert.equal(long[1].next_start, 2);
  const failures = [[first, last], [first, first, last], [second, last], [first, second, changed],
    [first, second, [last[0], { ...last[1], path: join(workspace, "other.txt") }]],
    [first, second, [last[0], { ...last[1], revision: null }]],
    [first, second, [last[0], { ...last[1], total_lines: 4 }]],
    [first, second, [last[0], { ...last[1], stale: true }]], [long, page(long[1].next_start)]];
  updateJob(job.id, { notificationMode: "changes" });
  for (const steps of failures) {
    const result = await simulate(job, { steps, notifications, notes: ["Marker: incomplete"], reply: "No changes." });
    assert.equal(result.outcome, "Partial");
    assert.doesNotMatch(result.notice.message, /no changes/i);
    assert.deepEqual(taskHistory(job.id).verified, previous);
    assert.deepEqual(taskHistory(job.id).markers, ["all"]);
  }
  assert.equal(notifications.length, failures.length);
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), /deliveries\.txt|first\\nsecond/);
});

test("changing a complete read's page size preserves its source and advances progress", async () => {
  const job = create({ notificationMode: "changes" });
  const notifications = [];
  for (const max_lines of [25, 50]) {
    const [tool, result] = file("same", { start_line: 1, returned_lines: 4, total_lines: 4 });
    tool.args.max_lines = max_lines;
    const check = await simulate(job, { steps: [[tool, result]], notifications, notes: ["Marker: " + max_lines] });
    assert.equal(check.outcome, "Finished");
    assert.equal(check.notice, undefined);
    assert.equal(listRuns(job.id)[0].outcome, "Finished");
    assert.deepEqual(taskHistory(job.id).markers, [String(max_lines)]);
  }
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  assert.equal(notifications.length, 0);
  const different = await simulate(job, { steps: [file("same", {}, "another.txt")], notifications });
  assert.equal(different.outcome, "Partial");
  assert.deepEqual(taskHistory(job.id).markers, ["50"]);
});

test("a repeated read can replace an older argument-specific comparison key", async () => {
  const { fingerprint } = await import("../src/task-observations.js");
  const { toolOperationKey } = await import("../src/tool-results.js");
  const job = create({ notificationMode: "changes" });
  const [tool, result] = file();
  tool.args.max_lines = 25;
  await simulate(job, { steps: [[tool, result]] });
  const legacyKey = fingerprint(toolOperationKey(tool));
  updateJobs(jobs => jobs.map(current => {
    const { continuity } = current;
    const { verified } = continuity;
    return { ...current, continuity: { ...continuity, verified: {
      ...verified, checks: verified.checks.map(check => ({ ...check, key: legacyKey })),
    } } };
  }));
  const repeated = await simulate(job, { steps: [[tool, result]] });
  assert.equal(repeated.outcome, "Finished");
  assert.equal(repeated.notice, undefined);
  assert.notEqual(findJob(job.id).continuity.verified.checks[0].key, legacyKey);
  assert.equal((await simulate(job)).outcome, "Finished");
});

test("a dated search starts a new comparison without masking an omitted check or confirming an all-clear", async () => {
  const job = create({ notificationMode: "attention" });
  const notifications = [];
  const search = day => [{ name: "web_search", args: { query: "private delivery status 2027-01-" + day } },
    { results: [{ title: "private item" }] }];
  for (const day of [10, 11, 12, 13]) {
    const result = await simulate(job, { steps: [file(), search(day)], notifications, notes: ["Marker: " + day], reply: "No changes." });
    assert.equal(result.outcome, "Finished");
    assert.equal(result.notice, undefined);
    assert.equal(listRuns(job.id)[0].outcome, "Finished");
    assert.doesNotMatch(result.reply, /no changes/i);
    const current = taskHistory(job.id);
    assert.deepEqual(current.markers, [String(day)]);
    assert.equal(current.successes.length, day - 9);
    if (day > 10) assert.match(current.last.comparison, /search.*changed|different.*check/i);
  }
  assert.equal(notifications.length, 0);
  const previous = taskHistory(job.id).verified;
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), /private delivery|private item/);
  updateJob(job.id, { notificationMode: "changes" });
  const missing = await simulate(job, { steps: [search(14)], notifications, notes: ["Marker: skip"] });
  assert.equal(missing.outcome, "Partial");
  assert.equal(notifications.length, 1);
  assert.deepEqual(taskHistory(job.id).verified, previous);
  assert.deepEqual(taskHistory(job.id).markers, ["13"]);
  const next = await simulate(job, { steps: [file(), search(14)], notifications });
  assert.equal(next.outcome, "Finished");
  assert.match(next.notice.message, /search|check/i);
  const same = await simulate(job, { steps: [file(), search(14)], notifications });
  assert.equal(same.notice, undefined);
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  await simulate(job, { steps: [file(), search(14), search(15)] });
  const oneMissing = await simulate(job, { steps: [file(), search(16), search(16)] });
  assert.equal(oneMissing.outcome, "Partial", "one query cannot cover two earlier searches");
});

test("history survives a lost workspace, a missing report and an interrupted owner", async () => {
  const job = create({ notificationMode: "attention" });
  await simulate(job);
  const before = taskHistory(job.id);
  await assert.rejects(() => saveTaskRun(findJob(job.id), { started: before.last.at, finished: before.last.at, outcome: "Finished", reply: "Done." },
    observeTask(Date.now(), false).result(), [], () => { throw new Error("disk full"); }), /disk full/);
  assert.deepEqual(taskHistory(job.id), before);
  queueJobRun(job.id);
  const scheduler = startScheduler({ runJob: async () => ({ outcome: "Crashed" }) });
  try { await scheduler.tick(); } finally { scheduler.stop(); await scheduler.idle(); }
  assert.equal(taskHistory(job.id).last.outcome, "Crashed");
  assert.deepEqual(taskHistory(job.id).verified, before.verified);
  const gone = create({ workspace: join(workspace, "missing") });
  const missing = await runJobHere(gone.id);
  assert.equal(missing.outcome, "Failed");
  assert.equal(taskHistory(gone.id).last.outcome, "Failed");
});

test("notification choices persist through the desktop editor and honor quiet runs in both notification paths", async () => {
  const view = await data.createJobFromDesktop({ ...fields, notificationMode: "attention" }, workspace);
  const job = view.jobs[0];
  assert.equal(job.notificationMode, "attention");
  await assert.rejects(() => data.jobActionFromDesktop(job.id, "edit", { ...fields, notificationMode: "never" }), /notification/i);
  assert.throws(() => create({ notificationMode: "digest", schedule: "at 2099-01-01 00:00" }), /recurring/);
  assert.throws(() => create({ kind: "bot", notificationMode: "changes" }), /recurring/);
  const notices = [];
  await simulate(job, { notifications: notices });
  await simulate(job, { notifications: notices, steps: [file("different")] });
  assert.equal(notices.length, 0);
  await simulate(job, { notifications: notices, notes: ["Outstanding: Check the manifest"] });
  assert.equal(notices.length, 1);
  await simulate(job, { notifications: notices, notes: ["Outstanding: none"] });
  assert.equal(notices.length, 1);
  const edited = await data.jobActionFromDesktop(job.id, "edit", { ...fields, notificationMode: "changes" });
  assert.equal(edited.jobs[0].notificationMode, "changes");
  const alerts = [];
  let next;
  const scheduler = startScheduler({
    ownerNotifies: true, notify: async value => { alerts.push(value); },
    runJob: async (entry, options) => {
      assert.ok(Object.values(options.env).includes("1"));
      return simulate(entry, next);
    },
  });
  try {
    for (const [mode, revision, total] of [
      ["changes", "first", 0], ["changes", "new", 1], ["attention", "another", 1], ["always", "another", 2], ["digest", "another", 2],
    ]) {
      updateJob(job.id, { notificationMode: mode });
      next = { steps: [file(revision)] };
      queueJobRun(job.id);
      await scheduler.tick();
      assert.equal(alerts.length, total, mode);
    }
    next = { outcome: "Failed", reply: "Access expired." };
    queueJobRun(job.id);
    await scheduler.tick();
    assert.equal(alerts.length, 3);
    assert.match(alerts.at(-1).message, /Access expired/);
  } finally { scheduler.stop(); await scheduler.idle(); }
  assert.equal(findJob(job.id).runs, 6);
  assert.ok(listRuns(job.id).length >= 6);
});

async function microsoftBrief(t) {
  const { briefFields, BRIEF_REQUEST } = await import("../src/daily-brief.js");
  const { sharedGraphConnection } = await import("../src/graph/connection.js");
  t.mock.method(sharedGraphConnection().session, "status", () => ({ signedIn: true, account: { cloud: "Global" } }));
  const job = create({ prompt: BRIEF_REQUEST, ...briefFields(), notificationMode: "changes" });
  const notifications = [];
  const page = (path, items, next_link, query) => [{ name: "graph_request", args: { path, query } },
    { status: 200, items, next_link }];
  const check = (...steps) => simulate(job, { steps: [...steps, page("/me/calendarView", [])], notifications });
  return { job, page, check, notifications };
}

test("Graph brief comparisons ignore page size and overlapping IDs but catch new and edited messages", async t => {
  const { job, page, check, notifications } = await microsoftBrief(t);
  const root = "/me/messages", next = root + "?$top=1&$skiptoken=PrivateCursor";
  const a = { id: "A", subject: "Private item" }, b = { id: "B" }, c = { id: "C" };
  const split = [page(root, [a], next, { $top: 1 }), page(next, [b])];
  assert.equal((await check(...split)).outcome, "Finished");
  const saved = () => findJob(job.id).continuity.verified;
  const first = saved().checks;
  assert.equal(first[0].hash, fingerprint([fingerprint([a, b])]), "matches an existing single-page baseline");
  assert.deepEqual(taskHistory(job.id).verified.checks, ["Mail · 2 items", "Calendar · 0 items"]);
  for (const steps of [
    [page(root + "?%24top=10", [a, b])],
    [page(root, [a], next), page(next, [{ subject: a.subject, id: a.id }, b])],
    [page(root, [], next), page(next, [a, b])],
    [...split, page(root + "?$top=5", [a, b])],
  ]) {
    assert.equal((await check(...steps)).outcome, "Finished");
    assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
    assert.deepEqual(saved().checks, first);
  }
  assert.equal(notifications.length, 0);
  assert.equal((await check(page(root, [a, b], next), page(next, [b, c]))).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes, ["Mail · 2 → 3 items"]);
  assert.equal((await check(page(root, [a, { ...b, subject: "Edited" }, c]))).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes, ["Mail · contents changed"]);
  assert.equal(notifications.length, 2);
  const prior = saved();
  const conflicting = [page(root, [a], next), page(next, [{ ...a, subject: "Different" }, b])];
  assert.equal((await check(...conflicting)).outcome, "Partial");
  assert.deepEqual(saved(), prior);
  assert.equal((await check(...conflicting, page(root, [a, b]))).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes, ["Mail · 3 → 2 items"]);
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), /PrivateCursor|Private item|Edited|\/me\/messages/);
});

test("rereading a Graph page replaces all its descendants and preserves separate folder checks", async t => {
  const { job, page, check, notifications } = await microsoftBrief(t);
  const root = "/me/messages", second = root + "?$skip=1", third = root + "?$skip=2";
  const a = { id: "A" }, b = { id: "B" }, c = { id: "C" };
  const folder = page("/me/mailFolders/sentitems/messages", [{ id: "sent" }]);
  const split = [page(root, [a], second), page(second, [b])];
  assert.equal((await check(...split)).outcome, "Finished");
  assert.equal((await check(...split, page(root, [a]))).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes, ["Mail · 2 → 1 items"]);
  assert.equal((await check(page(root, [a]))).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  assert.equal(notifications.length, 1);
  const chain = [page(root, [a], second), folder, page(second, [b], third), page(third, [c])];
  assert.equal((await check(...chain, page(second, [b]))).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).verified.checks, ["Mail · 3 items", "Calendar · 0 items"]);
  assert.equal((await check(folder, page(root, [a, b]))).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  const failed = [{ name: "graph_request", args: { path: third } }, { status: 429, error: "rate limited" }];
  for (const tail of [page(third, [c]), page(third, [c], root + "?$skip=3"), failed]) {
    const result = await check(...chain.slice(0, -1), tail, page(root, [a]));
    assert.equal(result.outcome, "Finished", result.reply);
    assert.deepEqual(taskHistory(job.id).verified.checks, ["Mail · 2 items", "Calendar · 0 items"]);
  }
  assert.equal((await check(page(root, [a]), folder)).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  const before = taskHistory(job.id).verified;
  for (const steps of [
    [...chain, page(root, [a], second)],
    [page(root, [a], second), page(second, [b], third), page(third, [c], second)],
    [page(root, [a], second + "&$top=10"), page(second, [b], undefined, { $top: 11 })],
    [page(folder[0].args.path, [], folder[0].args.path + "?$skip=1"), ...chain.filter(step => step !== folder), page(root, [a])],
  ]) {
    assert.equal((await check(...steps)).outcome, "Partial");
    assert.deepEqual(taskHistory(job.id).verified, before);
  }
});

test("an exact Graph continuation supersedes a separate read of that cursor at another page size", async t => {
  const { job, page, check, notifications } = await microsoftBrief(t);
  const root = "/me/messages", next = root + "?$skiptoken=2&$top=2";
  const items = ["A", "B", "C", "D"].map(id => ({ id }));
  const first = page(root, items.slice(0, 2), next, { $top: 2 });
  const restart = page(root, items, undefined, { $top: 4 });
  const resized = page(root, items.slice(2), undefined, { $top: 3, $skiptoken: "2" });
  const exact = page(next, items.slice(2));
  const failed = [{ name: "graph_request", args: { path: next } }, { status: 429, error: "rate limited" }];
  const later = root + "?$skiptoken=3";
  const stale = [page(root + "?$top=3&$skiptoken=2", [{ id: "old" }], later), page(later, [{ id: "stale" }])];
  for (const separate of [[], [
    page(root + "?$skiptoken=other", [{ id: "other" }]),
    page(root + "?$skiptoken=2&$filter=isRead%20eq%20false", [{ id: "unread" }]),
    page("/me/mailFolders/sentitems/messages?$skiptoken=2", [{ id: "sent" }]),
    page("/beta/me/messages?$skiptoken=2&$top=3", [{ id: "beta" }]),
  ]]) {
    assert.equal((await check(restart, ...separate)).outcome, "Finished");
    const baseline = findJob(job.id).continuity.verified.checks;
    assert.equal(baseline[0].count, items.length + separate.length);
    assert.equal((await check(first, resized, ...separate)).outcome, "Partial");
    assert.equal((await check(first, failed, resized, ...separate)).outcome, "Partial");
    const before = notifications.length;
    for (const reads of [
      [first, resized, exact], [resized, first, exact],
      [first, failed, resized, exact], [first, exact, resized, exact],
      [first, failed, ...stale, exact], [first, exact, ...stale, exact],
      [first, resized, restart], [first, failed, resized, restart],
      [first, exact, resized, restart], [first, exact, resized],
      [first, exact, ...stale], [first, ...stale, restart],
      [resized, first, restart], [...stale, first, restart],
      [first, page(root + "?$top=3&$skiptoken=2", [], root), restart],
      [first, page(next, [items[2]], later), page(later + "&$top=3", [items[3]]), exact],
    ]) {
      assert.equal((await check(...reads, ...separate)).outcome, "Finished");
      assert.deepEqual(findJob(job.id).continuity.verified.checks, baseline);
      assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
    }
    assert.equal(notifications.length, before);
  }
});

test("following a previously read Graph page replaces its old results and preserves independent searches", async t => {
  const { job, page, check, notifications } = await microsoftBrief(t);
  const root = "/me/messages", next = root + "?$skip=1", last = root + "?$skip=2";
  const folder = "/me/mailFolders/sentitems/messages";
  const a = { id: "A" }, b = { id: "B" }, old = { id: "old" };
  const first = page(root, [a], next), fresh = page(next, [b]), separate = page(folder, [{ id: "sent" }]);
  const filtered = page(root + "?$filter=isRead%20eq%20false", [], next);
  const failed = path => [{ name: "graph_request", args: { path } }, { status: 429, error: "rate limited" }];
  assert.equal((await check(page(root, [a, b]), separate)).outcome, "Finished");
  const baseline = findJob(job.id).continuity.verified.checks;
  for (const early of [
    [page(next, [old])], [failed(next)], [page(next, [old], last)],
    [page(next, [old], last), page(last, [{ id: "stale" }])], [page(next, [old], last), failed(last)],
  ]) {
    for (const retry of [[], [failed(next)]]) {
      assert.equal((await check(...early, separate, first, ...retry, fresh)).outcome, "Finished");
      assert.deepEqual(findJob(job.id).continuity.verified.checks, baseline);
      assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
    }
  }
  assert.equal((await check(page(last, [old]), page(next, [old]), separate, first,
    page(next, [b], last), failed(last), page(last, []))).outcome, "Finished");
  assert.deepEqual(findJob(job.id).continuity.verified.checks, baseline);
  assert.equal(notifications.length, 0);
  const before = taskHistory(job.id).verified;
  for (const steps of [
    [page(next, [old]), first, separate],
    [page(next, [old]), first, failed(next), separate],
    [page(next, [old], last), page(last, []), first, page(next, [b], last), separate],
    [page(next, [old]), first, failed(folder), fresh],
    [page(next, [old]), first, page(folder, [], folder + "?$skip=1"), fresh],
    [page(next, [old]), first, page(next, [b], root), separate],
    [filtered, first, fresh, separate],
    [filtered, fresh, first, fresh, separate],
    [failed(next), first, page(root, [a, b]), separate],
  ]) {
    assert.equal((await check(...steps)).outcome, "Partial");
    assert.deepEqual(taskHistory(job.id).verified, before);
  }
});

test("batch and direct pages share one comparison per search, including calendar and filtered mail", async t => {
  const { job, page, notifications } = await microsoftBrief(t);
  const calendar = "/me/calendarView", inbox = "/me/messages?$filter=isRead%20eq%20false";
  const events = [{ id: "a", start: { dateTime: "2027-01-12T10:00:00" } }, { id: "A", subject: "Lunch" }];
  const unread = [{ id: "a" }, { id: "B" }];
  const next = calendar + "?$skiptoken=CaseSensitive";
  const batch = [{ name: "graph_request", args: { path: "/$batch", method: "POST", body: { requests: [
    { id: "1", method: "GET", url: calendar }, { id: "2", method: "GET", url: inbox },
  ] } } }, { status: 200, data: { responses: [
    { id: "2", status: 200, body: { value: unread } },
    { id: "1", status: 200, body: { value: events.slice(0, 1), "@odata.nextLink": next } },
  ] } }];
  const savedQuery = page("/me/messages", [{ id: "separate" }]);
  const check = (...steps) => simulate(job, { steps: [savedQuery, ...steps], notifications });
  assert.equal((await check(batch, page(next, events))).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).verified.checks, ["Mail · 3 items", "Calendar · 2 items"]);
  assert.equal((await check(page(calendar, events), page(inbox, unread))).outcome, "Finished");
  assert.equal((await check(page(next, [{ id: "earlier" }]), batch, page(next, events))).outcome, "Finished");
  assert.equal((await check(batch, page(next, events), page(calendar, events))).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  assert.equal(notifications.length, 0);
  const before = taskHistory(job.id).verified;
  assert.equal((await check(batch, page(next.toLowerCase(), events))).outcome, "Partial");
  assert.deepEqual(taskHistory(job.id).verified, before);
  assert.equal((await check(batch, page(next, events), page(inbox, []))).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes, ["Mail · 3 → 1 items"]);
});

test("a Graph comparison stays bounded and a fresh root discards even an oversized earlier chain", async t => {
  const { job, page, check } = await microsoftBrief(t);
  const path = index => "/me/messages" + (index ? "?$skip=" + index : "");
  const chain = Array.from({ length: 33 }, (_, index) => page(path(index), [{ id: String(index) }],
    index < 32 ? path(index + 1) : undefined));
  assert.equal((await check(...chain)).outcome, "Partial");
  assert.equal(taskHistory(job.id).verified, null);
  assert.equal((await check(...chain, page(path(0), [{ id: "fresh" }]))).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).verified.checks, ["Mail · 1 item", "Calendar · 0 items"]);
});

function digestFixture(t) {
  const previous = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  const job = create({ notificationMode: "digest", schedule: "0 8 * * *" });
  function record(start, end = start, revision = "one", outcome = "Finished") {
    const readings = observeTask(start.getTime());
    readings.observe(...file(revision));
    const started = start.toISOString(), finished = end.toISOString();
    // Each completion reloads the saved state, as a new run process does.
    return saveTaskRun(findJob(job.id), { started, finished, outcome, reply: "Daily check " + finished + " https://example.test/private" },
      readings.result(), [], () => "fixture-report");
  }
  return { job, record };
}

test("the first run on a new local day includes both mornings and reloads keep that digest intact", async t => {
  const { job, record } = digestFixture(t);
  const at = (day, minute) => new Date(2027, 0, day, 8, minute);
  assert.equal((await record(at(1, 0), at(1, 2))).notify, false);
  const morning = await record(at(2, 0), at(2, 1), "two");
  assert.equal(morning.notify, true);
  assert.match(morning.summary, /2 runs · 1 with changes · 0 needing attention/);
  const { digest } = taskHistory(job.id);
  assert.equal(digest.summary, morning.summary);
  assert.equal(digest.at, at(2, 1).toISOString());
  assert.deepEqual(digest.results.map(row => row.at), [at(1, 2).toISOString(), at(2, 1).toISOString()]);
  assert.doesNotMatch(JSON.stringify(digest), /private/);
  assert.equal((await record(at(2, 3), at(2, 3), "two")).notify, false);
  assert.deepEqual(taskHistory(job.id).digest, digest);
  const failure = await record(at(2, 4), at(2, 5), "two", "Failed");
  assert.equal(failure.notify, true);
  assert.equal(failure.summary, undefined);
  assert.deepEqual(taskHistory(job.id).digest, digest);
  assert.equal((await record(at(2, 6), at(2, 7), "three")).notify, false);
  assert.equal((await record(at(2, 8), at(2, 9), "three")).notify, false);
  const full = await record(at(3, 0), at(3, 2), "four");
  assert.match(full.summary, /5 runs · 2 with changes · 1 needing attention/);
  const next = taskHistory(job.id).digest;
  assert.equal(next.summary, full.summary);
  assert.ok(next.results.some(row => row.result.includes("Daily check " + at(2, 5).toISOString())));
  assert.ok(next.results.some(row => row.result.includes("Changed since")));
  assert.doesNotMatch(JSON.stringify(next), /private/);
  assert.equal((await record(at(3, 3), at(3, 3), "four")).notify, false);
  assert.deepEqual(taskHistory(job.id).digest, next);
  const following = await record(at(4, 0), at(4, 1), "four");
  assert.match(following.summary, /2 runs · 0 with changes/);
  assert.equal(taskHistory(job.id).digest.results.length, 2);
  assert.ok(taskHistory(job.id).digest.results.every(row => row.at > next.at));
  updateJob(job.id, { notificationMode: "always" });
  assert.equal(findJob(job.id).continuity.digest, undefined);
});

test("a new run process can deliver a timestamp-only digest once, retaining its pending results", async t => {
  const { job, record } = digestFixture(t);
  const evening = new Date(2027, 0, 30, 23, 59);
  await record(evening);
  updateJobs(jobs => jobs.map(entry => {
    const { day, ...digest } = entry.continuity.digest;
    return { ...entry, continuity: { ...entry.continuity, digest } };
  }));
  const midnight = new Date(2027, 0, 31).toISOString();
  const href = path => JSON.stringify(new URL(path, import.meta.url).href);
  const guard = new URL("./helpers/machine-guard.js", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--import=" + guard, "--input-type=module", "-e", `
    import { findJob } from ${href("../src/schedule.js")};
    import { saveTaskRun } from ${href("../src/task-continuity.js")};
    import { observeTask } from ${href("../src/task-observations.js")};
    const job = findJob(${JSON.stringify(job.id)});
    const at = ${JSON.stringify(midnight)};
    const reads = observeTask(Date.parse(at));
    reads.observe(...${JSON.stringify(file("one"))});
    const result = await saveTaskRun(job, { started: at, finished: at, outcome: "Finished", reply: "Midnight" },
      reads.result(), [], () => "fixture-report");
    console.log(result.summary);
  `], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /2 runs · 0 with changes/);
  const { digest } = taskHistory(job.id);
  assert.deepEqual(digest.results.map(row => row.at), [evening.toISOString(), midnight]);
  assert.equal((await record(new Date(2027, 0, 31, 8))).notify, false);
  assert.deepEqual(taskHistory(job.id).digest, digest);
});

test("ten 08:00 starts with alternating run times produce a digest each new day through spring forward", async t => {
  const { job, record } = digestFixture(t);
  const mornings = [];
  for (let day = 10; day < 20; day++) {
    const start = new Date(2027, 2, day, 8);
    const end = new Date(2027, 2, day, 8, day % 2 ? 1 : 2);
    const saved = await record(start, end);
    if (saved.notify) mornings.push(new Date(taskHistory(job.id).digest.at).getDate());
  }
  assert.deepEqual(mornings, [11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.match(taskHistory(job.id).digest.summary, /1 run · 0 with changes/);
});

test("the repeated fall hour and a 25-hour day cannot trigger a second digest before local midnight", async t => {
  const { job, record } = digestFixture(t);
  const first = new Date(2027, 10, 7, 0, 1);
  const late = new Date(2027, 10, 7, 23, 59);
  assert.ok(late - first > 24 * 60 * 60_000);
  for (const at of [first, new Date("2027-11-07T01:30:00-07:00"), new Date("2027-11-07T01:30:00-08:00"), late]) {
    assert.equal((await record(at)).notify, false);
  }
  const midnight = await record(new Date(2027, 10, 8));
  assert.match(midnight.summary, /5 runs/);
  assert.equal(taskHistory(job.id).digest.summary, midnight.summary);
  const catchUp = await record(new Date(2027, 10, 13, 8));
  assert.match(catchUp.summary, /1 run ·/);
  assert.equal((await record(new Date(2027, 10, 13, 9))).notify, false);
});

test("travel across midnight preserves the local date on which the last digest was delivered", async t => {
  const { job, record } = digestFixture(t);
  assert.equal((await record(new Date(2026, 11, 31, 23, 55))).notify, false);
  process.env.TZ = "America/New_York";
  const next = await record(new Date(2027, 0, 1, 3, 5));
  assert.match(next.summary, /2 runs/);
  const saved = taskHistory(job.id).digest;
  process.env.TZ = "Pacific/Honolulu";
  assert.equal((await record(new Date(2027, 0, 1, 0, 5))).notify, false);
  assert.deepEqual(taskHistory(job.id).digest, saved);
  assert.match((await record(new Date(2027, 0, 2, 0, 5))).summary, /2 runs/);
});

test("an unverified action retains the original outcome and alert but cannot advance progress", async () => {
  const job = create({ notificationMode: "attention" });
  await simulate(job, { notes: ["Marker: original", "Outstanding: inspect the first row"] });
  const last = taskHistory(job.id);
  const observations = observeTask(Date.now());
  observations.observe(...file("other"));
  const time = new Date().toISOString();
  const result = await saveTaskRun(findJob(job.id), { started: time, finished: time, outcome: "Finished",
    reply: "Submitted once.", actionCounts: { attempted: 1, verified: 0 } }, observations.result(),
  [{ text: "Marker: discard" }, { text: "Processed: discard" }, { text: "Outstanding: inspect the second row" }], () => "stored");
  assert.equal(result.record.outcome, "Finished");
  assert.equal(result.notify, true);
  const current = taskHistory(job.id);
  assert.deepEqual(current.verified, last.verified);
  assert.deepEqual(current.markers, ["original"]);
  assert.deepEqual(current.processed, []);
  assert.deepEqual(current.outstanding, ["inspect the first row", "inspect the second row"]);
  assert.match(current.last.comparison, /needs verification/);
});

test("even a full set of long, escaped notes reaches the next run as valid, bounded data", async () => {
  const job = create();
  const notes = ["Processed", "Observation", "Outstanding", "Marker"].flatMap((label, index) =>
    Array.from({ length: [14, 6, 6, 4][index] }, (_, i) => label + ": " + i + " " + '"'.repeat(200)));
  await simulate(job, { notes });
  const prompt = taskContext(findJob(job.id));
  const context = JSON.parse(prompt.split("\n").at(-1));
  assert.ok(prompt.length < 5500);
  for (const key of ["processed", "observations", "outstanding", "markers"]) assert.ok(context[key].length, key);
});

test("daily brief comparisons follow checked mail and calendar results across changing date windows and missing pages", async t => {
  const { appService } = await import("../src/apps/index.js");
  const { briefFields, BRIEF_REQUEST } = await import("../src/daily-brief.js");
  const job = create({ prompt: BRIEF_REQUEST, ...briefFields("google"), notificationMode: "changes" });
  const account = { account: "test@example.invalid", scheduled: true, granted: ["gmail", "calendar"] };
  t.mock.method(appService, "directory", () => ({ apps: [{ id: "google", connection: account }] }));
  t.mock.method(appService, "connected", () => [{ app: "google", name: "Workspace fixture", actions: [
    { name: "gmail_search", description: "Mail" }, { name: "calendar_events", description: "Calendar" },
  ] }]);
  let events = [], more = false;
  t.mock.method(appService, "read", async args => ({ app: "google", action: args.action, checked_at: new Date().toISOString(),
    data: { items: args.action === "calendar_events" ? events : [], more, range: args.query } }));
  const notices = [];
  function check(day) {
    const api = recordingProvider(step("load_tools", { groups: ["apps"] }), step("apps_list", { app: "google" }),
      step("app_read", { app: "google", action: "gmail_search", query: "after:2027/01/" + day }),
      step("app_read", { app: "google", action: "calendar_events", query: "2027-01-" + day }),
      final("Daily check complete."));
    return realRun(job, api.api, notices);
  }
  assert.equal((await check(10)).outcome, "Finished");
  assert.equal((await check(11)).outcome, "Finished");
  assert.equal(notices.length, 0);
  const previous = taskHistory(job.id);
  assert.equal(previous.last.comparison, "No change in verified checks");
  assert.deepEqual(previous.verified.checks.toSorted(), ["Calendar · 0 items", "Mail · 0 items"]);
  more = true;
  events = [{ title: "Private appointment", time: "2027-02-01T09:00:00Z" }];
  assert.equal((await check(12)).outcome, "Partial");
  assert.deepEqual(taskHistory(job.id).verified, previous.verified);
  more = false;
  assert.equal((await check(13)).outcome, "Finished");
  assert.match(taskHistory(job.id).last.changes[0], /Calendar.*0 → 1/);
  events[0].time = "2027-02-01T10:00:00Z";
  await check(14);
  assert.match(taskHistory(job.id).last.changes[0], /contents changed/);
  assert.equal(notices.length, 3);
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), /Private appointment/);
});

test("a Google brief keeps its last verified counts on malformed HTTP 200s and accepts genuine empty pages", async t => {
  const { appService } = await import("../src/apps/index.js");
  const { createAppService } = await import("../src/apps/service.js");
  const { GOOGLE_APP } = await import("../src/apps/google.js");
  const { briefFields, BRIEF_REQUEST } = await import("../src/daily-brief.js");
  const job = create({ prompt: BRIEF_REQUEST, ...briefFields("google"), notificationMode: "changes" });
  const account = { app: "google", account: "test@example.invalid", scheduled: true, granted: ["gmail", "calendar"] };
  let mail, calendar;
  const service = createAppService({
    catalog: [GOOGLE_APP], googleAccess: previous => previous,
    accounts: { current: () => account, list: () => new Map([["google", account]]),
      load: async () => ({ accessToken: "fixture-only", granted: account.granted }) },
    fetchImpl: async url => {
      const { pathname } = new URL(url);
      if (pathname.endsWith("/messages")) return Response.json(mail);
      if (pathname.endsWith("/messages/m1")) return Response.json({ id: "m1", threadId: "t1" });
      if (pathname.endsWith("/events")) return Response.json(calendar);
      throw new Error("Unexpected fixture request");
    },
  });
  for (const method of ["directory", "connected", "read"]) t.mock.method(appService, method, service[method]);
  const check = (inbox, events) => {
    mail = inbox;
    calendar = events;
    return realRun(job, recordingProvider(step("load_tools", { groups: ["apps"] }), step("apps_list", { app: "google" }),
      step("app_read", { app: "google", action: "gmail_search", query: "in:inbox" }),
      step("app_read", { app: "google", action: "calendar_events", query: "2027-01-10/2027-01-11" }),
      final("Daily check complete.")).api);
  };
  const inbox = { messages: [{ id: "m1" }] }, events = { items: [{ id: "e1" }] };
  assert.equal((await check(inbox, events)).outcome, "Finished");
  const previous = taskHistory(job.id);
  assert.deepEqual(previous.verified.checks.toSorted(), ["Calendar · 1 item", "Mail · 1 item"]);
  for (const malformed of [null, {}, [{ id: "m1" }, null], [{ id: "" }]]) {
    for (const [messages, appointments, missing] of [
      [{ messages: malformed }, events, /Mail unavailable.*Calendar checked/],
      [inbox, { items: malformed }, /Mail checked.*Calendar unavailable/],
    ]) {
      const result = await check(messages, appointments);
      assert.equal(result.outcome, "Partial");
      assert.match(result.reply, missing);
      assert.deepEqual(taskHistory(job.id).verified, previous.verified);
      assert.deepEqual(taskHistory(job.id).last.changes, []);
    }
  }
  assert.equal((await check({ messages: [] }, { items: [] })).outcome, "Finished");
  assert.deepEqual(taskHistory(job.id).last.changes.toSorted(), ["Calendar · 1 → 0 items", "Mail · 1 → 0 items"]);
  assert.equal((await check({}, {})).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  assert.deepEqual(taskHistory(job.id).verified.checks.toSorted(), ["Calendar · 0 items", "Mail · 0 items"]);
});

test("a task reassigned while running cannot post the former owner's report to its new owner", async () => {
  const job = create(), owner = create({ kind: "bot" });
  const run = await simulate(job, { notes: ["Marker: private to original owner"], during: () =>
    updateJobs(jobs => jobs.map(current => current.id === job.id ? { ...current, ownerBotId: owner.id } : current)) });
  assert.equal(findJob(job.id).ownerBotId, owner.id);
  assert.equal(run.outcome, "Removed");
  assert.equal(run.notice, undefined);
  assert.equal(taskHistory(job.id).revision, null);
  assert.deepEqual(listRuns(job.id), []);
});

test("attention-only alerts catch a request after a long introduction and skip negated requests", async () => {
  const job = create({ notificationMode: "attention" });
  const notifications = [];
  for (const reply of ["No action needed.", "Nothing needs your attention.", "No approval is required.", "No items need review."]) {
    await simulate(job, { reply, notifications });
  }
  assert.equal(notifications.length, 0);
  for (const reply of ["This needs review.", "Report complete. ".repeat(25) + "Please confirm the date.", "Approval is required."]) {
    await simulate(job, { reply, notifications });
  }
  assert.equal(notifications.length, 3);
  assert.match(notifications[1].message, /asks for your attention/);
});

test("real document fingerprints compare fresh files while incomplete reads keep the previous baseline", async () => {
  const job = create({ notificationMode: "changes" });
  const path = join(workspace, "manifest.csv");
  const check = () => realRun(job, recordingProvider(step("extract_document", { path }), final("Read the table.")).api);
  writeFileSync(path, "supply,qty\npencil,5\n");
  assert.equal((await check()).outcome, "Finished");
  const first = taskHistory(job.id);
  assert.deepEqual(first.verified.checks, ["Document · 1 item"]);
  writeFileSync(path, "supply,qty\npencil,6\n");
  assert.match((await check()).notice.message, /contents changed/);
  const updated = taskHistory(job.id);
  for (const result of [
    { complete: false, source_sha256: "a", items: [] },
    { complete: true, source_sha256: "b", items: [], total_items: 5 },
    { complete: true, source_sha256: "c", matches: [], total_matches: 5 },
    { complete: true, source_sha256: "d", warnings: ["Unreadable sheet"] },
  ]) {
    const run = await simulate(job, { steps: [[{ name: "extract_document", args: { path } }, result]], reply: "All quiet." });
    assert.equal(run.outcome, "Partial");
    assert.doesNotMatch(run.reply, /all quiet/i);
    assert.deepEqual(taskHistory(job.id).verified, updated.verified);
  }
});

// Tasks that report what they find, which is most of them: a morning summary
// reads other pages each day, and that is not a gap in it.
const page = (path, extra = {}) => [{ name: "web_fetch", args: { url: "https://example.invalid/" + path } },
  { final_url: "https://example.invalid/" + path, content: "body of " + path, ...extra }];
const command = (text, exit_code = 0) => [{ name: "run_shell", args: { command: text } }, { exit_code, stdout: "out", stderr: "" }];

test("a task that reads an index and that day's article finishes, keeps its notes and still reports changes", async () => {
  const job = create();
  for (const day of [1, 2, 3]) {
    const run = await simulate(job, { steps: [page("index", { content: "list " + day }), page("article-" + day)], reply: "Article " + day + " is out.", notes: ["Marker: " + day] });
    assert.equal(run.outcome, "Finished");
    assert.equal(run.reply, "Article " + day + " is out.");
    assert.deepEqual(taskHistory(job.id).markers, [String(day)]);
    assert.equal(taskHistory(job.id).successes.length, day);
    if (day > 1) assert.deepEqual(taskHistory(job.id).last.changes, ["Web page · contents changed"]);
  }
  assert.equal((await simulate(job, { steps: [page("index", { content: "list 3" }), page("article-3")] })).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks", "the last run is what the next compares with");
});

test("one page of a long list is a result, and an all-clear about it is still not taken as proven", async () => {
  const job = create({ notificationMode: "attention" });
  const notifications = [];
  for (const items of [[{ id: 1 }], [{ id: 2 }]]) {
    const run = await simulate(job, { steps: [app(items, { truncated: true })], reply: "Two invoices need paying this week.", notifications });
    assert.equal(run.outcome, "Finished");
    assert.equal(run.reply, "Two invoices need paying this week.");
  }
  assert.equal(notifications.length, 0);
  const claim = await simulate(job, { steps: [app([], { truncated: true })], reply: "No changes." });
  assert.equal(claim.outcome, "Finished");
  assert.doesNotMatch(claim.reply, /no changes/i);
  assert.equal(taskHistory(job.id).last.comparison, "A source returned only part of its information.");
  // A source read whole before keeps that reading until it is whole again.
  await simulate(job, { steps: [app([{ id: 1 }]), page("index")] });
  await simulate(job, { steps: [app([{ id: 1 }], { truncated: true }), page("index")] });
  await simulate(job, { steps: [app([{ id: 1 }, { id: 2 }]), page("index")] });
  assert.deepEqual(taskHistory(job.id).last.changes, ["gmail search · 1 → 2 items"]);
});

test("a wrong address that was then found elsewhere is not a gap, but a source that disappeared is", async () => {
  const job = create();
  const missing = path => page(path, { http_status: 404, content: "" });
  assert.equal((await simulate(job, { steps: [missing("guess"), page("index")] })).outcome, "Finished");
  assert.equal((await simulate(job, { steps: [page("index"), missing("guess")] })).outcome, "Partial", "nothing was found instead");
  assert.equal((await simulate(job, { steps: [missing("index"), page("other")] })).outcome, "Partial", "it was there last time");
  assert.equal((await simulate(job, { steps: [page("index"), page("down", { http_status: 503 }), page("other")] })).outcome, "Partial");
  assert.equal((await simulate(job, { steps: [page("index", { denied: true }), page("index")] })).outcome, "Partial");
});

test("a command run again after it failed and a search with no match leave a scheduled report whole", async () => {
  const { noteFailedLook } = await import("../src/failed-looks.js");
  const job = create();
  assert.equal((await simulate(job, { steps: [command("report", 2), command("report")] })).outcome, "Finished");
  assert.equal((await simulate(job, { steps: [command("report --bad", 2), command("report")] })).outcome, "Partial", "another command proves nothing about it");
  assert.equal((await simulate(job, { steps: [command("report"), command("report --bad", 2)] })).outcome, "Partial");
  const look = command("grep missing log.txt", 1);
  noteFailedLook(look[0]);
  assert.equal((await simulate(job, { steps: [command("report"), look] })).outcome, "Finished");
});

test("a source that failed stays a gap when a different one worked", async () => {
  const job = create();
  const outcome = async (...steps) => (await simulate(job, { steps })).outcome;
  const file = (path, result) => [{ name: "read_file", args: { path } }, result ?? { content: "text", revision: path }];
  const missing = { error: "no such file", failure: "not_found" };
  assert.equal(await outcome(file("sales.csv", missing), file("costs.csv")), "Partial");
  assert.equal(await outcome(file("sales.csv", missing), file("archive/sales.csv")), "Finished");
  const site = host => "https://" + host + ".example.invalid/";
  const open = (host, tab, extra) => [{ name: "browser", args: { operation: "open", url: site(host) } }, { ok: true, url: site(host), tab, ...extra }];
  const read = (host, tab) => [{ name: "browser", args: { operation: "read", tab } }, { ok: true, url: site(host), tab, offset: 0, text: "page", total_chars: 4 }];
  const timedOut = { ok: undefined, error: "The page could not be loaded: timeout." };
  assert.equal(await outcome(open("a", "1", timedOut), open("b", "2"), read("b", "2")), "Partial");
  assert.equal(await outcome(open("a", "1", timedOut), open("b", "1"), read("b", "1")), "Partial", "the same tab");
  assert.equal(await outcome(open("a", "1", timedOut), open("a", "1"), read("a", "1")), "Finished");
  assert.equal(await outcome(page("x", { http_status: 404, content: "" }),
    [{ name: "web_fetch", args: { url: site("other") } }, { final_url: site("other"), content: "body" }]), "Partial", "another site");
});
