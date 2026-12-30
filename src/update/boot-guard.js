// The boot guard: when a release fails to start, Gizmo starts the release
// before it instead, and says so (#733).
//
// Every installed copy keeps the launcher it was first installed with
// (src/main.js; see versions.js), and that launcher only catches a release
// whose src/main.js cannot be imported. So the guard runs inside the
// release's own run(argv), first, which works under every launcher already
// installed. It uses Node built-ins, versions.js, entry-point.js and data-dir.js only (a test pins
// src/main.js's static imports), so it still runs when the rest of the
// release is broken.
//
// What it keeps, in the data folder (<data>/run, ~/.edith/run today):
//
//   <role>.json   the launch record, one per role ("desktop" for now):
//                 { role, install, commit, version, pid, started,
//                   attempts, healthy, healthyAt,
//                   closedAt, skipped?, seenAt, run, uncleanExit }
//                 attempts counts the starts of this release that have not
//                 become healthy. The desktop is healthy once its window's
//                 renderer has mounted and it has stayed up 30 seconds
//                 (or quit cleanly after mounting). A skipped sign-in
//                 closes without counting as a start or using up the
//                 previous run's unclean-exit notice.
//                 The same record tells whether the last run ended
//                 cleanly (#774): there is no second marker. closedAt is
//                 null while the process runs and the time of its clean
//                 quit after; seenAt is when it last said it was alive
//                 (once a minute) and run its diagnostics run id. A
//                 launch that finds the record of a process that is gone
//                 and never quit cleanly keeps what is known of that run
//                 in uncleanExit: { started, seenAt, version, healthy,
//                 run }, until the desktop takes it (takeUncleanExit) to
//                 tell the user. A record without closedAt (written before
//                 27.1's notice) is never judged.
//   fallback.json the decision to run another release instead:
//                 { install, from: { commit, version }, to: { commit,
//                   version }, reason, role, at, noticeShown }
//                 Kept until "Try again" clears it or a newer release is
//                 activated, so the desktop, the scheduler, the terminal and
//                 a runtime hand-over all run the same release.
//
// When it falls back (launchRelease):
//   - at once when the release throws while it starts (its code does not
//     load); inside the desktop runtime's main process the app is started
//     again, so the fallback runs in a fresh process;
//   - on the next desktop launch after UNHEALTHY_STARTS desktop starts of
//     the same release that never became healthy;
//   - at once in `update` mode when the release's update fails, for that run
//     only: a broken updater must never strand a machine. An update that
//     ran and failed (exit code 1: held back for Node.js, another download,
//     the network, a signature) goes only to a release with a boot guard of
//     its own, which reads the same release tree and makes the same checks;
//     a release before 27.1 reads the format-2 bridge, which names the
//     release already running, so it would answer "up to date" (#985). An
//     update whose code does not load goes to either. That run, like
//     `uninstall` (whose code that does not load is handed over the same
//     way), never reads the records above, which this user can change, so
//     what runs elevated is only ever chosen from the install folder.
//
// The target (fallbackTarget): the channel's previous release from
// active.json (#727); when that is missing (a copy that came from 6.4, or
// whose active.json a 6.4 release rewrote), the newest other complete
// release in versions/; else the install folder's own copy, with a warning.
// A release an earlier decision fell back from (it did not start for this
// user) is passed over while another release in versions/ is there: after a
// fallback, the next update names it as the channel's previous release.
// The target's src/main.js is imported and its run(argv) called: nothing in
// versions/ is written, so it works under Program Files too. A release up to
// 6.4 throws on `update` options it does not know, so an `update` handed
// over gets only the options every release knows (EVERY_RELEASE_UPDATE_OPTIONS).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { dataDir } from "../data-dir.js";
import { isEntryPoint } from "../entry-point.js";
import { channelCommit, installRoot, isCompleteVersion, readActive, registerRunningVersion, releaseCommitOf, validCommit, versionPath, versionsDir, writeLauncherJson } from "./versions.js";

export const UNHEALTHY_STARTS = 2;
export const HEALTHY_AFTER_MS = 30_000;
// The `update` options Gizmo 6.4 knows. Never add to this list: it is
// what an older release can be given, not what this one accepts.
export const EVERY_RELEASE_UPDATE_OPTIONS = Object.freeze(["--channel", "--runtime-dir", "--keep"]);
const ROLES = new Set(["desktop", "scheduler", "update", "uninstall", "run-job", "update-task"]);
// Roles that may run as an administrator (src/update/elevate.js) or as
// SYSTEM (the update task, src/update/system-task.js). They never read the
// records, which this user can change: what runs elevated is only ever
// chosen from the install folder.
const ELEVATED_ROLES = new Set(["update", "uninstall", "update-task"]);
// Roles a release before 27.1 does not have: never handed over to one.
const NEWER_ROLES = new Set(["update-task"]);
const RECORD_ROLE = /^[a-z][a-z-]{0,30}$/;
// Set while a release this guard handed over to runs in this process, so
// that release's own guard (27.1 and later) does not fall back again.
const HANDED_OVER = Symbol.for("orion.bootGuard.handedOver");

// Where the records live: the data folder (src/data-dir.js), so they follow
// it when #765 moves it.
export function dataDirectory() {
  return dataDir();
}

const runDirectory = (dataDir) => join(dataDir, "run");
export const launchRecordPath = (role, dataDir = dataDirectory()) => join(runDirectory(dataDir), `${role}.json`);
export const fallbackPath = (dataDir = dataDirectory()) => join(runDirectory(dataDir), "fallback.json");

// What src/main.js was asked to run: "terminal" (no mode), one of ROLES,
// or "other" (check, debug, --version, ...).
export function launchRole(argv) {
  const mode = argv[2];
  if (mode === undefined) return "terminal";
  return ROLES.has(mode) ? mode : "other";
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

const readJson = (path) => {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
};

// Written whole or not at all; a failure is not the start's problem.
function writeJson(path, value) {
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    writeLauncherJson(path, value);
    return true;
  } catch { return false; }
}

const removeFile = (path) => { try { rmSync(path, { force: true }); } catch { /* next time */ } };
const comparable = (path) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
const samePath = (a, b) => typeof a === "string" && typeof b === "string" && comparable(a) === comparable(b);
const pidOf = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
const timeOf = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);

// The version a copy of Gizmo says it is, or null.
export function releaseVersion(directory) {
  const version = readJson(join(directory, "release.json"))?.version ?? readJson(join(directory, "package.json"))?.version;
  return typeof version === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(version) ? version : null;
}

// --- The launch record --------------------------------------------------------

const RUN_ID = /^[0-9a-f]{8}$/;
const runOf = (value) => (typeof value === "string" && RUN_ID.test(value) ? value : null);
const versionOf = (value) => (typeof value === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(value) ? value : null);

// What a record keeps of a run that ended without a clean quit, or null.
function readUncleanExit(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const started = timeOf(value.started);
  if (!started) return null;
  return { started, seenAt: timeOf(value.seenAt), version: versionOf(value.version), healthy: value.healthy === true, run: runOf(value.run) };
}

// A role's launch record, or null. closedAt is undefined in a record from
// before the unclean-exit notice, so such a record is never judged.
export function readLaunchRecord(role, { dataDir = dataDirectory() } = {}) {
  if (!RECORD_ROLE.test(role)) return null;
  const saved = readJson(launchRecordPath(role, dataDir));
  if (!saved || typeof saved.install !== "string") return null;
  const closedAt = Object.hasOwn(saved, "closedAt") ? timeOf(saved.closedAt) : undefined;
  const skipped = saved.skipped === true && Boolean(closedAt);
  return {
    role, install: saved.install, commit: validCommit(saved.commit), version: typeof saved.version === "string" ? saved.version : null,
    pid: pidOf(saved.pid), started: timeOf(saved.started),
    attempts: Number.isSafeInteger(saved.attempts) && saved.attempts >= (skipped ? 0 : 1) ? saved.attempts : 1,
    healthy: saved.healthy === true, healthyAt: timeOf(saved.healthyAt),
    closedAt, ...(skipped ? { skipped } : {}),
    seenAt: timeOf(saved.seenAt), run: runOf(saved.run), uncleanExit: readUncleanExit(saved.uncleanExit),
  };
}

const sameRelease = (record, install, commit) => Boolean(record) && samePath(record.install, install) && record.commit === (commit ?? null);

// A skipped sign-in never reached the window that reports the last crash.
// Otherwise a run ended uncleanly if its process is gone and never said it
// closed. A record kept for a release we fell back from isn't the last run.
function previousUncleanExit(record, { isAlive, dataDir }) {
  if (record?.skipped) return record.uncleanExit;
  if (!record || record.closedAt !== null || !record.pid || !record.started || isAlive(record.pid)) return null;
  const decision = readFallback({ dataDir });
  if (decision && sameRelease(record, decision.install, decision.from.commit)) return null;
  return { started: record.started, seenAt: record.seenAt ?? record.started,
    version: versionOf(record.version), healthy: record.healthy, run: record.run };
}

// Records that this process starts `commit` of `install` in `role`, counting
// the starts that have not become healthy. A launcher that hands the start
// on to a process of its own (the desktop runtime starting the launcher as
// Node) counts once: the child, whose parent wrote the record, takes it
// over. While another live process of the same release holds the record
// (an app already open), nothing changes. Returns the record now saved.
export function beginLaunch(role, { install, commit = null, version = null, pid = process.pid, parentPid = process.ppid, now = new Date(),
  dataDir = dataDirectory(), isAlive = alive, deferIfOpen = false } = {}) {
  const before = readLaunchRecord(role, { dataDir });
  const same = sameRelease(before, install, commit);
  const continuing = same && !before.skipped;
  if (continuing && before.pid && before.pid === parentPid) {
    const record = { ...before, pid };
    writeJson(launchRecordPath(role, dataDir), record);
    return record;
  }
  // A shortcut now starts the staged release, even when it only brings the
  // old window forward. Wait for the single-instance lock before counting
  // that start. A restart requested by the old window itself can go ahead.
  const openWindow = deferIfOpen && before?.closedAt === null && before.pid !== parentPid && samePath(before.install, install);
  if ((continuing || openWindow) && before.pid && before.pid !== pid && isAlive(before.pid)) return before;
  const started = now.toISOString();
  const record = { role, install: resolve(install), commit: commit ?? null, version, pid, started,
    attempts: same && !before.healthy ? before.attempts + 1 : 1, healthy: false, healthyAt: null,
    closedAt: null, seenAt: started, run: null,
    uncleanExit: previousUncleanExit(before, { isAlive, dataDir }) };
  writeJson(launchRecordPath(role, dataDir), record);
  return record;
}

// The record, when it is this process's own launch of `commit` of `install`.
function ownRecord(role, { install, commit, pid, dataDir }) {
  const record = readLaunchRecord(role, { dataDir });
  return sameRelease(record, install, commit) && record.pid === pid ? record : null;
}

// This process is alive (the desktop says so once a minute), and its
// diagnostics run id, so the next launch can say when an unclean exit
// happened and which events led up to it. A process still alive has not
// closed: a shutdown that was cancelled after it marked the record closed
// leaves it open again.
export function noteLaunchAlive(role, { install, commit = null, pid = process.pid, run = null, now = new Date(), dataDir = dataDirectory() } = {}) {
  const record = ownRecord(role, { install, commit, pid, dataDir });
  if (!record || record.closedAt === undefined || record.skipped) return record;
  const alive = { ...record, closedAt: null, seenAt: now.toISOString(), run: runOf(run) ?? record.run };
  writeJson(launchRecordPath(role, dataDir), alive);
  return alive;
}

// Only an intentional skip cancels this process's attempt. A genuine
// startup failure can also close cleanly before the renderer mounts.
export function closeLaunch(role, { install, commit = null, pid = process.pid, now = new Date(), dataDir = dataDirectory(), skipped = false } = {}) {
  const record = ownRecord(role, { install, commit, pid, dataDir });
  if (!record || record.closedAt) return record;
  const closed = { ...record, closedAt: now.toISOString() };
  if (skipped === true && !record.healthy) {
    closed.skipped = true;
    closed.attempts--;
  }
  writeJson(launchRecordPath(role, dataDir), closed);
  return closed;
}

// The run before this one that ended without a clean quit, or null; taken
// once, so it is reported and shown once.
export function takeUncleanExit(role, { install, commit = null, pid = process.pid, dataDir = dataDirectory() } = {}) {
  const record = ownRecord(role, { install, commit, pid, dataDir });
  if (!record?.uncleanExit) return null;
  writeJson(launchRecordPath(role, dataDir), { ...record, uncleanExit: null });
  return record.uncleanExit;
}

// The process that runs the role takes over the record its launcher wrote
// (the desktop's main process, started by a launcher that has exited).
export function attachLaunch(role, { install, commit = null, pid = process.pid, dataDir = dataDirectory(), isAlive = alive } = {}) {
  const record = readLaunchRecord(role, { dataDir });
  // Only the new primary gets here. The previous release may still be
  // finishing chats or have quit since we deferred this launch. Keep a
  // failed release's record intact when this window is its fallback.
  if (role === "desktop" && record && samePath(record.install, install) && record.commit !== commit
      && keptFallback(install, record.commit, dataDir)?.to.commit !== commit) {
    const version = releaseVersion(commit ? versionPath(install, commit) : install);
    return beginLaunch(role, { install, commit, pid, dataDir, version, isAlive });
  }
  if (!sameRelease(record, install, commit) || record.pid === pid) return record;
  const attached = { ...record, pid };
  writeJson(launchRecordPath(role, dataDir), attached);
  return attached;
}

// A retiring desktop may still finish chats after another process has
// taken over the same release. Only the current owner can confirm startup.
export function markLaunchHealthy(role, { install, commit = null, pid = process.pid, now = new Date(), dataDir = dataDirectory() } = {}) {
  const record = ownRecord(role, { install, commit, pid, dataDir });
  if (!record || record.healthy || record.skipped) return record;
  const healthy = { ...record, healthy: true, healthyAt: now.toISOString() };
  writeJson(launchRecordPath(role, dataDir), healthy);
  return healthy;
}

// Whether the record says this release started UNHEALTHY_STARTS times
// without becoming healthy, and no process of it is still starting.
export function startsNeverHealthy(record, install, commit, { isAlive = alive } = {}) {
  return sameRelease(record, install, commit) && Boolean(commit) && !record.healthy && record.attempts >= UNHEALTHY_STARTS
    && !(record.pid && isAlive(record.pid));
}

// --- The decision ---------------------------------------------------------------

const readRelease = (value) => (value && typeof value === "object"
  ? { commit: validCommit(value.commit), version: typeof value.version === "string" ? value.version : null } : null);

export function readFallback({ dataDir = dataDirectory() } = {}) {
  const saved = readJson(fallbackPath(dataDir));
  const from = readRelease(saved?.from), to = readRelease(saved?.to);
  if (!saved || typeof saved.install !== "string" || !from?.commit || !to) return null;
  return { install: saved.install, from, to, reason: typeof saved.reason === "string" ? saved.reason : "start_failed",
    role: typeof saved.role === "string" ? saved.role : null, at: timeOf(saved.at), noticeShown: saved.noticeShown === true };
}

// The decision that this release of this install runs another, or null.
function keptFallback(install, commit, dataDir) {
  const decision = readFallback({ dataDir });
  return decision && samePath(decision.install, install) && decision.from.commit === commit ? decision : null;
}

// The decision that brought this copy (packageRoot) up in place of the
// install's active release, while that release is still the active one.
// The desktop shows it, once, and offers to try that release again.
export function fallbackInEffect(packageRoot, { dataDir = dataDirectory(), active } = {}) {
  const install = installRoot(packageRoot);
  const decision = readFallback({ dataDir });
  if (!decision || !samePath(decision.install, install) || decision.to.commit !== releaseCommitOf(packageRoot)) return null;
  const activeCommit = channelCommit(active ?? readActive(install));
  return activeCommit === decision.from.commit ? decision : null;
}

export function markFallbackNoticed({ dataDir = dataDirectory() } = {}) {
  const saved = readJson(fallbackPath(dataDir));
  if (saved && saved.noticeShown !== true) writeJson(fallbackPath(dataDir), { ...saved, noticeShown: true });
}

// "Try again": the decision and the failed starts are forgotten, so the
// next launch starts that release again.
export function clearFallback({ dataDir = dataDirectory() } = {}) {
  const decision = readFallback({ dataDir });
  removeFile(fallbackPath(dataDir));
  const record = readLaunchRecord("desktop", { dataDir });
  if (decision && sameRelease(record, decision.install, decision.from.commit)) removeFile(launchRecordPath("desktop", dataDir));
  return decision;
}

// --- The target -----------------------------------------------------------------

const entryOf = (directory) => join(directory, "src", "main.js");
// A release with this guard (27.1 and later): it reads the same release
// tree as this one and shows its own fallback notice.
const hasBootGuard = (directory) => existsSync(join(directory, "src", "update", "boot-guard.js"));

// The release to run in place of `commit` of `install`, or null:
// { commit (null: the install folder's own copy), directory, entry,
// version, source: "previous" | "newest" | "install_folder" }.
// avoid: commits known not to start (an earlier decision fell back from
// them), passed over while another release in versions/ is there; never in
// favour of the install folder's copy, which may be older than the data.
export function fallbackTarget(install, commit, { active = readActive(install), avoid = [], preferred = null } = {}) {
  const release = (candidate, source) => {
    const directory = versionPath(install, candidate);
    return { commit: candidate, directory, entry: entryOf(directory), version: releaseVersion(directory), source };
  };
  let names = [];
  try { names = readdirSync(versionsDir(install)); } catch { /* none */ }
  const pick = (skipped) => {
    const usable = (candidate) => Boolean(validCommit(candidate)) && candidate !== commit && !skipped.includes(candidate)
      && isCompleteVersion(versionPath(install, candidate));
    const previous = active.previous?.[active.channel];
    if (usable(previous)) return release(previous, "previous");
    if (usable(preferred)) return release(preferred, "decided");
    const newest = names.filter(usable)
      .map((name) => ({ name, at: Date.parse(readJson(join(versionPath(install, name), "release.json"))?.releasedAt ?? "") || 0 }))
      .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name))[0];
    return newest ? release(newest.name, "newest") : null;
  };
  const chosen = (avoid.length ? pick(avoid) : null) ?? pick([]);
  if (chosen) return chosen;
  const root = resolve(install);
  if (existsSync(entryOf(root))) return { commit: null, directory: root, entry: entryOf(root), version: releaseVersion(root), source: "install_folder" };
  return null;
}

// The release a kept decision named, while it is still there; else the
// target chosen now.
function decidedTarget(decision, install, commit) {
  const named = decision.to.commit;
  const directory = named ? versionPath(install, named) : resolve(install);
  if (named ? named !== commit && isCompleteVersion(directory) : existsSync(entryOf(directory))) {
    return { commit: named, directory, entry: entryOf(directory), version: releaseVersion(directory), source: named ? "decided" : "install_folder" };
  }
  return fallbackTarget(install, commit);
}

// argv for an `update` an older release runs: only the options every
// release knows, each with its value.
export function updateArgumentsEveryReleaseKnows(argv) {
  const kept = argv.slice(0, 3);
  for (let index = 3; index < argv.length; index++) {
    const name = argv[index], value = argv[index + 1];
    const hasValue = value !== undefined && !value.startsWith("--");
    if (EVERY_RELEASE_UPDATE_OPTIONS.includes(name) && hasValue) kept.push(name, value);
    if (hasValue && name.startsWith("--")) index++;
  }
  return kept;
}

// --- Starting -----------------------------------------------------------------------

const saidVersion = (version) => `Gizmo${version ? ` ${version}` : ""}`;

// Runs the target's run(argv) in this process instead of this release.
async function handOver(target, argv, { install, from, role, log }) {
  if (target.source === "install_folder") log(`Gizmo: no other release is installed, so the install folder's own copy runs, which may be older than your data.`);
  if (target.commit) registerRunningVersion(install, target.commit);
  globalThis[HANDED_OVER] = { from, to: target.commit };
  const release = await import(pathToFileURL(target.entry).href);
  if (typeof release.run !== "function") throw new Error(`${saidVersion(target.version)} cannot be started from here.`);
  return release.run(role === "update" ? updateArgumentsEveryReleaseKnows(argv) : argv);
}

// What happened, through report(event) (src/main.js passes this release's
// diagnostics, when they still load). Never throws.
async function reportFallback(decision, { error, attempts, source }, report) {
  try {
    await report?.({ reason: decision.reason, role: decision.role, source, attempts, error,
      fromVersion: saidVersion(decision.from.version) });
  } catch { /* reporting is best effort */ }
}

// A release that shows no notice of its own (one from before the guard)
// still gets one, once, through showNotice(heading, detail).
async function noticeForOlderTarget(decision, target, { dataDir, showNotice }) {
  if (!showNotice || hasBootGuard(target.directory)) return;
  const from = saidVersion(decision.from.version), to = saidVersion(target.version);
  const heading = `${from} did not start, so you are on ${to}.`;
  const detail = `${to} keeps starting until a newer release is installed. If it offers to restart into ${from}, that can be ignored.`;
  try {
    await showNotice(heading, detail);
    markFallbackNoticed({ dataDir });
  } catch { /* the notice is best effort */ }
}

function decide(target, { install, commit, packageRoot, reason, role, dataDir, now }) {
  const decision = { install: resolve(install), from: { commit, version: releaseVersion(packageRoot) },
    to: { commit: target.commit, version: target.version }, reason, role, at: now.toISOString(), noticeShown: false };
  writeJson(fallbackPath(dataDir), decision);
  return decision;
}

// The active entry failed before its own guard could run. The launcher
// knows the destination only after trying the previous entry too (#1123).
// Keep the notice shown just once across repeated launches of that copy.
export function recordLoadFallback({ install, commit, role, target, dataDir = dataDirectory(), now = new Date(), pid, parentPid, isAlive }) {
  const to = target ?? { commit: null, version: releaseVersion(install) };
  globalThis[HANDED_OVER] = { from: commit, to: to.commit };
  if (ELEVATED_ROLES.has(role)) return;
  // Unlike a later handover, no release has recorded this start yet.
  // Count it once here, before even an older target skips its own guard.
  if (role === "desktop") beginLaunch(role, { install, commit: to.commit, version: to.version,
    pid, parentPid, now, dataDir, isAlive, deferIfOpen: true });
  if (keptFallback(install, commit, dataDir)?.to.commit === to.commit) return;
  decide(to, { install, commit, packageRoot: versionPath(install, commit), reason: "start_failed", role, dataDir, now });
}

// Older launchers call the previous release's run(argv) with no indication
// of the import failure. Only infer it for the install's launcher and the
// exact copy it would have picked. A different release can also be active
// because an update finished during startup, so confirm the failed import
// in this process without starting that release.
async function oldLauncherFallback(argv, install, commit) {
  const active = readActive(install), selected = channelCommit(active);
  if (!selected || selected === commit || !isEntryPoint(pathToFileURL(entryOf(install)), argv[1])) return null;
  const directory = versionPath(install, selected);
  if (!isCompleteVersion(directory)) return null;
  const target = fallbackTarget(install, selected, { active });
  if (target?.commit !== commit) return null;
  try { await import(pathToFileURL(entryOf(directory)).href); }
  catch {
    if (channelCommit(readActive(install)) === selected) return { commit: selected, target };
  }
  return null;
}

// Starts this release (start(argv, hooks)), or the one before it when it
// fails to start (see the top of this file). packageRoot: this release's
// folder. hooks.onStartFailure(error) is for a start that fails inside the
// desktop runtime's main process: it resolves true when the app should be
// started again, which then runs the fallback. What needs the rest of the
// release comes in as functions, so this module imports nothing else (the
// installer and the desktop import it too): report(event) records the
// fallback, showNotice(heading, detail) tells the user when the target
// cannot, relaunch() starts the desktop app again (without it, the fallback
// runs in this process).
export async function launchRelease(argv, { packageRoot, start, dataDir = dataDirectory(), now = () => new Date(), isAlive = alive,
  pid = process.pid, parentPid = process.ppid, log = (line) => console.error(line), report = null, relaunch = null, showNotice = null,
  inElectronMain = process.type === "browser" } = {}) {
  const install = installRoot(packageRoot), commit = releaseCommitOf(packageRoot), role = launchRole(argv);
  if (globalThis[HANDED_OVER]) return start(argv, {});
  const beginDesktop = () => beginLaunch("desktop", { install, commit, version: releaseVersion(packageRoot),
    pid, parentPid, now: now(), dataDir, isAlive, deferIfOpen: true });
  // A copy that is not a release under versions/ (a git checkout, an install
  // folder's own copy) has no release to fall back to, but its desktop
  // launches are recorded all the same, for the unclean-exit notice (#774).
  if (!commit) {
    if (role === "desktop") beginDesktop();
    return start(argv, {});
  }
  const context = { install, commit, packageRoot, role, dataDir, log };
  // A release an earlier decision fell back from did not start for this
  // user. Once a newer release is active it is often still the channel's
  // previous one (the updater cannot read these records), so it is passed
  // over when this release fails too. Elevated roles never read the records.
  const earlier = ELEVATED_ROLES.has(role) ? null : readFallback({ dataDir });
  const avoid = earlier && samePath(earlier.install, install) && earlier.from.commit !== commit ? [earlier.from.commit] : [];
  const targetFor = () => fallbackTarget(install, commit, { avoid, preferred: avoid.length ? earlier.to.commit : null });
  const fallBack = async (target, reason, { error = null, attempts = null } = {}) => {
    const decision = decide(target, { ...context, reason, now: now() });
    log(`Gizmo: ${saidVersion(decision.from.version)} did not start, so ${saidVersion(target.version)} runs instead.`);
    await reportFallback(decision, { error, attempts, source: target.source }, report);
    if (role === "desktop") await noticeForOlderTarget(decision, target, { dataDir, showNotice });
    return decision;
  };

  if (!ELEVATED_ROLES.has(role)) {
    const failed = await oldLauncherFallback(argv, install, commit);
    if (failed) {
      registerRunningVersion(install, commit, pid);
      recordLoadFallback({ install, ...failed, role, dataDir, now: now(), pid, parentPid, isAlive });
      return start(argv, {});
    }
    const decision = keptFallback(install, commit, dataDir);
    const target = decision && decidedTarget(decision, install, commit);
    if (target) return handOver(target, argv, { ...context, from: commit });
    // This release stays installed while this process runs. The launcher
    // records it too, but one an older release installed records it only
    // where that release kept records, which a copy under Program Files no
    // longer lets users write (#953).
    registerRunningVersion(install, commit, pid);
  }
  if (role === "desktop") {
    const record = readLaunchRecord("desktop", { dataDir });
    // The desktop runtime that wrote the record handed this launch on to
    // this process: it is the same start, not a new one.
    const sameLaunch = sameRelease(record, install, commit) && !record.skipped && record.pid === parentPid;
    if (!sameLaunch && startsNeverHealthy(record, install, commit, { isAlive })) {
      const target = targetFor();
      if (target) {
        await fallBack(target, "unhealthy", { attempts: record.attempts });
        return handOver(target, argv, { ...context, from: commit });
      }
    }
    beginDesktop();
  }

  // A start that fails inside the desktop runtime's main process has loaded
  // part of this release there, so the fallback runs in a fresh process.
  const restartInto = async (error) => {
    const target = targetFor();
    if (!target) return false;
    await fallBack(target, "start_failed", { error });
    return true;
  };
  let result;
  try {
    result = await start(argv, { onStartFailure: role === "desktop" ? restartInto : null });
  } catch (error) {
    const target = targetFor();
    if (!target || NEWER_ROLES.has(role)) throw error;
    if (ELEVATED_ROLES.has(role)) {
      log(`Gizmo: ${role} could not start (${error.message}); trying ${saidVersion(target.version)}.`);
      return handOver(target, argv, { ...context, from: commit });
    }
    await fallBack(target, "start_failed", { error });
    if (inElectronMain && relaunch) return relaunch();
    return handOver(target, argv, { ...context, from: commit });
  }
  if (role === "update" && process.exitCode === 1) {
    const target = targetFor();
    if (target && hasBootGuard(target.directory)) {
      log(`Gizmo: trying the update of ${saidVersion(target.version)}, since this release's did not finish.`);
      process.exitCode = undefined;
      return handOver(target, argv, { ...context, from: commit });
    }
  }
  return result;
}
