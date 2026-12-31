// Independent reviewers work at the same time (#1604). Real frames of the
// engine run against scripted replies in a throwaway home.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

agentFixture("board-together");
const { CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { invitedBots } = await import("../src/desktop/bots-data.js");
const { DEFAULT_REQUEST_DEADLINE_MS } = await import("../src/settings-registry.js");
const { MAX_GUESTS_AT_ONCE } = await import("../src/agent/bot-board.js");
const { guestPace } = await import("../src/agent/guest-pace.js");
const { addApprovalRule } = await import("../src/approvals.js");
const { finishReply } = await import("../src/api.js");
const { createBot, updateBot } = await import("../src/bots.js");
const { createPreferences } = await import("../src/desktop/preferences.js");

beforeEach(() => {
  process.env.TOOL_MODE = "native";
  removeTree(CONFIG_DIR);
});

const answer = content => finishReply({ role: "assistant", content }, "stop");
const fetchPage = url => finishReply({ role: "assistant", content: null, tool_calls: [{ id: "call-" + url.length, type: "function",
  function: { name: "web_fetch", arguments: JSON.stringify({ url }) } }] }, "tool_calls");
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  const end = performance.now() + 5000;
  while (!check() && performance.now() < end) await tick();
  assert.ok(check(), "never happened: " + check);
}
const rateLimit = () => Object.assign(new Error("Private limit details"), { status: 429, failureKind: "rate_limit" });

// Every guest request waits until the test answers it: reply(bot, content).
async function board(t, names, { text = "Independently check the claim with ", respond, approval, only = names, before, group } = {}) {
  const bots = names.map(name => createBot({ name, mission: name + " own mission" }));
  const requests = [], events = [], open = new Map();
  let working = 0, most = 0;
  const ui = createDesktopUI(event => events.push(event));
  ui.confirmTool = approval ?? (async () => false);
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [], chatId: "chat-000000000001",
    executeLlmCall: async (messages, _stream, signal) => {
      const sent = JSON.stringify(messages);
      const bot = /GIZMO BOT BOARD\\nYou are @(\w+)/.exec(sent)?.[1] ?? null;
      const request = { bot, text: sent, signal, working: ++working };
      most = Math.max(most, working);
      requests.push(request);
      try {
        const now = respond?.(request, requests);
        if (now) return await now;
        if (!bot) return answer("Combined.");
        const { promise, resolve, reject } = Promise.withResolvers();
        open.set(bot, resolve);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        return await promise;
      } finally { working--; }
    } });
  await agent.start();
  t.after(() => agent.quit());
  before?.(bots);
  if (group) await createPreferences().set({ botGroups: [{ id: "group-12345678", name: group, botIds: bots.map(bot => bot.id) }] });
  const message = text + (group ? "@" + group : only.map(name => "@" + name).join(" ")) + ".";
  const work = agent.submit(message, { board: invitedBots(message, null, bots.filter(bot => only.includes(bot.name)).map(bot => bot.id)) });
  return { agent, requests, events, work, most: () => most, asked: () => requests.map(request => request.bot),
    async reply(bot, content) {
      await until(() => open.has(bot));
      const resolve = open.get(bot);
      open.delete(bot);
      resolve(typeof content === "string" ? answer(content) : content);
    } };
}
const steps = (events, type) => events.filter(event => event.type === type && (event.step?.name ?? event.name) === "bot_board");
const noteOf = agent => agent.conversation.at(-1).content;
// Answers each visit of a bot with the next line of its script.
function script(lines) {
  const visits = new Map();
  return ({ bot }) => {
    if (!bot) return null;
    const visit = visits.get(bot) ?? 0;
    visits.set(bot, visit + 1);
    assert.ok(lines[bot]?.[visit], `unexpected visit ${visit + 1} of ${bot}`);
    return answer(lines[bot][visit]);
  };
}
const visitTo = (requests, bot, n) => requests.filter(request => request.bot === bot)[n - 1].text;

test("independent reviewers start together, three at once, and their posts keep the picked order", { timeout: 10_000 }, async t => {
  const names = ["Alder", "Birch", "Cedar", "Dogwood"];
  const { agent, requests, events, work, reply, asked, most } = await board(t, names);
  await until(() => asked().length === 3);
  await tick();
  assert.deepEqual(asked(), names.slice(0, MAX_GUESTS_AT_ONCE));
  // Each has its own running step before anyone has finished.
  const started = events.filter(event => event.type === "step-start"), finished = () => events.filter(event => event.type === "step-finish");
  assert.equal(started.length, 3);
  assert.equal(finished().length, 0);
  await reply("Cedar", "Finding of Cedar.");
  await until(() => asked().length === 4);
  assert.equal(finished().length, 1);
  assert.equal(finished()[0].id, started[2].id);
  await reply("Dogwood", "Finding of Dogwood.");
  await reply("Birch", "Finding of Birch.");
  await reply("Alder", "Finding of Alder.");
  await work;
  assert.equal(most(), 3);
  for (const request of requests.slice(0, 4)) assert.doesNotMatch(request.text, /Finding of/);
  assert.deepEqual(asked().slice(4), [null]);
  assert.match(requests.at(-1).text, /Finding of Alder.*Finding of Birch.*Finding of Cedar.*Finding of Dogwood/);
  assert.deepEqual(agent.botHandoff.members.map(member => member.handle), names);
  assert.equal(noteOf(agent), "Combined.");
});

test("the combined request does not depend on who finishes first", { timeout: 10_000 }, async t => {
  const names = ["Alder", "Birch", "Cedar"], sent = [];
  for (const order of [names, [...names].reverse()]) {
    removeTree(CONFIG_DIR);
    const { requests, work, reply } = await board(t, names);
    await until(() => requests.length === 3);
    // Long posts share the lead's space, whoever is first.
    for (const name of order) await reply(name, `${name} price $${order.length}. ` + `${name} detail. `.repeat(700));
    await work;
    // Only the time and the bots' ids differ between the two runs.
    sent.push(requests.at(-1).text.replace(/sent [^\]]*\]/g, "").replace(/\d+:\d\d(?::\d\d)?/g, "").replace(/\b[\da-f]{8}\b/g, ""));
  }
  assert.match(sent[0], /Alder detail.*Birch detail.*Cedar detail/);
  assert.equal(sent[1], sent[0]);
});

test("an ordinary board still asks one guest at a time", { timeout: 10_000 }, async t => {
  const { requests, work, reply, asked, most } = await board(t, ["Alder", "Birch"], { text: "Check the claim with " });
  await reply("Alder", "Finding of Alder.");
  await until(() => asked().length === 2);
  assert.match(requests[1].text, /Finding of Alder/);
  await reply("Birch", "Finding of Birch.");
  await work;
  assert.equal(most(), 1);
});

test("one failed guest is named and the others finish", { timeout: 10_000 }, async t => {
  const { agent, requests, work, reply, asked } = await board(t, ["Alder", "Birch", "Cedar"], {
    respond: ({ bot }) => bot === "Birch" && Promise.reject(new Error("Private provider error")) });
  await until(() => asked().length === 3);
  await reply("Cedar", "Finding of Cedar.");
  await reply("Alder", "Finding of Alder.");
  await work;
  const lead = requests.at(-1).text;
  assert.match(lead, /Finding of Alder.*could not finish.*Finding of Cedar/);
  assert.doesNotMatch(lead, /Private provider error/);
  assert.equal(noteOf(agent), "Combined.\n\nNote: No report from @Birch.");
});

test("guests that need approval at the same time ask one after another", { timeout: 10_000 }, async t => {
  await addApprovalRule({ tool: "web_fetch", decision: "ask" });
  t.mock.method(TOOL_REGISTRY, "web_fetch", async ({ url }) => ({ url, content: "Page " + url }));
  const prompts = [];
  let visible = 0;
  const { work, asked, requests } = await board(t, ["Alder", "Birch", "Cedar"], {
    respond: ({ bot, text }) => bot && (/Page https|denied/.test(text) ? answer("Read by " + bot + ".") : fetchPage("https://example.com/" + bot)),
    approval: async tool => {
      assert.equal(++visible, 1);
      const { promise, resolve } = Promise.withResolvers();
      prompts.push({ url: tool.args.url, resolve });
      const choice = await promise;
      visible--;
      return choice;
    },
  });
  for (const [i, choice] of [true, false, true].entries()) {
    await until(() => prompts.length === i + 1);
    for (let n = 0; n < 20; n++) await tick();
    assert.equal(prompts.length, i + 1);
    prompts[i].resolve(choice);
  }
  await work;
  assert.equal(new Set(prompts.map(({ url }) => url)).size, 3);
  assert.equal(asked().filter(Boolean).length, 6);
  assert.match(requests.at(-1).text, /Read by Alder.*Read by Birch.*Read by Cedar/);
});

test("Stop reaches every guest that is working and starts nobody else", { timeout: 10_000 }, async t => {
  const { agent, requests, events, work, asked } = await board(t, ["Alder", "Birch", "Cedar", "Dogwood"]);
  await until(() => asked().length === 3);
  agent.cancel();
  await work;
  await tick();
  assert.deepEqual(asked(), ["Alder", "Birch", "Cedar"]);
  assert.ok(requests.every(request => request.signal.aborted));
  assert.equal(agent.busy, false);
  assert.equal(events.filter(event => event.type === "step-start").length, 3);
  assert.equal(events.filter(event => event.type === "step-finish").length, 3);
});

test("a correction stops every guest before its next step and drops all their posts", { timeout: 10_000 }, async t => {
  const fetched = t.mock.method(TOOL_REGISTRY, "web_fetch", async () => ({ content: "Page" }));
  const { agent, requests, work, reply, asked } = await board(t, ["Alder", "Birch", "Cedar", "Dogwood"]);
  await until(() => asked().length === 3);
  await agent.submit("/update Use the newer claim.");
  await reply("Alder", "Stale finding.");
  await reply("Birch", fetchPage("https://example.com/"));
  await reply("Cedar", fetchPage("https://example.com/2"));
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", "Cedar", null]);
  assert.equal(fetched.mock.callCount(), 0);
  assert.match(requests.at(-1).text, /newer claim/);
  assert.doesNotMatch(requests.at(-1).text, /Stale finding/);
  assert.equal(noteOf(agent), "Combined.\n\nNote: The bots stopped when you updated the request.");
});

test("the shared time limit keeps finished posts and names who never started", { timeout: 10_000 }, async t => {
  const { agent, requests, work, reply, asked } = await board(t, ["Alder", "Birch", "Cedar", "Dogwood"], {
    before: () => t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() }) });
  await until(() => asked().length === 3);
  // One budget for the group, not one for each guest.
  t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS + 1000);
  for (const name of ["Cedar", "Birch", "Alder"]) await reply(name, `Finding of ${name}.`);
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", "Cedar", null]);
  assert.match(requests.at(-1).text, /Outstanding: @Dogwood/);
  assert.match(requests.at(-1).text, /Finding of Alder.*Finding of Birch.*Finding of Cedar/);
  assert.match(noteOf(agent), /The time limit was reached before @Dogwood finished\.$/);
});

test("questions and invitations from guests that finished together go out one at a time", { timeout: 10_000 }, async t => {
  const names = ["Alder", "Birch", "Cedar"];
  const invited = [], visits = new Map();
  let first = 0;
  const { agent, requests, work, reply, asked } = await board(t, [...names, "Extra"], { only: names,
    respond({ bot, working }) {
      if (!bot) return null;
      const visit = (visits.get(bot) ?? 0) + 1;
      visits.set(bot, visit);
      if (visit === 1 && bot !== "Extra") { first++; return null; }
      // Nobody else is working once the first round is over.
      assert.equal(working, 1);
      return answer(`${bot} visit ${visit}.`);
    },
    approval: async tool => { invited.push(tool.args.bot); return true; },
  });
  await until(() => first === 3);
  await reply("Cedar", "@Extra, is it safe?");
  await reply("Birch", "@Alder, which day?");
  await reply("Alder", "@Birch, which room?");
  await work;
  assert.deepEqual(invited, ["@Extra"]);
  assert.deepEqual(asked().slice(0, 3), names);
  // Nobody replies more than twice, even when two ask each other.
  assert.deepEqual(asked().slice(3), ["Extra", "Cedar", "Birch", "Alder", null]);
  assert.match(visitTo(requests, "Cedar", 2), /Extra visit 1/);
  assert.match(visitTo(requests, "Birch", 2), /which room\?/);
  assert.match(visitTo(requests, "Alder", 2), /which day\?.*Birch visit 2/);
  assert.match(requests.at(-1).text, /Extra visit 1.*Cedar visit 2.*Birch visit 2.*Alder visit 2/);
  // Alder's answer came after Birch had used both posts.
  assert.match(noteOf(agent), /@Birch finished before the answer to its question\.$/);
});

test("a chain of questions is answered from its end, through an invited bot", { timeout: 10_000 }, async t => {
  const { agent, requests, work, asked } = await board(t, ["Alder", "Birch", "Extra"], { only: ["Alder", "Birch"], approval: async () => true,
    respond: script({ Alder: ["@Birch, what is the total?", "Alder has the total."], Birch: ["@Extra, what is the fee?", "The total is $113."],
      Extra: ["The fee is $18."] }) });
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", "Extra", "Birch", "Alder", null]);
  assert.match(visitTo(requests, "Birch", 2), /what is the total\?.*The fee is \$18/);
  assert.match(visitTo(requests, "Alder", 2), /The total is \$113/);
  assert.equal(noteOf(agent), "Combined.");
});

test("a chain of questions is answered from its end, between the picked bots", { timeout: 10_000 }, async t => {
  const { agent, requests, work, asked } = await board(t, ["Alder", "Birch", "Cedar"], {
    respond: script({ Alder: ["@Cedar, what is the total?", "Alder has the total."], Birch: ["Birch read the terms.", "The fee is $18."],
      Cedar: ["@Birch, what is the fee?", "The total is $113."] }) });
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", "Cedar", "Birch", "Cedar", "Alder", null]);
  assert.match(visitTo(requests, "Cedar", 2), /what is the total\?.*The fee is \$18/);
  assert.match(visitTo(requests, "Alder", 2), /The total is \$113/);
  assert.equal(noteOf(agent), "Combined.");
});

test("three bots that ask in a circle reply in a fixed order and the note names who missed its answer", { timeout: 10_000 }, async t => {
  const { agent, requests, work, asked } = await board(t, ["Alder", "Birch", "Cedar"], {
    respond: script({ Alder: ["@Birch, which day?", "Alder ends."], Birch: ["@Cedar, which room?", "Monday."], Cedar: ["@Alder, which floor?", "Room 4."] }) });
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", "Cedar", "Cedar", "Birch", "Alder", null]);
  assert.match(visitTo(requests, "Birch", 2), /Room 4/);
  assert.match(visitTo(requests, "Alder", 2), /Monday/);
  assert.equal(noteOf(agent), "Combined.\n\nNote: @Cedar finished before the answer to its question.");
});

test("an invited bot that asks back still gets its answer", { timeout: 10_000 }, async t => {
  const { agent, requests, work, asked } = await board(t, ["Alder", "Birch", "Extra"], { only: ["Alder", "Birch"], approval: async () => true,
    respond: script({ Alder: ["@Extra, what is the fee?", "It ships to Oslo."], Birch: ["Birch read the terms."],
      Extra: ["@Alder, where does it ship?", "The fee to Oslo is $18."] }) });
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", "Extra", "Alder", "Extra", null]);
  assert.match(visitTo(requests, "Extra", 2), /ships to Oslo/);
  assert.match(requests.at(-1).text, /fee to Oslo is \$18/);
  assert.match(noteOf(agent), /@Alder finished before the answer to its question\.$/);
});

test("a declined invitation does not hold up a bot that was asked", { timeout: 10_000 }, async t => {
  const { agent, requests, work, asked } = await board(t, ["Alder", "Birch", "Extra"], { only: ["Alder", "Birch"],
    respond: script({ Alder: ["@Birch, what is the total?", "Alder has the total."], Birch: ["@Extra, what is the fee?", "The total is $95 without the fee."] }) });
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", "Birch", "Alder", null]);
  assert.match(visitTo(requests, "Alder", 2), /\$95 without the fee/);
  assert.match(requests.at(-1).text, /what is the fee\?/);
});

test("a post that starts with its author's own handle is not a question", { timeout: 10_000 }, async t => {
  const { agent, requests, work, asked } = await board(t, ["Alder", "Birch"], {
    respond: script({ Alder: ["@Alder: the delivery fee is $18.", "Alder checked it twice."], Birch: ["@Alder, is the fee final?", "Birch agrees."] }) });
  await work;
  // Its one reply stays free for a real question.
  assert.deepEqual(asked(), ["Alder", "Birch", "Alder", "Birch", null]);
  assert.match(visitTo(requests, "Alder", 2), /is the fee final\?/);
  assert.equal(noteOf(agent), "Combined.");
});

test("a post with its author's own handle is not visited again", { timeout: 10_000 }, async t => {
  const { work, asked } = await board(t, ["Alder", "Birch"], {
    respond: script({ Alder: ["@Alder: the delivery fee is $18."], Birch: ["Birch agrees."] }) });
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", null]);
});

test("changed duties stop only that guest before its next step", { timeout: 10_000 }, async t => {
  const fetched = t.mock.method(TOOL_REGISTRY, "web_fetch", async () => ({ content: "Page" }));
  let birch;
  const { requests, work, reply, asked } = await board(t, ["Alder", "Birch", "Cedar"], { before: bots => { birch = bots[1]; } });
  await until(() => asked().length === 3);
  updateBot(birch.id, { mission: "Meeting planning" });
  await reply("Birch", fetchPage("https://example.com/"));
  await reply("Alder", "Finding of Alder.");
  await reply("Cedar", "Finding of Cedar.");
  await work;
  assert.equal(fetched.mock.callCount(), 0);
  assert.deepEqual(asked(), ["Alder", "Birch", "Cedar", null]);
  assert.match(requests.at(-1).text, /Finding of Alder.*Finding of Cedar/);
});

test("a changed group stops every guest before its next step", { timeout: 10_000 }, async t => {
  const fetched = t.mock.method(TOOL_REGISTRY, "web_fetch", async () => ({ content: "Page" }));
  const preferences = createPreferences();
  const { requests, work, reply, asked } = await board(t, ["Alder", "Birch"], { group: "Desk" });
  await until(() => asked().length === 2);
  await preferences.set({ botGroups: [] });
  await reply("Alder", fetchPage("https://example.com/"));
  await reply("Birch", "Stale finding.");
  await work;
  assert.equal(fetched.mock.callCount(), 0);
  assert.deepEqual(asked(), ["Alder", "Birch", null]);
  assert.doesNotMatch(requests.at(-1).text, /Stale finding/);
});

test("a guest still in line at the time limit is not started and the finished posts reach the lead", { timeout: 10_000 }, async t => {
  const refused = new Set(), all = Promise.withResolvers();
  const { agent, requests, work, reply, asked } = await board(t, ["Alder", "Birch", "Cedar"], {
    before: () => t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() }),
    respond({ bot }) {
      if (!bot || refused.has(bot)) return null;
      refused.add(bot);
      if (refused.size === 3) all.resolve();
      return all.promise.then(() => { throw rateLimit(); });
    } });
  const sent = bot => asked().filter(name => name === bot).length;
  await until(() => sent("Alder") === 2);
  t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS - 1000);
  await reply("Alder", "Finding of Alder.");
  await until(() => sent("Birch") === 2);
  t.mock.timers.tick(200_000);
  await reply("Birch", "Finding of Birch.");
  await until(() => sent(null) === 1);
  await work;
  assert.equal(sent("Cedar"), 1);
  assert.match(requests.at(-1).text, /Finding of Alder.*Finding of Birch/);
  assert.match(requests.at(-1).text, /Outstanding: @Cedar/);
  assert.match(noteOf(agent), /^Combined\.[^]*The time limit was reached before @Cedar finished\.$/);
});

test("a rate-limited guest is not sent again after the time limit", { timeout: 10_000 }, async t => {
  let late = false;
  const { agent, requests, work, reply, asked } = await board(t, ["Alder", "Birch"], {
    before: () => t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() }),
    respond: ({ bot }, all) => bot === "Birch" && all.filter(item => item.bot === bot).length === 1 && until(() => late).then(() => { throw rateLimit(); }) });
  await until(() => asked().length === 2);
  await reply("Alder", "Finding of Alder.");
  t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS + 1000);
  late = true;
  await until(() => asked().length === 3);
  await work;
  assert.deepEqual(asked(), ["Alder", "Birch", null]);
  assert.match(requests.at(-1).text, /Finding of Alder/);
  assert.match(noteOf(agent), /The time limit was reached before @Birch finished\.$/);
});

test("a provider that takes one request at a time slows the group down without losing a guest", { timeout: 10_000 }, async t => {
  const names = ["Alder", "Birch", "Cedar", "Dogwood"];
  const { agent, requests, work, asked } = await board(t, names, {
    async respond({ bot, working }) {
      if (!bot) return answer("Combined.");
      for (let n = 0; n < 5; n++) await tick();
      if (working > 1) throw rateLimit();
      return answer(`Finding of ${bot}.`);
    },
  });
  await work;
  assert.equal(noteOf(agent), "Combined.");
  assert.match(requests.at(-1).text, /Finding of Alder.*Finding of Birch.*Finding of Cedar.*Finding of Dogwood/);
  // Only a guest that shared the provider is sent again, and only once.
  for (const name of names) assert.ok(asked().filter(bot => bot === name).length <= 2);
});

test("a rate limit that also refuses a lone request fails that guest only", { timeout: 10_000 }, async t => {
  const { agent, requests, work } = await board(t, ["Alder", "Birch", "Cedar"], {
    async respond({ bot }) {
      await tick();
      if (bot === "Birch") throw rateLimit();
      return answer(bot ? `Finding of ${bot}.` : "Combined.");
    },
  });
  await work;
  assert.match(requests.at(-1).text, /Finding of Alder.*Finding of Cedar/);
  assert.equal(requests.filter(request => request.bot === "Birch").length, 2);
  assert.equal(noteOf(agent), "Combined.\n\nNote: No report from @Birch.");
});

test("a pace holds later requests while an earlier one is being retried", { timeout: 10_000 }, async () => {
  const pace = guestPace(), log = [];
  const first = Promise.withResolvers();
  const one = pace(slowDown => { log.push("one"); slowDown(); return first.promise; });
  await tick();
  const stopped = new AbortController();
  const two = pace(() => log.push("two"), { signal: stopped.signal, onWait: () => log.push("two waits") });
  const three = pace(() => log.push("three"));
  await tick();
  assert.deepEqual(log, ["one", "two waits"]);
  // A stopped guest leaves the line at once and never sends.
  stopped.abort(new Error("Stopped"));
  await assert.rejects(two, /Stopped/);
  first.resolve();
  await Promise.all([one, three]);
  assert.deepEqual(log, ["one", "two waits", "three"]);
});

test("a used-up quota or another failure is not sent again", async () => {
  for (const error of [Object.assign(new Error("Quota"), { status: 429, usageLimit: true }), Object.assign(new Error("Down"), { status: 500 })]) {
    const pace = guestPace();
    let sent = 0;
    const fail = async () => { sent++; await tick(); throw error; };
    const results = await Promise.allSettled([pace(fail), pace(fail)]);
    assert.ok(results.every(result => result.reason === error));
    assert.equal(sent, 2);
  }
});
