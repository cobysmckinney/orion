import { readFileSync } from "node:fs";
import { firstProseParagraph } from "./plain-text.js";
import { skillDisplay } from "./skill-display.js";
import { isLabOn } from "./labs/store.js";

// The model chooses from these short descriptions. People see the heading
// and first paragraph of each workflow, plus an example they can try. A
// fourth value names the Lab (src/labs/list.js) a workflow belongs to: it
// exists only while that Lab is on.
const workflows = [
  ["ask_bot", "Use for @invitations, combining board posts or asking an invited Gizmo bot a follow-up.",
    "Ask the invited bots to check the deadline and explain any disagreement."],
  ["create_bot", "Use to set up a new Gizmo bot with its own role, instructions and limits.",
    "Create a bot called Editor that checks my drafts for clarity and never publishes them."],
  ["teach_bot", "Use to change an existing bot’s mission or teach it a correction for future runs.",
    "Teach my Editor bot to keep product names exactly as I wrote them."],
  ["schedule_work", "Use for event alerts, one-time or repeating tasks and a bot’s mission schedule.",
    "Every Friday at 3 pm, have this bot list open questions in the project notes. Read only."],
  ["manage_skills", "Use to teach a procedure, fix a personal skill or choose optional skills for a bot.",
    "Turn the way we checked these invoices into a skill I can reuse with another folder."],
  ["recall_work", "Use to recover a decision, resume earlier work or trace a scheduled report in this bot’s history.",
    "Where did we leave the office move? Check the latest decision before continuing."],
  ["manage_memory", "Use to save, correct, inspect or forget a fact or preference in this bot’s memory.",
    "Remember that I want dates written as day, month and year for this project."],
  ["connect_apps", "Use to check Gizmo’s connected apps, resolve missing access or prepare a bot for scheduled reads.",
    "Can this bot read Google Calendar in a scheduled task? Show me what’s missing."],
  ["adjust_gizmo", "Use for questions about Gizmo itself: why it did something, what is wrong, or where a setting is.",
    "Why are my scheduled tasks paused, and where do I turn them back on?", "self-knowledge"],
];

const skills = workflows.map(([name, description, example, lab]) => {
  // Keep the character budget identical in LF and CRLF checkouts.
  const content = readFileSync(new URL(`./skills/${name}.md`, import.meta.url), "utf8").replace(/\r\n?/g, "\n");
  return { name, description, example, content, display: skillDisplay({ name, content }),
    builtIn: true, filename: "<built-in>", path: "<built-in>", ...(lab ? { lab } : {}) };
});

// Reserved whether or not a skill's Lab is on, so a personal skill does not
// come and go with the switch.
export const BUILT_IN_SKILL_NAMES = new Set(skills.map((skill) => skill.name.toLowerCase()));

export function readBuiltInSkills() {
  return skills.filter((skill) => !skill.lab || isLabOn(skill.lab)).map((skill) => ({ ...skill, display: { ...skill.display } }));
}

// Workflows are chosen by the model from the skill index (use_skill, #792).
// The host selects one itself only when the user names it ("use the
// create_bot skill", /skills run), and carries that choice across an
// unmistakable continuation. Keyword triggers are gone: they chose wrongly
// both ways (#785).
const CONTINUATION = /^(?:(?:please|now)\s+)*(?:continue\b|keep going\b|next\s+(?:batch|ticket|thread|message|row|record|item)s?\b|do the next\b|same (?:workflow|task|process)\b|proceed with (?:those|the next)\b)/i;

// A personal skill's file name is free text ("c++ tips"), never a pattern.
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whether the request names the skill: its name as written, or its words in
// order with spaces, dashes or underscores between them ("create bot").
export function mentionsSkill(request, name) {
  const words = String(name).toLowerCase().split(/[-_\s]+/).filter(Boolean);
  if (!words.length) return false;
  const phrase = words.map(escapeRegExp).join("[-_\\s]+");
  return new RegExp(`(^|[^a-z0-9])${phrase}([^a-z0-9]|$)`, "i").test(String(request ?? ""));
}

// Whether a request only continues the previous one ("continue", "next batch").
export function isContinuation(request) {
  return CONTINUATION.test(String(request ?? "").trim());
}

export function skillSummary(skill) {
  return (skill.description || firstProseParagraph(skill.content, 180) || "Personal workflow.").slice(0, 180);
}

// A personal "create-bot" and Gizmo's "create_bot" have the same spoken
// name. In that case only load exact spellings, so /skills run selects
// just the requested workflow. Leave ambiguous prose to the model.
export function namedSkills(skills, request) {
  const names = skills.filter((skill) => mentionsSkill(request, skill.name)).map((skill) => skill.name);
  if (names.length < 2) return names;
  const spoken = names.map((name) => name.toLowerCase().replace(/[-_\s]+/g, " "));
  return names.filter((name, index) => {
    const key = spoken[index];
    return spoken.indexOf(key) === spoken.lastIndexOf(key) ||
      new RegExp(`(^|[^a-z0-9])${escapeRegExp(name)}([^a-z0-9]|$)`, "i").test(request);
  });
}

// A pstack procedure can only enter the request through the user's words.
// Use the saved source, so an unrelated skill with the same name still works.
export function allowsAutomaticUse(skill) {
  const source = skill.learned?.source;
  return typeof source !== "string" || !source.startsWith("https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/");
}

// The stable skill catalog for the cached context block: every skill as a
// summary that says when to use it, whatever the task selects, so selection
// never changes it.
export function skillIndex(skills) {
  return skills.filter(allowsAutomaticUse)
    .map((skill) => ({ ...skill, selected: false, content: skillSummary(skill) }));
}
