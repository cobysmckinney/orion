// The scheduler (src/scheduler.js): job processes that exit and can be
// stopped, blocked status, and jobs that fail or whose finish write fails.

process.env.TZ = 'America/New_York';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fixtureHome } from './helpers/fixture-home.js';
import { scheduledChild } from './helpers/scheduler-child.js';
const { root: fixture } = fixtureHome('scheduler', { env: { ORION_LOG: '1' } });
const { CONFIG_DIR, SCHEDULE_PATH } = await import('../src/constants.js');
const schedule = await import('../src/schedule.js');
const scheduler = await import('../src/scheduler.js');
const { trackChild } = await import('../src/scheduler-child.js');
const { listRuns, runStem, writeRunRecord } = await import('../src/run-records.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
const job = (id, overrides = {}) => ({ id, name: `Job ${id}`, schedule: 'every 1h', prompt: 'read only', enabled: true,
  next_run_at: new Date(Date.now() - 60_000).toISOString(), last_run_at: null, last_status: null, runs: 0, ...overrides });

test('a scheduled job process disconnects after its result and exits promptly', async () => {
  const started = Date.now();
  const result = await scheduler.spawnJobProcess({ id: 'no-such-job', workspace: fixture }, { timeoutMs: 60_000 });
  assert.equal(result.outcome, 'Missing');
  assert.ok(Date.now() - started < 30_000, `job process took ${Date.now() - started} ms`);
});

test('a run notice keeps characters split between child output chunks', async t => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  try {
    const pending = scheduler.spawnJobProcess(job('notice'));
    const result = { outcome: 'Finished', notice: { message: 'Café reopened.' } };
    const line = Buffer.from(`EDITH_JOB_RESULT ${JSON.stringify(result)}\n`);
    const split = line.indexOf('é') + 1;
    child.stdout.write(line.subarray(0, split));
    child.stdout.end(line.subarray(split));
    child.emit('close', 0);
    assert.deepEqual(await pending, result);
  } finally { spawn.mock.restore(); syncBuiltinESMExports(); }
});

test('schedulerStatus reports blocked with a reason', () => {
  const lock = join(fixture, 'status.lock');
  assert.deepEqual(scheduler.schedulerStatus(lock), { running: false, blocked: false });
  fs.writeFileSync(lock, '{not json');
  const unreadable = scheduler.schedulerStatus(lock);
  assert.equal(unreadable.blocked, true);
  assert.match(unreadable.reason, /unreadable/);
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, owner: 'gone', started: new Date().toISOString() }));
  const stale = scheduler.schedulerStatus(lock);
  assert.equal(stale.blocked, true);
  assert.match(stale.reason, /exited without releasing/);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, owner: 'me', started: new Date().toISOString() }));
  assert.equal(scheduler.schedulerStatus(lock).running, true);
  assert.equal(scheduler.schedulerStatus(lock).blocked, false);
  fs.rmSync(lock);
});

test('a damaged scheduler lock with valid JSON stays blocked with an actionable reason', async () => {
  const lock = join(fixture, 'damaged.lock');
  for (const value of [null, {}, { pid: 0 }]) {
    const text = JSON.stringify(value);
    fs.writeFileSync(lock, text);
    const status = scheduler.schedulerStatus(lock);
    assert.equal(status.blocked, true);
    assert.match(status.reason, /unreadable/);
    assert.equal(await scheduler.acquireSchedulerLock(lock, 'other'), false);
    assert.equal(fs.readFileSync(lock, 'utf8'), text);
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A lock's last touch, moved into the past: its holder's beats have stopped.
function backdate(path, hours = 48) {
  const old = new Date(Date.now() - hours * 3_600_000);
  fs.utimesSync(path, old, old);
  return old;
}
const removeLockFiles = (name) => { for (const file of fs.readdirSync(fixture).filter((entry) => entry.startsWith(name))) fs.rmSync(join(fixture, file)); };

test('a lock whose holder stopped beating is stale even when its PID belongs to a live program', async () => {
  const lock = join(fixture, 'beat.lock');
  // A live PID (this test's parent) whose holder stated how often it beats.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'crashed', started: new Date().toISOString(), process_started: Date.now(), beat_ms: 20 }));
  assert.equal(scheduler.schedulerStatus(lock).running, true, 'freshly touched: held');
  const old = backdate(lock);
  assert.equal(scheduler.schedulerStatus(lock).running, false);
  assert.equal(scheduler.schedulerStatus(lock).blocked, true);
  // Its process exists, so it gets one more beat to show itself (#629).
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 30_000), false, 'not on first sight');
  await sleep(40);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 30_000), true, 'the stale lock is reclaimed');
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).beat_ms, 30_000);
  fs.utimesSync(lock, old, old);
  assert.equal(scheduler.beatSchedulerLock(lock, 'someone-else'), false, 'only the holder beats');
  assert.equal(scheduler.beatSchedulerLock(lock, 'me'), true);
  assert.ok(Date.now() - fs.statSync(lock).mtimeMs < 60_000);
  // A lock from an older version states no beat: the PID rule alone applies.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'older', started: new Date().toISOString() }));
  fs.utimesSync(lock, old, old);
  assert.equal(scheduler.schedulerStatus(lock).running, true);
  removeLockFiles('beat.lock');
});

// Tries for the lock on a few checks, a beat apart, as a scheduler's ticks do.
async function takeOver(lock, owner, checks = 4) {
  for (let check = 0; check < checks; check++) {
    if (await scheduler.acquireSchedulerLock(lock, owner, null, 20)) return true;
    await sleep(40);
  }
  return false;
}

// #629: the marker a reclaim leaves was named after the owner's token, which
// a scheduler keeps for as long as it runs. Once such an owner had been
// reclaimed, taken the lock back and died, its marker refused every reclaim.
test('a scheduler that was reclaimed and took the lock back can be reclaimed again', async () => {
  const lock = join(fixture, 'twice.lock');
  const holder = () => JSON.parse(fs.readFileSync(lock, 'utf8')).owner;
  // A is a 6.4 scheduler in another (live) process: it knows no lease, so
  // its lock is judged by its beats.
  const holdingOfA = () => fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'A', started: new Date().toISOString(), process_started: Date.now(), beat_ms: 20 }));
  holdingOfA();
  // A stands still (the computer slept) and B takes the lock over.
  backdate(lock);
  assert.equal(await takeOver(lock, 'B'), true);
  assert.equal(holder(), 'B');
  // B's beats stop; A, still running with the same token, takes it back.
  fs.rmSync(lock);
  holdingOfA();
  // A stops for good while holding it.
  backdate(lock);
  assert.equal(await takeOver(lock, 'C'), true, 'reclaimed from the same owner a second time');
  assert.equal(holder(), 'C');
  assert.equal(scheduler.schedulerStatus(lock).self, true);
  removeLockFiles('twice.lock');
});

test('a reclaim marker nobody acted on stops refusing the reclaim after a day', async () => {
  const lock = join(fixture, 'marker.lock');
  const dead = JSON.stringify({ pid: 2147483647, owner: 'gone', started: new Date().toISOString() });
  fs.writeFileSync(lock, dead);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'first'), true, 'reclaimed, which leaves the marker of that holding');
  // The same holding again, as left by a contender that died between writing its marker and deleting the lock.
  fs.writeFileSync(lock, dead);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'second'), false, 'the marker says another contender is reclaiming it');
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'second'), false);
  for (const file of fs.readdirSync(fixture).filter((entry) => entry.startsWith('marker.lock.reclaimed-'))) backdate(join(fixture, file));
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'second'), true, 'a marker older than a day is cleared before the reclaim');
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).owner, 'second');
  removeLockFiles('marker.lock');
});

test('a holder that only stood still keeps its lock: stopped beats count on the second sighting', async () => {
  const lock = join(fixture, 'asleep.lock');
  const owner = () => JSON.parse(fs.readFileSync(lock, 'utf8')).owner;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'asleep', started: new Date().toISOString(), process_started: Date.now(), beat_ms: 20 }));
  backdate(lock);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 20), false, 'first sighting of stopped beats');
  // It runs again and beats before the next check: alive, and the count starts over.
  fs.utimesSync(lock, new Date(), new Date());
  await sleep(40);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 20), false);
  assert.equal(owner(), 'asleep');
  // Its beats stop for good: seen twice, a beat apart, the lock is reclaimed.
  backdate(lock, 24);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 20), false);
  await sleep(40);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 20), true);
  assert.equal(owner(), 'me');
  // A holder whose process is gone is not waited for.
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, owner: 'gone', started: new Date().toISOString(), beat_ms: 20 }));
  backdate(lock);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'next', null, 20), true);
  removeLockFiles('asleep.lock');
});

test('a timed-out job whose kill fails is still reported, so the scheduler goes on', async () => {
  let handle = null;
  const stopped = [];
  try {
    const result = await scheduler.spawnJobProcess({ id: 'no-such-job', workspace: fixture },
      { timeoutMs: 1, killGraceMs: 20, onSpawn: (_pid, child) => { handle = child; }, stop: async (child) => { stopped.push(child.pid); return false; } });
    assert.equal(result.outcome, 'Timed out');
    assert.match(result.error, /did not exit/);
    assert.deepEqual(stopped, [handle.pid]);
  } finally { handle?.kill('SIGKILL'); }
});

test('an unconfirmed stop holds only that job until its child actually exits', async () => {
  const child = Object.assign(new EventEmitter(), {
    pid: process.pid, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    connected: true, disconnect() { child.connected = false; },
  });
  const spawn = mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  schedule.updateJobs(() => [job('stillalive')]);
  const runs = [], killed = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async (entry, options) => {
    runs.push(entry.id);
    if (runs.length > 1) return { outcome: 'Finished' };
    return scheduler.spawnJobProcess(entry, { ...options, timeoutMs: 1, killGraceMs: 5, stop: async () => {
      child.emit('error', new Error('the process could not be stopped'));
      return false;
    } });
  } });
  const kill = async pid => { killed.push(pid); return true; };
  try {
    await loop.tick();
    const stuck = schedule.findJob('stillalive');
    assert.equal(stuck.last_status, 'Timed out');
    assert.equal(stuck.child_pid, child.pid);
    assert.equal(child.connected, false, 'the child also loses its IPC owner');
    assert.equal(scheduler.stopJobRun(stuck, { kill }), true);
    schedule.queueJobRun(stuck.id);
    schedule.updateJobs(entries => [...entries, job('unrelated')]);
    await loop.tick();
    assert.deepEqual(runs, ['stillalive', 'unrelated']);
    child.exitCode = 1;
    child.emit('exit', 1);
    child.emit('close', 1);
    assert.equal(schedule.findJob(stuck.id).child_pid, undefined);
    assert.equal(scheduler.stopJobRun(stuck, { kill }), false, 'a stale record cannot target a reused pid');
    assert.deepEqual(killed, [child.pid]);
    await loop.tick();
    assert.deepEqual(runs, ['stillalive', 'unrelated', 'stillalive']);
  } finally {
    loop.stop();
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a stop is bound to the registered run and a late failure cannot signal a recycled PID', async t => {
  const ready = Promise.withResolvers(), close = Promise.withResolvers(), pending = Promise.withResolvers();
  const trees = [], handles = [], signals = [];
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null, kill: signal => handles.push(signal) });
  const realKill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => signal === 0 ? realKill(pid, signal) : signals.push([pid, signal]));
  schedule.updateJobs(() => [job('registered')]);
  const loop = scheduler.startScheduler({ intervalMs: 60_000, killRun: pid => trees.push(pid),
    runJob: async (_entry, { onSpawn }) => {
      onSpawn(child.pid, child);
      ready.resolve();
      await close.promise;
      return { outcome: 'Finished' };
    } });
  const tick = loop.tick();
  try {
    await ready.promise;
    const saved = schedule.findJob('registered');
    const kill = pid => { trees.push(pid); return pending.promise; };
    for (const change of [{ id: 'different' }, { child_pid: 4243 }, { child_started: saved.child_started - 1 },
      { child_identity: 'another process' }, { last_run_at: null }]) {
      assert.equal(scheduler.stopJobRun({ ...saved, ...change }, { kill }), false);
    }
    assert.equal(scheduler.stopJobRun(saved, { kill: () => false }), true);
    await Promise.resolve();
    assert.deepEqual(handles, ['SIGKILL'], 'the fallback uses the live child handle');
    assert.equal(scheduler.stopJobRun(saved, { kill }), true);
    child.exitCode = 0;
    child.emit('exit', 0); // A descendant still has the pipe open.
    assert.equal(scheduler.stopJobRun(saved, { kill }), false);
    loop.stop({ endRun: true });
    pending.resolve(false);
    await Promise.resolve();
    assert.deepEqual(trees, [child.pid]);
    assert.deepEqual(handles, ['SIGKILL']);
    assert.deepEqual(signals, []);
  } finally {
    close.resolve();
    loop.stop();
    await tick;
    await loop.idle();
  }
  assert.equal(schedule.findJob('registered').last_status, 'Finished');
});

test('a stale timeout registration cannot hold the next slot or erase the timeout report', async () => {
  const waiting = job('stale-timeout', { last_status: 'Timed out', child_pid: process.pid, child_started: Date.now(),
    next_run_at: new Date(Date.now() + 60_000).toISOString() });
  schedule.updateJobs(() => [waiting]);
  const ran = [];
  const loop = scheduler.startScheduler({ runJob: async entry => { ran.push(entry.id); return { outcome: 'Finished' }; } });
  try {
    await loop.tick();
    const restored = schedule.findJob(waiting.id);
    assert.equal(restored.last_status, 'Timed out');
    assert.equal(restored.child_pid, undefined);
    assert.equal(restored.child_started, undefined);
    assert.deepEqual(listRuns(waiting.id), []);
    schedule.queueJobRun(waiting.id);
    await loop.tick();
    assert.deepEqual(ran, [waiting.id]);
  } finally { loop.stop(); await loop.idle(); }
});

test('the scheduler reports active work immediately, including failed starts, and ignores idle checks', async () => {
  schedule.updateJobs(() => [job('wake')]);
  const events = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000,
    onEvent() { throw new Error('the window closed'); },
    onRunStateChange(active) {
      events.push([active, loop.runInFlight]);
      if (active) throw new Error('a failing observer must not stop the task');
    },
    runJob: async entry => {
      events.push(entry.id);
      throw new Error('fixture failed to start');
    },
  });
  try {
    await loop.tick();
    assert.deepEqual(events, [[true, true], 'wake', [false, false]]);
    assert.equal(schedule.findJob('wake').last_status, 'Failed to start');
    await loop.tick();
    assert.equal(events.length, 3, 'checking an idle schedule needs no wake lock');
  } finally { loop.stop(); await loop.idle(); }
});

test('a quit confirmation identifies one run even when the same job runs again', async () => {
  schedule.updateJobs(() => [job('repeat')]);
  const snapshots = [];
  const loop = scheduler.startScheduler({ runJob: async () => {
    snapshots.push(loop.runTokens);
    return { outcome: 'Finished', quiet: true };
  } });
  try {
    await loop.tick();
    schedule.queueJobRun('repeat');
    await loop.tick();
    assert.deepEqual(snapshots.map(tokens => tokens.length), [1, 1]);
    assert.notEqual(snapshots[0][0], snapshots[1][0]);
    assert.deepEqual(loop.runTokens, []);
  } finally { loop.stop(); await loop.idle(); }
});

test('only one alert overlaps a task and Quit stops and accounts for both children', async () => {
  const trigger = (id, action) => job(id, { kind: 'event', event: { source: 'gmail', action } });
  const prompt = job('long'), action = trigger('aaaaaaaa', 'run'), ping = trigger('bbbbbbbb', 'notify');
  const second = trigger('cccccccc', 'notify');
  schedule.updateJobs(() => [prompt, job('ordinary'), action, ping, second]);
  const entered = Promise.withResolvers(), finishTask = Promise.withResolvers(), finishCheck = Promise.withResolvers();
  const started = [], killed = [], states = [];
  const loop = scheduler.startScheduler({ intervalMs: 3600000, onRunStateChange: busy => states.push(busy),
    killRun(pid) { killed.push(pid); return true; },
    async runJob(entry, { onSpawn }) {
      const task = entry.id === prompt.id;
      const exit = scheduledChild(task ? 4242 : 4243, onSpawn);
      started.push(entry.id);
      if (started.length === 2) entered.resolve();
      await (task ? finishTask : finishCheck).promise;
      exit();
      return { outcome: 'Crashed' };
    } });
  const tick = loop.tick();
  try {
    await entered.promise;
    assert.equal(loop.runCount, 2);
    assert.equal(loop.activeTaskName, prompt.name);
    const shown = loop.runTokens;
    assert.equal(new Set(shown).size, 2);
    assert.deepEqual(started.slice().sort(), [ping.id, prompt.id]);
    await loop.tick();
    let reserved = false;
    await loop.startMission({}, {}, () => { reserved = true; });
    assert.equal(reserved, false);
    assert.equal(started.length, 2);
    assert.deepEqual(loop.runTokens, shown, 'the same active runs retain their identities across checks');
    assert.equal(schedule.findJob(action.id).next_run_at, action.next_run_at);
    assert.equal(schedule.findJob(second.id).next_run_at, second.next_run_at);
    loop.stop({ endRun: true });
    loop.stop({ endRun: true });
    assert.deepEqual(killed.sort(), [4242, 4243]);
    finishTask.resolve();
    assert.equal(await loop.idle({ timeoutMs: 20 }), false);
    assert.equal(loop.runInFlight, true);
    assert.equal(loop.activeTaskName, '', 'the finished task no longer names the quiet check still ending');
    assert.equal(scheduler.schedulerStatus().self, true);
  } finally {
    loop.stop();
    finishCheck.resolve();
    finishTask.resolve();
    await tick;
    await loop.idle();
  }
  assert.deepEqual(states, [true, false]);
  assert.equal(scheduler.schedulerStatus().running, false);
  assert.equal(schedule.findJob(prompt.id).last_status, 'Interrupted');
  assert.equal(schedule.findJob(ping.id).last_status, null, 'a read-only poll was stopped before claiming a match');
  assert.equal(schedule.findJob(ping.id).runs, 0);
  assert.equal(started.length, 2);
});

test('a damaged schedule cannot be mistaken for deletion while a run finishes', async () => {
  schedule.updateJobs(() => [job('damaged-while-running')]);
  const loop = scheduler.startScheduler({ runJob: async () => {
    fs.writeFileSync(SCHEDULE_PATH, '{');
    fs.rmSync(SCHEDULE_PATH + '.bak', { force: true });
    return { outcome: 'Crashed' };
  } });
  try { await loop.tick(); } finally { loop.stop(); await loop.idle(); }
  assert.deepEqual(listRuns('damaged-while-running').map(run => run.outcome), ['Crashed']);
});

test('with schedule.json damaged, a due task still runs from the last good copy and the notice is there (#778)', async () => {
  for (const name of fs.readdirSync(CONFIG_DIR)) if (name.startsWith('schedule.json')) fs.rmSync(join(CONFIG_DIR, name), { force: true });
  schedule.updateJobs(() => [job('due-after-damage')]);
  fs.writeFileSync(SCHEDULE_PATH, '{"jobs": [ {"id": "due-after');
  const ran = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async (entry) => { ran.push(entry.id); return { outcome: 'Finished' }; } });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(ran, ['due-after-damage']);
  const notice = schedule.scheduleFileNotice();
  assert.match(notice.kept, /^schedule\.json\.unreadable-/);
  assert.equal(fs.readFileSync(join(CONFIG_DIR, notice.kept), 'utf8'), '{"jobs": [ {"id": "due-after', 'the damaged file is kept as it was');
  assert.equal(schedule.findJob('due-after-damage').last_status, 'Finished');
  for (const name of fs.readdirSync(CONFIG_DIR)) if (name.startsWith('schedule.json.')) fs.rmSync(join(CONFIG_DIR, name), { force: true });
});

test('a stored schedule that no longer parses pauses its job with the reason', async () => {
  schedule.updateJobs(() => [job('broken', { schedule: 'banana' }), job('fine')]);
  const ran = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async (entry) => { ran.push(entry.id); return { outcome: 'Finished' }; } });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(ran, ['fine']);
  const broken = schedule.findJob('broken');
  assert.equal(broken.enabled, false);
  assert.equal(broken.next_run_at, null);
  assert.equal(broken.last_status, 'Failed');
  assert.match(broken.last_error, /schedule can no longer be read/);
  // Nothing is due any more, and a change that keeps every job writes nothing.
  const before = fs.statSync(SCHEDULE_PATH).mtimeMs;
  // Whole seconds: utimes takes seconds as a float, so a millisecond part
  // can come back from the file system a nanosecond short (1…460.999).
  const old = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
  fs.utimesSync(SCHEDULE_PATH, old, old);
  schedule.updateJobs((jobs) => jobs.map((entry) => entry));
  assert.equal(fs.statSync(SCHEDULE_PATH).mtimeMs, old.getTime());
  assert.ok(before > old.getTime());
});

test('a job that breaks the scheduler is marked failed and later jobs still run', async () => {
  schedule.updateJobs(() => [job('first'), job('second')]);
  const ran = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000,
    // An internal error while reading a job result. A broken event
    // listener is isolated separately and must no longer fail the run.
    runJob: async (entry) => {
      if (entry.id === 'first') return null;
      ran.push(entry.id);
      return { outcome: 'Finished' };
    } });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(ran, ['second']);
  const stored = Object.fromEntries(schedule.readJobs().map(entry => [entry.id, entry]));
  assert.equal(stored.first.last_status, 'Failed');
  assert.equal(stored.second.last_status, 'Finished');
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

test('a job whose finish write fails is retried on the next tick instead of staying running', async () => {
  schedule.updateJobs(() => [job('retry-finish')]);
  let failWrites = false;
  const realWrite = fs.writeFileSync;
  const writes = mock.method(fs, 'writeFileSync', (...args) => {
    if (failWrites && String(args[0]).includes('schedule.json')) throw Object.assign(new Error('fixture disk full ENOSPC'), { code: 'ENOSPC' });
    return realWrite(...args);
  });
  syncBuiltinESMExports();
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async () => { failWrites = true; return { outcome: 'Finished' }; } });
  try {
    await loop.tick();
    failWrites = false;
    assert.equal(schedule.readJobs()[0].last_status, 'running');
    await loop.tick();
  } finally { loop.stop(); writes.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(schedule.readJobs()[0].last_status, 'Finished');
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

test('a scheduler stopped before the next poll retries an unsaved result before releasing its lock', async t => {
  schedule.updateJobs(() => [job('finish-at-stop', { schedule: 'at 2021-01-01 12:00' })]);
  let failWrites = false;
  const write = fs.writeFileSync;
  const writes = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (failWrites && String(file).includes('schedule.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(file, ...args);
  });
  syncBuiltinESMExports();
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async () => {
    failWrites = true;
    return { outcome: 'Finished', sessionId: 'last-result' };
  } });
  try {
    await loop.tick();
    assert.equal(schedule.findJob('finish-at-stop').last_status, 'running');
  } finally {
    writes.mock.restore();
    syncBuiltinESMExports();
    loop.stop();
    await loop.idle();
  }
  const finished = schedule.findJob('finish-at-stop');
  assert.deepEqual([finished.last_status, finished.last_session, finished.runs], ['Finished', 'last-result', 1]);
});

test('a missing scheduler lock cannot make a live child look interrupted', async () => {
  const active = job('active-child', { last_status: 'running',
    last_run_at: new Date(Date.now() - 120_000).toISOString() });
  const exit = scheduledChild(4242, (_pid, child) => Object.assign(active, trackChild(active.id, active.last_run_at, child)));
  schedule.updateJobs(() => [active]);
  const events = [];
  const loop = scheduler.startScheduler({ onEvent: event => events.push(event.type),
    runJob: async () => ({ outcome: 'Finished' }) });
  try { await loop.tick(); } finally { exit(); loop.stop(); await loop.idle(); }
  assert.deepEqual(events, []);
  assert.deepEqual(schedule.findJob(active.id), active);
  assert.deepEqual(listRuns(active.id), []);
});

test('a released lock with an unfinished claim recovers the saved result or records an interruption once', async () => {
  const claimed = new Date(Date.now() - 60_000).toISOString();
  const started = new Date(Date.parse(claimed) + 1).toISOString();
  const pending = id => job(id, { last_run_at: claimed, last_status: 'running', last_session: 'older',
    next_run_at: null, enabled: false, disabled_reason: 'completed', schedule: 'at 2021-01-01 12:00' });
  const saved = pending('saved-claim'), lost = pending('lost-claim');
  schedule.updateJobs(() => [saved, lost]);
  writeRunRecord(saved, { started, finished: new Date().toISOString(), outcome: 'Partial', reply: 'Saved result.', sessionId: 'new-session' });
  const notices = [], runs = [];
  const loop = scheduler.startScheduler({ notify: notice => notices.push(notice.job.id),
    runJob: async entry => { runs.push(entry.id); return { outcome: 'Finished' }; } });
  try {
    await loop.tick();
    await loop.tick();
  } finally { loop.stop(); await loop.idle(); }
  assert.deepEqual(runs, []);
  assert.deepEqual(schedule.readJobs().map(entry => [entry.last_status, entry.last_session, entry.runs]),
    [['Partial', 'new-session', 1], ['Interrupted', null, 0]]);
  assert.equal(schedule.findJob(saved.id).last_run_at, claimed);
  assert.equal(schedule.findJob(saved.id).last_run_stem, runStem(started));
  assert.deepEqual(notices, [lost.id]);
  assert.deepEqual(listRuns(saved.id).map(run => run.report), ['Saved result.']);
  assert.deepEqual(listRuns(lost.id).map(run => run.outcome), ['Interrupted']);
  assert.doesNotThrow(() => schedule.queueJobRun(lost.id));
});

// Quit from the tray (#775): the run in progress is ended and recorded as
// interrupted, and the lock is released before Gizmo goes.
test('stop({ endRun }) ends the run in progress, records it as interrupted and releases the lock', async () => {
  schedule.updateJobs(() => [job('quit-run')]);
  const killed = [];
  let endRun;
  const ended = new Promise((resolve) => { endRun = resolve; });
  let spawned;
  const spawnedOnce = new Promise((resolve) => { spawned = resolve; });
  const loop = scheduler.startScheduler({ intervalMs: 60_000,
    runJob: async (_entry, { onSpawn }) => {
      const exit = scheduledChild(4242, onSpawn);
      spawned(); await ended; exit();
      return { outcome: 'Crashed', error: 'killed' };
    },
    killRun: async (pid) => { killed.push(pid); endRun(); return true; } });
  const ticking = loop.tick();
  await spawnedOnce;
  assert.equal(loop.running, true);
  assert.equal(scheduler.schedulerStatus().self, true, 'the lock is held while the run goes on');
  loop.stop({ endRun: true });
  assert.equal(await loop.idle({ timeoutMs: 5_000 }), true);
  await ticking;
  assert.deepEqual(killed, [4242]);
  assert.equal(scheduler.schedulerStatus().running, false, 'the lock is released');
  const stored = schedule.findJob('quit-run');
  assert.equal(stored.last_status, 'Interrupted');
  assert.equal(stored.child_pid, undefined);
  assert.equal(await loop.idle(), true, 'idle at once when nothing runs');
  // The lock's lease (#779) is free too: another scheduler takes the lock at once.
  const next = scheduler.startScheduler({ intervalMs: 60_000, runJob: async () => ({ outcome: 'Finished' }) });
  try {
    await next.tick();
    assert.equal(scheduler.schedulerStatus().self, true, 'the next scheduler holds the lock');
  } finally { next.stop(); assert.equal(await next.idle({ timeoutMs: 5_000 }), true); }
  assert.equal(scheduler.schedulerStatus().running, false);
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

// A stop while a tick is still taking the lock (its lease, #779): idle()
// waits for that tick to give the lock back.
test('idle() after stop() waits for a tick that is still taking the lock', async () => {
  schedule.updateJobs(() => [job('taking-lock')]);
  const ran = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async (entry) => { ran.push(entry.id); return { outcome: 'Finished' }; } });
  const ticking = loop.tick();
  loop.stop({ endRun: true });
  assert.equal(await loop.idle({ timeoutMs: 10_000 }), true);
  assert.equal(scheduler.schedulerStatus().running, false, 'the lock is released by the time idle() resolves');
  await ticking;
  assert.deepEqual(ran, [], 'nothing starts after stop()');
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

test('a plain stop() leaves the run in progress alone and releases the lock when it ends', async () => {
  schedule.updateJobs(() => [job('keep-run')]);
  let endRun, spawned;
  const ended = new Promise((resolve) => { endRun = resolve; });
  const spawnedOnce = new Promise((resolve) => { spawned = resolve; });
  const killed = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000,
    runJob: async (_entry, { onSpawn }) => {
      const exit = scheduledChild(4243, onSpawn);
      spawned(); await ended; exit();
      return { outcome: 'Finished' };
    },
    killRun: async (pid) => { killed.push(pid); return true; } });
  const ticking = loop.tick();
  await spawnedOnce;
  assert.equal(loop.runInFlight, true);
  loop.stop();
  assert.equal(await loop.idle({ timeoutMs: 20 }), false, 'still running');
  assert.equal(loop.runInFlight, true);
  assert.equal(loop.activeTaskName, 'Job keep-run');
  endRun();
  await ticking;
  assert.equal(loop.runInFlight, false);
  assert.equal(loop.activeTaskName, '');
  assert.deepEqual(killed, []);
  assert.equal(schedule.findJob('keep-run').last_status, 'Finished');
  assert.equal(scheduler.schedulerStatus().running, false);
  fs.rmSync(SCHEDULE_PATH, { force: true });
});
