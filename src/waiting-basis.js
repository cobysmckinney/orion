// What a waiting run (src/waiting-runs.js) relied on besides its task and
// bot: its folder, the permissions, tools and accounts it used. Loaded only
// by a run that waits or goes on.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { appService } from "./apps/index.js";
import { readApprovalRules } from "./approvals.js";
import { loadCustomTools } from "./extensions.js";
import { sharedGraphConnection } from "./graph/connection.js";
import { isLabOn } from "./labs/store.js";
import { machinePolicy, toolDisabled } from "./machine-policy.js";
import { runAccounts } from "./run-causes.js";
import { jobRunMode, jobWorkspaceMissing } from "./schedule.js";
import { ALL_TOOL_DEFINITIONS, isReservedToolName } from "./tool-definitions.js";
import { botBasis, CHANGED, digest, ownerJob, taskBasis } from "./waiting-runs.js";

// The mode, the policy and the saved rules for the tools the run used. An
// allow rule added since is no change: "Always allow" in a chat must not end
// the wait. Every step is still decided by the rules of the moment it runs.
function approvalsBasis(job, tools, policy) {
  const rules = readApprovalRules().rules.filter(rule => rule?.tool === "*" || tools.includes(rule?.tool));
  const allows = rule => rule?.decision === "allow";
  return { approvals: digest([jobRunMode(job), policy, rules.filter(rule => !allows(rule))]), allowed: rules.filter(allows).map(digest) };
}

// A built-in tool comes with the release, so only whether it is offered
// counts. A custom tool is the program in its file.
async function toolsBasis(tools, policy) {
  const custom = tools.some(name => !isReservedToolName(name)) ? await loadCustomTools(policy) : [];
  const fileDigest = path => { try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; } };
  return digest(tools.map(name => {
    if (!isReservedToolName(name)) return [name, fileDigest(custom.find(tool => tool.name === name && !tool.error)?.path)];
    const lab = ALL_TOOL_DEFINITIONS.find(tool => tool.function.name === name)?.lab;
    return [name, !toolDisabled(name, policy) && (!lab || isLabOn(lab))];
  }));
}

// Whose accounts the run read, from what is saved on this computer.
function accountsBasis(accounts) {
  const apps = accounts.some(id => id !== "microsoft") ? appService.directory().apps : [];
  return digest(accounts.map(id => {
    if (id === "microsoft") {
      const { signedIn, account } = sharedGraphConnection().session.status();
      return [id, signedIn, account?.object_id || account?.username];
    }
    const connection = apps.find(app => app.id === id)?.connection;
    return [id, connection && [connection.account, connection.removing, connection.scheduled, connection.granted]];
  }));
}

// Digests of what the run worked with. used: { tools, accounts }.
export async function runBasis(job, bot, used, policy = machinePolicy()) {
  const tools = [...new Set(used.tools)].sort(), accounts = runAccounts(used.accounts).sort();
  return { task: taskBasis(job), bot: botBasis(bot),
    ...approvalsBasis(job, tools, policy), tools: await toolsBasis(tools, policy), accounts: accountsBasis(accounts) };
}

// Checked by the run's own process before it opens the saved conversation:
// the reason not to go on, or null.
export async function changedSince(entry, job, jobs, policy) {
  if (jobWorkspaceMissing(job, jobs)) return "The task’s folder is not available.";
  const now = await runBasis(job, ownerJob(job, jobs), entry.used, policy);
  if (!(entry.basis.allowed ?? []).every(rule => now.allowed.includes(rule))) return CHANGED.approvals;
  const changed = Object.keys(CHANGED).find(key => now[key] !== entry.basis[key]);
  return changed ? CHANGED[changed] : null;
}
