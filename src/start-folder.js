// The folder Gizmo was started in is its default workspace (src/workspace.js).
// Windows starts a sign-in entry in System32, an elevated prompt opens there,
// and macOS starts apps in "/": nobody chose those to work in (#1600). The
// desktop and the background scheduler leave them for the home folder; any
// other folder was chosen by whoever started Gizmo there and is kept.
//
// "In" a folder is decided by what the path points at, not only by its text:
// a short name, a junction, another letter case or a network path back to this
// computer (\\localhost\C$\Windows) reaches the same folder.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { PACKAGE_ROOT } from "./constants.js";
import { PREVIOUS_INSTALL } from "./legacy-names.js";
import { installRoot, isInstalledCopy } from "./update/versions.js";
import { standardMachineFolders, windowsFolder } from "./windows-system.js";

const LABELS = Object.freeze({ windows: "a Windows system folder", install: "Gizmo’s install folder", root: "the top of a drive" });
// \\?\C:\x and \\.\C:\x name C:\x; \\?\UNC\server\share names \\server\share.
const withoutPrefix = (path) => path.replace(/^\\\\[?.]\\UNC\\/i, "\\\\").replace(/^\\\\[?.]\\(?=[A-Za-z]:)/, "");
// C:\, and the same through a drive's administrative share (\\server\C$).
const DRIVE_ROOT = /^(?:[a-z]:|\\\\[^\\]+\\[a-z]\$)\\?$/i;

// Windows ignores dots and spaces at the end of a name: C:\Windows.\System32.
function textForm(path, platform) {
  if (platform !== "win32") return posix.resolve(path);
  return win32.resolve(withoutPrefix(path)).replace(/[. ]+(?=\\|$)/g, "").toLowerCase();
}

// Volume and file id. As BigInt: a Number loses the end of an NTFS file id.
function identity(path) {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return ino === 0n ? null : `${dev}:${ino}`;
  } catch { return null; }
}

function realPath(path) {
  try { return withoutPrefix(realpathSync.native(path)); } catch { return null; }
}

// Every folder from path up to its root.
function upward(path) {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...upward(parent)];
}

// The folders that are Gizmo's own: an installed copy, all of
// Program Files\Wingman, and the desktop runtime this process runs on. A git
// checkout is a project to work in like any other.
function installFolders(platform) {
  return [
    ...(isInstalledCopy(PACKAGE_ROOT) ? [installRoot(PACKAGE_ROOT)] : []),
    ...(platform === "win32" ? [join(standardMachineFolders().programFiles, PREVIOUS_INSTALL.machineFolder)] : []),
    ...(process.versions.electron && platform === "win32" ? [dirname(process.execPath)] : []),
  ];
}

export function isHomeFolder(folder, { home = homedir(), platform = process.platform, touch = true } = {}) {
  if (textForm(folder, platform) === textForm(home, platform)) return true;
  if (!touch) return false;
  const own = identity(folder);
  return own !== null && own === identity(home);
}

// "windows", "install" or "root" when folder is one no work belongs in by
// default, else null. The home folder never is, wherever it was put. A folder
// that no longer exists is judged by its text.
// windows, installs, home, platform: stand-ins (tests); installs adds to
// Gizmo's own. touch: false judges by the text alone, for a folder whose drive
// does not answer.
export function systemFolderKind(folder, { platform = process.platform, home = homedir(), installs = [], touch = true,
  windows = platform === "win32" ? windowsFolder() : null } = {}) {
  if (typeof folder !== "string" || !folder || isHomeFolder(folder, { home, platform, touch })) return null;
  const text = textForm(folder, platform);
  const real = touch ? realPath(folder) : null;
  if (isRoot(text, platform) || (real && isRoot(real, platform))) return "root";
  const above = new Set((real ? upward(real) : []).map(identity).filter(Boolean));
  const separator = platform === "win32" ? "\\" : "/";
  const inside = (root) => {
    const top = textForm(root, platform);
    return text === top || text.startsWith(top + separator) || above.has(identity(root));
  };
  if (windows && inside(windows)) return "windows";
  return [...installs, ...installFolders(platform)].some(inside) ? "install" : null;
}

const isRoot = (path, platform) => (platform === "win32" ? DRIVE_ROOT.test(path) : path === "/");

// What such a folder is, in words for the user, or null for any other.
export const systemFolderLabel = (folder, options) => LABELS[systemFolderKind(folder, options)] ?? null;

// Moves this process to the home folder when it was started in a system
// folder, or in one that is gone. Returns whether it moved. Best effort: a
// home folder that cannot be opened never stops a start.
export function leaveSystemFolder({ host = process, home = homedir(), ...options } = {}) {
  let folder = null;
  try { folder = host.cwd(); } catch { /* removed since */ }
  if (folder !== null && !systemFolderKind(folder, { home, ...options })) return false;
  try { host.chdir(home); } catch { return false; }
  return true;
}
