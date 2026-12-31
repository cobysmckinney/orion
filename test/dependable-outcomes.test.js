// Everyday work that Gizmo used to end as Blocked or Partial although
// nothing was wrong: a search with no match, a file it wrote correctly, an
// edit done another way, and a question asked after a failed step.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { workspace } = agentFixture("dependable-outcomes");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { createTaskEvidence, openActions, taskOutcome, validTaskEvidence } = await import("../src/task-evidence.js");
const { checkWrittenFiles } = await import("../src/agent/written-files.js");
const { fileRevision } = await import("../src/file-writes.js");
const { bashReadOnlyProblem, onlyLooked } = await import("../src/read-only-commands.js");
const { callsWith, final } = await import("./helpers/model-replies.js");
mkdirSync(CONFIG_DIR, { recursive: true });
const posix = { skip: process.platform === "win32" && "bash commands" };

const change = (execute) => ({ name: "change", execute, definition: { type: "function", effect: "mutating",
  function: { name: "change", description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } });

async function start(t, replies, tools = []) {
  writeFileSync(CONFIG_PATH, baseConfig + "LEARNING=off\n");
  const ui = recordingUi({ also: ["endRun", "setContinuation"] });
  ui.confirmTool = async () => true;
  let sent = 0;
  const agent = createAgent(ui, { chatDone: { offered: () => true }, loadCustomTools: async () => tools,
    executeLlmCall: async () => { const reply = replies[sent++]; return typeof reply === "function" ? reply() : reply; } });
  t.after(() => agent.quit());
  await agent.start();
  const outcomes = () => ui.events.filter(([name]) => name === "endRun").map(([, outcome]) => outcome);
  const notices = () => ui.events.filter(([name, role]) => name === "message" && role === "SYSTEM").map(([, , text]) => String(text));
  return { agent, outcomes, notices, requests: () => sent };
}

for (const command of ["grep nothing-like-this notes.txt", "cat no-such-file.txt", "cd . && test -d no-such-folder", "diff notes.txt other.txt"]) {
  test(`a look that found nothing does not block the task: ${command}`, posix, async t => {
    writeFileSync(join(workspace, "notes.txt"), "some notes\n");
    writeFileSync(join(workspace, "other.txt"), "other notes\n");
    const { agent, outcomes, notices } = await start(t, [callsWith("run_shell", { command, cwd: workspace }), final("Nothing found.")]);
    await agent.submit("Look for it");
    const result = JSON.parse(agent.conversation.find(message => message.role === "tool").content);
    assert.ok(result.exit_code > 0, "the model still sees the exit code");
    assert.deepEqual(outcomes(), ["Finished"]);
    assert.deepEqual(notices(), []);
    assert.deepEqual(agent.sessionSnapshot().taskEvidence.actions, []);
    assert.equal(agent.sessionSnapshot().openTask, null);
  });
}

test("a command that failed and could have changed something still blocks the task", posix, async t => {
  const { agent, outcomes } = await start(t, [callsWith("run_shell", { command: "touch half-done.txt && exit 3", cwd: workspace }), final("It failed.")]);
  await agent.submit("Run the script");
  assert.deepEqual(outcomes(), ["Blocked"]);
});

test("only commands that can change nothing count as a look", async () => {
  for (const command of ["rg missing src", "git diff --quiet", "git -C app grep missing", "ls nowhere | head", "diff a b"]) {
    assert.equal(await onlyLooked(command, { platform: "linux" }), true, command);
  }
  for (const command of ["npm test", "git push", "git commit -m x", "git -c alias.x=!id x", "git diff --output=x", "git grep -Oless x", "rg --pre ./run x", "diff a b > c",
    "grep x y; rm y", "cat $(touch z)", "./check.sh", "", null]) {
    assert.equal(await onlyLooked(command, { platform: "linux" }), false, String(command));
  }
  for (const [command, looks] of [["rg missing src", true], ["git.exe status", true], ["findstr /i missing a.txt", true], ["git push", false]]) {
    assert.equal(await onlyLooked(command, { platform: "win32" }), looks, command);
  }
  // What a read-only host may run has not grown.
  for (const command of ["rg x", "git status", "cd /tmp", "diff a b"]) assert.ok(bashReadOnlyProblem(command), command);
});

test("a file Gizmo wrote is checked without asking the model to read it back", async t => {
  const path = join(workspace, "written.txt");
  const { agent, outcomes, notices, requests } = await start(t, [callsWith("edit_file", { path, old_str: "", new_str: "report" }), final("Saved.")]);
  await agent.submit("Write the report");
  assert.deepEqual(outcomes(), ["Verified"]);
  assert.equal(requests(), 2);
  assert.deepEqual(notices(), []);
  assert.ok(validTaskEvidence(agent.sessionSnapshot().taskEvidence));
});

test("a written file that changed since stays open", async t => {
  const path = join(workspace, "overwritten.txt");
  const { agent, outcomes, notices } = await start(t, [callsWith("edit_file", { path, old_str: "", new_str: "report" }),
    () => { writeFileSync(path, "something else"); return final("Saved."); }, final("Not confirmed.")]);
  await agent.submit("Write the report");
  assert.deepEqual(outcomes(), ["Partial"]);
  assert.match(notices().join("\n"), new RegExp(basename(path)));
});

test("a failed edit that a later step carried out is settled", async t => {
  const path = join(workspace, "settings.txt");
  writeFileSync(path, "size = 1\n");
  const { agent, outcomes } = await start(t, [callsWith("edit_file", { path, old_str: "size=1", new_str: "size=2" }),
    callsWith("change", {}), final("Done.")], [change(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    writeFileSync(path, "size = 2\n");
    return { ok: true };
  })]);
  await agent.submit("Set the size to 2");
  assert.equal(readFileSync(path, "utf8"), "size = 2\n");
  assert.deepEqual(outcomes(), ["Finished"]);
  assert.ok(validTaskEvidence(agent.sessionSnapshot().taskEvidence));
});

test("a failed edit stays open when nothing changed the file", async t => {
  const path = join(workspace, "untouched.txt");
  writeFileSync(path, "size = 1\n");
  const { agent, outcomes } = await start(t, [callsWith("edit_file", { path, old_str: "size=1", new_str: "size=2" }),
    callsWith("change", {}), final("Done.")], [change(() => ({ ok: true }))]);
  await agent.submit("Set the size to 2");
  assert.deepEqual(outcomes(), ["Blocked"]);
});

test("Gizmo's own look settles a helper's file and never releases an unknown effect", () => {
  const evidence = createTaskEvidence("own-look");
  const path = join(workspace, "helper.txt"), unknown = join(workspace, "unknown.txt");
  for (const file of [path, unknown]) writeFileSync(file, "x");
  const helper = evidence.startChild();
  helper.record("edit_file", { path }, { action: "file_created", revision: fileRevision("x") }, "mutating");
  evidence.record("edit_file", { path: unknown }, { outcome_unknown: true }, "mutating");
  checkWrittenFiles(evidence);
  assert.equal(helper.actions[0].state, "verified");
  assert.deepEqual(openActions(evidence).map(action => action.state), ["outcome_unknown"]);
  assert.ok(evidence.unknownFor("edit_file", { path: unknown }));
  assert.equal(taskOutcome(evidence), "Unknown");
  assert.ok(validTaskEvidence(evidence.snapshot()));
});

test("a question after a failed step is finished, and the task stays open", async t => {
  let works = false;
  const { agent, outcomes, notices } = await start(t, [callsWith("change", {}), final("It was refused."),
    final("Paris."), callsWith("change", {}), final("Still refused."), callsWith("change", {}), final("Done.")],
  [change(() => works ? { ok: true } : { error: "refused" })]);
  await agent.submit("Change the setting");
  assert.equal(notices().length, 1);
  await agent.submit("What is the capital of France?");
  assert.deepEqual(outcomes(), ["Blocked", "Finished"]);
  assert.equal(notices().length, 1, "the old failure is not announced again");
  assert.equal(agent.sessionSnapshot().openTask.outcome, "Blocked");
  await agent.submit("Try the setting again");
  assert.equal(outcomes().at(-1), "Blocked");
  works = true;
  await agent.submit("And once more");
  assert.equal(outcomes().at(-1), "Finished");
  assert.equal(agent.sessionSnapshot().openTask, null);
});

test("/continue on a failed task is still judged by what it left open", async t => {
  const { agent, outcomes } = await start(t, [callsWith("change", {}), final("Refused."), final("Nothing more to do."), final("Same.")],
    [change(() => ({ error: "refused" }))]);
  await agent.submit("Change the setting");
  await agent.submit("/continue");
  await agent.submit("continue");
  assert.deepEqual(outcomes(), ["Blocked", "Blocked", "Blocked"]);
});
