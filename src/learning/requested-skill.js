// save_skill in an ordinary chat, when the user asks for a skill in plain
// words instead of starting /learn or /author-skill. It only adds: an existing
// skill is changed with update_skill, which shows what would change. The draft
// passes the checks of a /learn skill, refused before anyone is asked, and
// is saved only after the user has seen its full text (src/approvals.js).
import { checkSourceSkill } from "./from-source.js";
import { saveSkillText, skillPath } from "./skill-store.js";

// Returns { error, not_executed } or the checked skill.
export function checkRequestedSkill(args = {}) {
  const checked = checkSourceSkill(args);
  if (checked.error || !checked.existing) return checked;
  return { name: checked.name, not_executed: true,
    error: `Not saved: a skill named ${checked.name} already exists. Nothing changed. To correct it, load the skills tool group and use update_skill. ` +
      "For a different procedure, choose another name." };
}

// /learn and /author-skill have their own rules for names and updates.
const requested = context => !context?.learningSource && !context?.authorizedSkillName;

export function requestedSkillPreflight(args = {}, context = {}) {
  if (!requested(context)) return null;
  const { error } = checkRequestedSkill(args);
  return error ? { blocked: true, message: error, errors: [], diagnostic: "skill_save_refused" } : null;
}

export function requestedSkillApproval(args = {}, context = {}) {
  if (!requested(context)) return null;
  const { error, name, source, content } = checkRequestedSkill(args);
  if (error) throw new Error(error);
  return { approval_text: `Save the new skill ${name}\n${source ? `Source: ${source}\n` : ""}\n${content}` };
}

export function saveRequestedSkill(args = {}, { conversationId = "" } = {}) {
  const checked = checkRequestedSkill(args);
  if (checked.error) return checked;
  const { name, content, description, source } = checked;
  try {
    const saved = saveSkillText({ name, description, body: content, source, sessionId: conversationId, mode: "create", authored: true });
    return { action: "skill_saved", name, path: skillPath(name), version: saved.version, bytes_written: Buffer.byteLength(content, "utf8") };
  } catch (error) {
    return { name, error: `Not saved: ${error.message}` };
  }
}
