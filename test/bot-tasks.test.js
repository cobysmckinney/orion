// One schedule store and runner for Gizmo and each bot's independent tasks.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { botRoster } from "../src/desktop/renderer/bots-view.js";
import { taskForBot, threadRuns } from "../src/desktop/renderer/task-thread.js";
import { applyChatEvent, createChat } from "../src/desktop/renderer/chat-store.js";
import { taskSource, taskSources } from "../src/task-sources.js";
import fs, { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, removeTree, spyOnFs } from "./helpers/fixture-home.js";

const { home, workspace } = fixtureHome("bot-tasks", { workspace: true, env: {
  API_URL: "https://fixture.invalid/v1", API_KEY: "fixture", MODEL: "fixture", TOOL_MODE: "native",
} });
const { CONFIG_DIR, SCHEDULE_PATH, SCHEDULE_RUNS_DIR } = await import("../src/constants.js");
const { createBotReports } = await import("../src/desktop/chats/bot-reports.js");
const { scheduledEntries, storedProfiles } = await import("../src/bot-tasks.js");
const schedule = await import("../src/schedule.js");
const bots = await import("../src/bots.js");
const { default: feature } = await import("../src/features/bots.js");
const { runJobHere, startScheduler } = await import("../src/scheduler.js");
const { readSkillFile, saveSkillText } = await import("../src/learning/skill-store.js");
const { BRIEF_SCOPE } = await import("../src/daily-brief.js");
const { writeRunRecord, listRunStems, runStem } = await import("../src/run-records.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { listSessions } = await import("../src/sessions.js");
const desktop = await import("../src/desktop/data.js");
const profiles = await import("../src/desktop/bots-data.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { createReplayBuffer } = await import("../src/desktop/chats/replay-buffer.js");
const { historyEntries, showHistory } = await import("../src/agent/history-view.js");
const { toolResultMessage } = await import("../src/protocol.js");
const { reviewDetail } = await import("../src/desktop/run-review.js");
const { markResultsSeen, runNotificationEvent } = await import("../src/desktop/run-summaries.js");
const { REPORT_PAGE_CHARS } = await import("../src/run-report-text.js");
const { saveTaskRun, taskHistory } = await import("../src/task-continuity.js");

beforeEach(() => removeTree(CONFIG_DIR));
const make = (name, extra) => bots.createBot({ name, mission: "Prefer sources with dates.", ...extra });
const fields = (name, botId) => ({ name, botId, schedule: "every 2h", prompt: "Summarize the daily news.", approvalMode: "ask" });
const task = (bot, name = "Digest") => schedule.addJob(fields(name, bot.id));
const readResult = feature.handlers.read_scheduled_result;
function savedRun(job, minute, reply = String(minute), outcome = "Finished") {
  const started = new Date(Date.UTC(2026, 2, 12, 9, minute)).toISOString();
  writeRunRecord(job, { started, finished: started, outcome, reply });
  return started;
}

test("the host checks every invite against the current names and supplies only those profiles", () => {
  const inbox = make("Inbox"), research = make("Research");
  bots.writeNotebook(research.id, "Cite sources.");
  const text = "Ask @Research and @Gizmo.";
  const invited = ids => profiles.invitedBots(text, inbox.id, ids);
  const valid = [research.id, "main"];
  const board = invited(valid);
  assert.equal(board.lead.id, inbox.id);
  assert.equal(board.text, text);
  assert.deepEqual(board.members.map(member => member.id), valid);
  assert.equal(board.members[0].mission, research.prompt);
  assert.equal(board.members[0].notebook, "Cite sources.");
  assert.equal(board.members[1].notebook, undefined);
  for (const ids of [["main", research.id], [inbox.id, "main"], [research.id], [], [...valid, inbox.id]]) {
    assert.throws(() => invited(ids), /mention/);
  }
  assert.throws(() => profiles.invitedBots("/learn @Inbox", null, [inbox.id]), /mention/);
  assert.throws(() => profiles.invitedBots("@Inbox", inbox.id, [inbox.id]), /mention/);
  bots.updateBot(research.id, { name: "Sources" });
  make("Research");
  assert.throws(() => invited(valid), /bot list changed/);
});

test("new tasks stay with their own bot even when another process edits its profile", async () => {
  const a = make("Research", { workspace: home });
  const b = make("Review", { schedule: "every 1h" });
  const other = task(b);
  await Promise.all([
    desktop.createJobFromDesktop(fields("Papers", a.id), workspace),
    desktop.createJobFromDesktop(fields("Industry", a.id), workspace),
    bots.updateBotAsync(a.id, { name: "Scout" }),
  ]);
  const [papers, industry] = bots.tasksOf(a.id).sort((x, y) => y.name.localeCompare(x.name));
  assert.equal(papers.name, "Papers");
  assert.equal(industry.name, "Industry");
  assert.equal(papers.workspace, home, "the task uses its bot's folder");
  assert.equal(bots.findBot(a.id).schedule, null);
  assert.equal(bots.findBot(a.id).name, "Scout");
  assert.equal(schedule.jobRunMode(papers), "auto");
  assert.equal(bots.tasksOf(b.id).length, 1);
  const disk = JSON.parse(readFileSync(SCHEDULE_PATH, "utf8"));
  assert.deepEqual(disk.jobs.map(job => job.id), [a.id, b.id], "an older runner sees only the original jobs");
  assert.equal(disk.jobs[0].bot_tasks.length, 2);
  assert.ok(disk.jobs[0].bot_tasks.every(row => !("ownerBotId" in row)));
  assert.deepEqual(schedule.jobIdsForPruning(), new Set([a.id, b.id, other.id, papers.id, industry.id]));
  await desktop.jobActionFromDesktop(papers.id, "edit", { ...fields("Science", b.id), schedule: "every 1d" });
  await desktop.jobActionFromDesktop(papers.id, "pause");
  assert.equal(schedule.findJob(papers.id).ownerBotId, a.id);
  assert.equal(schedule.findJob(papers.id).enabled, false);
  assert.deepEqual(schedule.findJob(industry.id), industry);
  assert.deepEqual(schedule.findJob(other.id), other);
  assert.equal(bots.findBot(b.id).next_run_at, b.next_run_at);
  assert.equal(desktop.scheduleView().jobs.filter(row => row.botId === a.id).length, 2);
  await assert.rejects(desktop.jobActionFromDesktop(papers.id, "make-bot"), /already belongs/);
  await desktop.jobActionFromDesktop(industry.id, "remove");
  assert.deepEqual(bots.tasksOf(a.id).map(entry => entry.id), [papers.id]);
  assert.equal(bots.findBot(a.id).name, "Scout");
});

test("a starter bot and its first independent task are saved together in the bot's own folder", async () => {
  const firstTask = { ...fields("Daily brief"), schedule: "45 7 * * *", workspace: home };
  const entry = { name: "Briefing", mission: "Summarize the day.", approvalMode: "auto", schedule: null,
    computer: { ownFolder: true, ownBrowser: true }, firstTask };
  const save = overrides => profiles.createBotFromDesktop({ ...entry, ...overrides }, workspace);
  await assert.rejects(save({ firstTask: { ...firstTask, schedule: "bad" } }), /cron|every/i);
  await assert.rejects(save({ firstTask: { ...firstTask, botId: "12345678" } }), /starter task/);
  await assert.rejects(save({ schedule: firstTask.schedule }), /starter task/);
  assert.deepEqual(schedule.readJobs(), []);
  const { created } = await save();
  const [bot, brief] = schedule.readJobs();
  assert.equal(bot.id, created);
  assert.equal(bot.schedule, null);
  assert.deepEqual([brief.name, brief.schedule, brief.ownerBotId, schedule.jobRunMode(brief)], ["Daily brief", "45 7 * * *", created, "auto"]);
  assert.equal(brief.workspace, bot.workspace);
  assert.notEqual(brief.workspace, home);
  assert.notEqual(brief.id, created);
  await desktop.jobActionFromDesktop(brief.id, "remove");
  assert.equal(bots.findBot(created).name, entry.name);
  assert.deepEqual(bots.tasksOf(created), []);
});

const morning = (time = "37 6 * * 1-5", source = "google") => ({
  name: "Daybreak", mission: "Put client meetings first.", schedule: null, starter: "morning-briefing",
  enabled: false, computer: { ownBrowser: true, ownFolder: true },
  firstTask: { name: "Morning briefing", schedule: time, prompt: "Use the morning-briefing skill.",
    enabled: false, scope: BRIEF_SCOPE, briefSource: source },
});

test("the first schedule write is quiet even if saving the Morning briefing skill fails, then retry only finishes the skill", async t => {
  const rename = fs.renameSync;
  const { spy, restore } = spyOnFs(t, "renameSync");
  let firstWrite;
  spy.mock.mockImplementation((from, to) => {
    if (to.endsWith("morning-briefing.md")) {
      firstWrite = schedule.readJobs();
      throw new Error("Out of space");
    }
    return rename(from, to);
  });
  const create = () => profiles.createBotFromDesktop(morning(), workspace);
  let view;
  try { view = await create(); } finally { restore(); }
  const [bot, brief] = schedule.readJobs();
  assert.deepEqual(firstWrite, [bot, brief]);
  assert.equal(view.created, bot.id);
  assert.equal(view.bots[0].briefingSkill, false);
  assert.equal(brief.ownerBotId, bot.id);
  assert.equal(brief.workspace, bot.workspace);
  assert.equal(brief.briefSource, "google");
  assert.equal(brief.scope, BRIEF_SCOPE);
  for (const job of [bot, brief]) {
    assert.equal(job.enabled, false);
    assert.equal(job.next_run_at, null);
    assert.equal(schedule.jobRunMode(job), "ask");
  }
  const ran = [];
  const loop = startScheduler({ now: () => Date.now() + 7 * 86400000, intervalMs: 60000,
    runJob: async job => { ran.push(job.id); return { outcome: "Finished" }; } });
  try { await loop.tick(); } finally { loop.stop(); await loop.idle(); }
  assert.deepEqual(ran, []);
  await desktop.jobActionFromDesktop(brief.id, "edit", { ...morning().firstTask, prompt: "My own changes.", schedule: "12 9 * * 1-5" });
  await bots.updateBotAsync(bot.id, { name: "Renamed", mission: "Start with overdue promises." });
  const edited = schedule.readJobs();
  assert.equal(profiles.botsView().bots[0].briefingSkill, false);
  // A new desktop process sees only the two stores. Nothing about the
  // failed confirmation, including its IDs, is passed to it.
  const restarted = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { botsView, createBotFromDesktop } from ${JSON.stringify(new URL("../src/desktop/bots-data.js", import.meta.url).href)};
    if (botsView().bots[0].briefingSkill) throw new Error("Unexpected skill before retry.");
    const create = () => createBotFromDesktop(${JSON.stringify(morning())}, process.cwd());
    console.log(JSON.stringify(await Promise.all([create(), create()])));`],
  { encoding: "utf8", windowsHide: true, timeout: 30000 });
  assert.equal(restarted.status, 0, restarted.stderr || String(restarted.error));
  const retried = JSON.parse(restarted.stdout);
  for (const result of retried) {
    assert.equal(result.created, bot.id);
    assert.equal(result.reopened, true);
    assert.equal(result.bots[0].briefingSkill, true);
  }
  assert.deepEqual(schedule.readJobs(), edited);
  assert.equal(readSkillFile("morning-briefing"), null);
  withBotKnowledge(bot.id, () => {
    assert.equal(readSkillFile("morning-briefing").meta.version, 1);
    saveSkillText({ name: "morning-briefing", mode: "update", description: "Mine", body: "Do this my way." });
  });
  await create();
  assert.deepEqual(schedule.readJobs(), edited);
  assert.equal(withBotKnowledge(bot.id, () => readSkillFile("morning-briefing")).body.trim(), "Do this my way.");
  assert.equal(desktop.scheduleView().jobs[0].schedule, "12 9 * * 1-5");
  await desktop.jobActionFromDesktop(brief.id, "remove");
  await create();
  assert.deepEqual(bots.tasksOf(bot.id), [], "reopening never restores a removed schedule");
});

test("Morning briefing requires an explicit, read-only, paused task and coalesces two confirmations", async () => {
  const draft = morning();
  const save = fields => profiles.createBotFromDesktop(fields, workspace);
  for (const change of [{ enabled: true }, { enabled: "false" }, { scope: undefined }, { briefSource: undefined }, { briefSource: "unsupported" },
    { schedule: "every 15m" }, { botId: "12345678" }]) {
    await assert.rejects(save({ ...draft, firstTask: { ...draft.firstTask, ...change } }));
  }
  await assert.rejects(save({ ...draft, firstTask: null }));
  await assert.rejects(save({ ...draft, starter: "unsupported" }));
  assert.deepEqual(schedule.readJobs(), []);
  const [a, b] = await Promise.all([save(draft), save(draft)]);
  assert.equal(a.created, b.created);
  assert.equal([a, b].filter(result => result.reopened).length, 1);
  const [bot, brief] = schedule.readJobs();
  assert.equal(schedule.readJobs().length, 2);
  assert.equal(bot.id, a.created);
  assert.deepEqual([brief.enabled, brief.next_run_at, brief.schedule], [false, null, draft.firstTask.schedule]);
  assert.equal(profiles.botsView().bots[0].starter, draft.starter);
  assert.equal(desktop.scheduleView().jobs[0].starter, draft.starter);
  await assert.rejects(desktop.jobActionFromDesktop(brief.id, "resume"), /review|setup/i);
  await assert.rejects(desktop.jobActionFromDesktop(brief.id, "run"), /review|setup/i);
  await assert.rejects(profiles.botActionFromDesktop(bot.id, "resume"), /review|setup/i);
  await assert.rejects(profiles.botActionFromDesktop(bot.id, "run"), /review|setup/i);
  assert.throws(() => bots.updateBot(bot.id, { schedule: "every 30m", enabled: true }), /review|setup/i);
  assert.throws(() => schedule.setJobEnabled(brief.id, true), /review|setup/i);
  assert.deepEqual(schedule.readJobs(), [bot, brief]);
});

test("simultaneous profile saves cannot exceed the bot limit", async () => {
  for (let i = 1; i < 40; i++) make("Scout " + i);
  const saves = await Promise.allSettled(["One", "Two"].map(name => bots.createBotAsync({ name, mission: "Review." })));
  assert.equal(saves.filter(save => save.status === "fulfilled").length, 1);
  assert.match(saves.find(save => save.status === "rejected").reason.message, /At most 40 bots/);
  assert.equal(bots.listBots().length, 40);
});

test("a copied specialist cannot pick up timing or enable a newly added schedule without review", async () => {
  const create = extra => profiles.createBotFromDesktop({ name: "Prices", mission: "Check prices.", schedule: null, firstTask: null,
    workMode: "manual", ...extra }, workspace);
  await assert.rejects(create({ workMode: "yes" }), /preference/);
  await assert.rejects(create({ schedule: "every 2h" }), /without a schedule or starter task/);
  await assert.rejects(create({ firstTask: fields("Another check") }), /without a schedule or starter task/);
  assert.deepEqual(schedule.readJobs(), []);
  const { created } = await create();
  await profiles.botActionFromDesktop(created, "timing", "every 2h");
  const before = bots.findBot(created);
  assert.equal(before.enabled, false);
  assert.equal(before.next_run_at, null);
  await assert.rejects(profiles.botActionFromDesktop(created, "resume-on-demand"), /now has a schedule/);
  assert.deepEqual(bots.findBot(created), before);
});

test("ownership cannot be a task id, unknown id, nested bot or direct job", async () => {
  const bot = make("Scout"), existing = task(bot);
  for (const id of ["bad", "ffffffff0", "00000000", existing.id, false]) {
    await assert.rejects(desktop.createJobFromDesktop(fields("Fake", id), home), /bot/);
  }
  assert.throws(() => schedule.addJob({ ...fields("Invalid", bot.id), kind: "bot" }), /bot/);
  const { ownerBotId, ...stored } = existing;
  assert.equal(ownerBotId, bot.id);
  for (const invalid of [{ ...stored, id: bot.id }, existing, { ...stored, kind: "health" }, { ...stored, bot_tasks: [] }]) {
    assert.throws(() => scheduledEntries([{ ...bot, bot_tasks: [invalid] }]), /Invalid/);
  }
  assert.throws(() => storedProfiles([existing]), /no longer owns/);
  const record = { ...bot, future: 3, bot_tasks: [{ ...stored, future: "preserved" }] };
  assert.deepEqual(storedProfiles(scheduledEntries([record])), [record]);
  const [, rebound] = scheduledEntries([{ ...record, workspace: home }]);
  assert.equal(rebound.workspace, home, "an earlier editor need only update the bot's folder");
  assert.equal(schedule.readJobs().length, 2);
});

test("a specialist's schedule tools use the host's binding, never an owner supplied by the model", () => {
  const a = make("Research"), b = make("Writing");
  const theirs = task(b);
  const tools = feature.handlers;
  const context = { state: { botId: a.id }, approvalMode: () => "ask" };
  const result = tools.schedule_task({ ...fields("Papers", b.id), approvalMode: "auto" }, context);
  assert.equal(result.bot_id, a.id);
  assert.equal(schedule.jobRunMode(schedule.findJob(result.id)), "ask");
  assert.deepEqual(tools.list_scheduled_tasks({}, context).jobs.map(job => job.id), [result.id]);
  assert.equal(tools.list_scheduled_tasks().count, 2);
  assert.match(tools.update_scheduled_task({ id: theirs.id, name: "Oops" }, context).error, /No scheduled task/);
  assert.match(tools.cancel_scheduled_task({ id: theirs.id }, context).error, /No scheduled task/);
  assert.equal(theirs.name, schedule.findJob(theirs.id).name);
  const info = tools.bot_get({ id: a.id });
  assert.equal(info.tasks[0].id, result.id);
  assert.equal(info.task_count, 1);
  assert.equal(info.browser_profile, "shared");
  assert.match(feature.context().text, /Research \(manual\) \+ 1 separate task/);
  assert.match(bots.botChatBrief(a), /Mission schedule: manual[\s\S]*Papers/);
  assert.doesNotMatch(bots.botChatBrief(a), /runs only when asked/);
  assert.doesNotMatch(bots.botChatBrief(b), /Papers/);
  assert.equal(tools.schedule_task(fields("No"), { ...context, headless: () => true }).not_executed, true);
  assert.equal(tools.cancel_scheduled_task({ id: result.id }, context).action, "task_cancelled");
  assert.equal(bots.tasksOf(a.id).length, 0);
});

test("a scheduled task uses its bot's instructions and notebook and leaves the result with the task", async () => {
  const bot = make("Scout", { approvalMode: "auto" }), other = make("Writer");
  const job = task(bot, "Papers");
  task(bot, "Other task");
  bots.writeNotebook(bot.id, "- Read the paper, including its appendix.");
  bots.writeNotebook(other.id, "- This belongs to a different bot.");
  let prompt;
  const executeLlmCall = async messages => {
    if (prompt) return finishReply({ role: "assistant", content: "Two articles found." }, "stop");
    prompt = messages.find(message => message.role === "user")?.content;
    return finishReply({ role: "assistant", content: null, tool_calls: [{ id: "note", type: "function",
      function: { name: "bot_notebook", arguments: JSON.stringify({ id: bot.id, notebook: "- Read the appendix. Two articles found." }) } }] }, "tool_calls");
  };
  const result = await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...options, executeLlmCall, loadCustomTools: async () => [] }),
  });
  assert.equal(result.outcome, "Finished");
  assert.match(prompt, /BOT RUN: "Scout"[\s\S]*Prefer sources with dates[\s\S]*SCHEDULED TASK: "Papers"[\s\S]*Summarize the daily news/);
  assert.match(prompt, /including its appendix/);
  assert.doesNotMatch(prompt, /Other task|different bot/);
  assert.match(bots.readNotebook(bot.id), /Two articles found/);
  assert.equal(bots.getActiveBotRun(), null);
  assert.equal(listRunStems(bot.id).length, 0);
  assert.equal(listRunStems(job.id).length, 1);
  const report = bots.unreportedRuns(bot.id).runs[0];
  assert.equal(report.taskId, job.id);
  assert.ok(report.notebookVersion);
  assert.match(bots.runReportPost(report).text, /Papers[\s\S]*Two articles found/);
  assert.equal(bots.recentRuns(bot.id)[0].session, result.sessionId);
  assert.equal(listSessions().find(item => item.id === result.sessionId).scheduled, job.id);
  assert.equal(profiles.withoutBotSessions(listSessions()).length, 0);
  assert.equal(profiles.botsView().bots.find(item => item.id === bot.id).unreadReports, 1);
  const saved = desktop.scheduleView().jobs.find(item => item.id === job.id);
  assert.equal(saved.newResults, 1);
  assert.deepEqual(saved.runStarts, [report.started]);
  assert.deepEqual(profiles.botChatDirectory.reports(bot.id), { runs: [], earlier: 0 });
  assert.equal((await withBotKnowledge(bot.id, () => readResult({ id: job.id }))).report, "Two articles found.");
  assert.equal(bots.unreportedRunCount(other.id), 0);
  await bots.markRunsReportedAsync(bot.id, report.started);
  assert.equal(bots.unreportedRunCount(bot.id), 0);
  await bots.deleteBotAsync(bot.id);
  assert.equal(profiles.withoutBotSessions(listSessions())[0].id, result.sessionId);
  assert.equal(listRunStems(job.id).length, 0);
  assert.deepEqual(schedule.readJobs(), [other]);
});

test("a mission and two tasks keep separate histories and read positions across refresh and removal of the timing", async () => {
  const bot = make("Scout", { schedule: "0 9 * * 1" });
  const one = task(bot, "Papers"), two = task(bot, "Travel");
  const main = schedule.addJob(fields("Papers"));
  const first = savedRun(one, 1);
  const second = savedRun(two, 2);
  const mission = savedRun(bot, 3);
  const latest = savedRun(one, 4);
  const separate = savedRun(main, 5);
  const data = await profiles.botsViewAsync();
  const view = await desktop.scheduleViewAsync();
  assert.ok(!data.error, data.error);
  assert.ok(!view.error, view.error);
  assert.deepEqual(data.bots[0].runStarts, profiles.botsView().bots[0].runStarts);
  assert.deepEqual(view.jobs.map(job => job.runStarts), desktop.scheduleView().jobs.map(job => job.runStarts));
  const { bots: [profile], mainBot } = botRoster(data, view.jobs);
  assert.deepEqual(profile.runStarts, [mission]);
  assert.deepEqual(threadRuns(profile).map(run => run.report), ["3"]);
  assert.deepEqual(threadRuns(taskForBot(profile, one.id)).map(run => run.started), [latest, first]);
  assert.deepEqual(threadRuns(taskForBot(profile, two.id)).map(run => run.started), [second]);
  assert.deepEqual(threadRuns(taskForBot(mainBot, main.id)).map(run => run.started), [separate]);
  assert.equal(taskForBot(mainBot, one.id), undefined);
  assert.equal(taskForBot(profile, main.id), undefined);
  assert.equal(profile.unreadReports, 3);
  assert.equal(mainBot.unreadReports, 1);
  assert.deepEqual(profiles.botChatDirectory.reports(bot.id), { runs: [], earlier: 0 });
  const newer = savedRun(one, 6);
  await desktop.jobActionFromDesktop(one.id, "seen", latest);
  const fresh = () => desktop.scheduleView().jobs.find(job => job.id === one.id).newResults;
  assert.equal(fresh(), 1, "a run that arrived while opening the older one is still new");
  await desktop.jobActionFromDesktop(one.id, "seen", first);
  await desktop.jobActionFromDesktop(one.id, "seen", "2099-01-01T00:00:00.000Z");
  assert.equal(fresh(), 1, "neither an older marker nor an invented time can change the position");
  const updated = await desktop.jobActionFromDesktop(one.id, "seen", newer);
  assert.equal(fresh(), 0);
  assert.equal(botRoster(data, updated.jobs).bots[0].unreadReports, 2, "a timetable refresh updates the roster");
  await profiles.botActionFromDesktop(bot.id, "seen", mission);
  assert.equal(profiles.botsView().bots[0].unreadReports, 1);
  assert.equal(desktop.scheduleView().jobs.find(job => job.id === two.id).newResults, 1);
  bots.updateBot(bot.id, { schedule: null });
  assert.deepEqual(profiles.botChatDirectory.reports(bot.id).runs, []);
  assert.deepEqual(profiles.botsView().bots[0].runStarts, [mission]);
  assert.equal((await withBotKnowledge(bot.id, () => readResult({ id: bot.id }))).report, "3");
});

test("only the on-demand mission's own skip appears in its chat report", () => {
  const bot = make("Dispatch"), job = task(bot);
  const started = new Date(Date.UTC(2026, 2, 12, 9)).toISOString();
  const record = (item, kind, reason) => writeRunRecord(item, { started, finished: started, outcome: "Blocked",
    approval: { mode: "auto", refused: 1 }, review: { skipped: 1, lastSkipped: { kind, reason } } });
  record(bot, "make_directory", "rule");
  record(job, "edit_file", "managed");
  const { runs } = profiles.botChatDirectory.reports(bot.id);
  assert.equal(runs.length, 1);
  const { text } = profiles.botChatDirectory.post(runs[0]);
  assert.match(text, /Dispatch skipped “Create a folder”\. A shared Ask rule requires your approval\. Background runs can’t wait for an answer\./);
  assert.doesNotMatch(text, /Edit a file|computer’s policy/);
});

test("an old task notification addresses just its saved result without moving the first read position", async () => {
  const bot = make("Scout"), job = task(bot);
  const first = savedRun(job, 1, "First report");
  const dir = join(SCHEDULE_RUNS_DIR, job.id);
  const event = runNotificationEvent(job, { runRecord: join(dir, runStem(first) + ".md") });
  for (let i = 2; i <= 5; i++) savedRun(job, i);
  assert.deepEqual(event, { type: "open-run", jobId: job.id, botId: bot.id, thread: true, started: first });
  assert.equal(desktop.newResultCount(job.id), 1);
  const result = await reviewDetail([event.botId, event.jobId, runStem(event.started)].join("/"));
  assert.equal(result.report, "First report");
  assert.equal(desktop.newResultCount(job.id), 1);
  assert.equal(fs.existsSync(join(dir, ".seen")), false);
});

test("notifications keep on-demand missions in chat and only forward validated run times to task threads", () => {
  const job = { id: "abcdef12" };
  const started = "2026-03-12T09:01:02.345Z";
  const saved = { runRecord: join("private", runStem(started) + ".md") };
  const thread = { type: "open-run", jobId: job.id, botId: null, thread: true };
  assert.deepEqual(runNotificationEvent(job, saved), { ...thread, started });
  assert.deepEqual(runNotificationEvent({ ...job, kind: "event" }, saved), { ...thread, started });
  const mission = { ...job, kind: "bot" };
  assert.deepEqual(runNotificationEvent(mission, saved), { ...thread, botId: job.id, thread: false });
  assert.deepEqual(runNotificationEvent({ ...mission, missionThread: true }, saved), { ...thread, botId: job.id, started });
  assert.deepEqual(runNotificationEvent(job), thread);
  for (const runRecord of [null, 1, "notes.md", "2026-02-30T09-01-02-345Z.md"]) {
    assert.deepEqual(runNotificationEvent({ ...job, ownerBotId: "unknown" }, { runRecord }), thread);
  }
});

test("task read positions preserve old timestamps, serialize concurrent visits and recover damage", async () => {
  const job = schedule.addJob(fields("Inbox summary"));
  const old = savedRun(job, 1), next = savedRun(job, 2), latest = savedRun(job, 3);
  const dir = join(SCHEDULE_RUNS_DIR, job.id);
  const marker = join(dir, ".seen");
  fs.writeFileSync(marker, old + "\n");
  assert.equal(desktop.newResultCount(job.id), 2);
  await Promise.all([markResultsSeen(job.id, latest), markResultsSeen(job.id, next)]);
  assert.equal(readFileSync(marker, "utf8"), latest + "\n");
  assert.equal(desktop.newResultCount(job.id), 0);
  fs.writeFileSync(marker, "damaged");
  assert.equal(desktop.newResultCount(job.id), 1);
  await markResultsSeen(job.id, next);
  assert.equal(readFileSync(marker, "utf8"), next + "\n");
  assert.ok(fs.readdirSync(dir).some(name => name.startsWith(".seen.unreadable-")));
});

test("only displaying the latest saved report clears New, without acknowledging a failure", async () => {
  const { reviewList } = await import("../src/desktop/run-review.js");
  const bot = make("Research"), job = task(bot);
  const first = savedRun(job, 1, "First");
  for (let i = 2; i < 4; i++) savedRun(job, i);
  const checked = new Date(Date.UTC(2026, 2, 12, 9, 4)).toISOString();
  await saveTaskRun(job, { started: checked, finished: checked, outcome: "Finished", reply: "Checked." },
    { checks: [{ key: "file", hash: "one", label: "File" }] }, [], writeRunRecord);
  const before = taskHistory(job.id);
  assert.equal(before.verified.at, checked);
  const latest = savedRun(job, 5, "Unresolved", "Failed");
  const id = started => [bot.id, job.id, runStem(started)].join("/");
  const marker = join(SCHEDULE_RUNS_DIR, job.id, ".seen");
  const unread = () => {
    assert.equal(desktop.newResultCount(job.id), 1);
    assert.equal(fs.existsSync(marker), false);
  };
  const displayed = async (started, owner = bot.id) => {
    const view = await desktop.jobActionFromDesktop(job.id, "seen", { owner, started });
    return view.jobs.find(row => row.id === job.id).newResults;
  };
  const outstanding = async () => assert.deepEqual((await reviewList()).items.map(row => row.id), [id(latest)]);
  unread();
  await outstanding();
  assert.equal((await reviewDetail(id(first))).report, "First");
  assert.equal(await displayed(first), 1);
  unread();
  await assert.rejects(reviewDetail(id(latest), 1), /Invalid report page/);
  unread();
  assert.equal((await reviewDetail(id(latest))).report, "Unresolved");
  unread(); // Loading a record alone is not a display.
  assert.equal(await displayed(latest, "main"), 1);
  unread();
  assert.equal(await displayed(latest), 0);
  assert.equal(readFileSync(marker, "utf8"), latest + "\n");
  await outstanding();
  assert.deepEqual(taskHistory(job.id), before);
  assert.equal(fs.existsSync(join(CONFIG_DIR, "reviewed-runs.json")), false);
});

test("a stale display cannot mark another owner's result, an on-demand mission or a newer run seen", async () => {
  const bot = make("Research"), job = task(bot), main = schedule.addJob(fields("Digest"));
  const manual = savedRun(bot, 1);
  await profiles.botActionFromDesktop(bot.id, "seen", { owner: bot.id, started: manual });
  assert.equal(fs.existsSync(join(SCHEDULE_RUNS_DIR, bot.id, ".seen")), false);
  const started = savedRun(job, 1);
  const also = savedRun(main, 1);
  assert.equal(started, also);
  await reviewDetail([bot.id, job.id, runStem(started)].join("/"));
  savedRun(job, 2);
  await desktop.jobActionFromDesktop(job.id, "seen", { owner: bot.id, started });
  await desktop.jobActionFromDesktop(main.id, "seen", { owner: bot.id, started });
  for (const id of [job.id, main.id]) assert.equal(fs.existsSync(join(SCHEDULE_RUNS_DIR, id, ".seen")), false);
  await desktop.jobActionFromDesktop(main.id, "seen", { owner: "main", started });
  assert.equal(desktop.newResultCount(main.id), 0);
  assert.equal(desktop.newResultCount(job.id), 1);
  bots.updateBot(bot.id, { schedule: "every 1h" });
  const mission = savedRun(bot, 3);
  await profiles.botActionFromDesktop(bot.id, "seen", { owner: bot.id, started: mission });
  assert.equal(desktop.newResultCount(bot.id), 0);
  assert.equal(desktop.newResultCount(job.id), 1);
});

test("only an on-demand mission reports in chat, including when a named task ran more recently", () => {
  const bot = make("Scout");
  const one = task(bot);
  savedRun(bot, 1, "Manual");
  savedRun(one, 2, "Scheduled");
  const messages = [];
  const chat = { botId: bot.id, agent: { ready: true, postMessage: post => (messages.push(post.text), true) },
    ui: {}, reportedRuns: new Set(), unrecordedRuns: [] };
  const reports = createBotReports({ bots: profiles.botChatDirectory, isWorking: () => false, isQuitting: () => false,
    activeChatId: () => chat.id, persistList: () => false, emitStatus: () => {}, now: Date.now });
  assert.equal(reports.deliverRunReports(chat), 1);
  assert.match(messages[0], /Manual/);
  assert.doesNotMatch(messages[0], /Scheduled/);
  savedRun(one, 3);
  assert.equal(reports.deliverRunReports(chat), 0);
  assert.equal(messages.length, 1);
});

test("a report read is owner-scoped, paged, and pinned across newer runs, renames and task promotion", async () => {
  const bot = make("Scout");
  const one = task(bot);
  const main = schedule.addJob(fields("Watch"));
  const long = "x".repeat(REPORT_PAGE_CHARS - 1) + "🕰 end";
  const first = savedRun(main, 1, long);
  const other = savedRun(one, 2, "Specialist only");
  const result = await readResult({ id: main.id });
  assert.equal(result.owner, "main");
  assert.equal(result.pages, 2);
  savedRun(main, 3, "Today");
  schedule.updateJob(main.id, { name: "Prices" });
  assert.equal((await readResult({ id: main.id })).report, "Today");
  assert.equal((await readResult({ id: main.id, previous: 1 })).started, first);
  const next = await readResult({ id: main.id, started: first, page: 1 });
  assert.equal(result.report + next.report, long);
  assert.equal(next.task, "Prices");
  for (const args of [{ previous: -1 }, { previous: 50 }, { previous: 1.2 }, { page: -1 }, { page: 1 }, { started: other },
    { started: "../file" }, { started: first, previous: 1 }]) assert.ok((await readResult({ id: main.id, ...args })).error);
  assert.ok((await readResult({ id: one.id, owner: bot.id })).error);
  assert.ok((await withBotKnowledge(bot.id, () => readResult({ id: main.id, owner: "main" }))).error);
  const owned = await withBotKnowledge(bot.id, () => readResult({ id: one.id }));
  assert.equal(owned.report, "Specialist only");
  assert.equal(owned.owner, bot.id);
  const key = "main/" + main.id + "/" + first.replace(/[:.]/g, "-");
  assert.equal((await reviewDetail(key, 1)).report, next.report);
  const whileReading = readResult({ id: main.id });
  bots.botFromScheduledTask(main.id);
  assert.ok((await whileReading).error);
  assert.ok((await readResult({ id: main.id, started: first })).error);
  await assert.rejects(reviewDetail(key), /no longer available/);
});

test("a long error list leaves room for the source while the panel keeps every error", async () => {
  const job = schedule.addJob(fields("Daily summary"));
  const started = "2026-03-10T12:00:00.000Z";
  const errors = Array.from({ length: 20 }, (_, i) => `Issue ${i} ${"x".repeat(990)}`);
  writeRunRecord(job, { started, finished: started, outcome: "Failed", reply: "Incomplete.", errors });
  const result = await readResult({ id: job.id });
  assert.equal(result.errorCount, errors.length);
  assert.deepEqual(result.errors, errors.slice(0, 3));
  assert.equal(taskSource("read_scheduled_result", result)?.started, started);
  const detail = await reviewDetail("main/" + job.id + "/" + listRunStems(job.id)[0]);
  assert.deepEqual(detail.errors, errors);
});

test("a real bot answer gets one source from the host read, live and on reload, with no report post", async t => {
  const bot = make("Scout");
  const job = task(bot, "Morning price check");
  const started = savedRun(job, 1, "Atlas has it for $279.");
  const source = { owner: bot.id, taskId: job.id, task: job.name, started };
  const events = [];
  const agent = createAgent(createDesktopUI(event => events.push(event)), { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async messages => messages.some(message => message.role === "tool")
      ? finishReply({ role: "assistant", content: "Yes, $279." }, "stop")
      : finishReply({ role: "assistant", content: null, tool_calls: [{ id: "read", type: "function",
        function: { name: "read_scheduled_result", arguments: JSON.stringify({ id: job.id }) } }] }, "tool_calls") });
  await agent.start();
  t.after(() => agent.quit());
  agent.featureAction("bindBotChat", bot.id);
  await agent.submit("Was the price under $300?");
  const read = events.find(event => event.type === "step-finish");
  assert.deepEqual(read?.source, source);
  let chat = applyChatEvent(createChat("chat"), { type: "run-start", seq: 1 });
  const id = chat.currentTurn;
  chat = applyChatEvent(chat, read);
  chat = applyChatEvent(chat, { type: "message", entry: { id: 2, role: "SYSTEM", text: "A note" } });
  chat = applyChatEvent(chat, { type: "message", entry: { id: 3, role: "ORION", text: "Yes, $279." } });
  chat = applyChatEvent(chat, { type: "finished" });
  assert.deepEqual(chat.turns[id].sources, [source]);
  const restored = historyEntries(agent.sessionSnapshot().messages);
  assert.deepEqual(restored.filter(entry => entry.sources), [{ role: "ORION", text: "Yes, $279.", sources: [source] }]);
  assert.ok(!restored.some(entry => entry.role === "RUN REPORT"));
  assert.equal(bots.pendingChat(bot.id).length, 1);
  assert.equal(desktop.scheduleView().jobs[0].newResults, 1, "a model read does not stand in for a user visit");
  await agent.submit("/save");
  const manual = listSessions().find(session => !session.recovery);
  savedRun(job, 2, "A different price.");
  events.length = 0;
  await agent.submit(`/resume ${manual.id}`);
  const batches = events.filter(event => event.type === "history");
  const answer = batches.flatMap(event => event.entries).find(entry => entry.text === "Yes, $279.");
  assert.deepEqual(answer?.sources, [source]);
  const reopened = batches.reduce((chat, event) => applyChatEvent(chat, event), createChat("restored"));
  assert.deepEqual(reopened.entries.find(entry => entry.text === "Yes, $279.")?.sources, [source]);
});

test("report sources count toward history batch and replay limits without changing the live rows", () => {
  const sources = [{ owner: "main", taskId: "ab12cd34", task: "Prices", started: "2026-03-10T12:00:00.000Z" }];
  const events = [];
  const ui = createDesktopUI(event => events.push(event));
  ui.restoreMessages([{ role: "HISTORY", text: "x".repeat(255_960) }, { role: "ORION", text: "Yes.", sources }]);
  const batches = events.filter(event => event.type === "history");
  assert.equal(batches.length, 2);
  const answer = batches[1].entries[0];
  assert.deepEqual(answer.sources, sources);

  const followUp = { id: 3, role: "HISTORY", text: "Thanks." };
  const batch = { type: "history", entries: [answer, followUp] };
  const replay = createReplayBuffer({ events: 10, chars: 160 });
  replay.push(batch);
  assert.deepEqual(replay.view().events[0].entries, [followUp]);
  assert.equal(batch.entries.length, 2);
  replay.push({ type: "message", entry: { id: 4, role: "ORION", text: "Sure." } });
  assert.equal(replay.view().events.length, 2, "evicted sources no longer count");
});

test("Gizmo keeps its own scheduled result across a mid-task correction and reload", async t => {
  const job = schedule.addJob(fields("Inbox summary"));
  const started = savedRun(job, 1, "Finance asked for the March invoice.");
  const events = [];
  const read = Promise.withResolvers(), release = Promise.withResolvers();
  const agent = createAgent(createDesktopUI(event => events.push(event)), { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async messages => {
      const result = messages.find(message => message.tool_call_id === "inbox");
      if (result && !JSON.stringify(messages).includes("Just the document name.")) {
        read.resolve(true);
        await release.promise;
        return finishReply({ role: "assistant", content: "Outdated answer" }, "stop");
      }
      if (result) return finishReply({ role: "assistant", content: result.content.includes("March invoice") ? "The March invoice." : "Unavailable." }, "stop");
      return finishReply({ role: "assistant", content: null, tool_calls: [{ id: "inbox", type: "function",
        function: { name: "read_scheduled_result", arguments: JSON.stringify({ id: job.id }) } }] }, "tool_calls");
    } });
  await agent.start();
  t.after(() => agent.quit());
  const run = agent.submit("What did Finance ask for in my inbox summary?");
  try {
    assert.equal(await Promise.race([read.promise, run.then(() => false)]), true, "Expected a scheduled read");
    await agent.submit(`/update ${agent.sessionSnapshot().taskEvidence.taskId} Just the document name.`);
  } finally { release.resolve(); }
  await run;
  const source = { owner: "main", taskId: job.id, task: job.name, started };
  assert.deepEqual(events.find(event => event.type === "step-finish")?.source, source);
  const receipt = events.find(event => event.type === "finished")?.receipt;
  assert.ok(receipt?.id);
  assert.deepEqual(historyEntries(agent.conversation).at(-1), { role: "ORION", text: "The March invoice.", sources: [source] });
  await agent.submit("/save");
  const manual = listSessions().find(session => !session.recovery);
  events.length = 0;
  await agent.submit(`/resume ${manual.id}`);
  const rows = events.filter(event => event.type === "history").flatMap(event => event.entries);
  const answer = rows.find(row => row.text === "The March invoice.");
  assert.deepEqual(answer?.sources, [source]);
  assert.deepEqual(answer.receipt, receipt);
  assert.deepEqual(rows.filter(row => row.receipt), [answer]);
});

test("sources survive bridge replay, exclude model prose and other tools, and stay in their own answer", () => {
  const started = "2026-03-12T09:00:00.000Z";
  const source = { owner: "main", taskId: "ab12cd34", task: "Prices", started };
  const read = toolResultMessage({ name: "read_scheduled_result", args: { id: source.taskId } }, { ...source, report: "Found it." }, "bridge");
  const reply = content => ({ role: "assistant", content });
  const ask = { role: "user", content: "Where?" };
  const shown = historyEntries([ask, read, read, reply("Here."), ask, reply(JSON.stringify(source)),
    toolResultMessage({ name: "read_file", args: {} }, source, "bridge"), reply("No source.")], { bridge: true });
  assert.deepEqual(shown.filter(entry => entry.sources), [{ role: "ORION", text: "Here.", sources: [source] }]);
  const preview = [];
  showHistory({ message: (role, text, options) => preview.push({ role, text, ...options }) },
    [ask, read, reply("Here.")], { bridge: true, preview: true });
  assert.deepEqual(preview, [{ role: "HISTORY", text: "Where?", attachmentNames: [] }, { role: "ORION", text: "Here.", sources: [source] }]);
  // A correction applied during a run still belongs to the original answer.
  // An ordinary request following a cancelled read must not inherit its link.
  const update = { role: "user", content: "Just the price.", follow_up: true };
  const revised = historyEntries([ask, read, update, reply("$279.")], { bridge: true });
  assert.deepEqual(revised.at(-1), { role: "ORION", text: "$279.", sources: [source] });
  assert.deepEqual(historyEntries([ask, read, ask, reply("New request.")]).at(-1), { role: "ORION", text: "New request." });
  assert.equal(taskSource("read_file", source), null);
  for (const patch of [{ error: "missing" }, { owner: null }, { started: "2026-02-30T09:00:00.000Z" }, { taskId: "../file" }]) {
    assert.equal(taskSource("read_scheduled_result", { ...source, ...patch }), null);
  }
  assert.deepEqual(taskSources([source, source]), [source]);
});

for (const blocked of ["folder", "record", "legacy"]) {
  test(`a busy report ${blocked} never lets another task advance the delivery marker past it`, t => {
    const bot = make("Scout"), one = task(bot, "Papers"), two = task(bot, "Travel");
    const report = (job, started, reply) => writeRunRecord(job, { started, finished: started, outcome: "Finished", reply });
    const md = report(one, "2026-03-12T09:00:00.000Z", "First");
    report(two, "2026-03-12T09:01:00.000Z", "Second");
    if (blocked === "legacy") fs.unlinkSync(md.replace(/\.md$/, ".json"));
    const messages = [];
    const chat = { botId: bot.id, ui: {}, reportedRuns: new Set(), unrecordedRuns: [],
      agent: { ready: true, postMessage: post => { messages.push(post.text); return true; } } };
    const reports = createBotReports({
      bots: { reports: bots.unreportedRuns, post: run => ({ text: run.report }), reported: bots.markRunsReported },
      isQuitting: () => false, isWorking: () => false, now: Date.now, activeChatId: () => null, persistList: () => true, emitStatus() {},
    });
    const path = join(SCHEDULE_RUNS_DIR, one.id);
    const method = blocked === "folder" ? "readdirSync" : "readFileSync";
    const read = fs[method];
    const { spy, restore } = spyOnFs(t, method);
    spy.mock.mockImplementation((file, ...args) => {
      if (file === path || file === md || (file === md.replace(/\.md$/, ".json") && blocked !== "legacy")) {
        throw Object.assign(new Error("temporarily unavailable"), { code: "EBUSY" });
      }
      return read(file, ...args);
    });
    try { assert.equal(reports.deliverRunReports(chat), 0); }
    finally { restore(); }
    assert.equal(reports.deliverRunReports(chat), 2);
    assert.deepEqual(messages, ["First", "Second"]);
    assert.equal(bots.unreportedRunCount(bot.id), 0);
  });
}

test("confirmation reports a busy schedule as unconfirmed so the saved chat can retry", async t => {
  const bot = make("Scout");
  const read = readFileSync;
  const { spy, restore } = spyOnFs(t, "readFileSync");
  spy.mock.mockImplementation((path, ...args) => {
    if (path === SCHEDULE_PATH) throw Object.assign(new Error("read failed"), { code: "EIO" });
    return read(path, ...args);
  });
  const started = "2026-03-12T09:00:00.000Z";
  try { assert.equal(await profiles.botChatDirectory.reported(bot.id, started), false); }
  finally { restore(); }
  assert.equal(await profiles.botChatDirectory.reported(bot.id, started), true);
});

test("the bot merges reports across jobs in time order and each task retains its own history", () => {
  const bot = make("Scout", { schedule: "0 9 * * 1" });
  const one = task(bot, "Papers"), two = task(bot, "Travel"), other = task(make("News"));
  const report = (job, minutes) => {
    const started = new Date(Date.UTC(2026, 2, 12, 9, minutes)).toISOString();
    writeRunRecord(job, { started, finished: started, outcome: "Finished", reply: String(minutes) });
  };
  report(one, 1); report(two, 2); report(one, 3); report(bot, 4); report(other, 5);
  assert.deepEqual(bots.unreportedRuns(bot.id).runs.map(run => run.report), ["1", "2", "3", "4"]);
  const history = bots.recentRuns(bot.id);
  assert.deepEqual(history.map(run => run.taskName), [undefined, "Papers", "Travel", "Papers"]);
  assert.deepEqual(bots.recentRuns(one.id).map(run => run.report), ["3", "1"]);
  bots.markRunsReported(bot.id, history[2].started);
  assert.deepEqual(bots.unreportedRuns(bot.id).runs.map(run => run.report), ["3", "4"]);
  assert.equal(bots.unreportedRunCount(other.ownerBotId), 1);
  const roster = botRoster(profiles.botsView(), desktop.scheduleView().jobs);
  assert.equal(roster.entries.find(entry => entry.item.name === "Travel").owner.id, bot.id);
});
