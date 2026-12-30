import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, interpretBatch, accountBatch, validateBatch, resumeBatch, reconcileBatchEffect, reconcileBatchEvidence } from '../src/features/batch-accounting.js';

const source = [{ id: 'a', content: 'one' }, { id: 'b', content: 'two' }, { id: 'c', content: 'three' }];
const start = () => createBatch({ taskId: 'task-1', methodVersion: 'triage-v1', parameters: { scope: 'inbox' }, source });

test('host preserves source order and revision, accepts reordered exact model coverage and counts stages', () => {
  const initial = start();
  assert.deepEqual(initial.sourceIds, ['a', 'b', 'c']);
  assert.match(initial.inputRevision, /^[a-f0-9]{64}$/);
  assert.match(initial.batchId, /^[a-f0-9-]{36}$/);
  assert.notEqual(initial.batchId, start().batchId);
  assert.equal(Object.isFrozen(initial.sourceIds), true);
  const interpreted = interpretBatch(initial, ['a', 'b', 'c'], { results: [
    { id: 'c', decision: 'defer' }, { id: 'b', decision: 'propose', label: 'reply' }, { id: 'a', decision: 'propose', label: 'archive' },
  ] });
  assert.deepEqual(interpreted.rows.map(row => row.id), ['a', 'b', 'c']);
  assert.deepEqual(accountBatch(interpreted), { collected: 3, interpreted: 3, proposed: 2, applied: 0, verified: 0, deferred: 1, untouched: 0 });
});

test('missing, duplicate, unexpected, malformed and capped responses reject atomically', () => {
  const initial = start();
  const cases = [
    { results: [{ id: 'a', decision: 'defer' }] },
    { results: [{ id: 'a', decision: 'defer' }, { id: 'a', decision: 'defer' }, { id: 'c', decision: 'defer' }] },
    { results: [{ id: 'a', decision: 'defer' }, { id: 'b', decision: 'defer' }, { id: 'z', decision: 'defer' }] },
    { results: [{ id: 'a', decision: 'defer' }, { id: 'b', decision: 'propose' }, { id: 'c', decision: 'defer' }] },
    { results: [{ id: 'a', decision: 'defer' }, { id: 'b', decision: 'defer' }, { id: 'c', decision: 'defer' }], total: 3 },
    { results: 'not an array' },
  ];
  for (const response of cases) assert.throws(() => interpretBatch(initial, ['a', 'b', 'c'], response), /batch|coverage|schema/i);
  assert.equal(accountBatch(initial).untouched, 3);
});

test('a response cannot interpret IDs outside the requested window or overwrite completed rows', () => {
  const initial = start();
  assert.throws(() => interpretBatch(initial, ['a'], { results: [{ id: 'b', decision: 'defer' }] }), /coverage/i);
  const next = interpretBatch(initial, ['a'], { results: [{ id: 'a', decision: 'defer' }] });
  assert.throws(() => interpretBatch(next, ['a'], { results: [{ id: 'a', decision: 'defer' }] }), /interpreted/i);
  assert.deepEqual(accountBatch(next), { collected: 3, interpreted: 1, proposed: 0, applied: 0, verified: 0, deferred: 1, untouched: 2 });
});

test('source edits, parameters and method changes prevent resume without erasing prior output', () => {
  const prior = interpretBatch(start(), ['a'], { results: [{ id: 'a', decision: 'defer' }] });
  for (const change of [
    { source: [{ id: 'a', content: 'changed' }, ...source.slice(1)] },
    { parameters: { scope: 'other' } }, { methodVersion: 'triage-v2' }, { taskId: 'task-2' },
  ]) assert.throws(() => resumeBatch(prior, { taskId: 'task-1', methodVersion: 'triage-v1', parameters: { scope: 'inbox' }, source, ...change }), /mismatch/i);
  assert.equal(resumeBatch(prior, { taskId: 'task-1', methodVersion: 'triage-v1', parameters: { scope: 'inbox' }, source }).rows[0].decision, 'defer');
});

test('restored ledger rejects cursor/output disagreement and forged revision', () => {
  const state = interpretBatch(start(), ['a'], { results: [{ id: 'a', decision: 'defer' }] });
  assert.throws(() => validateBatch({ ...state, cursor: 2 }), /cursor/i);
  assert.throws(() => validateBatch({ ...state, inputRevision: '0'.repeat(64) }), /revision/i);
  assert.throws(() => validateBatch({ ...state, rows: [] }), /rows/i);
});

test('the CSV source fields cannot extend or replace the public parameter set', () => {
  const sourceFields = { source_sha256: 'a'.repeat(64), source_path_sha256: 'b'.repeat(64), id_column: 'id' };
  const input = { taskId: 'task-1', methodVersion: 'm1', parameters: { scope: 'local' }, sourceFields, source };
  const ledger = createBatch(input);
  for (const change of [{ scope: 'other' }, { source_sha256: 'bad' }, { source_path_sha256: undefined }, { id_column: '' }]) {
    assert.throws(() => createBatch({ ...input, sourceFields: { ...sourceFields, ...change } }), /parameters schema/);
  }
  for (const change of [{ source_sha256: 'c'.repeat(64) }, { source_path_sha256: 'd'.repeat(64) }, { id_column: 'other' }]) {
    assert.throws(() => resumeBatch(ledger, { ...input, sourceFields: { ...sourceFields, ...change } }), /resume mismatch/);
  }
});

test('receipt indexes are rebuilt on restore and remain one-to-one across retries', () => {
  const proposed = interpretBatch(start(), ['a', 'b'], { results: [
    { id: 'a', decision: 'propose', label: 'enter' }, { id: 'b', decision: 'propose', label: 'enter' },
  ] });
  const receipt = (n, state) => ({ id: `task-1:${n}`, name: 'edit_file', state });
  const first = reconcileBatchEffect(proposed, 'a', receipt(1, 'not_executed'));
  assert.throws(() => reconcileBatchEffect(first, 'b', receipt(1, 'submitted')), /Duplicate batch action/);
  const second = reconcileBatchEffect(first, 'b', receipt(2, 'outcome_unknown'));
  const saved = JSON.parse(JSON.stringify(second));
  const restored = validateBatch(saved);
  saved.rows[1].effect.actionId = saved.rows[0].effect.actionId;
  assert.throws(() => reconcileBatchEvidence(Object.freeze(saved), []), /Duplicate batch action/);
  const retried = reconcileBatchEffect(restored, 'a', receipt(3, 'outcome_unknown'));
  assert.equal(reconcileBatchEvidence(retried, [receipt(1, 'submitted')]), retried);
  const updated = reconcileBatchEvidence(retried, [receipt(2, 'submitted'), receipt(3, 'verified')]);
  assert.deepEqual(updated.rows.map(row => row.effect?.state), ['verified', 'applied', undefined]);
  assert.throws(() => reconcileBatchEvidence(updated, [receipt(2, 'verified'), receipt(3, 'submitted')]), /cannot regress/);
  assert.throws(() => reconcileBatchEvidence(updated, [{ ...receipt(2, 'submitted'), name: 'run_shell' }]), /mismatch/);
  assert.equal(updated.rows[1].effect.state, 'applied');
});

test('only the matching unchanged edit can release a previously applied row', () => {
  const proposed = interpretBatch(start(), ['a'], { results: [{ id: 'a', decision: 'propose', label: 'write' }] });
  const edit = { id: 'task-1:1', name: 'edit_file', state: 'submitted' };
  const unchanged = { ...edit, unchanged: true };
  const applied = reconcileBatchEffect(proposed, 'a', edit);
  for (const receipt of [{ ...unchanged, name: 'browser' }, { ...unchanged, expectedRevision: 'a'.repeat(64) }]) {
    assert.equal(reconcileBatchEffect(applied, 'a', receipt), applied);
  }
  assert.throws(() => reconcileBatchEffect(applied, 'a', { ...unchanged, id: 'task-1:2' }), /mismatch/);
  assert.throws(() => reconcileBatchEffect(applied, 'a', { ...edit, state: 'not_executed' }), /cannot regress/);
  const verified = reconcileBatchEffect(applied, 'a', { ...edit, state: 'verified' });
  assert.throws(() => reconcileBatchEffect(verified, 'a', unchanged), /cannot regress/);
  const corrected = reconcileBatchEffect(applied, 'a', unchanged);
  assert.deepEqual(corrected.rows[0].effect, { actionId: edit.id, state: 'not_executed' });
  assert.equal(reconcileBatchEvidence(corrected, [unchanged]), corrected);
  const unknown = reconcileBatchEffect(corrected, 'a', { ...unchanged, id: 'task-1:2', state: 'outcome_unknown' });
  assert.equal(unknown.rows[0].effect.state, 'unknown');
  assert.throws(() => reconcileBatchEffect(unknown, 'a', { ...edit, id: 'task-1:3' }), /mismatch/);
});
