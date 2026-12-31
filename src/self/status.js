// How Gizmo itself is doing, for its model (#1540): version, updates, the
// model in use, approvals, scheduled tasks, Labs, what an administrator
// manages and recent problems. Facts and counts only. A part that cannot be
// read says so and never hides the rest.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { PACKAGE_ROOT, SCHEDULE_PATH } from "../constants.js";
import { loadApprovalRules } from "../approvals.js";
import { modeName, MODE_NAMES, UNATTENDED_MODE_NOTES } from "../approval-wording.js";
import { schedulingState } from "../config.js";
import { DATA_DIR_LABEL } from "../data-dir.js";
import { labsView } from "../labs/store.js";
import { machinePolicy, SCHEDULE_BLOCKED } from "../machine-policy.js";
import { readProviders } from "../providers.js";
import { intactJobs } from "../schedule.js";
import { schedulerStatus } from "../scheduler-lock.js";
import { unreadableSessions } from "../sessions.js";
import { currentRelease } from "../update/release.js";
import { displayVersion } from "../update/version-scheme.js";
import { activeVersionRoot, installRoot, isInstalledCopy, readActive } from "../update/versions.js";
import { gizmoHost } from "./host.js";
import { recentProblems } from "./problems.js";
import { allSettings, settingsPlace, settingsTarget } from "./settings.js";
import { shownModel, shownProvider } from "./shown-values.js";

const place = (name) => settingsTarget(name)?.where;
const shown = (release) => `Gizmo ${displayVersion(release.version, release)}`;

function versionPart() {
  const release = currentRelease(PACKAGE_ROOT);
  const root = installRoot(PACKAGE_ROOT);
  const installed = isInstalledCopy(root);
  return { version: shown(release), channel: release.checkout || !installed ? "source checkout" : readActive(root).channel };
}

// The app knows what its updater is doing. Another process sees only
// whether the next start runs a different release.
function updatePart() {
  const where = settingsPlace("updates");
  const view = gizmoHost()?.update?.();
  if (view) return { ...updateWords(view), where };
  const root = installRoot(PACKAGE_ROOT);
  if (!isInstalledCopy(root)) return { state: "This copy is updated from its source checkout." };
  const next = activeVersionRoot(root);
  return { state: next === resolve(PACKAGE_ROOT) ? "The newest installed release is running. The app checks for updates."
    : `${shown(currentRelease(next))} is installed and starts next time.`, where };
}

function updateWords(view) {
  const checked = view.checkedAt ? { checked: view.checkedAt } : {};
  if (view.fallback) return { state: "The newest release did not start, so an earlier one is running.", ...checked };
  if (view.ready) return { state: `${shown(view.ready)} is ready. Restart Gizmo to use it.`, ...checked };
  if (view.blocker) return { state: "This copy does not update itself. The Updates page says why." };
  if (view.error) return { state: "The last check or download failed. The Updates page has the details.", ...checked };
  if (["checking", "downloading", "installing", "updating"].includes(view.phase)) return { state: `${view.phase[0].toUpperCase()}${view.phase.slice(1)} an update now.`, ...checked };
  if (view.held) return { state: "A newer release needs a newer Node.js.", ...checked };
  if (view.available) return { state: view.needsAdmin ? "An update is available and needs an administrator." : "An update is available.", ...checked };
  return { state: view.checkedAt ? "Up to date." : "Not checked yet since Gizmo started.", ...checked };
}

function modelPart({ model }) {
  const { model: name, providerId } = model?.() ?? {};
  const state = readProviders();
  const provider = state.providers.find((entry) => entry.id === (providerId ?? state.active));
  return { name: shownModel(name) || "none chosen", ...(provider && { provider: shownProvider(provider) }), chosen: providerId ? "for this conversation" : "the default",
    ...(state.balance?.enabled === true && { balancing: "Requests can go to other saved providers of the same model." }),
    change: "the model picker in bot details", providers: place("providers") };
}

function approvalPart({ approvalMode, headless }) {
  const mode = approvalMode?.() === "ask" ? "ask" : "auto";
  const { rules, warnings } = loadApprovalRules();
  const count = (decision) => rules.filter((rule) => rule.decision === decision).length;
  return { mode: modeName(mode), meaning: headless?.() ? UNATTENDED_MODE_NOTES[mode] : MODE_NAMES[mode]?.description ?? UNATTENDED_MODE_NOTES[mode],
    rules: { allow: count("allow"), ask: count("ask"), block: count("deny") }, ...(warnings.length && { problem: "Some approval rules could not be read." }),
    where: settingsPlace("permissions") };
}

function schedulePart(policy) {
  const where = place("SCHEDULER_ENABLED");
  const jobs = existsSync(SCHEDULE_PATH) ? intactJobs() : [];
  const tasks = jobs ? { tasks: jobs.length, turned_off: jobs.filter((job) => job.enabled === false).length } : { problem: "The schedule could not be read." };
  if (policy.disableScheduledRuns) return { state: "paused", reason: SCHEDULE_BLOCKED, ...tasks };
  if (!schedulingState().enabled) return { state: "paused", reason: "Run scheduled tasks is turned off in Settings.", where, ...tasks };
  const scheduler = schedulerStatus();
  if (scheduler.running) return { state: "running", ...tasks };
  return { state: scheduler.blocked ? "stopped" : "not running", where, ...tasks,
    reason: scheduler.blocked ? "An earlier scheduler ended without cleaning up. Gizmo recovers on its next check."
      : "No Gizmo process is running schedules now. They run while the app is open or in the tray, or with the background scheduler." };
}

function managedPart(policy) {
  if (!policy.managed) return null;
  if (policy.invalid) return ["Your administrator's policy could not be read, so managed features stay off."];
  return [policy.disableScheduledRuns && "Scheduled tasks are off.", policy.disableCustomTools && "Custom tools are off.", policy.disableLabs && "Labs are off.",
    policy.disabledTools.length && `Turned off tools: ${policy.disabledTools.join(", ")}.`,
    policy.requireApproval.length && `Tools that always ask: ${policy.requireApproval.join(", ")}.`].filter(Boolean);
}

const runningIn = ({ scheduled, headless }) => (scheduled ? "a scheduled run" : headless?.() ? "an unattended run" : gizmoHost() ? "the desktop app" : "the terminal");

// context: a feature handler's (src/features/index.js).
export function gizmoStatus(context = {}, { policy = machinePolicy() } = {}) {
  const part = (read) => { try { return read(); } catch { return { problem: "This could not be read." }; } };
  const managed = managedPart(policy);
  const invalid = part(() => allSettings({ policy }).filter((entry) => entry.problem).map((entry) => entry.setting));
  const unreadable = part(() => unreadableSessions());
  return {
    ...part(versionPart), running_in: runningIn(context), update: part(updatePart), model: part(() => modelPart(context)),
    approvals: part(() => approvalPart(context)), scheduled_tasks: part(() => schedulePart(policy)),
    labs_on: part(() => labsView({ policy }).labs.filter((lab) => lab.on).map((lab) => lab.name)),
    ...(managed && { administrator: managed }),
    ...(Array.isArray(invalid) ? invalid.length && { settings_with_invalid_values: invalid } : { settings: invalid }),
    ...(unreadable.count > 0 && { unreadable_conversations: { count: unreadable.count, folder: `${DATA_DIR_LABEL}/sessions/unreadable` } }),
    recent_problems: part(() => recentProblems()),
  };
}
