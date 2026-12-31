// One Gizmo process at a time has the browser's profile folder open.
//
// Two can run at once: a window that closed while chats were working keeps
// its process until they finish (src/desktop/background.js), and Gizmo can
// be opened again meanwhile. Chromium does not share a profile between
// processes. Checked with Electron 44: the second process to open the folder
// sees none of the cookies stored there (every site looks signed out), and
// what it stores (cookies, site storage) is gone when it exits.
//
// So the process that opens the profile records itself beside the folder
// (<profile>.owner) and refreshes the record while it runs; another process
// is refused meanwhile. A profile cannot be closed again in a running
// Electron process: the claim lasts until its process exits, which removes
// the record. A record left by a process that crashed is replaced: its
// process is gone (src/process-owner.js), or, when its number has since gone
// to another program, the record is no longer refreshed.
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { PROCESS_STARTED_AT, processAlive } from "../process-owner.js";
import { withStoreLock } from "../store-file.js";

// How often the owner refreshes its record, and how long a record without a
// refresh still counts (a busy or suspended computer delays refreshes).
export const PROFILE_REFRESH_MS = 15_000;
const PROFILE_SILENT_MS = 90_000;

// For a process with a window, and for one finishing chats without one.
export const PROFILE_HELD_BY_BACKGROUND = "Gizmo is still using this browser profile in the background. "
  + "You can use it here when that work finishes.";
export const PROFILE_HELD_BY_WINDOW = "Gizmo's browser is now open in another Gizmo window, and only one Gizmo process can use its sign-ins at a time. "
  + "This task continues without the browser.";

export const profileOwnerPath = (profilePath) => `${profilePath}.owner`;

// { pid, startedAt, refreshedAt } of the record, or null when there is none to read.
function readOwner(path) {
  try {
    const owner = JSON.parse(readFileSync(path, "utf8"));
    return Number.isSafeInteger(owner?.pid) ? { pid: owner.pid, startedAt: owner.startedAt, refreshedAt: statSync(path).mtimeMs } : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

const sameProcess = (owner, pid, startedAt) => owner?.pid === pid && owner.startedAt === startedAt;

// Exclusive creation alone leaves a gap between reading and removing a
// crashed owner's record. Keep all three changes under the same short lock.
// The window must not wait for another process, even during shutdown.
function changeOwner(path, change) {
  try { return withStoreLock(path, change, { waitMs: 0 }); }
  catch (error) {
    if (error.code === "ELOCKED") return false;
    throw error;
  }
}

function createOwner(path, pid, startedAt) {
  try { writeFileSync(path, JSON.stringify({ pid, startedAt }), { flag: "wx", mode: 0o600 }); return true; }
  catch (error) { if (error.code === "EEXIST") return false; throw error; }
}

// True when this process holds the profile afterwards: it already did, the
// profile was free, or its last owner is gone.
export function claimProfile(profilePath, { pid = process.pid, startedAt = PROCESS_STARTED_AT, alive = processAlive, now = Date.now() } = {}) {
  const path = profileOwnerPath(profilePath);
  return changeOwner(path, () => {
    if (createOwner(path, pid, startedAt)) return true;
    const owner = readOwner(path);
    if (sameProcess(owner, pid, startedAt)) return true;
    if (owner && alive(owner.pid, owner.startedAt) && now - owner.refreshedAt < PROFILE_SILENT_MS) return false;
    // Older releases do not take the lock. Leave a newer record alone.
    const current = readOwner(path);
    if (current?.pid !== owner?.pid || current?.startedAt !== owner?.startedAt || current?.refreshedAt !== owner?.refreshedAt) return false;
    rmSync(path, { force: true });
    return createOwner(path, pid, startedAt);
  });
}

function changeIfOwned(path, pid, startedAt, change) {
  // In particular, a late timer or exit hook must not recreate the parent.
  if (!existsSync(path)) return false;
  return changeOwner(path, () => {
    if (!sameProcess(readOwner(path), pid, startedAt)) return false;
    change(path);
    return true;
  });
}

// The owner's sign of life, every PROFILE_REFRESH_MS while it runs.
export function refreshProfileClaim(profilePath, { pid = process.pid, startedAt = PROCESS_STARTED_AT, now = Date.now() } = {}) {
  return changeIfOwned(profileOwnerPath(profilePath), pid, startedAt, path => utimesSync(path, now / 1000, now / 1000));
}

// Removes this process's record (when it exits); another's is left alone.
export function releaseProfile(profilePath, { pid = process.pid, startedAt = PROCESS_STARTED_AT } = {}) {
  changeIfOwned(profileOwnerPath(profilePath), pid, startedAt, path => rmSync(path, { force: true }));
}

// Runs work (synchronous) while no other process may open the profile, and
// gives the claim back unless this process keeps it. Undefined, without
// running it, when another process has the profile.
export function borrowProfile(profilePath, work) {
  if (!heldProfiles.has(profilePath) && !claimProfile(profilePath)) return undefined;
  try { return work(); }
  finally { if (!heldProfiles.has(profilePath)) releaseProfile(profilePath); }
}

// Chromium keeps a profile until the process exits, even if its browser
// manager was disposed. One timer and exit hook own just the paths.
const heldProfiles = new Set();

export function holdProfile(profilePath) {
  if (!claimProfile(profilePath)) return false;
  if (!heldProfiles.size) {
    const timer = setInterval(() => {
      for (const path of heldProfiles) {
        try { refreshProfileClaim(path); } catch { /* the next refresh tries again */ }
      }
    }, PROFILE_REFRESH_MS);
    timer.unref?.();
    process.once("exit", () => {
      clearInterval(timer);
      for (const path of heldProfiles) {
        try { releaseProfile(path); } catch { /* replaced by the next owner */ }
      }
    });
  }
  heldProfiles.add(profilePath);
  return true;
}
