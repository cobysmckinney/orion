// One controlled clock for the stored tasks, approvals and scheduler.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { workspace, quitAfter } = agentFixture("schedule-last-day");
const { CONFIG_DIR, SCHEDULE_PATH } = await import("../src/constants.js");
const { saveConfigAsync, schedulingState } = await import("../src/config.js");
const { addJob, checkScheduleImport, convertJobToBot, describeJob, findJob, isRunNow, jobIdsForPruning, listScheduledTasksTool,
  queueJobRun, readJobs, removeJob, setJobEnabled, updateJob } = await import("../src/schedule.js");
const { runJobHere, startScheduler } = await import("../src/scheduler.js");
const { taskHistory, resetTaskHistory } = await import("../src/task-continuity.js");
const { holdsStoreLock } = await import("../src/store-file.js");
const { listRuns, writeRunRecord } = await import("../src/run-records.js");
const { createBot, tasksOf } = await import("../src/bots.js");
const { upcomingRuns } = await import("../src/schedule-preview.js");
const { previewTimes, previewStateText } = await import("../src/desktop/renderer/schedule-preview-view.js");
const { botStatus } = await import("../src/desktop/renderer/bots-view.js");
const { scheduleView, createJobFromDesktop, jobActionFromDesktop } = await import("../src/desktop/data.js");
const { createAgent } = await import("../src/agent.js");
const { recordingProvider, callsWith, final } = await import("./helpers/model-replies.js");
const { addApprovalRule } = await import("../src/approvals.js");
const { default: feature } = await import("../src/features/bots.js");

const zone = "America/Los_Angeles";
const local = (day, hour = 0, minute = 0) => new Date(2027, 2, day, hour, minute).getTime();
const iso = at => new Date(at).toISOString();
const friday = "2027-03-12";
const fields = { name: "Delivery", prompt: "Check the delivery.", schedule: "0 9 * * 1-5" };
const add = changes => addJob({ ...fields, workspace, lastDay: friday, ...changes });
const disk = () => JSON.parse(readFileSync(SCHEDULE_PATH, "utf8"));
const legacySave = jobs => writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs }));
let now, clock;
beforeEach(t => {
  removeTree(CONFIG_DIR);
  const previous = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  now = local(11, 8);
  clock = () => now;
  t.mock.method(Date, "now", () => clock());
});

function scheduler(t, options = {}) {
  const starts = [];
  const loop = startScheduler({ intervalMs: 60_000, role: "desktop",
    runJob: async job => { starts.push([job.id, now]); return { outcome: "Finished", quiet: true }; }, ...options });
  const stop = async () => { loop.stop(); await loop.idle(); };
  t.after(stop);
  return { starts, stop, tick: async at => { now = at; await loop.tick(); }, wake: loop.resumed };
}

function ended(job, runs) {
  const saved = findJob(job.id);
  assert.equal(saved.enabled, false);
  assert.equal(saved.disabled_reason, "ended");
  assert.equal(saved.next_run_at, null);
  assert.equal(saved.run_now_at, undefined);
  assert.equal(saved.waiting_for_network, undefined);
  assert.equal(saved.runs, runs);
  return saved;
}

test("a Friday Last day previews only Thursday and Friday, validates real dates and rejects ineligible first starts", () => {
  const preview = previewTimes(fields.schedule, null, now, friday);
  assert.equal(preview.zone, zone);
  assert.deepEqual(preview.runs.map(run => run.at), [local(11, 9), local(12, 9)]);
  assert.deepEqual(upcomingRuns(fields.schedule, { now: local(13), first: local(12, 9), lastDay: friday }), []);
  assert.deepEqual(upcomingRuns("every 30m", { now: local(12, 23), lastDay: friday }).map(run => run.at), [local(12, 23, 30)]);
  assert.equal(previewTimes("every 1d", null, now, "2028-02-29").runs.length, 3);
  for (const lastDay of ["2027-02-29", "2027-13-01", "2027-03-32", "2027-3-12", "", "2027-03-12T09:00", null, 42]) {
    assert.throws(() => add({ lastDay }), /valid Last day/);
  }
  assert.throws(() => add({ schedule: "at 2027-03-11 09:00" }), /repeating tasks/);
  assert.throws(() => add({ kind: "bot" }), /repeating tasks/);
  assert.throws(() => add({ schedule: "0 9 * * 1" }), /before the first automatic run/);
  assert.match(previewTimes("every 2d", null, now, friday).error, /before the first automatic run/);
  assert.deepEqual(readJobs(), []);
});

test("Friday starts once, finishes across midnight and keeps its Activity reports through a manual Saturday run", async t => {
  const job = add();
  const starts = [];
  const { tick } = scheduler(t, { runJob: async current => {
    starts.push(now);
    const started = iso(now);
    if (now === local(12, 9)) {
      now = local(13);
      assert.equal(ended(job, 1).last_status, "running");
    }
    const runRecord = writeRunRecord(current, { started, finished: iso(now), outcome: "Finished", reply: "Delivery checked." });
    return { outcome: "Finished", runRecord };
  } });
  await tick(local(11, 9));
  assert.equal(findJob(job.id).next_run_at, iso(local(12, 9)));
  await tick(local(12, 9));
  assert.equal(ended(job, 2).last_status, "Finished");
  await tick(local(13, 9));
  assert.deepEqual(starts, [local(11, 9), local(12, 9)]);
  assert.throws(() => setJobEnabled(job.id, true), /ended/);
  assert.match(describeJob(findJob(job.id)), /Ended/);
  const queued = queueJobRun(job.id);
  assert.ok(queued.pause_after_run && isRunNow(queued));
  assert.throws(() => setJobEnabled(job.id, true), /ended/);
  const manual = scheduleView().jobs[0];
  assert.equal(previewTimes(job.schedule, manual, now).runs.length, 1);
  await tick(now);
  await tick(local(15, 9));
  assert.deepEqual(starts, [local(11, 9), local(12, 9), local(13, 9)]);
  ended(job, 3);
  const view = scheduleView().jobs[0];
  assert.equal(view.id, job.id);
  assert.equal(view.lastDay, friday);
  assert.equal(botStatus(view).label, "Ended");
  assert.equal(view.recentRuns.length, 3);
  assert.equal(listRuns(job.id)[1].report, "Delivery checked.");
  assert.ok(jobIdsForPruning().has(job.id));
  assert.deepEqual(listScheduledTasksTool().jobs[0].next_runs, []);
});

test("the clock crosses midnight only after the scheduler holds the schedule file lock", async t => {
  const job = add();
  let checked = false;
  clock = () => {
    if (checked && holdsStoreLock(SCHEDULE_PATH)) now = local(13);
    return now;
  };
  const { starts, tick } = scheduler(t, { networkReady: async () => { checked = true; return true; } });
  await tick(local(12, 9));
  assert.equal(now, local(13));
  assert.deepEqual(starts, []);
  assert.equal(ended(job, 0).last_run_at, null);
});

test("sleep, a network timeout, restart and a clock rollback cannot spend a missed slot", async t => {
  const job = add();
  const before = scheduler(t, { networkReady: async () => false });
  await before.tick(local(12, 23, 50));
  assert.equal(findJob(job.id).waiting_for_network, job.next_run_at);
  before.wake();
  await before.tick(local(13, 1));
  assert.deepEqual(before.starts, []);
  ended(job, 0);
  await before.stop();
  assert.equal(disk().boundedTasks[0].disabled_reason, "ended");
  const after = scheduler(t);
  await after.tick(local(15, 9));
  await after.tick(local(12, 9));
  assert.deepEqual(after.starts, []);
  assert.equal(ended(job, 0).last_run_at, null);
  assert.equal(updateJob(job.id, { name: "Renamed" }).enabled, false);
});

test("global review crossing Last day cannot authorize a late catch-up or suppress a later Run now", async t => {
  const job = add();
  await saveConfigAsync({ SCHEDULER_ENABLED: "0" });
  now = local(12, 23);
  const resume = reviewMissed => saveConfigAsync({ SCHEDULER_ENABLED: "1" }, { reviewMissed });
  await assert.rejects(resume(({ timers }) => {
    assert.deepEqual(timers.map(row => row.name), [job.name]);
    now = local(13);
    return "include";
  }), /schedule changed/);
  assert.equal(schedulingState().enabled, false);
  ended(job, 0);
  await resume(() => assert.fail("No automatic run remains to review."));
  const { starts, tick } = scheduler(t);
  await tick(now);
  assert.deepEqual(starts, []);
  queueJobRun(job.id);
  await tick(now);
  await tick(now + 60000);
  assert.deepEqual(starts, [[job.id, local(13)]]);
  ended(job, 1);
});

test("a paused interval can resume through Friday, and a queued manual request survives the cutoff only once", async t => {
  const job = add({ schedule: "every 30m" });
  const { starts, tick } = scheduler(t);
  setJobEnabled(job.id, false);
  now = local(12, 20);
  assert.equal(setJobEnabled(job.id, true).next_run_at, iso(local(12, 20, 30)));
  setJobEnabled(job.id, false);
  queueJobRun(job.id);
  await tick(local(13, 1));
  await tick(local(13, 2));
  assert.deepEqual(starts, [[job.id, local(13, 1)]]);
  ended(job, 1);
  assert.throws(() => setJobEnabled(job.id, true), /ended/);
});

test("an older writer seeing only an empty jobs list cannot lose or start a standalone bounded task", async t => {
  const job = add();
  const started = iso(now - 60_000);
  writeRunRecord(job, { started, finished: started, outcome: "Finished", reply: "Earlier report." });
  queueJobRun(job.id);
  const stored = disk();
  assert.deepEqual(stored.jobs, []);
  assert.equal(stored.boundedTasks[0].last_day, friday);
  assert.equal(stored.boundedTasks[0].id, job.id);
  assert.throws(() => checkScheduleImport(JSON.stringify({ jobs: stored.boundedTasks })), /separately/);
  for (const last_day of [undefined, "2027-02-29"]) {
    const boundedTasks = [{ ...stored.boundedTasks[0], last_day }];
    assert.throws(() => checkScheduleImport(JSON.stringify({ jobs: [], boundedTasks })), /valid Last day/);
  }
  legacySave([]);
  const paused = findJob(job.id);
  assert.equal(paused.recovered_paused, true);
  assert.equal(paused.enabled, false);
  assert.equal(paused.next_run_at, null);
  assert.equal(paused.run_now_at, undefined);
  assert.equal(paused.last_day, friday);
  assert.throws(() => convertJobToBot(job.id), /Last day/);
  const { starts, tick } = scheduler(t);
  await tick(local(12, 9));
  legacySave([]);
  await tick(local(13));
  assert.deepEqual(starts, []);
  ended(job, 0);
  legacySave([]);
  ended(job, 0);
  assert.equal(scheduleView().jobs[0].lastReport, "Earlier report.");
  removeJob(job.id);
  legacySave([]);
  assert.deepEqual(readJobs(), []);
});

test("a specialist's bounded task keeps its owner and is never a runnable top-level or nested legacy job", () => {
  const bot = createBot({ name: "Deliveries", mission: "Check orders.", workspace });
  const job = add({ botId: bot.id });
  const ordinary = addJob({ ...fields, workspace, botId: bot.id });
  const stored = disk();
  assert.deepEqual(stored.jobs.map(row => row.id), [bot.id]);
  assert.deepEqual(stored.jobs[0].bot_tasks.map(row => row.id), [ordinary.id]);
  assert.equal(stored.boundedTasks[0].ownerBotId, bot.id);
  legacySave(stored.jobs);
  const recovered = findJob(job.id);
  assert.equal(recovered.ownerBotId, bot.id);
  assert.equal(recovered.recovered_paused, true);
  assert.equal(recovered.enabled, false);
  assert.equal(findJob(ordinary.id).enabled, true);
  legacySave([]);
  assert.equal(findJob(job.id), null, "never detach a lost owner's task");
});

test("desktop create and restart compare the preview with the actual local slots under lock", async () => {
  const preview = previewTimes(fields.schedule, null, now, friday);
  const create = { ...fields, lastDay: friday, timingReview: preview.review };
  await assert.rejects(createJobFromDesktop({ ...create, timingReview: undefined }, workspace), /preview/);
  process.env.TZ = "America/New_York";
  await assert.rejects(createJobFromDesktop(create, workspace), /fresh preview/);
  assert.deepEqual(readJobs(), []);
  process.env.TZ = zone;
  const view = await createJobFromDesktop(create, workspace);
  const id = view.jobs[0].id;
  assert.equal(view.jobs[0].nextRunAt, preview.runs[0].iso);
  now = local(13, 8);
  const item = scheduleView().jobs[0];
  assert.equal(item.ended, true);
  assert.deepEqual(previewTimes(fields.schedule, item, now).runs, []);
  const lastDay = "2027-03-16";
  const stale = previewTimes(fields.schedule, item, now, lastDay);
  assert.match(previewStateText({ item, times: stale }), /back on/);
  assert.deepEqual(stale.runs.map(run => run.at), [local(15, 9), local(16, 9)]);
  const save = timingReview => jobActionFromDesktop(id, "edit", { ...fields, lastDay, timingReview });
  await assert.rejects(save(), /preview/);
  assert.throws(() => updateJob(id, { lastDay }), /fresh schedule preview/);
  const other = previewTimes(fields.schedule, { ...item, id: "abc12345" }, now, lastDay);
  await assert.rejects(save(other.review), /fresh preview/);
  now = local(15, 10);
  await assert.rejects(save(stale.review), /fresh preview/);
  ended(item, 0);
  const fresh = previewTimes(fields.schedule, item, now, lastDay);
  const updated = (await save(fresh.review)).jobs[0];
  assert.equal(updated.id, id);
  assert.equal(updated.enabled, true);
  assert.equal(updated.nextRunAt, iso(local(16, 9)));
  const removal = previewTimes(fields.schedule, updated, now, null);
  assert.equal(removal.runs.length, 3);
  await jobActionFromDesktop(id, "edit", { ...fields, lastDay: null, timingReview: removal.review });
  assert.equal(findJob(id).last_day, undefined);
  assert.equal(disk().jobs[0].id, id);
  assert.equal(disk().boundedTasks, undefined);
});

test("changing only the date keeps an active interval's slot and respects an intentional pause", () => {
  const job = addJob({ ...fields, schedule: "every 2h", workspace });
  now += 60_000;
  assert.equal(updateJob(job.id, { lastDay: friday }).next_run_at, job.next_run_at);
  assert.throws(() => updateJob(job.id, { schedule: "at 2027-03-12 11:00" }), /repeating tasks/);
  setJobEnabled(job.id, false);
  assert.equal(updateJob(job.id, { lastDay: "2027-03-13" }).enabled, false);
  now = local(13, 23);
  assert.equal(setJobEnabled(job.id, true).enabled, false);
  ended(job, 0);
});

async function chat(bot, name, args, approve) {
  const approvals = [];
  const ui = recordingUi({ also: ["toolFinished", "beginRun", "endRun"] });
  ui.confirmTool = async (tool, options) => {
    approvals.push({ tool, options });
    return approve();
  };
  const provider = recordingProvider(callsWith(name, args), final("Reviewed."));
  const agent = quitAfter(createAgent(ui, { processHooks: false, executeLlmCall: provider.api, loadCustomTools: async () => [] }));
  await agent.start();
  agent.featureAction("bindBotChat", bot.id);
  await agent.submit("Check the delivery at 9 on weekdays through Friday.");
  return { approvals, result: provider.sent.at(-1).messages.findLast(message => message.role === "tool")?.content };
}

test("chat shows the eligible local starts and requires fresh approval for a bounded task, extension or removal", async () => {
  const bot = createBot({ name: "Orders", mission: "Check orders.", workspace });
  const proposal = { ...fields, last_day: friday };
  addApprovalRule({ tool: "schedule_task", decision: "allow" });
  addApprovalRule({ tool: "update_scheduled_task", decision: "allow" });
  const invalid = await chat(bot, "schedule_task", { ...proposal, last_day: "2027-03-10" }, () => true);
  assert.deepEqual(invalid.approvals, []);
  assert.match(invalid.result, /before the first automatic run/);
  const denied = await chat(bot, "schedule_task", proposal, () => false);
  assert.equal(denied.approvals.length, 1);
  assert.deepEqual(tasksOf(bot.id), []);
  const saved = await chat(bot, "schedule_task", proposal, () => true);
  assert.equal(saved.approvals.length, 1);
  const [{ tool, options }] = saved.approvals;
  assert.equal(options.allowAlways, false);
  assert.equal(tool.reviewRequired, true);
  for (const detail of [zone, friday, "No automatic starts", ...[11, 12].map(day => new Date(local(day, 9)).toLocaleString())]) {
    assert.ok(tool.approval_text.includes(detail), detail);
  }
  assert.match(saved.result, /task_scheduled/);
  const [job] = tasksOf(bot.id);
  const listing = listScheduledTasksTool({}, { state: { botId: bot.id } }).jobs[0];
  assert.equal(listing.last_day, friday);
  assert.equal(listing.time_zone, zone);
  assert.deepEqual(listing.next_runs, [iso(local(11, 9)), iso(local(12, 9))]);
  now = local(13, 8);
  ended(job, 0);
  const edit = { id: job.id, last_day: "2027-03-17" };
  const changed = await chat(bot, "update_scheduled_task", edit, () => {
    updateJob(job.id, { prompt: "Different instructions." });
    return true;
  });
  assert.match(changed.result, /task changed/);
  ended(job, 0);
  const stale = await chat(bot, "update_scheduled_task", edit, () => { now = local(15, 10); return true; });
  assert.match(stale.approvals[0].tool.approval_text, /turns the ended schedule back on/);
  assert.match(stale.result, /fresh preview/);
  ended(job, 0);
  const extended = await chat(bot, "update_scheduled_task", edit, () => true);
  assert.match(extended.result, /task_updated/);
  assert.equal(findJob(job.id).next_run_at, iso(local(16, 9)));
  const remove = await chat(bot, "update_scheduled_task", { id: job.id, last_day: "none" }, () => true);
  assert.match(remove.approvals[0].tool.approval_text, /no end date/);
  assert.equal(findJob(job.id).last_day, undefined);
  assert.equal(tasksOf(bot.id).length, 1);
});

test("a review is single-use, owner-bound and cannot authorize different instructions or an unattended schedule", () => {
  const bot = createBot({ name: "Warehouse", mission: "Check orders.", workspace });
  const context = { state: { botId: bot.id } };
  const args = { ...fields, last_day: friday };
  const review = feature.definitions.find(entry => entry.function.name === "schedule_task").approvalDetail;
  const create = feature.handlers.schedule_task;
  assert.match(create(args, context).error, /preview/);
  review(args, context);
  assert.match(create(args, {}).error, /preview/);
  assert.match(create(args, context).error, /preview/);
  review(args, context);
  args.prompt = "Something else.";
  assert.match(create(args, context).error, /preview/);
  assert.equal(create(args, { ...context, headless: () => true }).not_executed, true);
  assert.deepEqual(tasksOf(bot.id), []);
});

// The real scheduler, run and history. Only the agent's reply is scripted.
function digests(t, changes, during) {
  // A run stamps its start and end with new Date().
  const { Date: Clock } = globalThis;
  globalThis.Date = class extends Clock { constructor(...args) { super(...(args.length ? args : [now])); } };
  t.after(() => { globalThis.Date = Clock; });
  const job = add({ schedule: "0 8,16 * * *", notificationMode: "digest", ...changes });
  const notices = [], runs = [];
  const open = (options = {}) => scheduler(t, { ownerNotifies: true, notify: async notice => { notices.push(notice); },
    runJob: current => {
      runs.push(now);
      return runJobHere(current.id, { createAgent: ui => ({
        approvalMode: "auto", setDirectory() {}, start: async () => {}, quit: async () => {},
        async submit() { await during?.(); ui.message("GIZMO", "Delivery checked."); ui.endRun("Finished"); },
        sessionSnapshot: () => ({ messages: [], taskNotes: [] }),
      }) });
    }, ...options });
  const messages = () => notices.map(notice => notice.message.match(/^Daily digest · \d+ runs?/)?.[0] ?? notice.message);
  return { job, runs, notices, messages, open };
}

test("the last run of the last day sends the digest, and a later Run once never repeats it (#1557)", async t => {
  now = local(11, 7);
  const { job, runs, messages, open } = digests(t);
  const first = open();
  await first.tick(local(11, 8));
  await first.tick(local(11, 16));
  assert.deepEqual(messages(), []);
  await first.tick(local(12, 8));
  assert.deepEqual(messages(), ["Daily digest · 3 runs"]);
  await first.tick(local(12, 16));
  assert.deepEqual(messages(), ["Daily digest · 3 runs", "Daily digest · 1 run"]);
  assert.equal(runs.length, 4);
  ended(job, 4);
  assert.match(taskHistory(job.id).digest.summary, /1 run ·/);
  assert.equal(findJob(job.id).continuity.digest.runs, 0);
  await first.stop();
  const later = open();
  await later.tick(local(13, 8));
  await later.tick(local(14, 8));
  assert.equal(messages().length, 2);
  // That run is new. It reports itself and nothing sent before.
  queueJobRun(job.id);
  await later.tick(local(14, 9));
  await later.tick(local(14, 10));
  assert.deepEqual(messages().slice(2), ["Daily digest · 1 run"]);
});

test("a task whose runs all fall on one day sends one digest with the last of them (#1557)", async t => {
  now = local(12, 7);
  const { job, messages, open } = digests(t, { schedule: "0 8,12,16 * * *" });
  const { tick } = open();
  await tick(local(12, 8));
  await tick(local(12, 12));
  assert.deepEqual(messages(), []);
  await tick(local(12, 16));
  assert.deepEqual(messages(), ["Daily digest · 3 runs"]);
  await tick(local(13, 8));
  assert.equal(messages().length, 1);
  ended(job, 3);
});

for (const missed of ["asleep", "restart", "paused task", "skipped on resume"]) {
  test(`a missed final run still leads to one digest · ${missed} (#1557)`, async t => {
    now = local(12, 7);
    const { job, runs, notices, messages, open } = digests(t);
    let loop = open();
    await loop.tick(local(12, 8));
    assert.deepEqual(messages(), []);
    const reviewed = findJob(job.id).last_run_stem;
    if (missed === "restart") { await loop.stop(); loop = null; }
    if (missed === "paused task") setJobEnabled(job.id, false);
    if (missed === "skipped on resume") {
      await saveConfigAsync({ SCHEDULER_ENABLED: "0" });
      now = local(12, 17);
      await loop.tick(now);
      await saveConfigAsync({ SCHEDULER_ENABLED: "1" }, { reviewMissed: () => "now" });
    }
    // A page that reads the schedule first can be the one to end it.
    now = local(13);
    ended(job, 1);
    if (!loop) {
      // An owner that cannot announce anything leaves the digest for the next.
      const silent = open({ notify: null });
      await silent.tick(local(13, 1));
      await silent.stop();
    }
    loop ??= open();
    await loop.tick(local(13, 8));
    assert.deepEqual(messages(), ["Daily digest · 1 run"]);
    assert.equal(notices[0].job.id, job.id);
    assert.equal(notices[0].result.runRecord, reviewed + ".md");
    assert.match(taskHistory(job.id).digest.summary, /1 run ·/);
    assert.equal(taskHistory(job.id).digest.results.length, 1);
    await loop.tick(local(13, 9));
    await loop.stop();
    await open().tick(local(14, 8));
    assert.equal(messages().length, 1);
    assert.equal(runs.length, 1);
  });
}

for (const [days, sent] of [[7, 1], [8, 0]]) {
  test(`a digest left open for ${days} days is ${sent ? "still sent" : "cleared without an alert"} (#1557)`, async t => {
    now = local(12, 7);
    const { job, messages, open } = digests(t);
    const before = open();
    await before.tick(local(12, 8));
    await before.stop();
    const { tick } = open();
    await tick(local(12 + days, 9));
    assert.equal(messages().length, sent);
    assert.equal(findJob(job.id).continuity.digest.runs, 0);
    assert.match(taskHistory(job.id).digest.summary, /1 run ·/);
    await tick(local(12 + days, 10));
    assert.equal(messages().length, sent);
  });
}

test("a final run that crashes or loses its folder still delivers the digest it closes (#1557)", async t => {
  for (const failure of ["crash", "folder"]) {
    now = local(12, 7);
    const { job, notices, open } = digests(t, { name: failure, ...(failure === "folder" && { workspace: workspace + "-gone" }) });
    let crash = false;
    const run = current => crash ? { outcome: "Crashed", error: "gone" } : runJobHere(current.id, { createAgent: () => assert.fail("no folder") });
    const loop = open({ runJob: run });
    crash = failure === "crash";
    await loop.tick(local(12, 8));
    await loop.tick(local(12, 16));
    await loop.tick(local(13, 8));
    assert.equal(notices.length, 2);
    assert.doesNotMatch(notices[0].message, /Daily digest/);
    assert.match(notices[1].message, /^Daily digest · 2 runs .*2 needing attention\. (?:Crashed|Failed)/);
    await loop.stop();
    removeJob(job.id);
  }
});

test("a final run interrupted with its scheduler sends its digest once, from the next owner (#1557)", async t => {
  now = local(12, 7);
  const { job, messages, open } = digests(t);
  const before = open();
  await before.tick(local(12, 8));
  await before.stop();
  let abandoned;
  const crashed = open({ notify: null, runJob: async () => { abandoned = disk(); return { outcome: "Finished", quiet: true }; } });
  await crashed.tick(local(12, 16));
  await crashed.stop();
  writeFileSync(SCHEDULE_PATH, JSON.stringify(abandoned));
  const { tick } = open();
  await tick(local(12, 17));
  await tick(local(13, 8));
  assert.deepEqual(messages(), ["Daily digest · 2 runs"]);
});

test("extending the last day during the final run keeps counting to the new one (#1557)", async t => {
  now = local(12, 7);
  let extend = false;
  const { job, messages, open } = digests(t, {}, async () => {
    if (!extend) return;
    extend = false;
    const item = scheduleView().jobs[0];
    const { review } = previewTimes(job.schedule, item, now, "2027-03-13");
    updateJob(job.id, { lastDay: "2027-03-13", timingReview: review });
  });
  const { tick } = open();
  await tick(local(12, 8));
  extend = true;
  await tick(local(12, 16));
  assert.deepEqual(messages(), []);
  assert.equal(findJob(job.id).enabled, true);
  await tick(local(13, 8));
  assert.deepEqual(messages(), ["Daily digest · 3 runs"]);
  await tick(local(13, 16));
  assert.deepEqual(messages(), ["Daily digest · 3 runs", "Daily digest · 1 run"]);
});

test("a task without a last day waits for the next morning, and a reset history sends nothing (#1557)", async t => {
  now = local(12, 7);
  const { job, messages, open } = digests(t);
  const endless = addJob({ ...fields, name: "Endless", schedule: "0 8,16 * * *", notificationMode: "digest", workspace });
  const always = add({ name: "Always", schedule: "0 8,16 * * *" });
  const loop = open();
  await loop.tick(local(12, 8));
  assert.equal(messages().length, 1, "only the task that always alerts");
  await loop.tick(local(12, 16));
  assert.equal(messages().filter(text => text === "Daily digest · 2 runs").length, 1);
  assert.equal(findJob(endless.id).continuity.digest.runs, 2);
  await loop.tick(local(13, 8));
  assert.equal(messages().filter(text => text === "Daily digest · 3 runs").length, 1, "without a last day the next morning sends it");
  assert.equal(findJob(always.id).disabled_reason, "ended");
  // A reset history has nothing left to send.
  await resetTaskHistory(job.id, taskHistory(job.id).revision);
  const count = messages().length;
  await loop.tick(local(13, 9));
  assert.equal(messages().length, count);
});
