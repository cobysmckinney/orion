// The desktop's own preferences (src/desktop/preferences.js, #748, #749):
// automatic Done and whether usage figures show. A new install starts with
// usage off; an install used before keeps the figures it always showed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPreferences, existingInstall, preferencesView, checkPreferenceChanges, portablePreferences,
  restorePreferences, DEFAULT_AUTO_DONE_DAYS, THEMES } from "../src/desktop/preferences.js";
import { localBotPreferences, mirrorBotPreferences, missingBotPreferences } from "../src/desktop/renderer/bot-preferences.js";
import { shapeSettings } from "../src/desktop/renderer/bot-shape.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const fixture = temporaryFolder("orion-preferences-");
const defaults = { autoDoneDays: 7, showUsage: false, modelDone: true, theme: "system", botLooks: null, animateBots: null, botGroups: [], pinnedBots: [],
  automaticChoiceMade: false, automaticFollowUps: false, mutedFollowUps: [], automaticActions: false, mutedActions: [] };
let serial = 0;
// A data folder of its own: files names what is in it before the first start.
function dataFolder(files = {}) {
  const folder = join(fixture, `data-${++serial}`);
  mkdirSync(join(folder, "sessions"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
  const paths = { config: join(folder, "config"), providers: join(folder, "providers.json"), usage: join(folder, "usage.json"), sessions: join(folder, "sessions") };
  return { folder, path: join(folder, "desktop-preferences.json"), isExisting: () => existingInstall(paths) };
}

test("a new install starts with usage hidden and idle chats Done after seven days", async () => {
  const data = dataFolder();
  const preferences = createPreferences(data);
  assert.deepEqual(await preferences.ensure(), defaults);
  assert.equal(DEFAULT_AUTO_DONE_DAYS, 7);
  // Setup and a first conversation later make the folder look used; the
  // choice was written on the first start and stays.
  writeFileSync(join(data.folder, "config"), "MODEL=fixture\n");
  writeFileSync(join(data.folder, "sessions", "s-1.json"), "{}");
  assert.deepEqual(await createPreferences(data).ensure(), defaults);
});

test("an upgraded install keeps its usage figures on", async () => {
  for (const files of [{ config: "MODEL=fixture\n" }, { "usage.json": "{}" }, { "providers.json": "{}" }]) {
    const data = dataFolder(files);
    assert.equal((await createPreferences(data).ensure()).showUsage, true, Object.keys(files)[0]);
  }
  const withSessions = dataFolder();
  writeFileSync(join(withSessions.folder, "sessions", "recovery-1.json"), "{}");
  assert.equal((await createPreferences(withSessions).ensure()).showUsage, true, "saved conversations");
});

test("follow-ups wait for a choice, can be muted separately, and respect deletion and transfer", async () => {
  const data = dataFolder({ config: "MODEL=fixture\n" });
  const preferences = createPreferences(data);
  assert.equal((await preferences.ensure()).automaticFollowUps, false);
  await assert.rejects(preferences.set({ automaticChoiceMade: true }), /Unknown/);
  assert.equal(preferences.read().automaticChoiceMade, false);
  assert.deepEqual(portablePreferences(JSON.stringify({ automaticChoiceMade: true })), {});
  await preferences.set({ automaticFollowUps: false, mutedFollowUps: ["main", "abeccbad"] });
  for (const mutedFollowUps of ["main", ["main", "main"], ["bad"], [undefined]]) {
    await assert.rejects(preferences.set({ automaticFollowUps: true, mutedFollowUps }));
  }
  await assert.rejects(preferences.set({ automaticFollowUps: 0 }));
  const saved = createPreferences(data).read();
  assert.equal(saved.automaticFollowUps, false);
  assert.equal(saved.automaticChoiceMade, true);
  assert.deepEqual(saved.mutedFollowUps, ["main", "abeccbad"]);
  assert.deepEqual(portablePreferences(JSON.stringify({ mutedFollowUps: ["main", "main", {}], automaticFollowUps: "bad" })), { mutedFollowUps: ["main"] });
  await preferences.forgetBot("abeccbad");
  assert.deepEqual(preferences.read().mutedFollowUps, ["main"]);
});

test("automatic work requires a separate choice and can be muted without losing messages", async () => {
  const data = dataFolder({ config: "MODEL=fixture\n" });
  const preferences = createPreferences(data);
  assert.equal((await preferences.ensure()).automaticActions, false);
  await preferences.set({ automaticFollowUps: true });
  assert.equal(preferences.read().automaticActions, false);
  await preferences.set({ automaticActions: true });
  await preferences.set({ mutedActions: ["main", "abeccbad"] });
  await assert.rejects(preferences.set({ automaticActions: false, mutedActions: ["main", "main"] }));
  await assert.rejects(preferences.set({ automaticActions: "yes" }));
  assert.equal(preferences.read().automaticActions, true);
  assert.equal(preferences.read().automaticFollowUps, true);
  assert.deepEqual(createPreferences(data).read().mutedActions, ["main", "abeccbad"]);
  assert.deepEqual(portablePreferences(JSON.stringify({ mutedActions: ["main", {}, "main"], automaticActions: "yes" })), { mutedActions: ["main"] });
  await preferences.forgetBot("abeccbad");
  assert.deepEqual(preferences.read().mutedActions, ["main"]);
  await preferences.set({ automaticActions: false });
  assert.equal(createPreferences(data).read().automaticActions, false);
});

test("resuming a bot leaves its local permission revision out of the window and data transfer", async () => {
  const data = dataFolder();
  const preferences = createPreferences(data);
  await preferences.ensure();
  await preferences.set({ automaticFollowUps: true, automaticActions: true, mutedActions: ["abeccbad"] });
  const saved = await preferences.set({ mutedActions: [] });
  const raw = () => JSON.parse(readFileSync(data.path, "utf8"));
  const { automaticResumes } = raw();
  assert.ok(automaticResumes.abeccbad);
  assert.deepEqual(saved, { ...defaults, automaticChoiceMade: true, automaticFollowUps: true, automaticActions: true });
  assert.equal(portablePreferences(readFileSync(data.path, "utf8")).automaticResumes, undefined);
  await preferences.set({ theme: "dark", automaticActions: true, mutedActions: [] });
  assert.deepEqual(raw().automaticResumes, automaticResumes);
  await preferences.forgetBot("abeccbad");
  assert.equal(raw().automaticResumes.abeccbad, undefined);
});

test("changes are checked whole, saved, and keep fields another release wrote", async () => {
  const data = dataFolder();
  const preferences = createPreferences(data);
  await preferences.ensure();
  writeFileSync(data.path, JSON.stringify({ ...JSON.parse(readFileSync(data.path, "utf8")), laterField: "kept" }));
  const expected = { ...defaults, autoDoneDays: 0, showUsage: true };
  assert.deepEqual(await preferences.set({ showUsage: true, autoDoneDays: 0 }), expected);
  assert.deepEqual(preferences.read(), expected);
  assert.equal(JSON.parse(readFileSync(data.path, "utf8")).laterField, "kept");
  for (const bad of [{ autoDoneDays: 5 }, { autoDoneDays: "7" }, { showUsage: "yes" }, { other: 1 }, null, []]) {
    assert.throws(() => checkPreferenceChanges(bad), Error, JSON.stringify(bad));
  }
  await assert.rejects(preferences.set({ showUsage: false, autoDoneDays: 2 }));
  assert.deepEqual(preferences.read(), expected, "nothing of a refused change is saved");
});

test("bot groups persist, transfer only names and ids and reject malformed edits atomically", async () => {
  const data = dataFolder(), preferences = createPreferences(data);
  const team = { id: "group-12345678", name: "Admin Team", botIds: ["main", "abcdef01"] };
  await preferences.set({ botGroups: [team], theme: "dark" });
  await assert.rejects(preferences.set({ theme: "light", botGroups: [{ ...team, botIds: ["main", "main"] }] }), /bot groups/);
  const restored = createPreferences(data).read();
  assert.equal(restored.theme, "dark");
  assert.deepEqual(restored.botGroups, [team]);
  const imported = portablePreferences(JSON.stringify({ botGroups: [
    { ...team, profiles: [{ prompt: "unrelated" }] }, { id: "bad", botIds: ["main"] },
  ] }));
  assert.deepEqual(imported, { botGroups: [team] });
  const other = dataFolder();
  restorePreferences(imported, other.path);
  assert.deepEqual(createPreferences(other).read().botGroups, [team]);
  await preferences.set({ botGroups: [] });
  assert.deepEqual(createPreferences(data).read().botGroups, []);
});

test("unusable saved values read as the defaults", () => {
  assert.deepEqual(preferencesView({ autoDoneDays: 9, showUsage: "on" }, { fresh: true }), defaults);
  assert.deepEqual(preferencesView({}, { fresh: false }), { ...defaults, showUsage: true });
});

test("the theme is System, Light or Dark, kept in this file that 6.4 does not read (#747, #826)", async () => {
  const data = dataFolder();
  const preferences = createPreferences({ path: data.path, isExisting: () => false });
  await preferences.ensure();
  assert.equal(preferences.read().theme, "system");
  assert.equal((await preferences.set({ theme: "dark" })).theme, "dark");
  assert.equal(JSON.parse(readFileSync(data.path, "utf8")).theme, "dark");
  for (const bad of ["Dark", "blue", "", null, 1]) assert.throws(() => checkPreferenceChanges({ theme: bad }), /Choose System, Light or Dark/);
  assert.equal(preferencesView({ theme: "purple" }).theme, "system", "an unknown value reads as System");
  assert.deepEqual([...THEMES], ["system", "light", "dark"]);
});

test("sidebar pins keep their order across launches, reject invalid edits and clear explicitly", async () => {
  const data = dataFolder();
  const prefs = createPreferences(data);
  await prefs.ensure();
  const pinnedBots = ["ab123456", "main", "deadbeef"];
  await prefs.set({ pinnedBots });
  assert.deepEqual((await createPreferences(data).ensure()).pinnedBots, pinnedBots);
  for (const bad of [null, "main", {}, ["chat-1"], [{}], ["main", "main"], [...pinnedBots, "12345678"]]) {
    await assert.rejects(prefs.set({ pinnedBots: bad, showUsage: true }), /different bots/);
  }
  assert.deepEqual(prefs.read(), { ...defaults, pinnedBots });
  const damaged = { pinnedBots: ["bad", pinnedBots[0], pinnedBots[0], {}, "main", "deadbeef", "12345678"] };
  assert.deepEqual(preferencesView(damaged).pinnedBots, pinnedBots);
  assert.deepEqual(portablePreferences(JSON.stringify(damaged)), { pinnedBots });
  await prefs.set({ pinnedBots: [] });
  assert.deepEqual(createPreferences(data).read().pinnedBots, []);
});

const looks = { main: { shape: 2, color: 0 }, ab123456: { shape: { ...shapeSettings(3), tilt: 25 }, color: "#aabbcc" } };

test("confirmed bot removal updates its appearance, membership and pin under the preferences lock", async () => {
  const data = dataFolder(), prefs = createPreferences(data);
  await prefs.ensure();
  const group = { id: "group-12345678", name: "Admin Team", botIds: ["main", "ab123456", "1234abcd"] };
  const other = { id: "group-87654321", name: "Research", botIds: ["42424242"] };
  const saved = await prefs.set({ botGroups: [group, other], pinnedBots: ["ab123456", "main", "1234abcd"], botLooks: looks, theme: "dark" });
  await assert.rejects(prefs.forgetBot("main"), /Invalid bot id/);
  await prefs.forgetBot("87654321");
  assert.deepEqual(prefs.read(), saved);
  await Promise.all([prefs.forgetBot("ab123456"), createPreferences(data).forgetBot("1234abcd")]);
  assert.deepEqual(prefs.read(), { ...saved, pinnedBots: ["main"], botGroups: [{ ...group, botIds: ["main"] }, other], botLooks: { main: looks.main } });
});

test("portable bot looks retain presets and custom faces and cannot carry arbitrary nested data", async () => {
  const data = dataFolder(), prefs = createPreferences(data);
  await prefs.ensure();
  const saved = await prefs.set({ botLooks: looks, animateBots: false });
  assert.deepEqual(saved, { ...defaults, botLooks: looks, animateBots: false });
  const imported = dataFolder();
  restorePreferences(portablePreferences(readFileSync(data.path, "utf8")), imported.path);
  assert.deepEqual(createPreferences(imported).read(), saved);
  const badShape = { ...looks.ab123456.shape, tilt: 100 };
  const bad = { ab123456: { ...looks.ab123456, raw: "not a look" }, unknown: looks.main,
    deadbeef: { shape: badShape, color: 0 }, f0000000: { shape: 1, color: "url(image)" } };
  const copy = portablePreferences(JSON.stringify({ botLooks: bad, animateBots: "no", future: 3 }));
  assert.deepEqual(copy, { botLooks: { ab123456: looks.ab123456 }, future: 3 });
  for (const [id, look] of Object.entries(bad)) {
    await assert.rejects(prefs.set({ botLooks: { main: looks.main, [id]: look }, animateBots: true }), /bot appearance/);
  }
  for (const value of [null, [], { main: { shape: 0, color: -1 } }, { main: { shape: 45, color: 2 } }]) {
    assert.throws(() => checkPreferenceChanges({ botLooks: value }), /bot appearance/);
  }
  assert.throws(() => checkPreferenceChanges({ animateBots: "1" }), /avatar motion/);
  assert.deepEqual(prefs.read(), saved, "a rejected profile edit leaves every saved choice intact");
});

test("old avatar settings migrate only into missing fields and successful imports update the old window's copy", () => {
  const entries = new Map();
  const storage = { getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value) };
  assert.deepEqual(missingBotPreferences(defaults, localBotPreferences(storage)), {});
  entries.set("orion.botLooks", JSON.stringify({ ...looks, bad: { shape: "bad", color: 1 } }));
  entries.set("orion.animateBots", "0");
  const local = localBotPreferences(storage);
  assert.deepEqual(missingBotPreferences(defaults, local), { botLooks: looks, animateBots: false });
  assert.deepEqual(missingBotPreferences({ botLooks: {} }, local), { animateBots: false });
  assert.deepEqual(missingBotPreferences({ animateBots: true }, local), { botLooks: looks });
  const restored = { botLooks: {}, animateBots: true };
  assert.deepEqual(missingBotPreferences(restored, local), {});
  mirrorBotPreferences(restored, storage);
  assert.deepEqual(localBotPreferences(storage), restored);
  entries.set("orion.botLooks", "{");
  entries.set("orion.animateBots", "old");
  assert.deepEqual(missingBotPreferences(defaults, localBotPreferences(storage)), {});
});
