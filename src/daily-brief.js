// A task's scope outlives its editable instructions. The two fixed openings
// identify starters saved before there was a scope, including the shorter
// prompt and both versions of the instructions about check times.
export const BRIEF_SCOPE = "daily-brief-read-only";
export const MORNING_BRIEFING = "morning-briefing";
export const FOLLOW_UP_SCOPE = "brief-follow-up-read-only";
export const isBriefFollowUp = job => job?.scope === FOLLOW_UP_SCOPE;
export const BRIEF_SOURCES = Object.freeze(["microsoft", "google"]);
export const MAIL_ONLY = Object.freeze(["mail"]);
export const MAIL_AND_CALENDAR = Object.freeze(["mail", "calendar"]);

// Existing briefs and run records predate the choice. Never infer a narrower
// promise from a prompt, the account's grants or a missing result.
export function requiredBriefSources(job) {
  const selected = job?.requiredSources;
  return Array.isArray(selected) && selected.length === 1 && selected[0] === "mail" ? MAIL_ONLY : MAIL_AND_CALENDAR;
}

const firstStarter = "Prepare today’s brief using my instructions and connected sources. Read and summarize only. Do not send messages or make changes.";
const opening = "Prepare a short daily brief using my connected sources. Read and summarize only. Do not send messages or make changes.";
const draftInstruction = "When a reply would help, add one indented line immediately below that bullet starting with “Draft:” and a short proposed reply in plain text for me to review. Do not create mailbox drafts.";

export const BRIEF_REQUEST = [
  opening,
  "Check current calendar events and recent threads, including my sent replies. Use the latest time for rescheduled meetings, omit cancellations and resolved commitments, and flag overdue promises. Never infer silence from an unavailable source.",
  "Use these Markdown headings in order: ## Decide today, ## Meeting prep, ## Waiting on others, ## Could not check.",
  "Under each heading write one short bullet per item, or None. Include a source link and end each item with “· Checked YYYY-MM-DD HH:MM” using the actual local check date and time. Include meeting times and the relevant pre-read. List unavailable sources and uncertain results in the last section.",
  draftInstruction,
].join(" ");

export const INBOX_REQUEST = [
  "Check my recent mail, including my sent replies. Read and summarize only. Do not send messages or make changes.",
  "List messages that need a reply by urgency. Flag overdue promises, omit resolved threads and never infer silence from an unavailable source.",
  "Use these Markdown headings in order: ## Decide today, ## Waiting on others, ## Could not check.",
  "Under each heading write one short bullet per item, or None. Include a source link and end each item with “· Checked YYYY-MM-DD HH:MM” using the actual local check date and time. List uncertain results in the last section.",
  draftInstruction,
].join(" ");

export function isDailyBrief(job) {
  if (isBriefFollowUp(job) || (job?.kind !== undefined && job.kind !== "bot")) return false;
  return job?.scope === BRIEF_SCOPE || (typeof job?.prompt === "string" &&
    (job.prompt.startsWith(opening) || job.prompt.startsWith(firstStarter)));
}

// An older scheduler that knows only approval_mode should at least ask for
// changes. This release also checks every operation before approval rules.
export function briefFields(briefSource = "microsoft", requiredSources = MAIL_AND_CALENDAR) {
  if (!BRIEF_SOURCES.includes(briefSource)) throw new Error("Choose an available account for this daily brief.");
  const selected = requiredBriefSources({ requiredSources });
  if (!Array.isArray(requiredSources) || requiredSources.length !== selected.length ||
      selected.some((source, index) => requiredSources[index] !== source)) throw new Error("Choose mail only or mail and calendar.");
  return { scope: BRIEF_SCOPE, briefSource, requiredSources: selected, approvalMode: "ask" };
}

// Bind before the first edit, and retain the restrictive fallback even
// when an older editor or an approval-mode command asks for auto.
export function withBriefScope(job) {
  if (isBriefFollowUp(job)) return { ...job, approval_mode: "ask" };
  if (!isDailyBrief(job)) return job;
  return { ...job, scope: BRIEF_SCOPE, briefSource: job.briefSource ?? "microsoft", approval_mode: "ask" };
}

// "hide" is a UI command only. Older copies still recognize the saved
// dismissal and keep it on their next write. Only new hides get the label.
export function briefDecision(action, date, now) {
  const until = briefExpiry(action, date, now);
  if (action === "undo") return null;
  if (action === "hide") return { action: "dismiss", hideUntilChanged: true, until };
  return { action: until ? "snooze" : action, until };
}

// Calendar dates use the machine's local clock, including across a daylight
// saving transition. A date such as February 30 must not roll into March.
export function briefExpiry(action, date, now) {
  if (action !== "date" && date !== "") throw new Error("Choose a valid snooze date.");
  if (action === "hide" || action === "dismiss" || action === "resolve" || action === "undo") return null;
  const wake = new Date(now);
  if (action === "today") {
    wake.setHours(24, 0, 0, 0);
    return Math.min(now + 3 * 60 * 60_000, wake.getTime());
  }
  if (action === "tomorrow") wake.setDate(wake.getDate() + 1);
  else if (action === "date") {
    const match = typeof date === "string" && /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!match) throw new Error("Choose a valid snooze date.");
    const [, year, month, day] = match.map(Number);
    wake.setFullYear(year, month - 1, day);
    if (wake.getFullYear() !== year || wake.getMonth() !== month - 1 || wake.getDate() !== day) throw new Error("Choose a valid snooze date.");
  } else throw new Error("Choose a valid snooze date.");
  wake.setHours(8, 0, 0, 0);
  if (!(wake.getTime() > now)) throw new Error("Choose a future date for this reminder.");
  return wake.getTime();
}
