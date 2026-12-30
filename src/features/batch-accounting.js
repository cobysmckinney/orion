import { createHash, randomUUID } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const idValid = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(id);
const digestValid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const frozen = value => Object.freeze(value);
const fingerprint = (ids, digests) => hash(JSON.stringify(ids.map((id, index) => [id, digests[index]])));
export const SOURCE_PARAMETER_KEYS = Object.freeze(['source_sha256', 'source_path_sha256', 'id_column']);
const idColumnValid = id => typeof id === 'string' && id.length > 0 && id.length <= 100;
const parametersValid = parameters => object(parameters) && Object.keys(parameters).length <= 20 &&
  Object.entries(parameters).every(([key, value]) => !SOURCE_PARAMETER_KEYS.includes(key) && /^[a-z][a-z0-9_]{0,39}$/.test(key) &&
    typeof value === 'string' && value.length <= 500);
const sourceFieldsValid = fields => keys(fields, SOURCE_PARAMETER_KEYS) && digestValid(fields.source_sha256) &&
  digestValid(fields.source_path_sha256) && idColumnValid(fields.id_column);
const parametersHash = (parameters, sourceFields) => {
  if (!parametersValid(parameters) || sourceFields !== undefined && !sourceFieldsValid(sourceFields)) {
    throw new Error('Invalid batch parameters schema.');
  }
  // The host fields cost no method keys, but older ledgers hashed the
  // combined, sorted entries. Keep their revisions resumable.
  return hash(JSON.stringify(Object.entries({ ...parameters, ...sourceFields }).sort(([a], [b]) => a.localeCompare(b))));
};
// The tools whose recorded outcome may mark a row (a batch_link on the call).
export const LINKED_TOOLS = Object.freeze(['edit_file', 'browser', 'graph_request']);
// The source binding stored at batch_begin: the CSV's absolute path, its ID
// column and the method parameters as given (methodVersion is the ledger's
// own). It is only a convenience: every call still rereads the CSV and the
// ledger's revisions decide whether it is the same source.
const bindingValid = binding => keys(binding, ['path', 'idColumn', 'parameters']) &&
  typeof binding.path === 'string' && binding.path.length > 0 && binding.path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(binding.path) &&
  idColumnValid(binding.idColumn) && parametersValid(binding.parameters);
const copyBinding = binding => frozen({ path: binding.path, idColumn: binding.idColumn, parameters: frozen({ ...binding.parameters }) });

// Only immutable ledgers built here have an index. A saved ledger must pass
// validation again, including the one-action-per-row check, before reuse.
const rowsByAction = new WeakMap();
function indexedLedger(state, index = new Map()) {
  rowsByAction.set(state, index);
  return frozen(state);
}

export function createBatch({ taskId, methodVersion, parameters, sourceFields, source }) {
  if (!idValid(taskId) || !idValid(methodVersion) || !Array.isArray(source) || source.length > 100 ||
      source.some(row => !keys(row, ['id', 'content']) || !idValid(row.id) || typeof row.content !== 'string' || row.content.length > 8000)) {
    throw new Error('Invalid batch source schema.');
  }
  const sourceIds = source.map(row => row.id);
  if (new Set(sourceIds).size !== sourceIds.length) throw new Error('Duplicate batch source ID.');
  const sourceDigests = source.map(row => hash(row.content));
  return indexedLedger({ version: 1, batchId: randomUUID(), taskId, methodVersion, parametersRevision: parametersHash(parameters, sourceFields),
    sourceIds: frozen(sourceIds), sourceDigests: frozen(sourceDigests), inputRevision: fingerprint(sourceIds, sourceDigests),
    cursor: 0, rows: frozen(sourceIds.map(id => frozen({ id, decision: 'untouched' }))) });
}

export function validateBatch(state) {
  if (rowsByAction.has(state)) return state;
  if (!keys(state, ['version', 'batchId', 'taskId', 'methodVersion', 'parametersRevision', 'sourceIds', 'sourceDigests', 'inputRevision', 'cursor', 'rows', 'binding']) ||
      (state.binding !== undefined && !bindingValid(state.binding)) ||
      state.version !== 1 || (state.batchId !== undefined && !/^[a-f0-9-]{36}$/.test(state.batchId)) || !idValid(state.taskId) || !idValid(state.methodVersion) ||
      !digestValid(state.parametersRevision) || !Array.isArray(state.sourceIds) || state.sourceIds.length > 100 ||
      state.sourceIds.some(id => !idValid(id)) || new Set(state.sourceIds).size !== state.sourceIds.length ||
      !Array.isArray(state.sourceDigests) || state.sourceDigests.length !== state.sourceIds.length ||
      state.sourceDigests.some(digest => !digestValid(digest))) throw new Error('Invalid batch ledger schema.');
  if (state.inputRevision !== fingerprint(state.sourceIds, state.sourceDigests)) throw new Error('Batch input revision mismatch.');
  if (!Array.isArray(state.rows) || state.rows.length !== state.sourceIds.length) throw new Error('Batch rows disagree with source.');
  let interpreted = 0;
  const byAction = new Map();
  const rows = state.rows.map((row, index) => {
    if (!keys(row, ['id', 'decision', 'label', 'effect']) || row.id !== state.sourceIds[index] ||
        !['untouched', 'defer', 'propose'].includes(row.decision) ||
        (row.decision === 'propose' ? typeof row.label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/.test(row.label) : row.label !== undefined) ||
        (row.decision !== 'propose' && row.effect !== undefined)) throw new Error('Invalid batch rows schema.');
    if (row.effect !== undefined && (!keys(row.effect, ['actionId', 'state']) || !idValid(row.effect.actionId) ||
        !['not_executed', 'unknown', 'applied', 'verified'].includes(row.effect.state) || !row.effect.actionId.startsWith(`${state.taskId}:`))) {
      throw new Error('Invalid batch effect receipt.');
    }
    if (row.effect) {
      if (byAction.has(row.effect.actionId)) throw new Error('Duplicate batch action receipt.');
      byAction.set(row.effect.actionId, index);
    }
    if (row.decision !== 'untouched') interpreted++;
    return frozen({ id: row.id, decision: row.decision, ...(row.label !== undefined ? { label: row.label } : {}),
      ...(row.effect !== undefined ? { effect: frozen({ ...row.effect }) } : {}) });
  });
  if (state.cursor !== interpreted) throw new Error('Batch cursor disagrees with interpreted rows.');
  return indexedLedger({ version: 1, ...(state.batchId ? { batchId: state.batchId } : {}), taskId: state.taskId, methodVersion: state.methodVersion,
    parametersRevision: state.parametersRevision, sourceIds: frozen([...state.sourceIds]),
    sourceDigests: frozen([...state.sourceDigests]), inputRevision: state.inputRevision,
    cursor: interpreted, rows: frozen(rows), ...(state.binding !== undefined ? { binding: copyBinding(state.binding) } : {}) }, byAction);
}

// The ledger with its source binding stored (batch_begin), so later calls
// can name only the revision.
export function bindBatchSource(state, binding) {
  return validateBatch({ ...validateBatch(state), binding });
}

export function resumeBatch(saved, input) {
  const prior = validateBatch(saved);
  const current = createBatch(input);
  if (prior.taskId !== current.taskId || prior.methodVersion !== current.methodVersion ||
      prior.parametersRevision !== current.parametersRevision || prior.inputRevision !== current.inputRevision ||
      JSON.stringify(prior.sourceIds) !== JSON.stringify(current.sourceIds)) throw new Error('Batch resume mismatch: preserve earlier output and start a separate batch.');
  return prior;
}

export function interpretBatch(state, requestedIds, response) {
  const prior = validateBatch(state);
  if (!Array.isArray(requestedIds) || requestedIds.length < 1 || requestedIds.length > 20 ||
      new Set(requestedIds).size !== requestedIds.length || requestedIds.some(id => !prior.sourceIds.includes(id) ||
        prior.rows[prior.sourceIds.indexOf(id)].decision !== 'untouched')) throw new Error('Invalid batch request: IDs must be uninterpreted source IDs.');
  if (!keys(response, ['results']) || !Array.isArray(response.results) || response.results.length !== requestedIds.length) {
    throw new Error('Invalid batch coverage or response schema.');
  }
  const seen = new Set();
  for (const result of response.results) {
    if (!keys(result, ['id', 'decision', 'label']) || !requestedIds.includes(result.id) || seen.has(result.id) ||
        !['propose', 'defer'].includes(result.decision) ||
        (result.decision === 'propose' ? typeof result.label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/.test(result.label) : result.label !== undefined)) {
      throw new Error('Invalid batch coverage or result schema.');
    }
    seen.add(result.id);
  }
  const byId = new Map(response.results.map(row => [row.id, row]));
  return validateBatch({ ...prior, cursor: prior.cursor + requestedIds.length,
    rows: prior.rows.map(row => byId.has(row.id) ? { ...byId.get(row.id) } : row) });
}

function rowWithReceipt(taskId, row, action) {
  if (!row || row.decision !== 'propose' || !action?.id?.startsWith(`${taskId}:`) ||
      !LINKED_TOOLS.includes(action.name) || row.effect && row.effect.actionId !== action.id && row.effect.state !== 'not_executed') {
    throw new Error('Batch row/action receipt mismatch.');
  }
  // The edit ran but wrote nothing. Older ledgers counted this same
  // receipt as applied, so allow that correction without loosening retries
  // for a different action or for a change that was actually verified.
  const unchanged = action.name === 'edit_file' && action.state === 'submitted' && action.unchanged === true && action.expectedRevision == null;
  const next = action.state === 'verified' ? 'verified'
    : unchanged || action.state === 'not_executed' ? 'not_executed'
    : action.state === 'submitted' ? 'applied' : 'unknown';
  if (row.effect?.state === 'verified' && next !== 'verified' ||
      row.effect?.state === 'applied' && !unchanged && !['applied', 'verified'].includes(next)) {
    throw new Error('Batch action receipt cannot regress.');
  }
  if (row.effect?.actionId === action.id && row.effect.state === next) return row;
  return frozen({ ...row, effect: frozen({ actionId: action.id, state: next }) });
}

// Binding an action may change the row's action ID. Recheck uniqueness.
export function reconcileBatchEffect(state, id, action) {
  const prior = validateBatch(state);
  const row = prior.rows.find(item => item.id === id);
  const next = rowWithReceipt(prior.taskId, row, action);
  if (row === next) return prior;
  return validateBatch({ ...prior, rows: prior.rows.map(item => item === row ? next : item) });
}

// Evidence can change an existing receipt in place, even on a delegated
// read. It cannot rebind a row, so the same index serves the new ledger.
export function reconcileBatchEvidence(state, actions) {
  const prior = validateBatch(state);
  const byAction = rowsByAction.get(prior);
  if (!byAction.size) return prior;
  let rows;
  for (const action of actions) {
    const index = byAction.get(action.id);
    if (index === undefined) continue;
    const row = prior.rows[index];
    const next = rowWithReceipt(prior.taskId, row, action);
    if (row === next) continue;
    rows ??= prior.rows.slice();
    rows[index] = next;
  }
  return rows ? indexedLedger({ ...prior, rows: frozen(rows) }, byAction) : prior;
}

export function accountBatch(state) {
  const { rows } = validateBatch(state);
  return { collected: rows.length, interpreted: rows.filter(row => row.decision !== 'untouched').length,
    proposed: rows.filter(row => row.decision === 'propose').length,
    applied: rows.filter(row => ['applied', 'verified'].includes(row.effect?.state)).length,
    verified: rows.filter(row => row.effect?.state === 'verified').length,
    deferred: rows.filter(row => row.decision === 'defer').length,
    untouched: rows.filter(row => row.decision === 'untouched').length };
}
