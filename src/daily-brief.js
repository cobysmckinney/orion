// A task's scope outlives its editable instructions. The two fixed openings
// identify starters saved before there was a scope, including the shorter
// prompt and both versions of the instructions about check times.
export const BRIEF_SCOPE = "daily-brief-read-only";
export const BRIEF_SOURCES = Object.freeze(["microsoft", "google"]);
const firstStarter = "Prepare today’s brief using my instructions and connected sources. Read and summarize only. Do not send messages or make changes.";
const opening = "Prepare a short daily brief using my connected sources. Read and summarize only. Do not send messages or make changes.";

export const BRIEF_REQUEST = [
  opening,
  "Check current calendar events and recent threads, including my sent replies. Use the latest time for rescheduled meetings, omit cancellations and resolved commitments, and flag overdue promises. Never infer silence from an unavailable source.",
  "Use these Markdown headings in order: ## Decide today, ## Meeting prep, ## Waiting on others, ## Could not check.",
  "Under each heading write one short bullet per item, or None. Include a source link and end each item with “· Checked YYYY-MM-DD HH:MM” using the actual local check date and time. Include meeting times and the relevant pre-read. List unavailable sources and uncertain results in the last section.",
  "When a reply would help, add one indented line immediately below that bullet starting with “Draft:” and a short proposed reply in plain text for me to review. Do not create mailbox drafts.",
].join(" ");

export function isDailyBrief(job) {
  if (job?.kind !== undefined && job.kind !== "bot") return false;
  return job?.scope === BRIEF_SCOPE || (typeof job?.prompt === "string" &&
    (job.prompt.startsWith(opening) || job.prompt.startsWith(firstStarter)));
}

// An older scheduler that knows only approval_mode should at least ask for
// changes. This release also checks every operation before approval rules.
export function briefFields(briefSource = "microsoft") {
  if (!BRIEF_SOURCES.includes(briefSource)) throw new Error("Choose an available account for this daily brief.");
  return { scope: BRIEF_SCOPE, briefSource, approvalMode: "ask" };
}

// Bind before the first edit, and retain the restrictive fallback even
// when an older editor or an approval-mode command asks for auto.
export function withBriefScope(job) {
  if (!isDailyBrief(job)) return job;
  return { ...job, scope: BRIEF_SCOPE, briefSource: job.briefSource ?? "microsoft", approval_mode: "ask" };
}
