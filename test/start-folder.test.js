// The default workspace when nobody chose the folder Gizmo was started in
// (#1600): Windows starts the sign-in entry in System32.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { removeTree } from "./helpers/fixture-home.js";
import { PACKAGE_ROOT } from "../src/constants.js";
import { createDesktopUI } from "../src/desktop/ui.js";
import { relaunchCommand } from "../src/desktop/launch.js";
import { leaveSystemFolder, systemFolderKind, systemFolderLabel } from "../src/start-folder.js";
import { standardMachineFolders, windowsFolder, windowsSystemTool } from "../src/windows-system.js";

const WINDOWS = process.platform === "win32";
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
// Where nobody chose to be: what a sign-in start gets on Windows, and "/".
const SYSTEM_START = WINDOWS ? dirname(windowsSystemTool("reg.exe")) : "/";

function folder(t, prefix = "gizmo start folder ") {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => removeTree(path));
  return path;
}

test("the Windows folder, Gizmo's own folders and a drive root are system folders however they are written", () => {
  const options = { platform: "win32", home: "C:\\Users\\me", windows: "C:\\Windows", installs: ["D:\\Apps\\Gizmo"] };
  for (const [path, kind] of [
    ["C:\\Windows", "windows"], ["C:\\Windows\\System32", "windows"], ["c:\\WINDOWS\\system32\\", "windows"],
    ["C:\\Windows\\SysWOW64", "windows"], ["C:\\Windows\\Sysnative", "windows"], ["C:/Windows/System32", "windows"],
    ["\\\\?\\C:\\Windows\\System32", "windows"], ["C:\\Users\\..\\Windows\\System32", "windows"],
    ["D:\\Apps\\Gizmo", "install"], ["d:\\apps\\gizmo\\versions\\0123abc", "install"],
    [`${standardMachineFolders().programFiles}\\Wingman\\app`, "install"],
    ["C:\\", "root"], ["Q:\\", "root"], ["\\\\?\\Q:\\", "root"], ["\\\\server\\C$", "root"], ["\\\\server\\C$\\", "root"],
  ]) assert.equal(systemFolderKind(path, options), kind, path);
});

test("a folder someone chose is kept, also one with a name like a system folder's", () => {
  const options = { platform: "win32", home: "C:\\Users\\me", windows: "C:\\Windows", installs: ["D:\\Apps\\Gizmo"] };
  for (const path of ["C:\\Users\\me", "C:\\Users\\me\\project", "C:\\WindowsTools", "C:\\Windows.old\\x", "D:\\Apps", "D:\\Apps\\Gizmo2",
    "D:\\work\\Windows\\System32", "\\\\server\\share\\project", "\\\\server\\share"]) {
    assert.equal(systemFolderKind(path, options), null, path);
  }
  // The home folder is never one, wherever it was put.
  assert.equal(systemFolderKind("H:\\", { ...options, home: "h:\\" }), null);
  for (const unknown of ["", null, undefined]) assert.equal(systemFolderKind(unknown, options), null);
  assert.equal(systemFolderLabel("C:\\Users\\me\\project", options), null);
  // A checkout is a project like any other, never an installed copy.
  assert.equal(systemFolderKind(PACKAGE_ROOT), null);
});

test("a link into a system folder is one, by what it points at", (t) => {
  const root = folder(t), install = join(root, "Installed Gizmo"), link = join(root, "link");
  mkdirSync(join(install, "src"), { recursive: true });
  symlinkSync(install, link, "junction");
  assert.equal(systemFolderKind(link, { installs: [install] }), "install");
  assert.equal(systemFolderKind(join(link, "src"), { installs: [install] }), "install");
  assert.equal(systemFolderKind(join(install, "src"), { installs: [link] }), "install");
  assert.equal(systemFolderKind(root, { installs: [install] }), null);
});

test("this computer's own system folders, also by short name and network path", { skip: !WINDOWS && "Windows only" }, (t) => {
  const windows = windowsFolder(), drive = parse(windows).root;
  for (const path of [windows, SYSTEM_START, SYSTEM_START.toUpperCase()]) assert.equal(systemFolderKind(path), "windows", path);
  assert.equal(systemFolderKind(drive), "root");
  // Program Files\Wingman's parent has a short name on drives that make them.
  const short = join(drive, "PROGRA~1"), long = standardMachineFolders().programFiles;
  if (existsSync(short) && realpathSync.native(short) === long) assert.equal(systemFolderKind(short, { installs: [long] }), "install");
  else t.diagnostic("no short names on this drive");
  // Administrators only.
  const share = `\\\\localhost\\${drive[0]}$${windows.slice(2)}\\System32`;
  if (existsSync(share)) assert.equal(systemFolderKind(share), "windows");
  else t.diagnostic("the administrative share cannot be read");
});

// Starts a small process in cwd, as the desktop starts, and says where its
// chats, bots and tasks would work.
function startIn(cwd, home) {
  const url = (path) => JSON.stringify(new URL(`../${path}`, import.meta.url).href);
  const script = `import { leaveSystemFolder } from ${url("src/start-folder.js")};
    const moved = leaveSystemFolder();
    const { workspaceDirectory } = await import(${url("src/workspace.js")});
    const { createBot } = await import(${url("src/bots.js")});
    const bot = createBot({ name: "Notes", mission: "Take notes", schedule: null });
    console.log(JSON.stringify({ moved, workspace: workspaceDirectory(), bot: bot.workspace }));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd, encoding: "utf8", windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

test("a sign-in start works in the home folder, and so do the bots made there", (t) => {
  const home = folder(t);
  assert.deepEqual(startIn(SYSTEM_START, home), { moved: true, workspace: home, bot: home });
});

test("a shortcut start in the home folder and a terminal start in a project keep their folder", (t) => {
  const home = folder(t), project = folder(t, "gizmo project ");
  assert.deepEqual(startIn(home, home), { moved: false, workspace: home, bot: home });
  assert.deepEqual(startIn(project, home), { moved: false, workspace: project, bot: project });
});

test("a start folder that is gone, or a home folder that cannot be opened, never stops a start", () => {
  const moves = [];
  const gone = { cwd() { throw new Error("ENOENT: uv_cwd"); }, chdir: (path) => moves.push(path) };
  assert.equal(leaveSystemFolder({ host: gone, home: "home" }), true);
  assert.deepEqual(moves, ["home"]);
  const noHome = { cwd: () => SYSTEM_START, chdir() { throw new Error("ENOENT"); } };
  assert.equal(leaveSystemFolder({ host: noHome, home: "home" }), false);
});

test("the desktop and the background scheduler leave a system folder before anything else runs", () => {
  const main = source("src/desktop/main.js");
  const first = main.replace(/^import [\s\S]*?;$/gm, "").replace(/^\/\/.*$/gm, "").trim();
  assert.ok(first.startsWith("leaveSystemFolder();"), first.slice(0, 80));
  const daemon = source("src/cli.js").split("async function runSchedulerDaemon")[1];
  const leaves = daemon.indexOf(".leaveSystemFolder()");
  assert.ok(leaves > 0 && leaves < daemon.indexOf('import("./scheduler.js")'));
});

test("an update restart never carries a system folder along", (t) => {
  const install = folder(t);
  mkdirSync(join(install, "docs"));
  writeFileSync(join(install, "release.json"), "{}");
  const cwdFrom = (path) => relaunchCommand({ node: "node", root: install, cwd: () => path })[2].cwd;
  assert.equal(cwdFrom(SYSTEM_START), homedir());
  assert.equal(cwdFrom(parse(process.cwd()).root), homedir());
  assert.equal(cwdFrom(install), homedir());
  assert.equal(cwdFrom(join(install, "docs")), homedir());
  const project = folder(t);
  assert.equal(cwdFrom(project), project);
});

test("a restart of a git checkout stays in the checkout, and in a folder of it", (t) => {
  const checkout = folder(t), docs = join(checkout, "docs");
  mkdirSync(docs);
  mkdirSync(join(checkout, ".git"));
  for (const path of [checkout, docs]) assert.equal(relaunchCommand({ node: "node", root: checkout, cwd: () => path })[2].cwd, path);
  assert.equal(relaunchCommand({ node: "node", root: PACKAGE_ROOT, cwd: () => PACKAGE_ROOT })[2].cwd, PACKAGE_ROOT);
});

// The real entry points, started in a system folder: a preload reports the
// first folder the process moves to and ends it there, before it can open a
// window or run a task. Electron is a stand-in whose every member does nothing.
function firstMoveOf(t, entry, args = []) {
  const home = folder(t);
  const preload = `import { registerHooks } from "node:module";
    const move = process.chdir.bind(process);
    process.chdir = (path) => { move(path); console.log("moved " + process.cwd()); process.exit(0); };
    const names = "app BrowserWindow WebContentsView ipcMain dialog Menu MenuItem shell clipboard crashReporter powerMonitor powerSaveBlocker net utilityProcess Notification screen session Tray nativeImage nativeTheme protocol webContents safeStorage systemPreferences desktopCapturer globalShortcut MessageChannelMain".split(" ");
    const stub = "const nothing = new Proxy(function () {}, { get: (_, key) => key === Symbol.toPrimitive ? () => '' : key === 'then' ? undefined : nothing, apply: () => nothing, construct: () => nothing });"
      + names.map((name) => "export const " + name + " = nothing;").join("") + "export default nothing;";
    registerHooks({
      resolve: (specifier, context, next) => specifier === "electron" ? { url: "stub:electron", format: "module", shortCircuit: true } : next(specifier, context),
      load: (url, context, next) => url === "stub:electron" ? { format: "module", source: stub, shortCircuit: true } : next(url, context),
    });`;
  const run = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, join(PACKAGE_ROOT, entry), ...args],
    { cwd: SYSTEM_START, encoding: "utf8", windowsHide: true, timeout: 60_000, env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.match(run.stdout, /^moved /m, run.stderr);
  assert.equal(run.stdout.trim().split("\n").at(-1).trim(), `moved ${home}`);
}

test("the desktop app itself leaves a system folder", (t) => firstMoveOf(t, "src/desktop/main.js"));
test("the background scheduler itself leaves a system folder", (t) => firstMoveOf(t, "src/main.js", ["scheduler", "--sign-in"]));

// A chat saved while Gizmo worked in System32: its first message asks.
async function askedFor(saved) {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const answer = ui.confirmWorkspace(saved);
  const prompt = events.find((event) => event.type === "prompt");
  ui.answer(prompt.id, "here");
  assert.equal(await answer, true);
  return prompt;
}

test("a chat saved in a system folder names it and offers the home folder", async (t) => {
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(homedir());
  const prompt = await askedFor(SYSTEM_START);
  assert.ok(prompt.label.startsWith(`This chat worked in ${SYSTEM_START}, ${WINDOWS ? "a Windows system folder" : "the top of a drive"}. Gizmo will use your home folder, `), prompt.label);
  assert.ok(prompt.label.includes(process.cwd()));
  assert.deepEqual(prompt.items.map((item) => item.label), ["Cancel", "Use home folder"]);
  // Any other folder is asked about as before.
  const other = await askedFor(join(homedir(), "elsewhere"));
  assert.equal(other.label, `Gizmo will use ${process.cwd()}. Earlier file paths may point to different files here.`);
  assert.deepEqual(other.items.map((item) => item.label), ["Cancel", "Continue here"]);
});
