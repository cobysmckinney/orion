// Exercise the real scheduler, headless agent, file tools and persistent
// approvals with a scripted provider and a disposable home.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("automatic-work");
const { BOTS_DIR, CONFIG_DIR, CONFIG_PATH, APPROVALS_PATH } = await import("../src/constants.js");
const { automaticMission, actionsEnabled, assignmentFolder, watchKey, missionArgument, parseMissionArgument, prepareAutomaticWork } = await import("../src/automatic-work.js");
const { createBot, recordChatExchange, pendingChat, updateBot, queueBotRun, writeNotebook, notebookInfo } = await import("../src/bots.js");
const { findJob, readJobs, updateJobs } = await import("../src/schedule.js");
const { machinePolicy } = await import("../src/machine-policy.js");
const { preferencesStore, PREFERENCES_PATH } = await import("../src/automatic-access.js");
const { createPreferences, preferencesView } = await import("../src/desktop/preferences.js");
const { startScheduler, runJobHere, spawnJobProcess } = await import("../src/scheduler.js");
const { lastRun } = await import("../src/run-records.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, recordingProvider, final } = await import("./helpers/model-replies.js");
const { DEFAULT_MISSION } = await import("../src/bot-tasks.js");

const policy = machinePolicy();
const instruction = "Summarize incoming meeting notes and keep a copy of each original.";
const rule = "Exclude canceled rows from the minutes.";
function make(options = {}) {
  const bot = createBot({ name: "Minutes", workspace, mission: instruction,
    computer: { ownFolder: true, ownBrowser: false }, ...options });
  const key = watchKey(bot, assignmentFolder(bot, policy));
  preferencesStore(PREFERENCES_PATH).update(saved => ({ ...saved, automaticFollowUps: true, automaticActions: true,
    automaticFolders: { ...saved.automaticFolders, [bot.id]: { key, scope: "documents" } } }));
  return bot;
}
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

test("automatic work stays quiet, except for one notice when it finds a sign-in expired", async t => {
  const bot = make();
  const lapsed = [{ name: "graph_request", args: { path: "/me/messages" } }, { error: "x", sign_in_required: true, sign_in_expired: true, not_executed: true }];
  const steps = [];
  for (const ownerNotifies of [true, false]) {
    const { scheduler, notices } = runner(t, null, { ownerNotifies, async runJob(job, settings) {
      const { id, mission } = parseMissionArgument(missionArgument(job.id, settings.automatic));
      return runJobHere(id, { automatic: mission, limitMs: settings.timeoutMs, createAgent: ui => ({
        approvalMode: "auto", start: async () => {}, quit: async () => {}, setDirectory() {},
        async submit() { for (const [tool, result] of steps) ui.toolFinished(tool, result); ui.message("GIZMO", "Done."); ui.endRun("Finished"); },
        sessionSnapshot: () => ({ messages: [{ role: "user", content: "Fixture" }], taskNotes: [] }),
      }) });
    } });
    const run = async () => { const job = findJob(bot.id); await scheduler.startMission(job, missionFor(job), () => true); };
    await run();
    assert.equal(findJob(bot.id).last_status, "Finished");
    assert.deepEqual(notices, []);
    steps.push(lapsed);
    await run();
    await run();
    assert.equal(findJob(bot.id).last_status, "Partial");
    assert.deepEqual(notices.map(notice => notice.message), ["Sign-in expired: Microsoft 365. Sign in under Settings, Accounts."]);
    steps.length = 0;
    removeTree(join(CONFIG_DIR, "sign-in-notices.json"));
    scheduler.stop();
    await scheduler.idle();
  }
});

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
  assert.equal(await scheduler.startMission(bot, old, () => assert.fail("A stale mission cannot reserve an action")), undefined);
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
  assert.notEqual(missionFor(bot).basis, mission.basis);
  assert.equal(missionFor(bot).key, mission.key, "what the user allowed is unchanged");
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

test("raw and displayed permissions agree for missing, invalid, muted and explicitly saved choices", () => {
  const bot = make();
  const both = { automaticFollowUps: true, automaticActions: true };
  for (const saved of [{}, { automaticFollowUps: true }, { automaticActions: true },
    { ...both, automaticFollowUps: false }, { ...both, automaticActions: false }, { ...both, automaticActions: "true" },
    { ...both, mutedFollowUps: [bot.id] }, { ...both, mutedActions: [bot.id] }, both]) {
    for (const view of [saved, preferencesView(saved)]) assert.equal(actionsEnabled(bot, view), saved === both);
  }
  assert.equal(actionsEnabled({ ...bot, enabled: false }, both), false);
  assert.equal(actionsEnabled({ ...bot, approval_mode: "ask" }, both), false);
});

test("an assignment can create outputs without a watch but cannot read a document or add one to its slot", async t => {
  const bot = make();
  const store = preferencesStore(PREFERENCES_PATH);
  store.update(saved => ({ ...saved, automaticFolders: {} }));
  const blank = missionFor(bot);
  assert.deepEqual(blank.files, []);
  writeFileSync(join(bot.workspace, "notes.txt"), "Never sent");
  assert.equal(missionFor(bot, ["notes.txt"]), null);
  const provider = recordingProvider(final("Not expected"));
  const { scheduler, launches } = runner(t, provider);
  await scheduler.startMission(bot, { ...blank, files: [blank.key] }, () => true);
  assert.deepEqual(launches, []);
  await createPreferences().set({ automaticFollowUps: false });
  assert.equal(missionFor(bot), null);
  await scheduler.startMission(bot, blank, () => assert.fail("Never reserve a revoked assignment"));
  assert.deepEqual(launches, []);
});

test("a choice revoked after tool execution stops the next provider request and automatic report delivery", async t => {
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const bot = make();
  writeFileSync(join(bot.workspace, "notes.txt"), "NOT FOR THIS PROVIDER");
  const mission = missionFor(bot, ["notes.txt"]);
  const provider = recordingProvider(callsWith("read_file", { path: "notes.txt" }), final("Do not deliver."));
  const { scheduler, events, notices } = runner(t, provider, {
    runJob: (job, { automatic }) => runJobHere(job.id, { automatic, createAgent(ui, deps) {
      return createAgent(ui, { ...deps, processHooks: false, executeLlmCall: provider.api,
        beforeModelRequest() {
          if (provider.sent.length) preferencesStore(PREFERENCES_PATH).update(saved => ({ ...saved, automaticFollowUps: false }));
          deps.beforeModelRequest();
        } });
    } }),
  });
  await scheduler.startMission(bot, mission, () => true);
  assert.equal(provider.sent.length, 1);
  assert.doesNotMatch(JSON.stringify(provider.sent.map(call => call.messages)), /NOT FOR THIS PROVIDER/);
  assert.equal(events.at(-1).result.quiet, true);
  assert.deepEqual(notices, []);
  assert.equal(lastRun(bot.id).automatic, mission.key);
  assert.deepEqual(botChatDirectory.reports(bot.id).runs, []);
  await createPreferences().set({ automaticFollowUps: true });
  assert.deepEqual(botChatDirectory.reports(bot.id).runs, [], "resuming cannot replay a late result");
});

test("recover an interrupted automatic run quietly, then deliver an explicitly requested report", async t => {
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const { writeRunRecord } = await import("../src/run-records.js");
  const bot = make();
  const { key } = missionFor(bot);
  const began = new Date(Date.now() - 60_000).toISOString();
  edit(bot, { last_status: "running", last_run_at: began, automatic_run: key });
  await createPreferences().set({ automaticFollowUps: false });
  const { scheduler, events, notices, launches } = runner(t, recordingProvider(final()));
  await scheduler.tick();
  assert.deepEqual(launches, []);
  assert.deepEqual(notices, []);
  assert.equal(events.at(-1).automatic, true);
  assert.equal(events.at(-1).result.quiet, true);
  assert.equal(findJob(bot.id).automatic_run, undefined);
  assert.equal(lastRun(bot.id).automatic, key);
  assert.deepEqual(botChatDirectory.reports(bot.id).runs, []);
  const started = new Date().toISOString();
  writeRunRecord(bot, { started, finished: started, reply: "Requested report", outcome: "Finished" });
  assert.deepEqual(botChatDirectory.reports(bot.id).runs.map(run => run.report), ["Requested report"]);
});

test("a folder choice withdrawn after reservation stops launch and later delivery", async t => {
  const { automaticOptions, setAutomaticFolder } = await import("../src/desktop/automatic-settings.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const { writeRunRecord } = await import("../src/run-records.js");
  const bot = make();
  writeFileSync(join(bot.workspace, "notes.md"), "Private notes");
  const task = missionFor(bot, ["notes.md"]);
  const started = new Date(Date.now() - 30_000).toISOString();
  writeRunRecord(bot, { started, finished: started, reply: "Existing receipt", outcome: "Finished", automatic: task.key });
  assert.deepEqual(botChatDirectory.reports(bot.id).runs.map(run => run.report), ["Existing receipt"]);
  const { scheduler, notices, launches } = runner(t, recordingProvider(final()));
  const option = () => automaticOptions().find(row => row.id === bot.id).folder;
  let reserved = false;
  await scheduler.startMission(bot, task, async () => {
    reserved = true;
    await setAutomaticFolder(bot.id, option().revision, "names");
    return true;
  });
  assert.equal(reserved, true);
  assert.deepEqual(launches, []);
  assert.deepEqual(notices, []);
  assert.deepEqual(botChatDirectory.reports(bot.id).runs, []);
  await setAutomaticFolder(bot.id, option().revision, "documents");
  assert.deepEqual(botChatDirectory.reports(bot.id).runs, []);
});

// An automatic run finished while its bot's chat was closed.
async function finishedRun(count = 1) {
  const { botChatDirectory, botsView, botsViewAsync } = await import("../src/desktop/bots-data.js");
  const { writeRunRecord } = await import("../src/run-records.js");
  const bot = make();
  const { key } = missionFor(bot);
  const save = (minutes, fields) => {
    const started = new Date(Date.now() - minutes * 60_000).toISOString();
    writeRunRecord(bot, { started, finished: started, outcome: "Finished", ...fields });
    return started;
  };
  const starts = Array.from({ length: count }, (_, index) => save(index + 1, { reply: "Minutes ready.", automatic: key }));
  const reports = () => botChatDirectory.reports(bot.id).runs.map(run => run.report);
  // The window's own path reads the reports in a worker.
  async function view() {
    const [direct, shown] = [botsView(), await botsViewAsync()].map(({ bots }) => bots.find(item => item.id === bot.id));
    assert.equal(direct.unreadReports, shown.unreadReports);
    assert.deepEqual(direct.missionStarts, shown.missionStarts);
    return shown;
  }
  return { bot, key, starts, save, reports, view, directory: botChatDirectory };
}

const withdrawals = {
  "editing its instructions": bot => updateBot(bot.id, { mission: "Only list the action items." }),
  "pausing it": bot => updateBot(bot.id, { enabled: false }),
  "pausing and resuming it": async bot => {
    const { botActionFromDesktop } = await import("../src/desktop/bots-data.js");
    await botActionFromDesktop(bot.id, "pause");
    await botActionFromDesktop(bot.id, "resume-on-demand");
  },
  "turning automatic actions off": () => createPreferences().set({ automaticActions: false }),
};
for (const [change, apply] of Object.entries(withdrawals)) {
  test(`${change} withholds a finished report without leaving an unread mark, and its history keeps it`, async () => {
    const { reviewDetail } = await import("../src/desktop/run-review.js");
    const { runStem } = await import("../src/run-records.js");
    const { bot, starts, save, reports, view } = await finishedRun(6);
    assert.equal((await view()).unreadReports, 1, "the first visit owes the newest report");
    await apply(bot);
    assert.deepEqual(reports(), []);
    const shown = await view();
    assert.equal(shown.unreadReports, 0);
    assert.deepEqual(shown.missionStarts, starts);
    assert.equal((await reviewDetail(`${bot.id}/${bot.id}/${runStem(starts[0])}`)).report, "Minutes ready.");
    // Withheld reports never crowd out one the chat is owed.
    save(10, { reply: "Requested report" });
    assert.deepEqual(reports(), ["Requested report"]);
    assert.equal((await view()).unreadReports, 1);
  });
}

test("a new name keeps a finished automatic report and its unread mark until the chat has it", async () => {
  const { bot, key, starts, reports, view, directory } = await finishedRun();
  updateBot(bot.id, { name: "Meeting notes" });
  assert.deepEqual(reports(), ["Minutes ready."]);
  assert.equal(directory.automaticDelivery(bot.id, key), "owed");
  assert.equal((await view()).unreadReports, 1);
  await directory.reported(bot.id, starts[0]);
  assert.deepEqual(reports(), []);
  assert.equal((await view()).unreadReports, 0);
});

for (const change of ["editing its instructions", "pausing it"]) {
  test(`${change} keeps a withheld report out of the empty chat's intro, its model context and recall`, async () => {
    const { latestReport } = await import("../src/desktop/renderer/bots-view.js");
    const { botChatBrief } = await import("../src/bots.js");
    const { default: botsFeature } = await import("../src/features/bots.js");
    const { default: learning } = await import("../src/features/learning.js");
    const { saveSession } = await import("../src/sessions.js");
    const { withBotKnowledge } = await import("../src/bot-knowledge.js");
    const { bot, key, save, view } = await finishedRun(0);
    const session = saveSession({ messages: [{ role: "assistant", content: "Quarterly budget minutes." }] }, { scheduledJob: bot.id, scheduledBot: bot.id });
    save(5, { reply: "Requested earlier." });
    save(1, { reply: "Quarterly budget minutes.", automatic: key, sessionId: session.id });
    const context = () => botChatBrief(findJob(bot.id)) + JSON.stringify(botsFeature.handlers.bot_get({ id: bot.id }));
    const recalled = () => withBotKnowledge(bot.id, async () => JSON.stringify([
      await learning.handlers.session_search({ query: "budget" }), await learning.handlers.session_read({ session_id: session.id })]));
    assert.equal(latestReport(await view()).report, "Quarterly budget minutes.");
    assert.equal(context().match(/Quarterly budget minutes/g).length, 2);
    assert.match(await recalled(), /Quarterly.*Quarterly/);
    await withdrawals[change](bot);
    assert.equal(latestReport(await view()).report, "Requested earlier.");
    assert.doesNotMatch(context(), /Quarterly/);
    assert.match(context(), /Report not shared here\. The user can read it in this bot's Activity\./);
    assert.match(context(), /Requested earlier/);
    assert.doesNotMatch(await recalled(), /Quarterly/);
  });
}

// A run that ends without reporting leaves its recovery checkpoint behind.
// Its process is still busy with a model reply when its owner gives up on it.
async function silentRun(t, bot, outcome, mission) {
  const waiting = Promise.withResolvers(), reply = Promise.withResolvers();
  let ended;
  t.after(async () => { reply.resolve(final("Too late.")); await ended; });
  const provider = recordingProvider(final());
  let calls = 0;
  const api = async () => {
    if (!calls++) return callsWith("file_info", { path: "." });
    waiting.resolve();
    return reply.promise;
  };
  const { scheduler } = runner(t, provider, { async runJob(job, { automatic, timeoutMs }) {
    ended = runJobHere(job.id, { limitMs: timeoutMs, ...(automatic && { automatic }),
      createAgent: (ui, deps) => createAgent(ui, { ...deps, processHooks: false, executeLlmCall: api }) });
    await Promise.race([waiting.promise, ended]);
    return { outcome, ...(outcome === "Timed out" && { timeoutMs }) };
  } });
  if (mission) await scheduler.startMission(bot, mission, () => true);
  else { queueBotRun(bot.id); await scheduler.tick(); }
  const { listSessions } = await import("../src/sessions.js");
  const left = listSessions().filter(entry => entry.scheduled === bot.id);
  assert.equal(left.length, 1);
  assert.equal(left[0].recovery, true);
  const run = lastRun(bot.id);
  assert.deepEqual([run.outcome, run.session, run.automatic], [outcome, null, mission?.key]);
  return left[0].id;
}
async function recalls(bot, id, query) {
  const { default: learning } = await import("../src/features/learning.js");
  const { withBotKnowledge } = await import("../src/bot-knowledge.js");
  return withBotKnowledge(bot.id, async () => {
    const found = (await learning.handlers.session_search({ query })).results.some(result => result.session_id === id);
    const read = await learning.handlers.session_read({ session_id: id });
    if (read.error) assert.match(read.error, /No readable saved session/);
    assert.equal(found, !read.error, "search and read agree");
    return found;
  });
}
const inHistory = async (bot, id) => (await import("../src/sessions.js")).listSessions().some(entry => entry.id === id && entry.scheduled === bot.id);

for (const outcome of ["Interrupted", "Crashed", "Timed out"]) {
  test(`an automatic run that ended as ${outcome} is recalled only while its permission holds (#1549)`, async t => {
    const bot = make({ mission: "Summarize the quarterly budget notes." });
    const id = await silentRun(t, bot, outcome, missionFor(bot));
    assert.equal(await recalls(bot, id, "quarterly budget"), true);
    updateBot(bot.id, { mission: "Only list the action items." });
    assert.equal(await recalls(bot, id, "quarterly budget"), false);
    assert.equal(await inHistory(bot, id), true, "the user's own History keeps it");
  });

  test(`a run the user asked for that ended as ${outcome} stays recallable (#1549)`, async t => {
    const bot = make({ mission: "Summarize the quarterly budget notes." });
    const id = await silentRun(t, bot, outcome);
    updateBot(bot.id, { mission: "Only list the action items." });
    assert.equal(await recalls(bot, id, "quarterly budget"), true);
  });
}

test("a memory names the run it was saved in only while the bot may recall that run (#1615, #1549)", async t => {
  const { withBotKnowledge } = await import("../src/bot-knowledge.js");
  const { memorySearchTool, saveMemory } = await import("../src/memory.js");
  const { listSessions } = await import("../src/sessions.js");
  const bot = make({ mission: "Summarize the quarterly budget notes." });
  const id = await silentRun(t, bot, "Interrupted", missionFor(bot));
  const { conversationId } = listSessions().find(entry => entry.id === id);
  const source = () => withBotKnowledge(bot.id, async () =>
    (await memorySearchTool({ name: "budget-server" }, { signal: new AbortController().signal })).memories[0].source);
  withBotKnowledge(bot.id, () => saveMemory({ name: "budget-server", description: "Budget server", type: "fact", content: "It is FIN01.", provenance: "inferred" },
    { learnedFrom: conversationId || id }));
  assert.equal(await source(), "conversation " + id);
  updateBot(bot.id, { mission: "Only list the action items." });
  assert.equal(await source(), undefined);
});

test("a session saved before it named its automatic run needs a run record that permits it (#1549)", async () => {
  const { saveSession } = await import("../src/sessions.js");
  const { bot, key, save } = await finishedRun(0);
  const saved = first => saveSession({ messages: [{ role: "user", content: first }, { role: "assistant", content: "Quarterly budget minutes." }] },
    { scheduledJob: bot.id, scheduledBot: bot.id }).id;
  const automatic = "AUTOMATIC BOT ASSIGNMENT\nPerform the useful local step now.";
  const cutOff = saved(automatic), finished = saved(automatic), asked = saved('BOT RUN: "Minutes", run 1.');
  save(5, { outcome: "Interrupted", automatic: key, sessionId: null });
  save(1, { reply: "Quarterly budget minutes.", automatic: key, sessionId: finished });
  const recalled = async () => { const out = []; for (const id of [cutOff, finished, asked]) out.push(await recalls(bot, id, "budget")); return out; };
  assert.deepEqual(await recalled(), [false, true, true]);
  updateBot(bot.id, { mission: "Only list the action items." });
  assert.deepEqual(await recalled(), [false, false, true]);
  assert.equal(await inHistory(bot, cutOff), true);
});

// The bot's open chat, as the window has it after a start.
async function openChat(bot, { lastPostId, listSaved = true } = {}) {
  const { createBotReports } = await import("../src/desktop/chats/bot-reports.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const posted = [], marks = [];
  const bots = { ...botChatDirectory, reported(...args) { marks.push(botChatDirectory.reported(...args)); } };
  const chat = { id: "chat", botId: bot.id, ui: { message() {} }, reportedRuns: new Set(), unrecordedRuns: [],
    agent: { ready: true, lastPostId, postMessage(post) { posted.push(post.text.split("\n\n").at(-1)); this.lastPostId = post.id; return true; } } };
  const manager = createBotReports({ chats: new Map([[chat.id, chat]]), botChat: () => chat, bots,
    isWorking: () => false, isQuitting: () => false, activeChatId: () => chat.id, now: Date.now, persistList: () => listSaved, emitStatus() {} });
  // The marker is written behind the post.
  async function deliver() {
    manager.deliverRunReports(chat);
    await Promise.all(marks);
  }
  return { chat, posted, deliver };
}

test("a waiting run never makes the chat lose an older automatic report", async () => {
  const { bot, key, save, view, directory } = await finishedRun(0);
  await directory.reported(bot.id, save(30, { reply: "Already read" }));
  save(20, { reply: "Automatic", automatic: key });
  save(10, { reply: "Requested" });
  queueBotRun(bot.id);
  assert.equal(missionFor(findJob(bot.id)), null, "nothing new starts while a run waits");
  assert.equal((await view()).unreadReports, 2);
  const { posted, deliver } = await openChat(bot);
  await deliver();
  edit(bot, { next_run_at: null, run_now_at: undefined });
  await deliver();
  assert.deepEqual(posted, ["Automatic", "Requested"]);
});

test("a report that cannot be checked holds back later ones until the folder returns", async () => {
  const { bot, key, save, view, directory } = await finishedRun(0);
  await directory.reported(bot.id, save(40, { reply: "Already read" }));
  save(30, { reply: "Before" });
  save(20, { reply: "Automatic", automatic: key });
  save(10, { reply: "After" });
  renameSync(bot.workspace, bot.workspace + " away");
  assert.equal(directory.automaticDelivery(bot.id, key), "blocked");
  assert.equal((await view()).unreadReports, 1);
  const { posted, deliver } = await openChat(bot);
  await deliver();
  await deliver();
  assert.deepEqual(posted, ["Before"]);
  assert.equal((await view()).unreadReports, 0);
  renameSync(bot.workspace + " away", bot.workspace);
  assert.equal((await view()).unreadReports, 2);
  await deliver();
  assert.deepEqual(posted, ["Before", "Automatic", "After"]);
  assert.equal((await view()).unreadReports, 0);
});

test("a new schedule keeps earlier automatic reports readable until the instructions change", async () => {
  const { botChatBrief, botRunPrompt } = await import("../src/bots.js");
  const { readScheduledResult } = await import("../src/task-results.js");
  const { withBotKnowledge } = await import("../src/bot-knowledge.js");
  const { bot, starts, reports, directory, key } = await finishedRun();
  updateBot(bot.id, { schedule: "every 2h" });
  assert.deepEqual(reports(), [], "Activity keeps the reports of a scheduled bot");
  assert.equal(directory.automaticDelivery(bot.id, key), "withheld");
  const read = async () => {
    const saved = findJob(bot.id);
    const result = await withBotKnowledge(bot.id, () => readScheduledResult({ id: bot.id, started: starts[0] }));
    return [botChatBrief(saved), botRunPrompt(saved), result.report];
  };
  for (const text of await read()) assert.match(text, /Minutes ready\./);
  updateBot(bot.id, { mission: "Only list the action items." });
  const [chat, run, recalled] = await read();
  for (const text of [chat, run, recalled]) assert.doesNotMatch(text, /Minutes ready/);
  for (const text of [chat, recalled]) assert.match(text, /Report not shared here/);
  assert.doesNotMatch(run, /RECENT RUNS/, "a run after new instructions starts without earlier reports");
});

test("asking a paused bot to run once does not bring back a withheld report", async () => {
  const { bot, key, reports, directory } = await finishedRun();
  updateBot(bot.id, { enabled: false });
  queueBotRun(bot.id);
  assert.equal(directory.automaticDelivery(bot.id, key), "withheld");
  assert.deepEqual(reports(), []);
});

for (const marked of [true, false]) {
  test(`reports in the saved conversation are never posted again after a later withdrawal ${marked ? "with" : "without"} an earlier marker`, async () => {
    const { bot, key, save, reports, view, directory } = await finishedRun(0);
    if (marked) await directory.reported(bot.id, save(30, { reply: "Already read" }));
    save(20, { reply: "Requested" });
    const last = save(10, { reply: "Automatic", automatic: key });
    const before = await openChat(bot, { listSaved: false });
    await before.deliver();
    assert.deepEqual(before.posted, marked ? ["Requested", "Automatic"] : ["Automatic"]);
    updateBot(bot.id, { mission: "Only list the action items." });
    const { chat, posted, deliver } = await openChat(bot, { lastPostId: before.chat.agent.lastPostId });
    await deliver();
    assert.deepEqual(posted, []);
    assert.ok(chat.reportedRuns.has(last), "the saved conversation confirms the marker");
    assert.deepEqual(reports(), []);
    assert.equal((await view()).unreadReports, 0);
    save(1, { reply: "Next" });
    await deliver();
    assert.deepEqual(posted, ["Next"]);
  });
}
