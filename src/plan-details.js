// A step's detail is display text, never an instruction, receipt or grant.
// Retain no tool inputs, private diagnostics or model reasoning.
import { redactText } from "./learning/redact.js";

const clean = (text, max) => typeof text === "string"
  ? redactText(text.slice(0, 1500)).replace(/[\s\x00-\x1f\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, max).toWellFormed() : "";

export function stepNote(item) {
  const note = ["blocked", "done"].includes(item.status) && clean(item.note, 300);
  return note ? { note } : {};
}

// Only the host can attach activity to a current step. Saved entries are
// informational and are never used to decide whether to run anything.
export function stepActivity(item) {
  const activity = Array.isArray(item?.activity) && item.activity.slice(-4).map(value => clean(value, 150)).filter(Boolean);
  return activity?.length ? { activity } : {};
}
