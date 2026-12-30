// A moved profile cannot own any process on its new computer.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { scheduledChild } from "./helpers/scheduler-child.js";

const { root, home } = fixtureHome("transfer-ownership");
const { dataDir } = await import("../src/data-dir.js");
const { DATA_FOLDER, MANIFEST_NAME, exportData, finishDesktopImport, reviewDesktopImport, importData } = await import("../src/data-transfer.js");
const { assertRecoveryAvailable, deleteSession, loadSession } = await import("../src/sessions.js");
const { findJob, readJobs } = await import("../src/schedule.js");
const { jobChildAlive, trackChild } = await import("../src/scheduler-child.js");
const { startScheduler } = await import("../src/scheduler.js");
const { listRuns, runStem } = await import("../src/run-records.js");

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
const json = path => JSON.parse(readFileSync(path, "utf8"));
const recovery = { version: 1, recovery: true, messages: [{ role: "user", content: "Keep this chat" }],
  savedAt: "2026-01-01T10:00:00.000Z", future: { owner: "a message field" } };
const open = { ...recovery, owner: { pid: process.pid, token: "other-host", startedAt: Date.now() } };

test("a new export detaches processes without releasing the source or changing unrelated records", () => {
  const source = join(root, "source"), profile = dataDir({ home: source });
  const fields = { child_pid: 4200, child_started: 27, child_identity: "another computer" };
  const schedule = {
    jobs: [{ ...fields, kind: "bot", id: "abcd1234", bot_tasks: [
      { ...fields, id: "abcd1235", prompt: "Read", schedule: "every 1h", last_status: "running" },
    ] }],
    briefFollowUps: [{ ...fields, id: "abcd1236", scope: "brief-follow-up-read-only", prompt: "Read", schedule: "every 1h" }],
    boundedTasks: [{ ...fields, id: "abcd1237", prompt: "Check", schedule: "every 1h", last_day: "2099-04-20",
      last_status: "running", ownerBotId: "abcd1234" }],
    future: fields,
  };
  for (const [index, kind] of ["outlook", "gmail", "event"].entries()) {
    schedule[kind + "Watches"] = [{ ...fields, kind, id: "abcdef0" + index, [kind]: { checked: 42 }, last_status: "Timed out" }];
  }
  write(join(profile, "schedule.json"), "\uFEFF" + JSON.stringify(schedule));
  write(join(profile, "sessions", "open.json"), JSON.stringify(open));
  write(join(profile, "sessions", "unreadable", "copy.json"), JSON.stringify(open));
  write(join(profile, "sessions", "damaged.json"), "{broken");
  const manual = JSON.stringify({ ...open, recovery: false });
  write(join(profile, "sessions", "manual.json"), manual);
  const { folder } = exportData(join(root, "new-export"), { home: source });
  const payload = join(folder, DATA_FOLDER);
  const [bounded] = json(join(payload, "schedule.json")).boundedTasks;
  for (const field of Object.keys(fields)) assert.ok(!Object.hasOwn(bounded, field), field);
  assert.deepEqual(json(join(payload, "sessions", "open.json")), { ...open, owner: null });
  assert.deepEqual(json(join(profile, "sessions", "open.json")), open);
  assert.deepEqual(json(join(payload, "sessions", "unreadable", "copy.json")), open);
  assert.equal(readFileSync(join(payload, "sessions", "manual.json"), "utf8"), manual);
  assert.equal(readFileSync(join(payload, "sessions", "damaged.json"), "utf8"), "{broken");
  assert.equal(readFileSync(join(profile, "schedule.json"), "utf8"), "\uFEFF" + JSON.stringify(schedule));
  const target = join(root, "terminal");
  importData(folder, { home: target });
  const file = join(dataDir({ home: target }), "schedule.json");
  assert.deepEqual(json(file).future, fields);
  const jobs = readJobs(file);
  assert.equal(jobs.length, 7);
  for (const job of jobs) for (const field of Object.keys(fields)) assert.ok(!Object.hasOwn(job, field), job.id + " " + field);
  assert.equal(jobs.find(job => job.id === "abcd1235").last_status, "running");
  assert.equal(jobs.find(job => job.id === "abcd1237").last_status, "running");
  assert.equal(jobs.find(job => job.id === "abcd1237").ownerBotId, "abcd1234");
  assert.equal(jobs.find(job => job.kind === "gmail").gmail.checked, 42);
});

test("a reviewed older export releases recoveries and lets the scheduler reconcile each claimed slot once", async t => {
  const folder = join(root, "old-export"), payload = join(folder, DATA_FOLDER);
  const started = new Date(Date.now() - 120_000).toISOString();
  const running = { name: "One time", prompt: "Read", schedule: "at 2021-01-01 12:00", enabled: false, next_run_at: null,
    disabled_reason: "completed", last_status: "running", last_run_at: started };
  const future = "2099-04-20T12:00:00.000Z";
  const jobs = [{ ...running, id: "interrupted" }, { ...running, id: "saved" },
    { ...running, id: "timeout", enabled: true, schedule: "every 1h", next_run_at: started, last_status: "Timed out" },
    { ...running, id: "old-slot", enabled: true, next_run_at: started },
    { ...running, id: "early", enabled: true, schedule: "at 2099-04-20 12:00", next_run_at: future }];
  for (const [index, job] of jobs.entries()) {
    const exit = scheduledChild(4200 + index, (_, child) => Object.assign(job, trackChild(job.id, started, child)));
    t.after(exit);
    assert.equal(jobChildAlive(job), true);
  }
  const categories = ["sessions", "schedule", "runs"].map(id => ({ id }));
  write(join(folder, MANIFEST_NAME), JSON.stringify({ format: "edith-export", version: 1, categories }));
  const chat = join(payload, "sessions", "recovery-open.json");
  const schedule = join(payload, "schedule.json");
  write(chat, JSON.stringify(open));
  write(join(payload, "sessions", "recovery-older.json"), JSON.stringify(recovery));
  write(schedule, JSON.stringify({ jobs }));
  write(join(payload, "schedule-runs", "saved", runStem(started) + ".json"),
    JSON.stringify({ started, outcome: "Finished", reply: "Already done", sessionId: "report" }));
  const original = join(dataDir({ home }), "sessions", "local.json");
  write(original, "my local session");
  const { review } = reviewDesktopImport(folder, { home });
  const apply = () => finishDesktopImport({ folder, review }, { home, running: () => [] });
  // An ownership-only edit still changes the reviewed bytes, even if the
  // sanitized destination would be identical.
  for (const [file, before, after] of [[chat, "other-host", "other-edit"], [schedule, '"child_pid":4200', '"child_pid":4299']]) {
    const bytes = readFileSync(file, "utf8");
    assert.ok(bytes.includes(before));
    write(file, bytes.replace(before, after));
    assert.throws(apply, /changed after review.*Nothing was imported/);
    assert.equal(readFileSync(original, "utf8"), "my local session");
    assert.equal(existsSync(join(dataDir({ home }), "schedule.json")), false);
    write(file, bytes);
  }
  const { backup } = apply();
  assert.equal(readFileSync(join(backup, "sessions", "local.json"), "utf8"), "my local session");
  assert.deepEqual(json(chat), open);
  assert.deepEqual(json(schedule), { jobs });
  for (const id of ["recovery-open", "recovery-older"]) {
    const session = loadSession(id);
    assert.equal(session.owner, null);
    assert.deepEqual(session.messages, recovery.messages);
    assert.doesNotThrow(() => assertRecoveryAvailable(session));
    assert.equal(json(session.file).future.owner, "a message field");
    deleteSession(id);
    assert.equal(existsSync(session.file), false);
  }
  for (const job of readJobs()) {
    assert.equal(jobChildAlive(job), false);
    for (const key of ["child_pid", "child_started", "child_identity"]) assert.ok(!Object.hasOwn(job, key));
  }
  assert.equal(findJob("timeout").last_status, "Timed out");
  const ran = [];
  const loop = startScheduler({ runJob: async job => { ran.push(job.id); return { outcome: "Finished" }; } });
  try { await loop.tick(); await loop.tick(); } finally { loop.stop(); await loop.idle(); }
  assert.deepEqual(ran, ["timeout"]);
  assert.deepEqual(listRuns("interrupted").map(run => run.outcome), ["Interrupted"]);
  assert.deepEqual(listRuns("old-slot").map(run => run.outcome), ["Interrupted"]);
  assert.deepEqual(listRuns("saved").map(run => run.report), ["Already done"]);
  assert.equal(findJob("saved").last_session, "report");
  assert.equal(findJob("early").next_run_at, future);
});
