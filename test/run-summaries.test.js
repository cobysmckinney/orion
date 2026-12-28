// Exercise the reader's own file operations, including changes made where
// it has no invalidation signal. The IPC caller only sees the short views.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { fixtureHome, removeTree, spyOnFs } from "./helpers/fixture-home.js";

fixtureHome("run-summaries", { workspace: true });
const { CONFIG_DIR, SCHEDULE_RUNS_DIR } = await import("../src/constants.js");
const { addJob } = await import("../src/schedule.js");
const { runStem, writeRunRecord, listRunStems, RUNS_KEPT_PER_JOB } = await import("../src/run-records.js");
const { jobReports, jobIssues } = await import("../src/desktop/run-summaries.js");
const { scheduleViewAsync, jobActionFromDesktop } = await import("../src/desktop/data.js");
const { reviewList, setReviewed } = await import("../src/desktop/run-review.js");
const { withStoreLock } = await import("../src/store-file.js");

beforeEach(() => removeTree(CONFIG_DIR));
const jobForTest = () => addJob({ name: "Digest", schedule: "every 5m", prompt: "Check status." });
const time = n => new Date(Date.UTC(2026, 2, 7, 0, n)).toISOString();
const record = (n, outcome = "Finished") => ({ started: time(n), finished: time(n), reply: "Result " + n, outcome });
const path = (job, n, ext) => join(SCHEDULE_RUNS_DIR, job.id, runStem(time(n)) + "." + ext);

function recordElsewhere(job, records) {
  const url = new URL("../src/run-records.js", import.meta.url).href;
  const code = `import { writeRunRecord } from ${JSON.stringify(url)};
    for (const run of JSON.parse(process.argv[2])) writeRunRecord({ id: process.argv[1], name: "Digest" }, run);`;
  execFileSync(process.execPath, ["--input-type=module", "-e", code, job.id, JSON.stringify(records)], {
    env: { ...process.env, ORION_HOME: CONFIG_DIR }, windowsHide: true,
  });
}

test("cold views share a single read, warm views read no reports and a rotating history reads only the new run", t => {
  const job = jobForTest();
  recordElsewhere(job, Array.from({ length: RUNS_KEPT_PER_JOB }, (_, i) => record(i)));
  const { spy, restore } = spyOnFs(t, "readFileSync");
  const reads = () => spy.mock.calls.filter(({ arguments: [file] }) => String(file).startsWith(SCHEDULE_RUNS_DIR) &&
    /\.(md|json)$/.test(file)).length;
  try {
    assert.equal(jobReports(job).recent.size, 8);
    assert.equal(reads(), 8);
    assert.deepEqual(jobIssues(job), []);
    assert.equal(reads(), RUNS_KEPT_PER_JOB);
    for (let i = 0; i < 2; i++) { jobReports(job); jobIssues(job); }
    assert.equal(reads(), RUNS_KEPT_PER_JOB);
    recordElsewhere(job, [record(RUNS_KEPT_PER_JOB, "Failed")]);
    const [issue] = jobIssues(job);
    assert.equal(issue.outcome, "Failed");
    assert.equal(jobReports(job).recent.get(issue.stem).report, issue.summary);
    assert.equal(reads(), RUNS_KEPT_PER_JOB + 1);
  } finally { restore(); }
});

test("a warm summary checks only the files that supplied it", t => {
  const job = jobForTest();
  writeRunRecord(job, record(0, "Failed"));
  const json = path(job, 0, "json"), md = path(job, 0, "md");
  const { spy, restore } = spyOnFs(t, "lstatSync");
  function checkedFiles() {
    spy.mock.resetCalls();
    assert.equal(jobIssues(job)[0].summary, "Result 0");
    return spy.mock.calls.map(call => call.arguments[0]).filter(file => file === json || file === md);
  }
  try {
    assert.deepEqual(checkedFiles(), [json]);
    rmSync(json);
    jobIssues(job);
    assert.deepEqual(checkedFiles(), [json, md], "a legacy summary must also detect a new JSON record");
  } finally { restore(); }
});

test("a second process, in-place repairs, a legacy writer and deletion invalidate only the changed records", async () => {
  const job = jobForTest();
  writeRunRecord(job, record(0));
  assert.deepEqual((await reviewList()).items, []);
  recordElsewhere(job, [record(1, "Blocked")]);
  const latest = async () => (await scheduleViewAsync()).jobs[0].recentRuns[0];
  assert.equal((await latest()).outcome, "Blocked");
  const json = path(job, 1, "json"), md = path(job, 1, "md");
  const first = (await reviewList()).items[0];
  assert.equal(first.summary, "Result 1");
  const text = readFileSync(json, "utf8");
  writeFileSync(json, text.replace("Result 1", "Result 2"));
  assert.equal((await latest()).report, "Result 2");
  assert.equal((await reviewList()).items[0].summary, "Result 2");
  writeFileSync(json, "{");
  assert.equal((await latest()).report, "Result 1");
  writeFileSync(md, readFileSync(md, "utf8").replace("Result 1", "Result 3"));
  assert.equal((await reviewList()).items[0].summary, "Result 3");
  rmSync(json);
  assert.equal((await latest()).report, "Result 3");
  writeFileSync(md, "not a report");
  assert.deepEqual(await reviewList(), { items: [], unreadable: 1 });
  assert.equal((await scheduleViewAsync()).jobs[0].lastReport, "", "an older result is not the latest report");
  writeFileSync(json, text);
  assert.equal((await reviewList()).items[0].summary, "Result 1");
  rmSync(json);
  rmSync(md);
  assert.deepEqual((await reviewList()).items, []);
  assert.equal((await latest()).report, "Result 0");
  await assert.rejects(setReviewed(first.id, true), /no longer available/);
});

test("a temporary read failure does not pin the Markdown fallback when the JSON returns unchanged", t => {
  const job = jobForTest();
  // The first read must hit disk. Writing in this process seeds a summary.
  recordElsewhere(job, [record(0, "Failed")]);
  const json = path(job, 0, "json"), md = path(job, 0, "md");
  writeFileSync(md, readFileSync(md, "utf8").replace("Result 0", "Fallback"));
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === json) throw Object.assign(new Error("try again"), { code: "EBUSY" });
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try { assert.equal(jobIssues(job)[0].summary, "Fallback"); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(jobIssues(job)[0].summary, "Result 0");
});

test("failure to save the review marker defers removal and the next run retries without duplicate issues", async () => {
  const job = jobForTest();
  writeRunRecord(job, record(0, "Failed"));
  for (let i = 1; i < RUNS_KEPT_PER_JOB; i++) writeRunRecord(job, record(i));
  withStoreLock(join(CONFIG_DIR, "reviewed-runs.json"), () => writeRunRecord(job, record(RUNS_KEPT_PER_JOB)));
  assert.equal(listRunStems(job.id).length, RUNS_KEPT_PER_JOB + 1);
  const [before] = (await reviewList()).items;
  assert.equal(before.summary, "Result 0");
  writeRunRecord(job, record(RUNS_KEPT_PER_JOB + 1));
  assert.equal(listRunStems(job.id).length, RUNS_KEPT_PER_JOB);
  const { items } = await reviewList();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, before.id);
  assert.equal(items[0].expired, true);
});

test("an unreadable record remains an unresolved check when its files expire", async () => {
  const job = jobForTest();
  writeRunRecord(job, record(0, "Failed"));
  writeFileSync(path(job, 0, "json"), "{");
  writeFileSync(path(job, 0, "md"), "damaged");
  assert.equal((await reviewList()).unreadable, 1);
  for (let i = 1; i <= RUNS_KEPT_PER_JOB; i++) writeRunRecord(job, record(i));
  const { items, unreadable } = await reviewList();
  assert.equal(unreadable, 0);
  assert.equal(items[0].expired, true);
  assert.equal(items[0].outcome, "Unknown");
  await setReviewed(items[0].id, true);
  assert.deepEqual((await reviewList()).items, []);
});

test("a stopped worker can rebuild views without repeating a completed edit", async t => {
  const job = jobForTest();
  writeRunRecord(job, record(0, "Blocked"));
  const fake = t.mock.method(Worker.prototype, "postMessage", function () { this.terminate(); });
  try {
    const result = await jobActionFromDesktop(job.id, "pause");
    assert.match(result.error, /load run reports/);
    assert.equal(result.jobs[0].enabled, false);
  } finally { fake.mock.restore(); }
  const [task] = (await scheduleViewAsync()).jobs;
  assert.equal(task.enabled, false);
  assert.equal(task.recentRuns[0].outcome, "Blocked");
  assert.equal((await reviewList()).items[0].outcome, "Blocked");
});
