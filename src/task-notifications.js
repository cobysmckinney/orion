// Shared by the scheduler and task editor. Older tasks keep their alerts.
import { parseSchedule } from "./schedule-spec.js";

export const NOTIFICATION_MODES = Object.freeze({
  always: "Always",
  changes: "Changes only",
  attention: "Attention only",
  digest: "Daily digest",
});

export function recurringTask(job) {
  if (!job || job.kind !== undefined || !job.schedule) return false;
  try { return parseSchedule(job.schedule).kind !== "once"; } catch { return false; }
}

export function checkNotificationMode(mode) {
  if (typeof mode !== "string" || !Object.hasOwn(NOTIFICATION_MODES, mode)) throw new Error("Choose how to receive task notifications.");
  return mode;
}

export const notificationMode = job => typeof job?.notification_mode === "string" && Object.hasOwn(NOTIFICATION_MODES, job.notification_mode)
  ? job.notification_mode : "always";

// One decision, in the run process, for both notification paths. A digest
// counts completed checks across restarts. An urgent alert never has to wait.
export function taskNotice(mode, pending, { attention, changed, now }) {
  if (mode !== "digest") return { notify: attention || mode === "always" || (mode === "changes" && changed) };
  const since = Number.isSafeInteger(pending?.since) && pending.since <= now ? pending.since : now;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const runs = count(pending?.runs) + 1;
  const changes = count(pending?.changes) + Number(changed);
  const alerts = count(pending?.alerts) + Number(attention);
  if (now - since < 86_400_000) return { notify: attention, digest: { since, runs, changes, alerts } };
  const summary = `Daily digest · ${runs} ${runs === 1 ? "run" : "runs"} · ${changes} with changes · ${alerts} needing attention.`;
  return { notify: true, summary, digest: { since: now, runs: 0, changes: 0, alerts: 0 } };
}
