// A real chat manager, engine and recovery files. Only the provider is
// scripted. This fixture cannot read the user's chats or mail.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { followUpChoices, followUpIntent, followUpTarget, mentionedFollowUp } from "../src/desktop/renderer/bot-follow-up.js";
import { botMentions, botRosterHandles } from "../src/bot-mentions.js";
import { sessionText } from "../src/session-encoding.js";

agentFixture("bot-handoff");
const { CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { createBot, updateBot, writeNotebook, pendingChat } = await import("../src/bots.js");
const { createChatManager } = await import("../src/desktop/chats.js");
const { botChatDirectory } = await import("../src/desktop/bots-data.js");
const { loadSession, serializeSession, saveSession } = await import("../src/sessions.js");
const { final, callsWith } = await import("./helpers/model-replies.js");
const { addApprovalRule } = await import("../src/approvals.js");
const { checkArguments } = await import("../src/desktop/ipc/contract.js");
const { default: chatMethods } = await import("../src/desktop/ipc/chats.js");

beforeEach(() => {
  removeTree(CONFIG_DIR);
  process.env.TOOL_MODE = "native";
});

const make = name => createBot({ name, mission: name + " private role" });
const submit = chatMethods.find(method => method.channel === "chats:submit");
async function until(done) {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) assert.fail("chat did not settle");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function setup(t, profiles, respond, options = {}) {
  const requests = [], events = [];
  const manager = createChatManager({
    createAgent, bots: botChatDirectory, send: event => events.push(event),
    agentDependencies: {
      loadCustomTools: async () => [], ...options,
      executeLlmCall: async (messages, stream, signal, opts) => {
        const text = JSON.stringify(messages);
        const bot = /GIZMO BOT BOARD\\nYou are @([\w~-]+)/.exec(text)?.[1] ?? null;
        requests.push({ text, bot, signal, tools: opts.tools?.map(tool => tool.function.name) });
        const reply = await respond(bot, text, requests.length);
        return typeof reply === "string" ? final(reply) : reply;
      },
    },
  });
  t.after(() => manager.quitAll({ timeoutMs: 2000 }));
  const main = manager.start();
  await until(() => manager.configured && manager.get(main).agent.ready);
  const summaries = () => manager.list().chats;
  const summary = id => summaries().find(chat => chat.id === id);
  const choices = id => followUpChoices(summaries(), botRosterHandles(profiles), id, summary(id).botId);
  const target = (id, text, pick) => followUpTarget(choices(id), pick, text, 0);
  const open = async bot => {
    const { id } = manager.openBot(bot.id);
    await manager.whenStarted(id);
    return id;
  };
  const send = async (id, text, invitees, pick) => {
    const selected = invitees ? undefined : target(id, text, pick).handoff;
    await manager.submitDraft(...checkArguments(submit, [id, text, [], invitees, selected]));
    await until(() => ["idle", "done", "error"].includes(summary(id).status));
  };
  return { manager, main, requests, events, send, open, target, choices, summary };
}

for (const mode of ["native", "bridge"]) {
  test("a writer revises their own work twice through the same lead in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const writer = make("Writing"), lead = make("Planner");
    writeNotebook(lead.id, "Planner private note");
    writeNotebook(writer.id, "Writing private note");
    const replies = [
      "Private reply from Planner.", "Dear Kay, join us on Monday. Regards, Jin", "The invitation is ready.",
      "Hi Kay! Join us on Monday. Cheers, Jin", "I revised the invitation.",
      "Hi Kay! Join us on Friday. Cheers, Jin", "The event is now Friday.",
      "Something unrelated.",
    ];
    const { manager, requests, send, open, target, summary } = await setup(t, [writer, lead], () => replies.shift());
    const chat = await open(lead);
    await send(chat, "Private question to the lead.");
    await manager.handBackNote(chat, "Private browser hand-back.");
    await send(chat, "@Writing draft an email to Kay inviting her to our event. Sign Jin.", [writer.id]);
    const first = summary(chat).handoff;
    assert.equal(first.authorId, writer.id);
    assert.doesNotMatch(JSON.stringify(first), /Kay|Jin|Monday|private/);
    assert.deepEqual(target(chat, "Make it warmer.").handoff.botIds, [writer.id]);
    await send(chat, "Make it warmer.");
    assert.notEqual(summary(chat).handoff.replyId, first.replyId);
    await send(chat, "Actually, change Monday to Friday.");
    assert.deepEqual(requests.map(r => r.bot), [null, "Writing", null, "Writing", null, "Writing", null]);
    assert.match(requests[3].text, /Dear Kay, join us on Monday/);
    assert.match(requests[3].text, /Make it warmer/);
    assert.match(requests[5].text, /Hi Kay! Join us on Monday/);
    assert.doesNotMatch(requests[5].text, /Dear Kay/);
    assert.match(requests[6].text, /Hi Kay! Join us on Friday/);
    for (const req of requests.filter(r => r.bot)) {
      assert.match(req.text, /Sign Jin/);
      assert.match(req.text, /Writing private note/);
      assert.doesNotMatch(req.text, /Private (?:question|browser|reply)|Planner private|The invitation is ready|I revised the invitation/);
      assert.ok(!req.tools?.includes("ask_bot"));
    }
    assert.equal(pendingChat(writer.id).length, 0);
    const agent = manager.get(chat).agent;
    assert.doesNotMatch(JSON.stringify(agent.conversation), /Hi Kay|Dear Kay/);
    assert.equal(loadSession(agent.recoveryId).botHandoff.members[0].work, "Hi Kay! Join us on Friday. Cheers, Jin");
    assert.equal(target(chat, "What is 17 times 24?").handoff, undefined);
    await send(chat, "What is 17 times 24?");
    assert.equal(requests.length, 8);
    assert.doesNotMatch(requests.at(-1).text, /Hi Kay!|Dear Kay|Your earlier work/);
    assert.ok(!target(chat, "Make it shorter").handoff);
  });
}

test("a guest invited by the lead can return after approval, without repeating a one-time grant", async t => {
  const writer = make("Writer");
  const { manager, main, requests, events, send, summary } = await setup(t, [writer], (_bot, _text, i) =>
    ["@Writer, draft the email.", "Draft 1.", "Here it is.", "Draft 2.", "Updated."][i - 1]);
  await manager.submitDraft(main, "Write an email about the event.");
  await until(() => summary(main).status === "awaiting_approval");
  const prompt = events.find(e => e.type === "prompt");
  manager.answer(main, prompt.id, "approve");
  await until(() => summary(main).status === "idle");
  await send(main, "Shorter please.");
  assert.deepEqual(requests.map(r => r.bot), [null, "Writer", null, "Writer", null]);
  assert.match(requests[3].text, /Draft 1/);
  assert.equal(events.filter(e => e.type === "prompt").length, 1);
  assert.equal(summary(main).handoff.authorId, writer.id);
});

test("a writer stays responsible after consulting Calendar, even if the lead reformats the draft", async t => {
  const writer = make("Writer"), calendar = make("Calendar");
  addApprovalRule({ tool: "ask_bot", operation: "invite", decision: "allow" });
  const { main, requests, send, target, choices } = await setup(t, [writer, calendar], (_bot, _text, i) => [
    "@Writer, draft the invite.", "@Calendar, what day is the workshop?", "It is Friday.",
    "Hi Cass, our workshop is on Friday. Lee", "Your invitation for Cass is ready for Friday.",
    "Dear Cass, please join us on Friday. Lee", "Updated.",
  ][i - 1]);
  await send(main, "Write an invitation to Cass for the workshop.");
  assert.equal(choices(main).length, 3);
  const edit = "Make it more formal, but don't use the word mandatory.";
  assert.deepEqual(target(main, edit).handoff.botIds, [writer.id]);
  await send(main, edit);
  assert.deepEqual(requests.map(r => r.bot), [null, "Writer", "Calendar", "Writer", null, "Writer", null]);
  assert.match(requests[3].text, /It is Friday/);
  assert.match(requests[5].text, /Hi Cass, our workshop is on Friday/);
  assert.doesNotMatch(requests[5].text, /It is Friday|what day is the workshop/);
});

test("a usable draft with an unresolved date keeps its author and its Partial outcome through recovery", async t => {
  const writer = make("Writer");
  const { main, requests, manager, send, target } = await setup(t, [writer], (_bot, _text, i) => [
    callsWith("submit_report", { status: "complete", summary: "Hi Mara, join us on Tuesday at noon. Jules",
      gaps: ["Which Tuesday still needs confirmation."] }),
    "Drafted. Which Tuesday?", "Hi Mara, join us Friday at noon. Jules", "The invitation is ready for Friday.",
  ][i - 1]);
  await send(main, "@Writer draft an invitation for Tuesday.", [writer.id]);
  const session = loadSession(manager.get(main).agent.recoveryId);
  assert.equal(session.openTask.outcome, "Partial");
  assert.equal(session.botHandoff.members[0].partial, true);
  const edit = "Actually, change Tuesday to Friday.";
  assert.deepEqual(target(main, edit).handoff.botIds, [writer.id]);
  await send(main, edit);
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null, "Writer", null]);
  assert.match(requests[2].text, /earlier work had outstanding questions/);
  assert.match(requests[2].text, /Which Tuesday still needs confirmation/);
  assert.match(requests[2].text, /Hi Mara, join us on Tuesday at noon/);
  assert.match(requests[3].text, /Hi Mara, join us Friday at noon/);
  const updated = loadSession(manager.get(main).agent.recoveryId);
  assert.equal(updated.botHandoff.members[0].partial, undefined);
  assert.equal(updated.openTask, undefined);
});

test("the lead can recognize an indirect follow-up and invite the previous author with fresh permission", async t => {
  const writer = make("Writer"), inbox = make("Inbox");
  const { manager, main, requests, events, send, target, summary } = await setup(t, [writer, inbox], (_bot, _text, i) =>
    ["Dear Lee, please join us.", "I have a draft.", "@Writer, continue: make it more welcoming.",
      "Hi Lee, we'd love to see you!", "Here is the updated draft."][i - 1]);
  await send(main, "@Writer write a note.", [writer.id]);
  const text = "Suena un poco distante, ¿no crees?";
  assert.equal(target(main, text).handoff, undefined);
  await manager.submitDraft(main, text);
  await until(() => summary(main).status === "awaiting_approval");
  assert.equal(requests.length, 3);
  assert.match(requests[2].text, /Previous contributors in this chat: @Writer/);
  assert.doesNotMatch(requests[2].text, /Dear Lee/);
  const prompt = events.find(e => e.type === "prompt");
  assert.match(JSON.stringify(prompt), /its own previous work/);
  manager.answer(main, prompt.id, "approve");
  await until(() => summary(main).status === "idle");
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null, null, "Writer", null]);
  assert.match(requests[3].text, /Dear Lee/);
  assert.match(requests[3].text, /Suena un poco distante/);
  assert.match(requests[4].text, /Hi Lee/);
  assert.equal(summary(main).handoff.authorId, writer.id);
});

test("a normal invitation on a new topic never supplies the previous work, even with automatic invitations", async t => {
  const writer = make("Writer");
  addApprovalRule({ tool: "ask_bot", operation: "invite", decision: "allow" });
  const { main, requests, send } = await setup(t, [writer], (_bot, _text, i) =>
    ["Private old work.", "Here is one.", "@Writer, draft a new notice.", "Replacement.", "Here is another."][i - 1]);
  await send(main, "@Writer write a note.", [writer.id]);
  await send(main, "Write a new notice for a different customer.");
  assert.equal(requests[3].bot, "Writer");
  assert.doesNotMatch(requests[3].text, /Private old work|Your earlier work|Previous contributors|write a note/);
});

test("an explicit re-mention uses the named author's work only, with fresh guests starting empty", async t => {
  const writer = make("Writer"), desk = make("Desk"), profiles = [writer, desk];
  const { main, manager, requests, send, choices, summary } = await setup(t, profiles, (_bot, _text, i) =>
    ["Original private letter.", "Ready.", "Updated version.", "New detail.", "Both contributed."][i - 1]);
  await send(main, "@Writer write a note.", [writer.id]);
  const text = "@Writer, revise the opening. @Desk check the result.";
  const mentions = botMentions(text, botRosterHandles(profiles));
  const target = mentionedFollowUp(choices(main), mentions, text);
  assert.deepEqual(target.handoff.botIds, [writer.id]);
  assert.equal(target.returning, "Writer");
  const other = "@Writer, draft a new quote.";
  assert.deepEqual(mentionedFollowUp(choices(main), botMentions(other, botRosterHandles(profiles)), other), {});
  await manager.submitDraft(main, text, [], [writer.id, desk.id], target.handoff);
  await until(() => summary(main).status === "idle");
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null, "Writer", "Desk", null]);
  assert.match(requests[2].text, /Original private letter/);
  assert.match(requests[3].text, /Updated version/);
  assert.doesNotMatch(requests[3].text, /Original private letter|Your earlier work/);
});

test("a second lead can deliberately pick up a writer’s last contribution, without taking the source chat", async t => {
  const writer = make("Writer"), lead = make("Office");
  const { manager, main, requests, send, open, choices, target } = await setup(t, [writer, lead], (_bot, _text, i) =>
    ["Short letter from Writer.", "Only the first lead knows this.", "Updated letter.", "Only the second lead knows this."][i - 1]);
  await send(main, "@Writer draft a letter.", [writer.id]);
  const source = manager.get(main).agent;
  const prior = structuredClone(source.conversation);
  const other = await open(lead);
  const text = "Revise the greeting.";
  assert.equal(target(other, text).handoff, undefined, "another chat is never automatic");
  const [option] = choices(other);
  assert.equal(option.selection.chatId, main);
  await send(other, text, undefined, option.key);
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null, "Writer", null]);
  assert.match(requests[2].text, /Short letter from Writer/);
  assert.match(requests[3].text, /Updated letter/);
  for (const req of requests.slice(2)) assert.doesNotMatch(req.text, /Only the first lead knows this/);
  assert.deepEqual(source.conversation, prior);
  assert.ok(target(other, "Make it shorter.").selected.local);
});

test("a direct conversation needs an explicit choice and sends only the last visible answer back to its author", async t => {
  const writer = make("Writer");
  const { manager, main, requests, send, open, choices } = await setup(t, [writer], (_bot, _text, i) =>
    ["Unrelated first answer.", "Letter for Jay.", "Dear Jay, hello!", "Here is the revised letter."][i - 1]);
  const direct = await open(writer);
  await send(direct, "Older private prompt");
  await send(direct, "Private instructions from this chat.");
  assert.equal(choices(direct).length, 0);
  const [option] = choices(main);
  assert.ok(option.direct);
  assert.doesNotMatch(JSON.stringify(manager.get(direct).agent.botHandoff), /Jay|private/i);
  await send(main, "Change the greeting.", undefined, option.key);
  assert.match(requests[2].text, /Letter for Jay/);
  assert.doesNotMatch(requests[2].text, /Older private prompt|Private instructions from this chat|Unrelated first answer/);
  assert.doesNotMatch(requests[3].text, /Letter for Jay|Private instructions from this chat/);
});

test("only the author of a shared draft is selected, and switching to another contributor uses just their work", async t => {
  const writer = make("Writer"), research = make("Research");
  const draft = "Dear Sam, I'm writing about the two new community center plans. Would you have time for a call?";
  const { main, requests, send, choices, target } = await setup(t, [writer, research], (_bot, _text, i) =>
    [draft, "Supporting source 71.", "My suggestion is below.\n" + draft, "Source 72.", "Another fact."][i - 1]);
  await send(main, "@Writer draft a letter. @Research check the date.", [writer.id, research.id]);
  assert.deepEqual(target(main, "Make it friendlier.").handoff.botIds, [writer.id]);
  const other = choices(main).find(item => item.label === "Research");
  await send(main, "Check Friday as well.", undefined, other.key);
  assert.match(requests[3].text, /Supporting source 71/);
  assert.doesNotMatch(requests[3].text, /Dear Sam/);
});

test("no retry or unattended reuse of a stale, replaced, ineligible or explicitly dismissed handoff", async t => {
  const writer = make("Writer"), other = make("Other");
  const { main, requests, send, target, manager, summary } = await setup(t, [writer, other], bot => bot ? "Private draft." : "Ready.");
  const start = () => send(main, "@Writer draft a note.", [writer.id]);
  await start();
  const selection = target(main, "Make it shorter.").handoff;
  const attempt = (value, text = "Edit it.", ids) => manager.submitDraft(main, text, [], ids, value);
  for (const diff of [{ botIds: [other.id] }, { botIds: [writer.id, writer.id] }, { botIds: [] },
    { botIds: ["main"] }, { replyId: "not-a-reply" }, { chatId: "missing" }]) {
    await assert.rejects(attempt({ ...selection, ...diff }), /work is no longer/);
  }
  await assert.rejects(attempt(selection, "/continue"), /Check the bot/);
  await assert.rejects(attempt(selection, "@Other", [other.id]), /Check the bot/);
  await send(main, "Edit it.", undefined, "solo");
  assert.equal(requests.length, 3);
  assert.doesNotMatch(requests.at(-1).text, /Private draft|Available to invite/);
  assert.equal(summary(main).handoff, undefined);
  await start();
  await assert.rejects(attempt(selection), /work is no longer/);
  const later = target(main, "Make it shorter.").handoff;
  updateBot(writer.id, { name: "Renamed" });
  make("Writer");
  await assert.rejects(attempt(later), /bot list changed/);
  assert.equal(requests.length, 5);
});

test("the handoff survives restore, but a task reset, a report or /new retires it", async t => {
  const writer = make("Writer");
  const { main, requests, manager, send, summary, target } = await setup(t, [writer], bot => bot ? "One draft." : "Ready.");
  const start = () => send(main, "@Writer draft a note.", [writer.id]);
  await start();
  const agent = manager.get(main).agent;
  const saved = saveSession(agent.sessionSnapshot());
  await send(main, "/new");
  assert.equal(summary(main).handoff, undefined);
  await send(main, "/resume " + saved.id);
  assert.ok(target(main, "Change the opening.").handoff);
  await send(main, "Change the opening.");
  assert.match(requests[2].text, /One draft/);
  await send(main, "/task new");
  assert.equal(summary(main).handoff, undefined);
  assert.equal(loadSession(agent.recoveryId).botHandoff, undefined);
  await start();
  assert.equal(agent.postMessage({ label: "RUN REPORT", text: "New report" }), true);
  assert.equal(summary(main).handoff, undefined);
  assert.equal(loadSession(agent.recoveryId).botHandoff, undefined);
});

test("the host drops malformed or unrelated optional session metadata without losing history", async t => {
  const writer = make("Writer");
  const { main, send, manager } = await setup(t, [writer], bot => bot ? "Earlier work." : "Done.");
  await send(main, "@Writer draft a note.", [writer.id]);
  const state = manager.get(main).agent.sessionSnapshot();
  const handoff = state.botHandoff, [member] = handoff.members;
  for (const diff of [{ replyId: "different" }, { leadId: writer.id }, { direct: true }, { members: [null] }, { authorId: "main" },
    { members: [member, member] }, { members: [{ ...member, work: "x".repeat(6001) }] },
    { members: [{ ...member, work: "password=private-value-72" }] }]) {
    const saved = serializeSession({ ...state, botHandoff: { ...handoff, ...diff } });
    assert.equal(saved.botHandoff, undefined);
    assert.equal(saved.messages.at(-1).content, "Done.");
  }
  const messages = [...state.messages, { role: "user", content: "A different task." }, { role: "assistant", content: "Different answer." }];
  assert.equal(serializeSession({ ...state, messages }).botHandoff, undefined);
  assert.equal(serializeSession({ ...state, messages: state.messages.slice(0, -1) }).botHandoff, undefined);
});

test("the last draft is expendable at the session byte limit but history never is", () => {
  const chat = { messages: [{ role: "assistant", content: "Résumé" }] };
  const size = Buffer.byteLength(JSON.stringify(chat));
  const withWork = { ...chat, botHandoff: { work: "some extra text" } };
  assert.deepEqual(JSON.parse(sessionText(withWork, size)), chat);
  assert.deepEqual(JSON.parse(sessionText(withWork, 1024)), withWork);
  assert.throws(() => sessionText(withWork, size - 1), /byte limit/);
});

test("stopping an author return doesn't reuse the old work or publish a half answer", async t => {
  const writer = make("Writer");
  const pending = Promise.withResolvers();
  const { main, manager, requests, send, target, summary } = await setup(t, [writer], (bot, _text, i) =>
    i === 3 ? pending.promise : bot ? "Original draft." : "Done.");
  await send(main, "@Writer draft a note.", [writer.id]);
  const text = "Make it shorter.";
  await manager.submitDraft(main, text, [], undefined, target(main, text).handoff);
  await until(() => requests.length === 3);
  assert.equal(manager.cancel(main), true);
  pending.resolve("Late draft.");
  await until(() => ["idle", "error"].includes(summary(main).status));
  assert.ok(requests[2].signal.aborted);
  const agent = manager.get(main).agent;
  assert.equal(summary(main).handoff, undefined);
  assert.equal(loadSession(agent.recoveryId).botHandoff, undefined);
  assert.doesNotMatch(JSON.stringify(agent.conversation), /Late draft/);
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null, "Writer"]);
});

test("a saved denial applies again before returning a guest", async t => {
  const writer = make("Writer");
  const { main, send, requests, summary } = await setup(t, [writer], bot => bot ? "Earlier work." : "Done.");
  await send(main, "@Writer draft a note.", [writer.id]);
  addApprovalRule({ tool: "ask_bot", decision: "deny" });
  await send(main, "Make it warmer.");
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null, null]);
  assert.match(requests.at(-1).text, /Collaboration was not approved/);
  assert.equal(summary(main).handoff, undefined);
});

test("an explicit Ask rule for invitations pauses an author return and a profile change during that wait blocks it", async t => {
  const writer = make("Writer");
  const { main, manager, send, requests, events, target, summary } = await setup(t, [writer], bot => bot ? "Earlier work." : "Done.");
  await send(main, "@Writer draft a note.", [writer.id]);
  addApprovalRule({ tool: "ask_bot", operation: "invite", decision: "ask" });
  const text = "Make it warmer.";
  await manager.submitDraft(main, text, [], undefined, target(main, text).handoff);
  await until(() => summary(main).status === "awaiting_approval");
  assert.equal(requests.length, 2);
  updateBot(writer.id, { name: "Renamed" });
  manager.answer(main, events.find(e => e.type === "prompt").id, "approve");
  await until(() => summary(main).status === "idle");
  assert.deepEqual(requests.map(r => r.bot), ["Writer", null, null]);
  assert.match(requests.at(-1).text, /no longer available/);
  assert.equal(summary(main).handoff, undefined);
});

test("handoff IPC accepts only bounded identifiers and a solo choice", () => {
  const id = "chat-0123456789ab", replyId = "12345678-1234-1234-1234-123456789abc";
  const args = value => checkArguments(submit, [id, "text", [], undefined, value]);
  const valid = { chatId: id, replyId, botIds: ["main", "aabbccdd"] };
  assert.deepEqual(args(valid).at(-1), valid);
  assert.equal(args("solo").at(-1), "solo");
  for (const bad of [null, "auto", false, {}, { ...valid, answer: "untrusted" }, { ...valid, botIds: [] },
    { ...valid, chatId: "x" }, { ...valid, botIds: ["main", "main"] }, { ...valid, botIds: ["main", "1234"] },
    { ...valid, botIds: ["main", "11111111", "22222222", "33333333", "44444444"] }]) assert.throws(() => args(bad));
});

test("the composer suggests revisions, keeps explicit work-alone requests private and skips other topics", () => {
  for (const text of ["Make it warmer.", "Please make the second paragraph shorter.", "Can we change Monday to Friday?",
    "Actually, try again.", "More concise", "Now please revise the email.", "Use the first one instead.", "Keep going.",
    "Change the date to Thursday.", "Less stiff", "Please change the greeting to Hello.", "Change that address to team@example.org instead.",
    "Make it warmer without using a greeting.", "Make it shorter. Don't use the word urgent."]) {
    assert.equal(followUpIntent(text), "continue", text);
  }
  for (const text of ["Do it yourself.", "Make it shorter, but work alone.", "No other bots.",
    "Make it shorter without inviting anyone.", "Don't ask any other bots.", "Make it warmer but do not use another specialist."]) {
    assert.equal(followUpIntent(text), "solo", text);
  }
  for (const text of ["New task: make it shorter.", "What time is it?", "Write a new email.", "Thanks!", "/continue", "@Research edit this.",
    "Change my password to something new.", "Move my meeting to Monday.", "How about a flight to Miami?",
    "Update my calendar for this week.", "Continue reading my inbox.", "Make it shorter. password=private-example-72"]) {
    assert.equal(followUpIntent(text), null, text);
  }
});
