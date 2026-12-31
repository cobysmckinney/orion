// What the two STIG checklist readers (ckl.js, cklb.js) share: the statuses,
// the limits, and how a file's bytes become text that can be written back
// without changing a byte nobody asked to change.
//
// Formats: .ckl is DISA STIG Viewer 2's XML (U_Checklist_Schema_V2.xsd,
// version 2.5) and .cklb is STIG Viewer 3's JSON (SV3_CKLB_1_0_JSON_SCHEMA).
import { decodeText, isLosslessText, lineEndingStyle } from "../binary.js";
import { MAX_DOCUMENT_BYTES } from "../constants.js";
import { isRecord } from "../is-record.js";
import { clipLine } from "../plain-text.js";

// Status names are STIG Viewer 3's; `ckl` is what STIG Viewer 2 writes.
export const STATUSES = Object.freeze({
  open: { ckl: "Open", words: "Open" },
  not_a_finding: { ckl: "NotAFinding", words: "Not a Finding" },
  not_applicable: { ckl: "Not_Applicable", words: "Not Applicable" },
  not_reviewed: { ckl: "Not_Reviewed", words: "Not Reviewed" },
});
// A status that is missing, or one the formats do not define.
export const UNKNOWN = "unknown";
export const STATUS_NAMES = Object.freeze(Object.keys(STATUSES));
export const SEVERITIES = Object.freeze(["high", "medium", "low"]);
export const statusWords = (status) => STATUSES[status]?.words ?? "Unknown";
export const EDITABLE = Object.freeze(["status", "finding_details", "comments"]);

export const LIMITS = Object.freeze({
  bytes: MAX_DOCUMENT_BYTES,
  stigs: 200,
  rules: 20_000,
  // One field as read, and one as an update may write it.
  fieldChars: 200_000,
  writtenChars: 32_000,
});

export class ChecklistError extends Error {}
export const refuse = (message) => { throw new ChecklistError(message); };
export const damaged = (what) => refuse(`This is not a readable STIG checklist: ${what}. Open it in STIG Viewer and save it again.`);

const known = (value) => STATUS_NAMES.find((name) => name.replaceAll("_", "") === value.replaceAll("_", "").toLowerCase());
export const readStatus = (value) => typeof value === "string" && known(value.trim()) || UNKNOWN;
export const readSeverity = (value) => {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return SEVERITIES.includes(text) ? text : UNKNOWN;
};

// A status as a comparison shows it, so two that the formats do not define
// are not taken for the same one.
export const shownStatus = ({ status, status_in_file: written }) => status !== UNKNOWN ? status : written === null ? "unknown: none" : `unknown: ${JSON.stringify(clipLine(written, 60))}`;

// Characters that show as nothing or change the direction text is read in,
// and control characters other than a tab and a line feed.
export const HIDDEN = /(?![\t\n])[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

// Two spellings of the same lines are the same text.
export const sameLines = (text) => text.replace(/\r\n?/g, "\n");

export function checkField(text) {
  if (text.length > LIMITS.fieldChars) refuse(`A field in this checklist holds more than ${LIMITS.fieldChars.toLocaleString("en-US")} characters, the limit.`);
  return text;
}
export function checkCount(count, limit, what) {
  if (count > limit) refuse(`This checklist holds more than ${limit.toLocaleString("en-US")} ${what}, the limit.`);
}

// Only text that encodes back to exactly these bytes is accepted.
export function checklistText(bytes) {
  if (bytes.length > LIMITS.bytes) refuse(`The checklist is larger than ${LIMITS.bytes / 1_000_000} MB, the limit.`);
  let decoded;
  try { decoded = decodeText(bytes, { fallback: null }); } catch { damaged("its text is not UTF-8 or UTF-16"); }
  if (decoded.text.includes("\0") || !isLosslessText(bytes, decoded)) damaged("its text is not UTF-8 or UTF-16");
  return { ...decoded, lineBreak: lineEndingStyle(decoded.text) === "CRLF" ? "\r\n" : "\n" };
}

// One rule as both formats give it. severity is the one that counts: the
// override when there is one. places says where each editable field stands
// in the text (each format's own kind of place, or null when it has none).
export function checklistRule({ status, severity, override, override_reason, ...rule }) {
  const original = readSeverity(severity), replaced = readSeverity(override);
  return { ...rule, status: readStatus(status), ...(readStatus(status) === UNKNOWN && { status_in_file: typeof status === "string" ? status.slice(0, 100) : null }),
    severity: replaced === UNKNOWN ? original : replaced,
    ...(replaced !== UNKNOWN && { severity_original: original, ...(override_reason && { severity_reason: override_reason }) }) };
}

export const plainRecord = (value) => isRecord(value) ? value : {};
export const textOf = (value) => typeof value === "string" ? checkField(value) : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
export const withoutEmpty = (record) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== "" && value !== undefined));
