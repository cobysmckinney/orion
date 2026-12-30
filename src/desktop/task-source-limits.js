import { decideApproval, loadApprovalRules } from '../approvals.js';
import { machinePolicy, toolDisabled } from '../machine-policy.js';

// Preview and activation must agree on tool-wide restrictions.
export function taskSourceLimits(folder, { policy = machinePolicy(), rules = loadApprovalRules().rules } = {}) {
  const limits = {};
  for (const name of ['apps_list', 'app_read', 'graph_request', 'browser', 'read_file']) {
    const decision = toolDisabled(name, policy) ? 'deny' : decideApproval({ name, args: {} }, {
      readOnly: true, rules, workspace: folder, alwaysConfirm: policy.requireApproval.includes(name),
    }).decision;
    if (decision !== 'allow') limits[name] = decision;
  }
  return limits;
}
