// Real schedule, config and scheduler with local sources and a run counter.
// No model, extra scheduler process, mailbox or OS notification.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("schedule-resume");
const { CONFIG_DIR } = await import("../src/constants.js");
const { readTunables, saveConfigAsync } = await import("../src/config.js");
const { armEventTask, checkEventTask, eventDefinition, resumeEventTask } = await import("../src/event-triggers.js");
const { eventTarget } = await import("../src/event-sources.js");
const { addJob, findJob, queueJobRun, readJobs, setJobEnabled, updateJob, updateJobs } = await import("../src/schedule.js");
const { startScheduler } = await import("../src/scheduler.js");
const { writeRunRecord } = await import("../src/run-records.js");
const { reviewMissedItems } = await import("../src/desktop/missed-items.js");
const { localWatchTime } = await import("../src/outlook-watch.js");

const pause = () => saveConfigAsync({ SCHEDULER_ENABLED: "0" });
const resume = (reviewMissed, now) => saveConfigAsync({ SCHEDULER_ENABLED: "1" }, { reviewMissed, eventSources: { now } });
const active = () => readTunables().tunables.schedulerEnabled;
const job = (name, schedule = "every 1h") => addJob({ name, schedule, prompt: "Private task instructions." });
const edit = (task, fields) => updateJobs(jobs => jobs.map(row => row.id === task.id ? { ...row, ...fields } : row));
const at = time => "at " + localWatchTime(new Date(time)).replace("T", " ");
const due = () => new Date(Date.now() - 2 * 3600000).toISOString();
const folder = join(workspace, "incoming");
beforeEach(() => {
  removeTree(CONFIG_DIR);
  removeTree(folder);
  mkdirSync(folder);
});

async function tick(started) {
  const scheduler = startScheduler({ intervalMs: 3600000, runJob: async entry => {
    started.push(entry.name);
    return { outcome: "Finished", runRecord: "fixture" };
  } });
  try { await scheduler.tick(); }
  finally { scheduler.stop(); await scheduler.idle(); }
}

for (const choice of ["now", "include", "restart"]) {
  test("an overdue repeating task and a one-off follow the preview once, including after restart · " + choice, async () => {
    const repeating = job("Daily reconciliation"), once = job("One-time report"), future = job("Future");
    const paused = job("Individually paused");
    setJobEnabled(paused.id, false);
    if (choice !== "restart") await pause();
    const slot = due();
    edit(repeating, { next_run_at: slot, waiting_for_network: slot });
    edit(once, { schedule: at(Date.parse(slot)), next_run_at: slot });
    const started = [];
    if (choice !== "restart") {
      await tick(started);
      assert.deepEqual(started, []);
      const prompts = [];
      assert.equal(await resume(preview => reviewMissedItems(preview, async options => {
        prompts.push(options);
        assert.equal(active(), false);
        return { response: choice === "now" ? options.defaultId : 1 };
      })), true);
      assert.deepEqual(prompts[0].buttons, ["Resume from now", "Review missed items", "Cancel"]);
      assert.match(prompts[0].detail, /2 tasks are waiting/);
      if (choice === "include") {
        assert.match(prompts[1].detail, /Daily reconciliation.*Due[\s\S]*One-time report.*Due/);
        assert.equal(prompts[1].buttons[1], "Run listed tasks once");
      }
      assert.doesNotMatch(JSON.stringify(prompts), /Individually paused|Future|Private task/);
    }
    await tick(started);
    await tick(started);
    assert.deepEqual(started, choice === "now" ? [] : [repeating.name, once.name]);
    assert.equal(findJob(once.id).enabled, false);
    assert.equal(findJob(once.id).disabled_reason, choice === "now" ? "paused" : "completed");
    const saved = findJob(repeating.id);
    assert.ok(Date.parse(saved.next_run_at) > Date.now() + 55 * 60000);
    assert.equal(saved.waiting_for_network, undefined);
    assert.deepEqual(findJob(future.id), future);
    assert.equal(findJob(paused.id).enabled, false);
  });
}

test("Resume from now drops a queued request without spending a future one-off or enabling a paused job", async () => {
  const future = job("Tomorrow", at(Date.now() + 86400000));
  const paused = job("Paused");
  setJobEnabled(paused.id, false);
  queueJobRun(paused.id);
  queueJobRun(future.id);
  await pause();
  await resume(({ timers }) => {
    assert.deepEqual(timers.map(item => item.queued), [true, true]);
    return "now";
  });
  assert.deepEqual(findJob(future.id), future);
  const saved = findJob(paused.id);
  assert.equal(saved.enabled, false);
  assert.equal(saved.next_run_at, null);
  assert.equal(saved.run_now_at, undefined);
  assert.equal(saved.pause_after_run, undefined);
  const started = [];
  await tick(started);
  assert.deepEqual(started, []);
});

test("no clock slot or file cursor changes until all choices are complete and still current", async () => {
  const clock = job("Prepare reports");
  const second = job("Due during review");
  const rule = await armEventTask(eventDefinition(eventTarget({ source: "file", folder }),
    { name: "Intake", source: "file", action: "run", prompt: "Read the new file." }, "auto"));
  await pause();
  edit(clock, { next_run_at: due() });
  writeFileSync(join(folder, "report.pdf"), "fixture");
  const saved = readJobs();
  assert.equal(await resume(preview => preview.timers ? "now" : null), false);
  assert.deepEqual(readJobs(), saved);
  assert.equal(active(), false);
  let now = Date.now();
  await assert.rejects(resume(preview => {
    if (preview.items) now = Date.parse(second.next_run_at);
    return "include";
  }, () => now), /schedule changed/);
  assert.deepEqual(readJobs(), saved);
  await assert.rejects(resume(preview => {
    if (preview.items) updateJob(clock.id, { prompt: "Different task." });
    return "include";
  }), /schedule changed/);
  assert.equal(active(), false);
  assert.deepEqual(findJob(rule.id), rule);
  assert.equal((await checkEventTask(rule)).quiet, true);
});

for (const scope of ["trigger", "scheduler"]) for (const choice of ["now", "include"]) {
  test(`a task result trigger reviews only matching outcomes and never opens the report · ${scope}, ${choice}`, async () => {
    const source = job("Source report");
    const result = (offset, outcome) => {
      const started = new Date(Date.now() - offset).toISOString();
      writeRunRecord(source, { started, finished: started, outcome, reply: "Private report body." });
      edit(source, { last_run_at: started, last_status: outcome });
    };
    result(90000, "Failed");
    const trigger = await armEventTask(eventDefinition(eventTarget({ source: "task", taskId: source.id }),
      { name: "Check failures", action: "run", source: "task", condition: "review", prompt: "Update the log." }, "ask"));
    if (scope === "trigger") setJobEnabled(trigger.id, false);
    else await pause();
    result(60000, "Finished");
    result(30000, "Failed");
    const previews = [];
    const reviewMissed = preview => { previews.push(preview); return choice; };
    if (scope === "trigger") await resumeEventTask(findJob(trigger.id), { reviewMissed });
    else await resume(reviewMissed);
    assert.equal(previews.length, 1);
    assert.equal(previews[0].count, 1);
    assert.match(previews[0].items[0], /Failed/);
    assert.doesNotMatch(JSON.stringify(previews), /Private report body|Finished|Update the log/);
    const poll = async () => checkEventTask(findJob(trigger.id));
    const match = await poll();
    if (choice === "include") assert.match(match.context, /Failed/);
    else assert.equal(match.quiet, true);
    assert.equal((await poll()).quiet, true);
    const saved = findJob(trigger.id);
    assert.equal((await checkEventTask(saved, { now: () => Date.now() + 310000 })).quiet, true);
  });
}

test("a reply-only review explains the original deadline and never offers to discard the reply", async () => {
  const deadline = Date.now() + 3600000;
  const preview = { timers: [], replies: [{ name: "Waiting for totals", deadline }] };
  const answer = await reviewMissedItems(preview, options => {
    assert.deepEqual(options.buttons, ["Resume checks", "Cancel"]);
    assert.match(options.detail, /check for replies received during the pause/);
    assert.match(options.detail, /Waiting for totals.*Deadline/);
    assert.ok(options.detail.includes(new Date(deadline).toLocaleString()));
    return { response: options.defaultId };
  });
  assert.equal(answer, "now");
});

test("an oversized batch can be skipped or left paused, but cannot be partially approved", async () => {
  const preview = { name: "Intake", label: folder, source: "file", action: "run", count: 21, items: null };
  for (const response of [0, 1]) {
    const choice = await reviewMissedItems(preview, options => {
      assert.deepEqual(options.buttons, ["Resume from now", "Cancel"]);
      assert.match(options.detail, /21 files.*limit is 20/);
      return { response };
    });
    assert.equal(choice, response === 0 ? "now" : null);
  }
});

test("large reviews expose every name before inclusion and quote misleading line breaks", async () => {
  const items = Array.from({ length: 20 }, (_, i) => i + "-file" + "x".repeat(160) + ".pdf");
  items[0] = "first\u2028• fake.pdf";
  const preview = { name: "Intake", label: folder, source: "file", action: "run", count: 20, items };
  const prompts = [];
  const answer = await reviewMissedItems(preview, options => {
    prompts.push(options);
    return { response: options.buttons[0] === "Next" ? 0 : 1 };
  });
  assert.equal(answer, "include");
  assert.ok(prompts.length > 2);
  const list = prompts.slice(1).map(options => options.detail).join("\n");
  for (const item of items.slice(1)) assert.ok(list.includes(JSON.stringify(item)));
  assert.match(list, /first\\u2028/);
  assert.doesNotMatch(list, /\u2028/);
  assert.equal(prompts.filter(options => options.buttons.includes("Include listed files")).length, 1);
  assert.equal(await reviewMissedItems(preview, () => ({ response: 1 })), null, "Cancel on the first page includes nothing");
});
