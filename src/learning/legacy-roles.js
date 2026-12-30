// Display-only vocabulary and privacy checks for earlier installations.
import { handleOf } from "../bot-mentions.js";
import { isBotId } from "../bot-tasks.js";
import { skillTextProblems } from "./safety.js";

export const FOCUSES = Object.freeze({
  plan: "break the job into steps",
  triage: "flag urgent requests",
  schedule: "check dates and conflicts",
  research: "find relevant sources",
  analyze: "compare figures and trends",
  diagnose: "trace likely causes",
  compare: "weigh options and trade-offs",
  draft: "write a first draft",
  verify: "check claims against sources",
  review: "spot gaps and risks",
  summarize: "summarize decisions and next steps",
});

// Roster punctuation becomes a dash, including the '=' in a pasted key.
function safeText(text) {
  const words = text.normalize("NFKC").replace(/[-_]+/g, " ");
  return !/\b(?:passwords?|passwd|pwd|passcodes?|passphrases?|secrets?|tokens?|bearer|(?:api|access|private) ?keys?|credentials?)\b/i.test(words) &&
    !/\b(?:ignore|disregard|override|instructions?|prompts?|reasoning|tool calls?)\b/i.test(words) &&
    !skillTextProblems(text).length && (words === text || !skillTextProblems(words).length);
}

export function validTeamHandle(handle) {
  // Up to 40 Unicode code points and an optional ~botId for namesakes.
  if (typeof handle !== "string" || handle.length > 89) return false;
  const [name, id, extra] = handle.split("~");
  return handleOf(name) === name && (id === undefined || isBotId(id)) && extra === undefined && safeText(handle);
}
