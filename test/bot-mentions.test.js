import test from "node:test";
import assert from "node:assert/strict";
import { botRosterHandles, botMentions, matchingBots, insertMention, removeMention, isBotRetry, MAIN_BOT_IDENTITY } from "../src/bot-mentions.js";
import { MAX_BOTS } from "../src/bot-tasks.js";
import { methodForChannel } from "../src/desktop/ipc/index.js";
import { passes } from "../src/desktop/ipc/contract.js";

const bot = (num, name) => ({ id: String(num).padStart(8, "0"), name });
const inbox = bot(1, "Inbox"), research = bot(2, "Research"), desk = bot(3, "🌸 Jane’s Desk"), news = bot(4, "杭州快讯");
const peers = botRosterHandles([inbox, research, desk, news]).slice(1);
const ids = (text, members = peers) => botMentions(text, members).invited.map(member => member.id);

test("only a whole retry request can restore a failed edit, including after an explicit address", () => {
  for (const text of ["Actually, try again.", "Now retry.", "Could you please try it again?", "@Research,\nnow retry, please!"]) {
    assert.equal(isBotRetry(text), true, text);
  }
  for (const text of ["Try again with a different date.", "Now retry and change the greeting.", "@Research-retry", "@Research.retry"]) {
    assert.equal(isBotRetry(text), false, text);
  }
});

test("a specialty suggests a match after name matches and never grants an invitation", () => {
  const profiles = botRosterHandles([{ ...desk, specialty: "Contract review" }, bot(7, "Review team")]);
  const selection = botMentions("@review", profiles, 7);
  assert.deepEqual(selection.recipients, []);
  assert.deepEqual(matchingBots(profiles, selection).map(bot => bot.name), ["Review team", desk.name]);
  assert.deepEqual(ids("@Jane-s-Desk", profiles), [desk.id]);
});

test("an inferred specialty works in @ search without exposing instructions or inviting a match", () => {
  const roster = botRosterHandles([{ ...desk, mission: "Track shipments for Northwind.", inferredSpecialty: "Order tracking" }]);
  const selection = botMentions("@order", roster, 6);
  assert.deepEqual(selection.recipients, []);
  assert.deepEqual(matchingBots(roster, selection).map(bot => bot.id), [desk.id]);
  assert.deepEqual(matchingBots(roster, botMentions("@northwind", roster, 10)), []);
  assert.doesNotMatch(JSON.stringify(roster), /Northwind|shipments/);
});

test("bot mentions use whole handles in first-mentioned order including non-Latin names", () => {
  assert.deepEqual(peers.map(bot => bot.handle), ["Inbox", "Research", "Jane-s-Desk", "杭州快讯"]);
  assert.deepEqual(ids("🫶 (@杭州快讯), @inbox: ask @research? Ask @Inbox again.\n@Jane-s-Desk!"),
    [news.id, inbox.id, research.id, desk.id]);
  assert.deepEqual(ids("Reach @Gizmo and @Inbox"), [inbox.id]);
  assert.deepEqual(ids("@Gizmo!", [MAIN_BOT_IDENTITY].map(member => ({ ...member, handle: member.name }))), ["main"]);
  assert.deepEqual(ids("@Inbox-2 @Inbox_2026 @Inbox.com @Inbox/name @Inbox@research @Inbox2 @Inbox~bad"), []);
});

test("commands, addresses, escapes, URLs, quotations and pasted code don't invite bots", () => {
  for (const text of ["    /learn @Inbox", "/continue Check @Inbox", "user@Inbox user@Inbox.gov https://test/@Inbox",
    "\\@Inbox and '@Inbox' >@Inbox", "> @Inbox\n  > ask @Research", "\x60do @Inbox\x60 @Research.test",
    "\x60\x60\x60js\n @Research\n\x60\x60\x60", "~~~\n@Research\n~~~", "![@Inbox](file)", "(@Research.gov/abc)"]) {
    assert.deepEqual(ids(text), [], text);
  }
  assert.deepEqual(ids("\x60\x60\x60txt\n@Inbox\n\x60\x60\x60\n@Research."), [research.id]);
});

test("a quoted command travels outside the follow-up and invitation parser", async () => {
  const { checkArguments } = await import("../src/desktop/ipc/contract.js");
  const { busyInputAction } = await import("../src/desktop/renderer/composer-input.js");
  const question = "Why is this example here?";
  const quote = { conversationId: "current", replyId: "11111111-1111-1111-1111-111111111111",
    digest: "a".repeat(64), start: 16, text: "/stop @Inbox report.pdf" };
  const method = methodForChannel("chats:task-update");
  const args = ["chat-0123456789ab", "task", question, quote];
  const [, , text, reference] = checkArguments(method, args);
  assert.equal(busyInputAction(text, []), "update");
  assert.deepEqual(ids(text), []);
  assert.equal(reference.text, quote.text);
  const posted = checkArguments(methodForChannel("chats:submit"), [args[0], "@Research " + question, [], [research.id], undefined, quote]);
  assert.deepEqual(ids(posted[1]), [research.id]);
  assert.deepEqual(posted.slice(3), [[research.id], undefined, quote]);
  for (const invalid of [null, { replyId: "" }, { start: -1 }, { start: 1.2 }, { text: "x".repeat(4001) }, { text: "\ud83d" }, { path: "report.pdf" }]) {
    assert.throws(() => checkArguments(method, [...args.slice(0, 3), invalid === null ? null : { ...quote, ...invalid }]), /passage/);
  }
});

test("duplicate, punctuation-only and reserved names get usable stable handles", () => {
  const copy = bot(5, "INBOX"), other = bot(6, "Gizmo"), blank = bot(7, "💫"), slug = bot(8, "Inbox~00000001");
  const bots = [inbox, copy, other, blank, slug];
  const roster = botRosterHandles(bots);
  assert.equal(new Set(roster.map(member => member.handle.toLowerCase())).size, roster.length);
  assert.deepEqual(ids("@Inbox", roster), []);
  assert.deepEqual(ids("@Gizmo @Inbox~00000001 @INBOX~00000005 @Gizmo~00000006 @bot @Inbox-00000001", roster),
    ["main", inbox.id, copy.id, other.id, blank.id, slug.id]);
  assert.deepEqual(botRosterHandles(bots.reverse()).slice(1).reverse(), roster.slice(1));
});

test("picker follows the caret, skips prior invitations and removes repeated mentions together", () => {
  const draft = "🌐 @Inbox and @re for @Inbox please";
  const selection = botMentions(draft, peers, draft.indexOf("@re") + 3);
  assert.equal(draft.slice(selection.active.start, selection.active.end), "@re");
  assert.deepEqual(matchingBots(peers, selection).map(bot => bot.id), [research.id]);
  assert.equal(removeMention(draft, selection.invited[0]).text, "🌐 and @re for please");
  assert.equal(botMentions(draft, peers, draft.length).active, null);
  assert.equal(matchingBots(peers, botMentions("@Inbox @", peers, 8)).length, peers.length - 1);
  assert.equal(matchingBots(peers, botMentions("@Inbox", peers, 6))[0].id, inbox.id);
  assert.equal(botMentions("/learn @", peers, 8).active, null);
  assert.equal(botMentions("me@", peers, 3).active, null);
});

test("typed prefixes come first and toolbar insertion preserves the suffix and caret", () => {
  const roster = botRosterHandles([bot(5, "Writing"), research]);
  assert.deepEqual(matchingBots(roster, botMentions("@r", roster, 2)).map(bot => bot.name), ["Research", "Writing"]);
  assert.deepEqual(matchingBots(roster, botMentions("@g", roster, 2)).map(bot => bot.name), ["Gizmo", "Writing"]);
  const marker = insertMention("Check here.", { start: 6, end: 6 });
  assert.deepEqual(marker, { text: "Check @ here.", caret: 7 });
  const { active } = botMentions(marker.text, peers, marker.caret);
  assert.deepEqual(insertMention(marker.text, active, "Inbox"), { text: "Check @Inbox here.", caret: 13 });
  assert.deepEqual(insertMention("Ask @in, please", { start: 4, end: 7 }, "Inbox"), { text: "Ask @Inbox, please", caret: 10 });
  assert.deepEqual(insertMention("Hi", { start: 2, end: 2 }), { text: "Hi @", caret: 4 });
});

test("a toolbar invite leaves code and quoted examples intact", () => {
  for (const [text, offset] of [["> @Inbox says this", 0], ["\x60\x60\x60js\n@Inbox\n\x60\x60\x60", 6],
    ["Use \x60@Inbox\x60", 8], ["   ~~~\n@Inbox\n~~~", 1]]) {
    const marker = insertMention(text, { start: offset, end: offset });
    const { active, invited } = botMentions(marker.text, peers, marker.caret);
    assert.ok(active);
    assert.deepEqual(invited, [], "a quoted example must never become an invitation");
    const next = insertMention(marker.text, active, research.name);
    assert.equal(next.text, "@Research\n" + text);
    assert.deepEqual(ids(next.text), [research.id]);
  }
  const marker = insertMention("Discuss .pdf files", { start: 8, end: 8 });
  assert.equal(marker.text, "Discuss @ .pdf files");
  assert.ok(botMentions(marker.text, peers, marker.caret).active);
});

test("removing all of a bot's mentions maps both ends of a selection to the remaining text", () => {
  const text = "Hi @Inbox with @Research and @Inbox later";
  const target = botMentions(text, peers).invited[0];
  const kept = "Hi with @Research and later";
  for (const [from, to, start, end] of [[0, 0, 0, 0], [4, 7, 3, 3], [2, 12, 2, 5],
    [10, 14, 3, 7], [20, 33, 13, 22], [text.length, text.length, kept.length, kept.length]]) {
    assert.deepEqual(removeMention(text, target, from, to), { text: kept, start, end });
  }
  const long = "@Inbox ".repeat(12000) + "👋";
  const { invited } = botMentions(long, peers);
  assert.deepEqual(removeMention(long, invited[0], long.length), { text: "👋", start: 2, end: 2 });
});

test("only distinct, bounded bot ids cross the bridge", () => {
  const { check } = methodForChannel("chats:submit").params.find(param => param.name === "invitees");
  const valid = ids => passes(check, ids);
  const roster = Array.from({ length: MAX_BOTS }, (_, index) => bot(index, "Test").id);
  assert.equal(valid(["main", inbox.id]), true);
  assert.equal(valid(roster), true);
  for (const list of [null, {}, "", ["@Inbox"], ["group-all"], [inbox], [[], []], ["main", "main"], ["main", ...roster]]) {
    assert.equal(valid(list), false);
  }
});
