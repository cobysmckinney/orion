// How the Skills page names a skill for people (#753): a title and a plain
// one-line summary. Gizmo skills use their own headings and first paragraphs.
// A personal file may supply both in front matter (skillDisplayFields). Without
// them they are worked out here, locally and never by the model: the title
// from the skill's own first line when it is a heading, else its name; the
// summary from its description, else its first paragraph. The model keeps
// reading the skill's name, description and text, unchanged.
import { firstProseParagraph, oneLine } from "./plain-text.js";
import { LEADING_SKILL_METADATA } from "./skill-metadata.js";
import { SKILL_DISPLAY_LIMITS } from "./learning/skill-file.js";
import { FRONT_MATTER } from "./learning/front-matter.js";

// The skill's text as people read it: without a front matter block or an
// edith-skill-metadata block at its start.
function readableText(content) {
  return String(content ?? "").replace(FRONT_MATTER, "").replace(LEADING_SKILL_METADATA, "").trim();
}

// The text of a "# Heading" that is the first line of the text, or ''.
function leadingHeading(text) {
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  return /^#\s+(.+?)\s*#*\s*$/.exec(first)?.[1] ?? "";
}

// skill: { name, description, content, display?: { title, summary } }.
// Returns { title, summary }; summary is '' when nothing says what it does.
export function skillDisplay(skill) {
  const text = readableText(skill?.content);
  const given = skill?.display ?? {};
  return {
    title: oneLine(given.title || leadingHeading(text) || skill?.name || "", SKILL_DISPLAY_LIMITS.title),
    summary: oneLine(given.summary || skill?.description || firstProseParagraph(text, SKILL_DISPLAY_LIMITS.summary), SKILL_DISPLAY_LIMITS.summary),
  };
}
