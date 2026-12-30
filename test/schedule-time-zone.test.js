// Move the computer's local clock while the store, editor and scheduler
// are open. Only the time zone of this test process changes.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("schedule-zone");
const { CONFIG_DIR, SCHEDULE_PATH } = await import("../src/constants.js");
const { startScheduler } = await import("../src/scheduler.js");
const { addJob, findJob, isRunNow, readJobs, queueJobRun, setJobEnabled, updateJob } = await import("../src/schedule.js");
const { createBot, updateBot } = await import("../src/bots.js");
const { scheduleView } = await import("../src/desktop/data.js");
const { botsView } = await import("../src/desktop/bots-data.js");
const { previewTimes, CLOCK_NOTES } = await import("../src/desktop/renderer/schedule-preview-view.js");
const { describeSchedule } = await import("../src/desktop/renderer/schedule-view.js");

const east = "America/New_York", west = "America/Los_Angeles";
const initial = Date.parse("2027-01-04T00:00:00Z"); // Sunday evening in the US
const iso = time => new Date(time).toISOString();
const local = (...parts) => new Date(...parts).getTime();
const task = (schedule, lastDay) => addJob({ name: "Check", schedule, prompt: "Check.", workspace, lastDay });
const next = job => Date.parse(findJob(job.id).next_run_at);
let now;
beforeEach(t => {
  removeTree(CONFIG_DIR);
  const previous = process.env.TZ;
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  process.env.TZ = east;
  now = initial;
  t.mock.method(Date, "now", () => now);
});

function clock(t, options = {}) {
  const starts = [];
  const loop = startScheduler({ intervalMs: 60_000, role: "desktop", ...options,
    runJob: async job => { starts.push([job.id, now]); return { outcome: "Finished", quiet: true }; },
  });
  t.after(async () => { loop.stop(); await loop.idle(); });
  return { starts, tick: async time => { now = time; await loop.tick(); } };
}

test("8 AM follows the local calendar, with no 5 AM run, false clock warning or repeat after travel", async t => {
  const daily = task("0 8 * * *");
  const weekdays = task("00 08 * * MON-FRI");
  const weekly = task("0 8 * * 1");
  const monthly = task("0 8 4 * *");
  const bot = createBot({ name: "Morning", mission: "Check.", workspace, schedule: "0 8 * * mon",
    firstTask: { name: "Brief", prompt: "Read.", schedule: "0 8 * * 1-5" } });
  const jobs = readJobs();
  assert.equal(jobs.length, 6);
  const earlier = scheduleView().jobs[0];
  const label = describeSchedule(daily.schedule);
  const original = previewTimes(daily.schedule, earlier, now).runs[0];
  assert.equal(original.at, Date.UTC(2027, 0, 4, 13));
  process.env.TZ = west;
  now = Date.UTC(2027, 0, 4, 12);
  const expected = local(2027, 0, 4, 8);
  assert.equal(describeSchedule(daily.schedule), label);
  assert.equal(botsView().bots[0].nextRunAt, iso(expected));
  for (const item of [earlier, ...scheduleView().jobs]) {
    const preview = previewTimes(item.schedule, item, now).runs[0];
    assert.equal(preview.at, expected);
    assert.equal(preview.note, "");
    assert.equal(preview.text, new Date(expected).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit", timeZoneName: "short" }));
    assert.equal(preview.iso, iso(expected));
  }
  const { starts, tick } = clock(t);
  await tick(original.at + 1_000);
  assert.deepEqual(starts, []);
  await tick(expected + 1_000);
  assert.deepEqual(starts, jobs.map(job => [job.id, expected + 1_000]));
  // Traveling farther west puts today's 08:00 in the future again.
  process.env.TZ = "Pacific/Honolulu";
  await tick(local(2027, 0, 4, 8, 1));
  assert.equal(starts.length, jobs.length);
  assert.equal(next(daily), local(2027, 0, 5, 8));
  assert.equal(next(weekdays), local(2027, 0, 5, 8));
  assert.equal(next(weekly), local(2027, 0, 11, 8));
  assert.equal(next(bot), local(2027, 0, 11, 8));
  assert.equal(next(monthly), local(2027, 1, 4, 8));
});

test("moving east catches up once at the new local time, even before the old due instant", async t => {
  process.env.TZ = west;
  const daily = task("0 8 * * *");
  const original = next(daily);
  process.env.TZ = east;
  const { starts, tick } = clock(t);
  const missed = local(2027, 0, 4, 8, 45);
  const item = scheduleView().jobs[0];
  const { runs } = previewTimes(daily.schedule, item, missed);
  assert.match(runs[0].text, /^Due since/);
  assert.equal(runs[0].at, local(2027, 0, 4, 8));
  await tick(missed);
  await tick(original);
  assert.deepEqual(starts, [[daily.id, missed]]);
  assert.equal(next(daily), runs[1].at);
});

test("a legacy UTC slot keeps its intended weekday across midnight and survives edits by either writer", async t => {
  const job = task("30 0 * * mon");
  const old = { ...job, waiting_for_network: job.next_run_at, run_now_at: "unused" };
  // Files written before local slot metadata, and an older writer which
  // advanced the UTC slot while leaving newer fields behind.
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs: [old], futureField: 1 }));
  process.env.TZ = west;
  const slot = local(2027, 0, 4, 0, 30);
  assert.equal(next(job), slot);
  assert.equal(scheduleView().jobs[0].waitingForNetwork, false);
  const moved = updateJob(job.id, { name: "Monday", schedule: "30 0 * * 1" });
  assert.equal(moved.next_run_at, iso(slot));
  const stored = JSON.parse(readFileSync(SCHEDULE_PATH, "utf8"));
  assert.equal(stored.futureField, 1);
  assert.equal(stored.jobs[0].next_run_at, iso(slot));
  stored.jobs[0].next_run_at = iso(local(2027, 0, 11, 0, 30));
  writeFileSync(SCHEDULE_PATH, JSON.stringify(stored));
  process.env.TZ = east;
  const { starts, tick } = clock(t);
  await tick(slot);
  assert.deepEqual(starts, []);
  assert.equal(next(job), local(2027, 0, 11, 0, 30));
});

test("a saved occurrence keeps its identity even when the old instant matches another cron hour", async t => {
  now = local(2027, 0, 4, 7);
  const job = task("0 5,8 * * *");
  const old = next(job);
  process.env.TZ = west;
  assert.equal(new Date(old).getHours(), 5);
  const { starts, tick } = clock(t);
  await tick(old);
  assert.deepEqual(starts, []);
  await tick(local(2027, 0, 4, 8));
  assert.deepEqual(starts, [[job.id, now]]);
});

test("intervals, one-offs, queued runs and paused schedules keep their own timing rules", async t => {
  const interval = task("every 1d"), once = task("at 2027-01-04 08:00"), paused = task("0 8 * * *");
  const manual = createBot({ name: "Daily", mission: "Check.", workspace, schedule: "0 8 * * *" });
  setJobEnabled(paused.id, false);
  queueJobRun(manual.id);
  process.env.TZ = west;
  const { starts, tick } = clock(t);
  assert.equal(next(interval), initial + 86_400_000);
  assert.equal(next(once), Date.UTC(2027, 0, 4, 13));
  assert.equal(findJob(paused.id).next_run_at, null);
  assert.equal(isRunNow(updateBot(manual.id, { name: "Updated" })), true);
  assert.equal(next(manual), initial);
  const queued = botsView().bots[0];
  assert.match(previewTimes(queued.schedule, queued, now).runs[0].text, /Background run queued/);
  await tick(initial);
  assert.equal(next(manual), local(2027, 0, 4, 8));
  await tick(Date.UTC(2027, 0, 4, 13));
  assert.deepEqual(starts, [[manual.id, initial], [once.id, now]]);
  assert.equal(findJob(once.id).next_run_at, null);
  assert.equal(setJobEnabled(paused.id, true).next_run_at, iso(local(2027, 0, 4, 8)));
});

test("a zone change during the provider check is rechecked under the claim lock", async t => {
  const job = task("0 8 * * *");
  const { starts, tick } = clock(t, { networkReady: async () => { process.env.TZ = west; return true; } });
  await tick(next(job));
  assert.deepEqual(starts, []);
  assert.equal(next(job), local(2027, 0, 4, 8));
  await tick(next(job));
  assert.deepEqual(starts, [[job.id, now]]);
});

test("a provider check crossing Friday midnight leaves only the unbounded catch-up due", async t => {
  process.env.TZ = west;
  now = local(2027, 2, 12, 8);
  const limited = task("0 9 * * 1-5", "2027-03-12");
  const ongoing = task(limited.schedule);
  const saturday = local(2027, 2, 13, 0);
  const { starts, tick } = clock(t, { networkReady: async () => { now = saturday; return true; } });
  await tick(next(limited));
  assert.deepEqual(starts, [[ongoing.id, saturday]]);
  const saved = findJob(limited.id);
  assert.equal(saved.disabled_reason, "ended");
  assert.equal(saved.next_run_at, null);
  assert.equal(saved.last_run_at, null);
  assert.equal(saved.runs, 0);
  assert.equal(next(ongoing), local(2027, 2, 15, 9));
  await tick(saturday + 60_000);
  assert.equal(starts.length, 1);
});

test("travel during a provider check can end an interval, and returning west cannot revive it", async t => {
  process.env.TZ = west;
  now = local(2027, 2, 12, 20);
  const interval = task("every 2h", "2027-03-12");
  const first = next(interval);
  const { starts, tick } = clock(t, { networkReady: async () => { process.env.TZ = east; return true; } });
  await tick(first);
  assert.equal(findJob(interval.id).disabled_reason, "ended");
  process.env.TZ = west;
  await tick(first + 1);
  assert.deepEqual(starts, []);
});

test("a bounded calendar follows the destination day, including its skipped hour and both fall-back policies", async t => {
  process.env.TZ = "America/Phoenix";
  now = local(2027, 2, 13, 12);
  const gap = task("30 2 * * *", "2027-03-14");
  process.env.TZ = west;
  const { starts, tick } = clock(t);
  const item = scheduleView().jobs[0];
  const spring = local(2027, 2, 14, 3);
  assert.deepEqual(previewTimes(gap.schedule, item, now).runs.map(run => [run.at, run.note]), [[spring, CLOCK_NOTES.skipped]]);
  await tick(spring);
  assert.equal(findJob(gap.id).disabled_reason, "ended");
  now = local(2027, 10, 7, 0, 45);
  const fixed = task("30 1 * * *", "2027-11-07");
  const wildcard = task("30 * * * *", "2027-11-07");
  const first = Date.UTC(2027, 10, 7, 8, 30);
  await tick(first);
  await tick(first + 3_600_000);
  assert.deepEqual(starts, [[gap.id, spring], [fixed.id, first], [wildcard.id, first], [wildcard.id, first + 3_600_000]]);
  await tick(local(2027, 10, 8, 0));
  assert.ok(readJobs().every(job => !job.enabled && job.disabled_reason === "ended" && !job.next_run_at));
  assert.equal(starts.length, 4);
});

test("a local minute skipped in either zone still uses the destination's DST rule", () => {
  now = local(2027, 2, 13, 12);
  const gap = task("30 2 * * *");
  assert.equal(next(gap), local(2027, 2, 14, 3));
  process.env.TZ = "America/Phoenix";
  assert.equal(next(gap), local(2027, 2, 14, 2, 30));
  const other = task("15 2 * * *");
  process.env.TZ = west;
  for (const job of [gap, other]) {
    const item = scheduleView().jobs.find(item => item.id === job.id);
    assert.equal(next(job), local(2027, 2, 14, 3));
    assert.equal(previewTimes(job.schedule, item, now).runs[0].note, CLOCK_NOTES.skipped);
  }
});

test("fixed hours take the first pass of a destination rollback, wildcard hours take both", async t => {
  process.env.TZ = "America/Phoenix";
  now = local(2027, 10, 7, 0, 15);
  const fixed = task("30 1 * * *");
  const hourly = task("30 * * * *");
  process.env.TZ = west;
  const { starts, tick } = clock(t);
  const first = Date.UTC(2027, 10, 7, 8, 30);
  await tick(first - 3_600_000);
  await tick(first);
  await tick(first + 3_600_000);
  assert.deepEqual(starts.filter(([id]) => id === fixed.id), [[fixed.id, first]]);
  assert.deepEqual(starts.filter(([id]) => id === hourly.id).map(([, time]) => time), [first - 3_600_000, first, first + 3_600_000]);
});
