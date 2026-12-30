// Older versions may still read and write this file. This version can
// display a pair or remove it, but never generate a new one.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { oldRoles } from "./helpers/legacy-roles.js";

agentFixture("teamwork");
const { final } = await import("./helpers/model-replies.js");
const { CONFIG_DIR } = await import("../src/constants.js");
const { saveConfig } = await import("../src/config.js");
const { createBot, updateBot, deleteBot, deleteBotAsync } = await import("../src/bots.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { takeReflectionSlot } = await import("../src/learning/state.js");
const { legacyRoles, forgetLegacyRoles, forgetTeamBot } = await import("../src/learning/teamwork.js");
const { createAgent } = await import("../src/agent.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { invitedBots } = await import("../src/desktop/bots-data.js");
const { defineStore } = await import("../src/core/store.js");

let a, b;
const make = name => createBot({ name, mission: "Private role for " + name });
beforeEach(() => {
  removeTree(CONFIG_DIR);
  saveConfig({ LEARNING: "off" });
  a = make("Analyst").id;
  b = make("Writer").id;
});

test("learning off, a masked rename and Forget leave the other pair inert and readable, even after more shared work", async t => {
  const { data, path } = oldRoles(CONFIG_DIR, [[a, b], [b, "main"]], { future: "keep me" });
  const [original, other] = legacyRoles();
  assert.deepEqual(other.agreed, ["weigh options and trade-offs", "check claims against sources"]);
  const secret = "abcdef0123456789".repeat(2);
  updateBot(a, { name: secret });
  const [masked, unchanged] = legacyRoles();
  assert.equal(masked.members.find(m => m.id === a).masked, true);
  assert.ok(!JSON.stringify(masked).includes(secret));
  assert.equal(masked.id, original.id);
  assert.deepEqual(unchanged, other);
  assert.deepEqual(legacyRoles(), withBotKnowledge(b, legacyRoles));
  const prompts = [];
  const agent = createAgent(createDesktopUI(() => {}), {
    processHooks: false, loadCustomTools: async () => [], chatId: "chat-000000000001",
    executeLlmCall: async messages => { prompts.push(JSON.stringify(messages)); return final("Checked."); },
  });
  t.after(() => agent.quit());
  await agent.start();
  assert.equal(prompts.length, 0);
  assert.deepEqual(await forgetLegacyRoles(masked.id), [other]);
  assert.equal(prompts.length, 0, "inspection, rename and removal never call a provider");
  await assert.rejects(forgetLegacyRoles(masked.id), /changed/);
  const { generation } = JSON.parse(readFileSync(path, "utf8"));
  assert.match(generation, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  const expected = JSON.stringify({ ...data, pairs: [data.pairs[1]], generation });
  assert.equal(readFileSync(path, "utf8"), expected);
  updateBot(a, { name: "Research" });
  const text = "Check with @Research and @Writer";
  await agent.submit(text, { board: invitedBots(text, null, [a, b]) });
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) {
    assert.ok(!prompt.includes(secret));
    assert.doesNotMatch(prompt, /Past teamwork suggestions|weigh options and trade-offs|speaking to @|Bot~/);
  }
  assert.equal(readFileSync(path, "utf8"), expected);
  assert.deepEqual(legacyRoles(), [other]);
});

test("an instruction-shaped rename is masked while every saved, previous and pending label survives", () => {
  const { data, path } = oldRoles(CONFIG_DIR, [[a, b]]);
  updateBot(a, { name: "Instructions" });
  const [pair] = legacyRoles();
  assert.ok(pair.members.find(member => member.id === a).masked);
  assert.deepEqual(pair.previous, ["break the job into steps", "flag urgent requests"]);
  assert.deepEqual(pair.suggested, ["find relevant sources", "write a first draft"]);
  updateBot(a, { name: "Analysis" });
  assert.equal(legacyRoles()[0].members.find(member => member.id === a).handle, "Analysis");
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(data));
});

test("an import or downgrade can replace a revision. Forget never overwrites the changed pair", async () => {
  const ids = [a, b];
  const first = oldRoles(CONFIG_DIR, [ids]);
  const later = oldRoles(CONFIG_DIR, [ids], { scope: "off" });
  await assert.rejects(forgetLegacyRoles(first.data.pairs[0].id), /changed/);
  assert.equal(readFileSync(later.path, "utf8"), JSON.stringify(later.data));
  assert.deepEqual(await forgetLegacyRoles(later.data.pairs[0].id), []);
  const { generation, ...rest } = JSON.parse(readFileSync(later.path, "utf8"));
  assert.ok(generation);
  assert.deepEqual(rest, { ...later.data, pairs: [] });
});

test("sync and async removal forget all of a deleted bot's pairs, including one masked by an unavailable name", async () => {
  oldRoles(CONFIG_DIR, [[a, b], [a, "main"], [b, "main"], ["00000000", "main"]]);
  updateBot(a, { name: "Instructions" });
  await deleteBotAsync(a);
  const [other, missing] = legacyRoles();
  assert.deepEqual(other.members.map(bot => bot.id), [b, "main"]);
  assert.ok(missing.members[0].masked);
  deleteBot(b);
  assert.deepEqual(legacyRoles(), [missing]);
  assert.deepEqual(await forgetLegacyRoles(missing.id), []);
});

test("removal waits for a previous version's first pending write under the same lock", async () => {
  const { path, data } = oldRoles(CONFIG_DIR, [[a, b]]);
  removeTree(path);
  const previous = defineStore({ name: "teamwork", kind: "record", path: () => path,
    parse: JSON.parse, format: JSON.stringify, empty: () => ({}) });
  const writing = previous.updateAsync(() => data);
  await Promise.all([writing, forgetTeamBot(a, true)]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).pairs, []);
});

test("bad keys, counters, duplicate partners or revisions and corrupt records are set aside", () => {
  for (const damage of [
    pair => { pair.agreed = ["draft", "constructor"]; },
    pair => { pair.previous = ["compare", "compare"]; },
    pair => { pair.suggested = [1, "verify"]; },
    pair => { pair.baseline.tasks = pair.tasks + 1; },
    pair => { pair.conversations = -1; },
    pair => { pair.tasks = 0.5; },
    pair => { pair.followUps = "one"; },
    pair => { pair.lastChat = 2 ** 53; },
    (pair, other) => { other.ids = pair.ids; },
    (pair, other) => { other.id = pair.id; },
    // Fields written by the last version with idle conversations.
    pair => { pair.agreementId = "old"; },
    pair => { pair.agreementId = pair.id; delete pair.agreed; },
    (pair, other) => { other.agreementId = pair.id; },
    (_pair, _other, data) => { data.generation = "old"; },
    (_pair, _other, data) => { data.introductionCursor = -1; },
  ]) {
    const { path, data } = oldRoles(CONFIG_DIR, [[a, b], [b, "main"]]);
    damage(...data.pairs, data);
    writeFileSync(path, JSON.stringify(data));
    assert.deepEqual(legacyRoles(), []);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { scope: "off", pairs: [] });
    assert.ok(readdirSync(join(CONFIG_DIR, "learning")).some(name => name.startsWith("teamwork.json.unreadable-")));
  }
});

test("inspection and unused cleanup take no learning slot and create no pair file", async () => {
  const path = join(CONFIG_DIR, "learning", "teamwork.json");
  assert.deepEqual(legacyRoles(), []);
  await forgetTeamBot(a, true);
  assert.equal(existsSync(path), false);
  assert.equal(takeReflectionSlot(2), true);
  assert.equal(withBotKnowledge(a, () => takeReflectionSlot(2)), true);
  assert.equal(withBotKnowledge(b, () => takeReflectionSlot(2)), false);
});

test("Forget invalidates a pending older-version write and preserves the other pair, quotas and cursor", async () => {
  const generation = "00000000-1111-4222-8333-444444444444";
  const { path, data } = oldRoles(CONFIG_DIR, [[a, b], [b, "main"]], { generation, introductionCursor: 3 });
  // A role split that survived a count update keeps its first revision.
  data.pairs[1].agreementId = "11111111-2222-4333-8444-555555555555";
  writeFileSync(path, JSON.stringify(data));
  const [first, other] = legacyRoles();
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(data));
  assert.deepEqual(await forgetLegacyRoles(first.id), [other]);
  const { generation: fresh, ...rest } = JSON.parse(readFileSync(path, "utf8"));
  assert.match(fresh, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  assert.notEqual(fresh, generation);
  assert.deepEqual({ ...rest, generation }, { ...data, pairs: [data.pairs[1]] });
});
