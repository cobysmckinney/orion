// The filtered list as a CSV or an Excel sheet, built with the writers the
// trackers and write_document use. Every cell is text, so nothing in a
// checklist can become a formula.
import { csvText } from "../trackers/csv.js";
import { MAX_CELL_CHARS, MAX_CELLS } from "../documents/xlsx-writer.js";
import { workbookJob } from "../features/documents.js";
import { ruleName, selectRules } from "./checklist.js";
import { refuse, sameLines, statusWords } from "./format.js";

const COLUMNS = [
  ["STIG", (rule, stig) => stig.id || stig.title], ["Group ID", (rule) => rule.group_id], ["Rule ID", (rule) => rule.rule_id], ["Version", (rule) => rule.version],
  ["Severity", (rule) => rule.severity], ["Status", (rule) => statusWords(rule.status)], ["Title", (rule) => rule.title],
  ["Finding details", (rule) => sameLines(rule.finding_details)], ["Comments", (rule) => sameLines(rule.comments)],
];
const HEADER = COLUMNS.map(([name]) => name);

function workbook(rows, selected, check) {
  if ((rows.length + 1) * HEADER.length > MAX_CELLS && [HEADER, ...rows].flat().filter(Boolean).length > MAX_CELLS) {
    refuse(`An Excel export holds at most ${MAX_CELLS.toLocaleString("en-US")} filled cells. Filter the list or export a .csv.`);
  }
  const long = rows.findIndex((row) => row.some((cell) => cell.length > MAX_CELL_CHARS));
  if (long >= 0) refuse(`Rule ${ruleName(selected[long].rule)} holds more than ${MAX_CELL_CHARS.toLocaleString("en-US")} characters in one cell, the limit of an Excel export. Export a .csv.`);
  const sheets = [{ name: "Findings", header: true, rows: [HEADER, ...rows] }];
  const { bytes } = workbookJob({ sheets });
  workbookJob({ sheets, bytes }, check);
  return bytes;
}

export function exportBytes(checklist, args, format, check) {
  const { selected, not_in_checklist } = selectRules(checklist, args);
  if (!selected.length) refuse("No rule matches these filters, so there is nothing to export.");
  const rows = selected.map(({ rule, stig }) => COLUMNS.map(([, value]) => value(rule, stig)));
  const bytes = format === "xlsx" ? workbook(rows, selected, check) : Buffer.from(csvText(HEADER, rows), "utf8");
  return { bytes, rows: rows.length, ...(not_in_checklist && { not_in_checklist }) };
}
