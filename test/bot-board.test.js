// Invitations run real frames of the engine against scripted replies, in a
// throwaway home. Never touch a live account, browser profile or provider.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { MAX_BOTS } from "../src/bot-tasks.js";

agentFixture("bot-board");
const { CONFIG_DIR } = await import("../src/constants.js");
const { saveConfig } = await import("../src/config.js");
const { measureRequest } = await import("../src/context.js");
const { createAgent } = await import("../src/agent.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { invitedBots } = await import("../src/desktop/bots-data.js");
const { createPreferences } = await import("../src/desktop/preferences.js");
const { DEFAULT_REQUEST_DEADLINE_MS } = await import("../src/settings-registry.js");
const { finishReply } = await import("../src/api.js");
const { createBot, writeNotebook, pendingChat } = await import("../src/bots.js");
const { workspaceDirectory, workspaceConversation } = await import("../src/workspace.js");

beforeEach(() => {
  process.env.TOOL_MODE = "native";
  removeTree(CONFIG_DIR);
});

const answer = content => finishReply({ role: "assistant", content }, "stop");
const calls = (...tools) => finishReply({ role: "assistant", content: null, tool_calls: tools.map(([name, args], index) => ({
  id: "call-" + name + index, type: "function", function: { name, arguments: JSON.stringify(args) },
})) }, "tool_calls");
const make = name => createBot({ name, mission: name + " own mission" });

async function setup(t, respond, { approval, ...dependencies } = {}) {
  const requests = [], events = [];
  const ui = createDesktopUI(event => events.push(event));
  ui.confirmTool = approval ?? (async () => false);
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [], ...dependencies,
    executeLlmCall: async (messages, _stream, signal, options) => {
      const text = JSON.stringify(messages);
      const bot = /GIZMO BOT BOARD\\nYou are @(\w+)/.exec(text)?.[1] ?? null;
      const request = { bot, messages, text, signal, tools: options.tools?.map(tool => tool.function.name),
        chars: measureRequest(messages, options.mode === "native" ? options.tools : null).chars,
        cwd: workspaceDirectory(), conversation: workspaceConversation() };
      requests.push(request);
      return respond(request, requests.length);
    } });
  await agent.start();
  t.after(() => agent.quit());
  return { agent, requests, events };
}

test("a specialist invites two bots, one asks the other a question, and the lead gets their shared posts", async t => {
  const lead = make("Writing"), inbox = make("Inbox"), research = make("Research");
  for (const bot of [lead, inbox, research]) writeNotebook(bot.id, bot.name + " private note");
  const { agent, requests, events } = await setup(t, (_request, index) => answer([
    "Previous private reply", "Deadline is Tuesday.", "@Inbox can you check the time?", "It is noon.",
    "A combined answer.", "Ordinary reply.",
  ][index - 1] ?? "Unexpected call"));
  agent.featureAction("bindBotChat", lead.id);
  await agent.submit("Only the lead should see this.");
  const text = "Draft a response with @Inbox and @Research.";
  const board = invitedBots(text, lead.id, [inbox.id, research.id]);
  await agent.submit(text, { board });
  assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", "Research", "Inbox", null], JSON.stringify(events.slice(-5)));
  const [, first, second, third, last] = requests;
  assert.match(first.text, /Inbox private note/);
  assert.match(first.text, /Inbox own mission/);
  assert.match(first.text, /Draft a response/);
  assert.doesNotMatch(first.text, /Research private note/);
  assert.match(second.text, /Research private note/);
  assert.match(second.text, /Deadline is Tuesday/);
  assert.doesNotMatch(second.text, /Inbox private note/);
  assert.match(third.text, /check the time/);
  for (const req of [first, second, third]) {
    assert.doesNotMatch(req.text, /Writing private note|Writing own mission|Only the lead should see|Previous private reply/);
    assert.equal(req.conversation, null);
    assert.ok(req.tools.every(name => ["web_search", "web_fetch", "graph_status", "graph_request", "submit_report"].includes(name)));
  }
  assert.equal(first.cwd, board.members[0].directory);
  assert.equal(second.cwd, board.members[1].directory);
  assert.match(last.text, /It is noon/);
  assert.match(last.text, /Deadline is Tuesday/);
  assert.match(last.text, /Writing private note/);
  assert.doesNotMatch(last.text, /Inbox private note|Research private note/);
  assert.equal(agent.conversation.at(-1).content, "A combined answer.");
  assert.equal(pendingChat(inbox.id).length, 0);
  assert.equal(pendingChat(research.id).length, 0);
  assert.doesNotMatch(JSON.stringify(agent.conversation), /It is noon|Inbox private note|Research private note/);
  assert.equal(events.filter(e => e.type === "step-start").length, 3);
  await agent.submit("Another question.");
  assert.doesNotMatch(requests.at(-1).text, /It is noon|Deadline is Tuesday|BOT BOARD/);
  assert.equal(requests.at(-1).tools.includes("ask_bot"), false);
});

test("a group shares one message with each other member once and the lead combines their posts", async t => {
  const lead = make("Writing"), inbox = make("Inbox"), research = make("Research");
  make("Outside");
  const group = { id: "group-12345678", name: "Admin Team", botIds: [lead.id, inbox.id, research.id, "main"] };
  await createPreferences().set({ botGroups: [group] });
  const { agent, requests } = await setup(t, ({ bot }) => answer(bot ? bot + " checked." : "All checks done."));
  agent.featureAction("bindBotChat", lead.id);
  const text = "Check the quote with @Admin-Team, especially @Inbox and @Admin-Team.";
  const board = invitedBots(text, lead.id, ["main", inbox.id, research.id]);
  await agent.submit(text, { board });
  assert.deepEqual(requests.map(request => request.bot), ["Gizmo", "Inbox", "Research", null]);
  for (const request of requests.slice(0, -1)) {
    assert.ok(request.text.includes(text));
    assert.ok(requests.at(-1).text.includes(request.bot + " checked."));
  }
  assert.equal(agent.conversation.at(-1).content, "All checks done.");
});

test("all four specialists in a full group contribute and a fifth cannot be silently dropped", async t => {
  const bots = ["Inbox", "Research", "Calendar", "Writing"].map(make);
  const ids = bots.map(bot => bot.id);
  make("Extra");
  const group = { id: "group-12345678", name: "Admin Team", botIds: ids };
  await createPreferences().set({ botGroups: [group] });
  const text = "@Admin Team plan this week";
  assert.throws(() => invitedBots(text + " with @Extra", null, ids), /list changed/);
  const { agent, requests } = await setup(t, ({ bot }) => answer(bot ? "From " + bot : "Combined."));
  await agent.submit(text, { board: invitedBots(text, null, ids) });
  assert.deepEqual(requests.map(request => request.bot), [...bots.map(bot => bot.name), null]);
  for (const bot of bots) assert.ok(requests.at(-1).text.includes("From " + bot.name));
});

test("a group never authorizes a stale, partial or expanded recipient list", async () => {
  const a = make("Inbox").id, b = make("Research").id, c = make("Outside").id;
  const preferences = createPreferences();
  const setGroup = botIds => preferences.set({ botGroups: [{ id: "group-12345678", name: "Admin Team", botIds }] });
  const text = "Check with @Admin-Team";
  await setGroup([a, b]);
  assert.deepEqual(invitedBots(text, null, [a, b]).members.map(bot => bot.id), [a, b]);
  assert.deepEqual(invitedBots("Check with @Admin Team", null, [a, b]).members.map(bot => bot.id), [a, b]);
  for (const ids of [[a], [b, a], [a, c], [a, b, c], ["group-12345678"]]) {
    assert.throws(() => invitedBots(text, null, ids), /list changed/);
  }
  await setGroup([a, c]);
  assert.throws(() => invitedBots(text, null, [a, b]), /list changed/);
  await setGroup([a, "deadbeef"]);
  assert.throws(() => invitedBots(text, null, [a]), /list changed/);
  await setGroup(["main"]);
  assert.throws(() => invitedBots(text + " @Inbox", null, [a]), /list changed/);
  await preferences.set({ botGroups: [] });
  assert.throws(() => invitedBots(text, null, [a, b]), /list changed/);
});

for (const mode of ["native", "bridge"]) {
  test("@All reaches a full roster once and the lead combines long posts in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const [lead, ...bots] = Array.from({ length: MAX_BOTS }, (_, index) => make("Bot" + index));
    const members = ["main", ...bots.map(bot => bot.id)];
    const text = "@All check the plan with @Bot1 and @all. ".padEnd(mode === "bridge" ? 22_000 : 46_000, "a");
    const board = invitedBots(text, lead.id, members);
    const { agent, requests, events } = await setup(t, ({ bot }) =>
      answer(bot ? ("Checked by " + bot + ".").padEnd(1_600, "x") : "Combined."));
    agent.featureAction("bindBotChat", lead.id);
    await agent.submit(text, { board });
    assert.deepEqual(requests.map(request => request.bot), ["Gizmo", ...bots.map(bot => bot.name), null]);
    for (const request of requests.slice(0, -1)) {
      assert.ok(request.text.includes(text));
      assert.ok(requests.at(-1).text.includes("Checked by " + request.bot + "."));
    }
    assert.equal(events.filter(event => event.type === "step-finish" && event.detail?.length >= 1_600).length, MAX_BOTS);
    assert.equal(agent.conversation.at(-1).content, "Combined.");
  });

  test("@All measures the lead's actual " + mode + " request and makes room for everyone before sending", async t => {
    process.env.TOOL_MODE = mode;
    const bots = Array.from({ length: MAX_BOTS }, (_, i) => make("Bot" + i));
    const text = "@All check the plan.";
    const board = invitedBots(text, null, bots.map(bot => bot.id));
    const { agent, requests, events } = await setup(t, ({ bot }) =>
      answer(bot ? ("From " + bot + ".").padEnd(1_600, "x") : "Combined."));
    // The tool definitions differ by platform. Leave the same amount of
    // room for a board above the actual cost of an ordinary request.
    await agent.submit(text);
    const base = requests.pop().chars;
    await agent.submit("/new");
    saveConfig({ MAX_CONTEXT_CHARS: base + 3_800 });
    await agent.submit(text, { board });
    assert.equal(requests.length, MAX_BOTS + 1);
    const lead = requests.at(-1);
    assert.ok(lead.chars <= base + 3_800);
    assert.equal(lead.tools.includes("ask_bot"), false);
    for (const bot of bots) assert.ok(lead.text.includes("From " + bot.name + "."));
    assert.equal(agent.conversation.at(-1).content, "Combined.");

    await agent.submit("/new");
    requests.length = events.length = 0;
    saveConfig({ MAX_CONTEXT_CHARS: base + 500 });
    await agent.submit(text, { board });
    assert.equal(requests.length, 0);
    assert.equal(events.some(event => event.type === "step-start"), false);
    assert.ok(events.some(event => event.entry?.text.includes("No invitations were sent.")));
  });
}

test("a guest's oversized private brief stops the whole board before anyone receives the message", async t => {
  process.env.TOOL_MODE = "bridge";
  const first = make("Inbox"), last = make("Research");
  writeNotebook(last.id, '"'.repeat(8_000));
  const text = "@All review this.".padEnd(14_000, "x");
  const { agent, requests, events } = await setup(t, () => answer("Unexpected."));
  await agent.submit(text, { board: invitedBots(text, null, [first.id, last.id]) });
  assert.equal(requests.length, 0);
  assert.ok(events.some(event => event.entry?.text.includes("No invitations were sent.")));
});

test("a busy board keeps each addressed question intact and gives the lead every reply", async t => {
  const bots = Array.from({ length: MAX_BOTS }, (_, index) => make("Bot" + index));
  const text = "@All check the figures.";
  const seen = new Set();
  // Each guest but the first asks the previous one a long, heavily escaped
  // question. The lead uses the one remaining follow-up.
  const { agent, requests } = await setup(t, ({ bot }, round) => {
    if (!bot) return round === MAX_BOTS * 2
      ? calls(["ask_bot", { bot: "@" + bots.at(-1).name, question: "Check".padEnd(780, " ") + "the last entry?" }])
      : answer("Combined.");
    if (seen.has(bot)) return answer(("Reply by " + bot + ".").padEnd(1_600, "x"));
    seen.add(bot);
    const index = Number(bot.slice(3));
    const request = index ? "@Bot" + (index - 1) + " check " : "Start ";
    return answer(request.padEnd(1_580, '"') + "entry " + index + "?");
  });
  await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
  assert.equal(requests.length, MAX_BOTS * 2 + 2);
  for (const [index, bot] of bots.entries()) {
    const [first, reply] = requests.filter(request => request.bot === bot.name);
    assert.ok(first.text.includes(text));
    assert.ok(reply.text.includes(index === bots.length - 1 ? "the last entry?" : "entry " + (index + 1) + "?"));
    assert.ok(requests.at(-1).text.includes("Reply by " + bot.name + "."));
  }
  assert.equal(agent.conversation.at(-1).content, "Combined.");
});

test("an expired board gives the lead completed posts and names the outstanding checks", async t => {
  const bots = [make("Inbox"), make("Calendar")];
  const { agent, requests, events } = await setup(t, ({ bot }) => {
    if (bot) t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS);
    return answer(bot ? "The parcel shipped." : "Calendar is outstanding.");
  });
  const text = "@All please check.";
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
  assert.deepEqual(requests.map(request => request.bot), ["Inbox", null]);
  assert.match(requests[1].text, /The parcel shipped\./);
  assert.match(requests[1].text, /Outstanding: @Calendar/);
  assert.equal(requests[1].tools.includes("ask_bot"), false);
  assert.equal(events.findLast(event => event.type === "finished").outcome, "Partial");
});

test("only the built-in All group authorizes more than four recipients and the host requires the exact current list", async () => {
  const bots = ["Inbox", "Research", "Calendar", "Writing", "Sales"].map(make);
  const ids = bots.map(bot => bot.id);
  const text = "@All check the quote.";
  assert.deepEqual(invitedBots(text, null, ids).members.map(bot => bot.id), ids);
  for (const changed of [ids.slice(0, 4), ids.toReversed(), [...ids, "main"], [...ids, ids[0]]]) {
    assert.throws(() => invitedBots(text, null, changed), /list changed/);
  }
  const names = bots.map(bot => "@" + bot.name).join(" ");
  for (const message of [names, names + " `@All`", "/learn " + text]) {
    assert.throws(() => invitedBots(message, null, ids), /list changed/);
  }
  await createPreferences().set({ botGroups: [{ id: "group-12345678", name: "All", botIds: ids.slice(0, 4) }] });
  assert.throws(() => invitedBots("@All @Sales", null, ids), /list changed/);
  const everyone = "@All~everyone check the quote.";
  assert.deepEqual(invitedBots(everyone, null, ids).members.map(bot => bot.id), ids);
  make("Newcomer");
  assert.throws(() => invitedBots(everyone, null, ids), /list changed/);
});

test("the host refuses an ambiguous broadcast even with the full list of recipients", async () => {
  const ids = [make("All Stars"), make("Inbox")].map(bot => bot.id);
  assert.throws(() => invitedBots("@All Stars check in.", null, ids), /list changed/);
  assert.deepEqual(invitedBots("@All, Stars check in.", null, ids).members.map(bot => bot.id), ids);
  await createPreferences().set({ botGroups: [{ id: "group-12345678", name: "All Sales & Ops", botIds: [ids[1]] }] });
  assert.throws(() => invitedBots("@All Sales & Ops only.", null, ids), /list changed/);
  assert.throws(() => invitedBots("@All Sales & Ops’s notes", null, ids), /list changed/);
  assert.deepEqual(invitedBots("@All-Sales-Ops only.", null, [ids[1]]).members.map(bot => bot.id), [ids[1]]);
});

test("the ask_bot workflow alone cannot invite a bot or enable the board tool", async t => {
  make("Inbox");
  const { agent, requests } = await setup(t, () => answer("Choose Inbox with @ in a normal message."));
  await agent.submit("/skills run ask_bot Check the deadline with @Inbox");
  assert.deepEqual(requests.map(request => request.bot), [null]);
  assert.match(requests[0].text, /# Ask another bot/);
  assert.equal(requests[0].tools.includes("ask_bot"), false);
});

test("the lead can ask for one follow-up and cannot expand the board or loop", async t => {
  const inbox = make("Inbox");
  make("Secret");
  const { agent, requests } = await setup(t, (_request, index) => [
    answer("There was one change."),
    calls(["ask_bot", { bot: "@Secret", question: "Join?" }]),
    calls(["ask_bot", { bot: "@Inbox", question: "Which date?" }], ["ask_bot", { bot: "@Inbox", question: "Again?" }]),
    answer("Friday."),
    answer("The deadline moved to Friday."),
  ][index - 1] ?? answer("Unexpected"));
  const text = "Use ask_bot with @Inbox to check the deadline.";
  await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
  assert.deepEqual(requests.map(r => r.bot), ["Inbox", null, null, "Inbox", null]);
  assert.match(requests[1].text, /# Ask another bot/);
  assert.ok(requests[1].tools.includes("ask_bot"));
  const refused = JSON.parse(requests[2].messages.find(message => message.role === "tool").content);
  assert.equal(refused.not_executed, true);
  assert.match(refused.error, /ask_bot arguments.bot/);
  assert.match(requests[3].text, /Which date/);
  assert.doesNotMatch(requests[3].text, /@Secret|Again/);
  assert.match(requests[4].text, /Friday/);
  assert.match(requests[4].text, /Only invited bots/);
});

for (const mode of ["native", "bridge"]) {
  test("a corrected follow-up keeps the invited bot’s work under the call that ran in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const ask = (name, args) => mode === "native" ? calls([name, args]) : answer(`orion: ${name}(${JSON.stringify(args)})`);
    const inbox = make("Inbox");
    const { agent, requests, events } = await setup(t, (_request, index) => [
      answer("I will check."),
      ask("ask_bot", { bot: "@Inbox", question: " " }),
      ask("ask_bot", { bot: "@Inbox", question: "Are you signed in?" }),
      ask("graph_status", {}),
      answer("No account is connected."),
      answer("The inbox is offline."),
    ][index - 1] ?? answer("Unexpected"));
    const text = "Check with @Inbox";
    await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
    assert.deepEqual(requests.map(r => r.bot), ["Inbox", null, null, "Inbox", "Inbox", null]);
    const steps = events.filter(event => event.type === "step-start");
    const followUps = steps.filter(step => step.label.startsWith("Follow-up"));
    assert.equal(followUps.length, 2);
    const check = steps.find(step => step.agent);
    assert.equal(check?.parent, followUps[1].id, JSON.stringify(steps));
    assert.equal(followUps[1].speaker, inbox.id);
  });
}

test("a bot can ask Gizmo while its private history, files and queued browser hand-back stay with it", async t => {
  const writer = make("Writing");
  const { agent, requests } = await setup(t, request => answer(request.bot ? "Check the deadline." : "Got it."));
  agent.featureAction("bindBotChat", writer.id);
  const text = "Get @Gizmo to review this";
  await agent.submit("Private hand-back for Writing mentioning @Secret.\n" + text,
    { board: invitedBots(text, writer.id, ["main"]), plainText: true });
  assert.deepEqual(requests.map(request => request.bot), ["Gizmo", null]);
  assert.doesNotMatch(requests[0].text, /Private hand-back|@Secret/);
  assert.match(requests[1].text, /Private hand-back/);
  assert.equal(requests[1].cwd, process.cwd());
});

test("Stop cancels a collaborator without starting the next one or the lead", { timeout: 10000 }, async t => {
  const first = make("Inbox"), next = make("Research");
  const started = Promise.withResolvers();
  const { agent, requests, events } = await setup(t, ({ signal }) => {
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const text = "Ask @Inbox and @Research";
  const work = agent.submit(text, { board: invitedBots(text, null, [first.id, next.id]) });
  await started.promise;
  agent.cancel();
  await work;
  assert.deepEqual(requests.map(request => request.bot), ["Inbox"]);
  assert.ok(requests[0].signal.aborted);
  assert.equal(agent.busy, false);
  assert.equal(events.filter(e => e.type === "step-start").length, events.filter(e => e.type === "step-finish").length);
});

test("a correction retires outstanding invitations and discards the outdated post", { timeout: 10000 }, async t => {
  const first = make("Inbox"), next = make("Research");
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const { agent, requests } = await setup(t, ({ bot }) => {
    if (bot) { started.resolve(); return finish.promise; }
    return answer("I will use the new direction.");
  });
  const text = "Ask @Inbox and @Research";
  const work = agent.submit(text, { board: invitedBots(text, null, [first.id, next.id]) });
  await started.promise;
  await agent.submit("/update Reconsider, use the newer instructions.");
  finish.resolve(answer("Stale response 7723"));
  await work;
  assert.deepEqual(requests.map(request => request.bot), ["Inbox", null]);
  assert.match(requests[1].text, /newer instructions/);
  assert.doesNotMatch(requests[1].text, /Stale response 7723/);
  assert.equal(requests[1].tools.includes("ask_bot"), false);
});

test("a failed collaborator shares no raw error, and an uninvited mention cannot add a bot", async t => {
  const first = make("Inbox"), next = make("Research");
  make("Secret");
  const { agent, requests } = await setup(t, ({ bot }) => {
    if (bot === "Inbox") throw new Error("Raw provider details must stay out");
    return answer(bot ? "@Secret please look at this" : "Inbox could not finish.");
  });
  const text = "Ask @Inbox and @Research";
  await agent.submit(text, { board: invitedBots(text, null, [first.id, next.id]) });
  assert.deepEqual(requests.map(request => request.bot), ["Inbox", "Research", null]);
  for (const req of requests.slice(1)) {
    assert.match(req.text, /could not finish/);
    assert.doesNotMatch(req.text, /Raw provider details must stay out/);
  }
});

test("an invited bot cannot write mail or bring in another agent, even in auto mode", async t => {
  const inbox = make("Inbox");
  let approvals = 0;
  const { agent, requests } = await setup(t, (_request, index) => [
    calls(["graph_request", { path: "/me/messages", method: "POST", body: { subject: "Draft" } }]),
    calls(["delegate_task", { task: "Delegate once more" }]),
    answer("I could not save a draft."),
    answer("I will handle the draft."),
  ][index - 1] ?? answer("Unexpected"), { approval: async () => { approvals++; return false; } });
  assert.equal(agent.approvalMode, "auto");
  const text = "Ask @Inbox for a draft.";
  await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
  assert.deepEqual(requests.map(request => request.bot), ["Inbox", "Inbox", "Inbox", null]);
  assert.ok(requests[0].tools.includes("graph_request"));
  for (const req of requests.slice(1, 3)) {
    const refused = JSON.parse(req.messages.filter(message => message.role === "tool").at(-1).content);
    assert.equal(refused.not_executed, true);
  }
  assert.equal(approvals, 0);
});

for (const restricted of ["disabledTools", "requireApproval"]) {
  test("managed " + restricted + " for delegation applies to invitations too", async t => {
    const inbox = make("Inbox");
    let approvals = 0;
    const { agent, requests } = await setup(t, () => answer("No bot answered."), {
      machinePolicy: { managed: true, disabledTools: [], requireApproval: [], [restricted]: ["delegate_task"] },
      approval: async () => { approvals++; return false; },
    });
    const text = "Ask @Inbox";
    await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
    assert.deepEqual(requests.map(request => request.bot), [null]);
    assert.match(requests[0].text, /No invitations were sent/);
    assert.equal(requests[0].tools.includes("ask_bot"), false);
    assert.equal(approvals, restricted === "requireApproval" ? 1 : 0);
  });
}
