// Both processes read these small, additive facts. A label is selected
// from this fixed vocabulary, never a custom tool's name, its arguments,
// its error text, a page title or a suggestion from a model.
export const REVIEW_KINDS = Object.freeze({
  make_directory: 'Create a folder', edit_file: 'Edit a file', delete_path: 'Delete a file or folder',
  copy_path: 'Copy a file or folder', move_path: 'Move a file or folder',
  run_shell: 'Run a command', run_shell_elevated: 'Run an administrator command',
  graph_request: 'Microsoft 365 request', browser: 'Browser action',
  run_remote: 'Remote command', notify: 'Notification', schedule_task: 'Schedule a task',
  save_skill: 'Save a skill', write_document: 'Write a document', other: 'Other action',
});
const statuses = ['skipped', 'blocked', 'denied', 'uncertain'];
const MAX_STEPS = 20;
const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0;

export function reviewCounts(value) {
  if (!value) return null;
  const counts = Object.fromEntries(statuses.map(key => [key, count(value[key])]));
  return statuses.some(key => counts[key]) ? counts : null;
}

export function reviewInfo(value) {
  const totals = reviewCounts(value);
  if (!totals) return {};
  const left = { ...totals };
  const steps = [];
  for (const step of Array.isArray(value.steps) ? value.steps.slice(0, MAX_STEPS) : []) {
    if (!statuses.includes(step?.status) || !left[step.status] || typeof step.kind !== 'string' || !Object.hasOwn(REVIEW_KINDS, step.kind)) continue;
    left[step.status]--;
    steps.push({ kind: step.kind, status: step.status });
  }
  return { review: { ...totals, ...(steps.length && { steps }) } };
}

export function countReviewStep(facts, tool, result, mayHaveChanged) {
  const status = result?.not_executed && statuses.includes(result.approval_status) ? result.approval_status
    : result?.denied ? 'blocked'
    : mayHaveChanged && !result?.not_executed && (result?.outcome_unknown || result?.cancelled || result?.timed_out || result?.timeout) ? 'uncertain' : null;
  if (!status) return;
  facts[status] = count(facts[status]) + 1;
  if (facts.steps.length < MAX_STEPS) facts.steps.push({ kind: Object.hasOwn(REVIEW_KINDS, tool?.name) ? tool.name : 'other', status });
}

export function reviewLine(review) {
  if (!review) return '';
  return [review.blocked && `${review.blocked} blocked by policy`, review.denied && `${review.denied} declined`,
    review.uncertain && `${review.uncertain} uncertain ${review.uncertain === 1 ? 'outcome' : 'outcomes'}`].filter(Boolean).join(' · ');
}
