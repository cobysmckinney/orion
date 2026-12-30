import { validateToolSchema } from "./tool-schema.js";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { TOOLS_DIR, MAX_SKILLS_CHARS, TOOL_NAME_PATTERN } from "./constants.js";
import { botCache, skillFolderLabel } from "./bot-knowledge.js";
import { ensureExtensionDirs } from "./config.js";
import { readBuiltInSkills } from "./built-in-skills.js";
import { enabledOptionalSkills } from "./optional-skills/library.js";
import { activeWorkflows } from "./optional-skills/workflows.js";
import { parseSkillMetadata } from "./skill-metadata.js";
import { parseLearnedSkill, skillDisplayFields } from "./learning/skill-file.js";
import { readSkillText, skillFileEntries } from "./learning/skill-store.js";
import { machinePolicy } from "./machine-policy.js";

// Skills that ship with Gizmo. Always active; no install step.
export { readBuiltInSkills };

// A bot may have an older personal file with the same name. Protect the
// bundled workflow from new saves only when it actually owns that name.
// The agent, desktop, authoring commands and learning checks use one list.
export function readBundledSkills(personal) {
  const enabled = enabledOptionalSkills();
  const fixed = readBuiltInSkills();
  return enabled.length ? [...fixed, ...activeWorkflows(enabled, personal ?? readUserSkillFiles().owned)] : fixed;
}

// computer-use was built in until 27.1, when desktop control was removed: a
// copy the old computer-use installer left in ~/.edith/skills stays unused.
const BUILT_IN_SKILL_NAMES = new Set(readBuiltInSkills().map((skill) => skill.name.toLowerCase()));

// Editors can replace a file while preserving its modification time and
// size. Include its identity and change time for tools and skills alike.
const fileStamp = ({ mtimeMs, ctimeMs, size, ino }) => `${mtimeMs}:${ctimeMs}:${size}:${ino}`;

// ES modules are already cached by URL. Only a changed file needs a new URL.
async function importToolModule(fullPath) {
  const stats = lstatSync(fullPath);
  if (!stats.isFile()) throw new Error("A custom tool must be a regular file.");
  return import(`${pathToFileURL(fullPath).href}?mtime=${fileStamp(stats)}`);
}

// refreshExtensions() lists skills on every tool round. Cache both parsed
// skills and failures by each file's stamp so an in-place edit is picked up
// even when the directory's modification time stays the same.
const skillFileCache = botCache(() => new Map());

function normalizeSkillText(content) {
  const normalized = content.replace(/\r\n?/g, "\n");
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(normalized)) throw new Error("A skill must be plain text without terminal control codes.");
  return normalized;
}

function loadSkillFile(name, filename, fullPath) {
  // Through the store layer: a damaged file is set aside and its last good
  // copy put back (#778); with none to put back it is reported below.
  const content = readSkillText(fullPath);
  if (content === null) throw new Error("The file could not be read; it was set aside beside the skill.");
  // Learned skills carry provenance and usage counts in front matter;
  // only the procedure itself reaches the model.
  const learned = parseLearnedSkill(content);
  const parsed = parseSkillMetadata(learned.body);
  // display: the title and summary the file gives for people (#753); the
  // Skills page shows them, the model never reads them.
  return { name, filename, path: fullPath, display: skillDisplayFields(content),
    ...parsed, content: normalizeSkillText(parsed.content),
    ...(learned.meta ? { description: parsed.description || learned.meta.description, learned: learned.meta } : {}) };
}

// The skill of a file, or why it did not load: { skill } or { failure:
// { filename, path, error } }. Served from the cache while the file is unchanged.
function cachedSkillFile(cache, name, filename, fullPath) {
  const stats = lstatSync(fullPath);
  if (!stats.isFile() || stats.nlink > 1) throw new Error("The bot needs a regular library file.");
  const stamp = fileStamp(stats);
  const cached = cache.get(fullPath);
  if (cached?.stamp === stamp) return cached;
  let entry;
  try { entry = { stamp, skill: loadSkillFile(name, filename, fullPath) }; }
  catch (error) { entry = { stamp, failure: { filename, path: fullPath, error: error.message } }; }
  cache.set(fullPath, entry);
  return entry;
}

// Every skill file in ~/.edith/skills: { skills, failures, owned }. A file that
// cannot be read or parsed is left out of skills and listed in failures
// with the reason, never with any of its text. Conflicting personal files
// still own their name so an optional workflow cannot take their place.
export function readUserSkillFiles() {
  ensureExtensionDirs();
  const cache = skillFileCache();
  const skills = [];
  const failures = [];
  const conflicts = [];
  const seen = new Set();
  try {
    const files = skillFileEntries().sort((a, b) => a.filename.localeCompare(b.filename));
    for (const { name, filename, path, conflict } of files) {
      // A file named like a built-in skill (or the retired computer-use one)
      // is skipped instead of injected twice.
      if (name.toLowerCase() === "computer-use") continue;
      if (BUILT_IN_SKILL_NAMES.has(name.toLowerCase())) {
        // A new built-in can collide with an older hand-written file. Leave
        // the file alone and tell the user how to keep using it.
        failures.push({ filename, path,
          error: "A built-in skill uses this name. Rename the file to use your personal workflow." });
        continue;
      }
      if (conflict) {
        failures.push({ filename, path, error: conflict });
        conflicts.push({ name });
        continue;
      }
      seen.add(path);
      try {
        const entry = cachedSkillFile(cache, name, filename, path);
        if (entry.skill) skills.push(entry.skill);
        else failures.push(entry.failure);
      } catch {} // Removed since the folder was listed.
    }
  } catch {}
  for (const cachedPath of cache.keys()) {
    if (!seen.has(cachedPath)) cache.delete(cachedPath);
  }
  return { skills, failures, owned: [...skills, ...conflicts] };
}

export function readUserSkills() {
  return readUserSkillFiles().skills;
}

const skillLoadReason = (failure) => String(failure.error).replace(/\s+/g, " ").slice(0, 300);

// One warning line per skill file that did not load ("" when none), shown
// like customToolLoadWarnings: again only when the text changes.
export function skillLoadWarnings(failures = []) {
  return failures.map((failure) => `Skill ${failure.filename} did not load: ${skillLoadReason(failure)}`);
}

// What the Skills page is given for each such file: plain fields.
export function skillLoadFailuresView(failures = []) {
  return failures.map((failure) => ({ file: failure.filename, reason: skillLoadReason(failure) }));
}

// The skill index of the client context: one entry per skill, saying when
// to use it (src/built-in-skills.js, skillIndex). The model loads one with
// use_skill (#792).
export function buildSkillsPromptContext(skills) {
  if (!skills || !skills.length) return "";
  let combined = `\n\nSKILLS & WORKFLOWS (built in, plus ${skillFolderLabel()})\n`;
  combined += "When one of these fits the task, load it with use_skill in the same reply as your first action; it only " +
    "reads, so it runs alongside your first reads. A workflow the user names is loaded for you. " +
    "Skills describe procedures, not new tools or proof of execution. Their time/action limits " +
    "are instructions to follow, not host-enforced timers. The user's current authorization " +
    "and instructions govern what may be changed.\n\n";
  let omitted = 0;
  // Selected workflows get the budget first, regardless of filename order.
  const prioritized = [...skills.filter((skill) => skill.selected),
    ...skills.filter((skill) => !skill.selected)];
  for (const skill of prioritized) {
    const section = `- ${skill.name}: ${skill.content}\n`;
    if (combined.length + section.length > MAX_SKILLS_CHARS - 100) {
      omitted++;
      continue;
    }
    combined += section;
  }
  if (omitted) combined += `[${omitted} workflows omitted to keep within the skill budget.]\n`;
  return combined;
}

export async function loadCustomTools(policy = machinePolicy()) {
  // Loading a JavaScript module already executes code, before any tool call.
  if (policy.disableCustomTools) return [];
  // The feature registry uses the skill library during initialization.
  // Only a custom tool load needs the complete list of reserved tool names.
  const { isReservedToolName } = await import("./tool-definitions.js");
  ensureExtensionDirs();
  const customTools = [];
  const names = new Set();
  try {
    const files = readdirSync(TOOLS_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const file of files) {
      if (!file.isFile()) continue;
      if (!/\.(m?js)$/i.test(file.name)) continue;
      const fullPath = join(TOOLS_DIR, file.name);
      try {
        const mod = await importToolModule(fullPath);
        const toolDef = mod.default || mod;
        if (!toolDef || typeof toolDef !== "object") throw new Error("A custom tool must export a tool object.");
        const fn = toolDef.function || toolDef;
        const name = Object.hasOwn(fn, "name") ? fn.name : file.name.replace(/\.(m?js)$/i, "");
        if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
          throw new Error("Invalid custom tool name: use 1-64 ASCII letters, digits, underscores; start with a letter or underscore.");
        }
        if (names.has(name) || isReservedToolName(name)) {
          throw new Error(`Duplicate, reserved, or built-in custom tool name: ${name}.`);
        }
        const effect = toolDef.effect ?? "mutating";
        if (!["read-only", "mutating"].includes(effect)) throw new Error(`Invalid effect for ${name}: use read-only or mutating.`);
        const description = typeof fn.description === "string" ? fn.description.trim() : "";
        if (!description) throw new Error(`${name} has no description: say what it does and when to use it.`);
        const parameters = fn.parameters || { type: "object", properties: {}, additionalProperties: true };
        validateToolSchema(parameters);
        const execute = typeof toolDef.execute === "function" ? toolDef.execute
          : typeof mod.execute === "function" ? mod.execute : null;
        // Reported now, at load, instead of as a tool that can only fail.
        if (!execute) throw new Error(`${name} has no execute(args, context) function.`);

        names.add(name);
        customTools.push({
          effect,
          definition: {
            type: "function",
            effect,
            function: {
              name,
              description,
              parameters,
            },
          },
          name,
          execute,
          filename: file.name,
          path: fullPath,
        });
      } catch (err) {
        customTools.push({
          name: file.name,
          filename: file.name,
          path: fullPath,
          error: typeof err?.message === "string" && err.message.trim() ? err.message : "The custom tool could not be loaded.",
        });
      }
    }
  } catch {}
  return customTools;
}

// The definitions of the tool files that loaded, each with its declared effect.
export function customToolDefinitions(tools = []) {
  return tools.filter((tool) => !tool.error).map((tool) => tool.definition);
}

// One warning line per tool file that failed to load ("" when none). The
// caller shows the lines again only when this text changes, so a typo saved
// mid-conversation is reported once, and again once it is fixed and broken.
export function customToolLoadWarnings(tools = []) {
  return tools.filter((tool) => tool.error)
    .map((tool) => `Custom tool ${tool.filename} did not load: ${String(tool.error).replace(/\s+/g, " ").slice(0, 300)}`);
}

// What Settings lists for each tool file: plain fields, never the module.
export function customToolsView(tools = []) {
  return tools.map((tool) => ({ name: tool.error ? "" : tool.name, file: tool.filename,
    effect: tool.error ? "" : tool.effect, error: tool.error ? String(tool.error).slice(0, 300) : "" }));
}
