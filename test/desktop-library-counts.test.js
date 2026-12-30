import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, spyOnFs } from "./helpers/fixture-home.js";

fixtureHome("desktop-library-counts");
const { MEMORY_DIR, SKILLS_DIR } = await import("../src/constants.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const data = await import("../src/desktop/data.js");

test("a cold Welcome count leaves the host free and policy needs no library scan", async t => {
  for (const directory of [MEMORY_DIR, SKILLS_DIR]) mkdirSync(directory, { recursive: true });
  for (let i = 0; i < 100; i++) writeFileSync(join(MEMORY_DIR, `item-${i}.md`), "A saved fact.");
  for (let i = 0; i < 25; i++) writeFileSync(join(SKILLS_DIR, `steps-${i}.md`), "A personal workflow.");
  writeFileSync(join(MEMORY_DIR, "latest.md"), "---\nreplaces: item-0\n---\nA newer fact.");
  writeFileSync(join(SKILLS_DIR, "ask_bot.md"), "A duplicate of a built-in skill.");
  writeFileSync(join(SKILLS_DIR, "invalid.md"), "A skill with a control character.\u0001");

  const { spy, restore } = spyOnFs(t, "readdirSync");
  t.after(restore);
  const policy = { managed: true, disabledTools: ["run_shell"] };
  assert.deepEqual(data.overviewView(policy), { policy });
  assert.deepEqual(data.overviewView({ managed: false }), {});
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 1);
  t.after(() => clearTimeout(timer));
  const counts = await data.libraryCounts();
  assert.ok(ticked, "the timer fired before the cold count completed");
  assert.deepEqual(counts, { memories: 100, personalSkills: 25 });
  assert.equal(spy.mock.calls.some(({ arguments: [path] }) => [MEMORY_DIR, SKILLS_DIR].includes(path)), false,
    "neither the policy nor the counts list files on the host thread");

  // Refresh the warm worker from a specialist's context. Only Gizmo's brief uses these counts.
  writeFileSync(join(MEMORY_DIR, "additional.md"), "An additional fact.");
  writeFileSync(join(SKILLS_DIR, "additional.txt"), "An additional workflow.");
  assert.deepEqual(await withBotKnowledge("abcd1234", () => data.libraryCounts()), { memories: 101, personalSkills: 26 });
});
