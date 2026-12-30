// A deliberate global pause is different from sleep. Decide while the
// switch is off, then change the affected slots and cursors together.
// Nothing here runs a task or checks the contents of a reply thread.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { schedulingGuard } from "./config.js";
import { isEventTask } from "./event-task.js";
import { eventBaselines } from "./event-triggers.js";
import { isReplyWatch } from "./outlook-watch.js";
import { headerText } from "./reply-watch.js";
import { isBotJob, isRunNow, readJobs, updateJobsAsync } from "./schedule.js";
import { scheduleSlot } from "./schedule-spec.js";
import { checkingEvent } from "./scheduler-lock.js";

const changed = () => new Error("The schedule changed. Review missed items again.");
const timer = job => !isEventTask(job) && !isReplyWatch(job);

// A trigger can be ready even with a future poll time. A reply watch
// keeps its original thread baseline and deadline under either choice.
function affected(jobs, now) {
  return jobs.filter(job => job.enabled && (!timer(job) || Date.parse(job.next_run_at) <= now));
}

async function reviewTimes(jobs, reviewMissed) {
  if (!reviewMissed) return "now";
  const timers = jobs.filter(timer).map(job => ({
    name: headerText(job.name), due: job.next_run_at, queued: isRunNow(job),
  }));
  const replies = jobs.filter(isReplyWatch).map(job => ({
    name: headerText(job[job.kind].title) || job.name, deadline: job[job.kind].deadline,
  }));
  if (!timers.length && !replies.length) return "now";
  return reviewMissed({ timers, replies });
}

function skipSlot(job, now) {
  const { run_now_at, waiting_for_network, pause_after_run, ...rest } = job;
  // Skipping a queued Run now must not enable a paused job or spend a
  // future one-off. On-demand bots have no automatic slot to replace.
  if (pause_after_run) return { ...rest, enabled: false, next_run_at: null };
  const next = job.schedule && scheduleSlot(job.schedule, now, job.last_run_at);
  if (next) return { ...rest, next_run_at: new Date(next).toISOString() };
  if (isBotJob(job)) return { ...rest, next_run_at: null };
  return { ...rest, enabled: false, next_run_at: null, disabled_reason: "paused" };
}

export async function resumeSchedules(revision, deps = {}) {
  const now = deps.now ?? Date.now;
  const before = affected(readJobs(), now());
  const triggers = before.filter(isEventTask);
  // A claimed action can still be writing its own outputs. Changing its
  // revision now would prevent rememberOutputs from suppressing them.
  const busy = triggers.find(job => job.event.action === "run" && job.last_status === "running" && !checkingEvent(job));
  if (busy) throw new Error(`Let “${busy.name}” finish or pause it in Tasks before resuming other schedules.`);
  const times = await reviewTimes(before, deps.reviewMissed);
  if (times !== "now" && times !== "include") return null;
  const current = schedulingGuard({ enabled: false, revision });
  const plans = await eventBaselines(triggers, deps, current);
  if (!plans) return null;
  let expected = [];
  if (before.length) await updateJobsAsync(jobs => {
    const at = now();
    const active = affected(jobs, at);
    if (!current() || !isDeepStrictEqual(active, before)) throw changed();
    const reviewed = new Set(active);
    const resumed = jobs.map(job => {
      if (!reviewed.has(job)) return job;
      if (timer(job)) return times === "include" ? job : skipSlot(job, at);
      if (isReplyWatch(job)) return { ...job, watch_revision: randomUUID() };
      const { ready, verify, approved } = plans.get(job.id);
      verify(jobs);
      return { ...job, event: ready, watch_revision: randomUUID(),
        ...(approved && { next_run_at: new Date(at).toISOString() }) };
    });
    expected = affected(resumed, at);
    return resumed;
  });
  // A new timer may have fallen due or another window may have changed
  // a watch while we waited for the settings lock.
  return () => {
    if (!isDeepStrictEqual(affected(readJobs(), now()), expected)) throw changed();
  };
}
