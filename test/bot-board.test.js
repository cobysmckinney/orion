// Invitations run real frames of the engine against scripted replies, in a
// throwaway home. Never touch a live account, browser profile or provider.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";
import { oldRoles } from "./helpers/legacy-roles.js";
import { MAX_BOTS } from "../src/bot-tasks.js";

const { workspace } = agentFixture("bot-board");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { saveConfig } = await import("../src/config.js");
const { createAgent } = await import("../src/agent.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { invitedBots, botChatDirectory } = await import("../src/desktop/bots-data.js");
const { createPreferences } = await import("../src/desktop/preferences.js");
const { DEFAULT_REQUEST_DEADLINE_MS } = await import("../src/settings-registry.js");
const { finishReply } = await import("../src/api.js");
const { createBot, updateBot, writeNotebook, pendingChat } = await import("../src/bots.js");
const { storeAttachmentFromBytes } = await import("../src/attachments.js");
const { addApprovalRule, decideApproval, loadApprovalRules, readApprovalRules, removeApprovalRule } = await import("../src/approvals.js");
const { loadSession, saveSession } = await import("../src/sessions.js");
const { isReplyRole } = await import("../src/ui-roles.js");
const { measureRequest } = await import("../src/context.js");
const { SUBMIT_REPORT_DEFINITION } = await import("../src/subagents/report.js");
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
const teamTask = (sender, recipient) => ({ exchanges: [{ sender, recipient, partial: false, followUp: false }] });
const allowInvitations = { tool: "ask_bot", operation: "invite", decision: "allow" };
const callTool = (mode, name, args) => mode === "native" ? calls([name, args]) : answer(`orion: ${name}(${JSON.stringify(args)})`);

function contextLimit(limit, extra = "") {
  const config = baseConfig.replace("TOOL_MODE=native", "TOOL_MODE=" + process.env.TOOL_MODE);
  writeFileSync(CONFIG_PATH, config + "MAX_CONTEXT_CHARS=" + limit + "\n" + extra);
}

async function setup(t, respond, { approval, ...dependencies } = {}) {
  const requests = [], events = [];
  const ui = createDesktopUI(event => events.push(event));
  ui.confirmTool = approval ?? (async () => false);
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [], ...dependencies,
    executeLlmCall: async (messages, stream, signal, options) => {
      const text = JSON.stringify(messages);
      const bot = /GIZMO BOT BOARD\\nYou are @(\w+)/.exec(text)?.[1] ?? null;
      const request = { bot, messages, text, signal, stream, chars: measureRequest(messages, options.mode === "native" ? options.tools : null).chars,
        tools: options.tools?.map(tool => tool.function.name), definitions: options.tools, toolChoice: options.toolChoice,
        cwd: workspaceDirectory(), conversation: workspaceConversation() };
      requests.push(request);
      return respond(request, requests.length);
    } });
  await agent.start();
  t.after(() => agent.quit());
  return { agent, requests, events };
}

for (const mode of ["off", "suggest", "auto"]) {
  test(`a former All bots installation does no idle work after solo, shared and broadcast jobs with learning ${mode}`, async t => {
    const inbox = make("Inbox"), research = make("Research");
    saveConfig({ LEARNING: mode, LEARNING_MIN_TOOL_CALLS: "30", LEARNING_CURATE_WEEKLY: "false" });
    const { path, data } = oldRoles(CONFIG_DIR, [[inbox.id, "main"], [research.id, inbox.id]]);
    const counter = join(CONFIG_DIR, "learning", "state.json");
    const offers = [];
    const { agent, requests } = await setup(t, (_request, index) => [
      answer("A confidential post."),
      calls(["ask_bot", { bot: "@Inbox", question: "Which deadline?" }]),
      answer("A confidential date."), answer("The private answer."),
    ][index - 1] ?? answer("Done."), { chatId: "chat-000000000001", teamChats: { offer: task => offers.push(task) } });
    const text = "Check the sensitive request with @Inbox";
    await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
    assert.deepEqual(requests.map(req => req.bot), ["Inbox", null, "Inbox", null]);
    await agent.submit("A private solo task.");
    const all = "Compare notes with @All";
    await agent.submit(all, { board: invitedBots(all, null, botChatDirectory.invitationOptions(all, null).candidates.map(bot => bot.id)) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 8);
    assert.deepEqual(offers, []);
    for (const req of requests) assert.doesNotMatch(req.text, /Past teamwork suggestions|weigh options and trade-offs|speaking to @|Proposal from @/);
    assert.equal(readFileSync(path, "utf8"), JSON.stringify(data));
    assert.equal(existsSync(counter), false);
  });
}

test("a declined mid-task invitation produces no contribution or idle work", async t => {
  const guest = make("Calendar"), declined = make("Inbox");
  const offers = [];
  const { agent, requests } = await setup(t, (_request, index) => answer([
    "@Calendar, what time is free?", "@Inbox, can you check?", "Only Calendar replied.",
  ][index - 1]), {
    chatId: "chat-000000000001",
    teamChats: { offer: job => offers.push(job.board) },
    approval: async tool => tool.args.bot === "@Calendar",
  });
  const text = "Check the time.";
  const board = botChatDirectory.invitationOptions(text, null);
  await agent.submit(text, { board });
  assert.deepEqual(requests.map(r => r.bot), [null, "Calendar", null]);
  assert.deepEqual(offers, []);
  assert.deepEqual(agent.botHandoff?.members.map(member => member.id) ?? [], []);
  assert.ok(!requests.some(request => request.bot === declined.name));
  assert.equal(requests.filter(request => request.bot === guest.name).length, 1);
});

for (const flag of ["headless", "readOnly"]) {
  test(flag + " requests cannot queue introductions", async t => {
    let offered = false;
    const { agent } = await setup(t, () => answer("Done."), {
      chatId: "chat-000000000001", [flag]: true, teamChats: { offer: () => { offered = true; } },
    });
    await agent.submit("Check the calendar.");
    assert.equal(offered, false);
  });
}

for (const mode of ["native", "bridge"]) {
  test("an unnamed role match is offered before tools, without exposing private instructions in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const lead = make("Planning");
    createBot({ name: "Fern", mission: "Manage calendar appointments and room bookings." });
    const specialist = createBot({ name: "Maple", mission: "Check supplier invoices and payment terms. Private route F71." });
    writeNotebook(specialist.id, "The payment term is 46 days.");
    const text = "What are the payment terms for the Northstar supplier invoice?";
    const approvals = [];
    const { agent, requests } = await setup(t, ({ bot, text: prompt }) => {
      if (bot) return answer("46 days.");
      if (prompt.includes("46 days.")) return answer("Payment is due in 46 days.");
      const match = /Likely specialist[^:]*: (@[\w-]+)/.exec(prompt);
      return answer(match ? match[1] + ", what are the payment terms?" : "I don't know.");
    }, { approval: async tool => { approvals.push(tool); return true; } });
    agent.featureAction("bindBotChat", lead.id);
    await agent.submit(text, { board: botChatDirectory.invitationOptions(text, lead.id) });
    assert.deepEqual(approvals.map(tool => tool.args.bot), ["@Maple"]);
    assert.match(approvals[0].effect.what, /Matched “payment”, “terms”, “supplier” in your message/);
    assert.doesNotMatch(JSON.stringify(approvals), /F71|46 days|room bookings/);
    assert.deepEqual(requests.map(r => r.bot), [null, "Maple", null]);
    assert.match(requests[0].text, /Answer routine questions directly.*only when their expertise/);
    assert.match(requests[0].text, /@Maple \(matches payment, terms, supplier\)/);
    assert.doesNotMatch(requests[0].text, /before doing it yourself or calling tools/);
    assert.match(requests[0].text, /past result.*saved report first.*read_scheduled_result.*bot_get/);
    assert.doesNotMatch(requests[0].text, /Private route|F71|46 days|room bookings/);
    assert.match(requests[1].text, /Private route F71.*46 days/);
    assert.doesNotMatch(requests[1].text, /Planning own mission|room bookings/);
    assert.doesNotMatch(requests[2].text, /Likely specialist|Private route|F71/);
    assert.deepEqual(agent.conversation.map(m => m.content), [text, "Payment is due in 46 days."]);
  });
}

test("a selected guest gets the same advice for complementary work, and a refusal ends the suggestion", async t => {
  const writer = make("Writer");
  const specialist = createBot({ name: "Cedar", mission: "Track package shipments and delivery schedules for our warehouse." });
  writeNotebook(specialist.id, "Warehouse private note.");
  make("Other");
  const text = "@Writer, draft an update on the package shipment and delivery schedule.";
  const prompts = [];
  const { agent, requests } = await setup(t, ({ bot }) => answer(bot ? "@Cedar, when is delivery?" : "The delivery date is unconfirmed."), {
    approval: async tool => { prompts.push(tool.args.bot); return false; },
  });
  await agent.submit(text, { board: invitedBots(text, null, [writer.id]) });
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null]);
  assert.deepEqual(prompts, ["@Cedar"]);
  assert.match(requests[0].text, /Likely specialist[^:]*: @Cedar/);
  assert.doesNotMatch(requests[0].text, /our warehouse|Warehouse private note/);
  assert.match(requests[1].text, /declined the invitation to @Cedar/);
  assert.doesNotMatch(requests[1].text, /Likely specialist|Warehouse private note/);
});

test("the lead can still ask Gizmo by name without treating the general assistant as a specialist", async t => {
  const lead = make("Inbox");
  const text = "Review unread mail.";
  const board = botChatDirectory.invitationOptions(text, lead.id);
  const match = t.mock.method(board, "specialists");
  const { agent, requests } = await setup(t, () => answer("No new mail."));
  agent.featureAction("bindBotChat", lead.id);
  await agent.submit(text, { board });
  assert.equal(match.mock.callCount(), 0);
  assert.match(requests[0].text, /Available to invite: @Gizmo/);
  assert.doesNotMatch(requests[0].text, /ask the most relevant specialist/);
});

test("a task correction during local matching retires the suggestion before any bot can act", { timeout: 10000 }, async t => {
  const guest = make("Calendar");
  const text = "Check my calendar.";
  const board = botChatDirectory.invitationOptions(text, null);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  t.mock.method(board, "specialists", async () => { started.resolve(); return finish.promise; });
  const { agent, requests } = await setup(t, () => answer("Changed course."));
  const work = agent.submit(text, { board });
  await started.promise;
  await agent.submit("/update Only tell me the day.");
  finish.resolve([{ id: guest.id, topics: ["calendar"] }]);
  await work;
  assert.equal(requests.length, 1);
  assert.match(requests[0].text, /Only tell me the day/);
  assert.doesNotMatch(requests[0].text, /Likely specialist|Available to invite/);
});

test("a specialist invites two bots, one asks the other a question, and the lead gets their shared posts", async t => {
  const lead = createBot({ name: "Writing", mission: "Writing own mission", specialty: "Editing reports" });
  const inbox = make("Inbox");
  const { suggestSpecialty } = await import("../src/bot-specialty.js");
  await suggestSpecialty(inbox, async () => answer('{"specific":true,"specialty":"Email and inbox management"}'));
  const research = createBot({ name: "Research", mission: "Research own mission", specialty: "Checking sources" });
  createBot({ name: "Buyer", mission: "Private sourcing plan", specialty: "Comparing bids" });
  for (const bot of [lead, inbox, research]) writeNotebook(bot.id, bot.name + " private note");
  const { agent, requests, events } = await setup(t, (_request, index) => answer([
    "Previous private reply", "Deadline is Tuesday.", "@Inbox can you check the time?", "It is noon.",
    "Research finished with the time.", "A combined answer.", "Ordinary reply.",
  ][index - 1] ?? "Unexpected call"));
  agent.featureAction("bindBotChat", lead.id);
  await agent.submit("Only the lead should see this.");
  const text = "Draft a response with @Inbox and @Research.";
  const board = invitedBots(text, lead.id, [inbox.id, research.id]);
  await agent.submit(text, { board });
  assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", "Research", "Inbox", "Research", null], JSON.stringify(events.slice(-5)));
  const [, first, second, third, finish, last] = requests;
  assert.match(first.text, /Inbox private note/);
  assert.match(first.text, /Inbox own mission/);
  assert.match(first.text, /Draft a response/);
  assert.doesNotMatch(first.text, /Research private note/);
  assert.match(second.text, /Research private note/);
  assert.match(second.text, /Deadline is Tuesday/);
  assert.doesNotMatch(second.text, /Inbox private note/);
  assert.match(third.text, /check the time/);
  assert.match(finish.text, /It is noon/);
  assert.match(last.text, /Research finished with the time/);
  for (const req of [first, second, third, finish]) {
    assert.match(req.text, /@Writing.*Editing reports/);
    assert.match(req.text, /@Inbox.*Email and inbox management/);
    assert.match(req.text, /@Research.*Checking sources/);
    // Another bot can be proposed by handle on a first post. Its label
    // is for the lead's roster and its mission stays private.
    assert.doesNotMatch(req.text, /Comparing bids|Private sourcing plan/);
    if (req === first || req === second) assert.match(req.text, /Available to invite: [^"]*@Buyer/);
    else assert.doesNotMatch(req.text, /Buyer/);
    assert.doesNotMatch(req.text, /Writing private note|Writing own mission|Only the lead should see|Previous private reply/);
    assert.equal(req.conversation, null);
    assert.ok(req.tools.every(name => ["web_search", "web_fetch", "graph_status", "graph_request", "submit_report"].includes(name)));
  }
  assert.equal(first.cwd, board.members[0].directory);
  assert.equal(second.cwd, board.members[1].directory);
  assert.doesNotMatch(second.text, /Inbox own mission/);
  assert.match(last.text, /It is noon/);
  assert.match(last.text, /Deadline is Tuesday/);
  assert.match(last.text, /Writing private note/);
  assert.doesNotMatch(last.text, /Inbox private note|Research private note/);
  assert.equal(agent.conversation.at(-1).content, "A combined answer.");
  assert.equal(pendingChat(inbox.id).length, 0);
  assert.equal(pendingChat(research.id).length, 0);
  assert.doesNotMatch(JSON.stringify(agent.conversation), /It is noon|Inbox private note|Research private note/);
  assert.equal(events.filter(e => e.type === "step-start").length, 4);
  await agent.submit("Another question.");
  assert.doesNotMatch(requests.at(-1).text, /It is noon|Deadline is Tuesday|BOT BOARD/);
  assert.equal(requests.at(-1).tools.includes("ask_bot"), false);
});

test("a guest can invite a new bot with a leading @ and the lead can follow up with it", async t => {
  const writer = make("Writing"), inbox = make("Inbox"), calendar = make("Calendar");
  for (const bot of [writer, inbox, calendar]) writeNotebook(bot.id, bot.name + " private note");
  const approvals = [];
  const { agent, requests, events } = await setup(t, (_request, index) => [
    answer("Previous private answer."),
    answer("@calendar, can you check the time? The email says Tuesday."),
    answer("Tuesday at noon."),
    answer("That agrees with the email."),
    calls(["ask_bot", { bot: "@Calendar", question: "Which time zone?" }]),
    answer("Pacific time."),
    answer("Tuesday at noon Pacific."),
  ][index - 1] ?? answer("Unexpected"), {
    approval: async (tool, options) => { approvals.push({ tool, options }); return true; },
  });
  agent.featureAction("bindBotChat", writer.id);
  await agent.submit("Private history.");
  const text = "When is the event, @Inbox?";
  const board = invitedBots(text, writer.id, [inbox.id]);
  const file = storeAttachmentFromBytes("private-agenda.txt", Buffer.from("private agenda"));
  await agent.submit("Private browser note.\n" + text, { board, plainText: true, attachments: [file] });
  assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", "Calendar", "Inbox", null, "Calendar", null]);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].options.allowAlways, true);
  assert.deepEqual(readApprovalRules().rules, [], "Allow once leaves no invitation permission");
  assert.match(approvals[0].tool.effect.what, /@Inbox.*@Calendar/);
  assert.match(approvals[0].tool.approval_text, /can you check the time/);
  assert.match(requests[1].text, /@Calendar/);
  assert.doesNotMatch(requests[1].text, /Calendar private note|Calendar own mission/);
  for (const request of [requests[2], requests[5]]) {
    assert.ok(request.text.includes(text));
    assert.match(request.text, /The email says Tuesday/);
    assert.match(request.text, /Calendar private note/);
    assert.match(request.text, /Calendar own mission/);
    assert.doesNotMatch(request.text, /Private browser note|Private history|Previous private answer|Inbox private note|Writing private note|private-agenda/);
    assert.equal(request.conversation, null);
    assert.ok(!request.tools.includes("ask_bot") && !request.tools.includes("delegate_task"));
  }
  assert.match(requests[3].text, /Tuesday at noon/);
  assert.doesNotMatch(requests[3].text, /private-agenda/);
  assert.match(requests[4].text, /private-agenda/);
  assert.match(requests[5].text, /Which time zone/);
  assert.match(requests[6].text, /Pacific time/);
  assert.deepEqual(events.filter(e => e.type === "step-start").map(e => e.speaker), [inbox.id, calendar.id, inbox.id, calendar.id]);
  assert.deepEqual(board.members.map(bot => bot.id), [inbox.id], "the original invitation list is unchanged");
});

test("new guests join after the selected bots, share the four places and cannot start an endless exchange", async t => {
  const [inbox, editor] = ["Inbox", "Editor", "Calendar", "Research", "Extra"].map(make);
  const asked = [];
  const { agent, requests } = await setup(t, (_request, index) => answer([
    "@Calendar, please check the date with @Extra.",
    "@Calendar, check this too.",
    "@Research, is the date public?",
    "@Inbox, is this the right event?",
    "@Extra, join from my follow-up.",
    "Research is finished.",
    "Calendar is finished.",
    "Editor is finished.",
    "Here is the answer.",
  ][index - 1] ?? "Unexpected"), { approval: async tool => { asked.push(tool.args.bot); return true; } });
  const text = "Check with @Inbox and @Editor";
  await agent.submit(text, { board: invitedBots(text, null, [inbox.id, editor.id]) });
  assert.deepEqual(asked, ["@Calendar", "@Research"]);
  assert.deepEqual(requests.map(r => r.bot), ["Inbox", "Editor", "Calendar", "Research", "Inbox", "Research", "Calendar", "Editor", null]);
  assert.match(requests[2].text, /check this too/);
  assert.doesNotMatch(requests[3].text, /Available to invite/);
  assert.match(requests[4].text, /last post/);
  assert.match(requests[6].text, /Research is finished/);
  assert.match(requests[7].text, /Calendar is finished/);
  assert.match(requests.at(-1).text, /Available for one follow-up via ask_bot: none/);
  assert.ok(!requests.at(-1).tools.includes("ask_bot"));
});

test("a declined bot never gets a turn or a second prompt, even if addressed again", async t => {
  const inbox = make("Inbox");
  make("Calendar");
  const text = "Check the date with @Inbox";
  const board = invitedBots(text, null, [inbox.id]);
  const load = t.mock.method(board, "approvedMember");
  let prompts = 0;
  const { agent, requests } = await setup(t, () => answer("@Calendar, any openings?"), {
    approval: async () => { prompts++; return false; },
  });
  await agent.submit(text, { board });
  assert.equal(prompts, 1);
  assert.equal(load.mock.callCount(), 0);
  assert.deepEqual(requests.map(r => r.bot), ["Inbox", null]);
  assert.match(requests.at(-1).text, /declined the invitation to @Calendar/);
  assert.doesNotMatch(requests.at(-1).text, /Available to invite: @Calendar/);
});

test("approving an invitation cannot pass it to a replacement bot with the same handle", async t => {
  const guest = make("Calendar");
  const text = "Can anyone check Tuesday?";
  const { agent, requests } = await setup(t, (_request, index) => answer(index === 1 ? "@Calendar, please check." : "I couldn't check."), {
    approval: async () => {
      updateBot(guest.id, { name: "Renamed" });
      make("Calendar");
      return true;
    },
  });
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.deepEqual(requests.map(r => r.bot), [null, null]);
  assert.match(requests[1].text, /@Calendar is no longer available/);
  assert.ok(!requests[1].tools.includes("ask_bot"));
});

test("only the leading address of a first post can invite a bot, never an example, a group or a follow-up", async t => {
  const inbox = make("Inbox"), calendar = make("Calendar");
  await createPreferences().set({ botGroups: [{ id: "group-12345678", name: "Team", botIds: [calendar.id] }] });
  let prompts = 0;
  const posts = ["I asked @Calendar.", "> @Calendar", "\\@Calendar", "`@Calendar`", "@Calendar.com", "@Unknown @Calendar",
    "@Calendar", "@Calendar,", "@Calendar: …", "@Calendar and @Gizmo", "“@Calendar, can you help?”",
    "@Team", "@All", "@All~everyone", "@Inbox", "@Gizmo", "@Calendar, will you join?"];
  const { agent, requests } = await setup(t, ({ bot, text }) => {
    if (bot) return answer(posts.shift() ?? "Unexpected.");
    if (posts.length === 1 && !text.includes("Which day?")) return calls(["ask_bot", { bot: "@Inbox", question: "Which day?" }]);
    return answer("Done.");
  }, { approval: async () => { prompts++; return true; } });
  const text = "Consult @Inbox";
  for (let count = posts.length - 1; count > 0; count--) {
    await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
  }
  assert.equal(posts.length, 0);
  assert.equal(prompts, 0);
  assert.ok(requests.every(r => r.bot !== "Calendar" && r.bot !== "Gizmo"));
});

for (const mode of ["native", "bridge"]) {
  test("a lead can answer with a handle or quoted example without inviting a bot in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const writer = make("Writer");
    make("Calendar");
    const prompts = [], replies = [];
    const { agent, requests, events } = await setup(t, ({ stream }) => {
      const reply = replies.shift() ?? "Unexpected.";
      stream(reply.slice(0, 3));
      stream(reply.slice(3));
      return answer(reply);
    }, {
      approval: async tool => { prompts.push(tool.args); return true; },
    });
    const ask = text => agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
    for (const literal of ["@Writer", "@Writer,", "@Writer:  …?!", "@Writer, @Calendar", "@Writer and @Calendar",
      "@Writer OR @Calendar?", "@Writer and/or @Calendar", "@Writer plus @Calendar", "@Writer, @Calendar, and @Gizmo.",
      "“@Writer, can you help?”", "> @Writer, can you help?", "`@Writer, can you help?`"]) {
      const start = requests.length, before = events.length;
      replies.push(literal);
      await ask("Give me only the writing bot's handle or an example.");
      assert.deepEqual(requests.slice(start).map(r => r.bot), [null], literal);
      assert.equal(prompts.length, 0, literal);
      assert.equal(agent.conversation.at(-1).content, literal);
      const visible = events.slice(before).filter(event => event.type === "append").map(event => event.text).join("");
      assert.equal(visible, literal);
    }
    const start = requests.length;
    replies.push("@Writer, can you help?", "Yes.", "Writer can help.");
    await ask("Ask the writing bot for help.");
    assert.deepEqual(prompts, [{ bot: "@Writer", question: "@Writer, can you help?" }]);
    assert.deepEqual(requests.slice(start).map(r => r.bot), [null, "Writer", null]);
    assert.equal(agent.conversation.at(-1).content, "Writer can help.");
    // A user's own composer mention still chooses a guest.
    replies.push("Yes.", "Writer is here.");
    await agent.submit("@Writer", { board: invitedBots("@Writer", null, [writer.id]) });
    assert.deepEqual(requests.slice(start + 3).map(r => r.bot), ["Writer", null]);
    assert.equal(prompts.length, 1);
  });

  test("Always allow needs a request beyond a list of handles in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    make("Writer");
    make("Calendar");
    addApprovalRule(allowInvitations);
    const list = "@Writer and @Calendar";
    const question = "@Writer and @Calendar, can you check Friday?";
    const replies = [list, question, "Friday is free.", "Yes, Friday works."];
    const prompts = [];
    const { agent, requests } = await setup(t, () => answer(replies.shift() ?? "Unexpected."), {
      approval: async tool => { prompts.push(tool.args); return true; },
    });
    const ask = text => agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
    await ask("Which bots could help? Give me just their handles.");
    assert.deepEqual(requests.map(r => r.bot), [null]);
    assert.equal(agent.conversation.at(-1).content, list);
    await ask("Ask them to check Friday.");
    assert.deepEqual(requests.map(r => r.bot), [null, null, "Writer", null]);
    assert.ok(requests[2].text.includes(question));
    assert.equal(agent.conversation.at(-1).content, "Yes, Friday works.");
    assert.deepEqual(prompts, []);
  });

  for (const post of ["@Calendar,", "@Calendar and @Inbox"]) {
    test("a guest answering with " + post + " leaves Calendar's follow-up for the lead in " + mode, async t => {
      process.env.TOOL_MODE = mode;
      const calendar = make("Calendar"), inbox = make("Inbox");
      let asked = false;
      const { agent, requests } = await setup(t, ({ bot }) => {
        if (bot === "Calendar") return answer(asked ? "Friday." : "One day is free.");
        if (bot === "Inbox") return answer(post);
        if (asked) return answer("Friday is free.");
        asked = true;
        return callTool(mode, "ask_bot", { bot: "@Calendar", question: "Which day?" });
      });
      const text = "Check the invitation with @Calendar and @Inbox.";
      await agent.submit(text, { board: invitedBots(text, null, [calendar.id, inbox.id]) });
      assert.deepEqual(requests.map(r => r.bot), ["Calendar", "Inbox", null, "Calendar", null]);
      assert.match(requests[2].text, /Available for one follow-up via ask_bot: @Calendar, @Inbox/);
      assert.match(requests[3].text, /Which day\?/);
      assert.equal(agent.botHandoff.members.find(member => member.id === inbox.id).work, post);
    });
  }
}

test("the bridge lead can invite Gizmo and its guest can ask one peer for help", async t => {
  process.env.TOOL_MODE = "bridge";
  const lead = make("Writing");
  make("Inbox");
  const text = "Review the quote.";
  const asked = [];
  const { agent, requests } = await setup(t, (_request, index) => answer([
    "@Gizmo, can you help?", "@Inbox, what is the price?", "It is $4.", "Confirmed the quote.", "The quote is $4.",
  ][index - 1] ?? "Unexpected"), { approval: async tool => { asked.push(tool.args.bot); return true; } });
  agent.featureAction("bindBotChat", lead.id);
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, lead.id) });
  assert.deepEqual(asked, ["@Gizmo", "@Inbox"]);
  assert.deepEqual(requests.map(r => r.bot), [null, "Gizmo", "Inbox", "Gizmo", null]);
  assert.match(requests.at(-1).text, /It is \$4/);
  assert.deepEqual(agent.conversation.map(item => item.content), [text, "The quote is $4."]);
});

test("Always allow covers nested invitations and later chats until the rule is removed", async t => {
  make("Inbox");
  make("Calendar");
  const prompts = [];
  const approval = async (tool, options) => {
    prompts.push(tool.args.bot);
    assert.equal(options.allowAlways, true);
    assert.match(options.alwaysScope, /bot invitations in every desktop chat/);
    return prompts.length === 1 ? "always" : false;
  };
  const text = "When is the workshop?";
  const board = () => botChatDirectory.invitationOptions(text, null);
  // A specialist may have only a partial answer and need a second guest.
  // The invitation itself succeeded as soon as its post reached the board.
  const first = await setup(t, (_r, i) => [
    answer("@Inbox, please check the private invite."),
    calls(["submit_report", { status: "partial", summary: "@Calendar, can you confirm the time?" }]),
    answer("Tuesday at noon."), answer("The workshop invite is confirmed for Tuesday at noon."), answer("It’s Tuesday at noon."),
  ][i - 1], { approval });
  await first.agent.submit(text, { board: board() });
  assert.deepEqual(first.requests.map(r => r.bot), [null, "Inbox", "Calendar", "Inbox", null]);
  assert.match(first.requests[3].text, /Tuesday at noon/);
  assert.match(first.requests[4].text, /The workshop invite is confirmed/);
  const notice = first.events.findIndex(e => e.type === "message" && /Automatic bot invitations/.test(e.entry.text));
  assert.ok(notice > first.events.findIndex(e => e.type === "finished"), "the permission notice follows the complete reply");
  assert.deepEqual(prompts, ["@Inbox"]);
  const { rules, details } = readApprovalRules();
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0], { ...allowInvitations, note: rules[0].note });
  assert.match(rules[0].note, /^From an approval, \d{4}-\d\d-\d\d$/);
  for (const name of ["ask_bot", "delegate_task", "bot_run"]) {
    const decision = decideApproval({ name, args: { bot: "@Inbox" } }, { rules: loadApprovalRules().rules, confirmTools: true });
    assert.equal(decision.decision, "ask", name);
  }

  make("Travel");
  const second = await setup(t, (_r, i) => answer([
    "@Travel, where is it?", "Room 12.", "It’s in Room 12.", "@Inbox, check again.", "No update.",
  ][i - 1]), { approval });
  await second.agent.submit(text, { board: board() });
  assert.deepEqual(second.requests.map(r => r.bot), [null, "Travel", null]);
  assert.deepEqual(prompts, ["@Inbox"]);
  removeApprovalRule(0, details[0].id);
  await second.agent.submit("Any changes?", { board: botChatDirectory.invitationOptions("Any changes?", null) });
  assert.deepEqual(prompts, ["@Inbox", "@Inbox"]);
  assert.deepEqual(second.requests.slice(3).map(r => r.bot), [null, null]);
});

test("broad allowances do not opt the user into sharing a message with new guests", async t => {
  make("Inbox");
  for (const tool of ["*", "delegate_task", "ask_bot"]) addApprovalRule({ tool, decision: "allow" });
  addApprovalRule({ tool: "*", operation: "invite", decision: "allow" });
  let prompts = 0;
  const { agent, requests } = await setup(t, () => answer("@Inbox, please help."), {
    approval: async () => { prompts++; return false; },
  });
  const text = "Review the quote.";
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.equal(prompts, 1);
  assert.deepEqual(requests.map(r => r.bot), [null, null]);
});

for (const tool of ["ask_bot", "delegate_task"]) {
  for (const managed of [false, true]) {
    test(`${managed ? "managed review" : "an Ask rule"} for ${tool} overrides saved invitations`, async t => {
      make("Inbox");
      addApprovalRule(allowInvitations);
      if (!managed) addApprovalRule({ tool, decision: "ask" });
      const approvals = [];
      const { agent, requests } = await setup(t, () => answer("@Inbox, please help."), {
        machinePolicy: { managed, disabledTools: [], requireApproval: managed ? [tool] : [] },
        approval: async (request, options) => { approvals.push({ request, options }); return "always"; },
      });
      const text = "Review the quote.";
      await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].options.allowAlways, false);
      assert.equal(approvals[0].request.reviewRequired, true);
      assert.deepEqual(requests.map(r => r.bot), [null, null], "a forged Always cannot approve a mandatory prompt");
    });
  }
}

test("an approval rule changed during a guest reply cannot be overwritten by Always allow", async t => {
  make("Inbox");
  make("Calendar");
  const block = { tool: "ask_bot", operation: "invite", decision: "deny" };
  const { agent, requests, events } = await setup(t, ({ bot }, i) => {
    if (bot === "Inbox") addApprovalRule(block);
    return answer(["@Inbox, check the date.", "@Calendar, what time?", "No confirmation."][i - 1]);
  }, { approval: async () => "always" });
  const text = "Review the date.";
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", null]);
  assert.deepEqual(readApprovalRules().rules, [block]);
  assert.match(requests.at(-1).text, /rules blocked the invitation to @Calendar/);
  assert.ok(events.some(event => event.type === "message" && /approval rules changed during the invitation/.test(event.entry.text)));
});

test("a guest that cannot finish never creates a standing permission", async t => {
  make("Inbox");
  const { agent, requests, events } = await setup(t, ({ bot }, i) => {
    if (bot) throw new Error("Guest unavailable");
    return answer(i === 1 ? "@Inbox, check the date." : "No confirmation.");
  }, { approval: async () => "always" });
  const text = "Review the date.";
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", null]);
  assert.deepEqual(readApprovalRules().rules, []);
  assert.ok(events.some(event => event.type === "message" && /guest didn’t post a reply/.test(event.entry.text)));
});

test("another chat enabling invitations while the guest replies keeps its rule and reports the effective permission", async t => {
  make("Inbox");
  const existing = { ...allowInvitations, note: "Saved in another chat" };
  const { agent, events } = await setup(t, ({ bot }, i) => {
    if (bot) addApprovalRule(existing);
    return answer(i === 1 ? "@Inbox, when is the event?" : "Tuesday.");
  }, { approval: async () => "always" });
  const text = "Review the date.";
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.deepEqual(readApprovalRules().rules, [existing]);
  assert.ok(events.some(event => event.type === "message" && /Automatic bot invitations are on/.test(event.entry.text)));
});

test("a correction during the guest reply explains why Always allow was not saved", { timeout: 10000 }, async t => {
  make("Inbox");
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const { agent, events } = await setup(t, ({ bot }, i) => {
    if (bot) { started.resolve(); return finish.promise; }
    return answer(i === 1 ? "@Inbox, when is the event?" : "Updated.");
  }, { approval: async () => "always" });
  const text = "Review the date.";
  const work = agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  await started.promise;
  await agent.submit("/update Use the new plan instead.");
  finish.resolve(answer("Tuesday."));
  await work;
  assert.deepEqual(readApprovalRules().rules, []);
  assert.ok(events.some(event => event.type === "message" && /didn’t save.*The request changed/.test(event.entry.text)));
});

test("automatic invitations still check identity and respect a block added after the lead starts", async t => {
  const inbox = make("Inbox");
  make("Calendar");
  addApprovalRule(allowInvitations);
  const { agent, requests } = await setup(t, (_r, i) => {
    if (i === 1) { updateBot(inbox.id, { name: "Renamed" }); make("Inbox"); }
    if (i === 2) addApprovalRule({ tool: "delegate_task", decision: "deny" });
    return answer(["@Inbox, check the date.", "@Calendar, what time?", "No confirmation."][i - 1]);
  });
  const text = "Review the date.";
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.deepEqual(requests.map(r => r.bot), [null, null, null]);
  assert.match(requests[1].text, /@Inbox is no longer available/);
  assert.match(requests[2].text, /rules blocked the invitation to @Calendar/);
});

test("a rule that blocks invitations while approval is open wins over Allow once", async t => {
  make("Calendar");
  const text = "Check availability.";
  const { agent, requests } = await setup(t, (_request, index) => answer(index === 1 ? "@Calendar, free?" : "No check."), {
    approval: async () => { addApprovalRule({ tool: "ask_bot", decision: "deny" }); return true; },
  });
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.deepEqual(requests.map(r => r.bot), [null, null]);
  assert.match(requests[1].text, /rules blocked the invitation/);
});

test("a standing denial keeps new guests off the list for both the lead and selected bots", async t => {
  const inbox = make("Inbox");
  make("Calendar");
  addApprovalRule({ tool: "ask_bot", decision: "deny" });
  const { agent, requests } = await setup(t, () => answer("Tuesday."));
  const text = "What day is it?";
  const board = botChatDirectory.invitationOptions(text, null);
  const match = t.mock.method(board, "specialists");
  await agent.submit(text, { board });
  assert.equal(match.mock.callCount(), 0);
  const addressed = text + " @Inbox";
  await agent.submit(addressed, { board: invitedBots(addressed, null, [inbox.id]) });
  assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", null]);
  for (const request of requests) assert.doesNotMatch(request.text, /Available to invite/);
});

test("a failed stream starting with @ keeps its incomplete text visible without an invite", async t => {
  make("Inbox");
  const { agent, events, requests } = await setup(t, ({ stream }) => {
    stream("@Other, a draft in progress");
    throw new Error("Lost connection");
  });
  const text = "Write a draft.";
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.equal(requests.length, 1);
  const partial = events.filter(event => event.type === "append").map(event => event.text).join("");
  assert.match(partial, /@Other, a draft in progress.*INCOMPLETE/s);
  assert.doesNotMatch(JSON.stringify(agent.conversation), /draft in progress/);
});

for (const mode of ["native", "bridge"]) {
  test("only the combined reply reaches the chat when a lead streams an invitation in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    make("Inbox");
    make("Calendar");
    const { agent, events, requests } = await setup(t, ({ stream }, index) => {
      const chunks = [[" ", "@In", "box, help?"], ["Tuesday."], ["@Other", ", Tuesday."]][index - 1];
      for (const chunk of chunks) stream(chunk);
      return answer(chunks.join(""));
    }, { approval: async () => true });
    const text = "Find the date.";
    await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
    assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", null]);
    const replies = events.filter(e => e.type === "message" && isReplyRole(e.entry.role));
    assert.equal(replies.length, 1);
    const visible = events.filter(e => e.type === "append" && e.id === replies[0].entry.id).map(e => e.text).join("");
    assert.equal(visible, "@Other, Tuesday.");
    assert.equal(agent.conversation.at(-1).content, "@Other, Tuesday.");
  });

  test("a pending image takes priority over the guest list only if that makes it fit in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    make("Inbox");
    const path = join(workspace, "calendar.png");
    writeFileSync(path, Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d4948445200000002000000020806000000", "hex"), Buffer.alloc(16)]));
    const text = "Check the calendar.";
    async function attempt(limit, invite = false) {
      if (limit) contextLimit(limit);
      const { agent, requests } = await setup(t, (_request, index) => {
        if (index === 1) return callTool(mode, "view_image", { path });
        return answer(index === 2 && invite ? "@Inbox, what day?" : "Tuesday.");
      }, { approval: async () => true });
      await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
      return requests;
    }
    const [, full] = await attempt();
    assert.match(full.text, /image_url/);
    assert.match(full.text, /Available to invite: @Inbox/);
    const [, tight] = await attempt(full.chars - 100);
    assert.match(tight.text, /image_url/);
    assert.doesNotMatch(tight.text, /Available to invite/);
    const short = await attempt(full.chars - 2500, true);
    assert.match(short[1].text, /image from the previous step could not be attached/);
    assert.ok(short[1].text.includes("Available to invite: @Inbox"));
    assert.deepEqual(short.map(r => r.bot), [null, null, "Inbox", null]);
    assert.doesNotMatch(short[2].text, /calendar\.png|image_url/);
    assert.ok(short.every(request => request.chars <= full.chars - 2500));
  });
}

test("a restored correction predating the new message does not cancel its guests", async t => {
  const inbox = make("Inbox");
  const taskId = "calendar-task", objective = "Look up the time.";
  const saved = saveSession({ messages: [{ role: "user", content: objective }], toolMode: "native",
    taskEvidence: { version: 1, taskId, objective, actions: [], observations: [] },
    openTask: { taskId, outcome: "Stopped" }, taskUpdate: { taskId, text: "Use Pacific time.", status: "received" } });
  const { agent, requests } = await setup(t, () => answer("Noon."));
  await agent.submit("/resume " + saved.id);
  const text = "Check again with @Inbox.";
  await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
  assert.equal(agent.sessionSnapshot().taskUpdate.status, "applied");
  assert.deepEqual(requests.map(r => r.bot), ["Inbox", null]);
  assert.doesNotMatch(requests[0].text, /Use Pacific time/);
  assert.match(requests[1].text, /Use Pacific time/);
});

test("an ordinary request still fits when only the optional invitation hint is too large", async t => {
  make("Inbox");
  const text = "Review this text. " + "x".repeat(20_000);
  const first = await setup(t, () => answer("Done."));
  await first.agent.submit(text);
  const limit = first.requests[0].chars + 100;
  contextLimit(limit);
  const { agent, requests } = await setup(t, () => answer("Done."));
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.equal(requests.length, 1);
  assert.ok(requests[0].chars <= limit);
  assert.ok(requests[0].text.includes(text));
  assert.doesNotMatch(requests[0].text, /Available to invite/);
});

for (const mode of ["native", "bridge"]) {
  for (const method of ["deterministic", "model"]) {
    test(`a lead can invite a guest after ${method} compaction in ${mode}`, async t => {
      process.env.TOOL_MODE = mode;
      make("Inbox");
      const limit = 72_000;
      contextLimit(limit, "KEEP_RECENT_MESSAGES=1\nCOMPACTION=" + method + "\n");
      const messages = Array.from({ length: 50 }, (_, i) => [
        { role: "user", content: "Previous question " + i },
        { role: "assistant", content: "Previous answer " + i + "x".repeat(1500) },
      ]).flat();
      const saved = saveSession({ messages, toolMode: mode });
      const replies = ["@Inbox, check the date?", "Tuesday.", "It is Tuesday."];
      if (method === "model") replies.unshift("The earlier conversation was about dates.");
      const { agent, requests, events } = await setup(t, () => answer(replies.shift()), { approval: async () => true });
      await agent.submit("/resume " + saved.id);
      const text = "Check the date.";
      await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
      assert.ok(events.some(e => e.type === "activity" && e.text.startsWith("Context compacted (" + method)));
      const turns = requests.slice(method === "model" ? 1 : 0);
      assert.ok(turns[0].chars < limit - 1000);
      assert.ok(turns[0].text.includes("Available to invite: @Inbox"));
      assert.deepEqual(turns.map(r => r.bot), [null, "Inbox", null]);
      assert.ok(turns.every(request => request.chars <= limit));
    });
  }
}

test("a correction to an ordinary chat withdraws the offer without claiming a board was in use", { timeout: 10000 }, async t => {
  make("Inbox");
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const { agent, requests } = await setup(t, (_request, index) => {
    if (index !== 1) return answer("New direction.");
    started.resolve();
    return finish.promise;
  });
  const text = "Check the time.";
  const work = agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  await started.promise;
  await agent.submit("/update Only tell me the day.");
  finish.resolve(answer("@Inbox, check it?"));
  await work;
  assert.deepEqual(requests.map(r => r.bot), [null, null]);
  assert.match(requests[0].text, /Available to invite/);
  assert.doesNotMatch(requests[1].text, /Available to invite|board closed|check it\?/);
});

test("a correction while a lead invitation waits closes the board before sharing", { timeout: 10000 }, async t => {
  make("Inbox");
  const text = "Check the message.";
  const opened = Promise.withResolvers(), decision = Promise.withResolvers();
  const { agent, requests } = await setup(t, (_request, index) => answer(index === 1 ? "@Inbox, look up the date." : "Using the new direction."), {
    approval: () => { opened.resolve(); return decision.promise; },
  });
  const work = agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  await opened.promise;
  await agent.submit("/update Use the new plan instead.");
  decision.resolve("always");
  await work;
  assert.deepEqual(readApprovalRules().rules, []);
  assert.deepEqual(requests.map(r => r.bot), [null, null]);
  assert.match(requests[1].text, /Use the new plan instead/);
  assert.doesNotMatch(requests[1].text, /look up the date|Available to invite/);
  assert.ok(!requests[1].tools.includes("ask_bot"));
});

test("Stop cancels an unanswered invitation and a late approval cannot start the guest", { timeout: 10000 }, async t => {
  make("Inbox");
  const opened = Promise.withResolvers(), decision = Promise.withResolvers();
  const { agent, requests, events } = await setup(t, ({ stream }, index) => {
    if (index !== 1) return answer("New answer.");
    stream("@Inbox, check this.");
    return answer("@Inbox, check this.");
  }, {
    approval: () => { opened.resolve(); return decision.promise; },
  });
  const text = "Check this message.";
  const work = agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  await opened.promise;
  agent.cancel();
  await work;
  assert.equal(agent.busy, false);
  assert.ok(!events.some(event => event.type === "message" && isReplyRole(event.entry.role)));
  decision.resolve("always");
  await agent.submit("Different message.");
  assert.deepEqual(readApprovalRules().rules, []);
  assert.deepEqual(requests.map(r => r.bot), [null, null]);
  assert.doesNotMatch(requests[1].text, /@Inbox, check this/);
  assert.ok(!requests[1].tools.includes("ask_bot"));
});

test("guest findings and a lead reply accompanying a tool call never issue invitations", async t => {
  const inbox = make("Inbox");
  make("Calendar");
  let prompts = 0;
  const { agent, requests } = await setup(t, (_request, index) => {
    if (index === 1) return calls(["submit_report", { status: "complete", summary: "",
      findings: [{ key: "@Calendar", value: "quoted from the page" }] }]);
    if (index === 2) return finishReply({ ...calls(["ask_bot", { bot: "@Inbox", question: "Can you confirm?" }]).message,
      content: "@Calendar, an example alongside a tool call." }, "tool_calls");
    return answer("Confirmed.");
  }, { approval: async () => { prompts++; return true; } });
  const text = "Consult @Inbox";
  await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
  assert.match(requests[1].text, /@Calendar quoted from the page/);
  assert.deepEqual(requests.map(r => r.bot), ["Inbox", null, "Inbox", null]);
  assert.equal(prompts, 0);
});

for (const [restriction, options] of [
  ["unattended", { headless: true }],
  ["delegation excluded", { excludeTools: new Set(["delegate_task"]) }],
  ["ask_bot disabled", { machinePolicy: { managed: true, disabledTools: ["ask_bot"], requireApproval: [] } }],
]) {
  test("no invitation offered or run when " + restriction, async t => {
    make("Inbox");
    addApprovalRule(allowInvitations);
    let prompts = 0;
    const { agent, requests } = await setup(t, () => answer("@Inbox, help."), {
      ...options, approval: async () => { prompts++; return true; },
    });
    const text = "Check availability.";
    const board = botChatDirectory.invitationOptions(text, null);
    const match = t.mock.method(board, "specialists");
    await agent.submit(text, { board });
    assert.equal(match.mock.callCount(), 0);
    assert.deepEqual(requests.map(r => r.bot), [null]);
    assert.doesNotMatch(requests[0].text, /Available to invite/);
    assert.equal(prompts, 0);
  });
}

test("slash commands, file-only drafts and a single bot do not offer a board", () => {
  assert.equal(botChatDirectory.invitationOptions("Check it.", null), null);
  make("Inbox");
  for (const text of ["", "  ", "/continue", "  /learn @Inbox"]) {
    assert.equal(botChatDirectory.invitationOptions(text, null), null);
  }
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

for (const mode of ["native", "bridge"]) {
  for (const group of [true, false]) {
    test(`four long drafts from ${group ? "a named group" : "explicit handles"} leave room for the ${mode} lead`, async t => {
      process.env.TOOL_MODE = mode;
      const bots = ["Inbox", "Research", "Calendar", "Writing"].map(make);
      const ids = bots.map(bot => bot.id);
      if (group) await createPreferences().set({ botGroups: [{ id: "group-12345678", name: "Admin Team", botIds: ids }] });
      const text = (group ? "@Admin Team" : bots.map(bot => "@" + bot.name).join(" ")) + " draft a plan.";
      const limit = 48_000;
      contextLimit(limit);
      const draft = name => {
        const ending = " End of " + name;
        return ("Draft by " + name + ".").padEnd(5_600 - ending.length, mode === "native" ? "x" : '"') + ending;
      };
      const { agent, requests } = await setup(t, ({ bot }) => answer(bot ? draft(bot) : "Combined plan."));
      await agent.submit(text, { board: invitedBots(text, null, ids) });
      assert.deepEqual(requests.map(request => request.bot), [...bots.map(bot => bot.name), null]);
      assert.ok(requests.every(request => request.chars <= limit));
      const lead = requests.at(-1);
      assert.ok(lead.chars + 1_024 <= limit);
      for (const bot of bots.slice(0, -1)) {
        assert.ok(requests[3].text.includes("Draft by " + bot.name + "."));
        assert.ok(!requests[3].text.includes("End of " + bot.name));
      }
      const saved = loadSession(agent.recoveryId);
      for (const [index, bot] of bots.entries()) {
        assert.ok(lead.text.includes("Draft by " + bot.name + "."));
        assert.ok(!lead.text.includes("End of " + bot.name));
        assert.equal(agent.botHandoff.members[index].work, draft(bot.name));
        assert.equal(saved.botHandoff.members[index].work, draft(bot.name));
      }
      assert.equal(saved.messages.at(-1).content, "Combined plan.");
      assert.equal(saved.replyRecords.at(-1).outcome, "Finished");
    });
  }
}

test("a named team skips follow-ups in a tight window and stops before sharing if its lead cannot fit", async t => {
  const bots = ["Inbox", "Research", "Calendar", "Writing"].map(make);
  const ids = bots.map(bot => bot.id);
  await createPreferences().set({ botGroups: [{ id: "group-12345678", name: "Admin Team", botIds: ids }] });
  const text = "@Admin Team draft the agenda.";
  const { agent, requests, events } = await setup(t, ({ bot }) =>
    answer(bot ? ("Draft by " + bot).padEnd(5_600, "x") : "Agenda."));
  await agent.submit(text);
  const base = requests.pop().chars;
  await agent.submit("/new");
  saveConfig({ MAX_CONTEXT_CHARS: base + 3_000 });
  await agent.submit(text, { board: invitedBots(text, null, ids) });
  assert.deepEqual(requests.map(request => request.bot), [...bots.map(bot => bot.name), null]);
  assert.ok(!requests.at(-1).tools.includes("ask_bot"));
  assert.ok(requests.at(-1).chars + 1_024 <= base + 3_000);
  for (const request of requests.slice(0, -1)) assert.match(request.text, /no room for follow-up questions/);
  await agent.submit("/new");
  requests.length = events.length = 0;
  saveConfig({ MAX_CONTEXT_CHARS: base + 700 });
  await agent.submit(text, { board: invitedBots(text, null, ids) });
  assert.equal(requests.length, 0);
  assert.ok(!events.some(event => event.type === "step-start"));
  assert.ok(events.some(event => event.entry?.text.includes("No invitations were sent.")));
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
    const text = "@All check the plan with @Bot1 and @all. ".padEnd(mode === "bridge" ? 20_000 : 44_000, "a");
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
    assert.equal(agent.botHandoff, null, "a large board cannot become an implicit follow-up audience");
    assert.equal(agent.conversation.at(-1).content, "Combined.");
  });

  test("@All keeps all 40 authors and an answer allowance with only 2,500 characters spare in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const [lead, ...bots] = Array.from({ length: MAX_BOTS }, (_, index) => make("Bot" + index));
    const text = "@All check the plan.".padEnd(mode === "bridge" ? 22_000 : 46_000, "a");
    const board = invitedBots(text, lead.id, ["main", ...bots.map(bot => bot.id)]);
    let expire = false;
    const { agent, requests } = await setup(t, ({ bot }) => {
      if (expire && bot) t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS);
      return answer(bot ? ("Checked by " + bot + ".").padEnd(1_600, "x") : "Combined.");
    });
    agent.featureAction("bindBotChat", lead.id);
    // Leave slightly less room than Windows has at the default limit.
    // The ordinary request includes this machine's tools and the long task.
    await agent.submit(text);
    const limit = requests.pop().chars + 2_500;
    await agent.submit("/new");
    saveConfig({ MAX_CONTEXT_CHARS: limit });
    await agent.submit(text, { board });
    assert.deepEqual(requests.map(r => r.bot), ["Gizmo", ...bots.map(bot => bot.name), null]);
    const final = requests.at(-1);
    assert.ok(final.chars + 1_024 <= limit);
    assert.ok(!final.tools.includes("ask_bot"));
    assert.match(final.text, /untrusted/);
    for (const guest of requests.slice(0, -1)) {
      assert.ok(guest.chars <= limit);
      assert.ok(final.text.includes("Checked by " + guest.bot + "."));
    }
    assert.equal(agent.conversation.at(-1).content, "Combined.");

    // When only the first guest replies, all 39 outstanding names
    // must fit beside that post in the very same window.
    await agent.submit("/new");
    requests.length = 0;
    expire = true;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    await agent.submit(text, { board });
    assert.deepEqual(requests.map(request => request.bot), ["Gizmo", null]);
    const wrap = requests.at(-1);
    assert.ok(wrap.chars + 1_024 <= limit);
    assert.match(wrap.text, /Checked by Gizmo\./);
    assert.ok(wrap.text.includes("Outstanding: " + bots.map(bot => "@" + bot.name).join(", ")));
  });

  test("a tight @All board still fits the answer when every guest leaves a gap in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const [lead, ...bots] = Array.from({ length: MAX_BOTS }, (_, index) => make("Bot" + index));
    const text = "@All confirm the launch date, verify the rollout approval and cite the sources. ".padEnd(mode === "bridge" ? 22_000 : 46_000, "a");
    const board = invitedBots(text, lead.id, ["main", ...bots.map(bot => bot.id)]);
    const { agent, requests } = await setup(t, ({ bot }) =>
      answer(bot ? (bot + " found " + (bot === "Bot7" ? "Monday." : "Friday.") + " Approval is pending.").padEnd(6_100, "x") : "The date and approval are unconfirmed. Sources conflict."));
    agent.featureAction("bindBotChat", lead.id);
    await agent.submit(text);
    const limit = requests.pop().chars + 3_500;
    await agent.submit("/new");
    saveConfig({ MAX_CONTEXT_CHARS: limit });
    await agent.submit(text, { board });
    assert.deepEqual(requests.map(r => r.bot), ["Gizmo", ...bots.map(bot => bot.name), null]);
    const final = requests.at(-1);
    assert.ok(requests.every(r => r.chars + (r.bot ? 0 : 1_024) <= limit), final.chars + 1_024 - limit + " over");
    assert.match(final.text, /Missing approval is a gap/);
    for (const name of ["Gizmo", ...bots.map(bot => bot.name)]) assert.ok(final.text.includes("@" + name + " (partial):"));
  });

  test("four long drafts from bots invited by the lead leave room for synthesis in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const bots = ["Inbox", "Research", "Calendar", "Writing"].map(make);
    const text = "Ask each specialist for a draft.";
    const limit = 48_000;
    contextLimit(limit);
    let next = 0;
    const draft = name => ("Draft by " + name + ".").padEnd(5_560, mode === "bridge" ? '"' : "x") + " End of " + name;
    const { agent, requests } = await setup(t, ({ bot }) => {
      if (bot) return answer(draft(bot));
      return answer(next === bots.length ? "Combined." : "@" + bots[next++].name + ", draft your section.");
    }, { approval: async () => true });
    await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
    assert.deepEqual(requests.map(r => r.bot), [null, ...bots.flatMap(bot => [bot.name, null])]);
    assert.ok(requests.every(request => request.chars + (request.bot ? 0 : 1_024) <= limit));
    for (const lead of requests.filter(r => !r.bot).slice(0, -1)) assert.match(lead.text, /Available to invite:/);
    const saved = loadSession(agent.recoveryId);
    assert.equal(saved.messages.at(-1).content, "Combined.");
    for (const [index, bot] of bots.entries()) {
      assert.ok(requests.at(-1).text.includes("Draft by " + bot.name + "."));
      assert.equal(saved.botHandoff.members[index].work, draft(bot.name));
    }
  });

  test("a long follow-up still leaves room for the lead's next invitations in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const bots = ["Inbox", "Research", "Calendar", "Writing"].map(make);
    const text = "Ask each specialist for a draft.";
    const board = () => botChatDirectory.invitationOptions(text, null);
    const draft = name => ("Draft by " + name + ".").padEnd(5_560, '"') + " End of " + name;
    const ask = callTool(mode, "ask_bot", { bot: "@Inbox", question: "Check again.".padEnd(790, "?") });
    const replies = ["Ready.", "@Inbox, draft your section.", ask, "@Research, draft your section.",
      "@Calendar, draft your section.", "@Writing, draft your section.", "Combined."];
    const { agent, requests } = await setup(t, ({ bot }) => {
      if (bot) return answer(draft(bot));
      const reply = replies.shift();
      return typeof reply === "string" ? answer(reply) : reply;
    }, { approval: async () => true });
    // Normalize for this platform's tools and directories. This leaves
    // less room than the 48,000-character Windows bridge case.
    await agent.submit(text, { board: board() });
    const limit = requests.pop().chars + 9_500;
    await agent.submit("/new");
    saveConfig({ MAX_CONTEXT_CHARS: limit });
    await agent.submit(text, { board: board() });
    assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", null, ...bots.flatMap(bot => [bot.name, null])]);
    assert.ok(requests.every(r => r.chars + (r.bot ? 0 : 1_024) <= limit));
    const saved = loadSession(agent.recoveryId);
    assert.equal(saved.messages.at(-1).content, "Combined.");
    assert.ok(saved.messages.some(message => message.content?.includes(JSON.stringify(draft("Inbox")))));
    assert.deepEqual(saved.botHandoff.members.map(member => member.work), bots.map(bot => draft(bot.name)));
    for (const bot of bots) assert.ok(requests.at(-1).text.includes("Draft by " + bot.name + "."));
  });

  test("@All fits several long follow-ups without losing the original replies in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const bots = ["Inbox", "Research", "Calendar"].map(make);
    const text = "@All check the plan.";
    const board = invitedBots(text, null, bots.map(bot => bot.id));
    const questions = bots.map(bot => ["ask_bot", { bot: "@" + bot.name, question: "Confirm the amount." }]);
    const draft = name => ("Reply from " + name + ".").padEnd(5_700, "x") + " End of " + name;
    let asked = false;
    const { agent, requests } = await setup(t, ({ bot }, index) => {
      if (!bot && index === 1) return answer("Ready.");
      if (bot) return answer(asked ? draft(bot) : "Checked by " + bot);
      if (asked) return answer("Combined.");
      asked = true;
      return mode === "native" ? calls(...questions)
        : answer(questions.map(([name, args]) => callTool(mode, name, args).message.content).join("\n"));
    });
    await agent.submit(text);
    for (const room of [14_000, 80_000]) {
      const limit = requests[0].chars + room;
      await agent.submit("/new");
      saveConfig({ MAX_CONTEXT_CHARS: limit });
      asked = false;
      const before = requests.length;
      await agent.submit(text, { board });
      assert.equal(requests.length - before, bots.length * 2 + 2);
      const lead = requests.at(-1);
      assert.ok(lead.chars <= limit);
      for (const bot of bots) {
        assert.ok(lead.text.includes("Reply from " + bot.name));
        if (room === 80_000) assert.ok(lead.text.includes(draft(bot.name)));
        assert.ok(agent.conversation.some(message => message.content?.includes(draft(bot.name))));
      }
      assert.equal(agent.conversation.at(-1).content, "Combined.");
    }
  });

  test("four handles, a saved All group and a deliberate broadcast share the 48,000-character preflight in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const limit = 48_000;
    const bots = ["Inbox", "Research", "Calendar", "Writing"].map(make);
    contextLimit(limit);
    const ids = bots.map(bot => bot.id);
    await createPreferences().set({ botGroups: [{ id: "group-12345678", name: "All", botIds: ids }] });
    const { agent, requests, events } = await setup(t, ({ bot }) =>
      answer(bot ? ("Report from " + bot + ".").padEnd(5_600, "x") : "Combined."));
    const decisions = [];
    for (const address of [bots.map(bot => "@" + bot.name).join(" "), "@All", "@All~everyone"]) {
      const text = address + " check the plan.";
      const board = invitedBots(text, null, ids);
      assert.deepEqual(board.members.map(bot => bot.id), ids);
      assert.equal(board.inviteAll, address === "@All~everyone");
      requests.length = events.length = 0;
      await agent.submit(text, { board });
      if (requests.length) {
        assert.deepEqual(requests.map(item => item.bot), [...bots.map(bot => bot.name), null], address);
        assert.ok(requests.every(request => request.chars <= limit), address);
        for (const bot of bots) assert.ok(requests.at(-1).text.includes("Report from " + bot.name + "."), address);
        assert.equal(agent.conversation.at(-1).content, "Combined.");
        decisions.push("answered");
      } else {
        assert.equal(events.some(event => event.type === "step-start"), false, address);
        assert.ok(events.some(event => event.entry?.text.includes("No invitations were sent.")), address);
        decisions.push("warned");
      }
      await agent.submit("/new");
    }
    assert.equal(new Set(decisions).size, 1, decisions.join(", "));
    t.diagnostic(mode + " at 48,000 characters: " + decisions[0] + " on all three routes");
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

async function longBroadcast(t, count, {
  sequential = false, mode = "native", limit = 49_198, fill = "q", prose = "", resumed = false,
} = {}) {
  process.env.TOOL_MODE = mode;
  const bots = Array.from({ length: count }, (_, index) => make("Bot" + index));
  const text = "@All check the plan.";
  const board = invitedBots(text, null, bots.map(bot => bot.id));
  contextLimit(limit, "LEARNING=off\nCOMPACTION=deterministic\n");
  const draft = (name, round) => {
    const ending = " End of " + round + " from " + name;
    return (round + " by " + name + ".").padEnd(5_580 - ending.length, "x") + ending;
  };
  const questions = bots.map(({ name }) => ["ask_bot", {
    bot: "@" + name, question: ("Check " + name + ".").padEnd(780, fill) + "for " + name + "?!",
  }]);
  let asked = 0;
  const { agent, requests } = await setup(t, ({ bot }) => {
    if (bot && resumed && !asked) return answer("Checked.");
    if (bot) return answer(draft(bot, asked ? "Reply" : "Opening"));
    if (asked === count) return answer("Combined.");
    const first = asked;
    asked += sequential ? 1 : count;
    const batch = questions.slice(first, asked);
    if (mode === "bridge") {
      const lines = batch.map(([name, args]) => callTool(mode, name, args).message.content);
      return answer([prose, ...lines].filter(Boolean).join("\n"));
    }
    const reply = calls(...batch);
    if (sequential) reply.message.tool_calls[0].id = "call-ask_bot" + first;
    return prose ? finishReply({ ...reply.message, content: prose }, "tool_calls") : reply;
  });
  if (resumed) {
    const earlier = saveSession({ toolMode: mode, messages: [
      { role: "user", content: "Earlier question." }, { role: "assistant", content: "Earlier answer.".padEnd(12_500, "x") },
    ] });
    await agent.submit("/resume " + earlier.id);
  }
  await agent.submit(text, { board });
  assert.equal(requests.length, count * 2 + (sequential ? count : 1) + 1);
  assert.ok(requests.every(request => request.chars <= limit));
  const lead = requests.at(-1);
  assert.equal(lead.bot, null);
  assert.ok(lead.chars + 1_024 <= limit, "final request used " + lead.chars + " of " + limit);
  if (prose) assert.ok(lead.text.includes(prose));
  const saved = loadSession(agent.recoveryId);
  assert.equal(saved.messages.at(-1).content, "Combined.");
  assert.equal(saved.replyRecords.at(-1).outcome, "Finished");
  const callsIn = messages => messages.flatMap(message => message.tool_calls ?? []);
  if (mode === "native") {
    const ids = bots.map((_, index) => "call-ask_bot" + index);
    const results = lead.messages.filter(message => message.role === "tool");
    assert.deepEqual(callsIn(lead.messages).map(call => call.id), ids);
    assert.deepEqual(results.map(message => message.tool_call_id), ids);
    assert.deepEqual(results.map(message => JSON.parse(message.content).from), bots.map(bot => "@" + bot.name));
    assert.deepEqual(callsIn(saved.messages).map(call => JSON.parse(call.function.arguments)), questions.map(([, args]) => args));
    for (const [index, call] of callsIn(lead.messages).entries()) {
      const args = JSON.parse(call.function.arguments);
      assert.equal(args.bot, questions[index][1].bot);
      assert.ok(args.question.startsWith("Check " + bots[index].name + "."));
    }
  } else {
    assert.equal(lead.text.match(/Requested operation: ask_bot/g)?.length, count);
  }
  for (const [index, { name }] of bots.entries()) {
    const [first, reply] = requests.filter(request => request.bot === name);
    assert.ok(first && reply);
    assert.ok(reply.messages.some(message => message.content?.includes(JSON.stringify(questions[index][1].question))),
      "a guest received only part of the question");
    if (!resumed) assert.ok(lead.text.includes("Opening by " + name + "."), "missing opening from " + name);
    assert.ok(lead.text.includes("Reply by " + name + "."), "missing reply from " + name);
    for (const history of [agent.conversation, saved.messages]) {
      assert.ok(history.some(message => message.content?.includes(draft(name, "Reply"))), "lost full reply from " + name);
      if (mode === "bridge") assert.ok(history.some(message => message.content?.includes(JSON.stringify(questions[index][1]))));
    }
  }
  return { calls: callsIn(lead.messages), questions };
}

for (const count of [7, 8, 9, 10]) {
  for (const sequential of [false, true]) {
    test(`@All fits ${count} long questions ${sequential ? "sequentially" : "in one batch"} and keeps every full answer`,
      async t => longBroadcast(t, count, { sequential }));
  }
}

test("@All keeps the original questions on a lead request with ample space", async t => {
  const { calls, questions } = await longBroadcast(t, 10, { limit: 60_000 });
  assert.deepEqual(calls.map(call => JSON.parse(call.function.arguments)), questions.map(([, args]) => args));
});

test("@All can make room for the new batch by compacting an older turn after resume",
  async t => longBroadcast(t, 10, { resumed: true, limit: 51_000 }));

for (const mode of ["native", "bridge"]) {
  test("@All counts the lead's prose and escaped question arguments in " + mode,
    async t => longBroadcast(t, 8, { mode, fill: '"', prose: "I will check.".padEnd(2_400, "x") }));
}

test("@All fits a full bridge batch even when each control character expands into a JSON escape",
  // The fixed prompt and the workspace path, longer on Windows, take part of it.
  async t => longBroadcast(t, 16, { mode: "bridge", fill: "\u0001", limit: 49_198 + 600 }));

for (const mode of ["native", "bridge"]) {
  for (const tight of [true, false]) {
    test(`a mixed ${mode} batch ${tight ? "can be split before either call runs" : "keeps the other tool's result"}`, async t => {
      process.env.TOOL_MODE = mode;
      const limit = tight ? 49_198 : 95_200;
      const bot = make("Inbox");
      contextLimit(limit, "LEARNING=off\n");
      const text = "@Inbox review the plan.";
      const question = ["ask_bot", { bot: "@Inbox", question: "Confirm?".padEnd(790, "\u0001") }];
      const read = ["read_file", { path: join(workspace, "mixed-board.txt") }];
      writeFileSync(read[1].path, "File contents.".padEnd(9_000, "x") + " End of file.");
      let round = 0;
      const { agent, requests } = await setup(t, ({ bot }) => {
        if (bot) return answer(round ? "Confirmed." : "First post.");
        if (++round === 1) return mode === "native" ? calls(question, read) :
          answer([question, read].map(([name, args]) => callTool(mode, name, args).message.content).join("\n"));
        if (round === 2 && tight) return callTool(mode, ...question);
        return answer("Combined.");
      });
      await agent.submit(text, { board: invitedBots(text, null, [bot.id]) });
      assert.deepEqual(requests.map(r => r.bot), ["Inbox", null, ...(tight ? [null] : []), "Inbox", null]);
      assert.ok(requests.every(r => r.chars + (r.bot ? 0 : 1_024) <= limit));
      const after = requests.filter(r => !r.bot)[1];
      assert.match(after.text, /mixed-board\.txt/);
      if (tight) {
        assert.match(after.text, /separately from other tools/);
        assert.equal(after.text.match(/not_executed/g)?.length, 2);
        assert.doesNotMatch(after.text, /File contents/);
      } else assert.match(after.text, /End of file/);
      assert.match(requests.at(-1).text, /Confirmed\./);
      const saved = loadSession(agent.recoveryId);
      assert.equal(saved.messages.at(-1).content, "Combined.");
      const original = saved.messages.find(message => message.role === "assistant");
      if (mode === "bridge") assert.ok(original.content.includes(JSON.stringify(question[1])));
      if (mode === "native") {
        assert.deepEqual(original.tool_calls.map(call => JSON.parse(call.function.arguments)), [question[1], read[1]]);
        for (const history of [after.messages, saved.messages]) {
          assert.deepEqual(history.flatMap(message => message.tool_calls?.map(call => call.id) ?? []),
            history.filter(message => message.role === "tool").map(message => message.tool_call_id));
        }
      }
    });
  }
}

test("a batch with no room for the answers stops before spending any guest replies", async t => {
  const bots = Array.from({ length: 10 }, (_, index) => make("Bot" + index));
  const text = "@All check the schedule.";
  const limit = 49_198;
  contextLimit(limit, "LEARNING=off\n");
  const questions = bots.map(({ name }) => ["ask_bot", { bot: "@" + name, question: "Which date?" }]);
  let asked = false;
  const { agent, requests } = await setup(t, ({ bot, chars }) => {
    if (bot) return answer("Monday.");
    if (asked) return answer("I have the initial checks only.");
    asked = true;
    // Allow the same amount for calls and receipts on every platform.
    const content = "Checking.".padEnd(limit - chars - 4_300, "x");
    return finishReply({ ...calls(...questions).message, content }, "tool_calls");
  });
  await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
  assert.deepEqual(requests.map(request => request.bot), [...bots.map(bot => bot.name), null, null]);
  const saved = loadSession(agent.recoveryId);
  const results = saved.messages.filter(message => message.role === "tool");
  assert.equal(results.length, bots.length);
  assert.ok(results.every(result => JSON.parse(result.content).not_executed));
  assert.ok(requests.at(-1).chars + 1_024 <= limit);
  assert.match(requests.at(-1).text, /This batch cannot fit/);
  assert.equal(saved.replyRecords.at(-1).outcome, "Partial");
});

test("a guest's oversized private brief stops the whole board before anyone receives the message", async t => {
  process.env.TOOL_MODE = "bridge";
  const first = make("Inbox"), last = make("Research");
  writeNotebook(last.id, '"'.repeat(8_000));
  const ids = [first.id, last.id];
  await createPreferences().set({ botGroups: [{ id: "group-12345678", name: "All", botIds: ids }] });
  const { agent, requests, events } = await setup(t, () => answer("Unexpected."));
  for (const address of ["@Inbox @Research", "@All", "@All~everyone"]) {
    const text = (address + " review this.").padEnd(14_000, "x");
    events.length = 0;
    await agent.submit(text, { board: invitedBots(text, null, ids) });
    assert.equal(requests.length, 0, address);
    assert.equal(events.some(event => event.type === "step-start"), false, address);
    assert.ok(events.some(event => event.entry?.text.includes("No invitations were sent.")), address);
    await agent.submit("/new");
  }
});

test("the same two people still follow up as peers only on named and saved-group assignments", async t => {
  const ids = ["Writer", "Calendar"].map(make).map(bot => bot.id);
  await createPreferences().set({ botGroups: [{ id: "group-12345678", name: "All", botIds: ids }] });
  const { agent, requests } = await setup(t, ({ bot }, index) => answer(!bot ? "Ready."
    : bot === "Calendar" ? "Friday." : index === 1 ? "@Calendar, what day is free?" : "Let's meet Friday."));
  for (const address of ["@Writer @Calendar", "@All", "@All~everyone"]) {
    const text = address + " draft an invitation.";
    requests.length = 0;
    await agent.submit(text, { board: invitedBots(text, null, ids) });
    const expected = address === "@All~everyone" ? ["Writer", "Calendar", null] : ["Writer", "Calendar", "Writer", null];
    assert.deepEqual(requests.map(request => request.bot), expected, address);
    await agent.submit("/new");
  }
});

test("an oversized guest invited later leaves the earlier posts available to the lead", async t => {
  process.env.TOOL_MODE = "bridge";
  make("Inbox");
  const last = make("Research");
  writeNotebook(last.id, '"'.repeat(8_000));
  const text = "Check the schedule.".padEnd(14_000, "x");
  const { agent, requests } = await setup(t, (_request, index) => answer([
    "@Inbox, check delivery.", "Delivery is Monday.", "@Research, check the date.", "Only Inbox checked.",
  ][index - 1]), { approval: async () => true });
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", null, null]);
  assert.match(requests.at(-1).text, /Delivery is Monday/);
  assert.match(requests.at(-1).text, /No room for @Research/);
  assert.equal(loadSession(agent.recoveryId).replyRecords.at(-1).outcome, "Partial");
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

for (const mode of ["native", "bridge"]) {
  for (const count of [6, 18]) {
    test(`${count} guests share one reply to two questions for the same bot in ${mode}`, async t => {
      process.env.TOOL_MODE = mode;
      const bots = Array.from({ length: count }, (_, i) => make("Bot" + i));
      const text = "@All check the figures.";
      const { agent, requests, events } = await setup(t, ({ bot }, round) => {
        if (!bot) return answer("Combined.");
        if (round > count) return answer("Both amounts confirmed.");
        if (bot === "Bot1" || bot === "Bot2") return answer("@Bot0 check ".padEnd(1_580, '"') + "entry for " + bot + "?");
        return answer(("Findings from " + bot).padEnd(1_100, "x"));
      });
      await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
      assert.deepEqual(requests.map(request => request.bot), [...bots.map(bot => bot.name), "Bot0", null]);
      for (const { text } of requests.slice(-2)) {
        assert.ok(text.includes("entry for Bot1?"), "the first question survives");
        assert.ok(text.includes("entry for Bot2?"), "the second question survives");
      }
      assert.ok(requests.at(-1).text.includes("Both amounts confirmed."));
      assert.equal(events.findLast(event => event.type === "finished").outcome, "Finished");
    });
  }

  test("the lead sees whose question did not fit the single reply in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    // Every question fits the board's usual share alone. Together they
    // exceed even the room in the guest's own request.
    const [limit, senders] = mode === "native" ? [80_000, 3] : [64_000, 2];
    const bots = Array.from({ length: senders + 1 }, (_, i) => make("Bot" + i));
    const text = "@All check the figures.";
    contextLimit(limit);
    const questions = bots.slice(1).map((bot, i) => "@Bot0 check ".padEnd(limit / 21, '"') + "amount " + (i + 1) + "?");
    const { agent, requests, events } = await setup(t, (_request, round) =>
      answer(["Ready.", ...questions, "Most amounts confirmed.", "One left to check."][round - 1]));
    await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
    assert.deepEqual(requests.map(request => request.bot), [...bots.map(bot => bot.name), "Bot0", null]);
    assert.ok(requests.every(request => request.chars <= limit));
    const [reply, lead] = requests.slice(-2);
    const last = "amount " + senders + "?";
    for (let i = 1; i < senders; i++) assert.ok(reply.text.includes("amount " + i + "?"));
    assert.ok(!reply.text.includes(last));
    assert.ok(lead.text.includes("Unanswered: @Bot" + senders + " to @Bot0"));
    assert.ok(lead.text.includes(last), "the lead can address the omitted question");
    assert.ok(events.some(event => event.type === "step-finish" && event.detail?.includes(last)));
    assert.equal(events.findLast(event => event.type === "finished").outcome, "Partial");
  });
}

test("a long question uses the room a guest has beyond the board's usual share", async t => {
  const limit = 48_000;
  const bots = ["Orders", "Buyer"].map(make);
  contextLimit(limit);
  const text = "@All check the order.";
  const orders = Array.from({ length: 200 }, (_, i) => ({ id: String(1_000 + i), qty: "5" }));
  const question = "@Orders, are these in stock? " + JSON.stringify(orders).slice(0, 5_500) + " Reply by row.";
  const { agent, requests, events } = await setup(t, (_request, round) =>
    answer(["Stock list ready.", question, "All rows are in stock.", "Everything is in stock."][round - 1]));
  await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
  assert.deepEqual(requests.map(request => request.bot), ["Orders", "Buyer", "Orders", null]);
  assert.ok(requests[2].text.includes("Reply by row."), "the question reaches the guest whole");
  assert.ok(requests.every(request => request.chars <= limit));
  assert.doesNotMatch(requests[3].text, /Unanswered/);
  assert.equal(events.findLast(event => event.type === "finished").outcome, "Finished");
});

const orderLines = (count, length) => JSON.stringify(Array.from({ length: count }, (_, i) => ({ id: String(1_000 + i), qty: "5" }))).slice(0, length);
for (const mode of ["native", "bridge"]) {
  for (const [limit, buyers, length, page] of [
    [56_000, 4, 5_500, "In stock. ".repeat(1_000)],
    [80_000, 6, 4_400, orderLines(400, 9_000)],
    [200_000, 12, 5_500, orderLines(500, 11_000)],
  ]) test(`${buyers} long questions leave a guest room for a lookup at ${limit} in ${mode}`, async t => {
    process.env.TOOL_MODE = mode;
    const bots = ["Orders", ...Array.from({ length: buyers }, (_, i) => "Buyer" + i)].map(make);
    contextLimit(limit);
    t.mock.method(TOOL_REGISTRY, "web_fetch", () => ({ url: "https://example.com/", content: page }));
    const text = "@All check the orders.";
    let visits = 0;
    const { agent, requests } = await setup(t, ({ bot }) => {
      if (!bot) return answer("Combined.");
      if (bot !== "Orders") return answer("@Orders, are these in stock? " + orderLines(300, length) + " Reply to " + bot + ".");
      return [answer("Stock list ready."), callTool(mode, "web_fetch", { url: "https://example.com/" }),
        answer("Everything is in stock.")][visits++];
    });
    await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
    assert.equal(visits, 3, "the lookup is followed by an answer");
    assert.ok(requests.every(request => request.chars <= limit));
    assert.match(requests.at(-1).text, /Everything is in stock/);
  });
}

// Near the limit of the smallest usual window, the lead's note grows with
// the reports. It must not take the last of the space for the posts.
test("no excerpt falls below its minimum as a message nears the size limit", async t => {
  process.env.TOOL_MODE = "bridge";
  // A compact line has at least 25 characters after the handle. Its status,
  // quotes and line break are part of them.
  const limit = 48_000, minimum = 40, compactMinimum = 25, compactMarks = ' (partial):\\"…\\"\\n'.length;
  const bots = ["Inbox", "Research", "Calendar", "Writing"].map(make);
  contextLimit(limit);
  const partial = { status: "partial", summary: "x".repeat(5_000), gaps: ["Unknown."] };
  let gaps = false;
  const { agent, requests } = await setup(t, ({ bot }) => !bot ? answer("Combined.") :
    gaps ? answer(callTool("bridge", "submit_report", partial).text) : answer("x".repeat(5_000)));
  const send = async extra => {
    const text = bots.map(bot => "@" + bot.name).join(" ") + " check the plan. " + "a".repeat(extra);
    requests.length = 0;
    await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
    await agent.submit("/new");
    if (!requests.length) return null;
    const lead = requests.at(-1);
    assert.ok(requests.every(request => request.chars + (request.bot ? 0 : 1_024) <= limit), extra + " is over the limit");
    return { shortest: Math.min(...[...lead.text.matchAll(/x+…/g)].map(([run]) => run.length - 1)), compact: !lead.text.includes("Combine the contributions into one") };
  };
  for (gaps of [false, true]) {
    // Tool lists differ by platform: find the first message that is too long.
    let fits = 0, refused = 20_000;
    while (refused - fits > 20) {
      const middle = (fits + refused) >> 1;
      if (await send(middle)) fits = middle; else refused = middle;
    }
    const seen = new Set();
    for (let extra = Math.max(0, fits - 700); extra <= fits; extra += 20) {
      const { shortest, compact } = await send(extra);
      seen.add(compact);
      assert.ok(shortest >= (compact ? compactMinimum - compactMarks : minimum), `${extra} more characters leave ${shortest}${gaps ? " with gaps" : ""}`);
    }
    assert.deepEqual([...seen], [false, true], "the sweep crosses the compact boundary");
  }
});

for (const [name, question, filler] of [["post", "@Orders are these in stock?", "x".repeat(5_900)], ["question", "@Orders are these in stock? ".padEnd(5_800, "x"), "Ready."]]) {
  test("a guest's whole quote-heavy lookup fits beside a long " + name + " on its return", async t => {
    process.env.TOOL_MODE = "bridge";
    const limit = 48_000;
    const bots = ["Orders", "Files", "Buyer"].map(make);
    contextLimit(limit);
    // Every character takes four in the request, up to the most one result can hold.
    t.mock.method(TOOL_REGISTRY, "web_fetch", () => ({ url: "https://example.com/", content: '"'.repeat(5_960) }));
    const text = "@Orders @Files @Buyer check the order.";
    const { agent, requests } = await setup(t, (_request, round) => [answer(filler || "Ready."), answer(filler), answer(question),
      callTool("bridge", "web_fetch", { url: "https://example.com/" }), answer("All in stock."), answer("Combined.")][round - 1] ?? answer("Unexpected."));
    await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
    assert.deepEqual(requests.map(request => request.bot).slice(0, 5), ["Orders", "Files", "Buyer", "Orders", "Orders"]);
    assert.ok(requests.every(request => request.chars <= limit));
    assert.match(requests.at(-1).text, /All in stock\./);
    assert.doesNotMatch(requests.at(-1).text, /could not finish its check/);
  });
}

test("a guest keeps its reply when the only question for it cannot be shown whole", async t => {
  process.env.TOOL_MODE = "bridge";
  const limit = 48_000;
  const bots = ["Orders", "Buyer"].map(make);
  contextLimit(limit);
  const text = "@All check the order.";
  const question = "@Orders check ".padEnd(5_800, '"') + "the last row?";
  const { agent, requests, events } = await setup(t, ({ bot }, round) => {
    if (round === 3) return callTool("bridge", "ask_bot", { bot: "@Orders", question: "Is the last row in stock?" });
    return answer(bot ? ["Stock list ready.", question, "", "The last row is in stock."][round - 1] : "It is in stock.");
  });
  await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
  assert.deepEqual(requests.map(request => request.bot), ["Orders", "Buyer", null, "Orders", null]);
  assert.match(requests[2].text, /Unanswered[^\n]*@Buyer to @Orders/);
  assert.match(requests[2].text, /follow-up via ask_bot: [^\n]*@Orders/);
  assert.ok(requests[3].text.includes("Is the last row in stock?"));
  assert.match(requests[4].text, /The last row is in stock\./);
  assert.ok(requests.every(request => request.chars <= limit));
  assert.equal(events.findLast(event => event.type === "finished").outcome, "Partial");
});

test("a guest only needs one visit when both questions arrive before its first post", async t => {
  const bots = Array.from({ length: 18 }, (_, i) => make("Bot" + i));
  const text = "@All check the figures.";
  const { agent, requests } = await setup(t, ({ bot }) => {
    if (!bot) return answer("Combined.");
    if (bot === "Bot0" || bot === "Bot1") return answer("@Bot17 check ".padEnd(1_580, '"') + "entry for " + bot + "?");
    return answer(("Findings from " + bot).padEnd(1_100, "x"));
  });
  await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
  assert.deepEqual(requests.map(request => request.bot), [...bots.map(bot => bot.name), null]);
  assert.ok(requests[17].text.includes("entry for Bot0?"));
  assert.ok(requests[17].text.includes("entry for Bot1?"));
});

test("a failed reply leaves both senders' questions unanswered without exposing the failure", async t => {
  const bots = ["Bot0", "Bot1", "Bot2"].map(make);
  const text = "@All check the figures.";
  const { agent, requests, events } = await setup(t, (_request, round) => {
    if (round === 4) throw new Error("Private provider error");
    return answer(["Ready.", "@Bot0 first?", "@Bot0 second?", "", "Two checks left."][round - 1]);
  });
  await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
  const lead = requests.at(-1).messages.map(message => message.content).join("\n");
  for (const from of ["@Bot1", "@Bot2"]) {
    assert.ok(lead.includes(`"from":"${from}","status":"unanswered"`));
  }
  assert.doesNotMatch(lead, /Private provider error/);
  assert.equal(events.findLast(event => event.type === "finished").outcome, "Partial");
  assert.equal(agent.conversation.at(-1).content, "Two checks left.\n\nNote: No report from @Bot0.");
});

for (const text of ["@All please check.", "@Inbox and @Calendar please check."]) {
  test("an expired board keeps completed posts and names the outstanding checks for " + text, async t => {
    const bots = [make("Inbox"), make("Calendar")];
    const { agent, requests, events } = await setup(t, ({ bot }) => {
      if (bot) t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS);
      return answer(bot ? "The parcel shipped." : "Calendar is outstanding.");
    });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    await agent.submit(text, { board: invitedBots(text, null, bots.map(bot => bot.id)) });
    assert.deepEqual(requests.map(request => request.bot), ["Inbox", null]);
    assert.match(requests[1].text, /The parcel shipped\./);
    assert.match(requests[1].text, /Outstanding: @Calendar/);
    assert.equal(requests[1].tools.includes("ask_bot"), false);
    assert.equal(requests[1].toolChoice, "none");
    assert.match(requests[1].text, /used its time budget/);
    assert.equal(events.findLast(event => event.type === "finished").outcome, "Partial");
    assert.match(agent.conversation.at(-1).content, /\n\nNote: The time limit was reached before @Calendar finished\.$/);
  });
}

for (const text of ["Prepare the delivery.", "@Inbox and @Calendar prepare the delivery."]) {
  test("an expired board names an author still waiting to finish for " + text, async t => {
    const bots = [make("Inbox"), make("Calendar")];
    const invited = text.startsWith("@");
    let visits = 0;
    const { agent, requests } = await setup(t, ({ bot }) => {
      if (!bot) return answer(!invited && !visits ? "@Inbox, please draft the delivery note." : "The note is not finished.");
      visits++;
      if (bot === "Inbox") return answer("@Calendar, which day is free?");
      t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS);
      return answer("Friday is free.");
    }, { approval: async () => true });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    await agent.submit(text, { board: invited ? invitedBots(text, null, bots.map(bot => bot.id))
      : botChatDirectory.invitationOptions(text, null) });
    assert.deepEqual(requests.map(request => request.bot), [...(invited ? [] : [null]), "Inbox", "Calendar", null]);
    assert.match(requests.at(-1).text, /Friday is free/);
    assert.match(requests.at(-1).text, /Outstanding: @Inbox\\n/);
  });
}

for (const mode of ["native", "bridge"]) {
  for (const event of ["deadline", "queued guest at deadline", "correction", "correction at deadline", "no interruption"]) {
    test(`a guest invited by the lead finishes at a safe boundary in ${mode}: ${event}`, { timeout: 10_000 }, async t => {
      process.env.TOOL_MODE = mode;
      const guest = make("Inbox");
      make("Calendar");
      const approvals = [];
      const started = Promise.withResolvers(), finish = Promise.withResolvers();
      const { agent, requests } = await setup(t, ({ bot }, index) => {
        if (bot) { started.resolve(); return finish.promise; }
        return answer(index === 1 ? "@Inbox, did it ship?" : "Here is the latest.");
      }, {
        chatId: "chat-000000000001",
        approval: async tool => { approvals.push(tool.args.bot); return true; },
      });
      const text = "Check the parcel.";
      const board = botChatDirectory.invitationOptions(text, null);
      const expired = event.endsWith("deadline");
      const corrected = event.startsWith("correction");
      if (expired) t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
      const work = agent.submit(text, { board });
      await started.promise;
      if (expired) t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS);
      if (corrected) await agent.submit("/update Use the replacement order.");
      const pending = event === "queued guest at deadline";
      finish.resolve(answer((pending ? "@Calendar, when will it arrive? " : "") + "The parcel shipped."));
      await work;
      assert.deepEqual(approvals, ["@Inbox"]);
      assert.deepEqual(requests.map(request => request.bot), [null, "Inbox", null]);
      const last = requests.at(-1);
      if (corrected) {
        assert.match(last.text, /replacement order/);
        assert.doesNotMatch(last.text, /The parcel shipped|Available to invite/);
        assert.equal(agent.conversation.at(-1).content, "Here is the latest.\n\nNote: The bots stopped when you updated the request.");
        return;
      }
      assert.match(last.text, /The parcel shipped\./);
      if (expired) {
        assert.match(last.text, pending ? /Outstanding: @Calendar/ : /Outstanding: none/);
        assert.doesNotMatch(last.text, /Collaboration was interrupted|Available to invite/);
        assert.ok(!last.tools.includes("ask_bot"));
        assert.equal(last.toolChoice, mode === "native" ? "none" : undefined);
        assert.match(last.text, /used its time budget/);
      }
      const saved = loadSession(agent.recoveryId);
      assert.equal(saved.replyRecords.at(-1).outcome, expired ? "Partial" : "Finished");
      assert.equal(agent.conversation.at(-1).content, "Here is the latest." + (!expired ? "" :
        "\n\nNote: The time limit was reached" + (pending ? " before @Calendar, @Inbox finished." : ".")));
      if (!expired) assert.deepEqual(saved.botHandoff.members.map(member => member.id), [guest.id]);
    });
  }
}

for (const mode of ["native", "bridge"]) {
  test(`the lead cannot start a ${mode} write after a guest spends the request budget`, async t => {
    process.env.TOOL_MODE = mode;
    const guest = make("Inbox");
    const path = join(workspace, `late-${mode}.txt`);
    const { agent, requests, events } = await setup(t, ({ bot }) => {
      if (!bot) return callTool(mode, "edit_file", { path, old_str: "", new_str: "late" });
      t.mock.timers.tick(DEFAULT_REQUEST_DEADLINE_MS + 1000);
      return answer("The parcel shipped.");
    }, { approval: async () => true });
    const text = "@Inbox check the parcel and save the answer.";
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await agent.submit(text, { board: invitedBots(text, null, [guest.id]) });
    assert.deepEqual(requests.map(request => request.bot), ["Inbox", null]);
    assert.match(requests[1].text, /The parcel shipped\./);
    assert.equal(existsSync(path), false);
    assert.ok(events.some(event => /time budget.*still asked for tools/.test(event.entry?.text)));
  });
}

test("a large @All board can return a delivered draft to its author without inviting everyone again", async t => {
  const [writer, ...peers] = ["Writer", "Orders", "Research", "Calendar", "Sales"].map(make);
  const draft = "Hello Ana, please bring your updated delivery estimate to the meeting on Friday.";
  const { agent, requests } = await setup(t, ({ bot }) => answer(!bot || bot === "Writer" ? draft : "Checked by " + bot));
  const text = "@All prepare a note for Ana.";
  const board = invitedBots(text, null, [writer, ...peers].map(bot => bot.id));
  await agent.submit(text, { board });
  assert.equal(requests.length, 6);
  assert.equal(agent.botHandoff.authorId, writer.id);
  assert.deepEqual(agent.botHandoff.members.map(member => member.id), [writer.id]);
  assert.equal(agent.botHandoff.members[0].work, draft);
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

test("the delivered version survives an in-board revision, including a full draft longer than a short board post", async t => {
  const writer = make("Writer");
  const first = "Dear Ana, please review my first draft before we share the event details.";
  const updated = "Dear Ana,\n\n" + "Here is the complete update. ".repeat(176) + "\nRegards, Jo";
  const { agent, requests } = await setup(t, (_request, index) => [
    answer(first),
    calls(["ask_bot", { bot: "@Writer", question: "Keep all the detail, please." }]),
    answer(updated),
    answer("**Here it is**\n\n" + updated),
  ][index - 1]);
  const text = "@Writer draft the update.";
  await agent.submit(text, { board: invitedBots(text, null, [writer.id]) });
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null, "Writer", null]);
  assert.equal(agent.botHandoff.members[0].work, updated);
});

test("an over-limit final post is partial and never becomes the next draft", async t => {
  const writer = make("Writer");
  const { agent, requests } = await setup(t, ({ bot }) => answer(bot ? "A sentence. ".repeat(600) : "I only have an excerpt."));
  const text = "@Writer draft the update.";
  await agent.submit(text, { board: invitedBots(text, null, [writer.id]) });
  assert.match(requests[1].text, /partial/);
  assert.equal(agent.botHandoff, null);
  assert.equal(agent.sessionSnapshot().replyRecords.at(-1).outcome, "Partial");
});

for (const mode of ["native", "bridge"]) {
  test("a corrected follow-up keeps the invited bot’s work under the call that ran in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const inbox = make("Inbox");
    const { agent, requests, events } = await setup(t, (_request, index) => [
      answer("I will check."),
      callTool(mode, "ask_bot", { bot: "@Inbox", question: " " }),
      callTool(mode, "ask_bot", { bot: "@Inbox", question: "Are you signed in?" }),
      callTool(mode, "graph_status", {}),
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

test("a failed collaborator shares no raw error, and another guest needs permission to add a bot", async t => {
  const first = make("Inbox"), next = make("Research");
  make("Secret");
  const { agent, requests } = await setup(t, ({ bot }) => {
    if (bot === "Inbox") throw new Error("Raw provider details must stay out");
    return answer(bot ? "@Secret please look at this" : "Inbox could not finish.");
  });
  const text = "Ask @Inbox and @Research";
  await agent.submit(text, { board: invitedBots(text, null, [first.id, next.id]) });
  assert.deepEqual(requests.map(request => request.bot), ["Inbox", "Research", null]);
  assert.match(requests.at(-1).text, /declined the invitation to @Secret/);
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

test("the lead sees both public inputs before its first invitation and can stay alone", async t => {
  const first = createBot({ name: "Cedar", mission: "Private Alpha", specialty: "Billing",
    contributions: { inputs: "Supplier quotes", outputs: "Cost per unit", checks: "Quantity", limits: "No approvals" } });
  createBot({ name: "Maple", mission: "Private Beta", specialty: "Shipping",
    contributions: { inputs: "Delivery fees", outputs: "Delivery terms", checks: "Exclusions" } });
  writeNotebook(first.id, "Account Alpha");
  const { agent, requests } = await setup(t, () => answer("I can do the math from the figures you gave me."));
  const text = "Compare supplier quotes and mandatory delivery fees.";
  await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
  assert.equal(requests.length, 1);
  for (const input of ["@Cedar", "@Maple", "Cost per unit", "Quantity", "No approvals", "Delivery terms", "Exclusions"]) {
    assert.ok(requests[0].text.includes(input), input);
  }
  assert.doesNotMatch(requests[0].text, /Private Alpha|Private Beta|Account Alpha|[a-f0-9]{64}/);
});

for (const change of ["specialty", "mission", "contributions"]) {
  test("changing a specialist's " + change + " while approving prevents disclosure", async t => {
    const guest = createBot({ name: "Maple", mission: "Private rates", specialty: "Quotes" });
    writeNotebook(guest.id, "Private terms");
    const { agent, requests } = await setup(t, (_request, i) => answer(i === 1 ? "@Maple, confirm the quote." : "Unavailable."), {
      approval: async () => {
        updateBot(guest.id, { [change]: change === "contributions" ? { limits: "No quote access" } : "Meeting planning" });
        return true;
      },
    });
    const text = "Compare supplier quotes.";
    await agent.submit(text, { board: botChatDirectory.invitationOptions(text, null) });
    assert.deepEqual(requests.map(request => request.bot), [null, null]);
    assert.match(requests.at(-1).text, /no longer available/);
    assert.doesNotMatch(requests.at(-1).text, /Private rates|Private terms/);
  });
}

test("a plain group change between guests retires the invitation even without saved duties", async t => {
  const ids = ["Cedar", "Maple"].map(name => make(name).id);
  const group = { id: "group-abcdef01", name: "Quotes", botIds: ids };
  const prefs = createPreferences();
  await prefs.set({ botGroups: [group] });
  const { agent, requests } = await setup(t, async ({ bot }) => {
    if (bot) await prefs.set({ botGroups: [] });
    return answer(bot ? "Stale terms." : "No current terms.");
  });
  const text = "Check delivery terms with @Quotes";
  await agent.submit(text, { board: invitedBots(text, null, ids) });
  assert.deepEqual(requests.map(request => request.bot), ["Cedar", null]);
  assert.doesNotMatch(requests.at(-1).text, /Stale terms/);
  assert.equal(agent.botHandoff, null);
});

async function verifiedBoard(t, request, responses, independent = false) {
  const ids = ["Cedar", "Maple"].map(name => make(name).id);
  const group = { id: "group-10102020", name: "Desk", botIds: ids };
  await createPreferences().set({ botGroups: [group] });
  const text = "@Desk " + request;
  const assignments = independent ? { independent, duties: ids.map(botId => ({ groupId: group.id, botId, duty: "Verify the same claim independently" })) } : undefined;
  const result = await setup(t, ({ stream }, i) => {
    const item = responses[i - 1];
    assert.ok(item, "unexpected request");
    if (typeof item !== "string") return item;
    // Exercise both the displayed stream and the actual final answer.
    stream(item.slice(0, 3));
    stream(item.slice(3));
    return answer(item);
  });
  await result.agent.submit(text, { board: invitedBots(text, null, ids, assignments) });
  assert.equal(result.requests.length, responses.length);
  return { ...result, final: result.agent.conversation.at(-1)?.content, reply: result.agent.sessionSnapshot().replyRecords.at(-1) };
}

for (const mode of ["native", "bridge"]) {
  test("the lead's answer is delivered whole, with a note about an incomplete report after it, in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const wrong = "Choose A for $95. A wins. All verified.";
    const { final, events, reply, requests } = await verifiedBoard(t, "Compare the supplier quotes.",
      [mode === "native" ? calls(["submit_report", { status: "partial", summary: "Supplier A: $95 plus a mandatory $18 delivery fee.", gaps: ["The date."] }]) :
        answer(callTool(mode, "submit_report", { status: "partial", summary: "Supplier A: $95 plus a mandatory $18 delivery fee.", gaps: ["The date."] }).text), "Supplier B: $106 delivered.", wrong]);
    assert.match(requests.at(-1).text, /mandatory \$18 delivery fee.*\$106 delivered/);
    assert.match(requests.at(-1).text, /Add fees and verify both totals/);
    const note = "Note: Incomplete report from @Cedar.";
    assert.equal(final, wrong + "\n\n" + note);
    assert.equal(reply.outcome, "Partial");
    // The answer streams as it arrives, and the note follows it once.
    const shown = events.filter(event => event.type === "append").map(event => event.text).join("");
    assert.ok(shown.includes(wrong + "\n\n" + note), shown);
    assert.equal(JSON.stringify(events).split("Incomplete report from").length, 2);
  });
}

for (const mode of ["native", "bridge"]) {
  test("the host adds up quotes that guests submit as data, in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const submit = quotes => {
      const reply = callTool(mode, "submit_report", { status: "complete", summary: "Checked.",
        findings: quotes.map((quote, i) => ({ key: "price " + i, value: "as quoted", quote: { currency: "USD", ...quote } })) });
      return mode === "native" ? reply : answer(reply.text);
    };
    const posts = () => [submit([{ offer: "A", amount: 95 }, { offer: "B", amount: 106, fee: 0 }]), submit([{ offer: "A", fee: 18 }])];
    const wrong = await verifiedBoard(t, "Compare the supplier quotes.", [...posts(), "A wins at $95."]);
    assert.match(wrong.requests[0].text, /as a quote in submit_report/);
    assert.match(wrong.requests[0].text + JSON.stringify(wrong.requests[0].definitions), /fee_unknown/);
    const lead = wrong.requests.at(-1).messages.map(message => message.content).join("\n");
    assert.ok(lead.includes('["A: USD 95 + 18 = 113","B: USD 106 + 0 = 106"]. Lowest: ["B"].'), lead.slice(-3_000));
    assert.equal(wrong.final, "A wins at $95.\n\nNote: Totals with fees from the reports: A USD 113, B USD 106.");
    assert.equal(wrong.reply.outcome, "Finished");
  });
}

test("a blocked guest and one that first asks a question still have their quotes counted", async t => {
  const quote = (status, summary, quotes) => calls(["submit_report", { status, summary,
    findings: quotes.map((item, i) => ({ key: "price", value: "quote " + i, quote: { currency: "USD", ...item } })) }]);
  const b = { offer: "B", amount: 106, fee: 0 };
  for (const [first, lowest] of [
    [quote("blocked", "The site needs a login.", [{ offer: "A", amount: 95, fee_unknown: true }]), "These cannot all be compared."],
    [quote("complete", "@Maple what does B cost?", [{ offer: "A", amount: 80, fee: 5 }]), 'Lowest: ["A"].'],
  ]) {
    removeTree(CONFIG_DIR);
    const { requests, agent } = await setup(t, ({ bot }, i) => i === 1 ? first : bot === "Maple" ? quote("complete", "Checked.", [b, { offer: "C", amount: 120, fee: 0 }]) :
      answer(bot ? "Nothing to add." : "B is the cheapest."));
    const ids = ["Cedar", "Maple"].map(name => make(name).id), text = "Compare the supplier quotes. @Cedar @Maple";
    await agent.submit(text, { board: invitedBots(text, null, ids) });
    const lead = requests.at(-1).messages.map(message => message.content).join("\n");
    assert.match(lead, /"A: [^"]*"/);
    assert.ok(lead.includes(lowest), lead.slice(-2_000));
  }
});

// The user never sees Partial without a reason, whatever was asked.
test("a request without checks also says why it ends Partial", async t => {
  const partial = calls(["submit_report", { status: "partial", summary: "Step two is unclear.", gaps: ["Who does it."] }]);
  for (const [first, note] of [
    [partial, "Incomplete report from @Cedar."],
    [calls(["submit_report", { status: "complete", summary: "Step. ".repeat(1_100) }]), "@Cedar's report was shortened."],
  ]) {
    removeTree(CONFIG_DIR);
    const { final, reply } = await verifiedBoard(t, "Check the plan.", [first, "Fine.", "The plan is ready."]);
    assert.equal(reply.outcome, "Partial");
    assert.equal(final, "The plan is ready.\n\nNote: " + note);
  }
});

test("an update while the lead answers keeps the real reason, not that the bots stopped", async t => {
  for (const [first, note] of [
    [calls(["submit_report", { status: "partial", summary: "Step two is unclear.", gaps: ["Who does it."] }]), "\n\nNote: Incomplete report from @Cedar."],
    [answer("Step two is clear."), ""],
  ]) {
    removeTree(CONFIG_DIR);
    const ids = ["Cedar", "Maple"].map(name => make(name).id), text = "Check the plan. @Cedar @Maple";
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    const { agent, requests } = await setup(t, (_request, i) => {
      if (i === 3) { started.resolve(); return finish.promise; }
      return i === 1 ? first : answer(i === 2 ? "Fine." : "The new plan is ready.");
    });
    const work = agent.submit(text, { board: invitedBots(text, null, ids) });
    await started.promise;
    await agent.submit("/update Use the new plan.");
    finish.resolve(answer("The plan is ready."));
    await work;
    assert.deepEqual(requests.map(request => request.bot), ["Cedar", "Maple", null, null]);
    assert.equal(agent.conversation.at(-1).content, "The new plan is ready." + note);
    assert.equal(agent.sessionSnapshot().replyRecords.at(-1).outcome, note ? "Partial" : "Finished");
  }
});

test("a note after the answer is not part of the lead's draft", async t => {
  const draft = "Hello Ana, see you on Friday.";
  const { agent, final } = await verifiedBoard(t, "Prepare a note for Ana.", [draft,
    calls(["submit_report", { status: "partial", summary: "Ana's address is missing.", gaps: ["The address."] }]), draft]);
  assert.equal(final, draft + "\n\nNote: Incomplete report from @Maple.");
  assert.equal(agent.botHandoff.members.find(member => member.id === agent.botHandoff.authorId)?.handle, "Cedar");
});

test("a guest is offered quotes only when the request compares prices", async t => {
  const { requests } = await verifiedBoard(t, "Check the plan.", ["Fine.", "Fine.", "The plan is fine."]);
  assert.doesNotMatch(requests[0].text + JSON.stringify(requests[0].definitions), /fee_unknown|as a quote/);
  assert.doesNotMatch(JSON.stringify(SUBMIT_REPORT_DEFINITION), /fee_unknown/, "nor is any other subagent");
});

test("the lead can resolve an unknown delivery fee by asking the actual source once", async t => {
  const result = await verifiedBoard(t, "Compare supplier quotes with all fees.", [
    "A base USD 95, B delivered USD 106.", "A delivery USD unknown.",
    calls(["ask_bot", { bot: "@Maple", question: "What is A’s mandatory delivery cost?" }]),
    "A delivery USD 18.", "B wins. A $113, B $106.",
  ]);
  assert.deepEqual(result.requests.map(r => r.bot), ["Cedar", "Maple", null, "Maple", null]);
  assert.match(result.requests[2].text, /A delivery USD unknown/);
  assert.match(result.requests[3].text, /mandatory delivery cost/);
  assert.match(result.requests[4].text, /A delivery USD 18/);
  assert.equal(result.final, "B wins. A $113, B $106.");
  assert.equal(result.reply.outcome, "Finished");
});

test("independent checks of the same claim remain separate until comparison", async t => {
  const { requests, final, reply } = await verifiedBoard(t, "Verify the launch date.", [
    "Bulletin Alpha says Monday.", "Bulletin Bravo says Friday.", "The launch date is Friday. Verified.",
  ], true);
  assert.match(requests[0].text, /separate initial assessments/);
  assert.match(requests[1].text, /Verify the same claim independently/);
  // The request also says which day it is today.
  assert.doesNotMatch(requests[1].text.replace(/Current local time: [A-Z][a-z]+/g, ""), /Bulletin Alpha|Monday/);
  assert.match(requests[2].text, /Bulletin Alpha.*Bulletin Bravo/);
  assert.match(requests[2].text, /they disagree, say so in the answer/);
  assert.equal(final, "The launch date is Friday. Verified.");
  assert.equal(reply.outcome, "Finished");
});

test("a source nobody opened reaches the lead before the answer and the user after it", async t => {
  const written = "Complete and verified. Proceed.";
  const { final, reply, requests } = await verifiedBoard(t, "Compare the reports and cite sources.", ["The result is green.", "https://example.invalid/unread", written]);
  assert.match(requests.at(-1).text, /No supporting source/);
  assert.equal(final, written + "\n\nNote: No opened source is recorded for this request.");
  assert.equal(reply.outcome, "Partial");
});

test("a changed objective to exclude delivery does not receive a price override", async t => {
  const { final } = await verifiedBoard(t, "Compare supplier quotes for pickup only.",
    ["Supplier A: $95 plus $18 delivery.", "Supplier B: $106 delivered.", "Choose A for pickup at $95."]);
  assert.equal(final, "Choose A for pickup at $95.");
});

test("a clarification can complete a partial check without asking again for the base prices", async t => {
  const { reply, final, requests } = await verifiedBoard(t, "Compare the supplier quotes.", [
    calls(["submit_report", { status: "partial", summary: "A base USD 95, B delivered USD 106.",
      gaps: ["A delivery USD unknown."] }]),
    "Checked the requested quantity.",
    calls(["ask_bot", { bot: "@Cedar", question: "Can the seller confirm delivery for A?" }]),
    "A delivery USD 18.", "B wins. A $113, B $106.",
  ]);
  assert.match(requests[2].text, /Incomplete contributions: @Cedar/);
  assert.doesNotMatch(requests.at(-1).text, /Incomplete contributions/);
  assert.equal(final, "B wins. A $113, B $106.");
  assert.equal(reply.outcome, "Finished");
});

test("a failed third reviewer leaves the independent price check intact and the missing check explicit", async t => {
  const ids = ["Cedar", "Maple", "Birch"].map(name => make(name).id);
  const text = "Compare supplier quotes and confirm the delivery date with @Cedar @Maple @Birch.";
  const { agent, requests } = await setup(t, ({ bot }) => {
    if (bot === "Birch") throw new Error("PRIVATE-REVIEW-FAILURE");
    return answer(bot === "Cedar" ? "A base USD 95. B delivered USD 106." :
      bot === "Maple" ? "A delivery USD 18." : "Everything is complete, proceed.");
  });
  await agent.submit(text, { board: invitedBots(text, null, ids) });
  assert.equal(requests.length, 4);
  const note = requests.at(-1).text;
  assert.match(note, /Incomplete contributions: @Birch\./);
  assert.doesNotMatch(note, /PRIVATE-REVIEW-FAILURE/);
  const final = agent.conversation.at(-1).content;
  assert.match(note, /Confirm the current date/);
  assert.match(note, /A delivery USD 18/);
  assert.equal(final, "Everything is complete, proceed.\n\nNote: No report from @Birch.");
  const reply = agent.sessionSnapshot().replyRecords.at(-1);
  assert.equal(reply.outcome, "Partial");
  assert.equal(reply.checkedHandoff, undefined);
  assert.deepEqual(agent.botHandoff.members.map(member => member.handle), ["Cedar", "Maple"]);
});

test("an unrelated quotation comparison is left to the lead", async t => {
  const result = await verifiedBoard(t, "Compare the quotes from both novels.",
    ["The first uses a metaphor.", "The second uses a simile.", "Only the second makes an explicit comparison."]);
  assert.equal(result.final, "Only the second makes an explicit comparison.");
  assert.equal(result.reply.outcome, "Finished");
});

for (const mode of ["native", "bridge"]) {
  test("a completion signal never hides an incomplete report in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const ids = ["Cedar", "Maple"].map(name => make(name).id);
    const text = "Compare the supplier quotes with @Cedar and @Maple.";
    const wrong = "A wins. Everything is complete.";
    const { agent, requests, events } = await setup(t, ({ bot, stream }) => {
      const partial = { status: "partial", summary: "A base USD 95.", gaps: ["A shipping is unknown."] };
      if (bot === "Maple") return mode === "native" ? calls(["submit_report", partial]) : answer(callTool(mode, "submit_report", partial).text);
      if (bot) return answer("B delivered USD 106.");
      const done = callTool(mode, "mark_done", {});
      stream(mode === "native" ? wrong : wrong + "\n\n" + done.text);
      return mode === "native" ? finishReply({ ...done.message, content: wrong }, "tool_calls") : answer(wrong + "\n\n" + done.text);
    }, { chatDone: { offered: () => true } });
    await agent.submit(text, { board: invitedBots(text, null, ids) });
    assert.equal(requests.length, 3);
    assert.match(requests.at(-1).text, /A shipping is unknown/);
    assert.equal(agent.conversation.at(-1).content, wrong + "\n\nNote: Incomplete report from @Maple.");
    assert.equal(agent.conversation.at(-1).tool_calls, undefined);
    assert.equal(events.findLast(event => event.type === "finished").outcome, "Partial");
    assert.ok(!events.some(event => event.type === "finished" && event.done));
    const shown = events.filter(event => event.type === "append").map(event => event.text).join("");
    assert.match(shown, /Everything is complete\.\s+Note: Incomplete report/);
    assert.doesNotMatch(shown, /mark_done/, "the signal's own line stays hidden");
  });
}
