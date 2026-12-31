// Who can open the browser's folder, which holds the cookies of every site
// the user is signed in to (#1607, src/browser/folder-access.js).
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { fixtureHome } from "./helpers/fixture-home.js";
import { markup } from "./fixtures/renderer-components.js";

const { root: fixture } = fixtureHome("browser-folder-access");
const { createBrowserManager, skip } = await standInBrowser();
const { browserFolderAccess, keepPrivate, othersMayOpen } = await import("../src/browser/folder-access.js");
const { windowsSystemTool } = await import("../src/windows-system.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { BrowserFolderAccess } = await import("../src/desktop/renderer/BrowserFolderAccess.jsx");

const WINDOWS = process.platform === "win32";
const BOT = "01234567-89ab-4cde-8f01-23456789abcd";
const ME = "S-1-5-21-1-2-3-1001";
const PRIVATE = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;

// Lets every account on the computer read a folder, as a careless
// permission change would.
function shareFolder(folder) {
  if (!WINDOWS) { chmodSync(folder, 0o755); return; }
  const { status, stderr } = spawnSync(windowsSystemTool("icacls.exe"), [folder, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { encoding: "utf8", windowsHide: true });
  assert.equal(status, 0, stderr);
}
const place = name => join(fixture, name, "browser");

test("an access list for the user, administrators and SYSTEM is private; anyone else who can open it is not", () => {
  for (const list of [
    PRIVATE,
    PRIVATE.replace("PAI", "AI").replaceAll("OICI", "OICIID"),
    // Placeholders for the owner, this computer's administrator accounts and store-app sandboxes.
    `${PRIVATE}(A;OICIIO;FA;;;CO)(A;;FA;;;LA)(A;;FA;;;S-1-5-21-9-9-9-512)(A;OICI;0x1200a9;;;S-1-15-3-1024-1-2)`,
    // Denied, or allowed to pass through and read attributes only.
    `D:(D;;FA;;;BU)${PRIVATE.slice(5)}(A;;0x100080;;;WD)(A;;WP;;;BU)`,
  ]) assert.equal(othersMayOpen(list, ME), false, list);
  for (const entry of ["(A;OICIID;FA;;;S-1-5-21-1-2-3-1002)", "(A;;0x1200a9;;;BU)", "(A;;FR;;;WD)", "(A;OICIIO;GR;;;AU)", "(A;OICIIO;GXGR;;;BU)", "(A;;WD;;;BU)",
    "(A;;0x80000000;;;WD)", "(A;;QQ;;;BU)", "(XA;;FR;;;BU;(@User.Office == 1))"]) {
    assert.equal(othersMayOpen(PRIVATE + entry, ME), true, entry);
  }
  assert.equal(othersMayOpen("D:NO_ACCESS_CONTROL", ME), true);
  assert.equal(othersMayOpen(PRIVATE, "S-1-5-21-1-2-3-1002"), true, "the list of another user");
  for (const unreadable of ["", null, "O:BAG:BA", "D:AI(A;;FA;;;SY)junk", `${PRIVATE}(XA;;FR;;;BU;(Member_of {SID(BA)}))`]) assert.equal(othersMayOpen(unreadable, ME), null, String(unreadable));
  assert.equal(othersMayOpen(PRIVATE, null), null);
});

test("the browser limits the folders it makes, the shared one and a bot's", { skip }, async t => {
  const profilePath = place("made"), parent = join(profilePath, "..");
  mkdirSync(parent, { recursive: true });
  shareFolder(parent);
  assert.deepEqual(await browserFolderAccess(profilePath), { access: "none" });
  const browser = createBrowserManager({ profilePath, computerForChat: () => ({ profile: BOT, folder: null }) });
  t.after(() => browser.dispose());
  browser.user.open("");
  browser.showChat("clerk");
  browser.user.open("");
  assert.ok(existsSync(join(profilePath, "bots", BOT)));
  assert.deepEqual(await browserFolderAccess(profilePath), { access: "private" });
});

test("a new bot's folder is limited although the browser's folder is open to others", { skip }, async t => {
  const profilePath = place("older");
  mkdirSync(profilePath, { recursive: true });
  shareFolder(profilePath);
  const browser = createBrowserManager({ profilePath, computerForChat: () => ({ profile: BOT, folder: null }) });
  t.after(() => browser.dispose());
  browser.showChat("clerk");
  browser.user.open("");
  assert.deepEqual(await browserFolderAccess(join(profilePath, "bots", BOT)), { access: "private" });
  assert.deepEqual(await browserFolderAccess(profilePath), { access: WINDOWS ? "others" : "private" });
});

test("an existing folder is reported on Windows, never changed, and corrected elsewhere", async () => {
  const folder = place("existing"), bot = join(folder, "bots", BOT);
  mkdirSync(bot, { recursive: true });
  keepPrivate(folder, { created: true });
  if (!WINDOWS) for (const path of [join(folder, "bots"), bot]) keepPrivate(path, { created: true });
  assert.deepEqual(await browserFolderAccess(folder), { access: "private" });
  shareFolder(bot);
  assert.deepEqual(await browserFolderAccess(folder), { access: WINDOWS ? "others" : "private" }, "on Windows a bot's folder counts too");
  keepPrivate(bot, { created: false });
  assert.deepEqual(await browserFolderAccess(folder), { access: WINDOWS ? "others" : "private" });
  shareFolder(folder);
  keepPrivate(folder, { created: false });
  assert.deepEqual(await browserFolderAccess(folder), { access: WINDOWS ? "others" : "private" });
  if (!WINDOWS) assert.equal(statSync(folder).mode & 0o777, 0o700);
  const seen = JSON.stringify(diagnosticEvents().filter(({ event }) => event === "browser_folder_access"));
  if (WINDOWS) assert.match(seen, /others/);
  assert.ok(!seen.includes(BOT) && !/S-1-5|existing/.test(seen), "no folder or account");
});

test("a Microsoft Entra account gets its new folders limited too, and an account Windows does not name is a failure", { skip: !WINDOWS && "Windows access lists" }, t => {
  const ENTRA = "S-1-12-1-1111111111-2222222222-3333333333-444444444";
  const folder = place("entra");
  mkdirSync(folder, { recursive: true });
  const granted = [];
  let account = `"azuread\\clerk","${ENTRA}"\r\n`;
  const mock = t.mock.method(childProcess, "spawnSync", (program, args) => {
    if (/whoami/i.test(program)) return { status: 0, stdout: account };
    if (args.includes("/save")) writeFileSync(args[args.indexOf("/save") + 1], `browser\r\n${granted.length ? PRIVATE.replace(ME, ENTRA) : `${PRIVATE}(A;;FA;;;BU)`}\r\n`, "utf16le");
    if (args.includes("/grant:r")) granted.push(...args);
    return { status: 0, stdout: "" };
  });
  syncBuiltinESMExports();
  const failures = () => diagnosticEvents().filter(({ event, outcome }) => event === "browser_folder_access" && outcome === "failed").length;
  try {
    const before = failures();
    keepPrivate(folder, { created: true });
    assert.ok(granted.includes(`*${ENTRA}:(OI)(CI)F`));
    assert.equal(failures(), before);
    account = '"clerk",""\r\n';
    granted.length = 0;
    keepPrivate(folder, { created: true });
    assert.deepEqual([granted.length, failures()], [0, before + 1]);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("outside Windows the browser's own folder decides: nobody gets past it", { skip: WINDOWS && "modes" }, async () => {
  const folder = place("modes"), bots = join(folder, "bots");
  mkdirSync(join(bots, BOT), { recursive: true });
  chmodSync(bots, 0o755);
  chmodSync(folder, 0o700);
  assert.deepEqual(await browserFolderAccess(folder), { access: "private" });
  chmodSync(folder, 0o711);
  assert.deepEqual(await browserFolderAccess(folder), { access: "others" });
});

test("a link is reported and what it leads to is neither read nor changed", async () => {
  const target = place("target");
  mkdirSync(target, { recursive: true });
  shareFolder(target);
  const link = join(fixture, "linked");
  symlinkSync(target, link, "junction");
  const mode = statSync(target).mode;
  assert.deepEqual(await browserFolderAccess(link), { access: "link" });
  keepPrivate(link, { created: false });
  assert.equal(statSync(target).mode, mode);
  assert.deepEqual(await browserFolderAccess(target), { access: "others" });
});

test("Settings, Data says who can open it, and nothing while only the user can", () => {
  const page = access => markup(BrowserFolderAccess, { access, folder: "~/.orion" });
  for (const access of ["private", "none", undefined]) assert.equal(page(access), "");
  assert.match(page("others"), /Other accounts on this computer can open the browser folder in ~\/\.orion, which holds your website sign-ins\..*How to close it/);
  assert.match(page("link"), /did not check.*because it is a link/);
  assert.match(page("unknown"), /could not check/);
});
