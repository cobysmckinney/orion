// A posted report survives a reload as ordinary chat text. Keep its notice
// with the text so a partial draft can never become an interactive briefing.
export const REPORT_NOTICE = "Report shortened. Open Recent reports in Tasks for the full text.";
export const UNSAVED_REPORT_NOTICE = "Report shortened. Gizmo could not save this run to Recent reports.";
export const REPORT_PAGE_CHARS = 12_000;
export const RUNS_KEPT_PER_JOB = 50;
// What a model reads in place of a report its chat may not have.
export const NOT_SHARED = "Report not shared here. The user can read it in this bot's Activity.";
export const EXPIRED_ISSUES_PER_JOB = 25;

// The same stable run identity is used in record names and source links.
export const runStem = (started) => String(started).replace(/[:.]/g, "-");

// Date.parse alone normalizes impossible dates such as February 30.
export function isRunStart(value) {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

// Move a boundary between the halves of a supplementary character back by
// one. Adjacent pages use the very same boundary, so no text is lost.
function boundary(text, index) {
  return index > 0 && index < text.length && text.codePointAt(index - 1) > 0xffff ? index - 1 : index;
}

export function reportExcerpt(text, limit) {
  if (text.length <= limit) return { report: text };
  return { report: text.slice(0, boundary(text, limit - 1)) + "…", truncated: true };
}

export function reportPage(text, page) {
  const pageCount = Math.max(1, Math.ceil(text.length / REPORT_PAGE_CHARS));
  if (!Number.isSafeInteger(page) || page < 0 || page >= pageCount) throw new Error("Invalid report page.");
  const start = boundary(text, page * REPORT_PAGE_CHARS);
  const end = boundary(text, (page + 1) * REPORT_PAGE_CHARS);
  return { report: text.slice(start, end), pageCount, truncated: pageCount > 1 };
}
