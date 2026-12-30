// Real stores, fake time and two short scripted model replies. No network,
// personal config, bot profiles or timers survive a test.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

agentFixture("teamwork");
const { CONFIG_DIR } = await import("../src/constants.js");
const { MAX_BOTS } = await import("../src/bot-tasks.js");
const { saveConfig } = await import("../src/config.js");
const { addApprovalRule } = await import("../src/approvals.js");
const { createBot, updateBot, deleteBot, deleteBotAsync } = await import("../src/bots.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { reserveTeamDialogue, takeReflectionSlot } = await import("../src/learning/state.js");
const { createTeamChats } = await import("../src/learning/team-chats.js");
const { createPreferences } = await import("../src/desktop/preferences.js");
const { teamworkView, setTeamScope, decideTeamwork, teamState, teamGuidance,
  recordTeamTask, claimTeamChat, currentTeamChat, releaseTeamChat, forgetTeamBot } = await import("../src/learning/teamwork.js");
const file = join(CONFIG_DIR, "learning", "teamwork.json");
const stored = () => readFileSync(file, "utf8");
const day = 86_400_000;
const epoch = Date.UTC(2026, 11, 15);
let a, b;
const make = name => createBot({ name, mission: "Private role for " + name });
beforeEach(async () => {
  removeTree(CONFIG_DIR);
  saveConfig({ LEARNING: "auto", LEARNING_DAILY_LIMIT: "20" });
  await createPreferences().set({ automaticFollowUps: true, automaticActions: true });
  a = make("Analyst").id;
  b = make("Writer").id;
});

const board = ([sender, ...recipients] = [a, b]) => ({
  exchanges: recipients.map(recipient => ({ sender, recipient, partial: false, followUp: false })),
});
const replies = [
  { focus: "draft", message: "I can draft the text. Can you check the facts?" },
  { focus: "verify", message: "I can check the facts and flag any gaps." },
];
function fixture(t, options = {}) {
  let now = epoch;
  const calls = [], changes = [];
  const chats = createTeamChats({ now: () => now, changed: () => changes.push(teamworkView()), ...options });
  t.after(() => chats.cancel());
  const offer = (overrides = {}, respond = index => replies[index]) => {
    let index = 0;
    chats.offer({ board: board(), chatId: "one", current: () => true,
      withModel: (_signal, run) => run(async (prompt, signal) => {
        calls.push({ prompt, signal });
        return { text: JSON.stringify(await respond(index++, signal)) };
      }), ...overrides });
  };
  return { ...chats, calls, changes, offer, tomorrow: () => { now += day; } };
}

test("idle role requests need both bots’ permission without disabling explicit team work", async t => {
  const f = fixture(t);
  const preferences = createPreferences();
  await preferences.set({ automaticFollowUps: false });
  f.offer();
  assert.equal(await f.flush(), undefined);
  await preferences.set({ automaticFollowUps: true, automaticActions: false });
  f.offer();
  assert.equal(await f.flush(), undefined);
  await preferences.set({ automaticActions: true, mutedFollowUps: [a] });
  f.offer();
  assert.equal(await f.flush(), undefined);
  await preferences.set({ mutedFollowUps: [], mutedActions: [b] });
  f.offer();
  assert.equal(await f.flush(), undefined);
  await preferences.set({ mutedActions: [] });
  f.offer();
  saveConfig({ SCHEDULER_ENABLED: "0" });
  assert.equal(await f.flush(), "skipped");
  assert.deepEqual(f.calls, []);
  saveConfig({ SCHEDULER_ENABLED: "1" });
  f.offer({}, async () => {
    await preferences.set({ mutedActions: [b] });
    return replies[0];
  });
  assert.equal(await f.flush(), "unchanged");
  assert.equal(f.calls.length, 1);
  assert.equal(teamworkView().pairs[0].conversations, 0);
  assert.equal(teamworkView().pairs[0].tasks, 6);
});

test("history is per pair and the next discussion reverses speakers with the previous roles", async t => {
  const f = fixture(t);
  f.offer({ board: { exchanges: [
    ...board(["main", a, b]).exchanges,
    { sender: a, recipient: b, partial: true, followUp: true },
    { sender: b, recipient: a, partial: false, followUp: true },
  ] } });
  assert.equal(await f.flush(), "saved");
  const pairs = teamworkView().pairs;
  assert.equal(pairs.length, 3);
  for (const pair of pairs) {
    const specialistPair = !pair.members.some(bot => bot.id === "main");
    assert.deepEqual([pair.tasks, pair.partial, pair.followUps, pair.conversations],
      [1, +specialistPair, +specialistPair, +specialistPair]);
  }
  assert.doesNotMatch(stored(), /Analyst|Writer|Private role|draft the text|check the facts/);
  const { members } = pairs.find(pair => pair.agreed);
  const [first, second] = members;
  const advice = teamGuidance([...members, { id: "main", handle: "Gizmo" }]);
  assert.ok(advice(first.id).includes("@" + first.handle + " can write a first draft"));
  assert.equal(advice("main"), "");
  assert.equal(teamGuidance([first])(first.id), "");
  f.tomorrow();
  updateBot(first.id, { name: "Renamed" });
  await withBotKnowledge(second.id, async () => {
    f.offer({ board: board([b, a]) });
    assert.equal(await f.flush(), "saved");
  });
  assert.ok(f.calls[2].prompt.startsWith("You are @" + second.handle + ", speaking to @Renamed"));
  assert.match(f.calls[2].prompt, /1 conversations, 2 shared tasks, 1 follow-ups, 1 partial results/);
  assert.match(f.calls[2].prompt, /took verify, @Renamed took draft/);
  assert.match(f.calls[2].prompt, /Since that split: 1 tasks, 0 follow-ups, 0 partial results/);
  const [newRoles] = teamworkView().pairs;
  assert.deepEqual(newRoles.agreed, ["check claims against sources", "write a first draft"]);
  assert.equal(newRoles.canUndo, true);
  const [restored] = (await decideTeamwork(newRoles.id, "undo")).pairs;
  assert.deepEqual(restored.agreed, ["write a first draft", "check claims against sources"]);
  assert.equal(restored.canUndo, false);
  assert.equal(restored.tasks, 2);
  await assert.rejects(decideTeamwork(restored.id, "undo"), /Invalid/);
});

test("a four-person board spends both partners' hint slots together, newest agreements first", async t => {
  const f = fixture(t);
  const calendar = make("Calendar").id;
  for (const id of [a, b, calendar]) {
    f.offer({ board: board(["main", id]) });
    assert.equal(await f.flush(), "saved");
    f.tomorrow();
  }
  const lead = { id: "main", handle: "Gizmo" };
  const others = [{ id: a, handle: "Analyst" }, { id: b, handle: "Writer" }, { id: calendar, handle: "Calendar" }];
  const saved = stored();
  const advice = teamGuidance([lead, ...others]);
  assert.equal(advice(a), "", "the lead has no slot for the oldest agreement");
  assert.doesNotMatch(advice("main"), /@Analyst/);
  for (const { id, handle } of others.slice(1)) {
    const sentence = "@" + handle + " can write a first draft and @Gizmo can check claims against sources.";
    assert.ok(advice(id).includes(sentence));
    assert.ok(advice("main").includes(sentence));
  }
  const reversed = teamGuidance([lead, ...others.toReversed()]);
  for (const { id } of [lead, ...others]) assert.equal(reversed(id), advice(id));
  assert.equal(stored(), saved, "hint selection is local to the board");
});

test("issued roles survive count updates but not a new agreement with the same words", async t => {
  const f = fixture(t);
  f.offer();
  assert.equal(await f.flush(), "saved");
  const [original] = teamworkView().pairs;
  const slots = new Map();
  const active = teamGuidance(original.members, { slots });
  const issued = active(a);
  assert.ok(issued);
  const refresh = () => teamGuidance(original.members, { slots, available: [] });
  for (let i = 0; i < 2; i++) {
    await recordTeamTask(board(), () => true);
    assert.equal(active(a), issued);
    assert.equal(active(b), issued);
    assert.equal(refresh()(a), issued);
    assert.equal(refresh()(b), issued);
  }
  await assert.rejects(decideTeamwork(original.id, "forget"), /changed/);
  await decideTeamwork(teamworkView().pairs[0].id, "forget");
  f.tomorrow();
  f.offer();
  assert.equal(await f.flush(), "saved");
  assert.equal(teamGuidance(original.members)(a), issued);
  assert.equal(active(a), "");
  assert.equal(active(b), "");
  assert.equal(refresh()(a), "");
  assert.equal(refresh()(b), "");
});

test("unrelated pairs keep their counters, revisions and pending discussions", async () => {
  const eligible = () => true;
  await recordTeamTask(board(), eligible);
  const original = await recordTeamTask(board(), eligible);
  const claim = await claimTeamChat(original, epoch, eligible);
  const [before] = teamworkView().pairs;
  const recorded = await recordTeamTask({ exchanges: [
    { sender: "main", recipient: a, partial: true, followUp: false },
    { sender: "main", recipient: b, partial: false, followUp: false },
  ] }, eligible);
  const pairs = teamworkView().pairs;
  assert.equal(pairs.length, 3);
  assert.deepEqual(pairs.find(pair => pair.id === before.id), before);
  assert.equal(currentTeamChat(claim), true);
  assert.equal(recorded.size, 2);
  assert.equal(recorded.has(before.id), false);
  // The older pair has more tasks. Even on a new day, only this
  // board's actual exchanges can be selected for a new discussion.
  const next = await claimTeamChat(recorded, epoch + day, eligible);
  assert.ok(next.pair.ids.includes("main"));
  assert.equal(next.history.partial, Number(next.pair.ids.includes(a)));
  await recordTeamTask(board([b, a]), eligible);
  assert.equal(currentTeamChat(claim), false, "a new task for this pair supersedes its discussion");
});

test("a broadcast updates only the assignments in a full history from an older install", async () => {
  const guests = [a, b, ...Array.from({ length: MAX_BOTS - 2 }, (_, i) => make("Bot" + i).id)];
  const everyone = ["main", ...guests];
  const exchanges = everyone.flatMap((_id, index) => board(everyone.slice(index)).exchanges);
  const all = await recordTeamTask({ exchanges }, () => true);
  assert.equal(all.size, everyone.length * guests.length / 2);
  const previous = JSON.parse(stored()).pairs;
  const broadcast = board(everyone);
  broadcast.exchanges[0].partial = true;
  const recorded = await recordTeamTask(broadcast, () => true);
  const updated = JSON.parse(stored()).pairs;
  assert.equal(updated.length, previous.length);
  assert.equal(recorded.size, guests.length);
  const unrelated = pairs => pairs.filter(pair => !pair.ids.includes("main"));
  assert.deepEqual(unrelated(updated), unrelated(previous));
  for (const pair of updated.filter(pair => pair.ids.includes("main"))) {
    assert.ok(recorded.has(pair.id) && !all.has(pair.id));
    assert.deepEqual([pair.tasks, pair.partial, pair.followUps], [2, Number(pair.ids.includes(a)), 0]);
  }
});

test("Suggest requires an explicit choice, preserves the old roles and refuses stale actions", async t => {
  saveConfig({ LEARNING: "suggest" });
  const f = fixture(t);
  f.offer();
  assert.equal(await f.flush(), "saved");
  const [pending] = teamworkView().pairs;
  assert.ok(pending.suggested);
  assert.equal(teamGuidance(pending.members)(a), "");
  f.tomorrow();
  f.offer();
  assert.equal(await f.flush(), "skipped");
  await assert.rejects(decideTeamwork(pending.id, "approve"), /changed/);
  const id = teamworkView().pairs[0].id;
  await setTeamScope("off");
  await assert.rejects(decideTeamwork(id, "approve"), /Turn learning/);
  await setTeamScope("shared");
  const [accepted] = (await decideTeamwork(id, "approve")).pairs;
  assert.deepEqual(accepted.agreed, pending.suggested);
  assert.ok(teamGuidance(accepted.members)(a));
  await assert.rejects(decideTeamwork(id, "dismiss"), /changed/);
  f.offer();
  assert.equal(await f.flush(), "saved");
  const [next] = teamworkView().pairs;
  assert.ok(next.suggested);
  assert.deepEqual(next.agreed, accepted.agreed);
  const [dismissed] = (await decideTeamwork(next.id, "dismiss")).pairs;
  assert.equal(dismissed.suggested, null);
  assert.deepEqual(dismissed.agreed, accepted.agreed);
  assert.deepEqual((await decideTeamwork(dismissed.id, "forget")).pairs, []);
  assert.ok(!stored().includes(a) && !stored().includes(b));
  assert.equal(teamGuidance(accepted.members)(a), "");
});

test("only All bots enables introductions, at most once per pair and twice per UTC day across windows", async t => {
  const f = fixture(t), g = fixture(t);
  f.offer({ board: null });
  assert.equal(await f.flush(), undefined);
  await setTeamScope("all");
  f.offer();
  g.offer();
  assert.deepEqual((await Promise.all([f.flush(), g.flush()])).sort(), ["saved", "skipped"]);
  assert.equal(f.calls.length + g.calls.length, 2);
  f.offer({ board: null });
  assert.equal(await f.flush(), "saved");
  assert.equal(teamworkView().pairs[0].tasks, 0);
  g.offer({ board: null });
  assert.equal(await g.flush(), "skipped");
  g.tomorrow();
  g.offer({ board: null });
  assert.equal(await g.flush(), "saved");
  assert.equal(teamworkView().pairs.length, 3);
  g.tomorrow();
  g.offer({ board: null });
  assert.equal(await g.flush(), "skipped", "everyone has met");
});

test("refused reservations in two windows leave both daily attempts available after a limit increase", async t => {
  const f = fixture(t), g = fixture(t);
  const c = make("Calendar").id, d = make("Research").id, e = make("Inbox").id;
  saveConfig({ LEARNING_DAILY_LIMIT: "2" });
  assert.equal(takeReflectionSlot(2), true);
  f.offer();
  g.offer({ board: board([c, d]) });
  assert.deepEqual(await Promise.all([f.flush(), g.flush()]), ["skipped", "skipped"]);
  assert.equal(f.calls.length + g.calls.length, 0);
  assert.deepEqual(JSON.parse(stored()).attempts, []);

  saveConfig({ LEARNING_DAILY_LIMIT: "3" });
  g.offer({ board: board([e, "main"]) });
  assert.equal(await g.flush(), "saved");
  assert.equal(g.calls.length, 2);
  assert.equal(JSON.parse(stored()).attempts.length, 1);
  assert.equal(takeReflectionSlot(3), false, "the original reflection is still charged");

  saveConfig({ LEARNING_DAILY_LIMIT: "20" });
  f.offer();
  assert.equal(await f.flush(), "saved", "the same pair can retry today");
  assert.equal(f.calls.length, 2);
  assert.equal(JSON.parse(stored()).attempts.length, 2);
  g.offer({ board: board([c, d]) });
  assert.equal(await g.flush(), "skipped", "the daily cap still applies");
});

test("releasing an unstarted attempt preserves other pairs and the same pair on a new UTC day", async () => {
  const pair = await recordTeamTask(board([a, b]), () => true);
  const otherPair = await recordTeamTask(board([b, "main"]), () => true);
  const first = await claimTeamChat(pair, epoch, () => true);
  await claimTeamChat(otherPair, epoch, () => true);
  const [, other] = JSON.parse(stored()).attempts;
  await releaseTeamChat(first);
  assert.deepEqual(JSON.parse(stored()).attempts, [other]);
  const late = await claimTeamChat(pair, epoch, () => true);
  assert.ok(await claimTeamChat(pair, epoch + day, () => true));
  const tomorrow = stored();
  await releaseTeamChat(late);
  assert.equal(stored(), tomorrow);
});

test("a budget store error releases the attempt, but a decline after starting still counts", async t => {
  const f = fixture(t);
  const state = join(CONFIG_DIR, "learning", "state.json");
  mkdirSync(state, { recursive: true });
  f.offer();
  assert.equal(await f.flush(), "failed");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(JSON.parse(stored()).attempts, []);
  removeTree(state);
  f.offer({}, () => null);
  assert.equal(await f.flush(), "unchanged");
  assert.equal(f.calls.length, 1);
  assert.equal(JSON.parse(stored()).attempts.length, 1);
});

test("releasing a failed introduction leaves a newer window's position and attempt intact", async () => {
  make("Planner");
  await setTeamScope("all");
  const first = await claimTeamChat(null, epoch, () => true);
  const second = await claimTeamChat(null, epoch, () => true);
  const { introductionCursor, attempts } = JSON.parse(stored());
  assert.equal(introductionCursor, 2);
  await releaseTeamChat(first);
  assert.equal(JSON.parse(stored()).introductionCursor, introductionCursor);
  assert.deepEqual(JSON.parse(stored()).attempts, [attempts[1]]);
  const third = await claimTeamChat(null, epoch, () => true);
  assert.notDeepEqual(third.pair.ids, first.pair.ids);
  assert.notDeepEqual(third.pair.ids, second.pair.ids);
  assert.equal(JSON.parse(stored()).introductionCursor, 3);
  assert.equal(await claimTeamChat(null, epoch, () => true), null);
});

test("a second introduction denied by the daily learning limit gets a turn on another day", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: epoch });
  const c = make("Planner").id;
  await setTeamScope("all");
  await recordTeamTask(board([a, b]), () => true);
  await recordTeamTask(board([c, "main"]), () => true);
  saveConfig({ LEARNING_DAILY_LIMIT: "2" });
  const first = fixture(t), second = fixture(t);
  for (let offset = 0; offset < 6; offset++) {
    first.offer({ board: null }, () => null);
    assert.equal(await first.flush(), "unchanged");
    second.offer({ board: null }, () => null);
    assert.equal(await second.flush(), "skipped");
    assert.equal(JSON.parse(stored()).attempts.length, 1);
    first.tomorrow();
    second.tomorrow();
    t.mock.timers.tick(day);
  }
  const pairs = first.calls.map(({ prompt }) => /^You are @(\w+), speaking to @(\w+)/.exec(prompt).slice(1).sort().join("/"));
  assert.equal(second.calls.length, 0);
  assert.equal(new Set(pairs).size, 6, "a refused reservation must not skip every second pair");
});

for (const opening of ["declined", "malformed", "accepted", "mixed"]) {
  test(`All bots rotates through stored and new pairs after ${opening} introductions`, async t => {
    const c = make("Planner").id;
    await setTeamScope("all");
    await recordTeamTask(board([a, b]), () => true);
    await recordTeamTask(board([c, "main"]), () => true);
    const original = teamworkView().pairs;
    const attempts = [];
    for (let offset = 0; offset < 4; offset++) {
      // Reopen two windows each day. Neither window can carry an
      // in-memory cursor into the next day or own both reservations.
      const windows = [0, 1].map(() => fixture(t, { now: () => epoch + offset * day }));
      const offer = window => window.offer({ board: null, withModel: (_signal, run) => run(async prompt => {
        if (prompt.includes("Proposal from @")) return { text: JSON.stringify(replies[1]) };
        const [, first, second] = /^You are @(\w+), speaking to @(\w+)/.exec(prompt);
        const pair = [first, second].sort().join("/");
        attempts.push(pair);
        if (opening === "declined" || (opening === "mixed" && pair === "Analyst/Writer")) return { text: "null" };
        if (opening === "malformed") return { text: "{" };
        return { text: JSON.stringify(replies[0]) };
      }) });
      const start = attempts.length;
      windows.forEach(offer);
      await Promise.all(windows.map(window => window.flush()));
      const today = attempts.slice(start);
      const expected = offset < 3 || ["declined", "malformed"].includes(opening) ? 2 : opening === "mixed" ? 1 : 0;
      assert.equal(today.length, expected);
      assert.equal(new Set(today).size, expected);
      if (!offset) assert.deepEqual(today.sort(), ["Analyst/Writer", "Gizmo/Planner"]);
      offer(windows[0]);
      assert.equal(await windows[0].flush(), "skipped");
      assert.equal(attempts.length, start + expected);
    }
    assert.equal(new Set(attempts.slice(0, 6)).size, 6, "all six pairs should get a turn before a repeat");
    if (opening === "accepted") assert.equal(teamworkView().pairs.length, 6);
    if (opening === "declined" || opening === "malformed") {
      assert.deepEqual(teamworkView().pairs, original, "attempts cannot create agreements or change history");
      assert.deepEqual(attempts.slice(6).sort(), attempts.slice(0, 2).sort());
    }
    assert.doesNotMatch(stored(), /Analyst|Planner|Writer|Gizmo|draft the text/);
  });
}

test("the real idle callback waits for quiet and cannot run while another chat is working", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const recorded = Promise.withResolvers(), saved = Promise.withResolvers();
  const f = fixture(t, { changed() {
    if (teamworkView().pairs[0]?.conversations) saved.resolve();
    else recorded.resolve();
  } });
  f.pause();
  f.offer();
  await recorded.promise;
  t.mock.timers.tick(100_000);
  assert.equal(f.calls.length, 0);
  f.resume();
  t.mock.timers.tick(89_999);
  assert.equal(f.calls.length, 0);
  f.pause();
  f.resume();
  t.mock.timers.tick(90_000);
  await saved.promise;
  assert.equal(f.calls.length, 2);
  const [pair] = teamworkView().pairs;
  const [undone] = (await decideTeamwork(pair.id, "undo")).pairs;
  assert.equal(undone.agreed, null);
  assert.equal(undone.conversations, 1);
});

test("the idle queue yields to foreground work, coalesces and does not recurse", async t => {
  const f = fixture(t);
  await setTeamScope("all");
  f.pause();
  f.offer();
  f.offer({ board: null, chatId: "two" });
  assert.equal(await f.flush(), undefined);
  f.resume();
  assert.equal(await f.flush(), "saved");
  assert.deepEqual(teamworkView().pairs[0].members.map(m => m.id), [a, b].sort());
  assert.equal(await f.flush(), undefined);
  f.tomorrow();
  f.offer({}, index => { f.pause(); return replies[index]; });
  assert.equal(await f.flush(), "cancelled");
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].signal.aborted, true);
  f.resume();
  f.offer();
  f.cancel("one");
  assert.equal(await f.flush(), undefined);
  assert.equal(teamworkView().pairs[0].conversations, 1);
});

test("foreground work stops a dialogue without losing the completed board's counts", async t => {
  const f = fixture(t);
  for (let i = 0; i < 3; i++) await recordTeamTask(board(), () => true);
  let busy = false;
  f.offer({ board: { exchanges: [{ sender: a, recipient: b, partial: true, followUp: true }] },
    canRecord: () => true, current: () => !busy });
  busy = true;
  assert.equal(await f.flush(), "skipped");
  busy = false;
  f.resume();
  assert.equal(await f.flush(), undefined);
  const [pair] = teamworkView().pairs;
  assert.deepEqual([pair.tasks, pair.partial, pair.followUps], [4, 1, 1]);
  assert.equal(f.changes.length, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(JSON.parse(stored()).attempts, undefined);
});

test("the source reply can stay valid while Forget cancels a pending board count", async t => {
  const f = fixture(t);
  await recordTeamTask(board(), () => true);
  const old = { ...board(), generation: teamState().generation };
  const forgetting = decideTeamwork(teamworkView().pairs[0].id, "forget");
  f.offer({ board: old, canRecord: () => true, current: () => false });
  await forgetting;
  assert.equal(await f.flush(), "skipped");
  assert.deepEqual(teamworkView().pairs, []);
  assert.deepEqual(f.changes, []);
  assert.deepEqual(f.calls, []);
  assert.equal(JSON.parse(stored()).attempts, undefined);
});

test("a withdrawn reply or disabled learning still blocks a pending history write", async t => {
  const f = fixture(t);
  let valid = true;
  f.offer({ canRecord: () => valid });
  valid = false;
  assert.equal(await f.flush(), "skipped");
  f.offer({ canRecord: () => true });
  saveConfig({ LEARNING: "off" });
  assert.equal(await f.flush(), "skipped");
  assert.deepEqual(teamworkView().pairs, []);
  assert.equal(f.calls.length, 0);
});

test("closed chats, policy restrictions, disabled learning and a low daily limit prevent exchanges", async t => {
  const f = fixture(t);
  for (const key of ["disabledTools", "requireApproval"]) {
    for (const name of ["delegate_task", "ask_bot"]) {
      f.offer({ policy: { disabledTools: [], requireApproval: [], [key]: [name] } });
      assert.equal(await f.flush(), undefined);
    }
  }
  f.offer({ current: () => false });
  assert.equal(await f.flush(), "skipped");
  saveConfig({ LEARNING: "off" });
  f.offer();
  assert.equal(await f.flush(), undefined);
  assert.deepEqual(teamworkView().pairs, []);
  saveConfig({ LEARNING: "auto", LEARNING_DAILY_LIMIT: "1" });
  f.offer();
  assert.equal(await f.flush(), "skipped");
  assert.equal(f.calls.length, 0);
  assert.equal(takeReflectionSlot(1), true);
  assert.equal(await reserveTeamDialogue(2), false);
  assert.equal(await withBotKnowledge(a, () => reserveTeamDialogue(3)), true);
  assert.equal(takeReflectionSlot(3), false);
});

test("forget, deletion and a scope change win against late replies", async t => {
  const f = fixture(t);
  for (const interrupt of [
    () => decideTeamwork(teamworkView().pairs[0].id, "forget"),
    () => setTeamScope("off"),
    () => deleteBotAsync(a),
  ]) {
    f.tomorrow();
    await setTeamScope("shared");
    f.offer({}, async index => {
      if (index === 1) await interrupt();
      return replies[index];
    });
    assert.equal(await f.flush(), "skipped");
    assert.ok(teamworkView().pairs.every(pair => !pair.conversations && !pair.agreed));
  }
  assert.equal(teamworkView().pairs.length, 0);
  assert.ok(!stored().includes(a));
  const recorded = await recordTeamTask(board([b, "main"]), () => true);
  deleteBot(b);
  assert.ok(!stored().includes(b));
  assert.equal(await claimTeamChat(recorded, epoch, () => true), null);
});

test("a new deny rule between turns blocks the reply and prevents future exchanges", async t => {
  const f = fixture(t);
  f.offer({}, () => {
    addApprovalRule({ tool: "ask_bot", decision: "deny" });
    return replies[0];
  });
  assert.equal(await f.flush(), "unchanged");
  assert.equal(f.calls.length, 1);
  f.tomorrow();
  f.offer();
  assert.equal(await f.flush(), undefined);
  assert.equal(teamworkView().pairs[0].conversations, 0);
});

test("removal waits behind the very first pending write for a pair", async () => {
  // Both updates yield before locking. An unlocked check for existing
  // history would miss the earlier writer and leave the just-deleted pair.
  const writing = recordTeamTask(board(), () => true);
  const removing = forgetTeamBot(a, true);
  await Promise.all([writing, removing]);
  assert.deepEqual(JSON.parse(stored()).pairs, []);
});

test("Forget wins under the write lock, even if the same partners meet again", async () => {
  const old = { ...board(), generation: teamState().generation };
  await recordTeamTask(old, () => true);
  const [pair] = teamworkView().pairs;
  // These writers both yield before taking the lock. An unlocked check
  // in the second writer would see the pair just before it disappears.
  const forgetting = decideTeamwork(pair.id, "forget");
  const writing = recordTeamTask(old, () => true);
  await Promise.all([forgetting, writing]);
  assert.deepEqual(teamworkView().pairs, []);
  assert.notEqual(teamState().generation, old.generation);
  assert.ok(!stored().includes(a) && !stored().includes(b));
  await recordTeamTask(board(), () => true);
  const fresh = stored();
  await recordTeamTask(old, () => true);
  assert.equal(stored(), fresh);
  assert.equal(teamworkView().pairs[0].tasks, 1);
});

for (const change of ["forget", "off and back on"]) {
  test("an idle job cannot reserve a chat after " + change, async t => {
    const recorded = Promise.withResolvers();
    const f = fixture(t, { changed: recorded.resolve });
    f.offer();
    await recorded.promise;
    if (change === "forget") {
      await decideTeamwork(teamworkView().pairs[0].id, "forget");
      await recordTeamTask(board(), () => true);
    } else {
      await setTeamScope("off");
      await setTeamScope("shared");
    }
    const fresh = stored();
    assert.equal(await f.flush(), "skipped");
    assert.equal(f.calls.length, 0);
    assert.equal(stored(), fresh, "no stale writes or daily reservations");
    f.offer();
    assert.equal(await f.flush(), "saved");
  });
}

test("forgetting one agreement leaves an unrelated current suggestion available", async t => {
  const f = fixture(t);
  f.offer();
  assert.equal(await f.flush(), "saved");
  f.offer({ board: board([b, "main"]) });
  assert.equal(await f.flush(), "saved");
  const [recent, earlier] = teamworkView().pairs;
  const guidance = teamGuidance([...recent.members, ...earlier.members]);
  assert.match(guidance(b), /@Gizmo/);
  assert.match(guidance(b), /@Analyst/);
  await decideTeamwork(earlier.id, "forget");
  assert.equal(guidance(a), "");
  assert.doesNotMatch(guidance(b), /@Analyst/);
  assert.match(guidance(b), /@Gizmo/);
  updateBot(b, { name: "Changed" });
  assert.equal(guidance(b), "");
});

test("rejected handles use neither daily allowance and do not block eligible partners", async t => {
  saveConfig({ LEARNING_DAILY_LIMIT: "2" });
  const blocked = make("Instructions").id;
  const f = fixture(t);
  for (const id of [a, b]) {
    f.offer({ board: board([id, blocked]) });
    assert.equal(await f.flush(), "skipped");
  }
  assert.equal(f.calls.length, 0);
  assert.equal(existsSync(file), false, "no attempt or history for filtered speakers");
  f.offer({ board: board([a, blocked, b]) });
  assert.equal(await f.flush(), "saved");
  assert.equal(f.calls.length, 2);
  assert.equal(JSON.parse(stored()).attempts.length, 1);
  assert.equal(takeReflectionSlot(2), false);
});

test("a board with no eligible exchanges never starts an unrelated introduction", async t => {
  const f = fixture(t);
  await setTeamScope("all");
  const blocked = make("Instructions").id;
  f.offer({ board: board([a, blocked]) });
  assert.equal(await f.flush(), "skipped");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(teamworkView().pairs, []);
});

test("a sensitive rename pauses hints, preserves Forget and leaves other partners eligible", async t => {
  const f = fixture(t);
  f.offer();
  assert.equal(await f.flush(), "saved");
  const [original] = teamworkView().pairs;
  assert.ok(teamGuidance(original.members)(b));
  const secret = "abcdef0123456789".repeat(2);
  updateBot(a, { name: secret });
  const [paused] = teamworkView().pairs;
  assert.equal(paused.members.find(m => m.id === a).masked, true);
  assert.ok(!JSON.stringify(paused).includes(secret));
  assert.equal(teamGuidance(original.members)(b), "", "even a stale board cannot use the old hint");
  assert.equal(teamGuidance(paused.members)(b), "");
  f.tomorrow();
  f.offer({ board: board([b, a, "main"]) });
  assert.equal(await f.flush(), "saved");
  assert.ok(f.calls.every(call => !call.prompt.includes(secret) && !call.prompt.includes("Bot~")));
  const [other, unchanged] = teamworkView().pairs;
  assert.deepEqual(other.members.map(bot => bot.id), [b, "main"]);
  assert.equal(unchanged.id, original.id);
  assert.equal(unchanged.tasks, 1);
  const remaining = await decideTeamwork(unchanged.id, "forget");
  assert.deepEqual(remaining.pairs, [other]);
  assert.ok(!stored().includes(a));
});

test("masked partners can resume under a safe name without losing a pending suggestion", async t => {
  saveConfig({ LEARNING: "suggest" });
  const f = fixture(t);
  f.offer();
  assert.equal(await f.flush(), "saved");
  const [pair] = teamworkView().pairs;
  updateBot(a, { name: "Instructions" });
  await assert.rejects(decideTeamwork(pair.id, "approve"), /Rename/);
  updateBot(a, { name: "Analysis" });
  const [accepted] = (await decideTeamwork(pair.id, "approve")).pairs;
  assert.match(teamGuidance(accepted.members)(b), /@Analysis/);
});

test("the first bad reply stops the chat, and a corrupted record fails closed", async t => {
  const f = fixture(t);
  f.offer({}, () => ({ focus: "invented", message: "I can invent roles." }));
  assert.equal(await f.flush(), "unchanged");
  assert.equal(f.calls.length, 1);
  assert.equal(teamworkView().pairs[0].conversations, 0);
  const data = JSON.parse(stored());
  data.pairs[0].agreed = ["draft", "constructor"];
  writeFileSync(file, JSON.stringify(data));
  assert.deepEqual(teamworkView(), { scope: "off", pairs: [] });
  await assert.rejects(setTeamScope("any"), /Invalid/);
  f.offer();
  assert.equal(await f.flush(), undefined);
});
