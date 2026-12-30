// The same local-time rules drive unattended runs and the task editor preview.
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_DAYS = 366;
export const MINUTES_PER_UNIT = Object.freeze({ m: 1, h: 60, d: 1440 });
export const MAX_PROMPT_CHARS = 8_000;
export const MAX_NAME_CHARS = 80;
const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const DAY_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function parseValue(text, index) {
  if (text === "") throw new Error("Empty value in cron field.");
  const names = index === 4 ? DAY_NAMES : index === 3 ? MONTH_NAMES : null;
  const lower = text.toLowerCase();
  const value = names && Object.hasOwn(names, lower) ? names[lower] : /^\d+$/.test(text) ? Number(text) : NaN;
  const [min, max] = FIELD_RANGES[index];
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`"${text}" is out of range ${min}-${max}.`);
  return value;
}

function parseField(text, index) {
  const [min, max] = FIELD_RANGES[index];
  const values = new Set();
  for (const part of text.split(",")) {
    if (!part) throw new Error(`Empty list item in "${text}".`);
    const [range, stepText, extraStep] = part.split("/");
    if (extraStep !== undefined || (stepText !== undefined && !/^\d+$/.test(stepText))) throw new Error(`Invalid step in "${part}".`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid step in "${part}".`);
    if (range.indexOf("-") !== range.lastIndexOf("-")) throw new Error(`Invalid range "${range}".`);
    let [start, end] = range === "*" ? [min, max] : range.includes("-")
      ? range.split("-").map((value) => parseValue(value, index)) : [parseValue(range, index), undefined];
    if (end === undefined) end = stepText === undefined ? start : max;
    if (start > end) throw new Error(`Invalid range "${range}".`);
    for (let value = start; value <= end; value += step) values.add(index === 4 && value === 7 ? 0 : value);
  }
  return { values, any: text === "*" };
}

// The shortest time between two runs of a cron schedule, in minutes, as its
// minute and hour fields give it: between the closest two minutes it lists,
// and from its last minute to its first across the hour when it runs in two
// hours that follow each other (23 and 0 do, from one day to the next).
function cronShortestGap(minute, hour) {
  const minutes = [...minute.values].sort((a, b) => a - b);
  const gaps = minutes.slice(1).map((value, index) => value - minutes[index]);
  if ([...hour.values].some((value) => hour.values.has((value + 1) % 24))) gaps.push(60 - minutes.at(-1) + minutes[0]);
  return Math.min(...gaps);
}

export const INTERVAL = /^every (\d+) ?(m|min|minutes?|h|hours?|d|days?)$/i;
export const ONE_TIME = /^(?:at|once) (\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})$/i;

// A last day is a civil date, not an instant. Validate its calendar fields
// independently of the local zone (even midnight can be skipped).
export function checkLastDay(day, schedule) {
  if (!schedule || schedule.kind === "once") throw new Error("Last day is for repeating tasks only.");
  if (typeof day !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day) ||
      new Date(day + "T00:00:00Z").toJSON()?.slice(0, 10) !== day) {
    throw new Error("Choose a valid Last day in YYYY-MM-DD format.");
  }
  return day;
}

function localDay(at) {
  const date = new Date(at);
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// A Friday slot cannot be caught up on Saturday. Check both dates in the
// current zone, including for intervals, which keep their original instant.
export function eligibleStart(lastDay, slot, now) {
  return lastDay == null || (Number.isFinite(slot) && localDay(slot) <= lastDay && localDay(now) <= lastDay);
}

export function parseSchedule(text) {
  const spec = String(text ?? "").trim().replace(/\s+/g, " ");
  const every = INTERVAL.exec(spec);
  if (every) {
    const unit = every[2][0].toLowerCase();
    const minutes = Number(every[1]) * MINUTES_PER_UNIT[unit];
    if (minutes < MIN_INTERVAL_MINUTES) throw new Error(`Intervals must be at least ${MIN_INTERVAL_MINUTES} minutes.`);
    if (minutes > MAX_INTERVAL_DAYS * MINUTES_PER_UNIT.d) throw new Error(`Intervals must be at most ${MAX_INTERVAL_DAYS} days.`);
    return { kind: "interval", minutes, spec };
  }
  const once = ONE_TIME.exec(spec);
  if (once) {
    const [year, month, day] = once[1].split("-").map(Number);
    const hour = Number(once[2]), minute = Number(once[3]);
    const date = new Date(year, month - 1, day, hour, minute);
    // Date normalizes invalid dates and times skipped by a clock change.
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day ||
        date.getHours() !== hour || date.getMinutes() !== minute) throw new Error("Invalid date. Choose a date and time that exist on your local clock.");
    return { kind: "once", at: date.getTime(), spec };
  }
  const fields = spec.split(" ");
  if (fields.length !== 5) {
    throw new Error('Use a cron expression like "0 8 * * 1-5", "every 2h", or "at 2026-09-26 09:00".');
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields.map(parseField);
  // The same floor as an interval's: each run is a whole unattended conversation.
  if (cronShortestGap(minute, hour) < MIN_INTERVAL_MINUTES) throw new Error(`A cron schedule must leave at least ${MIN_INTERVAL_MINUTES} minutes between runs.`);
  return { kind: "cron", minute, hour, dayOfMonth, month, dayOfWeek, spec };
}

// What a parsed schedule comes to, whatever its spelling. A cron field is
// the values it lists; for the fields where a wildcard means more than its
// values (the hour, and the two day fields, of which either may match once
// both are listed) the wildcard is part of it.
const CRON_FIELDS = ["minute", "hour", "dayOfMonth", "month", "dayOfWeek"];
const WILDCARD_COUNTS = new Set(["hour", "dayOfMonth", "dayOfWeek"]);

function scheduleMeaning(schedule) {
  if (schedule.kind === "interval") return `every ${schedule.minutes}`;
  if (schedule.kind === "once") return `at ${schedule.at}`;
  return CRON_FIELDS.map((field) => `${WILDCARD_COUNTS.has(field) && schedule[field].any ? "*" : ""}${[...schedule[field].values].sort((a, b) => a - b).join(",")}`).join(" ");
}

// Whether two schedule texts mean the same runs: "every 2 hours" and
// "every 2h", "00 08 * * 1-5" and "0 8 * * 1-5", "at ...T09:00" and
// "at ... 09:00". The editors send a schedule back in their own spelling,
// and that is not a change of schedule (#671). null: no schedule (a bot run
// on demand). A text that cannot be read only equals itself.
export function sameSchedule(spec, other) {
  if (spec === other) return true;
  try { return scheduleMeaning(parseSchedule(spec)) === scheduleMeaning(parseSchedule(other)); } catch { return false; }
}

function cronDayMatches(schedule, day, weekday) {
  const dom = schedule.dayOfMonth.values.has(day);
  const dow = schedule.dayOfWeek.values.has(weekday);
  // Standard cron: when both day fields are restricted, either may match.
  if (!schedule.dayOfMonth.any && !schedule.dayOfWeek.any) return dom || dow;
  return (schedule.dayOfMonth.any || dom) && (schedule.dayOfWeek.any || dow);
}

// A wall time is a local calendar minute kept in UTC fields, so it can
// name even a minute the local clock skipped.
function matchesWall(schedule, time) {
  const wall = new Date(time);
  return schedule.month.values.has(wall.getUTCMonth() + 1) && cronDayMatches(schedule, wall.getUTCDate(), wall.getUTCDay()) &&
    schedule.hour.values.has(wall.getUTCHours()) && schedule.minute.values.has(wall.getUTCMinutes());
}

// The first scheduled minute in a DST gap immediately before `date`, or
// null. Such a slot fires at the first valid minute after the gap.
function skippedSlotBefore(schedule, date) {
  const previous = new Date(date.getTime() - 60_000);
  const offset = date.getTimezoneOffset();
  const gap = previous.getTimezoneOffset() - offset;
  if (gap <= 0) return null;
  // Read the missing wall times as UTC fields so Date cannot normalize
  // them away. The gap can belong to the day before this one (Nuuk).
  const end = date.getTime() - offset * 60_000;
  for (let at = end - gap * 60_000; at < end; at += 60_000) {
    if (matchesWall(schedule, at)) return at;
  }
  return null;
}

const minuteOf = at => Math.floor(at / 60_000) * 60_000;
const wallAt = at => minuteOf(at) - new Date(at).getTimezoneOffset() * 60_000;

// Save the occurrence, including its calendar day. Recomputing from "now"
// after travel can lose a missed run or repeat one already taken that day.
export function cronWallTime(schedule, at) {
  if (schedule.kind !== "cron" || !Number.isFinite(at)) return null;
  if (!schedule.hour.any) {
    const skipped = skippedSlotBefore(schedule, new Date(minuteOf(at)));
    if (skipped !== null) return skipped;
  }
  const wall = wallAt(at);
  return matchesWall(schedule, wall) ? wall : null;
}

// Older files have only an instant. Look for a matching calendar minute in
// the range of civil UTC offsets. If several would fit, prefer the smallest
// move from the local time, leaving a matching slot where it is.
function legacyWallTime(schedule, at) {
  const here = wallAt(at);
  let best = null;
  // Current civil offsets are multiples of 15 minutes. An arbitrary
  // different minute can be an explicitly assigned slot, not travel.
  for (let offset = -12 * 60; offset <= 14 * 60; offset += 15) {
    const wall = minuteOf(at) + offset * 60_000;
    if (matchesWall(schedule, wall) && (best === null || Math.abs(wall - here) < Math.abs(best - here))) best = wall;
  }
  return best;
}

// Resolve the saved calendar occurrence on this computer's current clock.
// Wildcard hours count both passes of a repeated hour. Fixed times take
// the first pass. A gap normalizes forward, so back up to its first minute.
export function localScheduleSlot(schedule, at, { wall, lastRunAt, createdAt } = {}) {
  if (schedule.kind !== "cron" || !Number.isFinite(at)) return at;
  const here = cronWallTime(schedule, at);
  if (schedule.hour.any && here !== null) return at;
  if (!Number.isSafeInteger(wall) || Math.abs(wall - at) > 2 * 86_400_000 || !matchesWall(schedule, wall)) {
    wall = here ?? legacyWallTime(schedule, at);
  }
  if (wall === null) return at;
  const date = new Date(wall);
  let slot = new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes()).getTime();
  while (wallAt(slot - 60_000) >= wall) slot -= 60_000;
  if (slot === minuteOf(at)) return at;
  const last = typeof lastRunAt === "string" ? Date.parse(lastRunAt) : NaN;
  const created = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  const after = Math.max(slot - 1, Number.isFinite(created) ? created : -Infinity, Number.isFinite(last) ? last : -Infinity);
  return nextRunAfter(schedule, after, Number.isFinite(last) ? last : null) ?? at;
}

// On resume, intervals count from the previous start. Editing an active
// interval starts a new period. A cron keeps its minimum gap in both cases.
export function scheduleSlot(spec, now, lastRunAt, resuming = false) {
  const schedule = typeof spec === "string" ? parseSchedule(spec) : spec;
  const last = Date.parse(lastRunAt ?? "");
  const useLast = schedule.kind === "cron" || (resuming && schedule.kind === "interval");
  return nextRunAfter(schedule, now, useLast && Number.isFinite(last) ? last : null);
}

// Run now can start immediately and does not consume a future one-off.
// The automatic slot after it still observes the minimum spacing.
export function slotAfterStart(spec, started, manual = false) {
  const schedule = typeof spec === "string" ? parseSchedule(spec) : spec;
  return nextRunAfter(schedule, started, manual && schedule.kind === "once" ? null : started);
}

// The first run strictly after `after` (a timestamp), or null if none.
export function nextRunAfter(scheduleText, after = Date.now(), lastRun = null) {
  const schedule = typeof scheduleText === "string" ? parseSchedule(scheduleText) : scheduleText;
  if (schedule.kind === "once") return schedule.at > after && !lastRun ? schedule.at : null;
  if (schedule.kind === "interval") {
    const base = lastRun ?? after;
    return Math.max(base + schedule.minutes * 60_000, after + 60_000);
  }
  // A delayed catch-up or a skipped hour can bring nominally distant
  // slots together. Skip earlier minutes, but keep a qualifying minute
  // when the last poll was a few seconds late (e.g. 12:00:15 → 12:05:15).
  const earliest = Number.isFinite(lastRun) ? lastRun + MIN_INTERVAL_MINUTES * 60_000 : after;
  const searchFrom = Math.max(after, Math.floor(earliest / 60_000) * 60_000 - 1);
  const slot = nextCron(schedule, searchFrom);
  return slot === null ? null : Math.max(slot, earliest);
}

function nextCron(schedule, after) {
  // A wildcard hour runs in both passes of the hour a clock change repeats
  // (fall back), so its minutes are counted on the clock, 60 seconds apart.
  // Setting local fields there would land on the first pass only and lose
  // the second. Other schedules run once at their local time.
  const everyHour = schedule.hour.any;
  const date = everyHour ? new Date(Math.floor(after / 60_000) * 60_000 + 60_000) : new Date(after);
  if (!everyHour) { date.setSeconds(0, 0); date.setMinutes(date.getMinutes() + 1); }
  // February 29 can be eight years away across a non-leap century.
  const limit = after + 8 * 366 * 86_400_000;
  // Setting local fields during the hour a clock change repeats picks its
  // first pass, which can lie before `after`. A slot is never in the past.
  const laterThan = (found) => (found > after ? found : nextCron(schedule, after + 60_000));
  while (date.getTime() < limit) {
    // A wildcard hour counts real minutes, so a gap holds no slot of its own.
    if (!everyHour && skippedSlotBefore(schedule, date) !== null) return laterThan(date.getTime());
    if (!schedule.month.values.has(date.getMonth() + 1)) {
      date.setTime(new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime()); continue;
    }
    if (!cronDayMatches(schedule, date.getDate(), date.getDay())) {
      // Move to midnight in one step. Tomorrow might lack today's hour.
      date.setHours(24, 0, 0, 0); continue;
    }
    if (!schedule.hour.values.has(date.getHours())) {
      const start = date.getTime();
      const hour = date.getHours() + 1;
      date.setHours(hour, 0, 0, 0);
      // An hour boundary inside a gap can normalize past its end, e.g.
      // 03:00 to 04:00 in Chatham, where the clock resumes at 03:45.
      if (date.getHours() !== hour % 24 || date.getMinutes() !== 0) date.setTime(start + 60_000);
      continue;
    }
    if (!schedule.minute.values.has(date.getMinutes())) {
      if (everyHour) date.setTime(date.getTime() + 60_000);
      else date.setMinutes(date.getMinutes() + 1, 0, 0);
      continue;
    }
    return laterThan(date.getTime());
  }
  return null;
}
