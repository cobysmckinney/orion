import test from "node:test";
import assert from "node:assert/strict";
import { invitedDuties } from "../src/bot-duties.js";
import { botGroups, editGroup, groupRoster, MAX_GROUPS, moveToGroup } from "../src/bot-groups.js";
import { ALL_GROUP_ID, botMentions, botRosterHandles, canInviteMore, insertMention, invitationPeers, invitationProblem, matchingBots, menuInvitation, removeMention } from "../src/bot-mentions.js";
import { botForShortcut, findBots, groupedRoster } from "../src/desktop/renderer/bots-view.js";

const roster = botRosterHandles(["Inbox", "Research", "Sales", "Calendar", "Projects"]
  .map((name, i) => ({ id: String(i + 1).padStart(8, "0"), name })));
const [main, inbox, research, sales, calendar, projects] = roster;
const admin = { id: "group-00000001", name: "Admin Team", botIds: [inbox.id, research.id] };
const ops = { id: "group-00000002", name: "Operations", botIds: [sales.id] };
const ids = list => list.map(item => item.id);
const resolved = groups => groupRoster(groups, roster);

test("group names, ids and assignments are unambiguous and bounded", () => {
  const strict = groups => botGroups(groups, { strict: true });
  assert.deepEqual(strict([{ ...admin, name: "   Admin Team " }]), [admin]);
  for (const changes of [
    { id: "main" }, { id: admin.id }, { id: "../invalid" }, { name: "" }, { name: "a".repeat(61) },
    { name: "🗒️" }, { name: "Admin\nTeam" }, { name: "ＡＤＭＩＮ--team" }, { botIds: "main" },
    { botIds: [admin.id] }, { botIds: [inbox.id] }, { botIds: ["main", "main"] }, { botIds: Array(1) },
    { botIds: ids(roster.slice(1)) }, { members: [inbox] },
  ]) assert.throws(() => strict([admin, { ...ops, ...changes }]), /Invalid bot groups/);
  const many = Array.from({ length: MAX_GROUPS + 1 }, (_, i) => ({
    id: "group-" + String(i).padStart(8, "0"), name: "Team " + i, botIds: [],
  }));
  assert.throws(() => strict(many), /Invalid bot groups/);
  assert.equal(botGroups(many).length, MAX_GROUPS);
  assert.deepEqual(botGroups([null, { ...admin, botIds: [main.id, "bad"] }, ops]), [ops]);
});

test("edits, drops, moving out and deletion leave each bot in the sidebar once", () => {
  const saved = editGroup(resolved([admin]), { id: ops.id, name: ops.name, botIds: [] });
  const groups = resolved(saved);
  const moved = moveToGroup(groups, inbox.id, groups[1]);
  assert.deepEqual(moved, [{ ...admin, botIds: [research.id] }, { ...ops, botIds: [inbox.id] }]);
  assert.equal(moveToGroup(groups, inbox.id, groups[0]), null);
  assert.equal(moveToGroup(groups, sales.id, null), null);
  assert.deepEqual(moveToGroup(resolved(moved), inbox.id, null), moved.map(group => group.id === ops.id ? { ...group, botIds: [] } : group));
  const renamed = editGroup(resolved(moved), { ...ops, name: "Planning", botIds: [research.id, sales.id] });
  assert.deepEqual(renamed[0].botIds, []);
  assert.equal(renamed[1].name, "Planning");
  const remaining = editGroup(resolved(renamed), { id: ops.id });
  assert.deepEqual(ids(groupedRoster(roster, remaining).others), ids(roster.slice(1)));
  const full = resolved([{ ...admin, botIds: ids(roster.slice(1, 5)) }]);
  assert.throws(() => moveToGroup(full, projects.id, full[0]), /up to 4/);
});

test("group and compact orders agree with shortcut and search results, including Gizmo", () => {
  const { groups, ordered, mainGrouped } = groupedRoster(roster, [ops, { ...admin, botIds: [research.id, main.id] }]);
  assert.equal(mainGrouped, true);
  assert.deepEqual(ids(groups), [admin.id, ops.id]);
  assert.deepEqual(ids(groups[0].members), [main.id, research.id]);
  assert.deepEqual(ids(ordered), [research.id, sales.id, inbox.id, calendar.id, projects.id]);
  assert.equal(botForShortcut(ordered, main.id, "next-chat"), research.id);
  assert.equal(botForShortcut(ordered, main.id, "chat-number", 2), sales.id);
  for (const query of ["Admin Team", "@admin-team", "@ad", "team admin"]) {
    assert.deepEqual(ids(findBots(main, ordered, query, groups)), [main.id, research.id]);
  }
  assert.deepEqual(ids(findBots(main, ordered, "@admin research", groups)), [research.id]);
});

test("members follow bot ids through renames and a new bot with the old name never replaces one", () => {
  const changed = botRosterHandles([{ ...inbox, name: "Updates" }, { ...sales, name: research.name }]);
  const [group] = groupRoster([admin], changed);
  assert.deepEqual(group.members.map(bot => bot.name), ["Updates"]);
  assert.deepEqual(ids(group.members), [inbox.id]);
});

test("an edit preserves other groups' saved members while the directory is incomplete", () => {
  const partial = roster.filter(bot => bot.id !== research.id);
  const groups = groupRoster([admin, ops], partial);
  assert.deepEqual(ids(groups[0].members), [inbox.id]);
  const renamed = editGroup(groups, { ...ops, name: "Projects" });
  assert.deepEqual(renamed[0], admin);
  assert.deepEqual(ids(resolved(renamed)[0].members), admin.botIds);
  const moved = moveToGroup(groups, inbox.id, groups[1]);
  assert.deepEqual(moved[0].botIds, [research.id]);
  assert.deepEqual(moved[1].botIds, [sales.id, inbox.id]);
  assert.deepEqual(moveToGroup(groups, inbox.id, null)[0].botIds, [research.id]);
});

test("a missing bot keeps its place through edits and drops but never leads to a partial invitation", () => {
  const partial = roster.filter(bot => bot.id !== research.id);
  const groups = groupRoster([admin, ops], partial);
  assert.equal(groups[0].unavailable, 1);
  const renamed = editGroup(groups, { ...groups[0], name: "Team" });
  assert.deepEqual(renamed[0].botIds, admin.botIds);
  const moved = moveToGroup(groups, calendar.id, groups[0]);
  assert.deepEqual(moved[0].botIds, [...admin.botIds, calendar.id]);
  const peers = invitationPeers(partial, groups);
  assert.match(invitationProblem(botMentions("@Admin Team", peers)), /unavailable/);
  assert.equal(invitationProblem(botMentions("@Admin Team", invitationPeers(roster, resolved(moved)))), "");
  const full = groupRoster([{ ...admin, botIds: [inbox.id, research.id, sales.id, calendar.id] }], partial);
  assert.throws(() => moveToGroup(full, projects.id, full[0]), /up to 4/);
  // Confirmed bot deletion uses the saved preferences, even after the row is gone.
  assert.deepEqual(moveToGroup([admin, ops], research.id, null), [{ ...admin, botIds: [inbox.id] }, ops]);
});

test("a group cannot take a bot's handle, including the lead and duplicate bot names", () => {
  const people = botRosterHandles([inbox, { ...sales, name: "INBOX" }, research]);
  for (const name of ["Gizmo", "Inbox", "Research"]) {
    const [group] = groupRoster([{ ...admin, name }], people);
    assert.equal(group.handle, name + "~group");
    const peers = invitationPeers(people, [group], research.id);
    assert.ok(!ids(botMentions("@" + name, peers).invited).includes(group.id));
    assert.deepEqual(ids(botMentions("@" + group.handle, peers).recipients), [inbox.id]);
  }
});

test("autocomplete, recipient preview and chip removal treat a group as one mention", () => {
  const peers = invitationPeers(roster, resolved([admin, ops]), main.id);
  const draft = "Review with @adm";
  const parsed = botMentions(draft, peers, draft.length);
  const choices = matchingBots(peers, parsed);
  assert.deepEqual(ids(choices), [admin.id]);
  assert.equal(insertMention(draft, parsed.active, choices[0].handle).text, "Review with @Admin-Team ");
  const text = "Ask @Research @Admin-Team and @Operations with @admin-team again";
  const mentions = botMentions(text, peers);
  assert.deepEqual(ids(mentions.invited), [research.id, admin.id, ops.id]);
  assert.deepEqual(ids(mentions.recipients), [research.id, inbox.id, sales.id]);
  assert.equal(invitationProblem(mentions), "");
  const removed = removeMention(text, mentions.invited[1]);
  assert.equal(removed.text, "Ask @Research and @Operations with again");
  assert.deepEqual(ids(botMentions(removed.text, peers).recipients), [research.id, sales.id]);
  const next = "@Admin-Team @";
  assert.deepEqual(ids(matchingBots(peers, botMentions(next, peers, next.length))), [sales.id, calendar.id, projects.id, ops.id]);
});

test("removing the group chip clears its duties even with the same people in the same order", () => {
  const peers = invitationPeers(roster, resolved([admin, ops]), main.id);
  const text = "@Admin-Team @Inbox @Research";
  const first = botMentions(text, peers);
  const remaining = botMentions(removeMention(text, first.invited[0]).text, peers);
  const plan = { duties: [{ groupId: admin.id, botId: inbox.id, duty: "Find due dates" }] };
  assert.equal(invitationProblem(first), "");
  assert.equal(invitationProblem(remaining), "");
  assert.deepEqual(ids(first.recipients), ids(remaining.recipients));
  assert.equal(invitedDuties(plan, first.invited), plan);
  assert.equal(invitedDuties(plan, remaining.invited), null);
  const both = { duties: [...plan.duties, { groupId: ops.id, botId: sales.id, duty: "Find orders" }] };
  assert.deepEqual(invitedDuties(both, first.invited), plan);
  assert.equal(invitedDuties({ ...both, savedId: "saved" }, first.invited), null);
  assert.equal(invitedDuties(plan, botMentions("@All", peers).invited), null);
});

test("All is a single removable invitation to every other bot, independent of sidebar assignments", () => {
  const peers = invitationPeers(roster);
  const choices = text => matchingBots(peers, botMentions(text, peers, text.length));
  const [first] = choices("@");
  const all = peers.find(bot => bot.id === "group-all");
  assert.equal(first.id, inbox.id, "Tab still defaults to one bot");
  assert.equal(all.name, "All");
  assert.equal(all.handle, "All");
  assert.deepEqual(ids(all.members), ids(roster.slice(1)));
  for (const draft of ["@", "@a", "@al", "@All", "@ＡＬＬ"]) assert.ok(!choices(draft).includes(all), draft);
  assert.deepEqual(choices("@Inbox @Research @Sales @Calendar @"), []);
  assert.deepEqual(choices("@Inbox @Research @Sales @Calendar @Projects @"), []);
  assert.deepEqual(choices("@All @"), []);
  const text = "Ask @Research @ALL and @Admin-Team @all please.";
  const grouped = invitationPeers(roster, resolved([admin, ops]), inbox.id);
  const parsed = botMentions(text, grouped);
  assert.deepEqual(ids(parsed.invited), [research.id, all.id, admin.id]);
  assert.deepEqual(ids(parsed.recipients), [research.id, main.id, sales.id, calendar.id, projects.id]);
  assert.equal(invitationProblem(parsed), "");
  const removed = removeMention(text, parsed.invited[1]);
  assert.equal(removed.text, "Ask @Research and @Admin-Team please.");
  assert.deepEqual(ids(botMentions(removed.text, grouped).recipients), [research.id]);
  const solo = invitationPeers([main]);
  assert.deepEqual(matchingBots(solo, botMentions("@", solo, 1)), []);
  assert.match(invitationProblem(botMentions("@All", solo)), /no other bots/);
});

test("All cannot widen an existing bot or group mention, including a lead or a duplicate name", () => {
  const named = { ...sales, name: "ＡＬＬ" };
  for (const [people, groups, lead, expected] of [
    [botRosterHandles([named, inbox]), [], main.id, [sales.id]],
    [botRosterHandles([named, inbox]), [], sales.id, []],
    [botRosterHandles([named, { ...inbox, name: "All" }]), [], main.id, []],
    [roster, resolved([{ ...admin, name: "all" }]), main.id, admin.botIds],
  ]) {
    const peers = invitationPeers(people, groups, lead);
    const original = botMentions("@All", peers);
    assert.deepEqual(ids(original.recipients), expected);
    assert.equal(original.inviteAll, false);
    const all = peers.find(bot => bot.handle === "All~everyone");
    assert.equal(all.name, "All");
    for (const draft of ["@", "@al", "@All", "@All~ev", "@All~everyone"]) {
      assert.ok(!matchingBots(peers, botMentions(draft, peers, draft.length)).includes(all), draft);
    }
    assert.deepEqual(ids(botMentions("@All~everyone", peers).recipients), ids(people).filter(id => id !== lead));
  }
  const saved = invitationPeers(roster, resolved([{ ...admin, name: "All" }]));
  assert.equal(matchingBots(saved, botMentions("@al", saved, 3))[0].id, admin.id);
  const peers = invitationPeers(roster, resolved([{ ...admin, name: "All Hands" }]));
  assert.deepEqual(ids(botMentions("@All Hands", peers).recipients), admin.botIds);
  assert.deepEqual(ids(botMentions("@All, please", peers).recipients), ids(roster.slice(1)));
});

test("typing a bot's name starting with All cannot silently invite everyone", () => {
  const people = botRosterHandles([{ ...sales, name: "All Stars" }, inbox, research]);
  for (const lead of [main.id, sales.id]) {
    const peers = invitationPeers(people, [], lead);
    const options = matchingBots(peers, botMentions("@All", peers, 4));
    assert.deepEqual(options.map(option => option.handle), lead === sales.id ? [] : ["All-Stars"]);
    assert.match(invitationProblem(botMentions("Check with @all stars.", peers)), /comma/);
    assert.deepEqual(ids(botMentions("@All-Stars please", peers).recipients), lead === sales.id ? [] : [sales.id]);
    for (const message of ["@All", "@All, stars please.", "@All start here"]) {
      const parsed = botMentions(message, peers);
      assert.equal(invitationProblem(parsed), "");
      assert.deepEqual(ids(parsed.recipients), ids(people).filter(id => id !== lead));
    }
  }
});

test("a missing All group and a bare @ after four names never offer a broadcast to eight people", () => {
  const people = botRosterHandles(Array.from({ length: 8 }, (_, index) => ({
    id: String(index).padStart(8, "0"), name: "Bot" + index,
  })));
  for (const botIds of [["deadbeef"], ["deadbeef", people[1].id]]) {
    const groups = groupRoster([{ ...admin, name: "All", botIds }], people);
    const peers = invitationPeers(people, groups);
    for (const draft of ["@All", "@Bot0 @Bot1 @Bot2 @Bot3 @", "@Bot0 @Bot1 @Bot2 @Bot3 @al"]) {
      const mentions = botMentions(draft, peers, draft.length);
      assert.deepEqual(matchingBots(peers, mentions), [], draft);
      assert.equal(mentions.inviteAll, false);
      if (draft === "@All") assert.match(invitationProblem(mentions), /unavailable/);
      else assert.equal(mentions.recipients.length, 4);
    }
    const broadcast = botMentions("@All~everyone", peers);
    assert.deepEqual(ids(broadcast.recipients), ids(people.slice(1)));
    assert.equal(broadcast.inviteAll, true);
    assert.match(invitationProblem(botMentions("@All @All~everyone", peers)), /unavailable/);
  }
});

test("the limit menu replaces one repeated name or the full set with a saved group without editing examples", () => {
  const peers = invitationPeers(roster, resolved([admin]));
  const draft = "@Inbox ask @Research and @Sales. @Inbox call @Calendar. Keep `@Inbox`. @";
  const mentions = botMentions(draft, peers, draft.length);
  assert.equal(canInviteMore(mentions, roster.length - 1), false);
  const marker = menuInvitation(draft, peers, draft.length, [mentions.invited[0]]);
  const remaining = botMentions(marker.text, peers, marker.caret);
  assert.deepEqual(ids(remaining.recipients), [research.id, sales.id, calendar.id]);
  assert.equal(remaining.active.word, "");
  const replaced = insertMention(marker.text, remaining.active, projects.handle);
  assert.deepEqual(ids(botMentions(replaced.text, peers).recipients), [projects.id, research.id, sales.id, calendar.id]);
  assert.equal(replaced.text, "@Projects ask @Research and @Sales. call @Calendar. Keep `@Inbox`. ");
  const group = peers.find(bot => bot.id === admin.id);
  const switched = menuInvitation(draft, peers, draft.length, mentions.invited, group);
  assert.deepEqual(ids(botMentions(switched.text, peers).recipients), admin.botIds);
  assert.ok(switched.text.includes("Keep `@Inbox`."));
  assert.equal(botMentions(switched.text, peers).inviteAll, false);
});

test("the explicit broadcast command keeps named assignments and wins over a following group name", () => {
  for (const name of ["All", "All Hands"]) {
    const peers = invitationPeers(roster, resolved([{ ...admin, name }]));
    const all = peers.find(bot => bot.id === ALL_GROUP_ID);
    const pending = "@Inbox draft. @Sales check. @";
    for (const [draft, at] of [[pending, pending.length], ["Hands up.", 0], ["> @Inbox is an example", 5]]) {
      const next = menuInvitation(draft, peers, at, [], all);
      const parsed = botMentions(next.text, peers);
      assert.equal(parsed.inviteAll, true, next.text);
      assert.equal(invitationProblem(parsed), "");
      assert.equal(parsed.recipients.length, roster.length - 1);
      assert.ok(next.text.includes(draft.replace(/@$/, "")));
      assert.ok(!parsed.invited.some(bot => bot.id === admin.id));
    }
    const inside = menuInvitation("@Inbox draft. @Sales check.", peers, 3, [], all);
    assert.deepEqual(ids(botMentions(inside.text, peers).invited), [inbox.id, ALL_GROUP_ID, sales.id],
      "the command never splits an existing handle at the caret");
  }
});

test("a saved group name that needs an exact handle cannot turn into a broadcast", () => {
  for (const name of ["All Sales & Ops", "All Staff (EU)", "All  Stars", "All: Support", "All\u00a0Hands"]) {
    const [group] = resolved([{ ...admin, name }]);
    const peers = invitationPeers(roster, [group]);
    for (const typed of [name, name.toLowerCase().replace(/\s+/g, " "), name.replace(/\s+/g, "   ")]) {
      assert.match(invitationProblem(botMentions(`Ask @${typed} to check.`, peers)), /group.*comma/, typed);
    }
    const selected = botMentions(`Ask @${group.handle} to check.`, peers);
    assert.equal(invitationProblem(selected), "");
    assert.deepEqual(ids(selected.recipients), admin.botIds);
    assert.equal(invitationProblem(botMentions("@All, check the dates.", peers)), "");
    assert.equal(invitationProblem(botMentions("@All\nSales & Ops check in.", peers)), "");
  }
});

test("an ambiguous name stays private with punctuation or only its first words typed", () => {
  const peers = invitationPeers(roster, resolved([{ ...admin, name: "All Sales & Ops" }, { ...ops, name: "All Hands" }]));
  for (const draft of ["@All Sales & Ops's notes", "@All Sales & Ops’s notes", "@All Sales & Ops—check",
    "@All Sales & Ops- check", "@All Sales &Ops", "@All Sales and Ops", "@All Sales", "@All Hands’ update"]) {
    assert.match(invitationProblem(botMentions(draft, peers)), /group.*comma/, draft);
  }
  for (const draft of ["@All salespeople", "@All, Sales & Ops", "@All\nSales & Ops", "@All @Sales", "@All handstand"]) {
    const parsed = botMentions(draft, peers);
    assert.equal(invitationProblem(parsed), "", draft);
    assert.deepEqual(ids(parsed.recipients), ids(roster.slice(1)), draft);
  }
  assert.deepEqual(ids(botMentions("@All Hands check in.", peers).recipients), ops.botIds);
});

test("typing a group's full name respects word boundaries, shared prefixes and the original selection", () => {
  const longer = { ...ops, name: "Admin Team West" };
  const peers = invitationPeers(roster, resolved([admin, longer]));
  const text = "🌤 Ask @admin team WEST, then @Admin Team.";
  const parsed = botMentions(text, peers, text.indexOf("WEST") + 2);
  assert.deepEqual(ids(parsed.invited), [longer.id, admin.id]);
  assert.equal(text.slice(parsed.active.start, parsed.active.end), "@admin team WEST");
  assert.equal(removeMention(text, parsed.invited[0]).text, "🌤 Ask , then @Admin Team.");
  assert.deepEqual(ids(botMentions("@Admin Team and @Admin-Team", peers).invited), [admin.id]);
  for (const example of ["@Admin Teamwork", "@Admin Team.com", "@Admin Team/path", "@Admin\nTeam", "> @Admin Team",
    "me@Admin Team", "@Admin Team@host", "\\@Admin Team", "`@Admin Team`"]) {
    assert.deepEqual(botMentions(example, peers).recipients, [], example);
  }
  const people = botRosterHandles([inbox, research, { ...sales, name: "Admin" }]);
  const groups = groupRoster([admin], people);
  const choices = invitationPeers(people, groups);
  assert.deepEqual(ids(matchingBots(choices, botMentions("@Admin", choices, 6))), [sales.id, admin.id]);
  assert.deepEqual(ids(botMentions("@Admin Team", invitationPeers(people, groups)).recipients), [sales.id]);
  assert.deepEqual(botMentions("@Admin Team", invitationPeers(people, groups, sales.id)).recipients, []);
  assert.deepEqual(ids(botMentions("@Admin-Team", invitationPeers(people, groups, sales.id)).recipients), admin.botIds);
});

test("the full group name wins over a shorter group, even when the shorter one is empty", () => {
  for (const botIds of [[], [sales.id]]) {
    const groups = resolved([{ ...ops, name: "Admin", botIds }, admin]);
    const peers = invitationPeers(roster, groups);
    const mentions = botMentions("Ask @Admin Team, please.", peers);
    assert.deepEqual(ids(mentions.invited), [admin.id]);
    assert.deepEqual(ids(mentions.recipients), admin.botIds);
    assert.equal(invitationProblem(mentions), "");
    assert.deepEqual(ids(botMentions("Ask @Admin for a summary.", peers).invited), [ops.id]);
  }
});

test("the current bot leads once and a message cannot silently skip a group or exceed the board size", () => {
  const groups = resolved([admin, { ...ops, botIds: [sales.id, calendar.id, projects.id] }]);
  const ownPeers = invitationPeers(roster, groups, inbox.id);
  const message = "@Admin-Team @Operations";
  const own = botMentions(message, ownPeers);
  assert.deepEqual(ids(own.recipients), [research.id, sales.id, calendar.id, projects.id]);
  assert.equal(invitationProblem(own), "");
  assert.match(invitationProblem(botMentions(message, invitationPeers(roster, groups))), /up to 4/);
  for (const botIds of [[], [main.id]]) {
    const peers = invitationPeers(roster, resolved([{ ...admin, botIds }]));
    assert.match(invitationProblem(botMentions("@Inbox @Admin-Team", peers)), /has no other bots/);
    assert.deepEqual(matchingBots(peers, botMentions("@adm", peers, 4)), []);
  }
});

test("an email, URL, command, quote, escape or code example never shares a message with a group", () => {
  const peers = invitationPeers(roster, resolved([admin]));
  for (const text of ["a@Admin-Team", "https://example.org/@Admin-Team", "@Admin-Team.com", "/learn @Admin-Team",
    "> @Admin-Team", "\\@Admin-Team", "`@Admin-Team`", "~~~\n@Admin-Team\n~~~",
    "staff@all", "https://example.org/@All", "@All.com", "/learn @all", "> @All", "\\@all", "`@All`", "~~~\n@All\n~~~", "@Allison"]) {
    assert.deepEqual(botMentions(text, peers).recipients, [], text);
  }
});
