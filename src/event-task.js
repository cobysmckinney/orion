// The editor, schedule and unattended runner share these choices. An event
// always has its own task. A timer is only a chance to check for a match.
export const EVENT_SOURCES = Object.freeze({
  file: "New file in a folder",
  outlook: "New Outlook email",
  gmail: "New Gmail message",
  linear: "Connected app change",
  task: "Another task finishes",
});
export const EVENT_INTERVALS = [5, 15, 30, 60];
export const MAX_INBOX_MESSAGES = 50;
export const MAX_BATCH = 20;
export const isEventTask = job => job?.kind === "event";
export const mailSource = source => source === "outlook" || source === "gmail";
export const timedSource = source => mailSource(source) || source === "linear";

const line = (value, max) => typeof value === "string" && value.length <= max && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value);
export const linearId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export const linearIssueKey = value => line(value, 64) && /^[a-z0-9_]+-[1-9]\d*$/i.test(value.trim()) ? value.trim().toUpperCase() : null;
export const linearStatusName = value => line(value, 100) && !/[\u2028\u2029]/.test(value) ? value.trim() : "";

export function eventLabel(event) {
  if (event?.source === "linear") return "Linear status change";
  if (event?.source === "task") return event.condition === "review" ? "Task needs review" : "Task succeeds";
  return EVENT_SOURCES[event?.source] ?? "Event trigger";
}

// The editor, saved rule and chat approval describe the same two choices.
export function fileRuleNote(action) {
  const timing = action === "notify" ? "Name-only alert. Gizmo can notify you on the first check, even for an empty file."
    : "Gizmo waits for a nonempty file to stay unchanged across two checks and for the working folder to be available.";
  return timing + " This bot’s automatic checks skip matching files, even while this rule is paused.";
}

export function eventTiming(event) {
  return timedSource(event.source) ? `Check every ${event.minutes === 60 ? "hour" : event.minutes + " minutes"}`
    : "On change";
}

export function checkEventOptions(input) {
  const { source, action, minutes = 5, filter = "", sender = "", condition } = input ?? {};
  if (typeof source !== "string" || !Object.hasOwn(EVENT_SOURCES, source)) throw new Error("Choose an event.");
  if (action !== "notify" && action !== "run") throw new Error("Choose how the bot should respond.");
  if (!EVENT_INTERVALS.includes(minutes) || (!timedSource(source) && minutes !== 5)) throw new Error("Choose a check interval.");
  if (!line(filter, 120) || ((source === "task" || source === "linear") && filter) || (source === "file" && /[\\/*?]/.test(filter))) {
    throw new Error("Use plain text for the filter, such as .pdf for files.");
  }
  if (!line(sender, 254) || (sender && (!mailSource(source) || !/^[^<>\s@,;"]+@[a-z0-9.-]+$/i.test(sender.trim())))) {
    throw new Error("Enter one sender’s email address.");
  }
  if (source === "task" ? !["success", "review"].includes(condition) : condition !== undefined) throw new Error("Choose which result to watch for.");
  if (source === "linear") {
    const issue = linearIssueKey(input.issue), status = linearStatusName(input.status);
    if (!issue || !status) throw new Error("Choose a Linear issue such as ENG-42 and its target status.");
    return { source, action, minutes, filter, sender, issue, status };
  }
  if (input.issue !== undefined || input.status !== undefined) throw new Error("Only Linear watches an issue status.");
  return { source, action, minutes, filter: filter.trim(), sender: sender.trim().toLowerCase(), ...(condition && { condition }) };
}
