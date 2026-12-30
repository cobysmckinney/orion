// Running the one-line installer again on an installed copy brings it up to
// date (site/public/install.mjs). The installer is only a bootstrap: it
// checks the release and runs the release's own src/update/install-release.js,
// which updates with the app's updater (src/update). These tests publish
// releases that carry this checkout's installer and updater
// (test/installer-release.js), run the bootstrap over them, and check the
// result with the app's launcher and updater: there is one implementation.
import "./helpers/machine-guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import { launcherEnv } from "./helpers/fixture-home.js";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { currentRelease } from "../src/update/release.js";
import { checkChannel, LAST_UPDATE_PATH, lockFingerprint, pruneVersions, selectChannel } from "../src/update/updater.js";
import { activeVersionEntry, activeVersionRoot, lockStaging, readActive, versionPath } from "../src/update/versions.js";
import { install, installOptions, reportResult, silentReporter, DEFAULT_BASE, NOTHING_TO_DO } from "../site/public/install.mjs";
import { installerSources, releaseFiles } from "./installer-release.js";
import { everyPowerShell, spawnPowerShell } from "./powershells.js";
import { installerDownloads } from "../src/update/install-release.js";
import { findCurl } from "../src/update/curl.js";
import { removeTreeSync } from "../src/core/remove-tree.js";

const keys = generateReleaseKeyPair();
const LOCK = JSON.stringify({ name: "edith", version: "1.0.0", packages: { "": { version: "1.0.0" }, "node_modules/dep": { version: "1.0.0" } } });
// Every release carries this checkout's installer and updater.
const BASE = { "package.json": "{\"name\":\"Gizmo\",\"type\":\"module\"}", "package-lock.json": LOCK, ...installerSources() };

// The signed files of one release (manifest and source archive).
function release(version, commit, releasedAt, { channel = "stable", files = {}, archived = null, source = true } = {}) {
  const all = { ...BASE, "src/main.js": `// Gizmo ${version}`, ...files };
  return releaseFiles(all, { keys, channel, version, commit, releasedAt, source, archived: archived?.(all) ?? null });
}

// A stand-in release server; publish(files) replaces or adds what it serves.
async function server(t, files) {
  const served = { ...files };
  const requests = [];
  const listener = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/content\//, "");
    // These releases are format 2 only: the format-3 envelope every reader
    // asks for first (releases/<channel>.json) is missing, and not recorded.
    if (!path.startsWith("releases/")) requests.push(path);
    if (served[path]) return response.end(served[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  return { base: `http://127.0.0.1:${listener.address().port}/content/`, requests, publish: (more) => Object.assign(served, more) };
}

function folder(t) {
  const directory = mkdtempSync(join(tmpdir(), "edith-installer-update-"));
  t.after(() => removeTreeSync(directory, { maxRetries: 5, retryDelay: 200 }));
  return directory;
}

// npm ci stands in as a folder with one file; `ran` lists where it ran. The
// desktop runtime and the last-update record stay out of this computer's
// own folders.
function quietOptions(t, ran = []) {
  return { report: silentReporter, publicKeys: [keys.publicKey], platformKey: "test-none", prepareRuntime: null, pruneRuntimes: () => {},
    resultPath: join(folder(t), "last-update.json"),
    install: async (directory) => { ran.push(directory); mkdirSync(join(directory, "node_modules", "dep"), { recursive: true }); writeFileSync(join(directory, "node_modules", "dep", "index.js"), "export default 1;"); } };
}

const ONE = "1111111aaaaaaa", TWO = "2222222bbbbbbb", THREE = "3333333ccccccc", FOUR = "4444444ddddddd";
const names = (directory) => readdirSync(directory).sort();

async function installed(t, options, first = release("5.0.0", ONE, "2026-11-20T10:00:00.000Z")) {
  const site = await server(t, first);
  const target = join(folder(t), "EDITH");
  assert.equal((await install({ directory: target, base: site.base, ...options })).status, "installed");
  return { site, target };
}

test("a new install leaves files that appeared during the download and other staging folders alone", async t => {
  const site = await server(t, release("5.0.0", ONE, "2026-11-20T10:00:00.000Z"));
  const parent = folder(t), target = join(parent, "Gizmo");
  const other = target + ".partial-" + process.pid;
  mkdirSync(other);
  writeFileSync(join(other, "keep"), "unrelated");
  mkdirSync(target);
  const options = quietOptions(t);
  const installing = install({ ...options, directory: target, base: site.base, install: async directory => {
    await options.install(directory);
    writeFileSync(join(target, "keep"), "new");
  } });
  await assert.rejects(installing, /folder.*changed|no longer empty/i);
  assert.equal(readFileSync(join(target, "keep"), "utf8"), "new");
  assert.equal(readFileSync(join(other, "keep"), "utf8"), "unrelated");
  assert.deepEqual(names(parent), ["Gizmo", "Gizmo.partial-" + process.pid]);
  rmSync(join(target, "keep"));
  assert.equal((await install({ ...options, directory: target, base: site.base })).status, "installed");
  assert.equal(readFileSync(join(other, "keep"), "utf8"), "unrelated");
});

test("an update to a machine copy leaves the user's last-update record alone", async t => {
  const options = quietOptions(t);
  const { site, target } = await installed(t, options);
  const before = existsSync(LAST_UPDATE_PATH) ? readFileSync(LAST_UPDATE_PATH, "utf8") : null;
  for (const [date, commit, machine] of [["22", TWO, { runtimeDirectory: join(folder(t), "runtime") }], ["23", THREE, { resultPath: null }]]) {
    site.publish(release("5.1.0", commit, "2026-11-" + date + "T10:00:00.000Z"));
    const result = await install({ ...options, resultPath: undefined, ...machine, directory: target, base: site.base });
    assert.equal(result.status, "updated");
    assert.equal(readActive(target).stable, commit);
    assert.equal(existsSync(LAST_UPDATE_PATH) ? readFileSync(LAST_UPDATE_PATH, "utf8") : null, before);
  }
});

test("the installer run again stages the newer release beside the installed copy, where the launcher finds it", async (t) => {
  const ran = [];
  const options = quietOptions(t, ran);
  const { site, target } = await installed(t, options);
  site.requests.length = 0;
  assert.deepEqual(await install({ directory: target, base: site.base, ...options }),
    { status: "up-to-date", directory: target, channel: "stable", version: "5.0.0", commit: ONE });
  assert.deepEqual(site.requests, ["channels/stable.json", "channels/stable.json.sig"], "nothing else is downloaded when up to date");

  site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z", { files: { "docs/new.txt": "new" } }));
  site.requests.length = 0;
  const result = await install({ directory: target, base: site.base, ...options });
  assert.equal(site.requests.filter((path) => path.startsWith("source/")).length, 1, "the release's installer reuses the archive the bootstrap checked");
  assert.deepEqual(result, { status: "updated", directory: target, channel: "stable", version: "5.1.0", commit: TWO, from: "5.0.0", dependencies: "install_folder" });

  // The installed copy itself is untouched: a running Gizmo may be using it.
  assert.equal(readFileSync(join(target, "src", "main.js"), "utf8"), "// Gizmo 5.0.0");
  assert.equal(existsSync(join(target, "docs")), false);
  assert.equal(JSON.parse(readFileSync(join(target, "release.json"), "utf8")).version, "5.0.0");
  // The app's launcher starts the new release, and its updater sees nothing left to do.
  assert.deepEqual(readActive(target), { channel: "stable", stable: TWO, beta: null, previous: { stable: null, beta: null } });
  assert.equal(activeVersionEntry(target), join(versionPath(target, TWO), "src", "main.js"));
  assert.equal(readFileSync(activeVersionEntry(target), "utf8"), "// Gizmo 5.1.0");
  assert.equal(readFileSync(join(versionPath(target, TWO), "docs", "new.txt"), "utf8"), "new");
  const stamped = currentRelease(activeVersionRoot(target));
  assert.deepEqual([stamped.version, stamped.commit, stamped.checkout], ["5.1.0", TWO, false]);
  const check = await checkChannel(target, "stable", { baseUrl: site.base, publicKeys: [keys.publicKey] });
  assert.equal(check.available, false);
  // Same lockfile: the release links to the install folder's dependencies.
  assert.equal(realpathSync(join(versionPath(target, TWO), "node_modules")), realpathSync(join(target, "node_modules")));
  assert.equal(ran.length, 1, "npm ci ran for the first install only");
  assert.deepEqual(names(join(target, "versions")), [TWO, "active.json"], "no staging folder or lock is left");
  const lock = lockStaging(target);
  assert.equal(typeof lock, "function", "the app's updater can take the staging lock afterwards");
  assert.deepEqual(pruneVersions(target), [versionPath(target, TWO)], "the app's pruning keeps the release");
  lock();

  site.requests.length = 0;
  assert.equal((await install({ directory: target, base: site.base, ...options })).status, "up-to-date");
  assert.deepEqual(site.requests, ["channels/stable.json", "channels/stable.json.sig"], "nothing else is downloaded when up to date");
});

test("managed updates keep one extra rollback release even when no process is running it", async (t) => {
  const options = { ...quietOptions(t), retainRollback: true };
  const { site, target } = await installed(t, options);
  const commits = [TWO, THREE, FOUR, "5555555eeeeeee"];
  for (const [index, commit] of commits.entries()) {
    site.publish(release(`5.${index + 1}.0`, commit, `2026-11-${22 + index}T10:00:00.000Z`));
    const result = await install({ directory: target, base: site.base, ...options });
    assert.equal(result.status, "updated");
    const existing = commits.filter(id => existsSync(versionPath(target, id)));
    assert.deepEqual(existing, commits.slice(Math.max(0, index - 2), index + 1));
  }
});

test("changed dependencies get a shared set by lockfile, and releases nothing uses are removed", async (t) => {
  const ran = [];
  const options = quietOptions(t, ran);
  const { site, target } = await installed(t, options);
  const newLock = LOCK.replace("node_modules/dep", "node_modules/other");
  const withNewLock = { files: { "package-lock.json": newLock } };

  site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z", withNewLock));
  assert.equal((await install({ directory: target, base: site.base, ...options })).dependencies, "npm");
  const fingerprint = lockFingerprint(join(versionPath(target, TWO), "package-lock.json"));
  assert.notEqual(fingerprint, lockFingerprint(join(target, "package-lock.json")));
  const shared = join(target, "versions", "modules", fingerprint);
  assert.equal(ran[1], join(target, "versions", "modules", `.staging-${fingerprint}`));
  assert.equal(readFileSync(join(shared, ".complete"), "utf8").trim(), fingerprint);
  assert.equal(realpathSync(join(versionPath(target, TWO), "node_modules")), realpathSync(join(shared, "node_modules")));
  assert.equal(readFileSync(join(versionPath(target, TWO), "node_modules", "dep", "index.js"), "utf8"), "export default 1;");

  // A terminal Gizmo still running 5.1.0 (the launcher's record) keeps it on disk.
  mkdirSync(join(target, "versions", "running"), { recursive: true });
  writeFileSync(join(target, "versions", "running", `${process.pid}.json`), JSON.stringify({ pid: process.pid, commit: TWO }));
  site.publish(release("5.2.0", THREE, "2026-11-23T10:00:00.000Z", withNewLock));
  assert.equal((await install({ directory: target, base: site.base, ...options })).dependencies, "shared");
  assert.equal(ran.length, 2, "the same lockfile needs no second npm ci");
  assert.deepEqual(names(join(target, "versions")), [TWO, THREE, "active.json", "modules", "running"].sort());

  // Once it has exited, the next update removes its release; the set stays
  // in use. The release stable ran until now stays as its previous one.
  rmSync(join(target, "versions", "running", `${process.pid}.json`));
  site.publish(release("5.3.0", FOUR, "2026-11-24T10:00:00.000Z", withNewLock));
  assert.equal((await install({ directory: target, base: site.base, ...options })).version, "5.3.0");
  assert.deepEqual(readActive(target).previous, { stable: THREE, beta: THREE }, "beta follows stable, so it ran that release too");
  assert.deepEqual(names(join(target, "versions")), [THREE, FOUR, "active.json", "modules", "running"].sort());
  assert.deepEqual(names(join(target, "versions", "modules")), [fingerprint]);
  assert.equal(readFileSync(join(versionPath(target, FOUR), "node_modules", "dep", "index.js"), "utf8"), "export default 1;");
  assert.deepEqual(pruneVersions(target), [versionPath(target, THREE), versionPath(target, FOUR)], "the app's pruning agrees");
  assert.deepEqual(names(join(target, "versions", "modules")), [fingerprint]);
});

test("a damaged selection stays available for recovery and setup can recreate it once set aside", async t => {
  const options = quietOptions(t);
  const { target, site } = await installed(t, options);
  const path = join(target, "versions", "active.json");
  writeFileSync(path, '{"channel":"beta"');
  site.publish(release("5.1.0-beta", TWO, "2026-11-21T10:00:00.000Z", { channel: "beta" }));
  const retry = () => install({ directory: target, channel: "beta", base: site.base, ...options });
  await assert.rejects(retry(), /active\.json.*rename.*installer/i);
  assert.equal(readFileSync(path, "utf8"), '{"channel":"beta"');
  assert.equal(activeVersionRoot(target), target, "the original launcher remains usable");
  renameSync(path, path + ".saved");
  const stable = await install({ directory: target, base: site.base, ...options });
  assert.equal(stable.status, "up-to-date", "an already current launcher needs no selection file");
  assert.equal(stable.channel, "stable");
  assert.equal(existsSync(path), false);
  assert.equal((await retry()).commit, TWO);
  assert.equal(readActive(target).channel, "beta");
  assert.equal(activeVersionRoot(target), versionPath(target, TWO));
  assert.equal(readFileSync(path + ".saved", "utf8"), '{"channel":"beta"');
});

test("setup switches a fresh beta install directly to the earlier stable release", async t => {
  const options = quietOptions(t);
  const stable = release("5.0.0", ONE, "2026-11-20T10:00:00.000Z");
  const beta = release("5.1.0-beta", TWO, "2026-11-21T10:00:00.000Z", { channel: "beta" });
  const { site, target } = await installed(t, { ...options, channel: "beta" }, { ...stable, ...beta });
  assert.equal(currentRelease(target).commit, TWO);
  assert.equal(readActive(target).stable, null);
  const switched = await install({ directory: target, channel: "stable", base: site.base, ...options });
  assert.deepEqual([switched.status, switched.channel, switched.commit], ["updated", "stable", ONE]);
  assert.equal(activeVersionRoot(target), versionPath(target, ONE));
  assert.equal(currentRelease(activeVersionRoot(target)).channel, "stable");
  assert.equal((await install({ directory: target, base: site.base, ...options })).status, "up-to-date");
  assert.equal(activeVersionRoot(target), versionPath(target, ONE));
});

test("setup detects an older Stable installer that saved Stable but still launches Beta", async t => {
  const options = quietOptions(t);
  const beta = release("27.2.0-beta.20261208", TWO, "2026-12-08T10:00:00.000Z", { channel: "beta" });
  const { site, target } = await installed(t, { ...options, channel: "beta" }, beta);
  // The signed Stable archive uses the decision from 3506a2bf. Keep the
  // rest of the installer, including signature checks and staging, intact.
  const files = {
    "src/update/shared-updater.js": BASE["src/update/updater.js"],
    "src/update/updater.js": `
      export * from "./shared-updater.js";
      import { checkChannel as check, isUpdate } from "./shared-updater.js";
      export async function checkChannel(...args) {
        const { latest, installed, held } = await check(...args);
        const newer = isUpdate(latest, installed);
        return { latest, installed, available: newer && !held, held: newer ? held : null };
      }
    `,
  };
  site.publish(release("27.1.0", ONE, "2026-12-01T10:00:00.000Z", { files }));
  const setup = (directory, channel) => install({ directory, channel, base: site.base, ...options });
  for (const channel of ["stable", null]) {
    await assert.rejects(setup(target, channel), /still start Beta.*GIZMO_CHANNEL=stable.*GIZMO_INSTALL_DIR.*empty folder/i);
    assert.equal(readActive(target).channel, "stable", "the old installer did save the selection");
    assert.equal(readActive(target).stable, null);
    assert.equal(activeVersionRoot(target), target);
    assert.equal(currentRelease(activeVersionRoot(target)).channel, "beta");
    assert.deepEqual(names(join(target, "versions")), ["active.json"], "no partial release or staging lock");
  }
  // The same signed archive can install Stable in the suggested new folder.
  const fresh = join(folder(t), "Stable");
  assert.equal((await setup(fresh, "stable")).status, "installed");
  assert.equal(currentRelease(activeVersionRoot(fresh)).channel, "stable");
  assert.equal(currentRelease(activeVersionRoot(fresh)).commit, ONE);
  assert.equal(currentRelease(activeVersionRoot(target)).commit, TWO);

  // Even a matching signed commit does not turn the beta stamp into Stable.
  site.publish(release("27.2.0", TWO, "2026-12-09T10:00:00.000Z", { files }));
  await assert.rejects(setup(target, null), /still start Beta/);
  assert.equal(currentRelease(activeVersionRoot(target)).channel, "beta");
});

test("an older release stamp without a channel can identify Stable by its signed commit", async t => {
  const options = quietOptions(t);
  const { site, target } = await installed(t, options);
  const path = join(target, "release.json");
  const stamp = JSON.parse(readFileSync(path, "utf8"));
  delete stamp.channel;
  writeFileSync(path, JSON.stringify(stamp));
  selectChannel(target, "beta");
  const result = await install({ directory: target, channel: "stable", base: site.base, ...options });
  assert.equal(result.status, "up-to-date");
  assert.equal(readActive(target).channel, "stable");
  assert.equal(currentRelease(activeVersionRoot(target)).commit, ONE);
});

test("a saved Stable choice still needs the stable release when the beta commit was promoted", async t => {
  const options = quietOptions(t);
  const beta = release("27.1.0-beta.20261208", TWO, "2026-12-08T10:00:00.000Z", { channel: "beta" });
  const { site, target } = await installed(t, { ...options, channel: "beta" }, beta);
  // A desktop switch stopped after it saved the user's choice.
  selectChannel(target, "stable");
  site.publish(release("27.1.0", TWO, "2026-12-09T10:00:00.000Z"));
  const retry = () => install({ directory: target, base: site.base, ...options });
  assert.equal((await retry()).status, "updated");
  assert.equal(activeVersionRoot(target), versionPath(target, TWO));
  assert.equal(currentRelease(activeVersionRoot(target)).channel, "stable");
  assert.equal(currentRelease(target).channel, "beta", "the running copy is untouched");
  assert.equal((await retry()).status, "up-to-date");
});

test("an installed copy keeps the channel it follows unless one is asked for", async (t) => {
  const options = quietOptions(t);
  const stable = release("5.0.0", ONE, "2026-11-20T10:00:00.000Z");
  const beta = release("5.1.0-beta", TWO, "2026-11-21T10:00:00.000Z", { channel: "beta" });
  const site = await server(t, { ...stable, ...beta });
  const target = join(folder(t), "EDITH");
  assert.equal((await install({ directory: target, channel: "beta", base: site.base, ...options })).commit, TWO);

  // A newer stable release reaches the beta copy, and becomes stable's too.
  site.publish(release("5.1.0", THREE, "2026-11-22T10:00:00.000Z"));
  const result = await install({ directory: target, base: site.base, ...options });
  assert.deepEqual([result.status, result.channel, result.version], ["updated", "beta", "5.1.0"]);
  assert.deepEqual(readActive(target), { channel: "beta", stable: THREE, beta: THREE, previous: { stable: null, beta: null } });

  // Asking for stable switches the copy; its release is already on disk.
  site.requests.length = 0;
  const switched = await install({ directory: target, channel: "stable", base: site.base, ...options });
  assert.deepEqual([switched.status, switched.channel, switched.version], ["up-to-date", "stable", "5.1.0"]);
  assert.deepEqual(readActive(target), { channel: "stable", stable: THREE, beta: THREE, previous: { stable: null, beta: null } });
  assert.equal(site.requests.some((path) => path.startsWith("objects/") || path.startsWith("modules/")), false);
  await assert.rejects(install({ directory: target, channel: "nightly", base: site.base, ...options }), /--channel must be stable or beta/);
});

test("a fresh beta copy starts a republished earlier beta and does not offer it again", async t => {
  const options = quietOptions(t);
  const stable = release("27.1.0", ONE, "2026-12-01T10:00:00.000Z");
  const beta = release("27.2.0-beta.20261208", TWO, "2026-12-08T10:00:00.000Z", { channel: "beta" });
  const { site, target } = await installed(t, { ...options, channel: "beta" }, { ...stable, ...beta });
  assert.equal(currentRelease(target).commit, TWO);
  assert.equal(readActive(target).stable, null);
  const check = () => checkChannel(target, "beta", { baseUrl: site.base, publicKeys: options.publicKeys });
  const setup = () => install({ directory: target, base: site.base, ...options });
  site.publish(release("27.2.0-beta.20261207", THREE, "2026-12-09T10:00:00.000Z", { channel: "beta" }));
  assert.equal((await check()).available, true);
  const rollback = await setup();
  assert.deepEqual([rollback.status, rollback.channel, rollback.commit], ["updated", "beta", THREE]);
  const expected = versionPath(target, THREE);
  assert.equal(activeVersionRoot(target), expected);
  assert.equal(currentRelease(expected).commit, THREE);
  assert.equal(currentRelease(target).commit, TWO, "the original beta remains in the install folder");

  // Read the selection in a fresh process, using the installed launcher.
  const restart = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { activeVersionRoot } from "./src/update/versions.js"; process.stdout.write(activeVersionRoot(process.argv[1]));', target],
  { cwd: target, env: launcherEnv(), encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.equal(restart.status, 0, restart.stderr);
  assert.equal(restart.stdout, expected);
  assert.equal((await check()).available, false);
  selectChannel(target, "beta");
  assert.equal((await setup()).status, "up-to-date");
  assert.equal(activeVersionRoot(target), expected);
});

test("a beta release that stable has overtaken stops being beta's, as in the app's updater", async (t) => {
  const options = quietOptions(t);
  const { site, target } = await installed(t, options);
  site.publish(release("5.1.0-beta", TWO, "2026-11-21T10:00:00.000Z", { channel: "beta" }));
  assert.equal((await install({ directory: target, channel: "beta", base: site.base, ...options })).commit, TWO);
  assert.equal((await install({ directory: target, channel: "stable", base: site.base, ...options })).status, "up-to-date");
  assert.deepEqual(readActive(target), { channel: "stable", stable: null, beta: TWO, previous: { stable: null, beta: null } });
  site.publish(release("5.1.0", THREE, "2026-11-22T10:00:00.000Z"));
  assert.equal((await install({ directory: target, base: site.base, ...options })).commit, THREE);
  assert.deepEqual(readActive(target), { channel: "stable", stable: THREE, beta: null, previous: { stable: null, beta: TWO } }, "beta now runs stable's newer release");
  assert.deepEqual(names(join(target, "versions")), [TWO, THREE, "active.json"], "the overtaken beta stays only as beta's previous release");
});

test("a failed update leaves the installed copy as it was", async (t) => {
  const options = quietOptions(t);
  const { site, target } = await installed(t, options);
  const unchanged = () => {
    assert.deepEqual(names(join(target, "versions")), ["active.json"], "no partial release and no lock");
    assert.deepEqual(readActive(target), { channel: "stable", stable: null, beta: null, previous: { stable: null, beta: null } });
    assert.equal(activeVersionEntry(target), null);
  };
  // An archive that is not the one the manifest names is never unpacked.
  const next = release("5.1.0", TWO, "2026-11-22T10:00:00.000Z");
  const archive = Object.keys(next).find((path) => path.startsWith("source/"));
  next[archive] = Buffer.concat([next[archive].subarray(1), Buffer.from("!")]);
  site.publish(next);
  await assert.rejects(install({ directory: target, base: site.base, ...options }), /The release archive did not match its signed checksum/);
  unchanged();
  // Nor is a release whose archive holds more, less or other than its signed
  // list installed (the release's updater checks every file).
  for (const archived of [(all) => ({ ...all, "src/extra.js": "// planted" }), ({ "src/main.js": _, ...rest }) => rest,
    (all) => ({ ...all, "src/main.js": "// evil 5.1.0!" })]) {
    site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z", { archived }));
    await assert.rejects(install({ directory: target, base: site.base, ...options }), /The downloaded release (holds|is missing|file)/);
    unchanged();
  }
  // An unsigned manifest is refused before anything is touched.
  site.publish({ "channels/stable.json.sig": Buffer.from(signRelease(Buffer.from("something else"), keys.privateKey)) });
  await assert.rejects(install({ directory: target, base: site.base, ...options }), /not signed by the Gizmo release key/);
  unchanged();
});

test("a release published before the shared installer is refused, and nothing changes", async (t) => {
  const options = quietOptions(t);
  const { site, target } = await installed(t, options);
  const { [ "src/update/install-release.js"]: _, ...withoutInstaller } = BASE;
  for (const [name, files] of [["no source archive", release("5.1.0", TWO, "2026-11-22T10:00:00.000Z", { source: false })],
    ["no installer", releaseFiles({ ...withoutInstaller, "src/main.js": "// Gizmo 5.1.0" }, { keys, version: "5.1.0", commit: TWO, releasedAt: "2026-11-22T10:00:00.000Z" })]]) {
    site.publish(files);
    site.requests.length = 0;
    await assert.rejects(install({ directory: target, base: site.base, ...options }), /Gizmo 5\.1\.0 \(stable\) was published before this installer/, name);
    assert.deepEqual(site.requests, ["channels/stable.json", "channels/stable.json.sig"], `${name}: nothing is downloaded`);
    assert.deepEqual(names(join(target, "versions")), ["active.json"]);
    const fresh = folder(t);
    await assert.rejects(install({ directory: join(fresh, "EDITH"), base: site.base, ...options }), /published before this installer/);
    assert.deepEqual(readdirSync(fresh), [], `${name}: no new copy either`);
  }
});

test("a copy that the app is updating right now is left to it; a lock left by a process that ended is not in the way", async (t) => {
  const options = quietOptions(t);
  const { site, target } = await installed(t, options);
  site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z"));
  const lock = join(target, "versions", ".staging.lock");
  // The test runner's parent is another live process.
  writeFileSync(lock, String(process.ppid));
  await assert.rejects(install({ directory: target, base: site.base, ...options }), /downloading an update into this folder right now/);
  assert.equal(readFileSync(lock, "utf8"), String(process.ppid), "the other process's lock is kept");
  // A lock just created and not yet written is its holder's, not stale.
  writeFileSync(lock, "");
  await assert.rejects(install({ directory: target, base: site.base, ...options }), /downloading an update into this folder right now/);
  assert.equal(existsSync(lock), true);
  assert.equal(existsSync(versionPath(target, TWO)), false);
  writeFileSync(lock, String(spawnSync(process.execPath, ["-e", ""]).pid));
  assert.equal((await install({ directory: target, base: site.base, ...options })).status, "updated");
  assert.equal(existsSync(lock), false);
});

test("a git checkout and a copy from before side-by-side releases are never changed", async (t) => {
  const options = quietOptions(t);
  const site = await server(t, release("5.1.0", TWO, "2026-11-22T10:00:00.000Z"));
  const checkout = join(folder(t), "checkout");
  mkdirSync(join(checkout, "src", "update"), { recursive: true });
  mkdirSync(join(checkout, ".git"));
  for (const [path, content] of Object.entries({ "package.json": "{}", "src/update/versions.js": "// layout", "src/main.js": "// mine" })) writeFileSync(join(checkout, path), content);
  assert.deepEqual(await install({ directory: checkout, base: site.base, ...options }), { status: "checkout", directory: checkout });
  const old = join(folder(t), "old");
  mkdirSync(join(old, "src"), { recursive: true });
  writeFileSync(join(old, "src", "main.js"), "// 5.0");
  writeFileSync(join(old, "package.json"), "{}");
  assert.deepEqual(await install({ directory: old, base: site.base, ...options }), { status: "too-old", directory: old });
  assert.deepEqual(site.requests, [], "the release server is not even asked");
  assert.deepEqual(names(old), ["package.json", "src"]);
  assert.equal(existsSync(join(checkout, "versions")), false);
});

test("where fetch is refused, the release's installer downloads with curl, and a missing file is still missing", async (t) => {
  const curl = findCurl();
  if (!curl || spawnSync(curl, ["--version"]).status !== 0) return t.skip("no curl on this computer");
  const site = await server(t, { "modules/deps.zip": Buffer.from("dependencies") });
  const refused = async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); };
  const cached = new Map([[`${site.base}channels/stable.json`, Buffer.from("checked")]]);
  const downloads = installerDownloads({ cached, fetchImpl: refused });
  assert.equal((await downloads.download(`${site.base}channels/stable.json`)).toString(), "checked", "what the bootstrap downloaded is not asked for again");
  assert.deepEqual(site.requests, []);
  await assert.rejects(downloads.download(`${site.base}channels/beta.json`, { maxBytes: 100 }), (error) => error.notFound === true);
  const path = join(folder(t), "deps.zip");
  await downloads.downloadFile(`${site.base}modules/deps.zip`, path, { maxBytes: 100 });
  assert.equal(readFileSync(path, "utf8"), "dependencies");
});

// #983: run as an administrator, install.ps1 gives --runtime-dir (Program
// Files\Wingman\electron), and the release's installer prepares and prunes
// desktop runtimes there, never in the user's own %LOCALAPPDATA%.
test("--runtime-dir reaches the release's installer, which then works only in that folder", async (t) => {
  const options = quietOptions(t);
  const { site, target } = await installed(t, options);
  const record = join(folder(t), "received.json");
  // A release whose installer only records what it was given.
  const standIn = `import { writeFileSync } from "node:fs";\nexport async function installRelease(options) {\n` +
    `  writeFileSync(${JSON.stringify(record)}, JSON.stringify({ runtimeDirectory: options.runtimeDirectory ?? null }));\n` +
    `  return { status: "up-to-date", directory: options.directory, channel: "stable", version: "5.1.0", commit: "${TWO}" };\n}\n`;
  site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z", { files: { "src/update/install-release.js": standIn } }));
  const { prepareRuntime: _p, pruneRuntimes: _q, ...passed } = options;
  const machineRuntimes = join(folder(t), "Program Files", "Wingman", "electron");
  await install({ directory: target, base: site.base, ...passed, runtimeDirectory: machineRuntimes });
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), { runtimeDirectory: machineRuntimes });
  await install({ directory: target, base: site.base, ...passed });
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), { runtimeDirectory: null }, "without it, the release's own default");

  // From the command line, as install.ps1 runs it.
  assert.deepEqual(installOptions(["--dir", target, "--runtime-dir", machineRuntimes], {}),
    { directory: target, channel: null, base: DEFAULT_BASE, runtimeDirectory: machineRuntimes });
  assert.deepEqual(installOptions(["--dir", target, "--channel", "beta"], {}), { directory: target, channel: "beta", base: DEFAULT_BASE });
  assert.throws(() => installOptions(["--dir", target, "--runtime-dir"], {}), /--runtime-dir needs a folder/);
  const settings = { EDITH_UPDATE_URL: "https://first.test/", WINGMAN_UPDATE_URL: "https://prior.test/" };
  const server = env => installOptions(["--dir", target], env).base;
  assert.equal(server(settings), settings.WINGMAN_UPDATE_URL);
  assert.equal(server({ ...settings, ORION_UPDATE_URL: "https://current.test/" }), "https://current.test/");
  assert.equal(server({ ...settings, ORION_UPDATE_URL: "https://old.test/", GIZMO_UPDATE_URL: "https://new.test/" }), "https://new.test/");
  assert.throws(() => server({ ...settings, GIZMO_UPDATE_URL: "http://untrusted.test/" }), /HTTPS/);
  assert.throws(() => server({ ...settings, ORION_UPDATE_URL: "http://untrusted.test/" }), /HTTPS/);
});

test("the installer says what it did: installed, updated, or nothing to do", () => {
  const said = (result) => {
    const lines = [];
    const code = reportResult(result, { ...silentReporter, done: (label, detail) => lines.push(`${label} | ${detail}`), note: (text) => lines.push(text) });
    return { code, lines };
  };
  assert.deepEqual(said({ status: "installed", directory: "/apps/edith", version: "5.1.0" }), { code: 0, lines: ["Installed Gizmo 5.1.0 | /apps/edith"] });
  const updated = said({ status: "updated", directory: "/apps/edith", version: "5.1.0", from: "5.0.0" });
  assert.equal(updated.code, 0);
  assert.equal(updated.lines[0], "Updated Gizmo 5.0.0 to 5.1.0 | /apps/edith");
  assert.match(updated.lines[1], /next time you start Gizmo/);
  assert.deepEqual(said({ status: "up-to-date", directory: "/apps/edith", version: "5.1.0", channel: "beta" }),
    { code: NOTHING_TO_DO, lines: ["Gizmo 5.1.0 is up to date | beta channel, /apps/edith"] });
  for (const status of ["checkout", "too-old"]) {
    const { code, lines } = said({ status, directory: "/apps/edith" });
    assert.equal(code, NOTHING_TO_DO);
    assert.match(lines[1], /nothing was changed/);
    assert.doesNotMatch(lines.join(" "), /updates itself/);
  }
});

// --- The shell wrappers, run again where Gizmo is installed --------------------

// install.sh with stand-ins for node and curl on PATH. The node stand-in
// records its arguments and exits with STUB_EXIT, as install.mjs would.
const unixOnly = { skip: !["linux", "darwin"].includes(process.platform) && "install.sh runs on macOS and Linux" };

function runInstallSh(directory, env = {}) {
  const stubs = join(directory, "stubs");
  mkdirSync(stubs);
  writeFileSync(join(stubs, "node"), `#!/usr/bin/env bash
if [[ $1 == -p ]]; then echo 24.11.0; exit 0; fi
if [[ $1 == */src/main.js ]]; then printf '%s\\0' "$@"; exit 0; fi
shift
printf '%s\\0' "$@" >> "$HOME/arguments"
exit \${STUB_EXIT:-0}
`, { mode: 0o755 });
  writeFileSync(join(stubs, "curl"), "#!/usr/bin/env bash\nwhile (( $# )); do if [[ $1 == -o ]]; then : > \"$2\"; fi; shift; done\n", { mode: 0o755 });
  mkdirSync(join(directory, "edith", "src"), { recursive: true });
  writeFileSync(join(directory, "edith", "src", "main.js"), "// installed");
  const result = spawnSync("bash", [join(import.meta.dirname, "../site/public/install.sh")], { cwd: directory, encoding: "utf8",
    env: { PATH: `${stubs}:${process.env.PATH}`, HOME: directory, EDITH_INSTALL_DIR: join(directory, "edith"), EDITH_BIN_DIR: join(directory, "bin"), ...env } });
  const record = join(directory, "arguments");
  return { ...result, directory, passed: existsSync(record) ? readFileSync(record, "utf8").split("\0").slice(0, -1) : [] };
}

test("install.sh run again updates: it asks for a channel only when one was given, and says what happened", unixOnly, (t) => {
  const updated = runInstallSh(folder(t));
  assert.equal(updated.status, 0, updated.stdout + updated.stderr);
  assert.match(updated.stdout, /Updating Gizmo/);
  assert.deepEqual(updated.passed, ["--dir", join(updated.directory, "edith")], "no --channel: the copy keeps the one it follows");
  assert.match(updated.stdout, /Gizmo is updated\./);
  assert.ok(existsSync(join(updated.directory, "bin", "edith")), "the edith command is written again");

  const current = runInstallSh(folder(t), { STUB_EXIT: "3", EDITH_CHANNEL: "beta" });
  assert.equal(current.status, 0, current.stdout + current.stderr);
  assert.deepEqual(current.passed, ["--dir", join(current.directory, "edith"), "--channel", "beta"]);
  assert.match(current.stdout, /Gizmo is installed\. Nothing needed to change\./);

  const failed = runInstallSh(folder(t), { STUB_EXIT: "1" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /The update did not finish\./);
  assert.doesNotMatch(failed.stdout + failed.stderr, /Nothing was changed|Nothing was installed|Gizmo is installed|Gizmo is updated/);
});

test("install.sh writes the edith command with the install folder's real path", unixOnly, (t) => {
  // The launcher of a copy installed earlier does nothing when it is reached through a link.
  const directory = join(folder(t), "My Apps");
  mkdirSync(directory);
  const linked = join(directory, "linked");
  symlinkSync(join(directory, "edith"), linked);
  const result = runInstallSh(directory, { EDITH_INSTALL_DIR: linked });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const launched = spawnSync(join(directory, "bin", "edith"), ["two words"], {
    cwd: directory, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: directory },
  });
  assert.equal(launched.status, 0, launched.stderr);
  assert.deepEqual(launched.stdout.split("\0"), [join(realpathSync(join(directory, "edith")), "src", "main.js"), "two words", ""]);
});

test("install.sh honors WINGMAN_ settings and recommends the first available command without replacing other programs", unixOnly, (t) => {
  const names = ["gizmo", "orion", "wingman", "edith"];
  const other = "#!/bin/sh\necho another program\n";
  for (const [taken, preferred] of [[[], "gizmo"], [["wingman"], "gizmo"], [["orion"], "gizmo"], [["gizmo"], "orion"],
    [["gizmo", "orion"], "wingman"], [["gizmo", "orion", "wingman"], "edith"], [names, null]]) {
    const directory = folder(t);
    const bin = join(directory, "wbin");
    mkdirSync(bin);
    for (const name of taken) writeFileSync(join(bin, name), other, { mode: 0o755 });
    const result = runInstallSh(directory, {
      EDITH_INSTALL_DIR: "", EDITH_BIN_DIR: "", WINGMAN_INSTALL_DIR: join(directory, "edith"), WINGMAN_BIN_DIR: bin,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Updating Gizmo/);
    for (const name of names) {
      const path = join(bin, name);
      const command = readFileSync(path, "utf8");
      if (taken.includes(name)) {
        assert.equal(command, other);
        assert.ok(result.stdout.includes(`Left the existing command at ${path} in place`), result.stdout);
      } else assert.match(command, /src\/main\.js "\$@"/);
    }
    if (preferred) assert.ok(result.stdout.includes(`Start it with: ${preferred}\n`), result.stdout);
    else assert.match(result.stdout, /Start it with: .*\/stubs\/node .*\/src\/main\.js/);
  }
});

// install.ps1 in each PowerShell this computer has (test/powershells.js)
// against a local stand-in for the site. Record each argument separately so
// a path with spaces must reach install.mjs intact, including on CI.
const windowsOnly = { skip: process.platform !== "win32" && "install.ps1 runs in PowerShell on Windows" };

async function runInstallPs1(t, host, exitCode, env = {}) {
  const directory = folder(t);
  const destination = join(directory, "My Apps", "EDITH");
  const record = join(directory, "installer-args.json");
  const standIn = `// EDITH installer (test stand-in)
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));
process.exit(${exitCode});
`;
  const listener = http.createServer((request, response) => { response.writeHead(200, { "Content-Type": "text/javascript" }); response.end(standIn); });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  mkdirSync(join(destination, "src"), { recursive: true });
  writeFileSync(join(destination, "src", "main.js"), "// installed");
  const source = readFileSync(new URL("../site/public/install.ps1", import.meta.url), "utf8");
  const local = source.replace("$site = 'https://agent.ascii.computer'", `$site = 'http://127.0.0.1:${listener.address().port}'`);
  assert.notEqual(local, source, "the site address was replaced");
  writeFileSync(join(directory, "install.ps1"), local);
  const environment = launcherEnv();
  // Not spawnSync: the stand-in site above answers from this process.
  const child = spawnPowerShell(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(directory, "install.ps1")],
    { env: { ...environment, EDITH_INSTALL_DIR: destination, EDITH_ELECTRON_PATH: process.execPath, ...env }, windowsHide: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
  await new Promise((done) => child.once("close", done));
  assert.ok(existsSync(record), output);
  const args = JSON.parse(readFileSync(record, "utf8"));
  // An administrator (CI) also passes the runtime under Program Files (#983).
  if (args.at(-2) === "--runtime-dir") {
    assert.match(args.at(-1), /\\Wingman\\electron$/);
    args.splice(-2);
  }
  assert.deepEqual(args, ["--dir", destination, ...(env.EDITH_CHANNEL ? ["--channel", env.EDITH_CHANNEL] : [])]);
  return output.replace(/\s+/g, " ");
}

for (const host of everyPowerShell()) {
test(`install.ps1 run again updates: it asks for a channel only when one was given, and says what happened (${host.image})`, windowsOnly, async (t) => {
  const failed = await runInstallPs1(t, host, 1);
  assert.match(failed, /Updating Gizmo/);
  assert.match(failed, /The update did not finish\./);
  assert.doesNotMatch(failed, /Nothing was changed|Nothing was installed|Gizmo is installed|Gizmo is updated/);
  // Updated, then the installed copy's own setup is looked for (this stand-in has none).
  const updated = await runInstallPs1(t, host, 0, { EDITH_CHANNEL: "beta" });
  assert.match(updated, /Gizmo is updated, but its setup did not finish/);
  const current = await runInstallPs1(t, host, 3);
  assert.match(current, /Gizmo is installed, but its setup did not finish/);
});
}
