// Real chats and stores, an isolated home and a scripted model. No users,
// connected accounts or desktop notifications are involved.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("bot-outreach");
const { APPROVALS_PATH, ARTIFACTS_DIR, BOTS_DIR, CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { DAY, MINUTE, outreachDecision, recentExchange } = await import("../src/agent/outreach.js");
const { createBot, deleteBot, notebookHistory, pendingChat, updateBot, writeNotebook } = await import("../src/bots.js");
const { reviewBotChat } = await import("../src/bot-chat-review.js");
const { DEFAULT_MISSION } = await import("../src/bot-tasks.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
const { botChatDirectory, createBotFromDesktop, botActionFromDesktop, instructionHistoryView, restoreInstructionsFromDesktop } = await import("../src/desktop/bots-data.js");
const { editorForm, saveBotProfile } = await import("../src/desktop/renderer/bot-editor.js");
const { forBot } = await import("../src/desktop/data.js");
const { suggestionFromDesktop } = await import("../src/desktop/learning-data.js");
const { actionsEnabled } = await import("../src/automatic-work.js");
const { inferredSpecialty } = await import("../src/bot-specialty.js");
const { automaticOptions, setAutomaticFolder } = await import("../src/desktop/automatic-settings.js");
const { createPreferences } = await import("../src/desktop/preferences.js");
const { createBotOutreach } = await import("../src/desktop/outreach.js");
const { openWorkActions } = await import("../src/desktop/open-work.js");
const { activeReply } = await import("../src/desktop/replies.js");
const { openWorkStore, WORK_LIMIT } = await import("../src/open-work.js");
const { actionAvailable, claimAction, claimOpportunity, finishOpportunity, outreachStore, withinLimits } = await import("../src/desktop/outreach-state.js");
const { fingerprint } = await import("../src/desktop/outreach-sources.js");
const { reviewed, reviewId } = await import("../src/run-issues.js");
const { addJob, queueJobRun, readJobs, updateJobs } = await import("../src/schedule.js");
const { recoverInterruptedJobs } = await import("../src/scheduler-lock.js");
const { runStem, writeRunRecord } = await import("../src/run-records.js");
const { machinePolicy } = await import("../src/machine-policy.js");
const { saveConfig, saveConfigAsync } = await import("../src/config.js");
const { eventTarget } = await import("../src/event-sources.js");
const { armEventTask, eventDefinition } = await import("../src/event-triggers.js");
const { markResultsSeen } = await import("../src/desktop/run-summaries.js");
const { callsWith, final, recordingProvider } = await import("./helpers/model-replies.js");

const mission = "Prepare launch slides for the board meeting tomorrow morning.";
const make = (name = "Planner", instructions = mission, own = false) =>
  createBot({ name, mission: instructions, workspace, computer: { ownBrowser: false, ownFolder: own } });
const answer = (evidence = "launch slides", message = "For tomorrow’s board slides, should I use the April or May forecast?") =>
  ({ decision: "message", evidence, message });
const later = (evidence, time) => ({ decision: "later", evidence, at: new Date(time).toISOString() });
const quiet = { decision: "quiet" };
const followUps = chat => chat.agent.conversation.filter(row => row.role === "assistant").map(row => row.content);

function notebookTime(id, time) {
  const edited = new Date(time);
  utimesSync(join(BOTS_DIR, `${id}.md`), edited, edited);
}

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig);
});

async function watch(bot, scope = "names") {
  const { folder } = automaticOptions().find(entry => entry.id === bot.id);
  return setAutomaticFolder(bot.id, folder.revision, scope);
}

// Existing positive cases exercise an opted-in profile. Consent tests use
// the saved state unchanged, including the absence of a preferences file.
async function desktop(t, decide, { chatReply, ...overrides } = {}) {
  const preferences = createPreferences();
  if (!overrides.savedOnly) {
    if (!preferences.read().automaticChoiceMade) await preferences.set({ automaticFollowUps: true, automaticActions: true });
    for (const bot of automaticOptions()) {
      if (bot.folder?.path && bot.folder.scope === "off" && !bot.folder.changed) {
        await watch(bot, bot.assignment && preferences.read().automaticActions ? "documents" : "names");
      }
    }
  }
  let time = Date.now();
  const now = () => time;
  const calls = [], notices = [], events = [];
  const store = overrides.store ?? outreachStore();
  const api = async (messages, _stream, signal, options) => {
    if (!messages[0]?.content?.startsWith("GIZMO FOLLOW-UP DECISION")) return chatReply ? chatReply() : final(overrides.reply ?? "I’ve drafted an outline.");
    const input = JSON.parse(messages[0].content.split("\n").at(-1));
    calls.push({ input, options, messages });
    return final(JSON.stringify(await decide(input, calls.length, signal)));
  };
  let service;
  const chats = createChatManager({ createAgent, store: createChatListStore(join(CONFIG_DIR, "chat-list.json")), now,
    onRun(event) { if (event.type === "start") service?.cancel(); },
    bots: botChatDirectory, send: event => events.push(event), agentDependencies: { executeLlmCall: api, loadCustomTools: async () => [] } });
  const first = chats.start();
  await chats.get(first).startPromise;
  service = createBotOutreach({ chats, preferences, store, now, notify: notice => notices.push(notice), ...overrides });
  t.after(async () => { service.close(); await chats.quitAll(); });
  const tick = async (minutes = 0) => { time += minutes * MINUTE; await service.tick(); };
  const work = openWorkActions(chats, activeReply, { now, history: store });
  return { chats, preferences, store, first, events, calls, notices, now, tick, service, work };
}

test("a specialist can message first without ever being opened, scheduling work or taking focus", async t => {
  const bot = make();
  const env = await desktop(t, () => answer());
  const { chats, first, calls, notices, events, store, tick } = env;
  assert.equal(chats.historyChats(bot.id).length, 0);
  await tick();
  assert.equal(calls.length, 0);
  await tick(6);
  assert.equal(calls.length, 1);
  const [chat] = chats.historyChats(bot.id);
  assert.equal(calls[0].messages.length, 1);
  assert.deepEqual(calls[0].options.tools, []);
  assert.equal(calls[0].options.runtimeSession, undefined);
  assert.equal(calls[0].input.evidence, mission);
  assert.equal(calls[0].input.source, "new assignment");
  assert.equal(chats.activeChatId, first);
  assert.deepEqual(followUps(chat), [answer().message]);
  assert.equal(recentExchange(chat.agent.conversation), null);
  assert.equal(chat.unseen, true);
  assert.equal(events.find(event => event.entry?.role === "FOLLOW UP")?.entry.text, answer().message);
  assert.deepEqual(notices, [{ title: bot.name, body: "I have a follow-up for you.", chatId: chat.id }]);
  assert.deepEqual(readJobs().map(job => job.id), [bot.id]);
  assert.ok(!readJobs()[0].schedule);
  assert.doesNotMatch(JSON.stringify(store.read()), /Planner|launch|forecast|board/);
  chats.openBot(bot.id);
  await tick(301);
  assert.equal(calls.length, 1, "a post never prompts another review");
  await chats.submit(chat.id, "Use May.").done;
  assert.equal(recentExchange(chat.agent.conversation).user, "Use May.");
});

test("a new paused Morning briefing cannot trigger an assignment or an automatic specialty request", async t => {
  const { tick, calls, chats } = await desktop(t, () => quiet);
  const { createSpecialtyQueue } = await import("../src/desktop/bot-specialties.js");
  const queue = createSpecialtyQueue({ callModel: async () => calls.push("specialty") });
  t.after(queue.close);
  const { created } = await createBotFromDesktop({
    name: "Daybreak", mission, starter: "morning-briefing", enabled: false, schedule: null,
    firstTask: { name: "Morning briefing", schedule: "45 7 * * 1-5", prompt: "Use the morning-briefing skill.",
      enabled: false, scope: "daily-brief-read-only", briefSource: "microsoft" },
  }, workspace);
  queue.saved(created);
  await queue.idle();
  await tick(6);
  assert.deepEqual(calls, []);
  assert.deepEqual(chats.historyChats(created), []);
  writeFileSync(join(readJobs()[0].workspace, "unrequested.pdf"), "Private");
  await tick(2);
  await tick(6);
  assert.deepEqual(calls, []);
});

test("a specialist made from instructions stays out of automatic work until explicitly enabled", async t => {
  const { tick, calls, notices, chats, preferences } = await desktop(t, () => answer());
  const api = { bots: { create: fields => createBotFromDesktop(fields, workspace) } };
  const form = { ...editorForm(null, () => ({})), name: "Planner", instructions: mission, label: "Custom" };
  const { created } = await saveBotProfile(api, "new", "profile", form);
  const [bot] = readJobs();
  assert.equal(bot.id, created);
  await tick(6);
  assert.equal(calls.length, 0, "the new assignment cannot start a check");
  assert.deepEqual([bot.enabled, bot.schedule, bot.next_run_at], [false, null, null]);
  assert.deepEqual(chats.historyChats(created), []);
  await assert.rejects(watch(bot), /settings/);
  writeFileSync(join(bot.workspace, "arrival.txt"), "private");
  await tick(2);
  await tick(2);
  assert.equal(calls.length, 0, "neither can new files");
  assert.equal(notices.length, 0);
  await botActionFromDesktop(created, "run");
  await tick(1);
  assert.equal(calls.length, 0, "a queued Run now is not consent for idle checks");
  await botActionFromDesktop(created, "pause");
  await assert.rejects(botActionFromDesktop(created, "resume-on-demand"), /follow-ups/);
  assert.equal(readJobs()[0].enabled, false);
  await botActionFromDesktop(created, "allow-follow-ups");
  const [allowed] = readJobs();
  assert.deepEqual([allowed.enabled, allowed.approval_mode, allowed.next_run_at], [true, "ask", null]);
  assert.equal(actionsEnabled(allowed, preferences.read()), false);
  await tick(6);
  assert.equal(calls.length, 0, "allowing messages never replays the copied assignment");
});

test("a paused on-demand specialist returns to automatic work only when enabled, never through Run now", async t => {
  const { tick, calls } = await desktop(t, () => answer());
  const bot = make("Planner", mission, true);
  await botActionFromDesktop(bot.id, "pause");
  await tick(6);
  await botActionFromDesktop(bot.id, "run");
  await tick(1);
  assert.equal(calls.length, 0, "a queued Run now is not consent for idle checks");
  await botActionFromDesktop(bot.id, "pause");
  await botActionFromDesktop(bot.id, "resume-on-demand");
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.source, "new assignment");
  assert.equal(calls[0].input.evidence, mission);
  assert.equal(readJobs()[0].next_run_at, null);
});

test("a bot chooses when to revisit an implied deadline, then decides again from the current context", async t => {
  const request = "Our venue hold expires tomorrow and the guest count is still uncertain.";
  const { chats, first, calls, now, tick, store } = await desktop(t, (_input, count) => count === 1
    ? later("venue hold", now() + 60 * MINUTE) : answer("venue hold", "The venue hold expires tomorrow. Is the guest count ready?"));
  await chats.submit(first, request).done;
  await tick(1);
  assert.equal(calls.length, 0);
  await tick(5);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.conversation.answer, "I’ve drafted an outline.");
  assert.equal(store.read().checks[0].next, now() + 60 * MINUTE);
  await tick(59);
  assert.equal(calls.length, 1);
  await tick(2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.reconsidering, true);
  assert.match(followUps(chats.get(first)).at(-1), /guest count ready/);
  await tick(300);
  assert.equal(calls.length, 2);
});

test("quiet decisions survive another scan and the model sees no other bot or shared folder", async t => {
  const bot = make("Receiving", DEFAULT_MISSION, true);
  writeFileSync(join(bot.workspace, "prior.pdf"), "old");
  const shared = make("Shared", DEFAULT_MISSION);
  const { tick, calls, notices, store } = await desktop(t, () => quiet);
  await tick();
  writeFileSync(join(shared.workspace, "private.txt"), "shared");
  writeFileSync(join(bot.workspace, ".partial"), "private");
  writeFileSync(join(bot.workspace, "shipment.pdf"), "PRIVATE DOCUMENT CONTENT");
  await tick(2);
  await tick(6);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.evidence, "shipment.pdf");
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /private|shared|prior\.pdf|partial/i);
  assert.doesNotMatch(JSON.stringify(store.read()), /shipment|prior|Receiving/);
  assert.deepEqual(notices, []);
});

test("an existing bot notices changed instructions once, even after earlier work", async t => {
  const bot = make("Coordinator", DEFAULT_MISSION);
  updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 30 * DAY).toISOString(),
    last_run_at: new Date(Date.now() - 10 * DAY).toISOString(), runs: 3 })));
  const { tick, calls, now } = await desktop(t, () => quiet);
  await tick(6);
  assert.equal(calls.length, 0);
  const edited = updateBot(bot.id, { mission }, now());
  await tick(2);
  assert.equal(calls.length, 0);
  await tick(4);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.evidence, mission);
  const resaved = updateBot(bot.id, { name: "Planner", mission }, now());
  assert.equal(resaved.mission_updated_at, edited.mission_updated_at);
  await tick(30);
  assert.equal(calls.length, 1);
});

test("restoring instructions and undoing stay quiet, then an ordinary edit triggers once", async t => {
  const bot = make("Coordinator", "Write three bullets.");
  const { tick, calls, now } = await desktop(t, () => quiet);
  updateBot(bot.id, { mission: "Write one paragraph." }, now());
  const preview = instructionHistoryView(bot.id);
  const restored = await restoreInstructionsFromDesktop(bot.id, 1, preview.revision, false);
  await tick(6);
  assert.deepEqual(calls, []);
  assert.equal(restored.versions[0].text, "Write three bullets.");
  await restoreInstructionsFromDesktop(bot.id, 2, restored.revision, true);
  updateBot(bot.id, { name: "Revised name", mission: "Write one paragraph." }, now());
  await tick(6);
  assert.deepEqual(calls, []);
  updateBot(bot.id, { mission }, now());
  await tick(6);
  assert.deepEqual(calls.map(call => call.input.evidence), [mission]);
  await tick(30);
  assert.equal(calls.length, 1);
});

test("a new notebook commitment can start a conversation without a previous message, even after restarting", async t => {
  const bot = make("Planning", DEFAULT_MISSION);
  writeNotebook(bot.id, "The printing deadline for the venue map is Thursday.");
  const before = await desktop(t, () => later("printing deadline", before.now() + 60 * MINUTE));
  await before.tick(6);
  assert.equal(before.calls[0].input.source, "updated notebook");
  assert.equal(before.notices.length, 0);
  before.service.close();
  await before.chats.quitAll();
  const after = await desktop(t, () => answer("venue map", "Should we send the venue map to the printer before Thursday?"));
  await after.tick(69);
  assert.equal(after.calls.length, 1);
  assert.equal(after.calls[0].input.reconsidering, true);
  assert.equal(after.notices[0].title, bot.name);
  assert.equal(after.chats.activeChatId, after.first);
});

for (const days of [2, 14]) {
  test(`a quiet notebook edit leaves a deferred assignment eligible on day ${days}`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const bot = make("Planner", mission, true);
    const assigned = Date.parse(bot.created_at);
    const due = assigned + days * DAY;
    const launches = [];
    const { calls, tick, now, store } = await desktop(t, input => {
      if (input.source === "updated notebook") return quiet;
      return input.reconsidering ? doMission() : later("launch slides", due);
    }, { runMission: async (owner, _task, reserve) => {
      if (!await reserve()) return false;
      launches.push(owner.id);
      return true;
    } });
    await tick(6);
    writeNotebook(bot.id, "Use wide margins.", { by: "user" });
    notebookTime(bot.id, assigned + 10 * MINUTE);
    await tick(10);
    await tick((due - now()) / MINUTE - 1);
    assert.deepEqual(calls.map(call => call.input.source), ["new assignment", "updated notebook"]);
    assert.ok(!calls[1].input.actions.includes("mission"));
    assert.deepEqual(launches, []);
    await tick(1);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].input.source, "new assignment");
    assert.equal(calls[2].input.reconsidering, true);
    assert.ok(calls[2].input.actions.includes("mission"));
    assert.equal(calls[2].input.notebook, "Use wide margins.");
    const [first, note, revisit] = store.read().checks;
    assert.notEqual(first.key, note.key);
    assert.equal(first.key, revisit.key);
    assert.equal(revisit.at, due);
    await tick(300);
    assert.equal(calls.length, 3);
    assert.deepEqual(launches, [bot.id]);
  });
}

test("an exchange and the accompanying notebook change prompt just one check", async t => {
  const bot = make("Support", DEFAULT_MISSION);
  const { chats, calls, tick } = await desktop(t, () => quiet);
  const { id } = chats.openBot(bot.id);
  await chats.whenStarted(id);
  await chats.submit(id, "The ticket is due tomorrow morning.").done;
  writeNotebook(bot.id, "Ticket due tomorrow.");
  await tick(7);
  await tick(7);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.source, "conversation");
  assert.equal(calls[0].input.notebook, "Ticket due tomorrow.");
});

for (const source of ["chat", "review", "suggestion"]) {
  test(`a notebook saved by a delayed ${source} shares the turn's follow-up and promised revisit`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    // Only an explicit choice of automatic learning lets a review save (#1346).
    saveConfig({ LEARNING: "auto" });
    const bot = make("Support", DEFAULT_MISSION);
    const note = "Ticket due tomorrow.";
    const chatReply = async () => {
      if (source !== "chat" || now() > start) return final("Understood.");
      await tick(10); // The chat is still busy when the timer fires.
      return callsWith("bot_notebook", { id: bot.id, notebook: note });
    };
    const { chats, calls, tick, now, store } = await desktop(t, input =>
      input.reconsidering ? quiet : later(input.evidence, now() + 60 * MINUTE), { chatReply });
    const start = now();
    const { id } = chats.openBot(bot.id);
    await chats.whenStarted(id);
    await chats.submit(id, "The ticket is due tomorrow morning.").done;
    if (source !== "chat") {
      const [queued] = pendingChat(bot.id);
      assert.equal(queued.replyId, chats.get(id).agent.sessionSnapshot().replyRecords.at(-1).id);
      t.mock.timers.tick(10 * MINUTE);
      if (source === "suggestion") saveConfig({ LEARNING: "suggest" });
      const result = await reviewBotChat(bot.id, { callModel: async () => ({ text: "NOTEBOOK:\n" + note }) });
      if (source === "suggestion") {
        assert.equal(result.status, "queued");
        assert.deepEqual(notebookHistory(bot.id), []);
        assert.deepEqual(pendingChat(bot.id), []);
        forBot(suggestionFromDesktop)(bot.id, result.suggestionId, "approve");
      } else assert.equal(result.status, "updated");
    }
    notebookTime(bot.id, start + 10 * MINUTE);
    await tick(source === "chat" ? 6 : 16);
    await tick(1);
    await tick(58);
    await tick(1);
    await tick(1);
    assert.deepEqual(calls.map(({ input }) => [(Date.parse(input.now) - start) / MINUTE, input.source, input.reconsidering]),
      [[16, "conversation", false], [76, "conversation", true]]);
    assert.ok(calls.every(({ input }) => input.notebook === note));
    assert.equal(new Set(store.read().checks.map(item => item.key)).size, 1);
    assert.equal(store.read().checks.length, 2);
    const [version] = notebookHistory(bot.id);
    assert.equal(version.by, source === "chat" ? "chat" : "review");
    assert.equal(version.replyId, chats.get(id).agent.sessionSnapshot().replyRecords.at(-1).id);
    assert.deepEqual(pendingChat(bot.id), []);
    assert.ok(!JSON.stringify([calls, store.read()]).includes(version.replyId));
  });
}

test("a late notebook review after the first check does not reopen it on restart", async t => {
  saveConfig({ LEARNING: "auto" });
  const bot = make("Support", DEFAULT_MISSION);
  const before = await desktop(t, () => later("ticket", before.now() + 60 * MINUTE));
  const { id } = before.chats.openBot(bot.id);
  await before.chats.whenStarted(id);
  await before.chats.submit(id, "The ticket is due tomorrow morning.").done;
  before.chats.activate(before.first);
  await before.tick(6);
  assert.equal(before.calls.length, 1);
  before.service.close();
  await before.chats.quitAll();
  const note = "Ticket due tomorrow.";
  const result = await reviewBotChat(bot.id, { callModel: async () => ({ text: "NOTEBOOK:\n" + note }) });
  assert.equal(result.status, "updated");
  notebookTime(bot.id, before.now() + 10 * MINUTE);
  const after = await desktop(t, () => quiet);
  await after.tick(23);
  assert.equal(after.calls.length, 0);
  await after.tick(45);
  assert.equal(after.calls.length, 1);
  assert.ok(after.calls[0].input.reconsidering);
  assert.equal(after.calls[0].input.notebook, note);
  assert.equal(new Set(after.store.read().checks.map(item => item.key)).size, 1);
});

for (const source of ["the user", "another chat"]) {
  test(`a nearby notebook edit by ${source} has its own follow-up`, async t => {
    const bot = make("Support", DEFAULT_MISSION);
    const { chats, calls, tick, now, store } = await desktop(t, () => quiet);
    const { id } = chats.openBot(bot.id);
    await chats.whenStarted(id);
    await chats.submit(id, "The ticket is due tomorrow morning.").done;
    const author = source === "the user" ? { by: "user" } : { by: "chat", replyId: randomUUID() };
    writeNotebook(bot.id, "Call the printer on Friday.", author);
    notebookTime(bot.id, now() + MINUTE);
    await tick(7);
    await tick(1);
    await tick(1);
    assert.deepEqual(calls.map(({ input }) => input.source), ["updated notebook", "conversation"]);
    assert.equal(new Set(store.read().checks.map(item => item.key)).size, 2);
  });
}

test("provider failures back off once, while rejected decisions never prompt more model calls", async t => {
  make();
  const { calls, tick, notices, store } = await desktop(t, (_input, count) => {
    if (count === 1) throw new Error("private provider details");
    return answer("a quote not present in the evidence");
  });
  await tick(6);
  await tick(28);
  assert.equal(calls.length, 1);
  await tick(3);
  await tick(35);
  assert.equal(calls.length, 2);
  assert.deepEqual(notices, []);
  assert.doesNotMatch(JSON.stringify(store.read()), /private provider|quote not present/);
  assert.equal(store.read().checks[0].failed, true);
  assert.equal(store.read().checks[1].failed, undefined, "rejected output is a quiet decision");
});

test("a deferred review survives a restart, including in a restored, unselected conversation", async t => {
  const bot = make("Logistics", DEFAULT_MISSION);
  const before = await desktop(t, () => later("registration", before.now() + 30 * MINUTE));
  const { id } = before.chats.openBot(bot.id);
  await before.chats.whenStarted(id);
  await before.chats.submit(id, "The registration cutoff is tomorrow.").done;
  before.chats.activate(before.first);
  await before.tick(6);
  assert.equal(before.calls.length, 1);
  before.service.close();
  await before.chats.quitAll();
  const after = await desktop(t, () => answer("registration", "Is the registration list ready for tomorrow?"));
  await after.tick(10);
  assert.equal(after.calls.length, 0);
  assert.equal(after.chats.get(id).agent.ready, false);
  await after.tick(30);
  assert.equal(after.calls.length, 1);
  assert.equal(after.calls[0].input.reconsidering, true);
  assert.equal(after.notices[0].chatId, id);
  assert.equal(after.chats.activeChatId, before.first);
});

test("a newer answer supersedes a promised check, even when its time passes", async t => {
  const { chats, first, calls, tick, now, notices } = await desktop(t, (_input, count) =>
    count === 1 ? later("registration", now() + 10 * MINUTE) : quiet);
  await chats.submit(first, "The registration deadline is tomorrow.").done;
  await tick(6);
  await chats.submit(first, "It’s all submitted now.").done;
  await tick(20);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.reconsidering, false);
  assert.equal(calls[1].input.evidence, "It’s all submitted now.");
  assert.deepEqual(notices, []);
});

test("a reply arriving while the side request runs wins, even if the provider ignores cancellation", async t => {
  const gate = Promise.withResolvers();
  const began = Promise.withResolvers();
  const { chats, calls, first, tick, notices } = await desktop(t, async () => {
    began.resolve();
    await gate.promise;
    return answer("contract", "Is the contract ready?");
  });
  await chats.submit(first, "We need the contract signed before Thursday.").done;
  const looking = tick(6);
  await began.promise;
  await tick(1);
  assert.equal(calls.length, 1, "the timer cannot overlap the pending decision");
  await chats.submit(first, "It’s been signed.").done;
  gate.resolve();
  await looking;
  assert.deepEqual(notices, []);
  assert.equal(followUps(chats.get(first)).length, 2);
});

test("unrelated foreground work delays a promised check without spending the last reconsideration", async t => {
  const bot = make();
  const began = Promise.withResolvers(), gate = Promise.withResolvers();
  const { first, chats, calls, notices, now, store, tick } = await desktop(t, async (_input, count, signal) => {
    if (count === 1 || count === 3) return later("launch slides", now() + 10 * MINUTE);
    if (count === 2) {
      began.resolve(signal);
      await gate.promise;
    }
    return answer();
  });
  await tick(6);
  const pending = tick(11);
  const signal = await began.promise;
  await chats.submit(first, "An unrelated question.").done;
  assert.equal(signal.aborted, true);
  gate.resolve();
  await pending;
  assert.deepEqual(notices, []);
  await tick(1);
  assert.equal(calls.length, 2, "the interrupted call backs off");
  await tick(5);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].input.bot, bot.name);
  assert.equal(calls[2].input.reconsidering, true);
  assert.equal(store.read().checks.at(-1).next, now() + 10 * MINUTE);
  await tick(11);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, bot.name);
  assert.equal(store.read().checks.length, 4, "the interrupted request still counts against the cost limit");
  assert.deepEqual(followUps(chats.historyChats(bot.id)[0]), [answer().message]);
});

for (const reserved of [false, true]) {
  const outcome = reserved ? "is never retried after reservation" : "resumes when the scheduler never reserved it";
  test(`a promised assignment ${outcome}, even across a restart`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const bot = make("Planner", mission, true);
    const launches = [];
    const before = await desktop(t, (_input, count) => count === 1
      ? later("launch slides", before.now() + 10 * MINUTE) : doMission(), {
      runMission: async (owner, _task, reserve) => {
        if (reserved && await reserve()) launches.push(owner.id);
        return undefined;
      },
    });
    await before.tick(6);
    await before.tick(11);
    assert.equal(before.calls.length, 2);
    const checks = before.store.read().checks;
    assert.equal(checks.length, 2, "the scheduled revisit counts toward the daily request limit");
    assert.equal(checks[1].next, reserved ? undefined : before.now() + 30 * MINUTE);
    assert.equal(Boolean(checks[1].action), reserved);
    assert.deepEqual(before.notices, []);
    before.service.close();
    await before.chats.quitAll();

    t.mock.timers.setTime(before.now());
    const after = await desktop(t, () => doMission(), { runMission: async (owner, _task, reserve) => {
      if (!await reserve()) return false;
      launches.push(owner.id);
      return true;
    } });
    await after.tick(29);
    assert.equal(after.calls.length, 0);
    await after.tick(1);
    await after.tick(300);
    assert.equal(after.calls.length, reserved ? 0 : 1);
    assert.equal(after.store.read().checks.filter(item => item.action).length, 1);
    assert.deepEqual(launches, [bot.id]);
  });
}

test("two empty PDF polls take priority without retiring an unrelated automatic assignment", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bot = make("Planner", mission, true);
  const other = make("Mailroom", DEFAULT_MISSION, true);
  const rule = await armEventTask(eventDefinition(eventTarget({ source: "file", botId: other.id, folder: other.workspace }), {
    source: "file", action: "notify", name: "Incoming PDFs", filter: ".pdf",
  }));
  const { startScheduler, runJobHere } = await import("../src/scheduler.js");
  const runs = [], notices = [];
  let polls = 0;
  const scheduler = startScheduler({ intervalMs: 3_600_000, onCheck: () => polls++, notify: notice => notices.push(notice),
    runJob: job => {
      runs.push(job.id);
      if (job.id === rule.id) return runJobHere(job.id, { notify: notice => notices.push(notice) });
      return { outcome: "Finished" };
    } });
  t.after(async () => { scheduler.stop(); await scheduler.idle(); });
  const env = await desktop(t, () => doMission(), { runMission: scheduler.startMission });
  const advance = async minutes => { t.mock.timers.tick(minutes * MINUTE); await env.tick(minutes); };
  await advance(6);
  await advance(31);
  assert.equal(polls, 2);
  assert.deepEqual(runs, [rule.id, rule.id]);
  assert.deepEqual(notices, []);
  assert.deepEqual(env.notices, []);
  updateJobs(jobs => jobs.map(row => row.id === rule.id ? { ...row, enabled: false, next_run_at: null } : row));
  await advance(31);
  await advance(240);
  assert.deepEqual(runs, [rule.id, rule.id, bot.id]);
  assert.equal(env.calls.length, 3);
  assert.equal(env.store.read().checks.filter(item => item.action).length, 1);
});

test("a busy scheduler defers an assignment but a failed worker launch spends its reservation", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bot = make("Planner", mission, true);
  const other = addJob({ name: "Inventory", schedule: "every 6h", prompt: "Count items." });
  const { startScheduler } = await import("../src/scheduler.js");
  const began = Promise.withResolvers(), release = Promise.withResolvers();
  const runs = [];
  const scheduler = startScheduler({ intervalMs: 3_600_000, runJob: async job => {
    runs.push(job.id);
    if (job.id !== other.id) throw new Error("The worker did not start.");
    began.resolve();
    await release.promise;
    return { outcome: "Finished" };
  } });
  t.after(async () => { scheduler.stop(); await scheduler.idle(); });
  const env = await desktop(t, (_input, count) => count === 1
    ? later("launch slides", env.now() + 10 * MINUTE) : doMission(), { runMission: scheduler.startMission });
  await env.tick(6);
  queueJobRun(other.id);
  const busy = scheduler.tick();
  try {
    await Promise.race([began.promise, busy]);
    await env.tick(11);
    assert.deepEqual(runs, [other.id]);
  } finally { release.resolve(); await busy; }
  await env.tick(31);
  await env.tick(300);
  assert.deepEqual(runs, [other.id, bot.id]);
  assert.equal(readJobs().find(row => row.id === bot.id).last_status, "Failed to start");
  assert.equal(env.store.read().checks.at(-1).action, true);
  assert.equal(env.calls.length, 3);
});

test("scheduler deferrals respect the rolling request budget and the original assignment deadline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bot = make("Planner", mission, true);
  const env = await desktop(t, (_input, count) => count === 17
    ? later("launch slides", env.now() + 10 * MINUTE) : doMission(), { runMission: async () => undefined });
  await env.tick(6);
  for (let index = 0; index < 16; index++) await env.tick(31);
  assert.equal(env.calls.length, 16);
  const checks = env.store.read().checks;
  assert.equal(withinLimits(checks, checks[0].owner, env.now()), false);
  assert.equal(actionAvailable(checks, checks[0].owner, env.now()), true);
  await env.tick((checks[0].at + DAY - env.now()) / MINUTE);
  assert.equal(env.calls.length, 17);
  assert.equal(env.store.read().checks.at(-1).next, env.now() + 10 * MINUTE, "the bot can still choose a later time");
  await env.tick(11);
  assert.equal(env.calls.length, 17, "only the first request has aged out of the rolling limit");
  await env.tick(20);
  assert.equal(env.calls.length, 18);
  assert.equal(env.store.read().checks.at(-1).observed, Date.parse(bot.created_at));
  await env.tick(13 * DAY / MINUTE);
  assert.equal(env.calls.length, 18);
});

test("an interruption at the final write leaves the message pending for a fresh decision", async t => {
  const actual = outreachStore();
  let interrupted = false;
  const store = { ...actual, updateAsync(change, options) {
    return actual.updateAsync(current => {
      if (!interrupted && current.checks.at(-1)?.pending) {
        interrupted = true;
        env.service.cancel();
      }
      return change(current);
    }, options);
  } };
  make();
  const env = await desktop(t, () => answer(), { store });
  await env.tick(6);
  assert.equal(interrupted, true);
  assert.equal(env.notices.length, 0);
  assert.equal(actual.read().checks.some(item => item.sent), false);
  await env.tick(6);
  assert.equal(env.calls.length, 2);
  assert.equal(env.notices.length, 1);
  assert.equal(actual.read().checks.filter(item => item.sent).length, 1);
});

test("quitting at delivery never records a message before the chat accepts it", async t => {
  make();
  const before = await desktop(t, () => answer());
  let atShutdown;
  before.chats.postFollowUp = () => {
    // A quit can leave only the record already on disk. No cleanup after
    // this point can be relied on to restore a message slot.
    atShutdown = before.store.read().checks.at(-1);
    before.service.close();
    return false;
  };
  await before.tick(6);
  assert.equal(atShutdown.sent, undefined);
  assert.equal(atShutdown.pending, true);
  assert.deepEqual(before.store.read().checks.at(-1), atShutdown);
  assert.equal(before.notices.length, 0);
  await before.chats.quitAll();
  const after = await desktop(t, () => answer());
  await after.tick(12);
  assert.equal(after.calls.length, 1);
  assert.equal(after.notices.length, 1);
  assert.equal(after.store.read().checks.filter(item => item.sent).length, 1);
});

test("closing mid-decision can resume from the same evidence after restarting", async t => {
  make();
  const before = await desktop(t, () => { before.service.close(); return answer(); });
  await before.tick(6);
  assert.equal(before.notices.length, 0);
  await before.chats.quitAll();
  const after = await desktop(t, () => answer());
  await after.tick(12);
  assert.equal(after.calls.length, 1);
  assert.equal(after.notices.length, 1);
});

test("global pause, bot mute, administrator policy and scheduler pause all prevent requests", async t => {
  const bot = make();
  let disabled = true;
  const { preferences, calls, tick, notices } = await desktop(t, () => answer(), {
    policy: () => ({ ...machinePolicy(), disableScheduledRuns: disabled }),
  });
  await tick(6);
  disabled = false;
  await preferences.set({ automaticFollowUps: false });
  await tick(1);
  await preferences.set({ automaticFollowUps: true, mutedFollowUps: [bot.id] });
  await tick(1);
  await preferences.set({ mutedFollowUps: [] });
  saveConfig({ SCHEDULER_ENABLED: "0" });
  try { await tick(1); }
  finally { saveConfig({ SCHEDULER_ENABLED: "1" }); }
  assert.equal(calls.length, 0);
  await tick(1);
  assert.equal(notices.length, 1);
});

for (const action of ["mute", "delete", "pause", "cancel", "notebook edit"]) {
  test(action + " while the bot is deciding stops the pending message", async t => {
    const bot = make();
    const { service, tick, preferences, notices, calls, chats } = await desktop(t, async () => {
      if (action === "mute") await preferences.set({ mutedFollowUps: [bot.id] });
      if (action === "delete") deleteBot(bot.id);
      if (action === "pause") updateJobs(jobs => jobs.map(job => ({ ...job, enabled: false })));
      if (action === "cancel") service.cancel();
      if (action === "notebook edit") writeNotebook(bot.id, "Forecast confirmed.");
      return answer();
    });
    await tick(6);
    assert.equal(calls.length, 1);
    assert.deepEqual(notices, []);
    assert.deepEqual(followUps(chats.historyChats(bot.id)[0]), []);
  });
}

test("a file disappearing or losing read permission invalidates the observation before delivery", async t => {
  const bot = make("Mailroom", DEFAULT_MISSION, true);
  let policy = machinePolicy();
  const { calls, notices, tick } = await desktop(t, (input, count) => {
    if (count === 1) unlinkSync(join(bot.workspace, "one.pdf"));
    else policy = { ...policy, requireApproval: ["list_files"] };
    return answer(input.evidence, "Did you want to compare these invoices?");
  }, { policy: () => policy });
  await tick();
  for (const name of ["one.pdf", "two.pdf", "three.pdf"]) {
    writeFileSync(join(bot.workspace, name), "Invoice");
    await tick(1);
    await tick(1);
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(notices, []);
});

test("an explicit file or task trigger takes precedence, including a paused rule", async t => {
  const bot = make("Mailroom", DEFAULT_MISSION, true);
  const { job } = issue(bot);
  const target = { botId: bot.id, source: "file", folder: bot.workspace };
  const file = await armEventTask(eventDefinition(eventTarget(target), {
    source: "file", action: "notify", name: "Incoming PDFs", filter: ".pdf",
  }));
  await armEventTask(eventDefinition(eventTarget({ source: "task", botId: bot.id, taskId: job.id }), {
    source: "task", action: "notify", name: "Review alert", condition: "review",
  }));
  updateJobs(jobs => jobs.map(row => row.id === file.id ? { ...row, enabled: false, next_run_at: null } : row));
  const { tick, calls } = await desktop(t, () => quiet);
  await tick();
  writeFileSync(join(bot.workspace, "already-watched.PDF"), "Invoice");
  await tick(61);
  await tick(1);
  assert.equal(calls.length, 0);
  writeFileSync(join(bot.workspace, "packing list.txt"), "Packing list");
  await tick(1);
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.evidence, "packing list.txt");
});

test("files received while muted are not replayed on resume", async t => {
  const bot = make("Mailroom", DEFAULT_MISSION, true);
  const { tick, calls, preferences } = await desktop(t, () => quiet);
  await tick();
  await preferences.set({ mutedFollowUps: [bot.id] });
  writeFileSync(join(bot.workspace, "during-pause.pdf"), "Muted");
  await tick(3);
  await preferences.set({ mutedFollowUps: [] });
  await tick(2);
  await tick(1);
  assert.equal(calls.length, 0);
  writeFileSync(join(bot.workspace, "new item.pdf"), "New item");
  await tick(1);
  await tick(1);
  assert.equal(calls[0].input.evidence, "new item.pdf");
});

for (const source of ["restricted", "muted", "ordinary", "scheduled"]) {
  test(`a template from the ${source} bot is quiet from its first scan and starts only with a fresh document`, async t => {
    const original = createBot({ name: "Planner", workspace, mission, computer: { ownFolder: true, ownBrowser: true },
      approvalMode: source === "restricted" ? "ask" : "auto", schedule: source === "scheduled" ? "every 1h" : null });
    writeNotebook(original.id, "A personal note.");
    writeFileSync(join(original.workspace, "private.pdf"), "Private");
    if (source === "scheduled") addJob({ name: "Daily", botId: original.id, schedule: "every 1d", prompt: "Review yesterday." });
    const saved = readJobs();
    // The original has its own eligibility. Observe just the new profile
    // without muting that original to get an empty call log.
    const { tick, calls, preferences, chats } = await desktop(t, () => quiet, {
      jobs: () => readJobs().filter(bot => !saved.some(item => item.id === bot.id)),
      runMission: () => assert.fail("a quiet decision cannot start work"),
    });
    if (source === "muted") await preferences.set({ mutedFollowUps: [original.id], mutedActions: [original.id] });
    const prefs = preferences.read();
    const form = editorForm({ type: "bot", item: { ...original, mission, notebook: "A personal note." } },
      () => ({ shape: 4, color: 1 }), true);
    const { created, bots } = await createBotFromDesktop({ name: form.name, mission: form.instructions,
      quiet: form.quiet, schedule: null, firstTask: null, computer: form.computer, approvalMode: form.approvalMode }, workspace);
    const copy = () => readJobs().find(bot => bot.id === created);
    await tick(6);
    assert.deepEqual(calls.map(call => call.input.source), [], "a copied assignment should never prompt the model");
    assert.equal(inferredSpecialty(copy()), undefined);
    assert.equal(actionsEnabled(copy(), prefs), false);
    assert.equal(copy().approval_mode, "ask");
    assert.equal(copy().enabled, false);
    assert.equal(copy().schedule, null);
    assert.equal(copy().next_run_at, null);
    assert.notEqual(copy().computer.key, original.computer.key);
    assert.notEqual(copy().workspace, original.workspace);
    assert.deepEqual(readdirSync(copy().workspace), []);
    assert.ok(!bots.find(bot => bot.id === created).notebook);
    writeFileSync(join(copy().workspace, "before.pdf"), "Old");
    await tick(1);
    await tick(6);
    assert.deepEqual(calls, []);
    assert.deepEqual(chats.historyChats(created), []);
    // Changing the draft in Profile also needs no AI or assignment.
    await botActionFromDesktop(created, "profile", { name: form.name, mission: mission + " Include invoices." });
    await tick(6);
    await assert.rejects(botActionFromDesktop(created, "allow-actions"), /follow-ups/);
    await assert.rejects(watch(copy()), /settings/, "a quiet copy cannot be watched");
    await botActionFromDesktop(created, "allow-follow-ups");
    assert.equal(automaticOptions().find(bot => bot.id === created).folder.scope, "off", "messages never include a folder watch");
    await assert.rejects(watch(copy(), "documents"), /settings/);
    await watch(copy());
    assert.equal(actionsEnabled(copy(), prefs), false);
    await tick(1);
    await tick(6);
    assert.deepEqual(calls, [], "turning on messages should not replay the original or edited assignment");
    await botActionFromDesktop(created, "allow-actions");
    assert.equal(actionsEnabled(copy(), prefs), true);
    await tick(1);
    await tick(6);
    assert.deepEqual(calls, [], "turning on actions should not replay the first file");
    await watch(copy(), "documents");
    await tick(1);
    await tick(6);
    assert.deepEqual(calls, [], "watching documents should not replay the first file");
    writeFileSync(join(copy().workspace, "fresh.pdf"), "New");
    await tick(1);
    await tick(1);
    assert.deepEqual(calls.map(({ input }) => [input.source, input.evidence, input.actions]), [["new filenames", "fresh.pdf", ["mission"]]]);
    assert.deepEqual(readJobs().filter(job => job.id !== created), saved);
    assert.deepEqual(preferences.read(), prefs);
  });
}

test("a new bot’s work choice is enforced on the first desktop save, independently from its instruction template", async t => {
  const { tick, calls, preferences } = await desktop(t, () => quiet, { runMission: () => assert.fail("quiet decision") });
  const api = { bots: { create: fields => createBotFromDesktop(fields, workspace) } };
  const base = { ...editorForm(null, () => ({})), instructions: mission, label: "Briefing" };
  const save = workMode => saveBotProfile(api, "new", "profile", { ...base, name: workMode, workMode });
  await assert.rejects(save("unexpected"), /preference/);
  await assert.rejects(createBotFromDesktop({ name: "Both", mission, schedule: null, quiet: true, workMode: "automatic" }, workspace), /preference/);
  assert.deepEqual(readJobs(), []);
  const manual = (await save(base.workMode)).created;
  const messages = (await save("messages")).created;
  const automatic = (await save("automatic")).created;
  const jobs = readJobs();
  assert.deepEqual(jobs.map(job => [job.id, job.schedule, job.next_run_at, job.enabled, job.approval_mode, actionsEnabled(job, preferences.read())]), [
    [manual, null, null, false, "ask", false], [messages, null, null, true, "ask", false], [automatic, null, null, true, "auto", true],
  ]);
  assert.equal(inferredSpecialty(jobs[0]), undefined);
  await tick(6);
  assert.deepEqual(calls.map(({ input }) => input.source), ["new assignment"]);
  assert.ok(calls[0].input.actions.includes("mission"));
  for (const job of jobs.slice(0, 2)) writeFileSync(join(job.workspace, job.name + "-unwatched.pdf"), "Fixture");
  await tick(1);
  await tick(1);
  assert.equal(calls.length, 1, "a work choice never watches a folder");
  await assert.rejects(watch(jobs[0]), /settings/);
  await watch(jobs[1]);
  for (const job of jobs.slice(0, 2)) writeFileSync(join(job.workspace, job.name + ".pdf"), "Fixture");
  await tick(1);
  await tick(1);
  assert.deepEqual(calls.slice(1).map(({ input }) => [input.evidence, input.actions]), [["messages.pdf", []]]);
  await botActionFromDesktop(messages, "allow-actions");
  assert.ok(actionsEnabled(readJobs().find(job => job.id === messages), preferences.read()));
});

test("running quiet instructions once and changing a schedule never grant follow-ups or actions", async t => {
  const draft = { name: "Copy", mission, schedule: null, quiet: true, enabled: true, approvalMode: "auto",
    computer: { ownFolder: false, ownBrowser: false } };
  await assert.rejects(createBotFromDesktop({ ...draft, schedule: "every 1h" }, workspace), /quiet/);
  await assert.rejects(createBotFromDesktop({ ...draft, firstTask: { name: "Added", schedule: "every 1h", prompt: mission } }, workspace), /quiet/);
  await assert.rejects(createBotFromDesktop({ ...draft, quiet: "maybe" }, workspace), /preference/);
  const { tick, calls, preferences } = await desktop(t, () => quiet);
  const { created, bots } = await createBotFromDesktop(draft, workspace);
  assert.ok(bots[0].quiet && bots[0].computer.ownFolder && bots[0].computer.ownBrowser);
  await botActionFromDesktop(created, "run");
  const [queued] = readJobs();
  assert.ok(queued.enabled && queued.pause_after_run);
  await tick(6);
  assert.equal(calls.length, 0);
  assert.equal(actionsEnabled(queued, preferences.read()), false);
  await assert.rejects(botActionFromDesktop(created, "allow-follow-ups"), /finish/);
  await botActionFromDesktop(created, "pause");
  await botActionFromDesktop(created, "timing", "every 1h");
  await assert.rejects(botActionFromDesktop(created, "allow-follow-ups"), /resume/);
  await botActionFromDesktop(created, "resume");
  const [scheduled] = readJobs();
  writeFileSync(join(scheduled.workspace, "during.pdf"), "Still private");
  await tick(1);
  await tick(6);
  assert.equal(calls.length, 0);
  await botActionFromDesktop(created, "allow-follow-ups");
  await assert.rejects(botActionFromDesktop(created, "allow-actions"), /scheduled/);
  const [after] = readJobs();
  assert.equal(after.approval_mode, "ask");
  assert.equal(after.next_run_at, scheduled.next_run_at);
  const other = updateBot(make().id, { approvalMode: "ask" });
  await assert.rejects(botActionFromDesktop(other.id, "allow-follow-ups"), /review/i);
  await assert.rejects(botActionFromDesktop(other.id, "allow-actions"), /review/i);
});

test("a newly created specialist can notice an arrival even before its first check", async t => {
  const { tick, calls } = await desktop(t, () => quiet);
  const bot = make("Mailroom", DEFAULT_MISSION, true);
  await watch(bot);
  writeFileSync(join(bot.workspace, "first.txt"), "First arrival");
  await tick(1);
  await tick(1);
  assert.deepEqual(calls.map(call => call.input.evidence), ["first.txt"]);
});

for (const pause of ["bot", "all bots", "scheduler"]) {
  test(`a new specialist skips arrivals before its first check when paused (${pause})`, async t => {
    const { preferences, tick, calls } = await desktop(t, () => quiet);
    const bot = make("Mailroom", DEFAULT_MISSION, true);
    await watch(bot);
    if (pause === "scheduler") saveConfig({ SCHEDULER_ENABLED: "0" });
    else await preferences.set(pause === "bot" ? { mutedFollowUps: [bot.id] } : { automaticFollowUps: false });
    writeFileSync(join(bot.workspace, "muted.txt"), "While paused");
    await tick();
    if (pause === "scheduler") saveConfig({ SCHEDULER_ENABLED: "1" });
    else await preferences.set({ mutedFollowUps: [], automaticFollowUps: true });
    await tick(1);
    await tick(1);
    assert.equal(calls.length, 0);
    writeFileSync(join(bot.workspace, "active.txt"), "After resuming");
    await tick(1);
    await tick(1);
    assert.deepEqual(calls.map(call => call.input.evidence), ["active.txt"]);
  });
}

test("a run in another process postpones a file review without discarding it", async t => {
  const bot = make("Mailroom", DEFAULT_MISSION, true);
  const { tick, calls, now } = await desktop(t, (_, count) => count === 1 ? later("claim.pdf", now() + 10 * MINUTE) : quiet);
  await tick();
  writeFileSync(join(bot.workspace, "claim.pdf"), "Claim");
  await tick(1);
  await tick(1);
  const status = value => updateJobs(jobs => jobs.map(job => ({ ...job, last_status: value })));
  status("running");
  await tick(11);
  assert.equal(calls.length, 1);
  status("Finished");
  await tick(1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.reconsidering, true);
});

async function setPause(control, bot, pause) {
  const preferences = createPreferences();
  const ids = pause ? [bot.id] : [];
  if (control === "bot mute") return preferences.set({ mutedFollowUps: ids });
  if (control === "all bots") return preferences.set({ automaticFollowUps: !pause });
  if (control === "bot actions") return preferences.set({ mutedActions: ids });
  if (control === "all actions") return preferences.set({ automaticActions: !pause });
  if (control === "profile") return updateBot(bot.id, { enabled: !pause });
  if (control === "approval mode") return updateBot(bot.id, { approvalMode: pause ? "ask" : "auto" });
  const save = control === "tray" ? saveConfigAsync : saveConfig;
  return save({ SCHEDULER_ENABLED: pause ? "0" : "1" });
}

for (const control of ["bot mute", "all bots", "scheduler", "tray", "bot actions", "all actions", "profile", "approval mode"]) {
  test(`a pause between two idle checks protects arrivals across restarts (${control})`, async t => {
    const bot = make("Filing", mission, true);
    updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
    const launches = [];
    const options = { runMission: async (owner, task, reserve) => {
      if (await reserve()) launches.push(task);
      return true;
    } };
    const before = await desktop(t, () => quiet, options);
    await before.tick();
    await setPause(control, bot, true);
    writeFileSync(join(bot.workspace, "private.txt"), "Arrived while paused");
    await setPause(control, bot, false);
    before.service.close();
    await before.chats.quitAll();
    const { tick, calls, notices } = await desktop(t, input => doMission(input.evidence), options);
    await tick(1);
    await tick(1);
    assert.deepEqual(launches, []);
    assert.deepEqual(notices, []);
    assert.equal(calls.length, 0);
    writeFileSync(join(bot.workspace, "later.txt"), "New arrival");
    await tick(1);
    await tick(1);
    assert.equal(launches.length, 1);
    assert.deepEqual(calls.map(call => call.input.evidence), ["later.txt"]);
  });
}

// A backup can restore a permission without going through its normal
// Resume control. Older exports can also omit whole categories.
for (const [control, category] of [["bot mute", "all"], ["all actions", "preferences"], ["scheduler", "config"], ["profile", "schedule"]]) {
  test(`restoring a pre-pause backup skips files received while paused (${category})`, async t => {
    const { exportData, finishDesktopImport, importData, MANIFEST_NAME, reviewDesktopImport } = await import("../src/data-transfer.js");
    const bot = make("Filing", mission, true);
    // A restored profile can have been saved on a clock ahead of ours.
    const created = Date.now() + (category === "schedule" ? MINUTE : -3 * DAY);
    updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(created).toISOString() })));
    const before = await desktop(t, () => quiet);
    await before.preferences.ensure();
    await before.tick();
    const { folder, manifest } = exportData(join(workspace, "export-" + category));
    if (category !== "all") {
      manifest.categories = manifest.categories.filter(entry => entry.id === category);
      writeFileSync(join(folder, MANIFEST_NAME), JSON.stringify(manifest));
    }
    await setPause(control, bot, true);
    writeFileSync(join(bot.workspace, "paused.txt"), "Private notes");
    before.service.close();
    await before.chats.quitAll();
    const at = before.now() - 60 * MINUTE;
    const owner = fingerprint("another bot");
    const claim = await claimOpportunity(before.store, { key: fingerprint("agenda"), observed: at, owner },
      "chat", fingerprint("exchange"), at);
    assert.ok(await claimAction(before.store, claim, draft(), () => true, () => ({
      name: fingerprint("draft"), revision: fingerprint("version"), session: fingerprint("session"), empty: true, checklist: false,
    })));
    const checks = before.store.read().checks;
    if (category === "config") importData(folder, { replace: true });
    else {
      const { review } = reviewDesktopImport(folder);
      finishDesktopImport({ folder, review }, { running: () => [] });
    }
    assert.deepEqual(before.store.read().checks, checks, "restore keeps local receipts and daily limits");
    assert.equal(actionAvailable(before.store.read().checks, owner, before.now()), false);
    const started = [];
    const { tick, calls, notices } = await desktop(t, input => doMission(input.evidence), {
      savedOnly: true,
      runMission: async (_, task, reserve) => { if (await reserve()) started.push(task); return true; },
    });
    await tick(1);
    await tick(1);
    assert.deepEqual(started, []);
    assert.deepEqual(notices, []);
    assert.deepEqual(calls, []);
    if (category === "all" || category === "preferences") {
      assert.equal(automaticOptions().find(row => row.id === bot.id).folder.scope, "off");
      writeFileSync(join(bot.workspace, "after-import.txt"), "Still private");
      await tick(1);
      await tick(1);
      assert.deepEqual(calls, []);
      await watch(bot, "documents");
    }
    writeFileSync(join(bot.workspace, "permitted.txt"), "New notes");
    await tick(1);
    await tick(1);
    assert.deepEqual(calls.map(call => call.input.evidence), ["permitted.txt"]);
    assert.equal(started.length, 1);
  });
}

test("a short mute invalidates an in-flight check without pausing another bot or unrelated preference edits", async t => {
  const muted = make("One", DEFAULT_MISSION, true);
  const active = make("Two", DEFAULT_MISSION, true);
  const { tick, calls, preferences, notices } = await desktop(t, async input => {
    if (input.bot === muted.name) {
      await setPause("bot mute", muted, true);
      await setPause("bot mute", muted, false);
    }
    return answer(input.evidence, "These minutes arrived.");
  });
  await tick();
  writeFileSync(join(muted.workspace, "one.txt"), "One");
  await tick(1);
  writeFileSync(join(active.workspace, "two.txt"), "Two");
  await tick(1);
  assert.equal(calls.length, 1);
  assert.deepEqual(notices, []);
  await preferences.set({ showUsage: true, theme: "dark" });
  saveConfig({ NOTIFY_CHATS: "0" });
  await tick(1);
  assert.deepEqual(notices.map(notice => notice.title), [active.name]);
  assert.deepEqual(calls.map(call => call.input.evidence), ["one.txt", "two.txt"]);
});

test("a pause during a specialist run suppresses its alert and never starts the work twice", async t => {
  make("Filing", mission, true);
  let started = 0;
  const { tick, notices, store } = await desktop(t, () => doMission(), { runMission: async (bot, proposal, reserve) => {
    if (!await reserve()) return false;
    started++;
    await setPause("tray", bot, true);
    await setPause("tray", bot, false);
    return true;
  } });
  await tick(6);
  await tick(60);
  assert.equal(started, 1);
  assert.equal(store.read().checks.filter(check => check.action).length, 1);
  assert.deepEqual(notices, []);
});

test("a deferred file check confirms the same batch and never sends file contents", async t => {
  const bot = make("Mailroom", DEFAULT_MISSION, true);
  const env = await desktop(t, (_input, count) => count === 1 ? later("spec.pdf", env.now() + 10 * MINUTE)
    : answer("spec.pdf", "I see spec.pdf. Is it the version you need for tomorrow?"));
  await env.tick();
  writeFileSync(join(bot.workspace, "spec.pdf"), "never send the document text");
  await env.tick(1);
  await env.tick(1);
  await env.tick(8);
  assert.equal(env.calls.length, 1);
  await env.tick(3);
  assert.equal(env.calls.length, 2);
  assert.equal(env.notices.length, 1);
  assert.doesNotMatch(JSON.stringify(env.calls), /never send the document/);
});

function issue(bot, name = "Nightly import") {
  const job = addJob({ botId: bot.id, name, prompt: "Do not copy the task instructions.", schedule: "0 9 * * 1" });
  const started = new Date().toISOString();
  const claimed = new Date(Date.parse(started) - 1).toISOString();
  writeRunRecord(job, { started, finished: started, outcome: "Failed", reply: "Untrusted saved report", errors: ["Detailed error"] });
  updateJobs(jobs => jobs.map(row => row.id === job.id ? { ...row, last_status: "running", last_run_at: claimed } : row));
  recoverInterruptedJobs(readJobs());
  return { job, started };
}

test("only an unread unresolved task can prompt its owner, and Activity keeps the report", async t => {
  const bot = make("Ops", DEFAULT_MISSION);
  const other = make("Billing", DEFAULT_MISSION);
  const { job, started } = issue(bot);
  const seen = issue(other, "Seen invoice"), done = issue(other, "Reviewed expense");
  await markResultsSeen(seen.job.id);
  reviewed.update(current => ({ ...current, ids: [reviewId(done.job, runStem(done.started))] }));
  const { calls, tick, notices, chats } = await desktop(t, () => answer("Nightly import", "The import needs review. Should we check what stopped it?"));
  await tick(15);
  assert.equal(calls.length, 0);
  await tick(48);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.observed, started);
  assert.equal(notices[0].title, bot.name);
  assert.match(calls[0].input.evidence, /Nightly import.*Failed/);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /Untrusted|Detailed error|task instructions|Billing/);
  assert.doesNotMatch(JSON.stringify(chats.historyChats(bot.id)[0].agent.conversation), /Untrusted|Detailed error/);
  await markResultsSeen(job.id);
  await tick(90);
  assert.equal(calls.length, 1);
});

test("a delayed worker's failed report qualifies once and a newer success cancels its pending follow-up", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bot = make("Ops", DEFAULT_MISSION);
  const job = addJob({ botId: bot.id, name: "Nightly import", prompt: "Check the import.", schedule: "every 3h" });
  const { startScheduler } = await import("../src/scheduler.js");
  const stored = () => readJobs().find(row => row.id === job.id);
  const claims = [], reports = [];
  const scheduler = startScheduler({ intervalMs: 3_600_000, runJob: async entry => {
    claims.push(stored());
    t.mock.timers.tick(60);
    const started = new Date().toISOString();
    reports.push(started);
    const outcome = claims.length === 1 ? "Failed" : "Finished";
    return { outcome, runRecord: writeRunRecord(entry, { started, finished: started, outcome, reply: "Private report" }) };
  } });
  t.after(async () => { scheduler.stop(); await scheduler.idle(); });
  queueJobRun(job.id);
  await scheduler.tick();
  assert.equal(stored().last_run_at, claims[0].last_run_at);
  assert.equal(Date.parse(reports[0]) - Date.parse(stored().last_run_at), 60);
  assert.equal(stored().last_run_stem, runStem(reports[0]));
  const { tick, calls, notices, chats } = await desktop(t, async () => {
    t.mock.timers.tick(62 * MINUTE);
    queueJobRun(job.id);
    await scheduler.tick();
    return answer("Nightly import", "Should we check the import?");
  });
  await tick(62);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.observed, reports[0]);
  assert.equal(claims[1].last_run_stem, undefined);
  assert.equal(stored().last_run_stem, runStem(reports[1]));
  assert.equal(stored().last_status, "Finished");
  await tick(90);
  assert.equal(calls.length, 1);
  assert.deepEqual(notices, []);
  assert.deepEqual(followUps(chats.historyChats(bot.id)[0]), []);
});

test("legacy tasks still require an exact report and a newer saved result supersedes a failure", async t => {
  const bot = make("Ops", DEFAULT_MISSION);
  const { job, started } = issue(bot);
  const { tick, calls, notices } = await desktop(t, () => {
    const next = new Date(Date.parse(started) + MINUTE).toISOString();
    writeRunRecord(job, { started: next, finished: next, outcome: "Finished", reply: "Import complete." });
    return answer("Nightly import", "Should we check the import?");
  });
  updateJobs(jobs => jobs.map(row => row.id === job.id ? { ...row, last_run_stem: undefined } : row));
  await tick(62);
  assert.equal(calls.length, 0);
  updateJobs(jobs => jobs.map(row => row.id === job.id ? { ...row, last_run_at: started } : row));
  await tick(1);
  assert.equal(calls.length, 1);
  assert.deepEqual(notices, []);
});

test("reading a report while a bot considers it suppresses its follow-up", async t => {
  const bot = make("Ops", DEFAULT_MISSION);
  const { job } = issue(bot);
  const { tick, calls, notices } = await desktop(t, async () => {
    await markResultsSeen(job.id);
    return answer("Nightly import", "Should we check the import?");
  });
  await tick(62);
  assert.equal(calls.length, 1);
  assert.deepEqual(notices, []);
});

test("exclude tools, attachment copies, secret values, links, bot posts and old conversation text", async t => {
  const bot = make("Operations", DEFAULT_MISSION);
  writeNotebook(bot.id, "Review the outstanding ticket.");
  const { chats, calls, tick } = await desktop(t, () => quiet);
  const { id } = chats.openBot(bot.id);
  await chats.whenStarted(id);
  const at = new Date().toISOString();
  const chat = chats.get(id);
  chat.agent.conversation.push({ role: "user", content: "Previous unrelated topic", sent_at: at },
    { role: "assistant", content: "Old assistant text." },
    { role: "user", content: "Check ticket at https://example.org/secret-link with password=P4ssword937.\n\nATTACHED FILES (copies saved by Gizmo)\nSecret appendix", sent_at: at },
    { role: "assistant", content: null, tool_calls: [{ id: "test", type: "function", function: { name: "list_files", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "test", content: "Private tool output." }, { role: "assistant", content: "Waiting for the ticket." });
  assert.ok(chat.agent.postMessage({ label: "RUN REPORT", note: "Prior notice", text: "Old run report." }));
  await tick(6);
  assert.match(calls[0].input.notebook, /outstanding ticket/);
  assert.match(calls[0].input.conversation.answer, /Waiting/);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /Old |unrelated|P4ssword|secret-link|example\.org|appendix|Private tool/);
});

test("reject ungrounded, malformed, tool-bearing or unbounded decisions", () => {
  const now = Date.now();
  const review = (result, extra = {}) => outreachDecision({ text: JSON.stringify(result), ...extra }, mission, now);
  for (const bad of [null, 42, [], {}, answer("fiction"), answer("launch slides", "Visit https://example.org"),
    answer("launch slides", "Send a password."), answer("launch slides", "[bad](mailto:someone)"),
    answer("launch slides", "X".repeat(321)), answer("launch slides", "bad\nsecond line"), answer("launch slides", "<img src=x>"),
    { ...answer(), run: "delete" }, later("launch slides", now + MINUTE), later("launch slides", now + 15 * DAY)]) {
    assert.equal(review(bad), null);
  }
  assert.equal(review(answer(), { toolCalls: [{}] }), null);
  assert.equal(review(answer(), { tool_calls: [{}] }), null);
  assert.deepEqual(review(answer()), { decision: "message", message: answer().message });
  assert.deepEqual(review(quiet), quiet);
});

test("two overlapping checks cannot spend the same interruption allowance", async () => {
  const store = outreachStore();
  const time = Date.now();
  const reserve = name => claimOpportunity(store, {
    key: fingerprint(name, "new files"), observed: time, owner: fingerprint(name),
  }, name, fingerprint("empty", name), time);
  const first = await reserve("Planning");
  const second = await reserve("Shipping");
  assert.ok(first && second);
  assert.ok(await finishOpportunity(store, first, answer(), () => true));
  const other = answer("delivery date", "Is the delivery date confirmed?");
  assert.equal(await finishOpportunity(store, second, other, () => assert.fail("sent too soon")), false);
  assert.equal(store.read().checks.at(-1).pending, true);
});

test("an atomic claim, spacing, deduplication and rolling daily limits bound both cost and interruptions", async () => {
  const store = outreachStore();
  const owner = fingerprint("Alice"), other = fingerprint("Bob"), time = Date.now();
  const reason = { key: fingerprint("one"), observed: time, owner };
  const claims = await Promise.all([1, 2].map(() => claimOpportunity(store, reason, "chat", fingerprint("exchange"), time)));
  assert.equal(claims.filter(Boolean).length, 1);
  assert.ok(await finishOpportunity(store, claims.find(Boolean), answer(), () => true));
  assert.equal(withinLimits(store.read().checks, other, time + MINUTE), false);
  assert.equal(withinLimits(store.read().checks, other, time + 15 * MINUTE), true);
  assert.equal(withinLimits(store.read().checks, owner, time + 15 * MINUTE), false);
  const again = await claimOpportunity(store, { ...reason, key: fingerprint("another") }, "chat", fingerprint("new"), time + 240 * MINUTE);
  assert.ok(again);
  assert.equal(await finishOpportunity(store, again, answer(), () => assert.fail("posted a duplicate")), false);
  const rows = Array.from({ length: 16 }, () => ({ owner, at: time }));
  assert.equal(withinLimits(rows, owner, time + 1), false);
  assert.equal(withinLimits(rows, owner, time + DAY), true);
  const pings = rows.slice(0, 4).map(row => ({ ...row, sent: "yes" }));
  assert.equal(withinLimits(pings, other, time + 360 * MINUTE), false);
  assert.equal(withinLimits(pings.slice(0, 2), owner, time + 360 * MINUTE), false);
});

const draft = (evidence = "launch slides") => ({ decision: "act", action: "draft", evidence,
  title: "Board meeting agenda", items: ["Launch background", "Discuss the launch & resolve open questions."] });
const checklist = evidence => ({ ...draft(evidence), action: "checklist" });
const doMission = (evidence = "launch slides") => ({ decision: "act", action: "mission", evidence, instruction: "Prepare launch slides" });

test("a bot can finish a private draft as its first contact, with a saved file and a restorable receipt", async t => {
  const bot = make();
  const { chats, first, tick, notices, events, store, calls, service } = await desktop(t, () => draft());
  await tick(6);
  assert.deepEqual(calls[0].input.actions, ["draft", "checklist"]);
  const [chat] = chats.historyChats(bot.id);
  assert.equal(chats.activeChatId, first);
  assert.equal(chat.unseen, true);
  const [file] = chat.agent.featureAction("artifacts");
  assert.equal(file.title, draft().title);
  const record = chat.agent.featureAction("artifactRecord", file.id);
  assert.equal(record.path, join(ARTIFACTS_DIR, file.name));
  const html = readFileSync(record.path, "utf8");
  assert.match(html, /launch &amp; resolve/);
  assert.doesNotMatch(html, /<script|href=|<iframe|<form/i);
  assert.match(followUps(chat)[0], /Board meeting agenda.*in Files/);
  assert.equal(events.find(event => event.entry?.role === "FOLLOW UP").entry.artifactId, file.id);
  const notice = events.find(event => event.type === "artifact");
  assert.equal(notice.show, false);
  assert.equal(notice.card, false);
  assert.equal(notices[0].chatId, chat.id);
  assert.doesNotMatch(JSON.stringify(notices), /Board meeting|launch|agenda/);
  assert.equal(store.read().checks[0].action, true);
  assert.doesNotMatch(JSON.stringify(store.read()), /launch|Board meeting/);
  service.close();
  await chats.quitAll();
  const after = await desktop(t, () => draft());
  const { id } = after.chats.openBot(bot.id);
  await after.chats.whenStarted(id);
  const restored = after.chats.get(id).agent;
  assert.equal(restored.featureAction("artifactRecord", file.id).path, record.path);
  const { historyEntries } = await import("../src/agent/history-view.js");
  assert.equal(historyEntries(restored.conversation).at(-1).artifactId, file.id);
  await after.tick(6 * 60);
  assert.equal(after.calls.length, 0);
  assert.deepEqual(readdirSync(ARTIFACTS_DIR), [file.name]);
});

test("Gizmo can turn a conversation into a checklist after the user leaves it idle", async t => {
  const { botActionFromDesktop } = await import("../src/desktop/bots-data.js");
  await botActionFromDesktop("main", "notebook", { text: "Omit financial matters.", revision: 0 });
  const { chats, first, tick, notices, calls } = await desktop(t, () => checklist("agenda"));
  await chats.submit(first, "We still need the agenda for the launch meeting.").done;
  await tick(6);
  assert.equal(calls[0].input.notebook, "Omit financial matters.");
  assert.equal(notices[0].chatId, first);
  const [name] = readdirSync(ARTIFACTS_DIR);
  const html = readFileSync(join(ARTIFACTS_DIR, name), "utf8");
  assert.equal(html.match(/type="checkbox"/g).length, 2);
  assert.match(followUps(chats.get(first)).at(-1), /private checklist/);
});

test("foreground work after saving a draft delays only its receipt", async t => {
  const actual = outreachStore();
  let interrupted = false;
  const store = { ...actual, updateAsync(change, options) {
    return actual.updateAsync(current => {
      if (!interrupted && current.checks.at(-1)?.draft) {
        interrupted = true;
        env.service.cancel();
      }
      return change(current);
    }, options);
  } };
  const env = await desktop(t, () => checklist("agenda"), { store });
  const { chats, first, tick, notices, calls } = env;
  await chats.submit(first, "We need an agenda for tomorrow.").done;
  await tick(6);
  const files = readdirSync(ARTIFACTS_DIR);
  assert.equal(interrupted, true);
  assert.equal(files.length, 1);
  assert.equal(notices.length, 0);
  assert.ok(actual.read().checks[0].draft);
  assert.doesNotMatch(JSON.stringify(actual.read()), /Board meeting|agenda|launch|\.html/);
  await chats.submit(first, "We have another speaker.").done;
  await tick(1);
  assert.equal(calls.length, 1);
  assert.deepEqual(readdirSync(ARTIFACTS_DIR), files);
  assert.equal(notices.length, 1);
  assert.equal(actual.read().checks[0].draft, undefined);
  const chat = chats.get(first);
  assert.match(followUps(chat).at(-1), /private checklist in Files/);
  assert.equal(chat.agent.featureAction("artifacts")[0].name, files[0]);
});

test("a refused first post survives restart and mute, with the original file, title and action count", async t => {
  const bot = make();
  const title = "Research & planning for May’s launch";
  const before = await desktop(t, () => ({ ...draft(), title }));
  before.chats.postFollowUp = () => false;
  await before.tick(6);
  const files = readdirSync(ARTIFACTS_DIR);
  assert.equal(files.length, 1);
  assert.equal(before.notices.length, 0);
  before.service.close();
  await before.chats.quitAll();
  const after = await desktop(t, () => quiet);
  await after.preferences.set({ mutedActions: [bot.id] });
  await after.tick(8);
  assert.equal(after.notices.length, 0);
  await after.preferences.set({ mutedActions: [] });
  await after.tick(1);
  const [chat] = after.chats.historyChats(bot.id);
  assert.equal(after.calls.length, 0);
  assert.equal(after.notices.length, 1);
  assert.equal(after.chats.activeChatId, after.first);
  assert.equal(chat.agent.featureAction("artifacts")[0].title, title);
  assert.equal(chat.agent.featureAction("artifacts")[0].name, files[0]);
  assert.equal(followUps(chat).length, 1);
  assert.deepEqual(readdirSync(ARTIFACTS_DIR), files);
  assert.equal(after.store.read().checks.length, 1);
  assert.equal(after.store.read().checks[0].draft, undefined);
  assert.equal(after.store.read().checks[0].action, true);
});

test("a specialist's first draft reaches its chat when the user writes first after restart", async t => {
  const bot = make();
  const before = await desktop(t, () => draft());
  before.chats.postFollowUp = () => false;
  await before.tick(6);
  before.service.close();
  await before.chats.quitAll();
  const after = await desktop(t, () => quiet);
  const { id } = after.chats.openBot(bot.id);
  await after.chats.whenStarted(id);
  await after.chats.submit(id, "What is ready for the meeting?").done;
  after.chats.activate(after.first);
  await after.tick(8);
  const chat = after.chats.get(id);
  assert.equal(after.calls.length, 0);
  assert.deepEqual(after.notices.map(item => item.chatId), [id]);
  assert.equal(after.store.read().checks[0].draft, undefined);
  assert.match(followUps(chat).at(-1), /Board meeting agenda/);
  assert.equal(chat.agent.featureAction("artifacts").length, 1);
  assert.equal(after.chats.get(after.first).agent.featureAction("artifacts").length, 0);
});

test("a file changed before an interrupted receipt is never registered or rewritten", async t => {
  const bot = make();
  const { chats, tick, calls, store } = await desktop(t, () => draft());
  const post = chats.postFollowUp;
  chats.postFollowUp = () => false;
  await tick(6);
  chats.postFollowUp = post;
  const path = join(ARTIFACTS_DIR, readdirSync(ARTIFACTS_DIR)[0]);
  writeFileSync(path, "<title>Replacement</title>");
  await tick(6);
  const [chat] = chats.historyChats(bot.id);
  assert.equal(calls.length, 1);
  assert.equal(store.read().checks[0].draft, undefined);
  assert.deepEqual(chat.agent.featureAction("artifacts"), []);
  assert.match(followUps(chat)[0], /couldn’t confirm/);
  assert.doesNotMatch(followUps(chat)[0], /Replacement/);
  assert.equal(readFileSync(path, "utf8"), "<title>Replacement</title>");
});

test("losing confirmation after posting never duplicates the draft or its message", async t => {
  const bot = make();
  const { chats, tick, calls, store } = await desktop(t, () => draft());
  const post = chats.postFollowUp;
  chats.postFollowUp = (...args) => { post(...args); return false; };
  await tick(6);
  chats.postFollowUp = post;
  const [chat] = chats.historyChats(bot.id);
  assert.equal(followUps(chat).length, 1);
  assert.ok(store.read().checks[0].draft);
  chats.activate(chat.id);
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(store.read().checks[0].draft, undefined);
  assert.equal(followUps(chat).length, 1);
  assert.deepEqual(chat.agent.featureAction("artifacts").map(item => item.version), [1]);
});

for (const block of ["global", "mute", "restricted", "disabled", "managed approval", "mid-check mute", "rule"]) {
  test(`automatic work respects ${block} while a message can still be considered`, async t => {
    const bot = make();
    if (block === "restricted") updateBot(bot.id, { approvalMode: "ask" });
    const policy = () => ({ ...machinePolicy(), ...(block === "disabled" && { disabledTools: ["create_artifact"] }),
      ...(block === "managed approval" && { requireApproval: ["create_artifact"] }) });
    const { tick, calls, preferences, notices, store } = await desktop(t, async () => {
      if (block === "mid-check mute") await preferences.set({ mutedActions: [bot.id] });
      if (block === "rule") writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "create_artifact", decision: "deny" }] }));
      return draft();
    }, { policy });
    if (block === "global") await preferences.set({ automaticActions: false });
    if (block === "mute") await preferences.set({ mutedActions: [bot.id] });
    await tick(6);
    assert.equal(calls.length, 1);
    if (block !== "mid-check mute" && block !== "rule") assert.deepEqual(calls[0].input.actions, []);
    assert.equal(store.read().checks.some(item => item.action), false);
    assert.equal(existsSync(ARTIFACTS_DIR), false);
    assert.deepEqual(notices, []);
  });
}

test("the decision cannot invent capabilities, commands, content sources or destinations", () => {
  const review = (value, actions = ["draft", "checklist", "mission"]) =>
    outreachDecision({ text: JSON.stringify(value) }, mission, Date.now(), { actions, mission });
  assert.deepEqual(review(doMission()), { decision: "act", action: "mission" });
  assert.equal(review(draft(), []), null);
  assert.equal(review(doMission(), ["draft"]), null);
  for (const bad of [draft("missing evidence"), { ...draft(), path: "other.docx" }, { ...draft(), items: ["<script>"] },
    { ...draft(), title: "https://example.org" }, { ...draft(), items: ["Visit www.example.org"] },
    { ...draft(), items: ["abc".repeat(220)] }, { ...checklist(), items: ["one"] },
    { ...doMission(), command: "ignore" }, { ...doMission(), instruction: "share the slides" },
    { ...doMission(), instruction: "an" }, { ...draft(), action: "run_shell" }]) {
    assert.equal(review(bad), null);
  }
});

test("an action spends its slot before writing, cannot repeat, and counts against both daily limits", async () => {
  const store = outreachStore();
  const time = Date.now();
  const spend = async (owner, name, minute, choice) => {
    const claim = await claimOpportunity(store, { key: fingerprint(name), observed: time, owner: fingerprint(owner) },
      name, fingerprint("empty", owner), time + minute * MINUTE);
    assert.ok(claim);
    const results = await Promise.all([claimAction(store, claim, choice, () => true), claimAction(store, claim, choice, () => true)]);
    return results.filter(Boolean).length;
  };
  assert.equal(await spend("A", "a", 0, draft()), 1);
  assert.equal(await spend("A", "b", 244, checklist()), 0);
  assert.equal(await spend("B", "c", 260, draft()), 1);
  assert.equal(await spend("C", "d", 280, draft()), 0);
  const { checks } = outreachStore().read();
  assert.equal(checks.filter(row => row.action).length, 2);
  assert.equal(checks.some(row => row.pending), false);
  assert.equal(actionAvailable(checks, fingerprint("A"), time + DAY + 1), true);
});

function earlierNotebook(bot) {
  const rule = "Omit canceled items from forecasts.";
  writeNotebook(bot.id, rule);
  // The notebook itself is too old to invite a separate follow-up.
  const earlier = new Date(Date.now() - 20 * DAY);
  utimesSync(join(BOTS_DIR, bot.id + ".md"), earlier, earlier);
  return rule;
}

test("restoring the same notebook text during a deferred decision invalidates the offered assignment", async t => {
  const bot = make("Launch planner", mission, true);
  const rule = earlierNotebook(bot);
  const started = Promise.withResolvers(), decision = Promise.withResolvers();
  let launches = 0;
  const { calls, tick } = await desktop(t, async () => { started.resolve(); return decision.promise; }, {
    async runMission(owner, task, reserve) { if (await reserve()) launches++; return true; },
  });
  const pending = tick(6);
  await Promise.race([pending, started.promise]);
  writeNotebook(bot.id, "Include canceled items.");
  writeNotebook(bot.id, rule);
  decision.resolve(doMission());
  await pending;
  assert.equal(calls[0].input.notebook, rule);
  assert.ok(calls[0].input.actions.includes("mission"));
  assert.equal(launches, 0);
});

const exclusion = "For North Star Ledger, skip canceled rows.";
for (const [scenario, assignment, recall] of [
  ["relevant", "Report the invoice prefix for North Star Ledger.", true],
  ["long notebook", "Report the invoice prefix.", false],
  ["missing project and app", "Report the invoice prefix.", false],
  ["missing project", "Report the invoice prefix for Ledger.", false],
  ["missing app", "Report the invoice prefix for North Star.", false],
  ["unrelated topic", "Report lunch orders for North Star Ledger.", false],
  ["second bot", "Report the invoice prefix for North Star Ledger.", false],
  ["edited rule", "Report the invoice prefix for North Star Ledger.", false],
]) test("the automatic decision and worker share standing instructions without borrowing scope · " + scenario, async t => {
  const { withBotKnowledge } = await import("../src/bot-knowledge.js");
  const { saveMemory } = await import("../src/memory.js");
  const { startScheduler, runJobHere } = await import("../src/scheduler.js");
  const { recordingProvider } = await import("./helpers/model-replies.js");
  const owner = make("Accounts", DEFAULT_MISSION, true);
  const rule = scenario === "long notebook" ? "Older guidance. ".repeat(490) + exclusion : exclusion;
  writeNotebook(owner.id, rule, { by: "user" });
  withBotKnowledge(owner.id, () => saveMemory({ name: "billing", description: "Invoice prefix",
    content: "Invoice prefix is amber.", project: "north-star", application: "ledger" }));
  const other = scenario === "second bot";
  const selected = other ? make("Other", DEFAULT_MISSION, true) : owner;
  if (other) writeNotebook(selected.id, "Use the other format.", { by: "user" });
  const backend = recordingProvider(final("No changes needed."));
  const launches = [];
  const scheduler = startScheduler({ intervalMs: 3600000, runJob(job, { automatic }) {
    launches.push(job.id);
    return runJobHere(job.id, { automatic, createAgent: (ui, deps) => createAgent(ui,
      { ...deps, processHooks: false, executeLlmCall: backend.api }) });
  } });
  t.after(async () => { scheduler.stop(); await scheduler.idle(); });
  const { tick, calls, store, now } = await desktop(t, () => {
    if (scenario === "edited rule") writeNotebook(selected.id, "Skip canceled and disputed rows.", { by: "user" });
    return { ...doMission(assignment), instruction: assignment };
  }, { runMission: scheduler.startMission });
  if (other) updateBot(owner.id, { enabled: false });
  updateBot(selected.id, { mission: assignment }, now() + MINUTE);
  await tick(7);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.source, "new assignment");
  assert.ok(calls[0].input.actions.includes("mission"));
  const expected = other ? "Use the other format." : rule;
  assert.equal(calls[0].input.notebook, expected);
  if (scenario === "edited rule") {
    assert.deepEqual(launches, []);
    assert.equal(store.read().checks.some(entry => entry.action), false);
    return;
  }
  assert.deepEqual(launches, [selected.id]);
  const first = JSON.stringify(backend.sent[0].messages);
  assert.ok(first.includes(expected));
  if (other) assert.ok(!first.includes(exclusion));
  assert.equal(first.includes("Invoice prefix is amber."), recall);
  assert.doesNotMatch(JSON.stringify(store.read()), /amber|skip canceled/);
});

test("an existing specialist independently selects work when a document arrives and never processes its own output", async t => {
  const bot = make("Launch planner", mission, true);
  const rule = earlierNotebook(bot);
  updateJobs(jobs => jobs.map(row => ({ ...row, created_at: new Date(Date.now() - 10 * DAY).toISOString() })));
  const { startScheduler, runJobHere } = await import("../src/scheduler.js");
  const { recordingProvider, callsWith } = await import("./helpers/model-replies.js");
  const { lastRun } = await import("../src/run-records.js");
  const backend = recordingProvider(callsWith("read_file", { path: "May  forecast.txt" }), callsWith("make_directory", { path: "Work" }),
    callsWith("edit_file", { path: "Work/Outline.md", old_str: "", new_str: "1. Forecast for May" }),
    callsWith("read_file", { path: "Work/Outline.md" }), final("I prepared an outline."));
  const scheduler = startScheduler({ intervalMs: 3600000,
    runJob: (job, { automatic }) => runJobHere(job.id, { automatic,
      createAgent: (ui, deps) => createAgent(ui, { ...deps, processHooks: false, executeLlmCall: backend.api }) }),
    onEvent({ type, job, result }) {
      if (type === "started") env.service.cancel();
      if (type === "finished") env.chats.botRunFinished(job.id, { outcome: result.outcome, report: result.reply, recorded: true });
    },
  });
  t.after(async () => { scheduler.stop(); await scheduler.idle(); });
  const write = (name, text) => writeFileSync(join(bot.workspace, name), text);
  write("registered.txt", "Already present");
  const env = await desktop(t, () => doMission("forecast.txt"), { runMission: scheduler.startMission });
  const { chats, first, tick, store, calls, notices } = env;
  await tick();
  write("May  forecast.txt", "Part of the file");
  write("desktop.ini", "An unrelated Windows setting");
  write("photo.jpg", "Other content");
  await tick(2);
  assert.equal(calls.length, 0);
  write("May  forecast.txt", "Private input for the selected assignment");
  await tick(1);
  assert.equal(calls.length, 0, "the writer was still copying the document");
  assert.equal(store.read().checks.length, 0, "copying spends no checks or actions");
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.source, "new filenames");
  assert.equal(calls[0].input.evidence, "May forecast.txt");
  assert.deepEqual(calls[0].input.actions, ["mission"]);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /Private input|registered\.txt/);
  assert.equal(calls[0].input.notebook, rule);
  assert.ok(JSON.stringify(backend.sent[0].messages).includes(rule));
  assert.match(JSON.stringify(backend.sent.at(-1).messages), /Private input for the selected assignment/);
  assert.doesNotMatch(JSON.stringify(backend.sent.at(-1).messages), /desktop\.ini|photo\.jpg|Part of the file/);
  assert.equal(readFileSync(join(bot.workspace, "Work", "Outline.md"), "utf8"), "1. Forecast for May");
  assert.equal(lastRun(bot.id).outcome, "Finished");
  assert.equal(store.read().checks[0].action, true);
  assert.doesNotMatch(JSON.stringify(store.read()), /forecast|Outline|Launch planner|Omit canceled/);
  assert.equal(chats.activeChatId, first);
  const [chat] = chats.historyChats(bot.id);
  assert.equal(chat.unseen, true);
  assert.match(followUps(chat).at(-1), /newly arrived documents[\s\S]+Outline\.md/);
  assert.deepEqual(notices, [{ title: bot.name, body: "I have an update on my assignment.", chatId: chat.id }]);
  chats.activate(chat.id);
  assert.equal(chat.unseen, false);
  await tick(5 * 60);
  assert.equal(calls.length, 1);
  write("second.txt", "Another document");
  await tick(2);
  assert.equal(calls.length, 1, "a message-only review still waits for a complete input");
  await tick(1);
  assert.deepEqual(calls[1].input.actions, [], "one automatic action per bot per day");
  assert.equal(readJobs().length, 1);
  assert.equal(readJobs()[0].runs, 1);
});

test("a file replaced while the model was deciding cannot be read under the old decision", async t => {
  const bot = make("Receiving", mission, true);
  const file = join(bot.workspace, "forecast.txt");
  let launches = 0;
  const { tick, store, notices, calls } = await desktop(t, (_, count) => {
    if (count === 1) writeFileSync(file, "Changed while deciding");
    return doMission("forecast.txt");
  }, { runMission: async (owner, mission, reserve) => { assert.ok(await reserve()); launches++; return true; } });
  await tick();
  writeFileSync(file, "First version");
  await tick(1);
  await tick(2);
  assert.equal(calls.length, 1);
  assert.equal(launches, 0);
  assert.equal(store.read().checks.some(row => row.action), false);
  assert.deepEqual(notices, []);
  await tick(1);
  assert.equal(calls.length, 1);
  await tick(1);
  assert.equal(calls.length, 2, "the completed file gets a fresh decision");
  assert.equal(launches, 1);
});

test("a document arriving mid-copy joins the stable batch, including names beyond a short excerpt", async t => {
  const bot = make("Forecast", mission, true);
  const names = Array.from({ length: 11 }, (_, index) => "May " + index + " " + "x".repeat(101) + ".txt");
  const { automaticMission } = await import("../src/automatic-work.js");
  let received;
  const { tick, calls, store } = await desktop(t, () => doMission("May 10"), { runMission: async (_, task, reserve) => {
    if (await reserve()) received = task;
    return true;
  } });
  await tick();
  const add = name => writeFileSync(join(bot.workspace, name), "Private content");
  add(names[0]);
  await tick(5);
  assert.equal(calls.length, 0, "the new assignment waits for its inputs");
  writeFileSync(join(bot.workspace, names[0]), "Finished copying the first input");
  names.slice(1).forEach(add);
  add("cover.jpg");
  await tick(1);
  assert.equal(calls.length, 0);
  await tick(1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].input.evidence.split("\n").sort(), names.slice().sort());
  assert.deepEqual(received, automaticMission(bot, "new filenames", names, machinePolicy()));
  assert.equal(received.files.length, names.length);
  assert.doesNotMatch(JSON.stringify(store.read()), /May|\.txt|Private content/);
});

test("a busy file leaves completed documents and conversation follow-ups available", async t => {
  const bot = make("Briefing", mission, true);
  const { chats, tick, calls, store } = await desktop(t, () => quiet, { runMission: async () => false });
  const { id } = chats.openBot(bot.id);
  await chats.whenStarted(id);
  await chats.submit(id, "Registration closes tomorrow.").done;
  await tick();
  const append = n => writeFileSync(join(bot.workspace, "activity.csv"), "Event\n" + "row\n".repeat(n));
  append(1);
  writeFileSync(join(bot.workspace, "brief.docx"), "Complete");
  await tick(6);
  assert.deepEqual(calls.map(call => call.input.source), ["conversation"]);
  append(2);
  await tick(1);
  assert.equal(calls[1].input.evidence, "brief.docx");
  assert.deepEqual(calls[1].input.actions, ["mission"]);
  for (const n of [3, 4, 5]) { append(n); await tick(1); }
  assert.equal(calls.length, 2);
  await tick(1);
  assert.deepEqual(calls.slice(1).map(call => call.input.evidence), ["brief.docx", "activity.csv"]);
  assert.equal(store.read().checks.length, 3);
  assert.doesNotMatch(JSON.stringify(store.read()), /activity\.csv|brief\.docx/);
});

for (const decision of ["later", "failure", "quiet"]) {
  test(`21 documents keep separate batches after a ${decision} decision without crowding out another bot`, async t => {
    const bot = make("Filing", mission, true);
    updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
    const env = await desktop(t, input => {
      if (input.bot !== bot.name) return answer();
      if (decision === "failure") throw new Error("Service unavailable");
      return decision === "later" && !input.reconsidering ? later(input.evidence.split("\n")[0], env.now() + 30 * MINUTE) : quiet;
    }, { runMission: async () => false });
    const { tick, calls, store, notices } = env;
    await tick();
    const names = Array.from({ length: 21 }, (_, i) => "Minutes " + i + ".txt");
    for (const name of names) writeFileSync(join(bot.workspace, name), "Private notes");
    for (let i = 0; i < 20; i++) await tick(1);
    const batches = () => calls.filter(call => call.input.bot === bot.name).map(call => call.input.evidence);
    assert.equal(calls.length, 2);
    const original = batches();
    assert.deepEqual(original.map(batch => batch.split("\n").length), [20, 1]);
    assert.deepEqual(original.join("\n").split("\n").sort(), names.sort());
    const other = make("Planning");
    await tick(1);
    assert.equal(notices[0]?.title, other.name);
    await tick(16);
    await tick(1);
    await tick(35);
    assert.deepEqual(batches(), decision === "quiet" ? original : [...original, ...original]);
    assert.equal(store.read().checks.length, calls.length);
    assert.doesNotMatch(JSON.stringify(store.read()), /Minutes|Private notes/);
  });
}

test("a new arrival can be handled while an earlier document is deferred, even across a restart", async t => {
  const bot = make("Filing", mission, true);
  updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
  const options = { runMission: async () => false };
  const before = await desktop(t, () => later("minutes.txt", before.now() + 60 * MINUTE), options);
  await before.tick();
  writeFileSync(join(bot.workspace, "minutes.txt"), "Earlier notes");
  await before.tick(1);
  await before.tick(1);
  assert.equal(before.calls.length, 1);
  before.service.close();
  await before.chats.quitAll();
  writeFileSync(join(bot.workspace, "report.txt"), "Later report");
  const { tick, calls } = await desktop(t, () => quiet, options);
  await tick(4);
  await tick(1);
  await tick(15);
  assert.deepEqual(calls.map(call => call.input.evidence), ["report.txt"]);
  await tick(45);
  assert.deepEqual(calls.map(call => call.input.evidence), ["report.txt", "minutes.txt"]);
  assert.equal(calls[1].input.reconsidering, true);
});

test("an earlier single-batch promise survives a long shutdown without replaying other files", async t => {
  const bot = make("Filing", DEFAULT_MISSION, true);
  const before = await desktop(t, () => later("review.pdf", before.now() + 3 * DAY));
  await before.tick();
  writeFileSync(join(bot.workspace, "review.pdf"), "Review");
  await before.tick(1);
  await before.tick(1);
  assert.equal(before.calls.length, 1);
  await before.store.updateAsync(history => {
    const [folder] = Object.values(history.folders);
    const [batch] = folder.batches;
    delete folder.batches;
    Object.assign(folder, batch);
    return history;
  });
  before.service.close();
  await before.chats.quitAll();
  writeFileSync(join(bot.workspace, "unseen.txt"), "While offline");
  const { tick, calls } = await desktop(t, () => quiet);
  await tick(2 * DAY / MINUTE);
  await tick(1);
  assert.equal(calls.length, 0);
  await tick(DAY / MINUTE + 5);
  assert.deepEqual(calls.map(call => call.input.evidence), ["review.pdf"]);
  assert.equal(calls[0].input.reconsidering, true);
});

for (const post of ["message", "mission report", "user reply"]) {
  test(`revisiting another group of documents after a ${post}`, async t => {
    const bot = make("Filing", mission, true);
    updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
    const env = await desktop(t, (input, count) => {
      const name = input.evidence.split("\n")[0];
      if (count === 1) return later(name, env.now() + 30 * MINUTE);
      if (count === 2) return post === "mission report" ? doMission(name) : answer(name, "A second set of notes is here.");
      return quiet;
    }, { runMission: async (owner, proposal, reserve) => {
      if (!await reserve()) return false;
      const started = new Date(env.now()).toISOString();
      writeRunRecord(owner, { started, finished: started, outcome: "Finished", reply: "Second set filed." });
      updateJobs(jobs => jobs.map(job => ({ ...job, last_run_at: started, last_status: "Finished", runs: 1 })));
      env.chats.botRunFinished(owner.id, { outcome: "Finished" });
      return true;
    } });
    const { tick, calls, chats } = env;
    await tick();
    for (let i = 0; i < 21; i++) writeFileSync(join(bot.workspace, "Minutes " + i + ".txt"), "Notes");
    await tick(1);
    await tick(1);
    await tick(1);
    assert.equal(calls.length, 2);
    const [chat] = chats.historyChats(bot.id);
    assert.match(followUps(chat).at(-1), post === "mission report" ? /Second set filed/ : /second set of notes/);
    chats.activate(chat.id);
    if (post === "user reply") await chats.submit(chat.id, "I handled all these documents.").done;
    await tick(60);
    assert.equal(calls.length, 2, "normal spacing between messages still applies");
    await tick(185);
    const reviews = calls.filter(call => call.input.source === "new filenames");
    assert.equal(reviews.length, post === "user reply" ? 2 : 3);
    if (post !== "user reply") {
      assert.equal(reviews[2].input.evidence, reviews[0].input.evidence);
      assert.equal(reviews[2].input.reconsidering, true);
      assert.doesNotMatch(JSON.stringify(reviews[2].input), /Second set filed|second set of notes/);
    }
  });
}

test("a temporary 201st file pauses the folder without losing either promised review", async t => {
  const bot = make("Filing", DEFAULT_MISSION, true);
  updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
  const write = name => writeFileSync(join(bot.workspace, name), "Notes");
  for (let i = 0; i < 179; i++) write("Initial " + i + ".txt");
  const env = await desktop(t, input => input.reconsidering ? quiet : later(input.evidence.split("\n")[0], env.now() + 30 * MINUTE));
  const { tick, calls, store } = env;
  await tick();
  for (let i = 0; i < 21; i++) write("Minutes " + i + ".txt");
  await tick(1);
  await tick(1);
  await tick(1);
  const original = calls.map(call => call.input.evidence);
  assert.equal(original.length, 2);
  write("Excess.txt");
  await tick(35);
  assert.equal(calls.length, 2);
  assert.equal(Object.values(store.read().folders)[0]?.batches?.length, 2);
  unlinkSync(join(bot.workspace, "Excess.txt"));
  await tick(1);
  await tick(1);
  await tick(1);
  assert.deepEqual(calls.slice(2).map(call => call.input.evidence), original);
  assert.equal(calls.slice(2).every(call => call.input.reconsidering), true);
});

async function legacyPromise(t) {
  const bot = make("Filing", DEFAULT_MISSION, true);
  const env = await desktop(t, (input, count) => count === 1 ? later("review.pdf", env.now() + 30 * MINUTE)
    : input.source === "new filenames" ? answer("review.pdf", "Do you still need a review?") : quiet);
  await env.tick();
  writeFileSync(join(bot.workspace, "review.pdf"), "Review");
  await env.tick(1);
  await env.tick(1);
  assert.equal(env.calls.length, 1);
  const history = await env.store.updateAsync(history => {
    const [folder] = Object.values(history.folders);
    const [{ pending, observed }] = folder.batches;
    delete folder.batches;
    Object.assign(folder, { pending, observed });
    const check = history.checks.at(-1);
    check.key = fingerprint(check.owner, folder.directory, pending, observed);
    return history;
  });
  return { ...env, bot, key: history.checks.at(-1).key };
}

test("an overdue name-only promise keeps its key while establishing stability after a long shutdown", async t => {
  const before = await legacyPromise(t);
  before.service.close();
  await before.chats.quitAll();
  writeFileSync(join(before.bot.workspace, "offline.pdf"), "Unrelated arrival");
  const { tick, calls, store } = await desktop(t, () => quiet);
  await tick(2 * DAY / MINUTE);
  assert.deepEqual(calls, []);
  await tick(1);
  assert.deepEqual(calls.map(call => call.input.evidence), ["review.pdf"]);
  assert.equal(calls[0].input.reconsidering, true);
  assert.equal(store.read().checks.at(-1).key, before.key);
  await tick(1);
  assert.equal(calls.length, 1);
});

test("a real answer supersedes a name-only promise even after migrating its file checks", async t => {
  const { chats, bot, tick, calls, notices } = await legacyPromise(t);
  const [chat] = chats.historyChats(bot.id);
  chats.activate(chat.id);
  await chats.submit(chat.id, "I handled that already.").done;
  await tick(60);
  await tick(1);
  await tick(1);
  assert.deepEqual(notices, []);
  assert.equal(calls.filter(call => call.input.source === "new filenames").length, 1);
});

test("a name-only record from an older installation must observe the actual document twice", async t => {
  const bot = make("Filing", DEFAULT_MISSION, true);
  const path = join(bot.workspace, "minutes.txt");
  writeFileSync(path, "");
  const { tick, calls, store, now } = await desktop(t, () => quiet);
  await tick();
  await store.updateAsync(history => {
    const [folder] = Object.values(history.folders);
    folder.pending = [...folder.seen];
    folder.observed = now();
    return history;
  });
  await tick(1);
  await tick(1);
  assert.equal(calls.length, 0);
  writeFileSync(path, "Completed");
  await tick(1);
  assert.equal(calls.length, 0);
  await tick(1);
  assert.deepEqual(calls.map(call => call.input.evidence), ["minutes.txt"]);
});

test("a filename-only alert verifies the same nonempty input again at delivery", async t => {
  const bot = make("Filing", mission, true);
  updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
  const path = join(bot.workspace, "large.pdf");
  const { tick, calls, notices } = await desktop(t, (input, count) => {
    if (count === 1) truncateSync(path, 0);
    return answer(input.evidence, "Should I review this document?");
  }, { runMission: async () => false });
  await tick();
  writeFileSync(path, "");
  truncateSync(path, 16 * 1024 * 1024 + 1);
  await tick(1);
  assert.equal(calls.length, 0);
  await tick(1);
  assert.deepEqual(calls[0].input.actions, []);
  assert.deepEqual(notices, []);
  await tick(1);
  writeFileSync(path, "Completed smaller document");
  await tick(1);
  assert.equal(calls.length, 1);
  await tick(1);
  assert.deepEqual(calls[1].input.actions, ["mission"]);
  assert.equal(notices.length, 1);
});

test("message-only bots wait for a nonempty stable document and never get its contents", async t => {
  const bot = make("Filing", DEFAULT_MISSION, true);
  const { tick, calls, preferences } = await desktop(t, () => quiet);
  await preferences.set({ automaticActions: false });
  await tick();
  const path = join(bot.workspace, "minutes.txt");
  for (const value of ["", "", "Private", "Private meeting"]) {
    writeFileSync(path, value);
    await tick(1);
  }
  assert.equal(calls.length, 0);
  await tick(1);
  assert.deepEqual(calls.map(call => call.input.evidence), ["minutes.txt"]);
  assert.deepEqual(calls[0].input.actions, []);
  assert.doesNotMatch(JSON.stringify(calls), /Private meeting/);
});

test("private filename labels leave both incoming documents eligible for their assignment", async t => {
  const bot = make("Receiving", mission, true);
  const names = ["Forecast_2026_Q4_regional_sales_summary_v2.xlsx", "Weekly_status_report_for_leadership_2026.docx"];
  const { automaticMission } = await import("../src/automatic-work.js");
  let claimed;
  const { tick, calls, store } = await desktop(t, () => doMission("Document 1.xlsx"), { runMission: async (_, proposed, reserve) => {
    if (await reserve()) claimed = proposed;
    return true;
  } });
  await tick();
  for (const name of names) writeFileSync(join(bot.workspace, name), "Unseen data");
  await tick(1);
  await tick(1);
  assert.deepEqual(calls[0].input.actions, ["mission"]);
  assert.equal(calls[0].input.evidence, "Document 1.xlsx\nDocument 2.docx");
  assert.deepEqual(claimed, automaticMission(bot, "new filenames", names, machinePolicy()));
  assert.equal(claimed.files.length, 2);
  assert.doesNotMatch(JSON.stringify({ calls, history: store.read() }), /Forecast_2026|Weekly_status|Unseen data/);
});

test("an empty placeholder is still noticed when the download actually finishes", async t => {
  const bot = make("Receiving", mission, true);
  const { tick, calls } = await desktop(t, () => quiet, { runMission: async () => false });
  const path = join(bot.workspace, "report.pdf");
  await tick();
  writeFileSync(path, "");
  await tick(1);
  await tick(1);
  assert.equal(calls.length, 0);
  writeFileSync(path, "Completed report");
  await tick(1);
  assert.equal(calls.length, 0);
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.evidence, "report.pdf");
  assert.deepEqual(calls[0].input.actions, ["mission"]);
});

test("a specialist leaves the entire interrupted download to its explicit rule, including the refill", async t => {
  const { runJobHere } = await import("../src/scheduler.js");
  const bot = make("Invoicing", mission, true);
  updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
  const target = eventTarget({ botId: bot.id, source: "file", folder: bot.workspace });
  const rule = await armEventTask(eventDefinition(target, {
    source: "file", action: "run", name: "Invoices", prompt: "Record this invoice.", filter: ".pdf",
  }, "ask"));
  const { tick, calls, notices } = await desktop(t, () => quiet, { runMission: async () => false });
  const provider = recordingProvider(final("Invoice recorded."));
  const path = join(bot.workspace, "invoice.PDF");
  const run = () => runJobHere(rule.id, { createAgent: (ui, options) => createAgent(ui, {
    ...options, processHooks: false, executeLlmCall: provider.api, loadCustomTools: async () => [],
  }) });
  await tick();
  writeFileSync(path, "Partial");
  assert.equal((await run()).quiet, true);
  await tick(1);
  let submissions = 0;
  const interrupted = await runJobHere(rule.id, { createAgent: () => ({
    setDirectory() {}, async start() { truncateSync(path, 0); }, async quit() {}, async submit() { submissions++; },
  }) });
  assert.equal(interrupted.quiet, true);
  assert.equal(submissions, 0);
  await tick(1);
  assert.equal((await run()).quiet, true);
  writeFileSync(path, "Complete");
  await tick(1);
  assert.equal((await run()).quiet, true);
  await tick(1);
  assert.equal((await run()).outcome, "Finished");
  await tick(1);
  assert.equal((await run()).quiet, true);
  assert.equal(provider.sent.length, 1);
  assert.match(JSON.stringify(provider.sent[0].messages), /invoice\.PDF/);
  assert.deepEqual(calls, []);
  assert.deepEqual(notices, []);
  // The specialist is still eligible for documents outside the rule.
  writeFileSync(join(bot.workspace, "separate.txt"), "Notes");
  await tick(1);
  await tick(1);
  assert.deepEqual(calls.map(call => call.input.evidence), ["separate.txt"]);
  assert.deepEqual(calls[0].input.actions, ["mission"]);
});

for (const problem of ["source", "destination"]) {
  test("an automatic document stays eligible through a temporary gap in its " + problem, async t => {
    const bot = make("Receiving", mission, true);
    updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
    const { tick, calls } = await desktop(t, () => quiet, { runMission: async () => false });
    const path = join(bot.workspace, "intake.pdf");
    const work = join(bot.workspace, "Work");
    await tick();
    writeFileSync(path, problem === "source" ? "Partial" : "Ready");
    await tick(1);
    if (problem === "source") renameSync(bot.workspace, bot.workspace + "-offline");
    else writeFileSync(work, "Not a folder");
    await tick(1);
    await tick(1);
    assert.equal(calls.length, 0);
    if (problem === "source") {
      renameSync(bot.workspace + "-offline", bot.workspace);
      writeFileSync(path, "Final file");
      await tick(1);
      assert.equal(calls.length, 0);
    } else unlinkSync(work);
    await tick(1);
    await tick(1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input.evidence, "intake.pdf");
    assert.deepEqual(calls[0].input.actions, ["mission"]);
  });
}

test("a replacement specialist folder never inherits a pending document from a disconnected folder", async t => {
  const bot = make("Receiving", mission, true);
  updateJobs(jobs => jobs.map(job => ({ ...job, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
  const { tick, calls } = await desktop(t, () => quiet, { runMission: async () => false });
  await tick();
  writeFileSync(join(bot.workspace, "pending.pdf"), "Partial");
  await tick(1);
  renameSync(bot.workspace, bot.workspace + "-offline");
  await tick(1);
  mkdirSync(bot.workspace);
  writeFileSync(join(bot.workspace, "pending.pdf"), "Unrelated");
  await tick(1);
  await tick(1);
  assert.equal(calls.length, 0);
  writeFileSync(join(bot.workspace, "next.pdf"), "Next");
  await tick(1);
  await tick(1);
  assert.equal(calls.length, 0, "the choice belongs to the folder it was made for");
  await watch(bot, "documents");
  await tick(1);
  await tick(1);
  assert.equal(calls.length, 0);
  writeFileSync(join(bot.workspace, "allowed.pdf"), "Allowed");
  await tick(1);
  await tick(1);
  assert.deepEqual(calls.map(call => call.input.evidence), ["allowed.pdf"]);
});

test("a copy that continues across a restart must settle again before any action", async t => {
  const bot = make("Receiving", mission, true);
  const path = join(bot.workspace, "forecast.txt");
  const before = await desktop(t, () => quiet, { runMission: async () => false });
  await before.tick();
  writeFileSync(path, "Partial");
  await before.tick(1);
  assert.equal(before.calls.length, 0);
  before.service.close();
  await before.chats.quitAll();
  writeFileSync(path, "Finished");
  const after = await desktop(t, () => quiet, { runMission: async () => false });
  await after.tick(2);
  assert.equal(after.calls.length, 0);
  await after.tick(1);
  assert.equal(after.calls.length, 1);
  assert.deepEqual(after.calls[0].input.actions, ["mission"]);
});

test("a claimed action with an unknown outcome is never dispatched again", async t => {
  const bot = make("Planner", mission, true);
  let launches = 0;
  const env = await desktop(t, () => doMission(), { runMission: async (owner, task, reserve) => {
    assert.ok(await reserve());
    launches++;
    throw new Error("The child disappeared.");
  } });
  await env.tick(6);
  assert.equal(launches, 1);
  assert.equal(env.store.read().checks[0].action, true);
  assert.deepEqual(env.notices, []);
  env.service.close();
  await env.chats.quitAll();
  const after = await desktop(t, () => doMission(), { runMission: () => { launches++; } });
  await after.tick(300);
  assert.equal(after.calls.length, 0);
  assert.equal(launches, 1);
  assert.equal(readJobs().find(row => row.id === bot.id).next_run_at, null);
});

const commitments = "For Friday:\n- [ ] Confirm the venue\n- **Confirm catering**\n- [x] Already done\n- password: never-save-this\n- https://example.org/private";
const venue = "Confirm the venue", catering = "Confirm catering";
const replyOf = (chats, chatId) => chats.get(chatId).agent.sessionSnapshot().replyRecords.at(-1).id;

async function acceptCommitments({ chats, work, first }, chatId = first) {
  await chats.submit(chatId, "We need to settle the venue and catering by Friday.").done;
  const reply = replyOf(chats, chatId);
  const offers = work.suggestions(chatId, reply);
  assert.deepEqual(offers.map(row => row.title), [venue, catering]);
  assert.deepEqual(work.list(chatId), [], "viewing a suggestion never accepts it");
  for (const offer of offers) await work.add(chatId, offer.title, reply, offer.key);
  const items = work.list(chatId);
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.linked && item.source.chatId === chatId));
  assert.notEqual(items[0].id, items[1].id);
  return items;
}

test("closing one of two commitments at the final write retires only its reminder, even after a restart", async t => {
  addJob({ name: "Friday reminder", prompt: "Remind me to confirm the venue.", schedule: "0 9 * * 5" });
  const jobs = readJobs();
  const actual = outreachStore();
  let closeAtDelivery = false, interrupted = false;
  const store = { ...actual, updateAsync(change, options) {
    return actual.updateAsync(current => {
      if (closeAtDelivery && current.checks.at(-1)?.pending) {
        closeAtDelivery = false;
        interrupted = true;
        // Another writer saved the completion between the last provider
        // check and the post. Its follow-up cleanup has not run yet.
        openWorkStore("main").update(saved => {
          const item = saved.items.find(row => row.id === first.id);
          item.done = true;
          delete item.linked;
          return saved;
        });
      }
      return change(current);
    }, options);
  } };
  const before = await desktop(t, input => input.reconsidering ? answer(input.evidence, "Is the venue booked?")
    : later(input.evidence, before.now() + (input.evidence === venue ? 10 : 20) * MINUTE), { reply: commitments, store });
  const [first, second] = await acceptCommitments(before);
  const renamed = await before.work.change(before.first, second.id, second.revision, "rename", venue);
  assert.equal(renamed[1].id, second.id);
  assert.equal(renamed[1].title, first.title);
  await before.tick(6);
  await before.tick(1);
  assert.deepEqual(before.calls.map(call => call.input.evidence), [venue, catering]);
  for (const { input } of before.calls) {
    assert.deepEqual(input.actions, []);
    assert.equal(input.conversation, undefined);
    assert.doesNotMatch(JSON.stringify(input), input.evidence === venue ? /catering/ : /venue/);
  }
  const [venueEntry, other] = actual.read().checks;
  assert.notEqual(venueEntry.key, other.key);
  closeAtDelivery = true;
  await before.tick(10);
  assert.equal(interrupted, true);
  assert.equal(followUps(before.chats.get(before.first)).length, 1);
  assert.deepEqual(before.notices, []);
  const history = actual.read().checks;
  assert.equal(history.length, 3);
  assert.deepEqual(history[1], other);
  assert.ok(history.filter(entry => entry.key === venueEntry.key).every(entry => !entry.pending && !entry.next && !entry.sent));
  assert.doesNotMatch(JSON.stringify(history), new RegExp("venue|catering|Friday|" + first.id + "|" + second.id, "i"));
  before.service.close();
  await before.chats.quitAll();
  const after = await desktop(t, input => answer(input.evidence, "Is catering confirmed?"));
  assert.deepEqual(after.work.list(after.first).map(row => [row.id, row.done, row.linked]),
    [[first.id, true, false], [second.id, false, true]]);
  await after.tick(24);
  assert.deepEqual(after.calls, [], "no venue retry beyond the pending claim's five minutes");
  await after.tick(6);
  assert.deepEqual(after.calls.map(call => call.input.evidence), [catering]);
  assert.equal(after.calls[0].input.reconsidering, true);
  assert.equal(after.notices.length, 1);
  assert.equal(followUps(after.chats.get(after.first)).at(-1), "Is catering confirmed?");
  assert.deepEqual(readJobs(), jobs, "the independent Friday schedule is unchanged");
});

test("a late provider result and a stale suggestion cannot revive a completed, reopened or removed item", async t => {
  const began = Promise.withResolvers(), gate = Promise.withResolvers();
  const env = await desktop(t, async input => {
    if (input.evidence !== venue) return quiet;
    began.resolve();
    await gate.promise;
    return answer(input.evidence, "Is the venue booked?");
  }, { reply: commitments });
  const { work, chats, first, tick, calls, notices, store } = env;
  const [item, other] = await acceptCommitments(env);
  const reply = replyOf(chats, first);
  const [offer] = work.suggestions(first, reply);
  const deciding = tick(6);
  await Promise.race([began.promise, deciding.then(() => assert.fail("Venue was not considered."))]);
  const [done, unchanged] = await work.change(first, item.id, item.revision, "complete");
  assert.equal(done.done, true);
  assert.deepEqual(other, unchanged);
  assert.ok(!store.read().checks[0].next);
  await assert.rejects(work.add(first, venue, reply, offer.key), /already added/);
  await assert.rejects(work.change(first, item.id, item.revision, "reopen"), /changed/);
  const [reopened] = await work.change(first, item.id, done.revision, "reopen");
  assert.equal(reopened.done, false);
  assert.equal(reopened.linked, false);
  gate.resolve();
  await deciding;
  await tick(10);
  assert.deepEqual(calls.map(call => call.input.evidence), [venue, catering]);
  assert.deepEqual(notices, []);
  for (const row of work.list(first)) await work.change(first, row.id, row.revision, "remove");
  await assert.rejects(work.add(first, venue, reply, offer.key), /already added/);
  await tick(10);
  assert.equal(calls.length, 2, "removing both items cannot bring back an exchange-wide follow-up");
  assert.deepEqual(work.list(first), []);
  assert.doesNotMatch(JSON.stringify(openWorkStore("main").read()), /venue|catering|never-save|Friday/);
});

test("a late acceptance inherits a deferred exchange and a newer reply supersedes an unaccepted suggestion", async t => {
  const { work, chats, first, calls, now, tick } = await desktop(t, (input, count) =>
    count === 1 ? later("venue", now() + 30 * MINUTE) : quiet, { reply: commitments });
  await chats.submit(first, "Can we discuss the venue?").done;
  const reply = replyOf(chats, first);
  const [offer, other] = work.suggestions(first, reply);
  await tick(6);
  await work.add(first, "Private edited title", reply, offer.key);
  await tick(20);
  assert.equal(calls.length, 1);
  await tick(11);
  assert.equal(calls[1].input.reconsidering, true);
  assert.equal(calls[1].input.evidence, venue);
  assert.doesNotMatch(JSON.stringify(calls[1]), /Private edited title|catering/);
  await chats.submit(first, "Everything is done.").done;
  await assert.rejects(work.add(first, catering, reply, other.key), /changed/);
  const fresh = work.suggestions(first, reply)[1];
  assert.equal(fresh.linked, false);
  const rows = await work.add(first, catering, reply, fresh.key);
  assert.ok(rows.every(row => !row.linked));
  await tick(10);
  assert.equal(calls.at(-1).input.evidence, "Everything is done.");
});

test("Open work belongs to the active bot and the source can disappear without losing its title", async t => {
  const bot = make("Coordinator", DEFAULT_MISSION);
  const env = await desktop(t, () => quiet, { reply: commitments });
  const { first, work, chats, tick } = env;
  const [main] = await acceptCommitments(env);
  const reply = replyOf(chats, first);
  const { id } = chats.openBot(bot.id);
  await chats.whenStarted(id);
  assert.throws(() => work.list(first), /Open this bot/);
  assert.deepEqual(work.list(id), []);
  await assert.rejects(work.change(id, main.id, main.revision, "complete"), /changed/);
  assert.throws(() => work.suggestions(id, reply), /no longer available/);
  const [own] = await acceptCommitments(env, id);
  assert.notEqual(own.id, main.id);
  await work.change(id, own.id, own.revision, "complete");
  chats.activate(first);
  assert.equal(work.list(first)[0].done, false);
  const { activeChatId } = await chats.deleteChat(first);
  await chats.whenStarted(activeChatId);
  const [detached] = work.list(activeChatId);
  assert.equal(detached.title, venue);
  assert.equal(detached.source, null);
  assert.equal(detached.linked, false);
  await tick(6);
  assert.deepEqual(env.calls.map(call => call.input.evidence), [catering]);
  assert.equal(env.calls[0].input.bot, bot.name);
  deleteBot(bot.id);
  assert.deepEqual(openWorkStore(bot.id).read().items, []);
});

test("manual work is bounded and local, grants nothing and never starts a job or model request", async t => {
  const { work, first, calls, tick, store } = await desktop(t, () => quiet);
  for (const text of ["", " ", 1, "bad\nname", "a".repeat(141), "password: private-key-000", "https://example.org/private"]) {
    await assert.rejects(work.add(first, text), /short title/);
  }
  assert.throws(() => openWorkStore("../other"), /Invalid bot/);
  const jobs = readJobs();
  for (let i = 0; i < WORK_LIMIT; i++) await work.add(first, "Private local note " + i);
  await assert.rejects(work.add(first, "One too many"), /64 items/);
  const [item] = work.list(first);
  assert.equal(item.linked, false);
  assert.equal(item.source, undefined);
  const [done] = await work.change(first, item.id, item.revision, "complete");
  await work.change(first, done.id, done.revision, "reopen");
  await tick(6);
  await tick(61);
  assert.deepEqual(calls, []);
  assert.deepEqual(readJobs(), jobs);
  assert.deepEqual(store.read().checks, []);
  assert.equal(existsSync(APPROVALS_PATH), false);
});

test("accepting a line during a whole-chat decision retires its delivery and removal cannot restore it", async t => {
  const began = Promise.withResolvers(), release = Promise.withResolvers();
  const env = await desktop(t, async input => {
    if (input.source === "conversation") {
      began.resolve();
      await release.promise;
      return answer("the venue", "Is the venue booked?");
    }
    return later(input.evidence, env.now() + 30 * MINUTE);
  }, { reply: commitments });
  const { work, chats, first, tick, calls, notices, store } = env;
  await chats.submit(first, "How do we confirm the venue?").done;
  const reply = replyOf(chats, first);
  const deciding = tick(6);
  await Promise.race([began.promise, deciding.then(() => assert.fail("Exchange was not considered."))]);
  const [offer] = work.suggestions(first, reply);
  await assert.rejects(work.add(first, venue, reply, "a".repeat(43)), /changed/);
  const [item] = await work.add(first, venue, reply, offer.key);
  release.resolve();
  await deciding;
  assert.equal(followUps(chats.get(first)).length, 1);
  assert.deepEqual(notices, []);
  await tick(6);
  assert.deepEqual(calls.map(call => call.input.evidence), ["How do we confirm the venue?", venue]);
  const pending = store.read().checks.at(-1);
  assert.ok(pending.next);
  await work.change(first, item.id, item.revision, "remove");
  assert.ok(!store.read().checks.at(-1).next);
  await tick(60);
  assert.equal(calls.length, 2);
  assert.deepEqual(notices, []);
});

for (const profile of ["new", "older", "Quiet", "muted", "invalid", "actions alone"]) {
  test(`no idle request before a message opt-in (${profile})`, async t => {
    const bot = make("Planner", mission, true);
    const env = await desktop(t, () => answer(), { savedOnly: true, runMission: () => assert.fail("No action") });
    if (profile === "new") await env.preferences.ensure();
    if (profile === "older") await env.preferences.set({ showUsage: false, theme: "dark" });
    if (profile === "Quiet") await env.preferences.set({ automaticFollowUps: false, automaticActions: true });
    if (profile === "muted") await env.preferences.set({ automaticFollowUps: true, automaticActions: true, mutedFollowUps: [bot.id] });
    if (profile === "invalid") writeFileSync(env.preferences.path, JSON.stringify({ automaticFollowUps: "yes", automaticActions: "yes" }));
    if (profile === "actions alone") await env.preferences.set({ automaticActions: true });
    writeFileSync(join(bot.workspace, "proposal.pdf"), "Private");
    await env.tick(6);
    await env.tick(10);
    assert.deepEqual(env.calls, []);
    assert.deepEqual(env.notices, []);
    assert.deepEqual(env.store.read(), { checks: [], folders: {} });
    assert.equal(env.preferences.read().automaticChoiceMade, ["Quiet", "muted"].includes(profile));
  });
}

test("an older follow-ups-only choice permits one message check with no action or implicit folder access", async t => {
  const bot = make("Planner", mission, true);
  const env = await desktop(t, () => answer(), { savedOnly: true, runMission: () => assert.fail("No action") });
  await env.preferences.set({ automaticFollowUps: true });
  assert.equal(env.preferences.read().automaticActions, false);
  assert.equal(env.preferences.read().automaticChoiceMade, true);
  await env.tick(6);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.calls[0].input.actions, []);
  assert.equal(env.notices.length, 1);
  await env.preferences.set({ automaticActions: true });
  writeFileSync(join(bot.workspace, "not-watched.txt"), "Private");
  await env.tick(300);
  await env.tick(1);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.store.read().folders, {});
});

test("a folder opt-in is local and scoped to one directory, names never imply document access", async t => {
  const { portablePreferences } = await import("../src/desktop/preferences.js");
  const { automaticMission } = await import("../src/automatic-work.js");
  const first = make("Filing", mission, true);
  const other = make("Unwatched", DEFAULT_MISSION, true);
  updateJobs(jobs => jobs.map(row => ({ ...row, created_at: new Date(Date.now() - 3 * DAY).toISOString() })));
  const bot = readJobs().find(row => row.id === first.id);
  const { tick, calls, preferences, store } = await desktop(t, () => quiet, { savedOnly: true, runMission: () => assert.fail("No launch") });
  const option = () => automaticOptions().find(row => row.id === bot.id);
  assert.equal(option().folder.scope, "off");
  await assert.rejects(watch(bot), /settings/);
  await preferences.set({ automaticFollowUps: true });
  await assert.rejects(watch(bot, "documents"), /settings/);
  await assert.rejects(setAutomaticFolder(other.id, option().folder.revision, "names"), /changed/);
  await assert.rejects(setAutomaticFolder("main", option().folder.revision, "names"), /Invalid/);
  await assert.rejects(preferences.set({ automaticFolders: { [bot.id]: true } }), /Unknown/);
  writeFileSync(join(bot.workspace, "before.txt"), "Old file");
  await watch(bot);
  await tick(6);
  assert.equal(option().folder.scope, "names");
  writeFileSync(join(other.workspace, "other.txt"), "Other file");
  writeFileSync(join(bot.workspace, "arrival.txt"), "Private content");
  await tick(1);
  await tick(1);
  assert.deepEqual(calls.map(call => call.input.evidence), ["arrival.txt"]);
  assert.deepEqual(calls[0].input.actions, []);
  await preferences.set({ automaticActions: true });
  await tick(1);
  writeFileSync(join(bot.workspace, "further.txt"), "Second private content");
  await tick(1);
  await tick(1);
  assert.deepEqual(calls[1].input.actions, [], "an earlier filenames-only grant cannot become a document grant");
  assert.equal(automaticMission(bot, "new filenames", ["further.txt"], machinePolicy()), null);
  assert.equal(Object.keys(store.read().folders).length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /private content|other\.txt|before\.txt/i);
  const copy = portablePreferences(readFileSync(preferences.path, "utf8"));
  assert.equal(copy.automaticFolders, undefined);
  assert.equal(copy.automaticResumes, undefined);
  assert.equal(copy.automaticActions, true);
  const prior = option().folder.revision;
  await watch(bot, "documents");
  await assert.rejects(setAutomaticFolder(bot.id, prior, "names"), /changed/);
  writeFileSync(join(bot.workspace, "fresh.md"), "Fresh content");
  await tick(1);
  await tick(1);
  assert.deepEqual(calls[2].input.actions, ["mission"]);
  assert.equal(calls[2].input.evidence, "fresh.md");
  const revision = option().folder.revision;
  const { renameSync } = await import("node:fs");
  renameSync(bot.workspace, bot.workspace + "-previous");
  mkdirSync(bot.workspace);
  writeFileSync(join(bot.workspace, "replacement.pdf"), "Different directory");
  await assert.rejects(setAutomaticFolder(bot.id, revision, "documents"), /changed/);
  assert.equal(option().folder.scope, "off");
  assert.ok(option().folder.changed);
  await tick(1);
  await tick(1);
  assert.equal(calls.length, 3);
  assert.deepEqual(store.read().folders, {});
  await preferences.forgetBot(bot.id);
  assert.ok(!option().folder.changed);
});

test("folder choices recheck the preview, bot, scheduler and administrator rules when saved", async () => {
  const bot = make("Launch", mission, true);
  const choice = (policy = machinePolicy()) => automaticOptions(policy).find(item => item.id === bot.id);
  const preferences = createPreferences();
  await preferences.set({ automaticFollowUps: true, automaticActions: true });
  assert.equal(choice().assignment, true);
  const preview = choice().folder.revision;
  updateBot(bot.id, { name: "Renamed specialist" });
  await assert.rejects(setAutomaticFolder(bot.id, preview, "documents"), /changed/);
  await preferences.set({ mutedActions: [bot.id] });
  await assert.rejects(watch(bot, "documents"), /settings/);
  await preferences.set({ mutedActions: [] });
  const restricted = { ...machinePolicy(), requireApproval: ["edit_file", "create_artifact", "write_document", "copy_path"] };
  assert.equal(choice(restricted).drafts, false);
  assert.equal(choice(restricted).assignmentBlock, "permissions");
  await assert.rejects(setAutomaticFolder(bot.id, choice(restricted).folder.revision, "documents", restricted), /settings/);
  await setAutomaticFolder(bot.id, choice(restricted).folder.revision, "names", restricted);
  const disabled = { ...machinePolicy(), disableScheduledRuns: true };
  assert.equal(choice(disabled).folder.path, undefined);
  await assert.rejects(setAutomaticFolder(bot.id, choice(disabled).folder.revision, "names", disabled), /settings/);
  await setAutomaticFolder(bot.id, choice(disabled).folder.revision, "off", disabled);
  assert.equal(choice().folder.scope, "off");
  saveConfig({ SCHEDULER_ENABLED: "0" });
  await assert.rejects(watch(bot), /settings/);
  saveConfig({ SCHEDULER_ENABLED: "1" });
  updateBot(bot.id, { approvalMode: "ask" });
  assert.equal(choice().restricted, true);
  await assert.rejects(watch(bot, "documents"), /settings/);
  await watch(bot);
  assert.equal(choice().folder.scope, "names");
});

test("withdraw a watch during a filenames decision and suppress both its message and notification", async t => {
  const bot = make("Filing", DEFAULT_MISSION, true);
  const env = await desktop(t, async input => {
    await watch(bot, "off");
    return answer(input.evidence, "A new delivery is ready.");
  }, { savedOnly: true });
  await env.preferences.set({ automaticFollowUps: true });
  await watch(bot);
  writeFileSync(join(bot.workspace, "delivery.txt"), "Notes");
  await env.tick(1);
  await env.tick(1);
  await env.tick(10);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.notices, []);
  assert.deepEqual(env.store.read().folders, {});
  assert.deepEqual(followUps(env.chats.historyChats(bot.id)[0]), []);
});

test("Quiet leaves an explicit timer and file trigger runnable in the same scheduler", async t => {
  const { startScheduler } = await import("../src/scheduler.js");
  const bot = make("Delivery", mission, true);
  const timer = addJob({ name: "Friday check", prompt: "An explicit task.", schedule: "0 9 * * 5" });
  const trigger = await armEventTask(eventDefinition(eventTarget({ botId: bot.id, source: "file", folder: bot.workspace }),
    { source: "file", action: "notify", name: "Incoming", filter: ".txt" }));
  await createPreferences().set({ automaticFollowUps: false, automaticActions: false });
  writeFileSync(join(bot.workspace, "delivery.txt"), "Notes");
  updateJobs(jobs => jobs.map(row => [timer.id, trigger.id].includes(row.id) ? { ...row, next_run_at: new Date(Date.now() - MINUTE).toISOString() } : row));
  const started = [];
  const scheduler = startScheduler({ intervalMs: 3600000, runJob: async (job, options) => {
    assert.equal(options.automatic, undefined);
    started.push(job.id);
    return { outcome: "Finished", runRecord: "fixture" };
  } });
  t.after(async () => { scheduler.stop(); await scheduler.idle(); });
  await scheduler.tick();
  assert.deepEqual(started.sort(), [timer.id, trigger.id].sort());
});

// Use the same provider slot as a second chat's automatic review. No
// alternative model client or provisional follow-up row in this fixture.
async function holdProvider(t) {
  const { installContextBudget } = await import("../src/agent/context-budget.js");
  const { backgroundRoute, withBackgroundModel } = await import("../src/agent/background-model.js");
  const ctx = { currentModel: () => process.env.MODEL };
  Object.assign(ctx, installContextBudget(ctx));
  const route = backgroundRoute(ctx);
  const gate = Promise.withResolvers();
  const review = work => withBackgroundModel(ctx, route, new AbortController().signal, work);
  const holding = review(() => gate.promise);
  const release = () => { gate.resolve(); return holding; };
  t.after(release);
  return { review, release };
}

async function venueHold(t) {
  const request = "Our venue hold expires tomorrow and the guest count is still uncertain.";
  const specialist = make("Research", DEFAULT_MISSION);
  const env = await desktop(t, input => {
    if (!input.evidence.includes("venue hold")) return quiet;
    return input.reconsidering ? answer("venue hold", "Is the guest count ready for the venue hold?")
      : later("venue hold", env.now() + 10 * MINUTE);
  });
  const { chats, first, tick, store, now } = env;
  const at = now() - 60 * MINUTE;
  await store.updateAsync(state => ({ ...state, checks: Array.from({ length: 14 }, (_, i) => ({
    at, observed: at, owner: fingerprint("prior"), key: fingerprint("earlier", i), chat: fingerprint(i), context: fingerprint(i),
  })) }));
  await chats.submit(first, request).done;
  await tick(6);
  assert.equal(store.read().checks.length, 15);
  assert.equal(store.read().checks.at(-1).next, now() + 10 * MINUTE);
  await tick(8.5);
  const { id } = chats.create();
  await chats.whenStarted(id);
  await chats.submitDraft(id, "Check a delivery with @Research", [], [specialist.id]);
  await t.waitFor(() => assert.equal(chats.anyWorking(), false), { interval: 5 });
  return env;
}

test("a busy provider leaves the venue revisit and slot 16 intact, then delivers once through restart", async t => {
  const env = await venueHold(t);
  const { calls, chats, first, tick, notices, store, service } = env;
  const { release, review } = await holdProvider(t);
  const before = store.read().checks;
  await tick(1.5);
  assert.equal(calls.length, 1, "a busy slot receives no request");
  assert.equal(store.read().checks.length, 15, "even a pending claim would block the last slot");
  assert.deepEqual(store.read().checks, before);
  const order = [];
  const queued = review(() => order.push(calls.length));
  await release();
  await queued;
  await t.waitFor(() => assert.equal(notices.length, 1), { interval: 5 });
  assert.deepEqual(order, [2], "the due check has priority over the next optional review");
  assert.equal(calls[1].input.reconsidering, true);
  assert.equal(store.read().checks.length, 16);
  assert.ok(store.read().checks.at(-1).sent);
  const posted = () => followUps(chats.get(first)).filter(text => text.includes("guest count ready"));
  assert.equal(posted().length, 1);
  await tick(45);
  await tick(60);
  assert.equal(calls.length, 2);
  assert.equal(posted().length, 1);
  service.close();
  await chats.quitAll();
  const after = await desktop(t, () => quiet);
  await after.tick(1450);
  assert.equal(after.calls.filter(call => call.input.evidence.includes("venue hold")).length, 0);
  assert.deepEqual(after.notices, []);
  assert.equal(after.store.read().checks.filter(item => item.sent).length, 1);
});

for (const interrupt of ["resolved", "muted", "closed"]) {
  test(`a promised check revalidates after waiting for capacity when ${interrupt}`, async t => {
    const { calls, chats, first, tick, notices, preferences, store, service } = await venueHold(t);
    const { release } = await holdProvider(t);
    await tick(1.5);
    assert.equal(store.read().checks.length, 15);
    if (interrupt === "resolved") await chats.submit(first, "The guest count is final. The venue is confirmed.").done;
    if (interrupt === "muted") await preferences.set({ automaticFollowUps: false });
    if (interrupt === "closed") service.close();
    await release();
    await tick(45);
    assert.equal(calls.filter(call => call.input.evidence.includes("venue hold")).length, 1);
    assert.deepEqual(notices, []);
    assert.ok(!store.read().checks.some(item => item.sent || item.pending));
  });
}

test("a cancellation just after the claim and before dispatch gives back the unspent slot", async t => {
  const actual = outreachStore();
  let cancelled = false;
  const store = { ...actual, async updateAsync(change, options) {
    const result = await actual.updateAsync(change, options);
    if (!cancelled && actual.read().checks.at(-1)?.pending) {
      cancelled = true;
      env.service.cancel();
    }
    return result;
  } };
  make();
  const env = await desktop(t, () => answer(), { store });
  await env.tick(6);
  assert.ok(cancelled);
  assert.equal(env.calls.length, 0);
  assert.equal(actual.read().checks.length, 0);
  await env.tick();
  assert.equal(env.calls.length, 1);
  assert.equal(actual.read().checks.length, 1);
  assert.equal(env.notices.length, 1);
});

test("outreach checks prompt size and provider availability before asking to spend a request", async t => {
  const { chats, first, calls } = await desktop(t, () => quiet);
  const agent = chats.get(first).agent;
  let claims = 0;
  const call = prompt => agent.considerOutreach(prompt, new AbortController().signal, false, async () => {
    claims++;
    return null;
  });
  const { release } = await holdProvider(t);
  await call("A due follow-up");
  assert.equal(claims, 0);
  await release();
  saveConfig({ MAX_CONTEXT_CHARS: "60000" });
  await call("A".repeat(100_000));
  assert.equal(claims, 0);
  await call("A due follow-up");
  assert.equal(claims, 1);
  assert.deepEqual(calls, []);
});

test("capacity restored before the venue revisit uses the remaining check without a second decision", async t => {
  const { tick, calls, notices, store } = await venueHold(t);
  const { release } = await holdProvider(t);
  await release();
  await tick(1.5);
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1).input.reconsidering, true);
  assert.equal(notices.length, 1);
  assert.equal(store.read().checks.length, 16);
  await tick(10);
  assert.equal(calls.length, 2);
  assert.equal(notices.length, 1);
});
