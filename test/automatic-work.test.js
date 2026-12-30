// Exercise the real scheduler, headless agent, file tools and persistent
// approvals with a scripted provider and a disposable home.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("automatic-work");
const { BOTS_DIR, CONFIG_DIR, CONFIG_PATH, APPROVALS_PATH } = await import("../src/constants.js");
const { automaticMission, missionArgument, parseMissionArgument, prepareAutomaticWork } = await import("../src/automatic-work.js");
const { createBot, recordChatExchange, pendingChat, updateBot, queueBotRun, writeNotebook, notebookInfo } = await import("../src/bots.js");
const { findJob, readJobs, updateJobs } = await import("../src/schedule.js");
const { machinePolicy } = await import("../src/machine-policy.js");
const { createPreferences } = await import("../src/desktop/preferences.js");
const { startScheduler, runJobHere, spawnJobProcess } = await import("../src/scheduler.js");
const { lastRun } = await import("../src/run-records.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, recordingProvider, final } = await import("./helpers/model-replies.js");
const { DEFAULT_MISSION } = await import("../src/bot-tasks.js");

const policy = machinePolicy();
const instruction = "Summarize incoming meeting notes and keep a copy of each original.";
const rule = "Exclude canceled rows from the minutes.";
const make = (options = {}) => createBot({ name: "Minutes", workspace, mission: instruction,
  computer: { ownFolder: true, ownBrowser: false }, ...options });
const missionFor = (bot, documents = []) => automaticMission(bot, documents.length ? "new filenames" : "new assignment", documents, policy);
const edit = (bot, fields) => updateJobs(jobs => jobs.map(row => row.id === bot.id ? { ...row, ...fields } : row));
const makeWork = () => callsWith("make_directory", { path: "Work" });
const createNote = () => callsWith("edit_file", { path: "Work/Minutes.md", old_str: "", new_str: "Agreed to launch in May." });

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig);
});

function runner(t, provider, options = {}) {
  const events = [], launches = [], notices = [];
  const scheduler = startScheduler({ intervalMs: 3600000,
    onEvent: event => events.push(event), ownerNotifies: true, notify: notice => notices.push(notice),
    async runJob(job, settings) {
      launches.push(settings);
      const { id, mission } = parseMissionArgument(missionArgument(job.id, settings.automatic));
      return runJobHere(id, { automatic: mission, limitMs: settings.timeoutMs,
        createAgent: (ui, deps) => createAgent(ui, { ...deps, processHooks: false, executeLlmCall: provider.api }) });
    }, ...options });
  t.after(async () => { scheduler.stop(); assert.equal(await scheduler.idle(), true); });
  return { scheduler, events, launches, notices };
}

test("a reviewed automatic assignment cannot follow the same text through a restore in the same millisecond", async () => {
  const { instructionHistory } = await import("../src/bot-instructions.js");
  const { restoreInstructionsAsync } = await import("../src/bots.js");
  const { mayStartMission } = await import("../src/automatic-work.js");
  const now = Date.now();
  const { id } = make();
  const before = updateBot(id, { mission: "Make a copy of the agenda." }, now);
  const offered = missionFor(before);
  assert.ok(offered);
  const edit = updateBot(id, { mission: "Prepare an outline." }, now);
  await restoreInstructionsAsync(id, { version: 2, revision: instructionHistory(edit).revision }, now);
  const restored = findJob(id);
  assert.equal(restored.prompt, before.prompt);
  assert.equal(restored.mission_updated_at, before.mission_updated_at);
  assert.equal(missionFor(restored), null);
  assert.equal(mayStartMission(restored, before, offered, policy), false);
  writeFileSync(join(restored.workspace, "fresh.txt"), "New note.");
  assert.ok(missionFor(restored, ["fresh.txt"]), "an actual new file can still trigger normal work");
});

test("the normal runner works from a fresh document, keeps the original and records a verified result", async t => {
  const bot = make();
  writeNotebook(bot.id, [rule, "Use one section for each meeting.\n".repeat(30), "Keep the original meeting date."].join("\n"));
  const notebook = notebookInfo(bot.id);
  recordChatExchange(bot.id, { user: "Separate question for the normal run", reply: "Answer" });
  const queue = pendingChat(bot.id);
  writeFileSync(join(bot.workspace, "meeting.txt"), "Agreed to launch in May.");
  writeFileSync(join(bot.workspace, "unrelated.txt"), "unrelated");
  const mission = missionFor(bot, ["meeting.txt"]);
  const provider = recordingProvider(callsWith("read_file", { path: "meeting.txt" }), makeWork(), createNote(),
    callsWith("copy_path", { source: "meeting.txt", destination: "Work/Original.txt" }),
    callsWith("read_file", { path: "Work/Minutes.md" }), final("Minutes ready."));
  const { scheduler, events, launches, notices } = runner(t, provider);
  assert.ok(await scheduler.startMission(bot, mission, () => true));
  const run = lastRun(bot.id);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].timeoutMs, 240000);
  assert.equal(provider.sent.length, 6, JSON.stringify(run));
  const first = JSON.stringify(provider.sent[0].messages);
  assert.match(first, /notebook \(read-only\)/i);
  assert.match(first, /Exclude canceled rows/);
  assert.match(first, /Keep the original meeting date/);
  assert.doesNotMatch(first, /Separate question|FROM YOUR CHAT WITH THE USER/);
  assert.doesNotMatch(JSON.stringify(launches[0].automatic), /Exclude canceled rows|Separate question/);
  assert.deepEqual(notebookInfo(bot.id), notebook);
  assert.equal(run.actionCounts.verified, 1);
  const sent = JSON.stringify(provider.sent.at(-1).messages);
  assert.match(sent, /AUTOMATIC BOT ASSIGNMENT/);
  assert.match(sent, /Agreed to launch in May/);
  assert.doesNotMatch(sent, /Separate question|unrelated/);
  for (const { options } of provider.sent) {
    for (const tool of options.tools) assert.ok(["load_tools", "make_directory", "read_file", "extract_document", "file_info", "copy_path",
      "write_document", "edit_file", "create_artifact"].includes(tool.function.name), tool.function.name);
  }
  assert.match(run.report, /Work[\\/]Minutes\.md/, JSON.stringify(run));
  assert.match(run.report, /Work[\\/]Original\.txt/);
  const work = join(bot.workspace, "Work");
  assert.deepEqual(readdirSync(work).sort(), ["Minutes.md", "Original.txt"]);
  for (const name of ["meeting.txt", "Work/Minutes.md", "Work/Original.txt"]) {
    assert.equal(readFileSync(join(bot.workspace, name), "utf8"), "Agreed to launch in May.");
  }
  assert.deepEqual(events.map(event => [event.type, event.automatic]), [["started", true], ["finished", true]]);
  assert.deepEqual(notices, []);
  assert.deepEqual(pendingChat(bot.id), queue);
  const [after] = readJobs();
  assert.equal(after.runs, 1);
  assert.equal(after.enabled, true);
  assert.equal(after.next_run_at, null);
  await scheduler.tick();
  assert.equal(launches.length, 1);
});

test("an assignment alone can create a new document without reading existing files", async t => {
  const bot = make({ mission: "Prepare a blank minutes template in Word." });
  writeFileSync(join(bot.workspace, "unrelated.txt"), "Private information");
  const provider = recordingProvider(makeWork(), callsWith("write_document", { path: "Work/Template.docx", markdown: "# Agenda\n\nDecisions" }),
    final("The template is ready."));
  const { scheduler } = runner(t, provider);
  await scheduler.startMission(bot, missionFor(bot), () => true);
  const run = lastRun(bot.id);
  assert.match(run.report, /Work[\\/]Template\.docx/, JSON.stringify(run));
  assert.equal(readFileSync(join(bot.workspace, "Work", "Template.docx")).subarray(0, 2).toString(), "PK");
  assert.doesNotMatch(JSON.stringify(provider.sent.map(call => call.messages)), /unrelated\.txt|Private information/);
});

test("a deny rule still applies to a permitted file type in Work", async t => {
  const bot = make();
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "edit_file", decision: "deny" }] }));
  const provider = recordingProvider(makeWork(), createNote(), final("I could not save a file."));
  const { scheduler } = runner(t, provider);
  await scheduler.startMission(bot, missionFor(bot), () => true);
  assert.equal(existsSync(join(bot.workspace, "Work", "Minutes.md")), false);
  assert.match(lastRun(bot.id).report, /No new files were confirmed/);
  assert.equal(findJob(bot.id).runs, 1);
});

test("automatic work requires a real on-demand assignment and a dedicated folder", () => {
  const bot = make();
  assert.ok(missionFor(bot));
  for (const options of [{ kind: "event" }, { prompt: DEFAULT_MISSION }, { prompt: "" }, { enabled: false },
    { last_status: "running" }, { next_run_at: new Date().toISOString() }, { run_now_at: new Date().toISOString() },
    { pause_after_run: true }, { schedule: "every 15m" }, { missionThread: true }, { approval_mode: "ask" },
    { approval_mode: "unknown" }, { computer: undefined, workspace }]) {
    assert.equal(missionFor({ ...bot, ...options }), null, JSON.stringify(options));
  }
  assert.equal(automaticMission(bot, "updated notebook", [], policy), null);
  assert.equal(automaticMission(bot, "conversation", [], policy), null);
  assert.equal(automaticMission(bot, "new filenames", [], policy), null);
  assert.equal(missionFor(bot, ["missing.pdf"]), null);
  assert.equal(automaticMission(bot, "new assignment", [], { ...policy,
    disabledTools: ["edit_file", "write_document", "copy_path", "create_artifact"] }), null);
});

test("mixed input keeps the one eligible document and cannot widen the worker's scope", () => {
  const bot = make();
  const name = "Meeting  notes.txt";
  const others = ["desktop.ini", "photo.jpg", "large.pdf"];
  for (const file of [name, ...others]) writeFileSync(join(bot.workspace, file), file);
  truncateSync(join(bot.workspace, "large.pdf"), 16 * 1024 * 1024 + 1);
  assert.equal(missionFor(bot, others), null);
  const single = missionFor(bot, [name]);
  assert.equal(single.files.length, 1);
  assert.deepEqual(missionFor(bot, [...others, name, "absent.txt"]), single);
  writeFileSync(join(bot.workspace, name), "");
  assert.equal(missionFor(bot, [name]), null, "no empty download placeholders");
});

for (const mode of ["native", "bridge"]) {
  test(mode + " uses a private file reference for a long filename, including in read and copy results", async t => {
    const prior = process.env.TOOL_MODE;
    t.after(() => { process.env.TOOL_MODE = prior; });
    process.env.TOOL_MODE = mode;
    const bot = make();
    const name = "Weekly_status_report_for_leadership_2026.txt";
    writeFileSync(join(bot.workspace, name), "Team update for May");
    writeFileSync(join(bot.workspace, "Document 1.txt"), "Existing named input");
    const call = (tool, args) => mode === "native" ? callsWith(tool, args) : final("gizmo: " + tool + "(" + JSON.stringify(args) + ")");
    const provider = recordingProvider(call("read_file", { path: "Document 2.txt" }), call("make_directory", { path: "Work" }),
      call("copy_path", { source: "Document 2.txt", destination: "Work/Copy.txt" }), final("Copied."));
    const { scheduler } = runner(t, provider);
    await scheduler.startMission(bot, missionFor(bot, [name, "Document 1.txt"]), () => true);
    assert.equal(provider.sent.length, 4, JSON.stringify(lastRun(bot.id)));
    assert.equal(readFileSync(join(bot.workspace, "Work", "Copy.txt"), "utf8"), "Team update for May");
    assert.match(JSON.stringify(provider.sent.at(-1).messages), /Team update for May/);
    assert.match(JSON.stringify(provider.sent[0].messages), /Document 2\.txt/);
    assert.doesNotMatch(JSON.stringify(provider.sent.map(call => call.messages)), /Weekly_status_report/);
  });
}

test("approval rules still check the real source behind a private reference", async t => {
  const bot = make();
  const name = "Weekly_status_report_for_leadership_2026.txt";
  const path = join(bot.workspace, name);
  writeFileSync(path, "Do not read this test input.");
  const { canonicalPath } = await import("../src/paths.js");
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "read_file", path: canonicalPath(path).replaceAll("\\", "/"), decision: "deny" }] }));
  const provider = recordingProvider(callsWith("read_file", { path: "Document 1.txt" }), final("Stopped."));
  const { scheduler } = runner(t, provider);
  await scheduler.startMission(bot, missionFor(bot, [name]), () => true);
  const sent = JSON.stringify(provider.sent.at(-1).messages);
  assert.match(sent, /denied/i);
  assert.doesNotMatch(sent, /Do not read this test input|Weekly_status_report/);
});

test("a queued manual run or profile change made after the decision supersedes the proposed start", async t => {
  const bot = make();
  const { scheduler, launches } = runner(t, recordingProvider(final()));
  const old = missionFor(bot);
  updateBot(bot.id, { mission: "An entirely different assignment." });
  assert.equal(await scheduler.startMission(bot, old, () => true), undefined);
  assert.equal(findJob(bot.id).runs, 0);
  const next = findJob(bot.id);
  await scheduler.startMission(next, missionFor(next), () => { queueBotRun(bot.id); return true; });
  assert.ok(findJob(bot.id).run_now_at);
  assert.equal(launches.length, 0);
});

test("a notebook edit in the reservation supersedes the decision before launch", async t => {
  const bot = make();
  writeNotebook(bot.id, rule);
  const mission = missionFor(bot);
  const { scheduler, launches } = runner(t, recordingProvider(final()));
  let reserved = false;
  await scheduler.startMission(bot, mission, () => {
    reserved = true;
    writeNotebook(bot.id, "Wait for the chair to confirm all rows.");
    return true;
  });
  assert.equal(reserved, true);
  assert.equal(launches.length, 0);
  assert.equal(findJob(bot.id).runs, 0);
  assert.notEqual(missionFor(bot).key, mission.key);
});

for (const reply of ["tool call", "final answer"]) {
  test(`a delayed ${reply} cannot complete work after the notebook changed`, async t => {
    const bot = make();
    writeNotebook(bot.id, rule);
    const started = Promise.withResolvers(), response = Promise.withResolvers();
    const earlier = reply === "final answer" ? [makeWork(), createNote()] : [];
    const provider = recordingProvider(...earlier, response.promise, final("I stopped."));
    const { scheduler } = runner(t, { api: (...args) => {
      if (provider.sent.length === earlier.length) started.resolve();
      return provider.api(...args);
    } });
    const run = scheduler.startMission(bot, missionFor(bot), () => true);
    await Promise.race([started.promise, run]);
    writeNotebook(bot.id, "Wait for the next meeting before starting.");
    response.resolve(reply === "tool call" ? makeWork() : final("The old rule is up to date."));
    await run;
    assert.ok(provider.sent.length > earlier.length);
    assert.equal(existsSync(join(bot.workspace, "Work")), reply === "final answer");
    assert.match(JSON.stringify(provider.sent[0].messages), /Exclude canceled rows/);
    const result = lastRun(bot.id);
    assert.notEqual(result.outcome, "Finished");
    assert.doesNotMatch(result.report, /The old rule is up to date/);
    if (reply === "final answer") {
      assert.equal(result.outcome, "Needs attention");
      assert.match(result.report, /notebook/i);
      assert.match(result.report, /Work[\\/]Minutes\.md/);
    }
  });
}

test("only the scheduler owner can reserve an automatic action", async t => {
  const bot = make();
  const { scheduler: owner } = runner(t, recordingProvider(final()));
  const { scheduler: other, launches } = runner(t, recordingProvider(final()));
  await owner.tick();
  let reserved = 0;
  await other.startMission(bot, missionFor(bot), () => { reserved++; return true; });
  assert.equal(reserved, 0);
  assert.equal(launches.length, 0);
  assert.equal(findJob(bot.id).runs, 0);
});

test("the child slot contains hashes only, and rejects stale work without falling back to regular tools", async () => {
  const bot = make();
  writeNotebook(bot.id, rule);
  writeFileSync(join(bot.workspace, "private notes.txt"), "confidential");
  const automatic = { ...missionFor(bot, ["private notes.txt"]), started: new Date().toISOString() };
  const arg = missionArgument(bot.id, automatic);
  assert.doesNotMatch(arg, /private notes|confidential|Minutes|Summarize|Exclude canceled rows/);
  assert.deepEqual(parseMissionArgument(arg), { id: bot.id, mission: automatic });
  assert.equal(parseMissionArgument(bot.id), null);
  for (const bad of ["auto:", "auto:" + bot.id, arg + ":", arg + ":../../bogus", arg + ":" + automatic.files[0]]) {
    assert.throws(() => parseMissionArgument(bad), /Invalid/);
  }
  const stale = await spawnJobProcess(bot, { automatic, timeoutMs: 20000 });
  assert.equal(stale.outcome, "Blocked");
  assert.match(stale.error, /could not be verified/);
  assert.equal(findJob(bot.id).runs, 0);
  assert.equal(lastRun(bot.id), null);
});

async function running() {
  const bot = make();
  const source = join(bot.workspace, "source.txt");
  const work = join(bot.workspace, "Work");
  writeFileSync(source, "meeting data");
  writeFileSync(join(bot.workspace, "other.txt"), "outside this assignment");
  mkdirSync(work);
  const automatic = { ...missionFor(bot, ["source.txt"]), started: new Date().toISOString() };
  edit(bot, { last_status: "running", last_run_at: automatic.started });
  const prefs = createPreferences();
  const current = findJob(bot.id);
  const prepared = await prepareAutomaticWork(current, automatic, policy, prefs);
  return { bot: current, automatic, prefs, work, source, ...prepared };
}

for (const action of ["run", "notify"]) {
  test("a file rule added during automatic startup takes the matching input, even when paused · " + action, async () => {
    const { eventTarget } = await import("../src/event-sources.js");
    const { armEventTask, eventDefinition } = await import("../src/event-triggers.js");
    const { setJobEnabled } = await import("../src/schedule.js");
    const { bot, verify, dependencies } = await running();
    const target = eventTarget({ source: "file", folder: bot.workspace, botId: bot.id });
    const rule = await armEventTask(eventDefinition(target, { source: "file", name: "My rule", action,
      filter: "SOURCE.txt", ...(action === "run" && { prompt: "Process inputs." }) }, "ask"));
    assert.throws(verify, /changed/);
    setJobEnabled(rule.id, false);
    assert.throws(verify, /changed/);
    assert.ok(dependencies.admitTool({ name: "read_file", args: { path: "source.txt" } }));
    edit(bot, { last_status: "Finished" });
    const idle = findJob(bot.id);
    assert.equal(missionFor(idle, ["source.txt"]), null);
    assert.deepEqual(missionFor(idle, ["source.txt", "other.txt"]), missionFor(idle, ["other.txt"]));
    assert.ok(missionFor(idle, ["other.txt"]));
  });
}

test("automatic work waits while the destination is a file, then accepts a regular Work directory", () => {
  const bot = make();
  const work = join(bot.workspace, "Work");
  writeFileSync(join(bot.workspace, "ready.txt"), "Ready");
  writeFileSync(work, "Blocked");
  assert.equal(missionFor(bot, ["ready.txt"]), null);
  renameSync(work, work + ".old");
  mkdirSync(work);
  assert.equal(missionFor(bot, ["ready.txt"]).files.length, 1);
});

test("automatic tool admission limits both inputs and outputs, even for tools otherwise allowed", async () => {
  const { bot, work, source, dependencies, prompt } = await running();
  const may = (name, args) => !dependencies.admitTool({ name, args });
  assert.match(prompt, /source\.txt/);
  assert.doesNotMatch(prompt, /other\.txt|meeting data/);
  assert.equal(dependencies.disableLearning, true);
  assert.deepEqual(await dependencies.loadCustomTools(), []);
  const create = (path, extra) => may("edit_file", { path, old_str: "", new_str: "Test", ...extra });
  assert.ok(may("read_file", { path: source }));
  assert.ok(may("extract_document", { path: source }));
  assert.ok(may("make_directory", { path: work }));
  assert.ok(create(join(work, "New note.md")));
  assert.ok(may("write_document", { path: join(work, "Minutes.docx"), markdown: "Minutes" }));
  assert.ok(may("create_artifact", { path: join(work, "Deck.pptx"), type: "pptx", slides: [{ title: "Overview" }] }));
  assert.ok(may("copy_path", { source, destination: join(work, "Copy.txt") }));
  assert.ok(create(join(work, "Fifth.txt")));
  assert.ok(!create(join(work, "Over limit.txt")));
  writeFileSync(join(work, "existing.txt"), "prior");
  for (const path of [source, join(bot.workspace, "other.txt"), join(work, "existing.txt"), join(work, "Sub", "note.md"),
    join(work, "..", "sibling.txt"), join(work, "bad.txt:stream.md"), join(work, ".hidden.txt"), join(work, "nul.txt"),
    join(work, "executable.cmd"), join(work, "links.html"), join(work, "bad\\name.txt"), join(work, "bad\u202ename.txt")]) {
    assert.ok(!create(path), path);
  }
  assert.ok(!create(join(work, "New note.md"), { overwrite: true }));
  assert.ok(!create(join(work, "New note.md"), { old_str: "prior" }));
  assert.ok(!create(join(work, "New note.md"), { batch_link: "link" }));
  assert.ok(!may("read_file", { path: join(bot.workspace, "other.txt") }));
  assert.ok(!may("file_info", { path: join(work, "existing.txt") }));
  assert.ok(!may("make_directory", { path: join(work, "sub") }));
  assert.ok(!may("copy_path", { source: work, destination: join(work, "Copy.txt") }));
  assert.ok(!may("copy_path", { source, destination: join(work, "program.exe") }));
  assert.ok(!may("write_document", { path: join(work, "Minutes.docx"), overwrite: true }));
  assert.ok(!may("create_artifact", { path: join(work, "Deck.pptx"), type: "pptx", slides: [{ image: { path: source } }] }));
  for (const name of ["run_shell", "delegate_task", "browser", "web_fetch", "save_skill", "schedule_task", "graph_request",
    "ask_user", "delete_path", "move_path", "list_files", "notify", "memory_save", "bot_update", "bot_notebook", "load_custom_tool"]) {
    assert.ok(!dependencies.allowedTools.has(name), name);
    assert.ok(!may(name, {}), name);
  }
});

test("a worker refuses a stale assignment rather than using a new notebook or the normal task prompt", async () => {
  const { bot, automatic } = await running();
  writeNotebook(bot.id, rule);
  assert.equal((await runJobHere(bot.id, { automatic, createAgent: () => assert.fail("a stale assignment started") })).outcome, "Blocked");
});

test("queued chat neither changes nor invalidates automatic work", async () => {
  const { bot, verify, dependencies, prompt } = await running();
  recordChatExchange(bot.id, { user: "Leave out private comments." });
  verify();
  assert.doesNotMatch(prompt, /private comments/);
  assert.equal(dependencies.admitTool({ name: "load_tools", args: {} }), null);
  assert.equal(pendingChat(bot.id).length, 1);
});

test("a hand-edited notebook that fails validation never reaches the automatic worker's model", async () => {
  const bot = make();
  writeNotebook(bot.id, rule);
  writeFileSync(join(BOTS_DIR, bot.id + ".md"), "sk-" + "test".repeat(8));
  const automatic = { ...missionFor(bot), started: new Date().toISOString() };
  edit(bot, { last_status: "running", last_run_at: automatic.started });
  const result = await runJobHere(bot.id, { automatic, createAgent: () => assert.fail("an invalid notebook reached the agent") });
  assert.equal(result.outcome, "Blocked");
  assert.doesNotMatch(JSON.stringify(result), /sk-test/);
});

for (const change of ["source", "truncated input", "link", "hard link", "output folder", "replacement folder", "mute", "short mute", "disabled", "assignment", "notebook", "slot"]) {
  test(`the execution guard notices a changed ${change} before another operation`, async () => {
    const { bot, work, source, prefs, dependencies, verify } = await running();
    const call = { name: "edit_file", args: { path: join(work, "summary.md"), old_str: "", new_str: "New" } };
    assert.equal(dependencies.admitTool(call), null);
    if (change === "source") writeFileSync(source, "unrelated replacement");
    if (change === "truncated input") truncateSync(source, 0);
    if (change === "link") {
      renameSync(work, work + "-moved");
      symlinkSync(work + "-moved", work, "junction");
    }
    if (change === "hard link") linkSync(source, source + ".second");
    if (change === "output folder") { renameSync(work, work + "-old"); writeFileSync(work, "blocked"); }
    if (change === "replacement folder") { renameSync(work, work + "-old"); mkdirSync(work); }
    if (change === "mute") await prefs.set({ mutedActions: [bot.id] });
    if (change === "short mute") {
      await prefs.set({ mutedActions: [bot.id] });
      await prefs.set({ mutedActions: [] });
    }
    if (change === "disabled") edit(bot, { enabled: false });
    if (change === "assignment") edit(bot, { prompt: "Another assignment." });
    if (change === "notebook") writeNotebook(bot.id, rule);
    if (change === "slot") edit(bot, { last_run_at: new Date(Date.now() + 10000).toISOString() });
    assert.throws(verify, /stopped/);
    assert.equal(dependencies.admitTool(call)?.not_executed, true);
  });
}
