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
  for (const command of ["npm test", "git push", "git commit -m x", "git -c alias.x=!id x", "git diff --output=x", "git grep -Oless x", "git grep -nOless x", "git diff $OPTS", "rg foo $OPTS", "git show --textconv x",
    "cat < /dev/tcp/host/80", "cat </dev/t\"cp\"/host/80", "cat < $FILE", "getent hosts x", "lsof -i @h", "rpm -qp http://host/x", "ss -t", "rg --pre ./run x", "rg -z x", "rg --search-zip x", "rg x\ntouch y", "diff a b > c",
    "grep x y; rm y", "cat $(touch z)", "./check.sh", "", null]) {
    assert.equal(await onlyLooked(command, { platform: "linux" }), false, String(command));
  }
  for (const [command, looks] of [["rg missing src", true], ["git.exe status", true], ["findstr /i missing a.txt", true], ["git push", false],
    ['rg "two words|other" src', true], ['git -C "C:\\My files\\repo" status', true], ['findstr /c:"two words" a.txt', true],
    ['git -C "C:\\My files\\repo" push --force', false], ['git diff "--output=C:\\x"', false], ['rg "--pre=cmd" x', false],
    ['rg "a b\\" "c --pre=cmd"', false], ["rg a,--pre=cmd", false], ["rg --% --pre=cmd", false], ["rg \u201cx --pre=cmd\u201d", false],
    ["rg x \\\\host\\share", false], ["rg x //host/share", false], ["git log | rm x", false],
    ...["\n", "\r\n", "\r"].map(line => [`findstr some notes.txt${line}xcopy.exe source target /Q`, false]), ["git status\nSet-Content a.txt b", false], ["git status\n", true]]) {
    assert.equal(await onlyLooked(command, { platform: "win32" }), looks, command);
  }
  const parsed = (...names) => async () => ({ available: true, ok: true, commands: names.map(name => ({ name, elements: [] })) });
  for (const [command, looks, ...names] of [["Get-Content missing.txt | Select-Object -First 1", true, "Get-Content", "Select-Object"],
    ["Get-ChildItem $env:TEMP\\missing | Where-Object { $_.Length -gt 5 }", true, "Get-ChildItem", "Where-Object"],
    ["Get-Content a.txt\nSelect-String x b.txt", true, "Get-Content", "Select-String"],
    ...["Get-Content \u201c\\\\h\\s\\a\u201d", "Get-Content `\\\\h\\s\\a", "Get-Content ('\\'+'\\h\\s\\a')", "Get-Content $env:LOGONSERVER\\netlogon\\a", 'Get-Content "$a\\h\\s\\a"',
      "'\\{0}' -f '\\h\\s\\a' | Get-Content", "using module X\nGet-Content a", "#requires -Modules X\nGet-Content a"].map(text => [text, false, "Get-Content"]),
    ["Join-Path '\\' '\\h\\s' | Get-Content", false, "Join-Path", "Get-Content"],
    ["Get-Content \\\\host\\share\\a.txt", false, "Get-Content"], ["ping host", false, "ping"], ["nslookup host", false, "nslookup"],
    ["Test-NetConnection host", false, "Test-NetConnection"], ["Resolve-DnsName host", false, "Resolve-DnsName"]]) {
    assert.equal(await onlyLooked(command, { platform: "win32", parse: parsed(...names) }), looks, command);
  }
  // What a read-only host may run has not grown.
  for (const command of ["rg x", "git status", "cd /tmp", "diff a b"]) assert.ok(bashReadOnlyProblem(command), command);
});

test("a change on a later line of a command that starts with a look is not hidden", { skip: process.platform !== "win32" && "PowerShell" }, async t => {
  writeFileSync(join(workspace, "notes.txt"), "some notes\n");
  writeFileSync(join(workspace, "keep.txt"), "keep");
  const { agent, outcomes } = await start(t, [callsWith("run_shell", { command: "findstr some notes.txt\nSet-Content keep.txt overwritten\nexit 1", cwd: workspace }), final("Done.")]);
  await agent.submit("Look for it");
  assert.match(readFileSync(join(workspace, "keep.txt"), "utf8"), /overwritten/);
  assert.deepEqual(outcomes(), ["Blocked"]);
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

test("a different edit of the same file does not settle the one that failed", async t => {
  for (const [old_str, new_str] of [["title = Old", "title = New"], ["price = 1\ntitle = Old", "price = 1\ntitle = New"], ["Old", "New"], ["title = Old", "title = New price"]]) {
    const path = join(workspace, "product.txt");
    writeFileSync(path, "price = 1\ntitle = Old\n");
    const { agent, outcomes } = await start(t, [callsWith("edit_file", { path, old_str: "price: 1", new_str: "price = 2" }),
      callsWith("edit_file", { path, old_str, new_str }), final("Both are done."), final("Both are done."), final("Both are done.")]);
    await agent.submit("Set the price to 2 and the title to New");
    assert.equal(readFileSync(path, "utf8"), "price = 1\ntitle = Old\n".replace(old_str, new_str));
    assert.ok(!["Verified", "Finished"].includes(outcomes()[0]), outcomes()[0]);
  }
});

test("a failed edit that a corrected edit carried out is settled", async t => {
  const path = join(workspace, "corrected.txt");
  writeFileSync(path, "price = 1\n");
  const { agent, outcomes } = await start(t, [callsWith("edit_file", { path, old_str: "price: 1", new_str: "price = 2" }),
    callsWith("edit_file", { path, old_str: "price = 1", new_str: "price = 2" }), final("Done.")]);
  await agent.submit("Set the price to 2");
  assert.deepEqual(outcomes(), ["Verified"]);
});

for (const [what, failed, corrected, before, encoding = "utf8"] of [
  ["prose", ["It costs 9 euros today.", "It costs 10 euros today."], ["It costs **9** euros today.", "It costs **10** euros today."], "It costs **9** euros today.\n"],
  ["an argument it left out", ["run(a, b)", "load(a, b)"], ["run(a, b, opts)", "load(a, b, opts)"], "run(a, b, opts)\n"],
  ["other quotes", ['name = "old"', 'name = "fresh"'], ["name = 'old'", "name = 'fresh'"], "name = 'old'\n"],
  ["a shorter snippet", ["The meeting is on Monday at noon.", "The meeting is on Friday at noon."], ["Monday", "Friday"], "The meeting is on **Monday** at noon.\n"],
  ["a longer line", ["by Friday", "by Monday"], ["Send it by **Friday** to the finance team, please.", "Send it by **Monday** to the finance team, please."], "Send it by **Friday** to the finance team, please.\n"],
  ["capitals of a checklist", ["- [ ] call bob", "- [x] call bob"], ["- [ ] Call Bob", "- [x] Call Bob"], "- [ ] Call Bob\n"],
  ["capitals of the new word", ["status: open", "status: done"], ["Status: Open", "Status: Done"], "Status: Open\n"],
  ["capitals of a removed item", ["- milk\n", ""], ["- Milk\n", ""], "- Eggs\n- Milk\n"],
  ["the format of a number", ["costs 1000 today", "costs 1200 today"], ["costs $1,000 today", "costs $1,200 today"], "It costs $1,000 today.\n"],
  ["a removed setting with another value", ["DEBUG = true\n", ""], ["DEBUG=1\n", ""], "PORT=1\nDEBUG=1\n"],
  ["other old text", ["count: 7", "count: 9"], ["count = 5", "count = 9"], "count = 5\n"],
  ["a removed part", ["We meet at noon, in the big room, as usual.", "We meet at noon, as usual."], [", in the big room", ""], "We meet at **noon**, in the big room, as usual.\n"],
  ["one-line JSON", ['{"host": "a", "port": 3000}', '{"host": "a", "port": 5000}'], ["3000", "5000"], '{"host":"a","tls":true,"port":3000}\n'],
  ["UTF-16", ["price: 1", "price = 2"], ["price = 1", "price = 2"], "\ufeffprice = 1\n", "utf16le"],
]) {
  test(`a corrected edit with other words settles the failed one: ${what}`, async t => {
    const path = join(workspace, "reworded.txt");
    writeFileSync(path, before, encoding);
    const edit = ([old_str, new_str]) => callsWith("edit_file", { path, old_str, new_str });
    const { agent, outcomes } = await start(t, [edit(failed), edit(corrected), final("Done."), final("Done.")]);
    await agent.submit("Update the line");
    assert.equal(readFileSync(path, encoding), before.replace(...corrected));
    assert.deepEqual(outcomes(), ["Verified"]);
  });
}

test("the same change to another line, or to another word of the line, is not the failed edit", async t => {
  const path = join(workspace, "other-change.txt");
  for (const [before, failed, other] of [
    ["price = 1\nqty = 1\n", ["price: 1", "price: 2"], ["qty = 1", "qty = 2"]],
    ["Ann sends the *report* on Friday.\n", ["the report on Friday", "the report on Monday"], ["Ann sends the *report* on Friday.", "Bob sends the *report* on Friday."]],
  ]) {
    writeFileSync(path, before);
    const { agent, outcomes } = await start(t, [...[failed, other].map(([old_str, new_str]) => callsWith("edit_file", { path, old_str, new_str })), final("Done."), final("Done.")]);
    await agent.submit("Make both changes");
    assert.ok(!["Verified", "Finished"].includes(outcomes()[0]), before);
  }
});

test("new instructions can replace an edit that failed", async t => {
  const path = join(workspace, "changed-mind.txt");
  writeFileSync(path, "price = 1\ntitle = Old\n");
  const { agent, outcomes } = await start(t, [callsWith("edit_file", { path, old_str: "price: 1", new_str: "price = 2" }), final("It failed."),
    callsWith("edit_file", { path, old_str: "title = Old", new_str: "title = New" }), final("Done.")]);
  await agent.submit("Set the price to 2");
  await agent.submit("Leave the price and change the title to New");
  assert.deepEqual(outcomes(), ["Blocked", "Verified"]);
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
