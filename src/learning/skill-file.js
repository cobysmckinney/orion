// The on-disk format of a learned skill: a small front matter block with
// provenance, version and usage statistics, then the Markdown procedure.
// Pure functions; extensions.js uses parseLearnedSkill so the statistics
// never reach the model, only the procedure does.
//
//   ---
//   origin: learned
//   description: One line shown in the skill index.
//   learned_from: <conversation id>
//   created: 2026-01-01T00:00:00.000Z
//   updated: 2026-01-01T00:00:00.000Z
//   version: 1
//   previous: 0
//   uses: 0
//   successes: 0
//   failures: 0
//   last_used:
//   source: C:\SOPs\onboarding.docx     (only on skills learned with /learn)
//   authored: true                        (optional, a user-authored procedure)
//   title: Onboarding checklist           (optional, for people: the Skills page)
//   summary: One plain line for people.   (optional, for people: the Skills page)
//   ---
//   # Title
//   ...
//
// previous is the version this one replaced (0: none, the skill was new).
// Version numbers are never reused, so after an undo the version below is not
// always the one before; files written before the field existed leave it empty.
import { oneLine, firstProseParagraph } from "../plain-text.js";
import { LEADING_SKILL_METADATA } from "../skill-metadata.js";
import { matchLines, diffHunks } from "../core/line-diff.js";
import { FRONT_MATTER, formatFrontMatter } from "./front-matter.js";

const ORIGINS = ["learned", "personal"];

// The limits that define a valid skill, in characters. One definition for the
// learner (reflection replies, the safety check, curator merges) and for
// corrections made in the app or with update_skill.
export const SKILL_FIELD_LIMITS = Object.freeze({ name: 64, description: 240, when_to_use: 1_500, steps: 8_000, pitfalls: 3_000, verification: 1_500 });
export const REQUIRED_SKILL_FIELDS = Object.freeze(["name", "description", "steps"]);
// The whole Markdown body.
export const MAX_SKILL_CHARS = 12_000;
const FIELDS = ["origin", "description", "learned_from", "created", "updated", "version", "previous", "uses", "successes", "failures", "last_used", "source", "title", "summary", "recent_successes", "authored"];
// Written only when set, so skills learned from Gizmo's own work keep their format.
// title and summary are the user's (#753): Gizmo never writes them, but
// keeps them when it rewrites the file. 6.4 reads such a file and ignores them.
const OPTIONAL_FIELDS = ["source", "title", "summary", "recent_successes", "authored"];
export const MAX_SOURCE_CHARS = 240;
// A skill's title and summary for people (the Skills page), in characters.
export const SKILL_DISPLAY_LIMITS = Object.freeze({ title: 80, summary: 240 });
const COUNTERS = ["version", "uses", "successes", "failures"];

// Returns { meta, body } when the file carries learning front matter (an
// origin field), otherwise { meta: null, body: text } unchanged.
export function parseLearnedSkill(text) {
  const source = String(text ?? "");
  const match = FRONT_MATTER.exec(source);
  if (!match) return { meta: null, body: source };
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([a-z_]+):\s?(.*)$/.exec(line);
    if (field && FIELDS.includes(field[1])) fields[field[1]] = field[2].trim();
  }
  if (!ORIGINS.includes(fields.origin)) return { meta: null, body: source };
  const meta = { origin: fields.origin, description: oneLine(fields.description, SKILL_FIELD_LIMITS.description),
    learned_from: oneLine(fields.learned_from, 160), created: oneLine(fields.created, 40), updated: oneLine(fields.updated, 40),
    last_used: oneLine(fields.last_used, 40) };
  for (const key of COUNTERS) {
    const number = Number(fields[key]);
    meta[key] = Number.isSafeInteger(number) && number >= 0 ? number : key === "version" ? 1 : 0;
  }
  if (meta.version < 1) meta.version = 1;
  const previous = fields.previous ? Number(fields.previous) : NaN;
  meta.previous = Number.isSafeInteger(previous) && previous >= 0 ? previous : null;
  // The document, page or description a /learn skill was written from.
  if (/^[0-9a-f]{16}(?:,[0-9a-f]{16}){0,11}$/.test(fields.recent_successes ?? "")) meta.recent_successes = fields.recent_successes;
  if (fields.source) meta.source = oneLine(fields.source, MAX_SOURCE_CHARS);
  if (fields.authored === "true") meta.authored = true;
  for (const key of ["title", "summary"]) if (fields[key]) meta[key] = oneLine(fields[key], SKILL_DISPLAY_LIMITS[key]);
  return { meta, body: source.slice(match[0].length) };
}

// The optional title and summary a skill file gives for people (#753), from
// the front matter block at its start: a learned skill's, or a block of a
// hand-written skill's own with title: and summary: lines. { title,
// summary }, '' for what it does not give. Only the Skills page shows them;
// what the model reads is unchanged.
export function skillDisplayFields(text) {
  const match = FRONT_MATTER.exec(String(text ?? ""));
  const shown = { title: "", summary: "" };
  if (!match) return shown;
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^(title|summary):\s?(.*)$/.exec(line);
    if (field) shown[field[1]] = oneLine(field[2], SKILL_DISPLAY_LIMITS[field[1]]);
  }
  return shown;
}

const ONE_LINE_LIMITS = { description: SKILL_FIELD_LIMITS.description, source: MAX_SOURCE_CHARS, ...SKILL_DISPLAY_LIMITS };

export function formatSkillHeader(meta, original) {
  const fields = {};
  for (const key of FIELDS) {
    if (OPTIONAL_FIELDS.includes(key) && !meta[key]) fields[key] = undefined;
    else fields[key] = ONE_LINE_LIMITS[key] ? oneLine(meta[key], ONE_LINE_LIMITS[key]) : String(meta[key] ?? "");
  }
  return formatFrontMatter(fields, original);
}

export function formatLearnedSkill(meta, body, original) {
  const text = String(body ?? "").trimStart();
  return formatSkillHeader(meta, original) + text + (text.endsWith("\n") ? "" : "\n");
}

const titleCase = (name) => name.split(/[-_]+/).filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");

// The Markdown body of a proposed skill, in the shape of the built-in
// workflows: title, summary paragraph, When to use, Procedure, Pitfalls,
// Verification.
export function renderSkillBody(skill) {
  const sections = [`# ${titleCase(skill.name)}`, "", skill.description.trim()];
  if (skill.when_to_use?.trim()) sections.push("", "## When to use", "", skill.when_to_use.trim());
  sections.push("", "## Procedure", "", skill.steps.trim());
  if (skill.pitfalls?.trim()) sections.push("", "## Pitfalls", "", skill.pitfalls.trim());
  if (skill.verification?.trim()) sections.push("", "## Verification", "", skill.verification.trim());
  return `${sections.join("\n")}\n`;
}

// A lineDiff reduced to its changed lines and `context` unchanged lines around
// each; "…" stands for the unchanged lines left out between them.
export function changedLines(diff, context = 2) {
  const lines = String(diff ?? "").split("\n");
  const { hunks } = diffHunks(lines, context, line => line[1] === " " && line[0]);
  const out = [];
  for (const { start, end } of hunks) {
    if (start) out.push("…");
    for (let i = start; i < end; i++) out.push(lines[i]);
  }
  if (hunks.length && hunks.at(-1).end < lines.length) out.push("…");
  return out.join("\n");
}

// The one-line description of a skill written as Markdown: its first
// paragraph that is not a heading, which is where renderSkillBody puts it.
export function bodyDescription(body) {
  const text = String(body ?? "").replace(LEADING_SKILL_METADATA, "");
  return firstProseParagraph(text, SKILL_FIELD_LIMITS.description);
}

// A plain line diff ("  " same, "- " removed, "+ " added) by longest common
// subsequence. Bounded: very long inputs are compared on their first lines.
export function lineDiff(before, after, maxLines = 600) {
  const a = String(before ?? "").split(/\r?\n/).slice(0, maxLines);
  const b = String(after ?? "").split(/\r?\n/).slice(0, maxLines);
  return matchLines(a, b).map(step => step.join(" ")).join("\n");
}
