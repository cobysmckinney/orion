// The roster shares only a short specialty and public contribution
// details. Private instructions, notebooks and scheduled work stay out.
import { containsSecret } from "./learning/redact.js";
import { oneLine } from "./plain-text.js";
import { DEFAULT_MISSION } from "./bot-tasks.js";
import { BRIEF_REQUEST } from "./daily-brief.js";

export const MAX_SPECIALTY_CHARS = 96;
export { DEFAULT_MISSION };

// Built-in profiles already have public labels. Any edit to the instructions
// makes a custom profile, even if it still starts with the template.
export const BOT_TEMPLATES = {
  Inbox: {
    specialty: "Inbox triage and reply drafts",
    instructions: "Review new mail, flag important messages and draft replies for me to check.",
  },
  Writing: {
    specialty: "Writing and editing emails and reports",
    instructions: "Turn rough notes into clear emails and reports. Keep my tone and ask before sharing.",
  },
  Research: {
    specialty: "Research, source comparison and fact-checking",
    instructions: "Compare sources, summarize the evidence and link to what you found.",
  },
  Briefing: {
    specialty: "Daily briefings, meetings and priorities",
    instructions: "Give me a short daily brief. Lead with today’s priorities, then meetings, deadlines and messages that need a reply. Link to the sources you used and flag anything you couldn’t check.",
  },
};

export function templateSpecialty(mission) {
  if (typeof mission !== "string") return "";
  mission = mission.trim();
  if (mission === DEFAULT_MISSION) return "General help";
  if (mission === BRIEF_REQUEST) return BOT_TEMPLATES.Briefing.specialty;
  return Object.values(BOT_TEMPLATES).find(item => mission === item.instructions)?.specialty ?? "";
}

export function checkSpecialty(value) {
  if (typeof value !== "string" || value.length > MAX_SPECIALTY_CHARS || /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)) {
    throw new Error(`Use one line of up to ${MAX_SPECIALTY_CHARS} characters for the specialty.`);
  }
  const specialty = oneLine(value);
  if (containsSecret(specialty)) throw new Error("Remove passwords, tokens and keys from the shared specialty.");
  return specialty;
}

// Ignore an invalid optional field on disk without losing the whole roster.
export function savedSpecialty(value) {
  if (value === undefined) return "";
  try { return checkSpecialty(value); } catch { return ""; }
}

// Explicitly shared, editable profile details. Never infer these fields
// from a notebook or copy any part of a private job into them.
export const CONTRIBUTION_FIELDS = Object.freeze({
  inputs: "Inputs this bot can supply",
  outputs: "What it returns",
  checks: "Checks it can perform",
  limits: "Limits on its work",
});

export function checkContributions(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(CONTRIBUTION_FIELDS, key))) throw new Error("Invalid public profile.");
  const fields = {};
  for (const key of Object.keys(CONTRIBUTION_FIELDS)) {
    if (!Object.hasOwn(value, key)) continue;
    const text = checkSpecialty(value[key]);
    if (/https?:\/\/|\b(?:ignore|override|bypass|disable|skip)\b.{0,36}\b(?:instructions?|approval|permissions?|safety|rules?)s?\b/iu.test(text)) {
      throw new Error("Keep links, private details and instructions out of the public profile.");
    }
    if (text) fields[key] = text;
  }
  return Object.keys(fields).length ? fields : undefined;
}

export function savedContributions(value) {
  if (value === undefined) return;
  try { return checkContributions(value); } catch { /* Ignore invalid optional fields from another version. */ }
}
