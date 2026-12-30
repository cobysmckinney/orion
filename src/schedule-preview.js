// The times a schedule will run, worked out on this computer's clock before
// it is saved: the task editor's preview. Pure, with no side effects and no
// model: the same rules as the scheduler (nextRunAfter, src/schedule-spec.js),
// so the preview is what the scheduler will do. The renderer bundles it.
import { parseSchedule, nextRunAfter, slotAfterStart, cronWallTime, localScheduleSlot, sameSchedule,
  scheduleSlot, checkLastDay, eligibleStart } from "./schedule-spec.js";

// How long a due run that needs the model waits for the network before it
// starts anyway and reports what failed (#777). The scheduler's wait
// (NETWORK_WAIT_MS, src/scheduler.js) and the preview's wording use this.
export const NETWORK_WAIT_MINUTES = 15;

// How many upcoming times the editor shows.
export const PREVIEW_RUNS = 3;

const offsetAt = (time) => new Date(time).getTimezoneOffset();

// What a clock change does to the run at `at`, after the run (or now) at
// `previous`, or null when none applies:
// - "skipped": the chosen local time does not exist that day (clocks went
//   forward), so the run is at the first minute after it;
// - "repeated": the local time happens twice (clocks go back) and the run is
//   at its first pass only;
// - "shifted": an interval crosses a clock change; it counts real time, so
//   its local time moves;
// - "changed": the clock changes before this run, which keeps its local time.
export function clockChangeAt(schedule, at, previous) {
  const date = new Date(at);
  if (schedule.kind === "cron" && !schedule.hour.any &&
      (!schedule.hour.values.has(date.getHours()) || !schedule.minute.values.has(date.getMinutes())) &&
      cronWallTime(schedule, at) !== null) return "skipped";
  const fixedHour = schedule.kind === "once" || (schedule.kind === "cron" && !schedule.hour.any);
  if (fixedHour) {
    // The clock can go back by less than an hour. A second pass exists
    // only if the offset has already changed at that exact later instant.
    const laterOffset = offsetAt(at + 86_400_000);
    const rollback = laterOffset - date.getTimezoneOffset();
    if (rollback > 0 && offsetAt(at + rollback * 60_000) === laterOffset) return "repeated";
  }
  if (offsetAt(previous) === offsetAt(at)) return null;
  return schedule.kind === "interval" ? "shifted" : "changed";
}

// The next `count` runs of a schedule text after `now`: [{ at, clock }],
// where clock is clockChangeAt's answer. first: the slot the task already
// has (an edit that keeps its schedule keeps its slot). A missed slot is
// still due, but the scheduler catches up only once and counts the next
// time from the actual start (markStarted). Assume it can start now.
// Throws when the text is not a schedule (parseSchedule's message).
export function upcomingRuns(spec, { now = Date.now(), count = PREVIEW_RUNS, first = null, manual = false, lastDay = null } = {}) {
  const schedule = typeof spec === "string" ? parseSchedule(spec) : spec;
  if (lastDay !== null) checkLastDay(lastDay, schedule);
  const runs = [];
  let previous = now;
  let at = Number.isFinite(first) ? first : nextRunAfter(schedule, now);
  while (Number.isFinite(at) && runs.length < count) {
    const queued = manual && !runs.length;
    if (!queued && !eligibleStart(lastDay, at, now)) break;
    runs.push({ at, clock: at < now || queued ? null : clockChangeAt(schedule, at, previous) });
    previous = Math.max(now, at);
    at = slotAfterStart(schedule, previous, queued);
  }
  return runs;
}

// The editor, chat approval and the save under the schedule lock all use
// this plan. An unchanged active schedule keeps its slot. Extending an
// ended one starts afresh, without catching up a slot from its old dates.
export function previewSlot(spec, item, now, lastDay = item?.lastDay ?? null) {
  const schedule = parseSchedule(spec);
  const same = item && sameSchedule(spec, item.schedule);
  const restarting = Boolean(item?.ended && lastDay !== item.lastDay);
  const ended = item?.ended && !restarting;
  const reactivating = restarting || (item?.completedOneOff && !same);
  const paused = item?.enabled === false && !reactivating;
  const scheduled = scheduleSlot(schedule, now, item?.lastRunAt, paused);
  if (!same && scheduled === null) throw new Error("Choose a date and time in the future.");
  const kept = Date.parse(item?.nextRunAt ?? "");
  const manual = Boolean(item?.runNow && Number.isFinite(kept));
  const stopAfter = item?.pauseAfterRun && !reactivating;
  const first = manual ? kept : ended ? null : same && !paused && Number.isFinite(kept)
    ? localScheduleSlot(schedule, kept, item) : scheduled;
  const runs = ended && !manual ? [] : upcomingRuns(schedule, { now, first, manual, lastDay,
    count: manual && stopAfter ? 1 : undefined });
  if (lastDay !== null && !ended) {
    const automatic = manual ? slotAfterStart(schedule, Math.max(now, kept), true) : first;
    if (!eligibleStart(lastDay, automatic, now) && (!same || lastDay !== item?.lastDay)) {
      throw new Error("Last day is before the first automatic run. Choose a later day or an earlier time.");
    }
  }
  const plan = { first, manual, paused, schedule, stopAfter, runs };
  if (lastDay === null && !item?.lastDay) return plan;
  // Bind what was shown, down to the minute displayed for a new interval.
  // Never approve a different zone, a new slot or an unexpected restart.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const review = JSON.stringify([item?.id, item?.createdAt, item?.schedule, schedule.spec,
    item?.lastDay, lastDay, zone, Boolean(ended), restarting, paused, manual, Boolean(stopAfter),
    !manual && runs[0]?.at < now, runs.map(run => Math.floor(run.at / 60_000))]);
  return { ...plan, lastDay, zone, review, ended: Boolean(ended), restarting };
}
