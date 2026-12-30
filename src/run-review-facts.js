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

// Reasons describe the decision at dispatch, even if a rule or the task
// changes later. Never infer one from the current mode or an error string.
const reasons = Object.freeze({
  rule: 'A shared Ask rule requires your approval.',
  restricted: 'Changes require your approval in this mode.',
  required: 'This action requires your approval every time.',
  managed: 'This computer’s policy requires your approval every time.',
  administrator: 'Administrator actions require your approval every time.',
  risk: 'A safety check flagged this action for your review.',
  review: 'This one-time review requires a fresh decision.',
});
export const approvalReasonText = reason => typeof reason === 'string' && Object.hasOwn(reasons, reason) ? reasons[reason] : '';
const knownKind = kind => typeof kind === 'string' && Object.hasOwn(REVIEW_KINDS, kind);
export const reviewKind = name => knownKind(name) ? name : 'other';

function skippedStep(step) {
  return knownKind(step?.kind) && approvalReasonText(step.reason) ? { kind: step.kind, reason: step.reason } : null;
}

// Old reports may have only a count. The bounded step list cannot tell
// us which skip was last or which approval decision applied to it.
export function skippedApproval(run) {
  const skipped = count(run?.review?.skipped);
  const refused = count(run?.approval?.refused);
  if (!skipped && !refused) return null;
  const lastSkipped = skipped && (!refused || refused === skipped) && skippedStep(run.review.lastSkipped);
  return { skipped: skipped || refused, ...(lastSkipped && { lastSkipped }) };
}

export function skippedExplanation(bot, info) {
  if (!info?.skipped) return '';
  const step = skippedStep(info.lastSkipped);
  const total = info.skipped === 1 ? '1 step' : `${info.skipped} steps`;
  const summary = `${bot} skipped ${total} that needed approval.`;
  if (!step) return summary + ' This report has no further approval details.';
  const action = `“${REVIEW_KINDS[step.kind]}”`;
  const what = info.skipped === 1 ? `${bot} skipped ${action}.` : `${summary} The last was ${action}.`;
  return `${what} ${approvalReasonText(step.reason)} Background runs can’t wait for an answer.`;
}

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
    if (!statuses.includes(step?.status) || !left[step.status] || !knownKind(step.kind)) continue;
    left[step.status]--;
    steps.push({ kind: step.kind, status: step.status });
  }
  const lastSkipped = totals.skipped && skippedStep(value.lastSkipped);
  return { review: { ...totals, ...(steps.length && { steps }), ...(lastSkipped && { lastSkipped }) } };
}

export function countReviewStep(facts, tool, result, mayHaveChanged) {
  const status = result?.not_executed && statuses.includes(result.approval_status) ? result.approval_status
    : result?.denied ? 'blocked'
    : mayHaveChanged && !result?.not_executed && (result?.outcome_unknown || result?.cancelled || result?.timed_out || result?.timeout) ? 'uncertain' : null;
  if (!status) return;
  facts[status] = count(facts[status]) + 1;
  if (facts.steps.length < MAX_STEPS) facts.steps.push({ kind: reviewKind(tool?.name), status });
  return status;
}

export function reviewLine(review) {
  if (!review) return '';
  return [review.blocked && `${review.blocked} blocked by policy`, review.denied && `${review.denied} declined`,
    review.uncertain && `${review.uncertain} uncertain ${review.uncertain === 1 ? 'outcome' : 'outcomes'}`].filter(Boolean).join(' · ');
}
