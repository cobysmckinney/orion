// "Clear website sign-ins when Gizmo quits" (#1607): what is cleared, when,
// and what is never touched (src/browser/clear-on-quit.js and
// src/desktop/browser-clearing.js). A profile this process has not opened
// stands for one a run left that was killed. Real pages and real kills:
// test/desktop-sign-ins-smoke.js.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { fixtureHome, removeTree, spyOnFs } from "./helpers/fixture-home.js";
import { markup } from "./fixtures/renderer-components.js";

const { root: fixture } = fixtureHome("browser-clear-on-quit");
const standIn = await standInBrowser();
const { skip } = standIn;
const { CLEAR_ON_QUIT_PATH, clearsOnQuit, profileFolder, profilesToClear, setClearsOnQuit } = await import("../src/browser/clear-on-quit.js");
const { CLEAR_LIMIT_MS } = skip ? {} : await import("../src/desktop/browser-clearing.js");
const { createBrowserProfiles } = skip ? {} : await import("../src/desktop/browser-profiles.js");
const { BROWSER_PROFILE_DIR } = await import("../src/constants.js");
const { borrowProfile, claimProfile, holdProfile, profileOwnerPath } = await import("../src/browser/profile-owner.js");
const { createVisitStore } = await import("../src/browser/visits.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { ClearOnQuitSetting } = await import("../src/desktop/renderer/ClearOnQuit.jsx");

beforeEach(() => { for (const path of [CLEAR_ON_QUIT_PATH, `${CLEAR_ON_QUIT_PATH}.bak`]) removeTree(path); });

const BOT = "01234567-89ab-4cde-8f01-23456789abcd";
const OTHER = "fedcba98-7654-4321-8fed-cba987654321";
let made = 0;

// What Chromium leaves in a profile, as far as clearing is concerned.
function signedIn(folder) {
  mkdirSync(join(folder, "Local Storage", "leveldb"), { recursive: true });
  mkdirSync(join(folder, "Network"), { recursive: true });
  writeFileSync(join(folder, "Network", "Cookies"), "session");
  writeFileSync(join(folder, "Local Storage", "leveldb", "000003.log"), "token");
  writeFileSync(join(folder, "Preferences"), "{}");
}
const stored = folder => { try { return readdirSync(folder).filter(name => name !== "bots"); } catch { return []; } };
const holds = folder => existsSync(join(folder, "Network", "Cookies"));

// The browser folder as a run that was killed left it: signed in, in the
// shared profile and in two bots' own.
function leftBehind() {
  const root = join(fixture, `profile-${++made}`, "browser");
  for (const key of [null, BOT, OTHER]) signedIn(profileFolder(root, key));
  writeFileSync(join(root, "bots", BOT, "visits.json"), JSON.stringify({ visits: [] }));
  return root;
}

// The desktop's profiles over it. opened: what each profile held at the
// moment Chromium was given it.
function profilesOf(root, session = {}) {
  const opened = [], calls = [], sessions = [];
  const profiles = createBrowserProfiles({
    root, visits: createVisitStore({ path: join(root, "..", "visits.json") }),
    claim() { mkdirSync(root, { recursive: true }); if (!holdProfile(root)) throw new Error("held by another Gizmo"); },
    borrow: work => borrowProfile(root, work),
    computerForChat: id => (id === "main" ? null : { profile: id, folder: null }),
    open(path) {
      opened.push({ path, stored: stored(path).filter(name => !name.startsWith("cleared-")) });
      const step = name => async () => { calls.push(name); };
      sessions.push({ closeAllConnections: step("connections"), async clearStorageData(options) { calls.push(options?.storages?.join() ?? "storage"); }, clearCache: step("cache"), clearAuthCache: step("sign-ins"),
        cookies: { get: async () => [], flushStore: step("flush") }, ...session });
      return sessions.at(-1);
    },
  });
  return { profiles, opened, calls, sessions };
}
const events = () => diagnosticEvents().filter(({ event }) => event === "browser_sign_ins_cleared");
const another = root => claimProfile(root, { pid: process.ppid, startedAt: Date.now() });

test("the setting is off at first: nothing is cleared before the browser opens, by tidying up or at quit", { skip }, async () => {
  const root = leftBehind();
  const { profiles, opened, calls } = profilesOf(root);
  assert.deepEqual(await profiles.clearOnQuit("chat:main"), { ownBrowser: false, on: false, pending: false, lost: false });
  assert.deepEqual(await profiles.clearOnQuit(`chat:${BOT}`), { ownBrowser: true, on: false, pending: false, lost: false });
  assert.equal(existsSync(profileOwnerPath(root)), false, "looking claims nothing");
  await profiles.tidy();
  profiles.session("chat:main");
  profiles.session(`chat:${BOT}`);
  assert.deepEqual(opened.map(each => each.stored.length), [3, 3]);
  await profiles.clearAtQuit();
  assert.deepEqual(calls, []);
  for (const key of [null, BOT, OTHER]) assert.ok(holds(profileFolder(root, key)));
  assert.equal(existsSync(CLEAR_ON_QUIT_PATH), false);
});

test("after a kill, a profile is cleared before Chromium opens it, and only that profile", { skip }, async () => {
  const root = leftBehind();
  await setClearsOnQuit(null, true);
  const { profiles, opened } = profilesOf(root);
  profiles.session("chat:main");
  assert.deepEqual(opened, [{ path: root, stored: [] }]);
  assert.ok(holds(profileFolder(root, BOT)) && holds(profileFolder(root, OTHER)), "bots with a profile of their own keep their sign-ins");
  for (let i = 0; i < 100 && (await profiles.clearOnQuit("chat:main")).pending; i++) await wait(20);
  assert.equal((await profiles.clearOnQuit("chat:main")).pending, false);
  assert.deepEqual(stored(root), [], "what was set aside is deleted");
});

test("a bot's own profile is cleared alone, and its history stays", { skip }, async () => {
  const root = leftBehind();
  await setClearsOnQuit(BOT, true);
  const { profiles, opened } = profilesOf(root);
  profiles.session(`chat:${BOT}`);
  profiles.session(`chat:${OTHER}`);
  profiles.session("chat:main");
  assert.deepEqual(opened.map(each => each.stored.length), [0, 3, 3]);
  assert.ok(existsSync(join(root, "bots", BOT, "visits.json")));
});

test("the browser stays closed when clearing fails or the choice cannot be read, and opens once it can", { skip }, async t => {
  const root = leftBehind();
  await setClearsOnQuit(null, true);
  const { profiles, opened } = profilesOf(root);
  const renamed = renameSync;
  const { spy, restore } = spyOnFs(t, "renameSync");
  spy.mock.mockImplementation((from, to) => {
    if (String(from) === join(root, "Network")) throw Object.assign(new Error("private path"), { code: "EPERM" });
    return renamed(from, to);
  });
  try {
    assert.throws(() => profiles.session("chat:main"), error => /could not be cleared yet, so it was not opened/.test(error.message) && !/private path/.test(error.message));
    assert.equal((await profiles.clearOnQuit("chat:main")).pending, true, "what is still on the disk is not shown as cleared");
  } finally { restore(); }
  assert.deepEqual(opened, []);

  const saved = readFileSync(CLEAR_ON_QUIT_PATH);
  removeTree(CLEAR_ON_QUIT_PATH);
  mkdirSync(CLEAR_ON_QUIT_PATH);
  assert.throws(() => profiles.session("chat:main"), /could not check whether this browser's sign-ins must be cleared/);
  assert.deepEqual(opened, []);
  removeTree(CLEAR_ON_QUIT_PATH);
  writeFileSync(CLEAR_ON_QUIT_PATH, saved);

  profiles.session("chat:main");
  assert.deepEqual(opened.map(each => each.stored), [[]]);
});

test("tidying up clears what a killed run left, unless another Gizmo process has the browser", { skip }, async () => {
  const busy = leftBehind(), free = leftBehind();
  await setClearsOnQuit(null, true);
  await setClearsOnQuit(BOT, true);
  assert.equal(another(busy), true);
  const waiting = profilesOf(busy);
  await waiting.profiles.tidy();
  await waiting.profiles.clearAtQuit();
  assert.equal(events().at(-1).outcome, "in_use", "not said to be cleared");
  assert.throws(() => waiting.profiles.session("chat:main"), /held by another/);
  assert.ok(holds(busy) && holds(profileFolder(busy, BOT)), "that process still needs its sign-ins");
  assert.equal((await waiting.profiles.clearOnQuit("chat:main")).pending, true);

  await profilesOf(free).profiles.tidy();
  assert.deepEqual([stored(free), stored(profileFolder(free, BOT))], [[], []]);
  assert.ok(holds(profileFolder(free, OTHER)));
  assert.equal(existsSync(profileOwnerPath(free)), false, "the claim is given back");
});

test("tidying up leaves a profile this process has open", { skip }, async () => {
  const root = leftBehind();
  await setClearsOnQuit(null, true);
  const { profiles } = profilesOf(root);
  profiles.session("chat:main");
  signedIn(root);
  await profiles.tidy();
  assert.ok(holds(root));
});

test("quitting clears the open profiles that are set to, after their pages are gone", { skip }, async () => {
  const root = leftBehind();
  await setClearsOnQuit(null, true);
  const { profiles, calls, sessions } = profilesOf(root);
  profiles.session("chat:main");
  profiles.session(`chat:${BOT}`);
  profiles.dispose(() => {});
  const pages = Promise.withResolvers();
  const quit = profiles.clearAtQuit({ stopPages: each => calls.push(`stop ${sessions.indexOf(each)}`), pagesClosed: () => pages.promise });
  await wait(20);
  assert.deepEqual(calls, ["stop 0"], "their processes are ended at once, and no other profile's");
  pages.resolve();
  await quit;
  assert.deepEqual(calls.slice(1), ["connections", "serviceworkers", "storage", "cache", "sign-ins", "flush"], "once: the bot's own profile is not set to clear");
  const { phase, outcome } = events().at(-1);
  assert.deepEqual([phase, outcome], ["quit", "cleared"]);
});

test("quitting also clears a profile this process never opened", { skip }, async () => {
  const root = leftBehind();
  await setClearsOnQuit(BOT, true);
  await profilesOf(root).profiles.clearAtQuit();
  assert.deepEqual(stored(profileFolder(root, BOT)), []);
  assert.ok(holds(root));
});

test("quitting never hangs on it or fails, and says it was not cleared", { skip }, async () => {
  await setClearsOnQuit(null, true);
  const never = () => new Promise(() => {});
  const hanging = profilesOf(leftBehind(), { clearStorageData: never }).profiles;
  hanging.session("chat:main");
  const before = performance.now();
  await hanging.clearAtQuit({ limitMs: 60 });
  await hanging.clearAtQuit({ limitMs: 60, pagesClosed: never });
  assert.ok(performance.now() - before < 2_000);
  assert.equal(events().at(-1).outcome, "late");
  assert.ok(CLEAR_LIMIT_MS <= 3_000);

  const failing = profilesOf(leftBehind(), { clearCache: async () => { throw new Error("https://portal.example/secret"); } }).profiles;
  failing.session("chat:main");
  await failing.clearAtQuit();
  const event = events().at(-1);
  assert.equal(event.outcome, "failed");
  assert.doesNotMatch(JSON.stringify(events()), /portal|secret|profile-|Cookies/, "no address, value or folder");
});

test("a cookie stored after the clearing is cleared again, and only an empty profile counts as cleared", { skip }, async () => {
  await setClearsOnQuit(null, true);
  const left = [1, 1, 0], counts = [];
  const late = profilesOf(leftBehind(), { cookies: { get: async () => { counts.push(left[0]); return Array(left.shift()).fill({}); }, async flushStore() {} } });
  late.profiles.session("chat:main");
  await late.profiles.clearAtQuit();
  assert.deepEqual([counts, late.calls.filter(name => name === "storage").length, events().at(-1).outcome], [[1, 1, 0], 3, "cleared"]);

  const endless = profilesOf(leftBehind(), { cookies: { get: async () => [{}], async flushStore() {} } });
  endless.profiles.session("chat:main");
  await endless.profiles.clearAtQuit({ limitMs: 350 });
  assert.equal(events().at(-1).outcome, "late");
  const { length } = endless.calls;
  await wait(250);
  assert.ok(endless.calls.length <= length + 1, "it stops at the limit");
});

test("the panel deletes what is left before it says that something is", { skip }, async () => {
  // After a quit that cleared everything Chromium's own files are still there.
  const root = join(fixture, `profile-${++made}`, "browser");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "Preferences"), "{}");
  await setClearsOnQuit(null, true);
  assert.deepEqual(await profilesOf(root).profiles.clearOnQuit("chat:main"), { ownBrowser: false, on: true, pending: false, lost: false });
  assert.deepEqual(stored(root), []);
});

test("when the saved choices are damaged beyond repair, every profile there is is cleared, and the user is told until they choose", { skip }, async t => {
  const notices = [];
  const start = () => {
    const browser = standIn.createBrowserManager({ profilePath: join(fixture, "notices"), tidyAfterMs: 1, onClearChoicesLost: () => notices.push("lost") });
    t.after(() => browser.dispose());
    return wait(40);
  };
  await start();
  assert.deepEqual(notices, []);

  const root = BROWSER_PROFILE_DIR;
  t.after(() => removeTree(root));
  for (const key of [null, BOT]) signedIn(profileFolder(root, key));
  // On once and off again: the file is there although nothing is to be cleared.
  await setClearsOnQuit(BOT, true);
  await setClearsOnQuit(BOT, false);
  for (const path of [CLEAR_ON_QUIT_PATH, `${CLEAR_ON_QUIT_PATH}.bak`]) writeFileSync(path, "{damaged");
  assert.deepEqual(profilesToClear(), [null, BOT]);
  await start();
  assert.deepEqual(notices, ["lost"], "said once");

  const { profiles, opened } = profilesOf(root);
  assert.deepEqual(await profiles.clearOnQuit(`chat:${BOT}`), { ownBrowser: true, on: true, pending: false, lost: true });
  profiles.session(`chat:${BOT}`);
  assert.deepEqual(opened[0].stored, []);
  assert.deepEqual(await profiles.clearOnQuit(`chat:${OTHER}`), { ownBrowser: true, on: false, pending: false, lost: false }, "a profile made later");

  await profiles.setClearOnQuit(`chat:${BOT}`, false, true);
  await profiles.setClearOnQuit(`chat:${BOT}`, true, true);
  assert.equal((await profiles.clearOnQuit(`chat:${BOT}`)).lost, false, "now it is the user's choice");
  assert.equal((await profiles.clearOnQuit("chat:main")).lost, true, "still not chosen here");
  await profiles.setClearOnQuit("chat:main", false, false);
  assert.deepEqual(await profiles.clearOnQuit("chat:main"), { ownBrowser: false, on: false, pending: false, lost: false });
});

test("turning it on keeps the sign-ins until Gizmo quits", { skip }, async () => {
  const root = leftBehind();
  const { profiles, opened } = profilesOf(root);
  await profiles.setClearOnQuit("chat:main", true, false);
  assert.deepEqual(await profiles.clearOnQuit("chat:main"), { ownBrowser: false, on: true, pending: false, lost: false });
  await profiles.tidy();
  profiles.session("chat:main");
  assert.equal(opened[0].stored.length, 3);
  assert.deepEqual(profilesToClear(), [null]);
  // Changed their mind: nothing was lost.
  await profiles.setClearOnQuit("chat:main", false, false);
  await profiles.clearAtQuit();
  assert.ok(holds(root));
});

test("turned on and quit without opening the browser, the old sign-ins go too", { skip }, async () => {
  const root = leftBehind();
  const { profiles } = profilesOf(root);
  await profiles.setClearOnQuit("chat:main", true, false);
  await profiles.clearAtQuit();
  assert.deepEqual(stored(root), []);
});

test("turning it off after a kill still clears what was promised, and stays on when that fails", { skip }, async t => {
  const root = leftBehind();
  await setClearsOnQuit(null, true);
  const { profiles } = profilesOf(root);
  const renamed = renameSync;
  const { spy, restore } = spyOnFs(t, "renameSync");
  spy.mock.mockImplementation((from, to) => {
    if (String(from).startsWith(root)) throw Object.assign(new Error("busy"), { code: "EPERM" });
    return renamed(from, to);
  });
  try { await assert.rejects(profiles.setClearOnQuit("chat:main", false, false), /the setting stays on/); }
  finally { restore(); }
  assert.equal(clearsOnQuit(null), true);
  await profiles.setClearOnQuit("chat:main", false, false);
  assert.equal(clearsOnQuit(null), false);
  assert.deepEqual(stored(root), []);
});

test("the choice belongs to the profile the user was looking at", { skip }, async () => {
  const { profiles } = profilesOf(leftBehind());
  await assert.rejects(profiles.setClearOnQuit(`chat:${BOT}`, true, false), /profile has changed/);
  await assert.rejects(profiles.setClearOnQuit("chat:main", true, true), /profile has changed/);
  assert.deepEqual(profilesToClear(), []);
  await profiles.setClearOnQuit(`chat:${BOT}`, true, true);
  assert.deepEqual([clearsOnQuit(BOT), clearsOnQuit(OTHER), clearsOnQuit(null)], [true, false, false]);
});

test("a link is never followed: nothing behind it is cleared", { skip }, async () => {
  const target = leftBehind();
  const link = join(fixture, `link-${++made}`);
  symlinkSync(target, link, "junction");
  const { profiles, opened } = profilesOf(link);
  await assert.rejects(profiles.setClearOnQuit("chat:main", true, false), /folder is a link/);
  assert.equal(clearsOnQuit(null), false);
  await setClearsOnQuit(null, true);
  await profiles.tidy();
  assert.throws(() => profiles.session("chat:main"), /folder is a link.*turn off clearing sign-ins/s);
  await profiles.clearAtQuit();
  assert.deepEqual(opened, []);
  assert.ok(holds(target));
  await profiles.setClearOnQuit("chat:main", false, false);
  assert.equal(clearsOnQuit(null), false, "it can be turned off again");
  // A link inside the profile goes as a link.
  const root = leftBehind(), elsewhere = leftBehind();
  symlinkSync(elsewhere, join(root, "Cache"), "junction");
  await setClearsOnQuit(null, true);
  await profilesOf(root).profiles.tidy();
  assert.equal(lstatSync(join(root, "Cache"), { throwIfNoEntry: false }), undefined);
  assert.ok(holds(elsewhere));
});

test("the saved choices keep what a newer release adds", async () => {
  mkdirSync(join(CLEAR_ON_QUIT_PATH, ".."), { recursive: true });
  writeFileSync(CLEAR_ON_QUIT_PATH, JSON.stringify({ version: 2, profiles: ["shared", "../../elsewhere", 7], later: { kept: true } }));
  assert.deepEqual(profilesToClear(), [null], "an entry that names no profile is not a folder to clear");
  await setClearsOnQuit(BOT, true);
  await setClearsOnQuit(null, false);
  const saved = JSON.parse(readFileSync(CLEAR_ON_QUIT_PATH, "utf8"));
  assert.deepEqual([saved.later, saved.profiles], [{ kept: true }, ["../../elsewhere", 7, BOT]]);
});

test("the browser's own quit closes its pages, clears once, and does so after it was disposed too", { skip }, async () => {
  const profilePath = join(fixture, "manager");
  await setClearsOnQuit(null, true);
  const browser = standIn.createBrowserManager({ profilePath });
  browser.user.open("https://portal.example/");
  await standIn.settle(3);
  const page = standIn.contentsOf("https://portal.example/");
  standIn.cleared.length = 0;
  const quit = browser.quit();
  assert.equal(page.isDestroyed(), true);
  assert.equal(browser.quit(), quit);
  await quit;
  assert.deepEqual(standIn.cleared, ["connections", "serviceworkers", "storage", "cache", "sign-ins", "flush"]);
  assert.equal(browser.quit(), null, "nothing is left to wait for");
  assert.throws(() => browser.user.open("https://portal.example/"), /./, "no page loads after it");

  // Set, but the browser was never used: nothing is there, and nobody has it.
  await standIn.createBrowserManager({ profilePath: join(fixture, "never-used") }).quit();
  assert.equal(events().at(-1).outcome, "cleared");
  assert.equal(existsSync(join(fixture, "never-used")), false);

  const off = standIn.createBrowserManager({ profilePath: join(fixture, "manager-off") });
  await setClearsOnQuit(null, false);
  off.user.open("");
  off.dispose();
  standIn.cleared.length = 0;
  await off.quit();
  assert.deepEqual(standIn.cleared, []);
});

test("the setting says whom it affects, what stays and what it does not protect against", () => {
  const page = props => markup(ClearOnQuitSetting, { view: { on: false, pending: false }, botName: "Clerk", ownBrowser: true, onChange() {}, ...props });
  const off = page();
  assert.match(off, /Clear website sign-ins when Gizmo quits/);
  assert.match(off, /Signs Clerk and its tasks out of every site/);
  assert.match(off, /History, bookmarks and downloads stay/);
  assert.match(off, /Gizmo doesn’t encrypt cookies, and programs you run could copy them/);
  assert.match(off, /How sign-ins are stored/);
  assert.doesNotMatch(off, /After a crash|still on this computer/);
  assert.match(page({ ownBrowser: false }), /Signs Gizmo and every bot that shares this profile out/);
  assert.doesNotMatch(off, /could not read this setting/);
  assert.match(page({ view: { on: true, pending: false, lost: true } }), /could not read this setting, so it is now on for every browser that had been used/);
  assert.match(page({ view: { on: true, pending: true } }), /Tasks that need a sign-in stop until you sign in.*Some earlier sign-in data is still on this computer/s);
});
