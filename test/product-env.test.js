// Gizmo settings and command aliases (#762), and neutral names for what a web page can see (#768).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { launcherEnv, removeTree } from "./helpers/fixture-home.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteEnv, envNames, childEnv, envSource, readEnv, setEnv } from "../src/env-names.js";
import { useDesktopFixture } from "../scripts/desktop-fixture.js";
import { runEnvironment } from "../eval/lib/provider.js";
import { desktopSettingsSnapshot } from "../src/desktop/settings.js";
import { eventLogEnabled } from "../src/event-log.js";
import { tuiSupported } from "../src/tui/index.js";
import { claudeCodeStatus } from "../src/model-runtimes/claude-code.js";
import { installBlocker, updateBaseUrl } from "../src/update/updater.js";
import { preparedDesktopRuntime, resolveElectronExecutable } from "../src/desktop/launch.js";
import { addGizmoCommand, commandRunsInstall, posixCommandPath, terminalCommandPath, terminalCommandText, TERMINAL_COMMAND_NAMES } from "../src/desktop/app-identity.js";
import { planUninstall, shortcutFolders } from "../src/update/uninstall.js";
import { createRunBrowserHost, NO_DESKTOP } from "../src/browser/run-channel.js";
import { launchOrigin, LAUNCHED_AT_ENV } from "../src/desktop/launch-timings.js";
import { DIALOG_PATH, DIALOG_URL_PATTERN, frameWindowScript, pageDialogScript } from "../src/browser/page-dialogs.js";
import { PAGE_AGENT_INSTALL, PAGE_AGENT_MISSING, pageAgentCall } from "../src/browser/page-agent.js";
import { WORLD_NAME } from "../src/desktop/browser-driver.js";

const fixture = mkdtempSync(join(tmpdir(), "wingman-env-"));
after(() => removeTree(fixture));
let folders = 0;
const folder = () => { const path = join(fixture, String(++folders)); mkdirSync(path, { recursive: true }); return path; };

// Exercise the same consumers with each name alone and with conflicting values.
function spellings(name, current, legacy) {
  return [
    { env: { [`GIZMO_${name}`]: current }, expect: current },
    { env: { [`GIZMO_${name}`]: current, [`ORION_${name}`]: legacy, [`WINGMAN_${name}`]: legacy, [`EDITH_${name}`]: legacy }, expect: current },
    { env: { [`ORION_${name}`]: current }, expect: current },
    { env: { [`ORION_${name}`]: current, [`WINGMAN_${name}`]: legacy, [`EDITH_${name}`]: legacy }, expect: current },
    { env: { [`WINGMAN_${name}`]: current }, expect: current },
    { env: { [`EDITH_${name}`]: legacy }, expect: legacy },
    { env: { [`WINGMAN_${name}`]: current, [`EDITH_${name}`]: legacy }, expect: current },
  ];
}

// --- The helpers ------------------------------------------------------------

test("readEnv prefers GIZMO_, then ORION_, WINGMAN_ and EDITH_. Empty counts as unset", () => {
  assert.deepEqual(envNames("NODE"), ["GIZMO_NODE", "ORION_NODE", "WINGMAN_NODE", "EDITH_NODE"]);
  for (const prefixed of envNames("NODE")) assert.throws(() => envNames(prefixed), /name/);
  assert.throws(() => envNames("node"), /name/);
  for (const { env, expect } of spellings("NODE", "/new/node", "/old/node")) assert.equal(readEnv(env, "NODE"), expect);
  assert.equal(readEnv({}, "NODE"), undefined);
  assert.equal(readEnv({ GIZMO_NODE: "", ORION_NODE: "/previous" }, "NODE"), "/previous");
  assert.equal(readEnv({ ORION_NODE: "", WINGMAN_NODE: "/previous" }, "NODE"), "/previous");
  assert.equal(readEnv({ WINGMAN_NODE: "", EDITH_NODE: "/old" }, "NODE"), "/old");
  assert.equal(envSource({ GIZMO_NODE: "/new", ORION_NODE: "/previous" }, "NODE"), "GIZMO_NODE");
  assert.equal(envSource({ EDITH_NODE: "/old" }, "NODE"), "EDITH_NODE");
  assert.equal(envSource({ WINGMAN_NODE: "/n", EDITH_NODE: "/old" }, "NODE"), "WINGMAN_NODE");
  assert.equal(envSource({}, "NODE"), null);
});

test("a child receives matching values under every name a previous release reads", () => {
  assert.deepEqual(childEnv("UPDATE_URL", "http://x/"), {
    GIZMO_UPDATE_URL: "http://x/", ORION_UPDATE_URL: "http://x/", WINGMAN_UPDATE_URL: "http://x/", EDITH_UPDATE_URL: "http://x/",
  });
  const env = { EDITH_NODE: "/stale" };
  setEnv(env, "NODE", "/runtime");
  assert.deepEqual(env, { GIZMO_NODE: "/runtime", ORION_NODE: "/runtime", WINGMAN_NODE: "/runtime", EDITH_NODE: "/runtime" });
  deleteEnv(env, "NODE");
  assert.deepEqual(env, {});
});

test("launcher, desktop and eval fixtures cannot inherit a user's data folder or launch settings", () => {
  const outside = folder();
  const base = { PATH: "/bin", GIZMO_HOME: outside, Gizmo_Home: outside, ORION_HOME: outside, WINGMAN_HOME: outside,
    GIZMO_BIN_DIR: outside, GIZMO_SHORTCUT_DIRS: outside, Gizmo_Electron_Path: outside, GIZMO_LOG: "0", GIZMO_EVAL_ROOT: outside };
  assert.deepEqual(launcherEnv(base), { PATH: "/bin" });
  const root = folder();
  const desktop = { ...base };
  useDesktopFixture({ setPath() {} }, root, { env: desktop });
  assert.equal(desktop.HOME, root);
  assert.equal(desktop.USERPROFILE, root);
  assert.ok(desktop.NODE_TEST_CONTEXT);
  assert.equal(desktop.Gizmo_Home, undefined);
  assert.equal(readEnv(desktop, "HOME"), undefined);
  assert.equal(readEnv(desktop, "BIN_DIR"), join(root, "bin"));
  assert.deepEqual(shortcutFolders({ env: desktop }), [{ folder: join(root, "Desktop"), admin: false }]);
  assert.equal(eventLogEnabled(desktop), true);
  const dataDir = join(root, "data");
  const env = runEnvironment({ root, home: root, dataDir }, { env: {} }, { base });
  assert.equal(readEnv(env, "EVAL_ROOT"), root);
  assert.equal(readEnv(env, "HOME"), dataDir);
  assert.equal(eventLogEnabled(env), true);
  assert.ok(!Object.values(env).includes(outside));
  assert.equal(base.GIZMO_HOME, outside, "the parent's environment was left alone");
});

// --- Each user-facing variable ------------------------------------------------

test("the retired keep-awake preferences stay out of Settings", () => {
  for (const { env } of spellings("KEEP_AWAKE", "0", "1")) {
    const snapshot = desktopSettingsSnapshot({ KEEP_AWAKE: "0" }, env);
    assert.equal("keepAwake" in snapshot, false);
    assert.equal("keepAwakeVariable" in snapshot, false);
    assert.deepEqual(snapshot.configWarnings, []);
  }
});

test("LOG turns the event log on or off under each name", () => {
  for (const { env, expect } of spellings("LOG", "1", "0")) assert.equal(eventLogEnabled({ NODE_TEST_CONTEXT: "x", ...env }), expect === "1");
});

test("CLASSIC_CLI keeps the plain terminal under each name", () => {
  const tty = { isTTY: true, columns: 120, rows: 40 };
  assert.equal(tuiSupported({ stdin: tty, stdout: tty, env: {} }), true);
  for (const { env } of spellings("CLASSIC_CLI", "1", "yes")) assert.equal(tuiSupported({ stdin: tty, stdout: tty, env }), false);
  assert.equal(tuiSupported({ stdin: tty, stdout: tty, env: { GIZMO_CLASSIC_CLI: "0", ORION_CLASSIC_CLI: "1" } }), true, "GIZMO_ wins");
  assert.equal(tuiSupported({ stdin: tty, stdout: tty, env: { WINGMAN_CLASSIC_CLI: "0", EDITH_CLASSIC_CLI: "1" } }), true, "WINGMAN_ wins");
});

test("UPDATE_URL and NODE are read under each name by the updater", () => {
  for (const { env, expect } of spellings("UPDATE_URL", "http://new.test/content/", "http://old.test/content/")) assert.equal(updateBaseUrl(env), expect);
  for (const { env } of spellings("NODE", "/new/node", "/old/node")) assert.equal(installBlocker({}, env), null);
  assert.match(installBlocker({}, {}), /shortcut/);
});

test("CLAUDE_PATH is read under each name", () => {
  for (const { env, expect } of spellings("CLAUDE_PATH", "C:\\new\\claude.exe", "C:\\old\\claude.exe")) assert.equal(claudeCodeStatus({ platform: "win32", env, home: "C:\\none", exists: () => true }).path, expect);
});

test("CODEX_PATH is read under each name", async () => {
  const { createCodexClient } = await import("../src/model-runtimes/codex.js");
  for (const { env, expect } of spellings("CODEX_PATH", "C:\\new\\codex.exe", "C:\\old\\codex.exe")) {
    const saved = Object.fromEntries(envNames("CODEX_PATH").map(name => [name, process.env[name]]));
    deleteEnv(process.env, "CODEX_PATH");
    Object.assign(process.env, env);
    let asked;
    try {
      assert.throws(() => createCodexClient(null, { resolveCommand: (name) => { asked = name; throw new Error("stop"); } }), /stop/);
    } finally {
      for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
    assert.equal(asked, expect);
  }
});

test("ELECTRON_PATH is read under each name, and a wrong one is reported by the name it was given", async () => {
  const directory = folder();
  const current = join(directory, "electron-new");
  const legacy = join(directory, "electron-old");
  writeFileSync(current, ""); writeFileSync(legacy, "");
  for (const { env, expect } of spellings("ELECTRON_PATH", current, legacy)) {
    assert.equal(preparedDesktopRuntime({ env }), expect);
    assert.equal(await resolveElectronExecutable({ env }), expect);
  }
  const missing = join(directory, "missing");
  await assert.rejects(resolveElectronExecutable({ env: { GIZMO_ELECTRON_PATH: missing, ORION_ELECTRON_PATH: current } }), /^Error: GIZMO_ELECTRON_PATH does not point/);
  await assert.rejects(resolveElectronExecutable({ env: { ORION_ELECTRON_PATH: missing } }), /^Error: ORION_ELECTRON_PATH does not point/);
  await assert.rejects(resolveElectronExecutable({ env: { EDITH_ELECTRON_PATH: missing } }), /^Error: EDITH_ELECTRON_PATH does not point/);
  await assert.rejects(resolveElectronExecutable({ env: { WINGMAN_ELECTRON_PATH: missing } }), /^Error: WINGMAN_ELECTRON_PATH does not point/);
});

test("BIN_DIR places the commands under each name", () => {
  for (const { env, expect } of spellings("BIN_DIR", join(fixture, "new"), join(fixture, "old"))) {
    assert.equal(terminalCommandPath(env, "wingman"), join(expect, "wingman.cmd"));
    assert.equal(posixCommandPath(env, fixture, "wingman"), join(expect, "wingman"));
  }
  assert.equal(terminalCommandPath({ LOCALAPPDATA: fixture }, "wingman"), join(fixture, "Microsoft", "WindowsApps", "wingman.cmd"));
  assert.equal(posixCommandPath({}, fixture, "wingman"), join(fixture, ".local", "bin", "wingman"));
});

test("SHORTCUT_DIRS chooses the uninstaller's shortcut folders under each name", () => {
  for (const { env, expect } of spellings("SHORTCUT_DIRS", [join(fixture, "a"), join(fixture, "b")].join(";"), join(fixture, "old"))) {
    assert.deepEqual(shortcutFolders({ env, home: fixture }).map((entry) => entry.folder), expect.split(";"));
  }
});

test("BROWSER_CHANNEL: a scheduled run takes the desktop's browser when any name offers it", async () => {
  const sent = [];
  const channel = { connected: true, on() {}, off() {}, send: (message) => sent.push(message) };
  assert.deepEqual(await createRunBrowserHost({ channel, env: {} }).run("tabs", {}), { error: NO_DESKTOP, not_executed: true });
  assert.deepEqual(await createRunBrowserHost({ channel, env: { GIZMO_BROWSER_CHANNEL: "0", ORION_BROWSER_CHANNEL: "1" } }).run("tabs", {}),
    { error: NO_DESKTOP, not_executed: true }, "GIZMO_ wins");
  assert.deepEqual(await createRunBrowserHost({ channel, env: { WINGMAN_BROWSER_CHANNEL: "0", EDITH_BROWSER_CHANNEL: "1" } }).run("tabs", {}),
    { error: NO_DESKTOP, not_executed: true }, "WINGMAN_ wins");
  const offers = spellings("BROWSER_CHANNEL", "1", "1");
  for (const { env } of offers) await createRunBrowserHost({ channel, env, limitMs: 1 }).run("tabs", {});
  assert.equal(sent.length, offers.length * 2);
  for (let index = 0; index < sent.length; index += 2) {
    const call = sent[index];
    assert.equal(call.type, "edith-browser-call");
    assert.equal(call.operation, "tabs");
    assert.deepEqual(sent[index + 1], { type: "edith-browser-cancel", id: call.id });
  }
});

test("the launch time is read from the current launcher and every earlier spelling", () => {
  const now = 1_000_000_000;
  assert.equal(launchOrigin({ [LAUNCHED_AT_ENV]: String(now - 2) }, now, 1), now - 2);
  assert.equal(launchOrigin({ GIZMO_LAUNCHED_AT: String(now - 3), ORION_LAUNCHED_AT: String(now - 12) }, now, 1), now - 3);
  assert.equal(launchOrigin({ ORION_LAUNCHED_AT: String(now - 12), WINGMAN_LAUNCHED_AT: String(now - 50) }, now, 1), now - 12);
  assert.equal(launchOrigin({ WINGMAN_LAUNCHED_AT: String(now - 50) }, now, 1), now - 50);
  assert.equal(launchOrigin({ EDITH_LAUNCHED_AT: String(now - 60) }, now, 1), now - 60);
  assert.equal(launchOrigin({}, now, 1), 1);
});

// --- The gizmo command --------------------------------------------------------

function installCopy() {
  const root = join(folder(), "Gizmo");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.js"), "// launcher");
  writeFileSync(join(root, "release.json"), "{}");
  return root;
}

test("uninstall --data keeps a folder chosen with GIZMO_HOME even with older overrides present", () => {
  const root = installCopy();
  const home = folder();
  const env = { GIZMO_HOME: folder(), ORION_HOME: folder(), WINGMAN_HOME: folder(), GIZMO_BIN_DIR: folder() };
  const plan = planUninstall({ root, home, env, withData: true, folders: [], canChange: () => true });
  assert.ok(plan.kept.some(line => line.includes(env.GIZMO_HOME) && line.includes("GIZMO_HOME")));
  assert.ok(![...plan.remove, ...plan.admin].some(item => item.data || Object.values(env).includes(item.path)));
});

const isWindows = process.platform === "win32";
const commandText = (root) => isWindows ? terminalCommandText({ executable: "C:\\Gizmo\\electron.exe", launcherRoot: root })
  : `#!/usr/bin/env bash\n# Starts Gizmo\nexec /usr/bin/node ${join(root, "src", "main.js")} "$@"\n`;
const commandPaths = (bin) => Object.fromEntries(TERMINAL_COMMAND_NAMES.map((name) => [name, join(bin, isWindows ? `${name}.cmd` : name)]));

for (const previous of ["orion", "wingman", "edith"]) test(`the desktop adds gizmo beside the previous ${previous} command`, () => {
  assert.deepEqual(TERMINAL_COMMAND_NAMES, ["gizmo", "orion", "wingman", "edith"]);
  const root = installCopy();
  const bin = folder();
  const paths = commandPaths(bin);
  assert.equal(addGizmoCommand({ paths, launcherRoot: root }), false, "no installed command: nothing to follow");
  assert.ok(!existsSync(paths.gizmo));
  writeFileSync(paths[previous], commandText(root));
  if (!isWindows) chmodSync(paths[previous], 0o755);
  const text = isWindows ? commandText(root) : null;
  assert.equal(addGizmoCommand({ paths, launcherRoot: root, text }), true);
  assert.equal(readFileSync(paths.gizmo, "utf8"), commandText(root));
  assert.equal(readFileSync(paths[previous], "utf8"), commandText(root), "the previous command stays usable");
  assert.equal(addGizmoCommand({ paths, launcherRoot: root, text }), false, "written once");
});

test("another program's gizmo, or an older command from another copy, is left alone", () => {
  const root = installCopy();
  const bin = folder();
  const paths = commandPaths(bin);
  writeFileSync(paths.edith, commandText(root));
  writeFileSync(paths.gizmo, "another program\n");
  assert.equal(addGizmoCommand({ paths, launcherRoot: root, text: commandText(root) }), false);
  assert.equal(readFileSync(paths.gizmo, "utf8"), "another program\n");

  const other = folder();
  const elsewhere = commandPaths(other);
  for (const name of ["orion", "wingman", "edith"]) writeFileSync(elsewhere[name], commandText(installCopy()));
  assert.equal(addGizmoCommand({ paths: elsewhere, launcherRoot: root, text: commandText(root) }), false);
  assert.ok(!existsSync(elsewhere.gizmo));
});

test("command ownership requires a launcher, even when a comment names the right path", () => {
  const root = installCopy();
  const main = join(root, "src", "main.js");
  assert.equal(commandRunsInstall(`rem "${main}"\r\n@echo off`, root, "win32"), false);
  assert.equal(commandRunsInstall(`"${join(root, "other.exe")}" "${main}" %*`, root, "win32"), false);
  assert.equal(commandRunsInstall(`# ${main}\nexec /usr/bin/other "$@"`, root, "linux"), false);
  assert.equal(commandRunsInstall(`exec /usr/bin/node ${main}.old "$@"`, root, "linux"), false);
});

test("uninstall removes all four commands of this copy, and only those", () => {
  const root = installCopy();
  const bin = folder();
  const paths = commandPaths(bin);
  const home = folder();
  for (const { env } of spellings("BIN_DIR", bin, bin)) {
    for (const path of Object.values(paths)) writeFileSync(path, commandText(root));
    const plan = planUninstall({ root, home, env, folders: [], canChange: () => true });
    const removed = plan.remove.filter((item) => /command/.test(item.label)).map((item) => [item.label, item.path]);
    assert.deepEqual(removed, [["The gizmo command", paths.gizmo], ["The orion command", paths.orion],
      ["The wingman command", paths.wingman], ["The edith command", paths.edith]]);
  }
  writeFileSync(paths.wingman, `another program referencing "${join(root, "src", "main.js")}"\n`);
  const plan = planUninstall({ root, home, env: { WINGMAN_BIN_DIR: bin }, folders: [], canChange: () => true });
  assert.deepEqual(plan.remove.filter((item) => /command/.test(item.label)).map((item) => item.path), [paths.gizmo, paths.orion, paths.edith]);
});

// --- #768: what a web page can see ------------------------------------------------

test("no name a page can see contains a product name", () => {
  const visible = {
    pageDialogScript: pageDialogScript("0123456789abcdef"),
    frameWindowScript: frameWindowScript(),
    DIALOG_PATH, DIALOG_URL_PATTERN,
    // The isolated world is not reachable by the page, but its name and
    // what is installed there name no program either.
    WORLD_NAME, PAGE_AGENT_INSTALL, PAGE_AGENT_MISSING,
    pageAgentCall: pageAgentCall("snapshot", { limit: 1 }),
  };
  for (const [name, text] of Object.entries(visible)) assert.doesNotMatch(String(text), /edith|wingman|orion|gizmo/i, name);
  assert.match(DIALOG_PATH, /^\/_[0-9a-f]{16}\/$/, "a random path per process");
});
