// Who can open the browser's folder (#1607). It holds the cookies of every
// site the user is signed in to, and Gizmo does not encrypt them: only the
// user, administrators and SYSTEM may read it (mode 700 on macOS and Linux,
// where nobody gets to a folder inside one they cannot pass; access lists
// there are not looked at).
//
// A folder Gizmo has just made is corrected on the spot, while it is empty.
// An existing one on Windows is only reported (Settings, Data): its access
// list may be someone's decision, and a new one would go to every file in
// it. Links are never followed. Independent of Electron.
import { execFile, spawnSync } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { removeTreeSync } from "../core/remove-tree.js";
import { recordDiagnostic } from "../diagnostics.js";
import { windowsSystemTool } from "../windows-system.js";
import { profileKeys } from "./clear-on-quit.js";

const ADMINISTRATORS = "S-1-5-32-544", SYSTEM = "S-1-5-18";

// --- Windows access lists (SDDL, as icacls /save writes them) -------------------

const RIGHTS = { FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0, GA: 0x10000000, GR: 0x80000000, GW: 0x40000000, GX: 0x20000000,
  SD: 0x10000, RC: 0x20000, WD: 0x40000, WO: 0x80000, CC: 1, DC: 2, LC: 4, SW: 8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100 };
// Reading or listing, changing, deleting, and giving oneself any of these.
// Passing through a folder or reading its attributes shows nothing of it.
const OPENS = [0x1, 0x2, 0x4, 0x40, 0x10000, 0x40000, 0x80000, 0x10000000, 0x40000000, 0x80000000];

function opens(rights) {
  if (/^0x[0-9a-f]+$/i.test(rights)) return OPENS.some((bit) => Math.floor(Number(rights) / bit) % 2 === 1);
  const names = rights.match(/../g) ?? [];
  // An unknown right counts: better one warning too many.
  return names.some((name) => !Object.hasOwn(RIGHTS, name) || OPENS.some((bit) => Math.floor(RIGHTS[name] / bit) % 2 === 1));
}

// Administrators, SYSTEM, whoever made a file (the user), the administrator
// accounts of this computer and its domain, and the sandboxes Windows runs
// the user's own store apps in, which are not another account.
const TRUSTED = /^(?:BA|SY|LA|DA|EA|CO|OW|AC|S-1-3-[04]|S-1-5-18|S-1-5-32-544|S-1-5-21-[\d-]+-(?:500|512|519)|S-1-15-[\d-]+)$/;

// Whether an access list lets anyone else open the folder or what will be
// in it; null when it cannot be read.
export function othersMayOpen(sddl, userSid) {
  const match = /^D:([A-Z_]*)(.*)$/.exec(String(sddl ?? "").trim());
  if (!match || !userSid) return null;
  if (match[1].includes("NO_ACCESS_CONTROL")) return true;
  const entries = match[2].match(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g) ?? [];
  if (entries.join("") !== match[2]) return null;
  return entries.some((entry) => {
    const [type, , rights, , , trustee] = entry.slice(1, -1).split(";");
    return ["A", "OA", "XA", "ZA"].includes(type) && trustee !== userSid && !TRUSTED.test(trustee) && opens(rights);
  });
}

const OPTIONS = { windowsHide: true, encoding: "utf8", timeout: 10_000 };
// The user's own number, the last column of whoami's row: S-1-5-21-… for a
// local or domain account, S-1-12-1-… for a Microsoft Entra one.
function sidIn(output) {
  const sid = /"(S-1-(?:5|12)-[\d-]+)"\s*$/.exec(String(output))?.[1];
  if (!sid) throw new Error("Windows did not say which account this is.");
  return sid;
}
const WHOAMI = ["/user", "/fo", "csv", "/nh"];
// Every second line of what it saves is an access list; the others are names.
const listsIn = (file) => readFileSync(file, "utf16le").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean).filter((_line, index) => index % 2 === 1);

function scratchFile() {
  const folder = mkdtempSync(join(tmpdir(), "gizmo-access-"));
  const done = () => { try { removeTreeSync(folder); } catch { /* names and access lists only */ } };
  return { file: join(folder, "list"), done };
}

function runTool(name, args) {
  const result = spawnSync(windowsSystemTool(name), args, OPTIONS);
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${name} exited with ${result.status}`);
  return result.stdout;
}

function windowsAccess(folder, sid) {
  const { file, done } = scratchFile();
  try {
    runTool("icacls.exe", [folder, "/save", file, "/L", "/Q"]);
    return othersMayOpen(listsIn(file)[0], sid);
  } finally { done(); }
}

// folder is new and empty.
function limitNewFolder(folder) {
  const sid = sidIn(runTool("whoami.exe", WHOAMI));
  if (windowsAccess(folder, sid) !== true) return;
  // /reset drops entries of its own, which /inheritance:r would keep.
  runTool("icacls.exe", [folder, "/reset", "/L", "/Q"]);
  runTool("icacls.exe", [folder, "/inheritance:r", "/grant:r", ...[sid, ADMINISTRATORS, SYSTEM].map((who) => `*${who}:(OI)(CI)F`), "/L", "/Q"]);
  if (windowsAccess(folder, sid) !== false) throw new Error("The new folder is still open to others.");
}

// Opened first and changed through that handle: never what a link leads to.
function setOwnerOnly(folder) {
  const handle = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(handle);
    if (stat.uid === process.getuid() && stat.mode & 0o077) fchmodSync(handle, 0o700);
  } finally { closeSync(handle); }
}

// The browser is about to use this folder of Gizmo's. created: this process
// just made it. A failure does not stop the browser: Settings reports it.
export function keepPrivate(folder, { created }) {
  try {
    if (process.platform !== "win32") setOwnerOnly(folder);
    else if (created) limitNewFolder(folder);
  } catch (error) { recordDiagnostic("browser_folder_access", { phase: "create", outcome: "failed", error }); }
}

// --- For Settings, Data ---------------------------------------------------------

const run = promisify(execFile);

async function windowsLists(targets) {
  const [{ stdout }, ...lists] = await Promise.all([run(windowsSystemTool("whoami.exe"), WHOAMI, OPTIONS), ...targets.map(async (target) => {
    const { file, done } = scratchFile();
    try {
      await run(windowsSystemTool("icacls.exe"), [target, "/save", file, "/L", "/Q"], OPTIONS);
      return listsIn(file);
    } finally { done(); }
  })]);
  const sid = sidIn(stdout);
  return lists.flatMap((list) => (list.length ? list.map((sddl) => othersMayOpen(sddl, sid)) : [null]));
}

// { access }: "private"; "others" when another account can open the browser's
// folder or a bot's in it; "link", which is not followed; "none" before the
// browser was first used; "unknown" when it could not be read.
export async function browserFolderAccess(root) {
  let access = "unknown";
  try {
    const folders = [root, join(root, "bots"), ...profileKeys(root).filter(Boolean).map((key) => join(root, "bots", key))]
      .map((path) => ({ path, stat: lstatSync(path, { throwIfNoEntry: false }) })).filter(({ stat }) => stat);
    if (!folders.length) return { access: "none" };
    if (folders.some(({ stat }) => stat.isSymbolicLink() || !stat.isDirectory())) return { access: "link" };
    const open = process.platform === "win32"
      // One call lists every bot's folder.
      ? await windowsLists([root, ...(folders.length > 1 ? [join(root, "bots")] : []), ...(folders.length > 2 ? [join(root, "bots", "*")] : [])])
      : [(folders[0].stat.mode & 0o077) !== 0];
    access = open.includes(true) ? "others" : open.includes(null) ? "unknown" : "private";
  } catch (error) { recordDiagnostic("browser_folder_access", { phase: "check", outcome: "failed", error }); }
  if (access === "others") recordDiagnostic("browser_folder_access", { phase: "check", outcome: "others" });
  return { access };
}
