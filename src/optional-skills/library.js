// A bot's choices live with its learning records. Older versions ignore
// this file. The normal library lock also guards against stale bot editors.
import { join } from "node:path";
import { botKnowledge } from "../bot-knowledge.js";
import { libraryStore } from "../learning/library-store.js";
import { OPTIONAL_SKILL_NAMES } from "./catalog.js";

function preferences() {
  return libraryStore({
    name: "optional-skills", path: join(botKnowledge().learning, "optional-skills.json"),
    kind: "config", empty: () => ({ enabled: [] }),
    parse(text) {
      const value = JSON.parse(text);
      if (!Array.isArray(value?.enabled) || value.enabled.some(name => typeof name !== "string")) {
        throw new Error("Invalid optional skill settings.");
      }
      return value;
    },
  });
}

// Existing personal files always win, even if a file was added outside
// Gizmo after an optional skill with the same name was enabled.
export function optionalSkillsView(personal) {
  const { enabled } = preferences().read();
  const owned = new Set(personal.map(skill => skill.name.toLowerCase()));
  return { enabled: OPTIONAL_SKILL_NAMES.filter(name => enabled.includes(name)),
    conflicts: OPTIONAL_SKILL_NAMES.filter(name => owned.has(name)) };
}

// An unreadable file should surface in the directory. A chat already in
// progress can continue with the optional functionality disabled.
export function enabledOptionalSkills() {
  try { return preferences().read().enabled; }
  catch { return []; }
}

export async function setOptionalSkill(name, enabled, personal) {
  if (!OPTIONAL_SKILL_NAMES.includes(name) || typeof enabled !== "boolean") throw new Error("Invalid optional skill.");
  if (enabled && personal.some(skill => skill.name.toLowerCase() === name)) {
    throw new Error("A personal skill already uses this name. Rename that file to enable this skill.");
  }
  await preferences().updateAsync(stored => {
    const names = new Set(stored.enabled);
    if (enabled) names.add(name);
    else names.delete(name);
    return { ...stored, enabled: [...names] };
  });
  return optionalSkillsView(personal);
}
