import test from "node:test";
import assert from "node:assert/strict";
import { renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

fixtureHome("extensions", { workspace: true });
const { ensureExtensionDirs } = await import("../src/config.js");
const { SKILLS_DIR, TOOLS_DIR } = await import("../src/constants.js");
const { readUserSkillFiles, loadCustomTools, customToolDefinitions, customToolLoadWarnings } = await import("../src/extensions.js");
ensureExtensionDirs();

test("Windows line endings load as newlines in a personal skill, and terminal controls still fail", () => {
  writeFileSync(join(SKILLS_DIR, "review.md"), "---\r\norigin: personal\r\n---\r\n# Review\r\n\r\nCheck the totals.\r\n");
  writeFileSync(join(SKILLS_DIR, "controls.txt"), "Do not display\x9b this text.\r\n");
  const { skills, failures } = readUserSkillFiles();
  assert.deepEqual(skills.map(skill => skill.content), ["# Review\n\nCheck the totals.\n"]);
  assert.deepEqual(failures.map(item => item.filename), ["controls.txt"]);
  assert.match(failures[0].error, /control codes/);
});

const moduleText = (value, name = "demo") =>
  `export default { name: ${JSON.stringify(name)}, description: "Test.", execute: () => ${JSON.stringify(value)} };`;

test("a replacement custom tool with the original timestamp and size loads exactly once", async () => {
  const file = join(TOOLS_DIR, "demo.mjs");
  const replacement = file + ".tmp";
  const time = new Date("2020-01-01T00:00:00Z");
  const load = async () => (await loadCustomTools()).find(tool => tool.name === "demo").execute;
  writeFileSync(file, moduleText("before"));
  utimesSync(file, time, time);
  const original = await load();
  assert.equal(original(), "before");
  assert.equal(await load(), original);
  writeFileSync(replacement, moduleText("second"));
  utimesSync(replacement, time, time);
  renameSync(replacement, file);
  const updated = await load();
  assert.equal(updated(), "second");
  assert.equal(await load(), updated);
});

test("an invalid custom module cannot hide other tools or leave an empty definition", async () => {
  writeFileSync(join(TOOLS_DIR, "a.mjs"), "await Promise.reject(null);");
  writeFileSync(join(TOOLS_DIR, "b.mjs"), 'await Promise.reject("private detail");');
  writeFileSync(join(TOOLS_DIR, "c.mjs"), 'export default "not a tool";');
  writeFileSync(join(TOOLS_DIR, "z.mjs"), moduleText("valid", "last_tool"));
  const tools = await loadCustomTools();
  const definitions = customToolDefinitions(tools);
  assert.ok(definitions.some(item => item?.function.name === "last_tool"));
  assert.ok(definitions.every(item => item?.function.name));
  assert.deepEqual(tools.filter(tool => tool.error).map(tool => tool.filename), ["a.mjs", "b.mjs", "c.mjs"]);
  assert.doesNotMatch(customToolLoadWarnings(tools).join(" "), /private detail/);
});
