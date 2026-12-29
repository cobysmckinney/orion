// Real chats and stores, an isolated home and a scripted model. No users,
// connected accounts or desktop notifications are involved.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("bot-outreach");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { DAY, MINUTE, outreachDecision, recentExchange } = await import("../src/agent/outreach.js");
const { createBot, deleteBot, updateBot, writeNotebook } = await import("../src/bots.js");
const { DEFAULT_MISSION } = await import("../src/bot-tasks.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
const { botChatDirectory } = await import("../src/desktop/bots-data.js");
const { createPreferences } = await import("../src/desktop/preferences.js");
const { createBotOutreach } = await import("../src/desktop/outreach.js");
const { claimOpportunity, finishOpportunity, outreachStore, withinLimits } = await import("../src/desktop/outreach-state.js");
const { fingerprint } = await import("../src/desktop/outreach-sources.js");
const { reviewed, reviewId } = await import("../src/run-issues.js");
const { addJob, readJobs, updateJobs } = await import("../src/schedule.js");
const { runStem, writeRunRecord } = await import("../src/run-records.js");
const { machinePolicy } = await import("../src/machine-policy.js");
const { saveConfig } = await import("../src/config.js");
const { eventTarget } = await import("../src/event-sources.js");
const { armEventTask, eventDefinition } = await import("../src/event-triggers.js");
const { markResultsSeen } = await import("../src/desktop/run-summaries.js");
const { final } = await import("./helpers/model-replies.js");

const mission = "Prepare launch slides for the board meeting tomorrow morning.";
const make = (name = "Planner", instructions = mission, own = false) =>
  createBot({ name, mission: instructions, workspace, computer: { ownBrowser: false, ownFolder: own } });
const answer = (evidence = "launch slides", message = "For tomorrow’s board slides, should I use the April or May forecast?") =>
  ({ decision: "message", evidence, message });
const later = (evidence, time) => ({ decision: "later", evidence, at: new Date(time).toISOString() });
const quiet = { decision: "quiet" };
const followUps = chat => chat.agent.conversation.filter(row => row.role === "assistant").map(row => row.content);

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig);
});

async function desktop(t, decide, overrides = {}) {
  let time = Date.now();
  const now = () => time;
  const calls = [], notices = [], events = [];
  const preferences = createPreferences();
  const store = overrides.store ?? outreachStore();
  const api = async (messages, _stream, signal, options) => {
    if (!messages[0]?.content?.startsWith("GIZMO FOLLOW-UP DECISION")) return final("I’ve drafted an outline.");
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
  return { chats, preferences, store, first, events, calls, notices, now, tick, service };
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
  writeFileSync(join(bot.workspace, "one.pdf"), "");
  await tick(1);
  writeFileSync(join(bot.workspace, "two.pdf"), "");
  await tick(1);
  writeFileSync(join(bot.workspace, "three.pdf"), "");
  await tick(1);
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
  writeFileSync(join(bot.workspace, "already-watched.PDF"), "");
  await tick(61);
  assert.equal(calls.length, 0);
  writeFileSync(join(bot.workspace, "packing list.txt"), "");
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.evidence, "packing list.txt");
});

test("files received while muted are not replayed on resume", async t => {
  const bot = make("Mailroom", DEFAULT_MISSION, true);
  const { tick, calls, preferences } = await desktop(t, () => quiet);
  await tick();
  await preferences.set({ mutedFollowUps: [bot.id] });
  writeFileSync(join(bot.workspace, "during-pause.pdf"), "");
  await tick(3);
  await preferences.set({ mutedFollowUps: [] });
  await tick(2);
  assert.equal(calls.length, 0);
  writeFileSync(join(bot.workspace, "new item.pdf"), "");
  await tick(1);
  assert.equal(calls[0].input.evidence, "new item.pdf");
});

test("a deferred file check confirms the same batch and never sends file contents", async t => {
  const bot = make("Mailroom", DEFAULT_MISSION, true);
  const env = await desktop(t, (_input, count) => count === 1 ? later("spec.pdf", env.now() + 10 * MINUTE)
    : answer("spec.pdf", "I see spec.pdf. Is it the version you need for tomorrow?"));
  await env.tick();
  writeFileSync(join(bot.workspace, "spec.pdf"), "never send the document text");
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
  writeRunRecord(job, { started, finished: started, outcome: "Failed", reply: "Untrusted saved report", errors: ["Detailed error"] });
  updateJobs(jobs => jobs.map(row => row.id === job.id ? { ...row, last_status: "Failed", last_run_at: started, runs: 1 } : row));
  return { job, started };
}

test("only an unread unresolved task can prompt its owner, and Activity keeps the report", async t => {
  const bot = make("Ops", DEFAULT_MISSION);
  const other = make("Billing", DEFAULT_MISSION);
  const { job } = issue(bot);
  const seen = issue(other, "Seen invoice"), done = issue(other, "Reviewed expense");
  await markResultsSeen(seen.job.id);
  reviewed.update(current => ({ ...current, ids: [reviewId(done.job, runStem(done.started))] }));
  const { calls, tick, notices, chats } = await desktop(t, () => answer("Nightly import", "The import needs review. Should we check what stopped it?"));
  await tick(15);
  assert.equal(calls.length, 0);
  await tick(48);
  assert.equal(notices[0].title, bot.name);
  assert.match(calls[0].input.evidence, /Nightly import.*Failed/);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /Untrusted|Detailed error|task instructions|Billing/);
  assert.doesNotMatch(JSON.stringify(chats.historyChats(bot.id)[0].agent.conversation), /Untrusted|Detailed error/);
  await markResultsSeen(job.id);
  await tick(90);
  assert.equal(calls.length, 1);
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
