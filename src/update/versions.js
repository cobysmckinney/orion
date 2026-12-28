// Side-by-side releases in the install folder (the one the shortcut runs):
//
//   <install>/src/main.js            the launcher; runs the active release
//   <install>/versions/active.json   { channel, stable, beta } commits, and
//                                    previous: { stable, beta }
//   <install>/versions/<commit>/     one complete release (.complete marker)
//   <install>/versions/modules/<fp>/ node_modules for one lockfile; each
//                                    release links to its set
//   <install>/versions/running/<pid>.json  releases a live process runs
//
// Under Program Files no user may write anywhere in the install folder
// (#953): AppLocker's default rules let anything there run. There
// versions/running is a file an administrator wrote instead (the running
// pointer, src/update/running-folder.js), naming where the records go:
//
//   %ProgramData%\Wingman\running\<pid>.json  { pid, commit, install, home }
//
// a folder users may add files to but where those rules run nothing. 6.4
// cannot make a folder where that file is, so it records nothing there and
// reads no records (see running-folder.js).
//
// One stable and one beta release are kept, so switching channels needs no
// download, and the release each ran before, to fall back to. A release that a running process still uses (for example one
// finishing chats in the background after an update) is kept until that
// process exits, so no running code ever has its files replaced.
//
// The launcher contract: src/main.js reads active.json and starts
// versions/<commit>/src/main.js. An installed copy keeps the launcher it was
// first installed with, so this file uses Node built-ins only and its format
// must stay readable by older launchers.
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir, uptime } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";

export const CHANNELS = Object.freeze(["stable", "beta"]);
const COMMIT = /^[0-9a-f]{7,40}$/;
export const COMPLETE_MARKER = ".complete";

// A signed release ships with release.json. Never register a checkout for
// sign-in or treat it as an installed copy on removal.
export function isInstalledCopy(root) {
  return existsSync(join(root, "release.json")) && !existsSync(join(root, ".git"));
}

export const versionsDir = (root) => join(root, "versions");
export const versionPath = (root, commit) => join(versionsDir(root), commit);
export const activePath = (root) => join(versionsDir(root), "active.json");
export const runningDir = (root) => join(versionsDir(root), "running");
// A record in runningDir: <pid>.json, holding { pid, commit }.
const RUNNING_RECORD = /^(\d{1,10})\.json$/;
const MAX_RUNNING_RECORD_BYTES = 64 * 1024;
// The running pointer: versions/running as a file, { format, folder, id }.
export const RUNNING_POINTER_FORMAT = 1;
const MAX_POINTER_BYTES = 4096;

// The install folder for code at packageRoot: a release under
// <install>/versions/<commit> belongs to <install>; any other copy is its own.
export function installRoot(packageRoot) {
  const parent = dirname(resolve(packageRoot));
  return basename(parent) === "versions" && COMMIT.test(basename(packageRoot)) ? dirname(parent) : resolve(packageRoot);
}

export function validCommit(value) {
  return typeof value === "string" && COMMIT.test(value) ? value : null;
}

// The commit of the release that code at packageRoot is, when it runs from
// <install>/versions/<commit>; null for any other copy.
export function releaseCommitOf(packageRoot) {
  const directory = resolve(packageRoot);
  return basename(dirname(directory)) === "versions" ? validCommit(basename(directory)) : null;
}

function validSelection(saved) {
  if (!CHANNELS.includes(saved?.channel)) return false;
  const previous = saved.previous;
  if (previous != null && (typeof previous !== "object" || Array.isArray(previous))) return false;
  const valid = value => value == null || validCommit(value) !== null;
  return CHANNELS.every(channel => valid(saved[channel]) && valid(previous?.[channel]));
}

// A launcher can fall back to the original copy. An update must not take
// the same fallback as permission to overwrite a selection or prune files.
function readSaved(root, forUpdate) {
  try {
    const saved = JSON.parse(readFileSync(activePath(root), "utf8"));
    if (forUpdate && !validSelection(saved)) throw new SyntaxError("Invalid release selection");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : null;
  } catch (error) {
    if (!forUpdate || error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    const recovery = error instanceof SyntaxError
      ? "Close Gizmo, rename this file to keep a backup, then run the installer again for the same channel."
      : "Check read access to the file and try again, or ask your administrator.";
    throw new Error(`Gizmo could not read the release selection in versions/active.json. The selection was left unchanged. ${recovery}`, { cause: error });
  }
}

// Each channel's release before its current one, for the boot guard
// (src/update/boot-guard.js) to fall back to. Releases up to 6.4 drop it when
// they write active.json, so it may be missing: never rely on it alone.
const readPrevious = (value) => ({ stable: validCommit(value?.stable), beta: validCommit(value?.beta) });

// { channel, stable, beta, previous: { stable, beta } }: the chosen channel,
// each channel's release (null: the install folder's own copy) and the one
// each channel ran before it.
export function readActive(root, { forUpdate = false } = {}) {
  const saved = readSaved(root, forUpdate);
  return {
    channel: CHANNELS.includes(saved?.channel) ? saved.channel : "stable",
    stable: validCommit(saved?.stable), beta: validCommit(saved?.beta),
    previous: readPrevious(saved?.previous),
  };
}

// Fields active.json holds that this release does not know are kept as they
// are, so a newer release's record survives this one's writes. previous
// comes from `active` when it has one, else from the file.
export function writeActive(root, active, rename) {
  const saved = readSaved(root, true) ?? {};
  const value = { channel: CHANNELS.includes(active.channel) ? active.channel : "stable",
    stable: validCommit(active.stable), beta: validCommit(active.beta),
    previous: readPrevious(active.previous ?? saved.previous) };
  // The file's timestamp starts the restart reminder. A routine check
  // that selects the same release must not make it look newly staged.
  const previous = readPrevious(saved.previous);
  if (saved.channel !== value.channel || saved.stable !== value.stable || saved.beta !== value.beta ||
      previous.stable !== value.previous.stable || previous.beta !== value.previous.beta) {
    mkdirSync(versionsDir(root), { recursive: true });
    const extra = saved.previous && typeof saved.previous === "object" && !Array.isArray(saved.previous) ? saved.previous : {};
    writeLauncherJson(activePath(root), { ...saved, ...value, previous: { ...extra, ...value.previous } }, rename);
  }
  return value;
}

// The boot guard has only built-ins. Give it short retries for a reader
// holding the old file open. The installer can afford the longer retries
// of renameWithRetry and passes it in.
export function writeLauncherJson(path, value, rename) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx");
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (rename) rename(temporary, path);
    else retryBusy(() => renameSync(temporary, path));
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* the original failure matters */ }
    throw error;
  }
}

export function isCompleteVersion(directory) {
  return existsSync(join(directory, COMPLETE_MARKER)) && existsSync(join(directory, "src", "main.js"));
}

// The commit a channel runs: beta without its own release runs stable's.
export function channelCommit(active, channel = active.channel) {
  return channel === "beta" ? active.beta ?? active.stable : active.stable;
}

// The folder of the release the launcher starts: the chosen channel's
// complete release, else the install folder itself.
export function activeVersionRoot(root) {
  const commit = channelCommit(readActive(root));
  const directory = commit ? versionPath(root, commit) : null;
  return directory && isCompleteVersion(directory) ? directory : resolve(root);
}

// src/main.js of the release to run instead of the copy at root, or null.
export function activeVersionEntry(root) {
  try {
    const directory = activeVersionRoot(root);
    return directory === resolve(root) ? null : join(directory, "src", "main.js");
  } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// Whether path is a folder itself: not a link or junction to one elsewhere.
// Users may add records where they are kept, and an update that runs as an
// administrator reads and removes them: through a link it would do that in
// another folder (#924).
export function isPlainDirectory(path) {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch { return false; }
}

// "<volume>:<file id>" of a folder that is itself a folder, else null.
export function folderId(path) {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isDirectory() && !stats.isSymbolicLink() ? `${stats.dev}:${stats.ino}` : null;
  } catch { return null; }
}

// The running pointer at versions/running: { folder, id } (folder and id
// null: this copy keeps no records), or null when versions/running is not
// such a file (a folder of records, or nothing).
export function readRunningPointer(root) {
  try {
    const path = runningDir(root);
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_POINTER_BYTES) return null;
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value?.format !== RUNNING_POINTER_FORMAT) return { folder: null, id: null };
    const folder = typeof value.folder === "string" && win32.isAbsolute(value.folder) ? value.folder : null;
    const id = typeof value.id === "string" && value.id ? value.id : null;
    return folder && id ? { folder, id } : { folder: null, id: null };
  } catch { return null; }
}

// Where the records of the copy at root are: { folder, shared }. shared:
// the folder the running pointer names, used only while it is that very
// folder (the recorded file ID). folder null: nowhere (a pointer that names
// none, or names a folder that changed).
function recordsFolder(root) {
  const pointer = readRunningPointer(root);
  if (!pointer) return { folder: runningDir(root), shared: false };
  return { folder: pointer.folder && folderId(pointer.folder) === pointer.id ? pointer.folder : null, shared: true };
}

const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

// Creates the file, never writing through one already there (a link put
// under this name); an earlier process's record under the same pid is
// replaced.
function createFile(path, text) {
  try { writeFileSync(path, text, { flag: "wx" }); return; }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  if (!lstatSync(path).isFile()) throw new Error(`${path} is not a file.`);
  unlinkSync(path);
  writeFileSync(path, text, { flag: "wx" });
}

// Which user's home folder a record's process has, so that a shared folder
// of records tells this user's processes from another user's (the data
// folder's move, src/data-folder-move.js): a hash, never the path. Records
// written before 27.1 have none.
export function homeTag(home = homedir(), platform = process.platform) {
  const folder = resolve(home);
  return createHash("sha256").update(platform === "win32" ? folder.toLowerCase() : folder).digest("hex").slice(0, 16);
}

// A launcher and the release it hands over to can each register the
// process more than once. Keep one cleanup per path, and never remove a
// replacement file or a record in a folder that has since been replaced.
const runningFiles = new Map();

function sameFile(current, file) {
  return current.isFile() && current.dev === file.dev && current.ino === file.ino && current.birthtimeNs === file.birthtimeNs;
}

function removeRunningFiles() {
  for (const [path, { directory, file }] of runningFiles) {
    try {
      if (folderId(dirname(path)) !== directory) continue;
      const current = lstatSync(path, { bigint: true });
      if (sameFile(current, file)) unlinkSync(path);
    } catch { /* already gone or no longer ours */ }
  }
}

// Marks a release as in use by this process until it exits. A folder of
// records is made when missing; the shared one never is (an administrator
// makes it).
export function registerRunningVersion(root, commit, pid = process.pid) {
  if (!validCommit(commit) || !Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    const { folder, shared } = recordsFolder(root);
    if (!folder) return;
    if (!shared) mkdirSync(folder, { recursive: true });
    const directory = folderId(folder);
    if (!directory) return;
    const path = resolve(folder, `${pid}.json`);
    createFile(path, JSON.stringify(shared ? { pid, commit, install: resolve(root), home: homeTag() } : { pid, commit, home: homeTag() }));
    const file = lstatSync(path, { bigint: true });
    if (!runningFiles.size) process.once("exit", removeRunningFiles);
    runningFiles.set(path, { directory, file });
  } catch { /* GC then keeps only the active releases; this one stays active */ }
}

// Marks the release that code at packageRoot is (if it is one) as in use by
// this process. The desktop's main process calls it for itself: started with
// --detach, the launcher that registered the release exits at once, while
// this process may go on finishing chats in the background (#381).
export function registerThisRelease(packageRoot, pid = process.pid) {
  registerRunningVersion(installRoot(packageRoot), releaseCommitOf(packageRoot), pid);
}

// Read only plain records named for a process. If a live process owns
// a file that is still being written or inaccessible to this account,
// keep the pid for safety but never delete the file or infer a commit.
function readRunningRecord(path, pid) {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile()) return null;
    if (stats.size > MAX_RUNNING_RECORD_BYTES) return { pid };
    const record = JSON.parse(readFileSync(path, "utf8"));
    return record?.pid === pid ? record : null;
  } catch (error) { return error.code === "ENOENT" ? null : { pid }; }
}

// root is set when a shared folder may also contain other installations.
// A missing local folder is normal for a new install. A shared folder must
// exist. Never read or remove anything through a link or junction (#924).
function scanRunningRecords(folder, { root, isAlive, clean }) {
  if (!folder) return null;
  let names;
  try {
    const stats = lstatSync(folder);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return null;
    names = readdirSync(folder);
  } catch (error) { return !root && error.code === "ENOENT" ? [] : null; }
  const live = [];
  for (const name of names) {
    const pid = Number(RUNNING_RECORD.exec(name)?.[1]);
    if (!pid) continue;
    const path = join(folder, name);
    const record = readRunningRecord(path, pid);
    if (!record) continue;
    if (!isAlive(pid)) {
      if (clean && validCommit(record.commit)) {
        try { unlinkSync(path); } catch { /* raced, or another user's */ }
      }
      continue;
    }
    if (root && typeof record.install === "string" && !samePath(record.install, root)) continue;
    live.push(record);
  }
  return live;
}

// The records of live processes of this copy, whatever they run. home is
// null before 27.1. A read-only check returns null for an unknown folder.
export function liveRunningRecords(root, { isAlive = alive } = {}) {
  const { folder, shared } = recordsFolder(root);
  const records = scanRunningRecords(folder, { root: shared ? root : null, isAlive, clean: false });
  return records && records.map(({ pid, home }) => ({ pid, home: typeof home === "string" ? home : null }));
}

// Remove stale records and collect the commits in use. Pruning needs a
// complete answer (#965). Check that on the very same read, so a missing
// folder or an unreadable live record cannot look like an idle install.
export function recordedCommits(folder, { root = null, isAlive = alive, requireKnown = false } = {}) {
  const records = scanRunningRecords(folder, { root, isAlive, clean: true });
  if (requireKnown && (!records || records.some(record => !validCommit(record.commit)))) return null;
  return new Set((records ?? []).map(record => validCommit(record.commit)).filter(Boolean));
}

// Commits running from this copy, in versions/running or the shared folder.
export function runningCommits(root, { isAlive = alive, requireKnown = false } = {}) {
  const { folder, shared } = recordsFolder(root);
  return recordedCommits(folder, { root: shared ? root : null, isAlive, requireKnown });
}

// A lock that one process holds while it stages into versions/. Returns a
// release function, or null when another live process holds it.
export function lockStaging(root, { isAlive = alive } = {}) {
  mkdirSync(versionsDir(root), { recursive: true });
  return takeStagingLock(resolve(versionsDir(root), ".staging.lock"), isAlive);
}

// Windows can briefly refuse even exclusive creation while the previous
// file is closing. Keep the synchronous part short on the desktop. This
// file also runs in older launchers with only Node's built-ins available.
const BUSY = new Set(["EACCES", "EBUSY", "EPERM"]);
function retryBusy(action) {
  for (let delay = 2; ; delay *= 2) {
    try { return action(); }
    catch (error) {
      if (delay > 8 || !BUSY.has(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

function takeStagingLock(path, isAlive) {
  const refused = pendingUnlocks.get(path)?.();
  if (refused) throw refused;
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try { fd = retryBusy(() => openSync(path, "wx")); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      const seen = retryBusy(() => readLock(path));
      if (seen === null) continue; // released meanwhile
      if (!staleLock(seen, isAlive)) return null;
      // Serialize the check and removal so two updaters recovering from a
      // crash cannot both delete the old lock and each other's new one.
      const release = takeStagingLock(`${path}.lock`, isAlive);
      if (!release) return null;
      try {
        if (!removeLock(path, seen)) return null;
      } finally { release(); }
      continue;
    }
    return claimCreatedLock(path, fd);
  }
  return null;
}

// Confirm the path still names the file we opened. If checking by name
// fails, the handle still identifies which file cleanup may remove.
function claimCreatedLock(path, fd) {
  const text = String(process.pid);
  let file, written = false;
  try {
    try {
      file = fstatSync(fd, { bigint: true });
      writeFileSync(fd, text);
      written = true;
    } finally { closeSync(fd); }
    const current = retryBusy(() => readLock(path));
    if (current?.text !== text || !sameFile(current.file, file)) return null;
    return stagingRelease(path, current);
  } catch (error) {
    if (file) stagingRelease(path, { text, file, partial: !written })();
    throw error;
  }
}

// A scanner can deny deletion past the short retries. Try again in the
// background and before the next update, without masking the stage result.
const pendingUnlocks = new Map();
const CLEANUP_DELAYS = [50, 250, 1000, 4000];
function stagingRelease(path, ours) {
  let released = false, timer, attempt = 0;
  function release() {
    if (released) return;
    clearTimeout(timer);
    try { removeLock(path, ours); }
    catch (error) {
      pendingUnlocks.set(path, release);
      if (BUSY.has(error.code) && attempt < CLEANUP_DELAYS.length) {
        timer = setTimeout(release, CLEANUP_DELAYS[attempt++]);
        timer.unref();
      }
      return error;
    }
    released = true;
    pendingUnlocks.delete(path);
  }
  return release;
}

function readLock(path) {
  try {
    const file = lstatSync(path, { bigint: true });
    if (!file.isFile() || file.size > 64n) return null;
    const text = readFileSync(path, "utf8");
    const current = lstatSync(path, { bigint: true });
    if (!sameFile(current, file) || file.mtimeNs !== current.mtimeNs) return null;
    return { text, file, modified: file.mtimeNs };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function removeLock(path, lock) {
  return retryBusy(() => {
    const current = readLock(path);
    if (!current || !sameFile(current.file, lock.file)) return false;
    // A failed write may have left only the first digits of our PID.
    if (lock.partial ? !lock.text.startsWith(current.text) : current.text !== lock.text) return false;
    // A stale empty lock may now have a writer. Only compare times from
    // closed files, since Windows can update the timestamp on close.
    if (lock.modified != null && current.modified !== lock.modified) return false;
    try { unlinkSync(path); return true; }
    catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  });
}

// The pid is written just after the file is created. A fresh empty lock
// belongs to a writer. Allow for coarse timestamps when comparing our PID.
const UNWRITTEN_LOCK_MS = 30_000;
const BEFORE_THIS_PROCESS = Date.now() - process.uptime() * 1000 - 1000;
// As in process-owner.js, allow a minute for clock drift and coarse uptime.
// Older launchers keep only the PID, so use the lock's last write time.
const BEFORE_THIS_BOOT = Date.now() - uptime() * 1000 - 60_000;
function staleLock({ text, file }, isAlive) {
  const owner = /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  // A second call in this process may overlap an unfinished download.
  // Our PID only proves an earlier owner if the lock predates this process.
  if (owner === process.pid) return Number(file.mtimeMs) < BEFORE_THIS_PROCESS;
  if (Number.isSafeInteger(owner) && owner > 0) return Number(file.mtimeMs) < BEFORE_THIS_BOOT || !isAlive(owner);
  return Date.now() - Number(file.mtimeMs) > UNWRITTEN_LOCK_MS;
}
