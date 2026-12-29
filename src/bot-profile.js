// The roster is shared. Only a short label belongs in it, never an
// excerpt of a bot's private instructions, notebook or scheduled work.
import { containsSecret } from "./learning/redact.js";
import { oneLine } from "./plain-text.js";
import { isDailyBrief } from "./daily-brief.js";
import { customSpecialty } from "./bot-specialty.js";
import { MAX_PROMPT_CHARS } from "./schedule-spec.js";

export const MAX_SPECIALTY_CHARS = 96;
export const DEFAULT_MISSION = "Help with requests I send here. Ask what I need before starting a task.";

// Recognize templates by the instructions already saved by earlier
// versions. Changing templates follows the new role unless the user has
// supplied a more specific label.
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

export function inferSpecialty(mission) {
  if (typeof mission !== "string") return "";
  mission = mission.slice(0, MAX_PROMPT_CHARS).trim();
  if (mission === DEFAULT_MISSION) return "General help";
  if (isDailyBrief({ prompt: mission })) return BOT_TEMPLATES.Briefing.specialty;
  // A user can append private details to a starter. Share only the fixed
  // description, even when the instructions themselves have grown.
  const starter = Object.values(BOT_TEMPLATES).find(item => mission.startsWith(item.instructions));
  return starter?.specialty ?? customSpecialty(mission);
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
