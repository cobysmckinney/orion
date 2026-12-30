// Shared by the editor and main. The last check is always at the deadline,
// even when it falls between two regular slots.
export const WATCH_MINUTES = [5, 15, 30, 60, 240, 1440];
export const WATCH_MODES = ['reply', 'deadline'];
export const WATCH_NOTICES = [...WATCH_MODES, 'both'];
export const WATCH_KINDS = ['outlook', 'gmail'];
export const isReplyWatch = job => WATCH_KINDS.includes(job?.kind);

export function localWatchTime(date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

// datetime-local accepts wall times skipped by daylight saving. Never
// silently save the time JavaScript rolls forward to instead.
export function watchDeadline(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && localWatchTime(date) === value ? date.getTime() : NaN;
}

export function watchTiming(minutes, deadline, now = Date.now()) {
  if (!WATCH_MINUTES.includes(minutes)) throw new Error('Choose a check interval.');
  const remaining = deadline - now;
  if (!Number.isSafeInteger(deadline) || remaining <= 0 || remaining > 90 * 86400000) {
    throw new Error('Choose a future deadline within 90 days.');
  }
  const interval = minutes * 60000;
  return { next: Math.min(now + interval, deadline), checks: Math.ceil(remaining / interval) };
}
