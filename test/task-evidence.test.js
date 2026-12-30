import test from 'node:test';
import { taskOutcome } from '../src/task-evidence.js';

test('host outcome distinguishes verified effects, partial submissions, blockers and unknowns', () => {
  const action = (state, extra = { name: 'edit_file', expectedRevision: 'a'.repeat(64) }) => ({ id: `task:1`, state, ...extra });
  assert.equal(taskOutcome({ actions: [], unresolved: () => [] }), 'Finished');
  assert.equal(taskOutcome({ actions: [action('verified')], unresolved: () => [] }), 'Verified');
  // Submitted and checkable (an edit with a revision), not yet checked.
  assert.equal(taskOutcome({ actions: [action('submitted')], unresolved: () => [action('submitted')] }), 'Partial');
  // Submitted with no way to check it: done, never Verified.
  const shell = action('submitted', { name: 'run_shell', expectedRevision: null });
  assert.equal(taskOutcome({ actions: [shell], unresolved: () => [shell] }), 'Finished');
  assert.equal(taskOutcome({ actions: [action('verified'), shell], unresolved: () => [shell] }), 'Finished');
  assert.equal(taskOutcome({ actions: [action('failed')], unresolved: () => [action('failed')] }), 'Blocked');
  assert.equal(taskOutcome({ actions: [action('outcome_unknown')], unresolved: () => [action('outcome_unknown')] }), 'Unknown');
});
import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryFolder } from './helpers/fixture-home.js';
import { createTaskEvidence, validTaskEvidence, savedKnowledgeHolds, taskActionCounts, taskReceiptReport, openActions, uncheckedActions, describeAction } from '../src/task-evidence.js';
import { canonicalPath, resolveAbsPath } from '../src/paths.js';
import { buildReport, changesFrom } from '../src/subagents/report.js';
const fileTarget = value => typeof value === 'string' && value.length ? canonicalPath(resolveAbsPath(value)) : null;

const revisionA = 'a'.repeat(64), revisionB = 'b'.repeat(64);
test('the latest refusal can protect a learning retry across a restart without saving any arguments', () => {
  const first = createTaskEvidence('refusals');
  first.recordRefusal([revisionA], null, 'save_skill');
  const saved = first.snapshot();
  assert.equal(saved.learningRefusal, true);
  assert.ok(!JSON.stringify(saved).includes('save_skill'));
  const loaded = createTaskEvidence('refusals', validTaskEvidence(saved));
  assert.equal(loaded.learningRefusal, true);
  loaded.recordRefusal([revisionB], revisionB, 'edit_file');
  assert.equal(loaded.learningRefusal, false);
  assert.deepEqual([...loaded.refusedProposal()], [revisionB]);
  assert.equal(loaded.snapshot().learningRefusal, undefined);
  assert.equal(loaded.knowledgeHeld, true);
  assert.equal(createTaskEvidence('refusals', validTaskEvidence(loaded.snapshot())).knowledgeHeld, true);
  assert.equal(createTaskEvidence('another-task', loaded.snapshot()).knowledgeHeld, false);
  assert.deepEqual([...loaded.denials], [revisionA, revisionB]);
  assert.equal(createTaskEvidence('refusals', { ...saved, learningRefusal: undefined }).learningRefusal, false);
});

test('conversation refusals stay bounded and damaged or older data cannot silently restore writes', () => {
  const old = [{ actions: [{ tool: 'memory_save', state: 'denied' }] }];
  assert.deepEqual(savedKnowledgeHolds(undefined, old), ['review']);
  assert.deepEqual(savedKnowledgeHolds([], old), []);
  assert.deepEqual(savedKnowledgeHolds(undefined, [], { learningRefusal: true }), ['review']);
  const pending = savedKnowledgeHolds(undefined, [{ id: 'reply', correction: 'offered', actions: [] }]);
  assert.equal(pending.length, 1);
  assert.match(pending[0], /^[a-f0-9]{64}$/);
  assert.deepEqual(savedKnowledgeHolds([revisionA, revisionA]), [revisionA]);
  assert.deepEqual(savedKnowledgeHolds(['actual content']), ['review']);
  assert.deepEqual(savedKnowledgeHolds(new Array(257).fill(revisionA)), ['review']);
  assert.deepEqual(savedKnowledgeHolds(undefined, [{ actions: [{ tool: 'edit_file', state: 'denied' }] }]), []);
});

test('file read of a different target or wrong revision cannot verify a write', () => {
  const ledger = createTaskEvidence('task-1');
  const action = ledger.record('edit_file', { path: '/tmp/A' }, { path: '/tmp/A', revision: revisionA, action: 'modified' }, 'mutating');
  assert.equal(action.state, 'submitted');
  ledger.record('read_file', { path: '/tmp/B' }, { revision: revisionA, content: 'x' }, 'read-only');
  assert.equal(ledger.unresolved().length, 1);
  ledger.record('read_file', { path: '/tmp/A' }, { revision: revisionB, content: 'x' }, 'read-only');
  assert.equal(ledger.unresolved().length, 1);
  ledger.record('read_file', { path: '/tmp/A' }, { revision: revisionA, content: 'x' }, 'read-only');
  assert.equal(ledger.unresolved().length, 0);
  assert.equal(action.state, 'verified');
});

test('one observation resolves only its matching action and custom success is not verification', () => {
  const ledger = createTaskEvidence('task-2');
  ledger.record('edit_file', { path: '/tmp/A' }, { path: '/tmp/A', revision: revisionA }, 'mutating');
  ledger.record('edit_file', { path: '/tmp/B' }, { path: '/tmp/B', revision: revisionB }, 'mutating');
  ledger.record('read_file', { path: '/tmp/A' }, { revision: revisionA }, 'read-only');
  assert.deepEqual(ledger.unresolved().map(x => x.target), [fileTarget('/tmp/B')]);
  ledger.record('custom', {}, { ok: true }, 'mutating');
  assert.equal(ledger.unresolved().length, 2);
  assert.equal(ledger.unresolved()[1].state, 'submitted');
});

test('a refused file action leaves the prior edit verifiable without clearing the refusal (#1098)', () => {
  for (const [name, args] of [['copy_path', { source: 'draft', destination: 'out' }], ['write_document', { path: 'out' }]]) {
    for (const refused of [true, false]) {
      const ledger = createTaskEvidence('edit-then-write');
      ledger.record('edit_file', { path: 'out' }, { revision: revisionA }, 'mutating');
      ledger.record(name, args, refused ? { denied: true } : { outcome_unknown: true }, 'mutating');
      const restored = createTaskEvidence(ledger.taskId, ledger.snapshot());
      restored.record('read_file', { path: 'out' }, { revision: revisionA }, 'read-only');
      const [edit, later] = restored.actions;
      assert.equal(edit.state, refused ? 'verified' : 'submitted', name);
      assert.equal(later.state, refused ? 'not_executed' : 'outcome_unknown');
      assert.ok(openActions(restored).includes(later));
      assert.ok(validTaskEvidence(restored.snapshot()));
    }
  }
});

test('one read-back does not verify two writes to the same target', () => {
  const ledger = createTaskEvidence('task-same-target');
  const first = ledger.record('edit_file', { path: '/tmp/A' }, { revision: revisionA }, 'mutating');
  const second = ledger.record('edit_file', { path: '/tmp/A' }, { revision: revisionA }, 'mutating');
  ledger.record('read_file', { filename: '/tmp/A' }, { revision: revisionA }, 'read-only');
  assert.equal(second.state, 'verified');
  assert.equal(first.state, 'submitted');
});

test('a file edited twice and read back once no longer holds the task open (#477)', async () => {
  const { openActions } = await import('../src/task-evidence.js');
  const ledger = createTaskEvidence('task-twice');
  const first = ledger.record('edit_file', { path: '/tmp/twice' }, { revision: revisionA }, 'mutating');
  ledger.record('edit_file', { path: '/tmp/twice' }, { revision: revisionB }, 'mutating');
  // The later write carries the obligation until it is read back.
  assert.deepEqual(openActions(ledger).map(action => action.expectedRevision), [revisionB]);
  assert.equal(taskOutcome(ledger), 'Partial');
  ledger.record('read_file', { filename: '/tmp/twice' }, { revision: revisionB }, 'read-only');
  assert.equal(first.state, 'submitted', 'the record keeps the first write as it was');
  assert.deepEqual(openActions(ledger), []);
  assert.equal(taskOutcome(ledger), 'Verified');
  // Still superseded once the verified write has been archived.
  for (let i = 0; i < 95; i++) ledger.record('custom', { i }, { ok: true }, 'mutating');
  ledger.snapshot();
  assert(ledger.archived.length > 0);
  assert.deepEqual(openActions(ledger).filter(action => action.name === 'edit_file'), []);
  // A failed or different-file later change does not replace it.
  const other = createTaskEvidence('task-other');
  other.record('edit_file', { path: '/tmp/one' }, { revision: revisionA }, 'mutating');
  other.record('edit_file', { path: '/tmp/one' }, { error: 'disk full' }, 'mutating');
  other.record('edit_file', { path: '/tmp/two' }, { revision: revisionB }, 'mutating');
  assert.equal(openActions(other).filter(action => action.state === 'submitted').length, 2);
});

test('a matching change in flight is running, not unknown, and a refused begin leaves no record (#481)', () => {
  const ledger = createTaskEvidence('task-flight');
  const running = ledger.begin('slow_change', { entry: 'same' });
  assert.equal(ledger.unknownFor('slow_change', { entry: 'same' }), null);
  assert.equal(ledger.runningFor('slow_change', { entry: 'same' }).id, running.id);
  assert.equal(ledger.runningFor('slow_change', { entry: 'other' }), null);
  ledger.record('slow_change', { entry: 'same' }, { ok: true }, 'mutating', running.id);
  assert.equal(ledger.runningFor('slow_change', { entry: 'same' }), null);
  // An interrupted call (begun, then the process restarted) still blocks.
  const interrupted = ledger.begin('edit_file', { path: '/tmp/flight' });
  const restored = createTaskEvidence('task-flight', ledger.snapshot());
  assert.equal(restored.unknownFor('edit_file', { path: '/tmp/flight' }).id, interrupted.id);
  assert.equal(restored.runningFor('edit_file', { path: '/tmp/flight' }), null);
  // discard: a call refused right after it began stays out of the record.
  assert.equal(ledger.discard(interrupted.id), true);
  assert.equal(ledger.actions.some(action => action.id === interrupted.id), false);
  assert.equal(ledger.discard(running.id), false, 'a recorded action is never discarded');
});

test('pre-dispatch uncertainty is replaced by a receipt without creating a second action', () => {
  const ledger = createTaskEvidence('task-4');
  const pending = ledger.begin('edit_file', { path: '/tmp/A' });
  assert.equal(pending.state, 'outcome_unknown');
  const completed = ledger.record('edit_file', { path: '/tmp/A' }, { path: '/tmp/A', revision: revisionA }, 'mutating', pending.id);
  assert.equal(completed.id, pending.id);
  assert.equal(ledger.actions.length, 1);
  assert.equal(completed.state, 'submitted');
});

test('resumed transfers keep both endpoints and the order of retries across workers (#1098)', t => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  for (const name of ['move_path', 'copy_path']) {
    const task = createTaskEvidence('transfer');
    const pair = { source: 'A', destination: 'A.out' };
    const failed = task.startChild().record(name, pair, { error: 'missing' }, 'mutating');
    const immediate = createTaskEvidence(task.taskId, structuredClone(task.snapshot()));
    immediate.record(name, pair, { ok: true }, 'mutating');
    assert.equal(taskOutcome(immediate), 'Finished');
    const resumed = createTaskEvidence(task.taskId, structuredClone(task.snapshot()));
    resumed.record(name, { ...pair, source: 'B' }, { ok: true }, 'mutating');
    resumed.record(name, { ...pair, destination: 'B.out' }, { ok: true }, 'mutating');
    assert.deepEqual(openActions(resumed).map(action => action.id), [failed.id]);
    assert.equal(taskOutcome(resumed), 'Blocked');
    resumed.record(name, pair, { ok: true }, 'mutating');
    assert.equal(taskOutcome(resumed), 'Finished');
  }
});

test('an interrupted transfer blocks that pair across resume until its destination was inspected (#1098)', () => {
  const task = createTaskEvidence('transfer');
  const pair = { source: 'A', destination: 'A.out' };
  const first = task.begin('move_path', pair);
  assert.equal(task.runningFor('move_path', pair).id, first.id);
  assert.equal(task.runningFor('move_path', { ...pair, source: 'B' }), null);
  const saved = task.snapshot();
  const resumed = createTaskEvidence(task.taskId, structuredClone(saved));
  assert.equal(resumed.actions[0].source, fileTarget('A'));
  assert.equal(resumed.actions[0].target, fileTarget('A.out'));
  assert.equal(resumed.unknownFor('move_path', { ...pair, destination: 'B.out' }), null);
  resumed.record('file_info', { path: 'B.out' }, { exists: true });
  assert.equal(resumed.unknownFor('move_path', { ...pair, source: './A' }).id, first.id);
  resumed.record('file_info', { path: 'A.out' }, { exists: true });
  assert.equal(resumed.unknownFor('move_path', pair), null);
  assert.equal(taskOutcome(resumed), 'Unknown');
  for (const invalid of [{ source: 'relative' }, { source: '/' + 'a'.repeat(4096) }, { requestHash: 'bad' }]) {
    assert.equal(validTaskEvidence({ ...saved, actions: [{ ...first, ...invalid }] }), null);
  }
});

test('moving a link acts on its own entry, distinct from the file it names (#1098)', { skip: process.platform === 'win32' }, t => {
  const folder = temporaryFolder('transfer-link-', t);
  const file = join(folder, 'file');
  const link = join(folder, 'link');
  writeFileSync(file, 'content');
  symlinkSync(file, link);
  const task = createTaskEvidence('move-link');
  const pair = { source: link, destination: join(folder, 'out') };
  task.record('move_path', pair, { error: 'busy' }, 'mutating');
  task.record('move_path', { ...pair, source: file }, { ok: true }, 'mutating');
  assert.equal(taskOutcome(task), 'Blocked');
  const moved = { source: pair.destination, destination: link };
  task.record('move_path', moved, { outcome_unknown: true }, 'mutating');
  task.record('file_info', { path: file }, { exists: true });
  assert.ok(task.unknownFor('move_path', moved));
  task.record('file_info', { path: link }, { exists: true, type: 'link' });
  assert.equal(task.unknownFor('move_path', moved), null);
});

test('an automatically named artifact keeps the proposed name on a lost receipt and the actual name on success (#1098)', t => {
  const path = temporaryFolder('artifact-target-', t);
  const args = { type: 'html', title: 'Page', path, html: 'private content' };
  const task = createTaskEvidence('artifact');
  const pending = task.begin('create_artifact', args);
  const first = join(path, 'Page.html');
  writeFileSync(first, args.html);
  task.record('create_artifact', args, { outcome_unknown: true }, 'mutating', pending.id);
  const resumed = createTaskEvidence(task.taskId, task.snapshot());
  assert.equal(resumed.unknownFor('create_artifact', args).target, fileTarget(first));
  assert.equal(resumed.unknownFor('create_artifact', { ...args, title: 'Other' }), null);
  assert.doesNotMatch(JSON.stringify(resumed.snapshot()), /private content/);
  const another = resumed.begin('create_artifact', { ...args, title: 'Other' });
  const actual = join(path, 'Other 2.html');
  resumed.record('create_artifact', { ...args, title: 'Other' }, { path: actual }, 'mutating', another.id);
  assert.equal(another.target, fileTarget(actual));
  unrelatedEdits(resumed, 101);
  const rolled = restart(resumed);
  assert.equal(rolled.unknownFor('create_artifact', args)?.id, pending.id, 'a generated suffix must not bypass the old receipt');
  assert.doesNotMatch(JSON.stringify(rolled.snapshot()), /private content/);
});

test('a legacy transfer with only an operation digest still requires an exact retry (#1098)', () => {
  const task = createTaskEvidence('legacy-transfer');
  const args = { source: 'A', destination: 'A.out' };
  const { source, target, requestHash, ...fields } = task.record('copy_path', args, { error: 'missing' }, 'mutating');
  const old = { ...fields, target: null, operationHash: requestHash };
  const restore = action => createTaskEvidence(task.taskId, { ...task.snapshot(), actions: [action] });
  const resumed = restore(old);
  resumed.record('copy_path', { ...args, source: 'B' }, { ok: true }, 'mutating');
  assert.equal(taskOutcome(resumed), 'Blocked');
  resumed.record('copy_path', args, { ok: true }, 'mutating');
  assert.equal(taskOutcome(resumed), 'Finished');
  const unknown = restore({ ...old, state: 'outcome_unknown' });
  assert.equal(unknown.unknownFor('copy_path', args).id, old.id);
  assert.equal(unknown.unknownFor('copy_path', { ...args, source: 'B' }), null);
});

test('session metadata rejects a fabricated verified observation', () => {
  const ledger = createTaskEvidence('task-5');
  const action = ledger.record('edit_file', { path: '/tmp/A' }, { revision: revisionA }, 'mutating');
  action.state = 'verified';
  action.verification = { predicate: 'revision_equal', observation: { target: '/tmp/A', revision: revisionA, observedAt: new Date().toISOString() } };
  assert.equal(validTaskEvidence(ledger.snapshot()), null);
});

test('shell nonzero exits fail and a successful unrelated result cannot erase failure', () => {
  const ledger = createTaskEvidence('task-shell');
  const failed = ledger.record('run_shell', { command: 'false' }, { exit_code: 1 }, 'mutating');
  ledger.record('custom_read', {}, { ok: true }, 'read-only');
  assert.equal(failed.state, 'failed');
  assert.deepEqual(ledger.unresolved().map(action => action.id), [failed.id]);
});

test('an interrupted pre-dispatch action survives resume without being resubmitted', () => {
  const ledger = createTaskEvidence('task-crash');
  const pending = ledger.begin('edit_file', { path: '/tmp/A' });
  const resumed = createTaskEvidence('task-crash', structuredClone(ledger.snapshot()));
  assert.deepEqual(resumed.unresolved().map(action => [action.id, action.state]), [[pending.id, 'outcome_unknown']]);
  assert.equal(resumed.snapshot().actions.length, 1);
});

test('denied, failed, and unknown action states remain distinct', () => {
  const ledger = createTaskEvidence('task-3');
  const denied = ledger.record('custom', {}, { denied: true }, 'mutating');
  const failed = ledger.record('custom', {}, { error: 'failed' }, 'mutating');
  const unknown = ledger.record('custom', {}, { outcome_unknown: true }, 'mutating');
  assert.deepEqual([denied.state, failed.state, unknown.state], ['not_executed','failed','outcome_unknown']);
  assert.equal(ledger.unresolved().length, 3);
});

test('a failed or uncertain read cannot verify an edit or release a retry (#1106)', () => {
  const task = createTaskEvidence('read-failure');
  const pending = { path: 'pending.txt' }, lost = { path: 'lost.txt' };
  const edit = task.record('edit_file', pending, { revision: revisionA }, 'mutating');
  task.record('edit_file', lost, { outcome_unknown: true }, 'mutating');
  for (const result of [{ ok: false }, { timed_out: true }, { not_executed: true }, { exit_code: 1 }]) {
    task.record('read_file', pending, { revision: revisionA, ...result });
    task.record('read_file', lost, result);
  }
  assert.equal(edit.state, 'submitted');
  assert.ok(task.unknownFor('edit_file', lost));
  task.record('read_file', pending, { revision: revisionA });
  task.record('file_info', lost, { error: 'ENOENT', exists: false });
  assert.equal(edit.state, 'verified');
  assert.equal(task.unknownFor('edit_file', lost), null);
});

test('large verified history persists unresolved work and monotonic action IDs without silent loss', () => {
  const ledger = createTaskEvidence('task-many');
  const pending = ledger.begin('custom', {});
  for (let i = 0; i < 110; i++) {
    const action = ledger.record('edit_file', { path: `/tmp/file-${i}` }, { revision: revisionA }, 'mutating');
    ledger.record('read_file', { filename: `/tmp/file-${i}` }, { revision: revisionA }, 'read-only');
    assert.equal(action.state, 'verified');
  }
  const snapshot = ledger.snapshot();
  assert.notEqual(validTaskEvidence(snapshot), null);
  const resumed = createTaskEvidence('task-many', structuredClone(snapshot));
  assert.deepEqual(resumed.unresolved().map(action => action.id), [pending.id]);
  assert.notEqual(resumed.begin('custom', {}).id, pending.id);
  assert.equal(snapshot.verifiedCount + snapshot.actions.filter(action => action.state === 'verified').length, 110);
});

test('verified archive retains concrete receipt references across recovery without evicting unknown work', () => {
  let ledger = createTaskEvidence('task-archive');
  const unknown = ledger.begin('custom', {});
  for (let i = 0; i < 160; i++) {
    const args = { path: `/tmp/archive-${i}` };
    const action = ledger.begin('edit_file', args);
    ledger.record('edit_file', args, { revision: revisionA }, 'mutating', action.id);
    ledger.record('read_file', { filename: args.path }, { revision: revisionA }, 'read-only');
    ledger = createTaskEvidence('task-archive', structuredClone(ledger.snapshot()));
  }
  const saved = ledger.snapshot();
  assert.equal(saved.archived.length + saved.actions.filter(a => a.state === 'verified').length, 160);
  assert.deepEqual(saved.archived[0], { id: 'task-archive:2', name: 'edit_file', target: fileTarget('/tmp/archive-0'),
    expectedRevision: revisionA, observedAt: saved.archived[0].artifact.observedAt,
    verifiedAt: saved.archived[0].verifiedAt, predicate: 'revision_equal',
    artifact: { version: 1, sourceActionId: 'task-archive:2', kind: 'file', uri: fileTarget('/tmp/archive-0'),
      revision: revisionA, observedAt: saved.archived[0].artifact.observedAt, privacy: 'private' } });
  assert(saved.archived[0].artifact.observedAt <= saved.archived[0].verifiedAt);
  assert.deepEqual(ledger.unresolved().map(a => a.id), [unknown.id]);
  assert.equal(validTaskEvidence({ ...saved, archived: [...saved.archived, { ...saved.archived[0], id: unknown.id }] }), null);
  // The receipt is kept as unknown. Its retry gate was released by the reads
  // that followed each restore (an inspection, test/task-engine.test.js).
  assert.equal(ledger.actions.find(action => action.id === unknown.id).state, 'outcome_unknown');
  assert.equal(ledger.unknownFor('custom', {}), null);
  assert.equal(Number(ledger.begin('custom', {}).id.split(':').at(-1)), 162);
});

test('receipt report exposes only host IDs and states, never targets or private values', async () => {
  const { taskReceiptReport } = await import('../src/task-evidence.js');
  const ledger = createTaskEvidence('task-private');
  const action = ledger.record('edit_file', { path: '/tmp/private-document' }, { revision: revisionA }, 'mutating');
  ledger.record('read_file', { filename: '/tmp/private-document' }, { revision: revisionA }, 'read-only');
  const unknown = ledger.begin('custom', { secret: 'credential' });
  const report = taskReceiptReport(ledger.snapshot());
  assert.match(report, new RegExp(`verified ${action.id}`));
  assert.match(report, new RegExp(`unresolved ${unknown.id} \\(outcome_unknown\\)`));
  assert(!/private-document|credential|\/tmp\/|[a-f0-9]{64}/.test(report));
});

test('the verified archive rolls: the oldest receipts go and the count keeps them', () => {
  const ledger = createTaskEvidence('task-exhaust');
  const unknown = ledger.begin('custom', {});
  for (let i = 0; i < 199; i++) {
    ledger.record('edit_file', { path: `/tmp/exhaust-${i}` }, { revision: revisionA }, 'mutating');
    ledger.record('read_file', { filename: `/tmp/exhaust-${i}` }, { revision: revisionA }, 'read-only');
    ledger.snapshot();
  }
  const next = ledger.begin('custom', { other: true });
  assert.equal(next.id, 'task-exhaust:201');
  // Begun and never recorded: running in this process, unknown once restored.
  assert.equal(ledger.runningFor('custom', {}).id, unknown.id);
  const snapshot = ledger.snapshot();
  assert.notEqual(validTaskEvidence(snapshot), null);
  assert.equal(createTaskEvidence('task-exhaust', snapshot).unknownFor('custom', {}).id, unknown.id);
  // The oldest verified receipts left the archive; the newest are kept.
  assert.equal(snapshot.archived.length, 100);
  assert(Number(snapshot.archived[0].id.split(':')[1]) > 2);
  assert.equal(snapshot.verifiedCount + ledger.actions.filter(a => a.state === 'verified').length, 199);
  assert.equal(taskOutcome(ledger), 'Unknown');
});

test('a full record drops its oldest action instead of refusing the next one', () => {
  const ledger = createTaskEvidence('task-full');
  for (let i = 0; i < 150; i++) ledger.record('custom', { i }, { ok: true }, 'mutating');
  assert.equal(ledger.actions.length, 100);
  assert.equal(ledger.actions[0].id, 'task-full:51');
  assert.equal(ledger.actions.at(-1).id, 'task-full:150');
  assert.equal(ledger.droppedUnresolved(), 50);
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.droppedUnresolved, 50);
  const resumed = createTaskEvidence('task-full', structuredClone(snapshot));
  assert.equal(resumed.droppedUnresolved(), 50);
  assert.equal(resumed.record('custom', { i: 150 }, { ok: true }, 'mutating').id, 'task-full:151');
  assert.match(taskReceiptReport(resumed.snapshot()), /51 older unresolved receipts dropped/);
});

const restart = ledger => createTaskEvidence(ledger.taskId, JSON.parse(JSON.stringify(ledger.snapshot())));
function unrelatedEdits(ledger, count) {
  for (let i = 0; i < count; i++) ledger.record('edit_file', { path: `/tmp/unrelated-${i}` }, { action: 'unchanged' }, 'mutating');
}

test('a transfer interrupted before its receipt keeps both endpoints through rollover and restart', () => {
  const pair = { source: 'original', destination: 'output' };
  for (const name of ['move_path', 'copy_path']) {
    const task = createTaskEvidence('interrupted-transfer');
    const transfer = task.begin(name, pair);
    const resumed = restart(task);
    unrelatedEdits(resumed, 101);
    const rolled = restart(resumed);
    assert.equal(rolled.unknownFor(name, { ...pair, source: 'different' }), null);
    assert.equal(rolled.unknownFor(name, { ...pair, destination: 'other' }), null);
    rolled.record('file_info', { path: pair.source }, { exists: true });
    rolled.record('file_info', { path: pair.destination }, { interrupted: true });
    assert.equal(rolled.unknownFor(name, { ...pair, source: './original' })?.id, transfer.id);
    assert.equal(taskOutcome(rolled), 'Unknown');
    const saved = rolled.snapshot();
    assert.equal(validTaskEvidence({ ...saved, pendingActions: [{ ...saved.pendingActions[0], source: 'relative' }] }), null);
    rolled.record('file_info', { path: pair.destination }, { exists: true });
    assert.equal(restart(rolled).unknownFor(name, pair), null);
    assert.equal(taskOutcome(rolled), 'Unknown');
  }
});

test('a retained transfer can be verified past a declined write but never past an uncertain one', () => {
  const pair = { source: 'draft', destination: 'output' };
  for (const refused of [true, false]) {
    const task = createTaskEvidence('rolled-transfer');
    const transfer = task.record('copy_path', pair, { revision: revisionA }, 'mutating');
    const later = task.record('write_document', { path: pair.destination }, refused ? { denied: true } : { interrupted: true }, 'mutating');
    unrelatedEdits(task, 101);
    const rolled = restart(task);
    rolled.record('read_file', { path: pair.destination }, { revision: revisionA });
    const recovered = restart(rolled);
    assert.deepEqual(openActions(recovered).map(item => item.id), refused ? [later.id] : [transfer.id, later.id]);
    assert.equal(taskOutcome(recovered), refused ? 'Blocked' : 'Unknown');
    if (refused) {
      const [verified] = recovered.archived;
      assert.equal(verified.id, transfer.id);
      assert.equal(verified.source, transfer.source);
      assert.equal(verified.requestHash, transfer.requestHash);
    }
  }
});

test('a timed-out edit blocks the same path across rollover and restart until that path is inspected', () => {
  const args = { path: '/tmp/uncertain', new_str: 'private edit' };
  const ledger = createTaskEvidence('task-uncertain');
  const unknown = ledger.record('edit_file', args, { timed_out: true }, 'mutating');
  const checked = createTaskEvidence('task-checked');
  checked.record('edit_file', args, { revision: revisionA }, 'mutating');
  checked.record('read_file', args, { revision: revisionA });
  // No reads in the uncertain task. Only the action window moves.
  for (const count of [99, 1, 1]) {
    unrelatedEdits(ledger, count);
    unrelatedEdits(checked, count);
    for (const task of [ledger, restart(ledger)]) {
      assert.equal(task.unknownFor('edit_file', { path: args.path })?.id, unknown.id);
      assert.deepEqual(openActions(task).map(item => item.id), [unknown.id]);
      assert.equal(taskOutcome(task), 'Unknown');
    }
    for (const task of [checked, restart(checked)]) assert.equal(taskOutcome(task), 'Verified');
  }
  const saved = ledger.snapshot();
  assert.equal(saved.actions.length, 100);
  assert.equal(saved.actions[0].id, 'task-uncertain:3');
  assert.equal(saved.nextSerial, 102);
  assert.equal(saved.droppedUnresolved, undefined);
  assert(!JSON.stringify(saved).includes('private edit'));
  assert.deepEqual(taskActionCounts(saved), { attempted: 101, verified: 0 });
  assert.match(taskReceiptReport(saved), /task-uncertain:1 \(outcome_unknown\)/);
  assert(!taskReceiptReport(saved).includes(args.path));
  const resumed = restart(ledger);
  resumed.record('read_file', { path: '/tmp/different' }, { revision: revisionB });
  resumed.record('read_file', args, { error: 'not readable' });
  assert.equal(resumed.unknownFor('edit_file', args)?.id, unknown.id);
  resumed.record('read_file', args, { revision: revisionB });
  assert.equal(restart(resumed).unknownFor('edit_file', args), null);
  assert.equal(taskOutcome(resumed), 'Unknown', 'an inspection releases the retry but proves no effect');
  assert.equal(resumed.exclude(unknown.id), true);
  assert.equal(taskOutcome(restart(resumed)), 'Finished');
});

test('inspecting an untargeted action releases the retry but rolling history cannot settle its unknown effect', () => {
  const ledger = createTaskEvidence('task-forgot');
  const unknown = ledger.record('custom', { only: 1 }, { outcome_unknown: true }, 'mutating');
  assert(ledger.unknownFor('custom', { only: 1 }));
  for (let i = 0; i < 100; i++) {
    ledger.record('edit_file', { path: `/tmp/forgot-${i}` }, { revision: revisionA }, 'mutating');
    ledger.record('read_file', { filename: `/tmp/forgot-${i}` }, { revision: revisionA }, 'read-only');
  }
  assert.equal(ledger.unknownFor('custom', { only: 1 }), null, 'the first read was already an inspection');
  ledger.snapshot();
  for (let i = 0; i < 100; i++) ledger.record('edit_file', { path: `/tmp/later-${i}` }, { revision: revisionB }, 'mutating');
  assert.equal(ledger.unknownFor('custom', { only: 1 }), null);
  assert.equal(ledger.droppedUnresolved(), 0);
  for (let i = 0; i < 100; i++) ledger.record('read_file', { filename: `/tmp/later-${i}` }, { revision: revisionB }, 'read-only');
  assert.deepEqual(ledger.unresolved().map(action => action.id), [unknown.id]);
  assert.equal(taskOutcome(restart(ledger)), 'Unknown');
});

test('rolled attempts stay open until an exact retry, replacement or verification settles them', () => {
  const ledger = createTaskEvidence('task-settle');
  const denied = { path: '/tmp/denied' }, failed = { path: '/tmp/failed' }, written = { path: '/tmp/written' };
  ledger.record('edit_file', denied, { denied: true }, 'mutating');
  ledger.record('edit_file', failed, { error: 'disk full' }, 'mutating');
  ledger.record('edit_file', written, { revision: revisionA }, 'mutating');
  unrelatedEdits(ledger, 104);
  const resumed = restart(ledger);
  assert.deepEqual(openActions(resumed).map(item => item.state), ['not_executed', 'failed', 'submitted']);
  assert.equal(taskOutcome(resumed), 'Blocked');
  resumed.record('edit_file', denied, { action: 'unchanged' }, 'mutating');
  const helper = resumed.startChild();
  helper.record('edit_file', failed, { action: 'unchanged' }, 'mutating');
  helper.record('read_file', written, { revision: revisionB });
  assert.equal(taskOutcome(resumed), 'Partial');
  helper.record('read_file', written, { revision: revisionA });
  assert.equal(taskOutcome(resumed), 'Verified');
  unrelatedEdits(resumed, 101);
  unrelatedEdits(helper, 101);
  assert.equal(taskOutcome(restart(resumed)), 'Verified', 'the settled attempts stay settled after the retries roll');
  assert.match(taskReceiptReport(resumed.snapshot()), /verified task-settle:3/);

  const replaced = restart(ledger);
  replaced.record('edit_file', written, { revision: revisionB }, 'mutating');
  replaced.record('read_file', written, { revision: revisionB });
  assert.deepEqual(openActions(restart(replaced)).map(item => item.state), ['not_executed', 'failed']);
});

test('a helper retains its unknown operation and exact inspection key across both history limits', () => {
  const ledger = createTaskEvidence('task-many');
  const child = ledger.startChild();
  const args = { body: 'private action' };
  const unknown = child.record('custom', args, { outcome_unknown: true }, 'mutating', null, null, 'private resource');
  unrelatedEdits(child, 105);
  const changes = changesFrom(child, new Set([unknown.id]));
  assert.deepEqual(changes, [{ id: unknown.id, tool: 'custom', state: 'outcome_unknown' }]);
  assert.equal(buildReport({ submission: { status: 'complete', summary: 'Done.' } },
    { profile: { name: 'worker' }, observed: new Set(), changes }).status, 'partial');
  child.close();
  for (let i = 0; i < 22; i++) ledger.startChild().close();
  const restored = restart(ledger);
  const other = restored.startChild();
  assert.equal(other.unknownFor('custom', args)?.id, unknown.id);
  assert.equal(other.unknownFor('custom', { body: 'different' }), null);
  assert.equal(taskOutcome(restored), 'Unknown');
  const snapshot = JSON.stringify(restored.snapshot());
  assert(!snapshot.includes(args.body));
  assert(!snapshot.includes('private resource'));
  assert.equal(restored.exclude(unknown.id), true);
  const scoped = restart(restored);
  assert.equal(taskOutcome(scoped), 'Finished');
  scoped.record('look', {}, { ok: true }, 'read-only', null, null, 'another resource');
  assert.equal(scoped.unknownFor('custom', args)?.id, unknown.id, 'exclusion alone never permits a retry');
  scoped.record('look', {}, { ok: true }, 'read-only', null, null, 'private resource');
  assert.equal(restart(scoped).unknownFor('custom', args), null);
});

test('pending receipts cannot duplicate live or archived ids, claim verification or carry arbitrary data', () => {
  const ledger = createTaskEvidence('task-validate');
  const edit = { path: '/tmp/verified' };
  ledger.record('edit_file', edit, { revision: revisionA }, 'mutating');
  ledger.record('read_file', edit, { revision: revisionA });
  ledger.record('custom', { value: 'private body' }, { timeout: true }, 'mutating');
  unrelatedEdits(ledger, 101);
  const saved = ledger.snapshot();
  const [first] = saved.pendingActions;
  assert.equal(validTaskEvidence(saved).pendingActions[0].id, first.id);
  assert.equal(validTaskEvidence({ ...saved, nextSerial: undefined }), null);
  for (const invalid of [null, {}, [first, first], [{ ...first, id: saved.actions[0].id }],
    [{ ...first, id: saved.archived[0].id }], [{ ...first, id: 'task-validate:999' }],
    [{ ...first, state: 'verified' }], [{ ...first, state: 'submitted' }],
    [{ ...first, operationHash: 'body' }], [{ ...first, inspectedAt: 'yesterday' }],
    [{ ...first, excluded: true, inspectedAt: first.observedAt }]]) {
    assert.equal(validTaskEvidence({ ...saved, pendingActions: invalid }), null);
  }
  const clean = validTaskEvidence({ ...saved, pendingActions: [{ ...first, args: 'private body', result: 'private body' }] });
  assert.deepEqual(clean.pendingActions, [first]);
});

test('full pending receipts refuse a new change before losing a guard and release space after reconciliation', () => {
  const ledger = createTaskEvidence('task-capacity');
  for (let i = 0; i < 612; i++) ledger.record('custom', { i }, { outcome_unknown: true }, 'mutating');
  const saved = ledger.snapshot();
  assert.equal(saved.actions.length, 100);
  assert.equal(saved.pendingActions.length, 512);
  assert.equal(validTaskEvidence({ ...saved, nextSerial: undefined }), null);
  const extra = { ...saved.actions[0], id: 'task-capacity:613' };
  assert.equal(validTaskEvidence({ ...saved, nextSerial: 613, pendingActions: [...saved.pendingActions, extra] }), null);
  assert.match(taskReceiptReport(saved), /and 512 more/);
  const resumed = restart(ledger);
  assert.throws(() => resumed.begin('another_change'), /capacity/);
  assert.equal(resumed.snapshot().nextSerial, 612);
  assert.equal(resumed.unknownFor('custom', { i: 0 }).id, 'task-capacity:1');
  assert.equal(resumed.unknownFor('custom', { i: 611 }).id, 'task-capacity:612');
  assert.equal(resumed.exclude('task-capacity:1'), true);
  resumed.record('look', {}, { ok: true });
  assert.equal(resumed.begin('another_change').id, 'task-capacity:613');
  assert.equal(taskOutcome(restart(resumed)), 'Unknown');
});

test('the saved helper limit cannot retire the last record of an unknown change', () => {
  const ledger = createTaskEvidence('task-helpers');
  for (let i = 0; i < 64; i++) {
    const child = ledger.startChild();
    child.record('edit_file', { path: `/tmp/held-${i}` }, { timed_out: true }, 'mutating');
    child.close();
  }
  const resumed = restart(ledger);
  assert.throws(() => resumed.startChild(), /capacity/);
  const first = { path: '/tmp/held-0' };
  assert.equal(resumed.unknownFor('edit_file', first).id, 'task-helpers-s1:1');
  resumed.exclude('task-helpers-s1:1');
  assert.throws(() => resumed.startChild(), /capacity/, 'the retry is still guarded');
  resumed.record('read_file', first, { revision: revisionA });
  assert.equal(resumed.startChild().taskId, 'task-helpers-s65');
  assert.equal(restart(resumed).unknownFor('edit_file', { path: '/tmp/held-1' }).id, 'task-helpers-s2:1');
});

test('a record of nothing but running calls cannot rotate any of them', () => {
  const ledger = createTaskEvidence('task-running');
  for (let i = 0; i < 100; i++) ledger.begin('custom', { i });
  assert.throws(() => ledger.begin('custom', { i: 100 }), /capacity/);
  assert.equal(ledger.unresolved().length, 100);
});

test('each subagent run keeps its own rolling record, saved with the task', () => {
  const ledger = createTaskEvidence('task-family');
  ledger.record('custom', { root: true }, { ok: true }, 'mutating');
  const child = ledger.startChild();
  assert.equal(child.taskId, 'task-family-s1');
  for (let i = 0; i < 130; i++) child.record('custom', { i }, { ok: true }, 'mutating');
  // The child's actions fill its own record, never the task's.
  assert.equal(ledger.actions.length, 1);
  assert.equal(child.actions.length, 100);
  assert.equal(child.droppedUnresolved(), 30);
  assert.equal(ledger.unresolved().length, 101);
  assert.equal(taskOutcome(ledger), 'Finished');
  child.close();
  const snapshot = structuredClone(ledger.snapshot());
  assert.equal(snapshot.subrecords.length, 1);
  assert.notEqual(validTaskEvidence(snapshot), null);
  const resumed = createTaskEvidence('task-family', snapshot);
  assert.deepEqual(resumed.records().map(record => record.taskId), ['task-family', 'task-family-s1']);
  assert.equal(resumed.unresolved().length, 101);
  assert.equal(resumed.startChild().taskId, 'task-family-s2');
  // Nested or duplicated subagent records are refused whole.
  assert.equal(validTaskEvidence({ ...snapshot, subrecords: [{ ...snapshot.subrecords[0], subrecords: [] }] }), null);
  assert.equal(validTaskEvidence({ ...snapshot, subrecords: [snapshot.subrecords[0], snapshot.subrecords[0]] }), null);
  assert.equal(validTaskEvidence({ ...snapshot, nextChild: 0 }), null);
});

test('an unknown or running change in one record holds back the same change in the others', () => {
  const ledger = createTaskEvidence('task-shared');
  const first = ledger.startChild();
  const second = ledger.startChild();
  const running = first.begin('edit_file', { path: '/tmp/shared' });
  assert.equal(second.runningFor('edit_file', { path: '/tmp/shared' }).id, running.id);
  assert.equal(ledger.runningFor('edit_file', { path: '/tmp/shared' }).id, running.id);
  first.record('edit_file', { path: '/tmp/shared' }, { timed_out: true }, 'mutating', running.id);
  assert.equal(second.unknownFor('edit_file', { path: '/tmp/shared' }).id, running.id);
  assert.equal(taskOutcome(ledger), 'Unknown');
  // A look from any record releases the gate; a read in the task verifies a
  // subagent's change.
  second.record('read_file', { filename: '/tmp/shared' }, { revision: revisionB }, 'read-only');
  assert.equal(ledger.unknownFor('edit_file', { path: '/tmp/shared' }), null);
  const edit = second.record('edit_file', { path: '/tmp/other' }, { revision: revisionA }, 'mutating');
  ledger.record('read_file', { filename: '/tmp/other' }, { revision: revisionA }, 'read-only');
  assert.equal(edit.state, 'verified');
  // /scope on the task reaches a subagent's action.
  assert.equal(ledger.exclude(running.id), true);
  assert.equal(taskOutcome(ledger), 'Verified');
});

test('the task keeps its latest subagent records; older finished ones are counted', () => {
  const ledger = createTaskEvidence('task-many-children');
  const live = ledger.startChild();
  for (let i = 0; i < 25; i++) {
    const child = ledger.startChild();
    child.record('custom', { i }, { ok: true }, 'mutating');
    child.close();
  }
  const ids = ledger.records().map(record => record.taskId);
  assert.equal(ids.length, 21);
  assert(ids.includes(live.taskId));
  assert.equal(ledger.droppedUnresolved(), 6);
  assert.notEqual(validTaskEvidence(ledger.snapshot()), null);
});

test('a closed helper keeps its timed-out call through helper 21 until the handler returns', async () => {
  const ledger = createTaskEvidence('task-late-helper');
  const first = ledger.startChild();
  // A completed, unchecked change can eventually be counted and retired.
  first.record('notify', {}, { ok: true }, 'mutating');
  const args = { body: 'same' };
  const action = first.begin('post_update', args);
  const { promise, resolve } = Promise.withResolvers();
  assert.equal(first.untilReturned(action.id, promise), true);
  first.record('post_update', args, { timed_out: true }, 'mutating', action.id);
  first.close();
  for (let i = 2; i <= 20; i++) ledger.startChild().close();
  assert.equal(ledger.runningFor('post_update', args)?.id, action.id);

  const latest = ledger.startChild();
  assert.equal(latest.taskId, 'task-late-helper-s21');
  assert.equal(ledger.runningFor('post_update', args)?.id, action.id);
  assert.equal(latest.runningFor('post_update', args)?.id, action.id);
  assert.equal(latest.stillReturning(action.id), true);
  assert.equal(ledger.unknownFor('post_update', args), null);
  assert.equal(ledger.droppedUnresolved(), 0);
  assert.equal(taskOutcome(ledger), 'Unknown');
  latest.record('list_files', {}, { files: [] }, 'read-only');
  assert.equal(action.inspectedAt, undefined);
  const saved = validTaskEvidence(structuredClone(ledger.snapshot()));
  assert.equal(saved.subrecords.length, 20);
  const restored = createTaskEvidence(ledger.taskId, saved);
  assert.equal(restored.runningFor('post_update', args), null);
  assert.equal(restored.unknownFor('post_update', args)?.id, action.id);
  assert.equal(taskOutcome(restored), 'Unknown');

  resolve({ ok: true });
  await promise;
  assert.equal(ledger.runningFor('post_update', args), null);
  assert.equal(latest.unknownFor('post_update', args)?.id, action.id);
  latest.record('list_files', {}, { files: [] }, 'read-only');
  assert.equal(ledger.unknownFor('post_update', args), null);
  latest.close();
  ledger.startChild().close();
  // Inspection permits retry. It cannot settle a lost receipt (#1179).
  assert.equal(ledger.records().includes(first), true);
  assert.equal(ledger.droppedUnresolved(), 0);
  assert.equal(taskOutcome(restart(ledger)), 'Unknown');
  assert.equal(ledger.exclude(action.id), true);
  ledger.startChild().close();
  assert.equal(ledger.records().includes(first), false);
  assert.equal(ledger.droppedUnresolved(), 1);
  assert.equal(taskOutcome(restart(ledger)), 'Finished');
});

test('closed helpers awaiting a result stay within the saved record limit even when none can retire', () => {
  const ledger = createTaskEvidence('task-full-helpers');
  const pending = Array.from({ length: 64 }, (_, n) => {
    const child = ledger.startChild();
    const action = child.begin('post_update', { n });
    child.close();
    return { child, action };
  });
  assert.equal(ledger.runningFor('post_update', { n: 0 })?.id, pending[0].action.id);
  assert.throws(() => ledger.startChild(), /capacity reached/);
  const saved = validTaskEvidence(ledger.snapshot());
  assert.equal(saved.nextChild, 64);
  assert.equal(saved.subrecords.length, 64);
  assert.equal(ledger.droppedUnresolved(), 0);
  pending[1].child.discard(pending[1].action.id);
  const next = ledger.startChild();
  assert.equal(next.taskId, 'task-full-helpers-s65');
  assert.equal(next.runningFor('post_update', { n: 0 })?.id, pending[0].action.id);
  assert.equal(validTaskEvidence(ledger.snapshot()).subrecords.length, 64);
  next.close();
  for (const { child, action } of pending) child.discard(action.id);
  ledger.startChild().close();
  assert.equal(validTaskEvidence(ledger.snapshot()).subrecords.length, 20);
});

test('scope exclusions round-trip without erasing historical unknown effects', () => {
  const ledger = createTaskEvidence('task-scoped', null, 'submit one item');
  const unknown = ledger.begin('custom', {});
  assert.equal(ledger.exclude(unknown.id), true);
  const saved = structuredClone(ledger.snapshot());
  const restored = createTaskEvidence('task-scoped', saved);
  assert.equal(restored.objective, 'submit one item');
  assert.deepEqual(restored.unresolved(), []);
  assert.equal(restored.unknownFor('custom', {}).id, unknown.id);
  assert.equal(restored.exclude(unknown.id), false);
  assert.equal(validTaskEvidence({ ...saved, excludedActionIds: ['task-scoped:999'] }), null);
  unrelatedEdits(restored, 101);
  const rolled = restart(restored);
  assert.deepEqual(rolled.unresolved(), []);
  assert.equal(rolled.unknownFor('custom', {}).id, unknown.id);
  assert.equal(rolled.exclude(unknown.id), false);
});

test('completed file output stores a private versioned reference through archive and restore', () => {
  const ledger = createTaskEvidence('art-file');
  const action = ledger.begin('edit_file', { path: '/tmp/output.txt' });
  ledger.record('edit_file', { path: '/tmp/output.txt' }, { revision: revisionA, content: 'TOP SECRET' }, 'mutating', action.id);
  assert.deepEqual(action.artifact, { version: 1, sourceActionId: action.id, kind: 'file', uri: fileTarget('/tmp/output.txt'),
    revision: revisionA, observedAt: action.observedAt, privacy: 'private' });
  assert(!JSON.stringify(ledger.snapshot()).includes('TOP SECRET'));
  ledger.record('read_file', { filename: '/tmp/output.txt' }, { revision: revisionA }, 'read-only');
  for (let i = 0; i < 91; i++) {
    const args = { path: `/tmp/other-${i}` };
    const receipt = ledger.begin('edit_file', args);
    ledger.record('edit_file', args, { revision: revisionB }, 'mutating', receipt.id);
    ledger.record('read_file', { filename: args.path }, { revision: revisionB }, 'read-only');
  }
  const restored = createTaskEvidence('art-file', structuredClone(ledger.snapshot()));
  assert.deepEqual(restored.snapshot().archived.find(item => item.id === action.id).artifact, action.artifact);
});

test('inspectable saved-record response is a reference, never verification or arbitrary result text', () => {
  const ledger = createTaskEvidence('art-record');
  const action = ledger.begin('save_record');
  ledger.record('save_record', {}, { ok: true, artifact: { kind: 'saved_record', uri: 'https://example.test/records/42', revision: revisionB, content: 'SECRET' } }, 'mutating', action.id);
  assert.equal(action.state, 'submitted');
  assert.deepEqual(action.artifact, { version: 1, sourceActionId: action.id, kind: 'saved_record',
    uri: 'https://example.test/records/42', revision: revisionB, observedAt: action.observedAt, privacy: 'private' });
  assert(!JSON.stringify(ledger.snapshot()).includes('SECRET'));
  assert.equal(createTaskEvidence('art-record', structuredClone(ledger.snapshot())).actions[0].state, 'submitted');
});

test('malformed, credential-bearing, mismatched and oversized artifact references fail closed on restore', () => {
  const ledger = createTaskEvidence('art-bad');
  const action = ledger.record('edit_file', { path: '/tmp/output.txt' }, { revision: revisionA }, 'mutating');
  const saved = ledger.snapshot();
  for (const artifact of [
    { version: 1, sourceActionId: action.id, kind: 'file', uri: '/tmp/output.txt', revision: revisionA, observedAt: action.observedAt, privacy: 'public' },
    { version: 1, sourceActionId: 'art-bad:999', kind: 'file', uri: '/tmp/output.txt', revision: revisionA, observedAt: action.observedAt, privacy: 'private' },
    { version: 1, sourceActionId: action.id, kind: 'file', uri: '../relative', revision: revisionA, observedAt: action.observedAt, privacy: 'private' },
    { version: 1, sourceActionId: action.id, kind: 'file', uri: '/tmp/' + 'x'.repeat(4100), revision: revisionA, observedAt: action.observedAt, privacy: 'private' },
    { version: 2, sourceActionId: action.id, kind: 'file', uri: '/tmp/output.txt', revision: revisionA, observedAt: action.observedAt, privacy: 'private' },
  ]) assert.equal(validTaskEvidence({ ...saved, actions: [{ ...action, artifact }] }), null);
  for (const uri of ['https://user:pass@example.test/r', 'https://example.test/r?token=secret', 'javascript:alert(1)', 'https://example.test/r#frag']) {
    const bad = ledger.record('save_record', {}, { ok: true, artifact: { kind: 'saved_record', uri, revision: revisionB } }, 'mutating');
    assert.equal(bad.artifact, undefined);
  }
});

// 5. Unknown untargeted actions block only the identical operation.
test("an inspection matches a resource digest across restart and across task records", () => {
  const ledger = createTaskEvidence("inspect");
  const key = "private-account/private-item";
  const args = { path: "private-item" };
  const item = ledger.begin("update", args, key);
  ledger.record("update", args, { outcome_unknown: true }, "mutating", item.id);
  const snapshot = ledger.snapshot();
  assert.match(snapshot.actions[0].inspectionHash, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-account|private-item/);
  const restored = createTaskEvidence("inspect", snapshot);
  restored.record("list_files", {}, {}, "read-only");
  restored.record("read", {}, {}, "read-only", null, null, "other-item");
  restored.record("read", {}, { error: "failed" }, "read-only", null, null, key);
  restored.record("read", {}, { outcome_unknown: true }, "read-only", null, null, key);
  restored.record("read", {}, { timed_out: true }, "read-only", null, null, key);
  assert.equal(restored.unknownFor("update", args).id, item.id);
  const child = restored.startChild("reader");
  child.record("read", {}, {}, "read-only", null, null, key);
  assert.equal(restored.unknownFor("update", args), null);
  assert.equal(restored.actions[0].state, "outcome_unknown", "inspection is not verification");
  snapshot.actions[0].inspectionHash = "untrusted";
  assert.equal(validTaskEvidence(snapshot), null);
});

test("an unknown run_shell outcome blocks only the same command, across restore", () => {
  const evidence = createTaskEvidence("task-shell");
  const action = evidence.begin("run_shell", { command: "slow-command" });
  evidence.record("run_shell", { command: "slow-command" }, { timed_out: true, error: "timed out" }, "mutating", action.id);
  assert.equal(evidence.unknownFor("run_shell", { command: "other-command" }), null);
  assert.equal(evidence.unknownFor("run_shell", { command: "slow-command" })?.id, action.id);
  const restored = createTaskEvidence("task-shell", evidence.snapshot());
  assert.equal(restored.unknownFor("run_shell", { command: "other-command" }), null);
  assert.equal(restored.unknownFor("run_shell", { command: "slow-command" })?.id, action.id);
  assert(!JSON.stringify(evidence.snapshot()).includes("slow-command"), "only a digest of the arguments is stored");
});

test("legacy untargeted unknown records without a digest still block by name", () => {
  const snapshot = { version: 1, taskId: "legacy", actions: [{ id: "legacy:1", name: "run_shell", target: null, state: "outcome_unknown", expectedRevision: null, observedAt: new Date().toISOString() }], observations: [] };
  assert.equal(createTaskEvidence("legacy", snapshot).unknownFor("run_shell", { command: "anything" })?.id, "legacy:1");
});

// 6. The live record holds only what the saved record accepts (#644).
test("a path too long to store names no target, so the record stays saveable (#644)", () => {
  const evidence = createTaskEvidence("task-long-path", null, "edit a file");
  const path = "a".repeat(5000);
  const action = evidence.begin("edit_file", { path });
  assert.equal(action.target, null);
  assert(validTaskEvidence(evidence.snapshot()), "valid while the call runs");
  evidence.record("edit_file", { path }, { error: "ENAMETOOLONG" }, "mutating", action.id);
  evidence.record("read_file", { path }, { revision: revisionA }, "read-only");
  const saved = validTaskEvidence(evidence.snapshot());
  assert(saved, "valid once the call is recorded");
  assert.deepEqual(saved.actions.map((item) => [item.target, item.state]), [[null, "failed"]]);
  // A path within the limit is a target as before.
  assert.equal(evidence.begin("edit_file", { path: "/tmp/A" }).target, fileTarget("/tmp/A"));
});

test("an objective over the saved limit is cut, and a blank one is left out (#644)", () => {
  const long = createTaskEvidence("task-long-objective", null, `/learn ${"x".repeat(50000)}`);
  assert.equal(long.objective.length, 50000);
  assert.equal(validTaskEvidence(long.snapshot()).objective, long.objective);
  for (const blank of ["", "   "]) {
    const evidence = createTaskEvidence("task-blank-objective", null, blank);
    assert.equal(evidence.objective, undefined);
    assert(validTaskEvidence(evidence.snapshot()));
  }
  assert.equal(createTaskEvidence("task-objective", null, "Tidy the folder").objective, "Tidy the folder");
});

// 7. An edit that wrote nothing, and a verified action the record lets go (#647).
test("an edit that changes nothing does not replace the real edit before it (#647)", () => {
  const evidence = createTaskEvidence("task-noop");
  const args = { path: "/tmp/noop-647" };
  const edit = evidence.record("edit_file", args, { path: args.path, action: "modified", revision: revisionA }, "mutating");
  const noop = evidence.record("edit_file", args, { path: args.path, action: "unchanged" }, "mutating");
  assert.equal(noop.unchanged, true);
  assert.deepEqual(openActions(evidence).map((action) => action.id), [edit.id], "the real edit is still to be checked");
  assert.deepEqual(uncheckedActions(evidence), [], "an edit that wrote nothing leaves nothing to check");
  assert.equal(taskOutcome(evidence), "Partial");
  const restored = createTaskEvidence("task-noop", evidence.snapshot());
  assert.equal(taskOutcome(restored), "Partial", "the saved record says the same");
  for (const record of [evidence, restored]) {
    record.record("read_file", args, { revision: revisionA }, "read-only");
    assert.equal(record.actions[0].state, "verified", "the read verifies the latest edit that wrote something");
    assert.equal(taskOutcome(record), "Verified");
    assert.match(taskReceiptReport(record.snapshot()), /unresolved none/);
  }
});

test("an edit that changes nothing still settles a failed attempt at the same file (#647)", () => {
  const evidence = createTaskEvidence("task-noop-retry");
  const args = { path: "/tmp/noop-retry-647" };
  evidence.record("edit_file", args, { path: args.path, action: "old_str_not_found", error: "old_str was not found" }, "mutating");
  assert.equal(taskOutcome(evidence), "Blocked");
  evidence.record("edit_file", args, { path: args.path, action: "unchanged" }, "mutating");
  assert.equal(taskOutcome(evidence), "Finished");
  // Only an edit_file that ran and returned no revision can carry the mark.
  const forged = evidence.snapshot();
  forged.actions[0] = { ...forged.actions[0], unchanged: true };
  assert.equal(validTaskEvidence(forged), null);
});

test("a verified action the rolling record lets go is still counted as verified (#647)", () => {
  const evidence = createTaskEvidence("task-dropped-verified");
  const args = { path: "/tmp/dropped-647" };
  const edit = evidence.record("edit_file", args, { path: args.path, revision: revisionA }, "mutating");
  // No longer counted as open (/scope-drop), then read back all the same.
  assert.equal(evidence.exclude(edit.id), true);
  evidence.record("read_file", args, { revision: revisionA }, "read-only");
  assert.equal(edit.state, "verified");
  // Nothing here can be archived, so the full record lets its oldest action go.
  for (let i = 0; i < 100; i++) evidence.record("run_shell", { command: `step ${i}` }, { exit_code: 0 }, "mutating");
  const saved = validTaskEvidence(evidence.snapshot());
  assert(saved);
  assert.equal(saved.actions.some((action) => action.id === edit.id), false, "the record rolled past it");
  assert.equal(saved.verifiedCount, 1);
  assert.equal(saved.droppedUnresolved, undefined);
  assert.match(taskReceiptReport(saved), /; verified 1 \(1 older receipts no longer listed\)/);
  // An edit that wrote nothing is not counted as unresolved when it is let go.
  const noops = createTaskEvidence("task-dropped-noop");
  noops.record("edit_file", args, { path: args.path, action: "unchanged" }, "mutating");
  for (let i = 0; i < 100; i++) noops.record("run_shell", { command: `step ${i}` }, { exit_code: 0 }, "mutating");
  assert.equal(noops.droppedUnresolved(), 0);
});

// 8. Retries and replacements across the records of one task (#643).
test("a retry or a replacement counts in whichever record of the task it was made (#643)", () => {
  const args = { path: "/tmp/family-643" };
  const failed = { path: args.path, error: "old_str was not found" };
  const written = (revision) => ({ path: args.path, action: "modified", revision });
  // The task's own failed edit, then a subagent's edit of the same file.
  const handedOver = createTaskEvidence("task-handed-over");
  handedOver.record("edit_file", args, failed, "mutating");
  assert.equal(taskOutcome(handedOver), "Blocked");
  const worker = handedOver.startChild();
  worker.record("edit_file", args, written(revisionA), "mutating");
  assert.equal(taskOutcome(handedOver), "Partial", "only the subagent's edit is still to be checked");
  worker.record("read_file", args, { revision: revisionA }, "read-only");
  assert.equal(taskOutcome(handedOver), "Verified");
  assert.equal(taskOutcome(createTaskEvidence("task-handed-over", handedOver.snapshot())), "Verified", "the saved record says the same");
  // A subagent's failed edit, then the task's own.
  const takenBack = createTaskEvidence("task-taken-back");
  takenBack.startChild().record("edit_file", args, failed, "mutating");
  assert.equal(taskOutcome(takenBack), "Blocked");
  takenBack.record("edit_file", args, written(revisionA), "mutating");
  takenBack.record("read_file", args, { revision: revisionA }, "read-only");
  assert.equal(taskOutcome(takenBack), "Verified");
  // The task's edit, replaced by a subagent's: only the later one can be read back.
  const replaced = createTaskEvidence("task-replaced");
  replaced.record("edit_file", args, written(revisionA), "mutating");
  const second = replaced.startChild();
  second.record("edit_file", args, written(revisionB), "mutating");
  second.record("read_file", args, { revision: revisionB }, "read-only");
  assert.equal(taskOutcome(replaced), "Verified");
  assert.deepEqual(openActions(replaced), []);
});

test("an earlier success in another record settles nothing that failed after it (#643)", () => {
  const args = { path: "/tmp/family-order-643" };
  const evidence = createTaskEvidence("task-order");
  const worker = evidence.startChild();
  worker.record("edit_file", args, { path: args.path, action: "modified", revision: revisionA }, "mutating");
  worker.record("read_file", args, { revision: revisionA }, "read-only");
  evidence.record("edit_file", args, { path: args.path, error: "old_str was not found" }, "mutating");
  assert.equal(taskOutcome(evidence), "Blocked");
  // Another file, or another tool, settles nothing either.
  const other = evidence.startChild();
  other.record("edit_file", { path: "/tmp/family-other-643" }, { revision: revisionB }, "mutating");
  other.record("run_shell", { command: "true" }, { exit_code: 0 }, "mutating");
  assert.equal(taskOutcome(evidence), "Blocked");
  // Results recorded one after another in different records never share a time.
  const times = [...evidence.actions, ...worker.actions, ...other.actions].map((action) => action.observedAt);
  assert.equal(new Set(times).size, times.length);
});

function verifiedEdit(record, path, revision) {
  const action = record.record("edit_file", { path }, { path, action: "modified", revision }, "mutating");
  record.record("read_file", { path }, { revision }, "read-only");
  return action;
}

for (const viaHelper of [true, false]) {
  test(`settled attempts stay settled after ${viaHelper ? 'helper retirement' : 'archive rollover'} (#1179)`, () => {
    const task = createTaskEvidence('settled');
    const worker = viaHelper ? task.startChild() : task;
    const attempts = [
      ['failed', { error: 'disk full' }],
      ['not_executed', { denied: true }],
      ['submitted', { revision: revisionA }],
    ];
    const ids = new Set(), retries = new Set();
    for (const [name, result] of attempts) {
      ids.add(task.record('edit_file', { path: name }, result, 'mutating').id);
      retries.add(verifiedEdit(worker, name, revisionB).id);
    }
    assert.equal(taskOutcome(task), 'Verified');
    if (viaHelper) {
      worker.close();
      for (let i = 0; i < 20; i++) task.startChild().close();
      assert.equal(task.records().includes(worker), false);
    } else {
      for (let i = 0; i < 200; i++) {
        verifiedEdit(task, `other-${i}`, revisionA);
        task.snapshot();
      }
      assert.equal(task.archived.length, 100);
      assert.ok(task.archived.every(item => !retries.has(item.id)));
    }
    for (const record of [task, restart(task)]) {
      const changes = changesFrom(record, ids);
      assert.deepEqual(changes.map(item => item.state), attempts.map(([name]) => name));
      assert.deepEqual(changes.filter(item => item.retried).map(item => item.state), viaHelper ? [] : ['failed', 'not_executed']);
      assert.deepEqual(openActions(record), []);
      assert.equal(taskOutcome(record), 'Verified');
      record.record('read_file', { path: 'submitted' }, { revision: revisionA });
      assert.equal(record.actions[2].state, 'submitted', 'a read cannot verify a superseded write');
      unrelatedEdits(record, 101);
      assert.equal(record.pendingActions.length, 0, 'settled attempts do not reappear in pending receipts');
      assert.equal(taskOutcome(restart(record)), 'Verified');
    }
  });
}

test('a rolled no-op retries a failure without superseding an earlier write (#1179)', () => {
  const task = createTaskEvidence('rolled-noop');
  task.record('edit_file', { path: 'failed' }, { error: 'disk full' }, 'mutating');
  const edit = task.record('edit_file', { path: 'edit' }, { revision: revisionA }, 'mutating');
  const helper = task.startChild();
  for (const path of ['failed', 'edit']) helper.record('edit_file', { path }, { action: 'unchanged' }, 'mutating');
  unrelatedEdits(helper, 100);
  const resumed = restart(task);
  assert.deepEqual(openActions(resumed).map(item => item.id), [edit.id]);
  assert.equal(taskOutcome(resumed), 'Partial');
});

test('a successful retry never settles an unknown receipt when its helper retires (#1179)', () => {
  const task = createTaskEvidence('unknown-retry');
  const args = { path: 'doc' };
  const unknown = task.record('edit_file', args, { outcome_unknown: true }, 'mutating');
  const helper = task.startChild();
  verifiedEdit(helper, args.path, revisionA);
  helper.close();
  for (let i = 0; i < 20; i++) task.startChild().close();
  assert.equal(task.records().includes(helper), false);
  for (const record of [task, restart(task)]) {
    assert.deepEqual(openActions(record).map(item => item.id), [unknown.id]);
    assert.equal(taskOutcome(record), 'Unknown');
  }
});

test('only a failed, refused or superseded recent action can carry a settlement (#1179)', () => {
  const task = createTaskEvidence('validate-settled');
  task.record('edit_file', { path: 'lost' }, { timed_out: true }, 'mutating');
  task.record('edit_file', { path: 'noop' }, { action: 'unchanged' }, 'mutating');
  task.record('edit_file', { path: 'failed' }, { error: 'disk full' }, 'mutating');
  const saved = task.snapshot();
  for (const [index, settledBy] of [[0, 'self'], [0, 'other'], [1, 'other'], [2, 'private data']]) {
    const invalid = structuredClone(saved);
    invalid.actions[index].settledBy = settledBy;
    assert.equal(validTaskEvidence(invalid), null);
  }
});

test('archiving a helper write preserves its order before a later failure, even when verified last (#1179)', () => {
  const task = createTaskEvidence('archive-order');
  const helper = task.startChild();
  const args = { path: 'doc' };
  const first = helper.record('edit_file', args, { revision: revisionA }, 'mutating');
  const failed = task.record('edit_file', args, { error: 'disk full' }, 'mutating');
  task.record('read_file', args, { revision: revisionA });
  assert.equal(taskOutcome(task), 'Blocked');
  for (let i = 0; i < 91; i++) verifiedEdit(helper, `other-${i}`, revisionB);
  helper.snapshot();
  assert.equal(taskOutcome(task), 'Blocked');
  const saved = validTaskEvidence(structuredClone(task.snapshot()));
  const archived = saved.subrecords[0].archived[0];
  assert.equal(archived.id, first.id);
  assert.equal(archived.observedAt, first.observedAt);
  assert.ok(archived.observedAt < failed.observedAt && failed.observedAt < archived.verifiedAt);
  assert.equal(taskOutcome(restart(task)), 'Blocked');
  archived.observedAt = failed.observedAt;
  assert.equal(validTaskEvidence(saved), null, 'an archived write time must match its artifact');
  // Previous records have just the artifact's write time and the verification time.
  delete archived.observedAt;
  assert.equal(taskOutcome(createTaskEvidence(task.taskId, saved)), 'Blocked');
});

test('old receipts without a write time cannot establish order across records (#1179)', t => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const task = createTaskEvidence('old-archive');
  const helper = task.startChild();
  const args = { path: 'doc' };
  task.record('edit_file', args, { error: 'disk full' }, 'mutating');
  helper.record('edit_file', args, { revision: revisionA }, 'mutating');
  unrelatedEdits(helper, 100);
  task.record('read_file', args, { revision: revisionA });
  const saved = structuredClone(task.snapshot());
  const archived = saved.subrecords[0].archived[0];
  // An earlier reader might have discarded the optional settlement field.
  delete saved.actions[0].settledBy;
  const restored = createTaskEvidence(task.taskId, saved);
  assert.equal(taskOutcome(restored), 'Verified', 'the write followed the failure');
  assert.ok(restored.begin('custom').observedAt > archived.verifiedAt, 'the clock resumes after the last read');
  for (const time of [null, 'invalid', restored.actions.at(-1).observedAt]) {
    archived.observedAt = time;
    assert.equal(validTaskEvidence(saved), null);
  }
  // Before these fields existed, a pending receipt had no artifact either.
  delete archived.observedAt;
  assert.ok(validTaskEvidence(saved));
  assert.equal(taskOutcome(createTaskEvidence(task.taskId, saved)), 'Blocked', 'a read alone cannot prove a retry');
});

for (const fillers of [0, 100]) {
  test(`a read of a helper's ${fillers ? 'pending' : 'recent'} edit cannot resolve a later parent failure (#1179)`, () => {
    const task = createTaskEvidence('pending-order');
    const helper = task.startChild();
    const args = { path: 'doc' };
    const first = helper.record('edit_file', args, { revision: revisionA }, 'mutating');
    unrelatedEdits(helper, fillers);
    assert.equal(helper.pendingActions.length, fillers ? 1 : 0);
    const failed = task.record('edit_file', args, { error: 'disk full' }, 'mutating');
    task.record('read_file', args, { revision: revisionA });
    for (const record of [task, restart(task)]) {
      assert.equal(taskOutcome(record), 'Blocked');
      assert.deepEqual(openActions(record).map(item => item.id), [failed.id]);
      const child = record.records()[1];
      assert.equal(child.pendingActions.length, 0);
      if (fillers) {
        assert.equal(child.archived[0].observedAt, first.observedAt);
        assert.equal(child.archived[0].artifact, undefined);
      } else assert.equal(child.actions[0].state, 'verified');
    }
  });
}

test("a retry that was verified and archived still settles the attempt before it (#643)", () => {
  const args = { path: "/tmp/archived-retry-643" };
  const evidence = createTaskEvidence("task-archived-retry");
  evidence.record("edit_file", args, { path: args.path, error: "old_str was not found" }, "mutating");
  // The retry is a subagent's; a second failed attempt is retried in the task's own record.
  const worker = evidence.startChild();
  verifiedEdit(worker, args.path, revisionA);
  const own = { path: "/tmp/archived-own-643" };
  evidence.record("edit_file", own, { path: own.path, error: "old_str was not found" }, "mutating");
  verifiedEdit(evidence, own.path, revisionA);
  assert.equal(taskOutcome(evidence), "Verified");
  // Long tasks archive their verified actions.
  for (const record of [evidence, worker]) {
    for (let i = 0; i < 95; i++) verifiedEdit(record, `/tmp/archived-643-${i}`, revisionB);
    record.snapshot();
    assert(record.archived.length > 90 && record.actions.every((action) => action.state !== "verified"));
  }
  assert.deepEqual(openActions(evidence), []);
  assert.equal(taskOutcome(evidence), "Verified");
  assert.equal(taskOutcome(createTaskEvidence("task-archived-retry", evidence.snapshot())), "Verified");
});

test("a worker's report keeps its own changes in order as verified edits are archived (#1279)", () => {
  const worker = createTaskEvidence("task-report").startChild();
  const owned = new Set();
  const report = () => buildReport({ submission: { status: "complete", summary: "Edited." } }, {
    profile: { name: "worker" }, observed: new Set(), changes: changesFrom(worker, owned), stats: {},
  });
  for (let i = 0; i < 95; i++) {
    const path = `/tmp/worker-edit-${i}`;
    // This failed attempt stays in the active list, settled by its archived retry.
    if (i === 50) owned.add(worker.record("edit_file", { path }, { error: "old_str was not found" }, "mutating").id);
    const action = verifiedEdit(worker, path, revisionA);
    if (i < 92) owned.add(action.id);
  }
  const before = report();
  assert.equal(before.status, "complete");
  assert.deepEqual(before.changes.map(change => change.id), [...owned]);
  assert.equal(before.changes.filter(change => change.state === "verified").length, 92);
  assert.equal(before.changes[50].retried, true);
  worker.snapshot();
  assert.equal(worker.archived.length, 95);
  assert.deepEqual(report(), before);

  const unresolved = worker.begin("edit_file", { path: "/tmp/unresolved" });
  assert.deepEqual(report(), before, "an unowned active change stays out too");
  owned.add(unresolved.id);
  assert.equal(report().status, "partial");
  assert.equal(report().changes.at(-1).state, "outcome_unknown");
});

test('a helper reports its archived, pending and recent changes in dispatch order after recovery', () => {
  const ledger = createTaskEvidence('mixed-receipts');
  const child = ledger.startChild();
  const first = verifiedEdit(child, '/tmp/first', revisionA);
  const lost = child.record('post_update', {}, { outcome_unknown: true }, 'mutating');
  verifiedEdit(child, '/tmp/unowned', revisionB);
  unrelatedEdits(child, 101);
  const recent = verifiedEdit(child, '/tmp/last', revisionB);
  const owned = new Set([first.id, lost.id, recent.id]);
  const expected = changesFrom(child, owned);
  assert.deepEqual(expected.map(({ id, state }) => [id, state]), [
    [first.id, 'verified'], [lost.id, 'outcome_unknown'], [recent.id, 'verified'],
  ]);
  assert.equal(child.archived[0].id, first.id);
  assert.equal(child.pendingActions[0].id, lost.id);
  assert.equal(child.actions.at(-1).id, recent.id);
  const restored = restart(ledger).records().find(item => item.taskId === child.taskId);
  assert.deepEqual(changesFrom(restored, owned), expected);
  assert.deepEqual(changesFrom(restored, new Set([recent.id])), [expected[2]]);
});

// The computer tool is gone (27.1, #828); tasks saved by 6.4 still restore.
test('a task saved by 6.4 with computer actions restores, and its unverified one no longer holds the task open', () => {
  const hash = 'c'.repeat(64);
  const at = (minute) => `2026-12-01T10:0${minute}:00.000Z`;
  const verifiedObservation = { target: 'window:w_b', revision: null, observedAt: at(3), kind: 'computer_verified', actionId: 'task-old:2', predicateHash: hash };
  const saved = { version: 1, taskId: 'task-old', nextSerial: 2, verifiedCount: 0,
    actions: [
      { id: 'task-old:1', name: 'computer', target: 'window:w_a', state: 'submitted', expectedRevision: null, observedAt: at(1),
        expectedPredicateHash: hash, operation: 'set_value' },
      { id: 'task-old:2', name: 'computer', target: 'window:w_b', state: 'verified', expectedRevision: null, observedAt: at(2),
        expectedPredicateHash: hash, operation: 'set_value', verification: { predicate: 'cua_verify_state', observation: verifiedObservation } },
    ],
    observations: [{ target: 'window:w_a', revision: null, observedAt: at(2), kind: 'computer_state', actionId: 'task-old:1' }, verifiedObservation] };
  assert.notEqual(validTaskEvidence(structuredClone(saved)), null);
  const restored = createTaskEvidence('task-old', structuredClone(saved));
  assert.deepEqual(restored.actions.map((action) => action.state), ['submitted', 'verified']);
  assert.deepEqual(openActions(restored), []);
  assert.deepEqual(uncheckedActions(restored).map((action) => action.id), ['task-old:1']);
  assert.equal(taskOutcome(restored), 'Finished');
});

test('a call recorded before it returned counts as running until it does, in every record of the task, and never after a restart', async () => {
  const ledger = createTaskEvidence('task-unreturned');
  let finish;
  const call = new Promise(resolve => { finish = resolve; });
  const action = ledger.begin('post_update', { body: 'same' });
  assert.equal(ledger.untilReturned(action.id, call), true);
  // Stopped: the result is recorded as unknown while the tool keeps working.
  ledger.record('post_update', { body: 'same' }, { error: 'Cancelled while awaiting operation.', cancelled: true }, 'mutating', action.id);
  assert.equal(action.state, 'outcome_unknown');
  assert.equal(ledger.stillReturning(action.id), true);
  assert.equal(ledger.unknownFor('post_update', { body: 'same' }), null);
  assert.equal(ledger.runningFor('post_update', { body: 'same' }).id, action.id);
  assert.equal(ledger.runningFor('post_update', { body: 'other' }), null, 'only the same operation is held back');
  // A subagent of the same task sees it running too.
  const child = ledger.startChild();
  assert.equal(child.runningFor('post_update', { body: 'same' }).id, action.id);
  assert.equal(child.stillReturning(action.id), true);
  // A look taken meanwhile says nothing about the call's result.
  ledger.record('list_files', { path: '/tmp' }, { files: [] }, 'read-only');
  assert.equal(action.inspectedAt, undefined);
  // A saved record has no handler left running after a restart.
  const restored = createTaskEvidence('task-unreturned', structuredClone(ledger.snapshot()));
  assert.equal(restored.stillReturning(action.id), false);
  assert.equal(restored.unknownFor('post_update', { body: 'same' }).id, action.id);
  // It returns: unknown until something is looked at, then released.
  finish({ ok: true });
  await call;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ledger.stillReturning(action.id), false);
  assert.equal(ledger.runningFor('post_update', { body: 'same' }), null);
  assert.equal(ledger.unknownFor('post_update', { body: 'same' }).id, action.id);
  ledger.record('list_files', { path: '/tmp' }, { files: [] }, 'read-only');
  assert.equal(ledger.unknownFor('post_update', { body: 'same' }), null);
  // A call that fails also releases it, and an unknown action id is ignored.
  const second = ledger.begin('post_update', { body: 'again' });
  const failing = Promise.reject(new Error('boom'));
  ledger.untilReturned(second.id, failing);
  await failing.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ledger.stillReturning(second.id), false);
  assert.equal(ledger.untilReturned('task-unreturned:999', Promise.resolve()), false);
});

test('the rolling record never lets go of a call that has not returned', () => {
  const ledger = createTaskEvidence('task-unreturned-roll');
  const held = ledger.begin('post_update', { n: 0 });
  ledger.untilReturned(held.id, new Promise(() => {}));
  ledger.record('post_update', { n: 0 }, { cancelled: true }, 'mutating', held.id);
  for (let i = 1; i <= 120; i++) ledger.record('custom', { i }, { ok: true }, 'mutating');
  assert.ok(ledger.actions.some(action => action.id === held.id));
  assert.equal(ledger.runningFor('post_update', { n: 0 }).id, held.id);
});

// On Windows targets are compared in lower case. Elsewhere the same rule is
// switched on for the test; the folder itself has a lower-case name.
test('a file is shown with its own name while its lower-case path is compared (#1572)', async t => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { temporaryFolder } = await import('./helpers/fixture-home.js');
  const { actionRows } = await import('../src/desktop/action-rows.js');
  const folder = join(temporaryFolder('task-names-'), 'Reports');
  mkdirSync(folder);
  const path = join(folder, 'Count.txt');
  writeFileSync(path, 'one');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });

  const ledger = createTaskEvidence('names');
  const record = (name, args, result) => ledger.record(name, args, result, 'mutating', ledger.begin(name, args).id);
  record('edit_file', { path }, { error: 'busy' });
  record('move_path', { source: path, destination: join(folder, 'Total.txt') }, { error: 'busy' });
  record('delete_path', { path }, { error: 'busy' });
  const names = ['edit_file on Count.txt', 'move_path on Total.txt', 'delete_path on Count.txt'];
  assert.deepEqual(ledger.actions.map(describeAction), names);
  for (const action of ledger.actions) assert.equal(action.target, action.target.toLowerCase(), 'the compared path is as before');

  // It survives a save, and a record from 6.4 shows what it can.
  const saved = JSON.parse(JSON.stringify(ledger.snapshot()));
  assert.deepEqual(createTaskEvidence('names', saved).actions.map(describeAction), names);
  const older = structuredClone(saved);
  for (const action of older.actions) delete action.fileName;
  assert.deepEqual(createTaskEvidence('names', older).actions.map(describeAction), names.map(name => name.replace(/[CT](?=ount|otal)/, letter => letter.toLowerCase())));
  // Only the target's own name in another case is ever shown.
  const forged = structuredClone(saved);
  forged.actions[0].fileName = 'Other.txt';
  forged.actions[1].fileName = 7;
  assert.deepEqual(createTaskEvidence('names', forged).actions.map(describeAction).slice(0, 2), ['edit_file on count.txt', 'move_path on total.txt']);
  // A later edit under any spelling is the same file.
  const again = record('edit_file', { path }, { revision: 'a'.repeat(64) });
  assert.equal(again.target, ledger.actions[0].target);
  assert.ok(!openActions(ledger).some(action => action.name === 'edit_file' && action.state === 'failed'));
});
