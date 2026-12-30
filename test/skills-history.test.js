import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs, { linkSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

// Modules that read ~/.edith load after HOME points at a fixture.
fixtureHome("skills-history");

const { CONFIG_DIR, SKILLS_DIR } = await import("../src/constants.js");
const { saveLearnedSkill, readSkillFile, undoSkillChange, restoreSkillVersion, skillHistory, historyVersions, archiveSkill,
  listArchivedSkills, restoreArchivedSkill, recordSkillUse, HISTORY_DIR, ARCHIVE_DIR } = await import("../src/learning/skill-store.js");
const { parseLearnedSkill, formatLearnedSkill } = await import("../src/learning/skill-file.js");
const { editSkill, skillSource } = await import("../src/learning/skill-edit.js");
const { readUserSkillFiles } = await import("../src/extensions.js");
const { learningView, unarchiveFromDesktop } = await import("../src/desktop/learning-data.js");

beforeEach(() => {
  removeTreeSync(CONFIG_DIR);
  mkdirSync(SKILLS_DIR, { recursive: true });
});

const skill = (steps, name = "demo") => ({ name, description: "A demonstration procedure.", steps });
const create = (steps, name) => saveLearnedSkill({ skill: skill(steps, name), mode: "create" });
const update = (steps, name) => saveLearnedSkill({ skill: skill(steps, name), mode: "update" });
const historyText = (name, version) => readFileSync(join(HISTORY_DIR, name, `${version}.md`), "utf8");
// Every text the store still holds for a skill: its active file and its history.
function keptTexts(name) {
  const texts = historyVersions(name).map((version) => historyText(name, version));
  const active = readSkillFile(name);
  return [...texts, active?.raw ?? ""].join("\n=====\n");
}

// Another writer completes just before this process acquires the file lock.
function beforeNextSave(t, change) {
  const lock = join(SKILLS_DIR, "demo.md.lock");
  const write = fs.writeFileSync;
  let pending = true;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (pending && path === lock) { pending = false; change(); }
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

for (const change of ["off", "suggest"]) {
  test(`an inferred skill edit checks ${change} under lock before writing history (#1346)`, async t => {
    const { applyProposal } = await import("../src/learning/apply.js");
    const { readUserSkills } = await import("../src/extensions.js");
    create("1. original");
    let mode = "auto";
    beforeNextSave(t, () => { mode = change; });
    const result = applyProposal({ action: "update_skill", skill: skill("1. new procedure") }, {
      mode, readMode: () => mode, skills: readUserSkills(), seenSkills: ["demo"],
    });
    assert.equal(result.status, change === "off" ? "skipped" : "queued");
    assert.equal(readSkillFile("demo").meta.version, 1);
    assert.match(readSkillFile("demo").body, /original/);
    assert.deepEqual(historyVersions("demo"), []);
    assert.equal(learningView().suggestions.length, change === "off" ? 0 : 1);
  });
}

test("two overlapping skill saves keep both texts and allocate distinct versions", (t) => {
  create("1. original");
  beforeNextSave(t, () => update("1. from the other window"));
  assert.equal(update("1. from here").version, 3);
  assert.match(readSkillFile("demo").body, /from here/);
  assert.match(historyText("demo", 2), /other window/);
  assert.match(historyText("demo", 1), /original/);
});

test("an undo overtaken by an edit checks the notice's version again under the lock", (t) => {
  create("1. original");
  update("1. second");
  beforeNextSave(t, () => update("1. newer edit"));
  assert.throws(() => undoSkillChange("demo", 2), /changed since/);
  assert.match(readSkillFile("demo").body, /newer edit/);
  assert.match(historyText("demo", 2), /second/);
});

test("a merge checks the other original again when the target becomes writable (#1364)", async (t) => {
  const { applyMerge } = await import("../src/learning/apply.js");
  const { curationSnapshot } = await import("../src/learning/skill-store.js");
  create("1. original");
  create("1. alternate", "alternate");
  const expected = Object.fromEntries(["demo", "alternate"].map(name => [name, curationSnapshot(readSkillFile(name))]));
  beforeNextSave(t, () => update("1. more recent correction", "alternate"));
  const result = applyMerge({ into: "demo", from: ["alternate"], skill: skill("1. Combined."), expected });
  assert.deepEqual(result.reasons, ["stale"]);
  assert.match(readSkillFile("alternate").body, /recent correction/);
  assert.match(readSkillFile("demo").body, /original/);
  assert.deepEqual(historyVersions("demo"), []);
  assert.deepEqual(listArchivedSkills(), []);
});

test("an edit checks its expected version again when the skill becomes writable", (t) => {
  create("1. original");
  beforeNextSave(t, () => update("1. saved in a second window"));
  const text = readSkillFile("demo").body.replace("1. original", "1. Read the latest report.");
  assert.throws(() => editSkill({ name: "demo", text, version: 1 }), (error) => error.reasons?.includes("stale"));
  assert.equal(readSkillFile("demo").meta.version, 2);
  assert.match(readSkillFile("demo").body, /second window/);
});

test("an automatic update rechecks the reviewed description under the skill lock", async t => {
  const { applyProposal } = await import("../src/learning/apply.js");
  create("1. original");
  const review = { mode: "auto", skills: readUserSkillFiles().skills, seenSkills: ["demo"] };
  const { path, raw } = readSkillFile("demo");
  const edited = raw.replace(/^description: .*/m, "description: A last-minute correction.");
  beforeNextSave(t, () => writeFileSync(path, edited));
  const result = applyProposal({ action: "update_skill", skill: skill("1. updated") }, review);
  assert.equal(result.status, "queued");
  assert.equal(readFileSync(path, "utf8"), edited);
  assert.deepEqual(historyVersions("demo"), []);
});

test("/learn cannot overwrite a correction saved while the file was busy", async (t) => {
  const { saveSourceSkill } = await import("../src/learning/from-source.js");
  create("1. original");
  beforeNextSave(t, () => update("1. newer correction"));
  const result = saveSourceSkill({ name: "demo", content: "# Demo\n\nRead the checklist.\n" }, { source: "checklist.md" });
  assert.match(result.error, /changed since it was read/);
  assert.match(readSkillFile("demo").body, /newer correction/);
  assert.deepEqual(historyVersions("demo"), [1]);
});

test("a failed conversion to Markdown leaves the original text file active", (t) => {
  const original = join(SKILLS_DIR, "demo.txt");
  writeFileSync(original, "Keep my procedure.");
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(SKILLS_DIR, "demo.md")) throw new Error("cannot write the replacement");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => update("1. revised"), /cannot write the replacement/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(original, "utf8"), "Keep my procedure.");
  assert.equal(readSkillFile("demo").path, original);
});

test("a conflicting text file arriving at the Markdown lock stops Archive before it writes history", t => {
  const markdown = join(SKILLS_DIR, "demo.md");
  const duplicate = join(SKILLS_DIR, "demo.txt");
  const original = "# Keep this procedure\n\nRead the roster.\n";
  writeFileSync(markdown, original);
  beforeNextSave(t, () => writeFileSync(duplicate, "Different steps."));
  assert.throws(() => archiveSkill("demo"), /conflict/i);
  assert.equal(readFileSync(markdown, "utf8"), original);
  assert.equal(readFileSync(duplicate, "utf8"), "Different steps.");
  assert.deepEqual(historyVersions("demo"), []);
  assert.deepEqual(listArchivedSkills(), []);
  fs.renameSync(duplicate, join(SKILLS_DIR, "other.txt"));
  archiveSkill("demo");
  assert.equal(readSkillFile("demo"), null);
  restoreArchivedSkill("demo");
  assert.equal(readSkillFile("demo").raw, original);
});

test("case and extension collisions block the editor, usage and restore until the names are unique", () => {
  create("1. Retain the archived version.");
  archiveSkill("demo");
  const markdown = join(SKILLS_DIR, "Demo.MD");
  const text = join(SKILLS_DIR, "DEMO.Txt");
  writeFileSync(markdown, "My Markdown steps.");
  assert.equal(readUserSkillFiles().skills[0].content, skillSource("demo").text);
  writeFileSync(text, "My other steps.");
  const { skills, failures } = readUserSkillFiles();
  assert.deepEqual(skills, []);
  assert.deepEqual(failures.map(item => item.filename).sort(), ["DEMO.Txt", "Demo.MD"]);
  assert.ok(failures.every(item => /conflict.*rename/i.test(item.error)));
  assert.deepEqual(learningView().skillWarnings.map(item => item.file).sort(), ["DEMO.Txt", "Demo.MD"]);
  for (const operation of [() => skillSource("demo"), () => editSkill({ name: "Demo", text: "Revised." }),
    () => create("1. New"), () => recordSkillUse("DEMO", true), () => archiveSkill("demo"), () => restoreArchivedSkill("demo")]) {
    assert.throws(operation, /conflict/i);
  }
  assert.equal(readFileSync(markdown, "utf8"), "My Markdown steps.");
  assert.equal(readFileSync(text, "utf8"), "My other steps.");
  assert.deepEqual(historyVersions("demo"), [1]);
  fs.renameSync(text, join(SKILLS_DIR, "different.txt"));
  assert.throws(() => restoreArchivedSkill("demo"), /is active/);
  editSkill({ name: "demo", text: "Revised." });
  assert.equal(readSkillFile("DEMO").path, markdown);
  assert.equal(skillSource("Demo").text, "Revised.\n");
  assert.equal(readUserSkillFiles().skills.find(item => item.name === "Demo").content, "Revised.\n");
  assert.ok(skillHistory("Demo").some(entry => !entry.current && entry.text === "My Markdown steps."));
});

test("case-only duplicates are also conflicts on filesystems that can hold both", t => {
  const other = join(SKILLS_DIR, "Demo.md");
  create("1. original");
  if (existsSync(other)) return t.skip("This volume already treats the names as identical.");
  writeFileSync(other, "Different.");
  assert.deepEqual(readUserSkillFiles().skills, []);
  assert.throws(() => update("1. changed"), /conflict/i);
  assert.deepEqual(historyVersions("demo"), []);
});

test("an upper-case text extension converts once and keeps the original name and history", () => {
  const path = join(SKILLS_DIR, "Demo.TXT");
  writeFileSync(path, "Read the original.");
  assert.equal(readSkillFile("demo").path, path);
  editSkill({ name: "demo", text: "Read the new copy." });
  assert.equal(existsSync(path), false);
  assert.deepEqual(readUserSkillFiles().skills.map(file => file.filename), ["Demo.md"]);
  assert.equal(undoSkillChange("DEMO", 2).action, "restored");
  assert.equal(readSkillFile("demo").raw, "Read the original.");
});

test("an old Undo cannot remove a new skill that reused the name with different capitalization", () => {
  const original = create("1. original", "Demo");
  archiveSkill("Demo");
  const replacement = create("1. replacement", "demo");
  assert.throws(() => undoSkillChange("Demo", original.version), /changed since/);
  assert.ok(replacement.version > original.version);
  assert.match(readSkillFile("demo").body, /replacement/);
});

// --- #41: version numbers after an undo ------------------------------------------------------

test("updates after an undo take new version numbers, so the undone version stays in history", () => {
  create("1. first");
  update("1. second");
  update("1. third");
  assert.equal(undoSkillChange("demo", 3).version, 2);

  const fourth = update("1. fourth");
  assert.equal(fourth.version, 4, "version 3 is taken by the undone text");
  assert.equal(fourth.previousVersion, 2);
  const fifth = update("1. fifth");
  assert.equal(fifth.version, 5);

  assert.match(historyText("demo", 3), /1\. third/, "the undone version is still there");
  for (const text of ["first", "second", "third", "fourth", "fifth"]) assert.match(keptTexts("demo"), new RegExp(`1\\. ${text}`));
  assert.deepEqual(skillHistory("demo").map((entry) => entry.version), [5, 4, 3, 2, 1]);
});

test("undo leaves a hand-written skill alone until Gizmo actually changes it", () => {
  for (const extension of ["md", "txt"]) {
    const name = "written-" + extension;
    const path = join(SKILLS_DIR, name + "." + extension);
    const original = "# My steps\n\nKeep the originals.\n";
    writeFileSync(path, original);
    assert.throws(() => undoSkillChange(name), /nothing to undo/i);
    assert.equal(readFileSync(path, "utf8"), original);
    assert.equal(existsSync(join(HISTORY_DIR, name)), false);
    update("1. another way", name);
    assert.equal(undoSkillChange(name, 2).version, 1);
    assert.equal(readSkillFile(name).raw, original);
    assert.throws(() => undoSkillChange(name), /nothing to undo/i);
    assert.equal(readSkillFile(name).raw, original);
  }
});

test("a missing predecessor does not turn undo into removing the current skill", () => {
  create("1. original");
  update("1. keep this");
  const current = readSkillFile("demo");
  rmSync(join(HISTORY_DIR, "demo", "1.md"));
  assert.throws(() => undoSkillChange("demo", 2), /version 1.*not in history/i);
  assert.equal(readSkillFile("demo").raw, current.raw);
  assert.deepEqual(historyVersions("demo"), []);
});

test("an empty history copy cannot replace the active procedure or its backup", () => {
  create("1. first");
  update("1. keep this");
  const current = readSkillFile("demo");
  writeFileSync(join(HISTORY_DIR, "demo", "1.md"), "");
  assert.throws(() => undoSkillChange("demo", 2), /empty|damaged/i);
  assert.throws(() => restoreSkillVersion("demo", 1), /empty|damaged/i);
  assert.equal(readFileSync(current.path, "utf8"), current.raw);
  assert.equal(readFileSync(current.path + ".bak", "utf8"), current.raw);
  assert.deepEqual(historyVersions("demo"), [1], "a refused undo did not add a history entry");
});

test("a failed history listing cannot make a writer reuse a version number", t => {
  create("1. first");
  const list = fs.readdirSync;
  const mock = t.mock.method(fs, "readdirSync", (path, ...args) => {
    if (path === join(HISTORY_DIR, "demo")) throw Object.assign(new Error("Listing failed"), { code: "EIO" });
    return list(path, ...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => update("1. second"), /Listing failed/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.match(readSkillFile("demo").body, /1\. first/);
  assert.equal(update("1. second").version, 2);
});

test("undo goes back to the version a change replaced, not to the number below it", () => {
  create("1. first");
  update("1. second");
  update("1. third");
  undoSkillChange("demo", 3);
  update("1. fourth");

  // Version 4 replaced version 2 (3 was undone before it was written).
  const history = skillHistory("demo");
  assert.match(history[0].diff, /^- 1\. second$/m, "the diff of version 4 is against version 2");
  assert.doesNotMatch(history[0].diff, /third/);
  const undone = undoSkillChange("demo", 4);
  assert.deepEqual({ action: undone.action, version: undone.version }, { action: "restored", version: 2 });
  assert.match(readSkillFile("demo").body, /1\. second/);
  assert.match(historyText("demo", 4), /1\. fourth/);
  // Undo again walks further back; nothing is overwritten on the way.
  assert.equal(undoSkillChange("demo", 2).version, 1);
  assert.match(readSkillFile("demo").body, /1\. first/);
  for (const text of ["first", "second", "third", "fourth"]) assert.match(keptTexts("demo"), new RegExp(`1\\. ${text}`));
});

test("a skill learned again under an undone skill's name keeps the undone text", () => {
  create("1. original");
  assert.equal(undoSkillChange("demo", 1).action, "removed");

  const again = create("1. learned again");
  assert.equal(again.version, 2, "version 1 is the undone skill");
  update("1. learned again, improved");
  update("1. improved twice");
  assert.match(historyText("demo", 1), /1\. original/);
  for (const text of ["original", "learned again", "learned again, improved", "improved twice"]) assert.match(keptTexts("demo"), new RegExp(`1\\. ${text}\\n`));

  // Undoing back to the second creation and past it removes the skill: it does
  // not bring back the unrelated skill that had the name before.
  undoSkillChange("demo", 4);
  undoSkillChange("demo", 3);
  assert.equal(readSkillFile("demo").meta.version, 2);
  assert.equal(undoSkillChange("demo", 2).action, "removed");
  assert.equal(readSkillFile("demo"), null);
  assert.match(historyText("demo", 2), /1\. learned again\n/);
});

test("a history file is never written over, even when the active file was edited by hand", () => {
  create("1. first");
  update("1. second");
  update("1. third");
  undoSkillChange("demo", 3);
  // The user edits the restored version 2 in an editor: same number, new text.
  const path = join(SKILLS_DIR, "demo.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("1. second", "1. second, edited by hand"));

  const next = update("1. fourth");
  assert.match(historyText("demo", 2), /1\. second\n/, "the stored version 2 is untouched");
  assert.equal(next.previousVersion, 4, "the hand-edited text is kept under a free number");
  assert.equal(next.version, 5);
  assert.match(historyText("demo", 4), /second, edited by hand/);
  assert.equal(undoSkillChange("demo", 5).version, 4);
  assert.match(readSkillFile("demo").body, /second, edited by hand/);
  assert.equal(readSkillFile("demo").meta.version, 4);
  assert.match(skillHistory("demo").find(item => item.version === 2).text, /1\. second\n/);
  assert.throws(() => undoSkillChange("demo", 2), /changed since then/);
  assert.equal(undoSkillChange("demo", 4).version, 1);
});

test("undo preserves a source and display fields added by hand after an earlier undo", () => {
  create("1. first");
  update("1. second");
  undoSkillChange("demo", 2);
  const { path, raw } = readSkillFile("demo");
  writeFileSync(path, raw.replace("origin: learned", "origin: learned\nsource: Checklist.md\ntitle: Checklist\nsummary: My steps"));
  const revision = update("1. revised");
  undoSkillChange("demo", revision.version);
  const { meta } = readSkillFile("demo");
  assert.deepEqual([meta.source, meta.title, meta.summary], ["Checklist.md", "Checklist", "My steps"]);
});

test("undo also keeps hand edits to fields written by a newer release", () => {
  create("1. first");
  update("1. second");
  undoSkillChange("demo", 2);
  const { path, raw } = readSkillFile("demo");
  writeFileSync(path, raw.replace("origin: learned", "origin: learned\nfuture_field: newer value"));
  const revision = update("1. revised");
  undoSkillChange("demo", revision.version);
  assert.match(readSkillFile("demo").raw, /future_field: newer value/);
});

test("skills written before versions recorded what they replaced still undo to the version below", () => {
  const meta = { origin: "learned", description: "A demonstration procedure.", learned_from: "", created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-02T00:00:00.000Z", uses: 3, successes: 2, failures: 1, last_used: "" };
  const legacy = (version, steps) => formatLearnedSkill({ ...meta, version }, `# Demo\n\n${steps}\n`).replace(/^previous:.*\n/m, "");
  mkdirSync(join(HISTORY_DIR, "demo"), { recursive: true });
  writeFileSync(join(HISTORY_DIR, "demo", "1.md"), legacy(1, "1. first"));
  writeFileSync(join(SKILLS_DIR, "demo.md"), legacy(2, "1. second"));
  assert.equal(parseLearnedSkill(legacy(2, "x")).meta.previous, null);

  // Counting a use rewrites the file; it must not invent a predecessor.
  recordSkillUse("demo", true);
  assert.equal(readSkillFile("demo").meta.previous, null);
  assert.equal(undoSkillChange("demo", 2).version, 1);
  assert.match(readSkillFile("demo").body, /1\. first/);
  assert.equal(readSkillFile("demo").meta.uses, 4);
});

test("usage, edits, undo and restore carry newer header fields without changing the original procedure", () => {
  const path = join(SKILLS_DIR, "demo.md");
  const body = "    Keep the indentation.\r\n\r\nAnd this last line.";
  const extra = "future_field: retained";
  writeFileSync(path, "---\r\norigin: learned\r\nversion: 1\r\n" + extra + "\r\n---\r\n" + body);
  recordSkillUse("demo", true);
  assert.equal(readSkillFile("demo").body, body);
  assert.match(readSkillFile("demo").raw, /future_field: retained/);
  update("1. revised");
  assert.match(readSkillFile("demo").raw, /future_field: retained/);
  undoSkillChange("demo", 2);
  assert.equal(readSkillFile("demo").body, body);
  assert.match(readSkillFile("demo").raw, /future_field: retained/);
  restoreSkillVersion("demo", 2);
  assert.match(readSkillFile("demo").raw, /future_field: retained/);
  assert.doesNotMatch(readSkillFile("demo").body, /future_field/);
});

test("a closing header line with trailing spaces still separates metadata from the procedure", () => {
  const raw = "---\r\norigin: learned\r\nversion: 3\r\n---  \r\n# Example\r\n";
  assert.equal(parseLearnedSkill(raw).meta?.version, 3);
  assert.equal(parseLearnedSkill(raw).body, "# Example\r\n");
});

test("restoring a hand-written procedure keeps the indentation of its first code block", () => {
  const original = "    Keep this as code.\n    And this.";
  writeFileSync(join(SKILLS_DIR, "demo.md"), original);
  update("1. changed");
  restoreSkillVersion("demo", 1);
  assert.equal(readSkillFile("demo").body, original);
  assert.equal(readSkillFile("demo").meta.origin, "personal");
});

test("restoring a version records what it replaced and never writes over history", () => {
  create("1. first");
  update("1. second");
  undoSkillChange("demo", 2);
  const restored = restoreSkillVersion("demo", 2);
  assert.equal(restored.version, 3);
  assert.equal(readSkillFile("demo").meta.previous, 1);
  assert.equal(undoSkillChange("demo", 3).version, 1);
  assert.deepEqual(readdirSync(join(HISTORY_DIR, "demo")).sort(), ["1.md", "2.md", "3.md"]);
  assert.match(historyText("demo", 2), /1\. second/);
});

// --- #42: more than one archived skill with the same name -----------------------------------

test("Undo from an archived skill cannot remove a new skill of the same name", () => {
  for (const name of ["original", "revised"]) {
    const first = create("1. First procedure", name);
    const archived = name === "revised" ? update("1. Revised procedure", name) : first;
    archiveSkill(name);
    const replacement = create("1. Different procedure", name);
    assert.throws(() => undoSkillChange(name, archived.version), /changed since then/);
    assert.ok(replacement.version > archived.version);
    assert.match(readSkillFile(name).body, /Different procedure/);
    assert.equal(undoSkillChange(name, replacement.version).action, "removed");
    restoreArchivedSkill(name);
    assert.equal(readSkillFile(name).meta.version, archived.version);
  }
});

test("a second archived skill with the same name is listed and can be restored", () => {
  create("1. the first demo");
  archiveSkill("demo");
  create("1. the second demo");
  const second = archiveSkill("demo");
  assert.equal(second.name, "demo");
  assert.equal(second.archivedAs, "demo.2");

  const listed = listArchivedSkills();
  assert.deepEqual(listed.map((item) => item.id).sort(), ["demo", "demo.2"]);
  assert(listed.every((item) => item.name === "demo" && item.description === "A demonstration procedure."));
  // The Skills page lists both and restores either by the name it was given.
  assert.deepEqual(learningView().archived.map((item) => item.name).sort(), ["demo", "demo.2"]);

  assert.deepEqual(unarchiveFromDesktop("demo.2"), { action: "unarchived", name: "demo" });
  assert.match(readSkillFile("demo").body, /the second demo/);
  assert.throws(() => restoreArchivedSkill("demo"), /is active/);
  assert.equal(existsSync(join(ARCHIVE_DIR, "demo.md")), true, "the other copy stays archived");

  // Archiving again takes the free number instead of replacing a copy.
  assert.equal(archiveSkill("demo").archivedAs, "demo.2");
  create("1. the third demo");
  assert.equal(archiveSkill("demo").archivedAs, "demo.3");
  assert.equal(restoreArchivedSkill("demo").name, "demo");
  assert.match(readSkillFile("demo").body, /the first demo/);
  assert.equal(update("1. the first demo, revised").version, 4, "the other archived copies still own versions 2 and 3");
});

test("a failed restore leaves the original learned skill in the archive", t => {
  create("1. Keep this text.");
  archiveSkill("demo");
  const archived = join(ARCHIVE_DIR, "demo.md");
  const original = readFileSync(archived, "utf8");
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(SKILLS_DIR, "demo.md")) throw new Error("write failed");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => restoreArchivedSkill("demo"), /write failed/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(archived, "utf8"), original);
  assert.equal(readSkillFile("demo"), null);
  assert.equal(restoreArchivedSkill("demo").action, "unarchived");
});

test("a restore while an archive approval waits for the lock invalidates that approval", async t => {
  const { runCurator } = await import("../src/learning/curator.js");
  const { listSuggestions } = await import("../src/learning/state.js");
  const { approveSuggestion } = await import("../src/learning/apply.js");
  create("1. Keep this text.");
  const { path, raw } = readSkillFile("demo");
  const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
  writeFileSync(path, raw.replace(/^(created|updated): .*/gm, `$1: ${old}`));
  await runCurator({ skills: readUserSkillFiles().skills, mode: "suggest" });
  const [archive] = listSuggestions();
  beforeNextSave(t, () => {
    archiveSkill("demo");
    restoreArchivedSkill("demo");
  });
  assert.deepEqual(approveSuggestion(archive.id).reasons, ["stale"]);
  assert.match(readSkillFile("demo").body, /Keep this text/);
});

test("copies archived under the old timestamp names are listed and restorable", () => {
  mkdirSync(ARCHIVE_DIR, { recursive: true });
  writeFileSync(join(ARCHIVE_DIR, "demo.md"), "# Demo\n\nThe first.\n");
  writeFileSync(join(ARCHIVE_DIR, "demo.1767225600000.md"), "# Demo\n\nThe second.\n");
  writeFileSync(join(ARCHIVE_DIR, "not a skill.md"), "ignored");
  writeFileSync(join(ARCHIVE_DIR, "demo.draft.md"), "ignored");
  assert.deepEqual(listArchivedSkills().map((item) => item.id).sort(), ["demo", "demo.1767225600000"]);
  assert.equal(restoreArchivedSkill("demo.1767225600000").name, "demo");
  assert.equal(readFileSync(join(SKILLS_DIR, "demo.md"), "utf8"), "# Demo\n\nThe second.\n");
});

test("archive names that are not a skill name with an optional copy number are refused", () => {
  for (const id of ["../demo", "demo.", "demo.x", "demo.1.2", ".demo", "demo.md", "", 7]) {
    assert.throws(() => restoreArchivedSkill(id), /Invalid skill name/);
    assert.throws(() => unarchiveFromDesktop(id), /Invalid skill name/);
  }
  assert.throws(() => restoreArchivedSkill("demo.2"), /is not archived/);
});

test("one linked archive or history file cannot hide other valid copies", () => {
  create("1. saved");
  update("1. later");
  archiveSkill("demo");
  const other = join(CONFIG_DIR, "other.md");
  writeFileSync(other, "Unrelated text.");
  linkSync(other, join(ARCHIVE_DIR, "other.md"));
  linkSync(other, join(HISTORY_DIR, "demo", "3.md"));
  assert.deepEqual(listArchivedSkills().map(item => item.id), ["demo"]);
  assert.deepEqual(skillHistory("demo").map(item => item.version), [2, 1]);
  assert.throws(() => restoreArchivedSkill("other"), /regular library file/);
  assert.throws(() => restoreSkillVersion("demo", 3), /regular library file/);
});
