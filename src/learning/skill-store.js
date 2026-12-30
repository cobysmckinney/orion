// Learned skills on disk: ~/.edith/skills/<name>.md (the active version),
// ~/.edith/skills/.history/<name>/<version>.md (every earlier version) and
// ~/.edith/skills/.archive/<name>.md (retired by the curator or the user;
// <name>.<number>.md when that name was archived before).
// Nothing here deletes a skill's content: undo and archive move files.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { jsonObjectParser, writeWholeFile } from "../core/store.js";
import { fileRevision } from "../file-writes.js";
import { libraryStore } from "./library-store.js";
import { SKILLS_DIR, CONFIG_DIR } from "../constants.js";
import { botKnowledge, knowledgeDirectory, knowledgeFile } from "../bot-knowledge.js";
import { parseLearnedSkill, formatLearnedSkill, formatSkillHeader, renderSkillBody, lineDiff } from "./skill-file.js";
import { formatFrontMatter } from "./front-matter.js";
import { holdsControlCharacters } from "../plain-text.js";
import { SKILL_METADATA_MARKER } from "../skill-metadata.js";

// Original Gizmo paths for callers inspecting the main bot on disk.
export const HISTORY_DIR = join(SKILLS_DIR, ".history");
export const ARCHIVE_DIR = join(SKILLS_DIR, ".archive");
export const LEARNING_DIR = join(CONFIG_DIR, "learning");
export const SKILL_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function checkName(name) {
  if (typeof name !== "string" || !SKILL_FILE_NAME.test(name)) throw new Error("Invalid skill name.");
  return name;
}

// Never infer that a name or version is free from a failed directory read.
function directoryNames(folder) {
  try { return readdirSync(knowledgeDirectory(folder)); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

// One case-insensitive name identifies a workflow in the editor, use_skill
// and the prompt. Resolve it before parsing either file, even if one is bad.
export function skillFileEntries(only) {
  const folder = botKnowledge().skills;
  const entries = [];
  const byName = new Map();
  for (const filename of directoryNames(folder)) {
    if (!/\.(md|txt)$/i.test(filename)) continue;
    const name = filename.slice(0, filename.lastIndexOf("."));
    const key = name.toLowerCase();
    if (only !== undefined && key !== only) continue;
    const entry = { name, filename, path: join(folder, filename) };
    const other = byName.get(key);
    if (other) {
      other.conflict = entry.conflict = "Conflicting skill files use the same name. Rename each duplicate, changing more than the case or extension.";
    } else byName.set(key, entry);
    entries.push(entry);
  }
  return entries;
}

function activeFile(name) {
  const [file] = skillFileEntries(checkName(name).toLowerCase());
  if (file?.conflict) throw Object.assign(new Error(file.conflict), { code: "ESKILLCONFLICT" });
  if (file) knowledgeFile(file.path);
  return file ?? null;
}

// Keep the actual spelling on disk, including a mixed-case .MD extension.
function markdownPath(name, file) {
  return file && /\.md$/i.test(file.filename) ? file.path : join(botKnowledge().skills, `${file?.name ?? name}.md`);
}

export function skillPath(name) { return markdownPath(name, activeFile(name)); }
const historyDir = (name) => join(botKnowledge().skills, ".history", checkName(name));
const historyPath = (name, version) => knowledgeFile(join(historyDir(name), `${version}.md`));

// A file written whole: a version kept in history, and the session indexes
// (src/learning/session-index-store.js, src/session-listing-store.js), caches
// rebuilt from the sessions whenever they are missing or stale. Files that
// are read, changed and written back are stores (src/core/store.js).
export function atomicWrite(path, text) {
  writeWholeFile(path, text);
}

// An active skill file on the store layer (src/core/store.js): every save
// also keeps <name>.md.bak, and a damaged file (empty, or holding control
// characters: garbage) is set aside as <name>.md.unreadable-<time> with the
// .bak put back. The skill list reads only *.md and *.txt, here and in 6.4,
// so neither copy shows up as a skill. History and undo are unchanged: they
// keep every version under .history/. A skill's text without front matter,
// or with front matter of its own, is the user's and never damage. The same
// check runs on the text being written (format), so a save never leaves a
// file the next read sets aside (#989).
function checkSkillText(text) {
  if (!text) throw new Error("The skill file is empty.");
  if (holdsControlCharacters(text)) throw new Error("The skill file holds control characters.");
  return text;
}
const readKeptSkill = path => checkSkillText(readFileSync(path, "utf8"));
const skillFile = (path) => libraryStore({ name: "skill", path, parse: checkSkillText, format: checkSkillText, empty: () => null });

// The text of a skill file, through the store layer, or null when there is
// none (or it was damaged and set aside with no good copy to put back).
export function readSkillText(path) {
  return skillFile(path).read();
}

// Removes an active skill file and the copies the store layer kept of it.
function removeSkillFile(path) {
  skillFile(path).remove();
}

// A skill's Markdown file owns the lock for both extensions and its history.
// Decide the change from the active text under that lock, including the
// version it replaces. A move or removal returns no text to write.
function changeSkill(name, change, { asyncWrite = false, onSaved } = {}) {
  const path = skillPath(name);
  let result, converted;
  const apply = (raw) => {
    // A second file can arrive while waiting for the Markdown lock. Never
    // make history or move a file until the name still has just one owner.
    const file = activeFile(name);
    if (markdownPath(name, file) !== path || (raw !== null) !== (file?.path === path)) {
      throw Object.assign(new Error(`${name} changed since it was read. Read it again.`), { code: "ESTALESKILL" });
    }
    const current = file && readEntry(file, file.path === path ? raw : undefined);
    const { text, original = current, ...summary } = change(current);
    result = summary;
    if (text !== undefined && original && original.path !== path) converted = original;
    return text;
  };
  function afterWrite(text) {
    // Only retire a .txt or archived original once the replacement is safely on disk.
    if (converted && readSkillText(converted.path) === converted.raw) removeSkillFile(converted.path);
    onSaved?.(result, text);
  }
  if (asyncWrite) return skillFile(path).updateAsync(apply, { afterWrite }).then(() => result);
  skillFile(path).update(apply, { afterWrite });
  return result;
}

function readEntry({ name, path }, raw = readSkillText(path)) {
  return raw === null ? null : { name, path, raw, ...parseLearnedSkill(raw) };
}

export function readSkillFile(name) {
  const file = activeFile(name);
  return file && readEntry(file);
}

// A skill the user had Gizmo learn from a source (/learn) follows that
// source: the learning loop and the curator never merge or archive it. Read
// from the file as it is now, since /learn may have given it a source after
// a merge or an archive was proposed.
export function skillHasSource(name) {
  return Boolean(readSkillFile(name)?.meta?.source);
}

// A hand-written procedure, a structured skill with its own provenance,
// and a document-backed skill are outside the curator's remit.
export function canCurateSkill(file) {
  return file?.meta?.origin === "learned" && !file.meta.source && !SKILL_METADATA_MARKER.test(file.body);
}

// Authored workflows use the same versioned format as learned skills.
// Curation may propose a change, but no inference may silently write one.
export function canAutoUpdateSkill(file) {
  return canCurateSkill(file) && !file.meta.authored;
}

// A title, provenance or future field can be edited without bumping the
// version. Preserve the ordinary revision for existing readers and editors.
function curationHeader(file) {
  return fileRevision(formatFrontMatter({ uses: undefined, successes: undefined, failures: undefined,
    last_used: undefined, recent_successes: undefined }, file.raw));
}

export function curationSnapshot(file) {
  return { ...skillSnapshot(file), header: curationHeader(file) };
}

export function matchesCuratedSkill(file, snapshot) {
  return canCurateSkill(file) && !!snapshot?.revision && skillMatches(file, snapshot) &&
    (snapshot.header === undefined || curationHeader(file) === snapshot.header);
}

const now = () => new Date().toISOString();

// Writes a new version of a skill. The current file (if any) is kept in
// history first. mode "create" refuses to replace an existing skill.
// text is the Markdown body when the skill was written as text (an edit in
// the app, update_skill) instead of as the learner's fields; skill then only
// needs name and description.
// Returns { action: "created"|"updated", name, version, previousVersion }.
export function saveLearnedSkill({ skill, sessionId = "", mode = "create", text = null, expected = null, checkBeforeSave, authored }) {
  return saveSkillText({ name: skill.name, description: skill.description, body: text ?? renderSkillBody(skill), sessionId, mode, expected, checkBeforeSave, authored });
}

// A hand edit can leave the version number alone. Usage counters may
// advance while an editor is open and do not change the procedure.
export function skillRevision({ meta, body }) {
  return fileRevision(JSON.stringify([meta?.version ?? 1, body.replace(/\r\n?/g, "\n"),
    meta?.description ?? "", meta?.source ?? ""]));
}

export function skillSnapshot(file) {
  return { version: file.meta?.version ?? 1, revision: skillRevision(file) };
}

// The procedure a writer read, checked under the active file's lock.
export function skillMatches(current, expected) {
  return Boolean(current && (current.meta?.version ?? 1) === expected.version &&
    (expected.revision === undefined || skillRevision(current) === expected.revision) &&
    (expected.body === undefined || current.body.replace(/\r\n?/g, "\n") === expected.body.replace(/\r\n?/g, "\n")) &&
    (expected.source === undefined || (current.meta?.source ?? "") === expected.source));
}

// The same, for a skill whose Markdown is already written (/learn). source:
// what it was learned from; an update without one keeps the skill's source.
export function saveSkillText(options) {
  const name = checkName(options.name);
  // Refused before anything is written, history included.
  if (holdsControlCharacters(options.body)) throw new Error("the skill holds control characters (such as terminal color codes); remove them and save again.");
  return changeSkill(name, existing => {
    options.checkBeforeSave?.(existing);
    return nextSkill(existing, options);
  });
}

// Wait for another writer off the desktop thread. The caller's last
// ownership and permission check runs under the same lock as the edit.
export async function saveSkillTextAsync(options, check) {
  const name = checkName(options.name);
  if (holdsControlCharacters(options.body)) throw new Error("Remove control characters before saving.");
  return changeSkill(name, existing => {
    check();
    return nextSkill(existing, options);
  }, { asyncWrite: true });
}

function nextSkill(existing, { name, description, body, source = "", sessionId = "", mode = "create", expected = null, authored = false }) {
  name = existing?.name ?? name;
  if (expected && !skillMatches(existing, expected)) {
    throw Object.assign(new Error(`${name} changed since it was read. Read it again and repeat the correction.`), { code: "ESTALESKILL" });
  }
  if (mode === "create" && existing) throw new Error(`A skill named ${name} already exists.`);
  if (mode === "update" && !existing) throw new Error(`No skill named ${name} to update.`);
  const timestamp = now();
  let meta;
  if (existing) {
    const previousVersion = keepInHistory(name, existing.meta?.version ?? 1, existing.raw);
    meta = { ...(existing.meta ?? { origin: "personal", created: timestamp, uses: 0, successes: 0, failures: 0, last_used: "" }),
      description, updated: timestamp, version: nextVersion(name), previous: previousVersion, ...(authored && { authored: true }),
      learned_from: sessionId || existing.meta?.learned_from || "", ...(source ? { source } : {}) };
    return { action: "updated", name, version: meta.version, previousVersion,
      text: formatLearnedSkill(meta, body, existing.meta && existing.raw) };
  }
  // A name that was used before (a skill undone back to nothing) continues its
  // numbering, so the earlier skill's history is not taken over.
  meta = { origin: "learned", description, learned_from: sessionId, created: timestamp, updated: timestamp, ...(authored && { authored: true }),
    version: nextVersion(name), previous: 0, uses: 0, successes: 0, failures: 0, last_used: "", ...(source ? { source } : {}) };
  return { action: "created", name, version: meta.version, previousVersion: null, text: formatLearnedSkill(meta, body) };
}

// Undo can change the numbering and usage counters, and restoring from the
// archive refreshes activity. Neither is a new version of the procedure.
function historyContent(raw) {
  const { meta, body } = parseLearnedSkill(raw);
  if (!meta) return raw;
  return formatFrontMatter({ version: undefined, previous: undefined, updated: undefined, uses: undefined,
    successes: undefined, failures: undefined, last_used: undefined }, raw) + body;
}

// Keeps a version's text in history and returns the number it is kept under.
// A history file is never written over: when the number already holds another
// text (the file was edited by hand, or comes from before numbers stopped
// being reused), the text goes under the next free number instead.
function keepInHistory(name, version, raw) {
  const path = historyPath(name, version);
  if (!existsSync(path)) { atomicWrite(path, raw); return version; }
  if (historyContent(readFileSync(path, "utf8")) === historyContent(raw)) return version;
  const free = nextVersion(name);
  atomicWrite(historyPath(name, free), raw);
  return free;
}

// Include versions reserved under another spelling of the same name. An
// old Undo must not match a replacement just because its case changed.
function nextVersion(name) {
  let version = 1;
  for (const prior of directoryNames(join(botKnowledge().skills, ".history"))) {
    if (prior.toLowerCase() === name.toLowerCase()) version = Math.max(version, (readVersions(prior)[0] ?? 0) + 1);
  }
  if (!Number.isSafeInteger(version)) throw new Error("The skill has no available version number.");
  return version;
}

// The version an active skill replaced: recorded in its front matter, or the
// number below for files written before that was recorded. 0 means none.
const replacedVersion = (meta, version) => meta?.previous ?? version - 1;

// Reverts the change that produced `version`: restores the version it
// replaced, or (for a skill learned from scratch) moves it out of the skill
// list into history. Refuses when the skill changed since that notice.
export function undoSkillChange(name, version) {
  return changeSkill(name, (current) => undoVersion(name, version, current));
}

export async function undoReplySkill(name, version, revision) {
  return changeSkill(name, current => {
    if (!revision || !skillMatches(current, { version, revision })) throw new Error("This skill changed after the reply. Review its history instead.");
    return undoVersion(name, version, current);
  }, { asyncWrite: true });
}

function undoVersion(name, version, current) {
  if (!current) throw new Error(`No skill named ${name}.`);
  name = current.name;
  if (!current.meta) throw new Error(`Gizmo has not changed ${name}. There is nothing to undo.`);
  const currentVersion = current.meta.version;
  if (Number.isInteger(version) && version !== currentVersion) throw new Error(`${name} changed since then (now version ${currentVersion}). Use its history instead.`);
  const previousVersion = replacedVersion(current.meta, currentVersion);
  if (previousVersion >= 1 && !existsSync(historyPath(name, previousVersion))) {
    throw new Error(`Version ${previousVersion} of ${name} is not in history. The current skill was kept.`);
  }
  const raw = previousVersion >= 1 ? readKeptSkill(historyPath(name, previousVersion)) : null;
  const copies = mergeUndoCopies(current);
  keepInHistory(name, currentVersion, current.raw);
  // Restore originals before reverting the target. If a write fails the
  // merged procedure stays callable and the owner can safely retry Undo.
  for (const copy of copies) restoreArchivedSkill(copy.id, copy);
  if (raw !== null) {
    const previous = parseLearnedSkill(raw);
    // A hand edit can be kept under a free number. Restore that number,
    // preserving the original predecessor and the skill's current counters.
    const text = previous.meta ? formatFrontMatter({ ...statsOf(current.meta), version: previousVersion,
      previous: replacedVersion(previous.meta, previous.meta.version) }, raw) + previous.body : raw;
    return { action: "restored", name, version: previousVersion, text };
  }
  removeSkillFile(current.path);
  return { action: "removed", name, version: currentVersion };
}

const statsOf = (meta) => (meta ? { uses: meta.uses, successes: meta.successes, failures: meta.failures, last_used: meta.last_used,
  recent_successes: meta.recent_successes || undefined } : {});

// Restores an earlier version's text as a new version.
export function restoreSkillVersion(name, version) {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error("Invalid version.");
  return changeSkill(name, (current) => restoreVersion(name, version, current));
}

function restoreVersion(name, version, current) {
  name = current?.name ?? name;
  const path = historyPath(name, version);
  if (!existsSync(path)) throw new Error(`Version ${version} of ${name} is not in history.`);
  const raw = readKeptSkill(path);
  const old = parseLearnedSkill(raw);
  const previous = current ? keepInHistory(name, current.meta?.version ?? 1, current.raw) : 0;
  const meta = { ...statsOf(current?.meta ?? old.meta), updated: now(), version: nextVersion(name), previous };
  const header = old.meta ? formatFrontMatter(meta, raw) : formatSkillHeader({ origin: "personal", created: now(),
    description: current?.meta?.description ?? "", uses: 0, successes: 0, failures: 0, ...meta });
  return { action: "restored", name, version: meta.version, from: version, text: header + old.body };
}

function readVersions(name) {
  return directoryNames(historyDir(name)).map(file => Number(/^([1-9]\d*)\.md$/.exec(file)?.[1]))
    .filter(Number.isSafeInteger).sort((a, b) => b - a);
}

export function historyVersions(name) {
  try { return readVersions(name); } catch { return []; }
}

// The text a version is compared with: the version it replaced when that is
// recorded and still in history, otherwise the next lower one.
function textBefore(entries, index, texts) {
  const { previous } = entries[index];
  if (previous === 0) return "";
  return texts.get(previous) ?? entries[index + 1]?.text ?? "";
}

// Every version, newest first, each with a diff against the one it replaced.
export function skillHistory(name) {
  const current = readSkillFile(name);
  name = current?.name ?? name;
  const entries = [];
  const entry = (version, parsed, isCurrent) => ({ version, current: isCurrent, updated: parsed.meta?.updated ?? "", text: parsed.body, previous: parsed.meta?.previous ?? null });
  const currentVersion = current && (current.meta?.version ?? 1);
  if (current) entries.push(entry(currentVersion, current, true));
  for (const version of historyVersions(name)) {
    if (version === currentVersion) continue;
    try {
      entries.push(entry(version, parseLearnedSkill(readKeptSkill(historyPath(name, version))), false));
    } catch { /* A missing or linked file does not hide the rest of the history. */ }
  }
  entries.sort((a, b) => b.version - a.version);
  const texts = new Map(entries.map(item => [item.version, item.text]));
  return entries.map((item, index) => ({ ...item, diff: lineDiff(textBefore(entries, index, texts), item.text) }));
}

// An archived copy is addressed by its file name without ".md": the skill's
// name, or "<name>.<number>" when a skill of that name was already archived
// (numbers from 2; copies made by earlier versions carry a timestamp there).
export const ARCHIVED_SKILL_ID = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:\.(\d{1,16}))?$/;
const archiveDir = () => join(botKnowledge().skills, ".archive");
const archivePath = (id) => knowledgeFile(join(archiveDir(), `${id}.md`));

function freeArchiveId(name) {
  if (!existsSync(archivePath(name))) return name;
  for (let copy = 2; ; copy++) if (!existsSync(archivePath(`${name}.${copy}`))) return `${name}.${copy}`;
}

// Moves a skill out of the active list. Never deletes it, and never replaces
// a skill archived earlier under the same name.
export function archiveSkill(name, { when } = {}) {
  return changeSkill(name, (current) => {
    if (when && !when(current)) return { action: "skipped", name };
    return moveToArchive(name, current);
  });
}

function moveToArchive(name, current) {
  if (!current) throw new Error(`No skill named ${name}.`);
  name = current.name;
  mkdirSync(knowledgeDirectory(archiveDir()), { recursive: true, mode: 0o700 });
  const archivedAs = freeArchiveId(name);
  // Reserve this version before moving the active file. An old Undo notice
  // must never match a new skill that reuses the same name.
  keepInHistory(name, current.meta?.version ?? 1, current.raw);
  renameSync(current.path, archivePath(archivedAs));
  // The copies kept of the active file go with it: the archive holds the skill.
  removeSkillFile(current.path);
  return { action: "archived", name, archivedAs };
}

// Every archived copy: id addresses it (see ARCHIVED_SKILL_ID), name is the
// skill it restores to.
export function listArchivedSkills() {
  let files;
  try { files = readdirSync(knowledgeDirectory(archiveDir())); } catch { return []; }
  const copies = [];
  for (const file of files) {
    const id = file.slice(0, -3);
    const name = file.endsWith(".md") && ARCHIVED_SKILL_ID.exec(id)?.[1];
    if (!name) continue;
    try {
      const { meta } = parseLearnedSkill(readKeptSkill(archivePath(id)));
      copies.push({ id, name, description: meta?.description ?? "", meta });
    } catch { /* Skip this missing or linked copy only. */ }
  }
  return copies;
}

// Brings an archived copy back under its skill name.
export function restoreArchivedSkill(id, expected) {
  const name = typeof id === "string" ? ARCHIVED_SKILL_ID.exec(id)?.[1] : null;
  if (!name) throw new Error("Invalid skill name.");
  return changeSkill(name, (current) => {
    if (!existsSync(archivePath(id))) throw new Error(`${id} is not archived.`);
    if (current) throw new Error(`A skill named ${name} is active; rename or archive it first.`);
    const path = archivePath(id);
    // Match the store's handling of a byte-order mark on the active file.
    const raw = readKeptSkill(path).replace(/^\uFEFF/, "");
    if (expected && fileRevision(raw) !== expected.digest) throw new Error(`The archived copy of ${name} has changed.`);
    const { meta, body } = parseLearnedSkill(raw);
    if (meta?.origin === "learned") {
      // Restoring starts a fresh inactivity period without inventing a use
      // or changing the version, source, procedure or unknown header fields.
      return { action: "unarchived", name, original: { path, raw }, text: formatFrontMatter({ updated: now() }, raw) + body };
    }
    renameSync(path, skillPath(name));
    return { action: "unarchived", name };
  });
}

// The receipt belongs to one target version, under the same lock as its
// history. Older readers see only the numbered Markdown files. Store ids
// and revisions, never a second copy of a procedure in the learning queue.
const mergeReceipt = (name, version) => libraryStore({
  name: "skill-merge", path: join(historyDir(name), `${version}.merge.json`),
  parse: jsonObjectParser("Invalid skill merge record."), empty: () => null,
});

// Once the target is saved, a busy or changed original stays active and is
// reported to the owner. Only successful moves belong to this version's Undo.
export function saveSkillMerge({ into, from, skill, expected }, sessionId, text) {
  const body = checkSkillText(text ?? renderSkillBody({ ...skill, name: into }));
  const copies = [], unconfirmed = [];
  let undoMissing = false;
  const saved = changeSkill(into, current => {
    if (!matchesCuratedSkill(current, expected[into]) ||
        from.some(name => !matchesCuratedSkill(readSkillFile(name), expected[name]))) {
      throw Object.assign(new Error("A skill changed during the merge."), { code: "ESTALESKILL" });
    }
    return nextSkill(current, { name: into, description: skill.description, body, sessionId, mode: "update", expected: expected[into] });
  }, { onSaved(result, raw) {
    for (const name of from) {
      let digest;
      try {
        const moved = archiveSkill(name, { when: file => {
          if (!matchesCuratedSkill(file, expected[name])) return false;
          digest = fileRevision(file.raw);
          return true;
        } });
        if (moved.action === "archived") {
          copies.push({ name, id: moved.archivedAs, digest, revision: expected[name].revision });
          continue;
        }
      } catch { /* report the original below */ }
      unconfirmed.push(name);
    }
    if (copies.length) {
      try {
        const revision = skillRevision(parseLearnedSkill(raw));
        mergeReceipt(into, result.version).update(previous => ({ ...previous, revision, copies }));
      } catch { undoMissing = true; }
    }
  } });
  return { ...saved, archived: copies.map(copy => copy.name), unconfirmed, undoMissing };
}

function mergeUndoCopies(current) {
  const receipt = mergeReceipt(current.name, current.meta.version).read();
  if (!receipt) return [];
  if (!canCurateSkill(current) || skillRevision(current) !== receipt.revision || !Array.isArray(receipt.copies)) {
    throw new Error(`${current.name} changed since the merge. Check its history and archived skills.`);
  }
  // Preflight the entire set. A name or archive id may have been reused
  // since approval, or the owner may already have restored an original.
  return receipt.copies.filter(copy => {
    const name = typeof copy?.id === "string" && ARCHIVED_SKILL_ID.exec(copy.id)?.[1];
    if (!name || name !== copy.name || name.toLowerCase() === current.name.toLowerCase()) throw new Error("Invalid skill merge record.");
    const active = readSkillFile(name);
    const path = archivePath(copy.id);
    if (!existsSync(path) && canCurateSkill(active) && skillRevision(active) === copy.revision) return false;
    if (active || !existsSync(path) || fileRevision(readKeptSkill(path).replace(/^\uFEFF/, "")) !== copy.digest) {
      throw new Error(`Cannot restore ${name} from this merge. Check the active and archived copies first.`);
    }
    return true;
  });
}

// Usage counts of built-in and hand-written skills, on the store layer: a
// damaged file is set aside and its last good copy put back.
const parseStats = jsonObjectParser("Not a skill statistics file.");
const statsStore = () => libraryStore({ name: "skill-stats", path: join(botKnowledge().learning, "skill-stats.json"),
  parse: parseStats, format: (value) => JSON.stringify(value), empty: () => ({}) });

// One read serves the Skills page. Learned skills already carry counters
// in the metadata the page loaded alongside their text.
export function skillUseCounts() {
  try { return statsStore().read(); } catch { return {}; }
}

// Counts one use of a skill. Learned and learning-updated skills keep their
// counts in their own front matter; built-in and hand-written skills in
// ~/.edith/learning/skill-stats.json, so their files are never rewritten.
export function recordSkillUse(name, success, { replyId, correct } = {}) {
  const timestamp = now();
  // A short, bounded receipt for a successful use. Consume it under the
  // same lock as the counters. Reopening an older save or correcting the
  // same result twice cannot turn a different success into a failure.
  function count(stats) {
    const marks = String(stats.recent_successes ?? "").split(",").filter(value => /^[0-9a-f]{16}$/.test(value));
    const mark = (correct || replyId) && fileRevision(String(correct || replyId)).slice(0, 16);
    if (correct) {
      if (!marks.includes(mark) || !(stats.successes > 0)) return null;
      marks.splice(marks.indexOf(mark), 1);
      stats.successes--;
    } else {
      stats.uses = (stats.uses | 0) + 1;
      stats.last_used = timestamp;
      if (success === true) {
        stats.successes = (stats.successes | 0) + 1;
        if (mark) marks.push(mark);
      }
    }
    if (success === false) stats.failures = (stats.failures | 0) + 1;
    if (marks.length) stats.recent_successes = marks.slice(-12).join(",");
    else delete stats.recent_successes;
    return stats;
  }
  const current = SKILL_FILE_NAME.test(String(name)) ? readSkillFile(name) : null;
  name = current?.name ?? name;
  if (current?.meta) {
    // Counted under the file's lock: a chat and a scheduled run using the
    // skill at once both count, and neither writes over an edit made meanwhile.
    let meta = null;
    skillFile(current.path).update((raw) => {
      if (activeFile(name)?.path !== current.path) return undefined;
      const skill = raw === null ? null : parseLearnedSkill(raw);
      if (!skill?.meta) return undefined;
      meta = count({ ...skill.meta });
      if (!meta) return undefined;
      return formatFrontMatter(statsOf(meta), raw) + skill.body;
    });
    if (meta || correct) return meta;
  }
  let entry;
  statsStore().update((stored) => {
    const stats = { ...stored };
    entry = Object.hasOwn(stats, name) && stats[name] && typeof stats[name] === "object" ? { ...stats[name] } : { uses: 0, successes: 0, failures: 0 };
    entry = count(entry);
    if (!entry) return undefined;
    stats[name] = entry;
    const names = Object.keys(stats);
    if (names.length > 500) for (const old of names.slice(0, names.length - 500)) delete stats[old];
    return stats;
  });
  return entry;
}

// When a skill last changed or was used, for the curator's unused check.
export function lastActivity(meta, path) {
  const dates = [meta?.last_used, meta?.updated, meta?.created].map((value) => Date.parse(value ?? "")).filter(Number.isFinite);
  if (dates.length) return Math.max(...dates);
  try { return statSync(path).mtimeMs; } catch { return Date.now(); }
}
