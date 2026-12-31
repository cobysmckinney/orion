// Finds a file only if reaching it involves no other computer. A path that a
// model or an import names can lead to a network share, and on Windows just
// asking whether \\host\share\file exists sends the user's sign-in to that
// host. So the path is judged by its text first, then folder by folder: each
// is known to be on a local disk before it is looked at, and a link is read,
// never followed, until its target has passed the same checks.
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { posix, win32 } from "node:path";
import { windowsFolder, windowsSystemTool } from "./windows-system.js";

const MAX_LINKS = 40;
const pathsFor = platform => platform === "win32" ? win32 : posix;
// Names Windows gives to devices in every folder.
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[\d¹²³])\s*(?:\..*)?$/i;

// "local": an ordinary absolute path of this system. "foreign": one from
// another system, so not on this computer. "refused": a share, a device or
// anything else that is not simply a file on a drive. No file is touched.
export function pathKind(path, platform = process.platform) {
  if (typeof path !== "string" || !path || path.includes("\0") || /^[\\/]{2}/.test(path)) return "refused";
  const drive = /^[a-z]:[\\/]/i.test(path);
  if (platform !== "win32") return path.startsWith("/") ? "local" : drive ? "foreign" : "refused";
  if (path.startsWith("/")) return "foreign";
  // A colon after the drive names a stream. \??\ is the kernel's own prefix.
  if (!drive || /[:?*"<>|]/.test(path.slice(2)) || path.split(/[\\/]/).some(part => DEVICE.test(part))) return "refused";
  return "local";
}

const driveOf = path => /^([a-z]):/i.exec(path)?.[1].toUpperCase();

// Windows keeps the type of every drive letter itself, so fsutil answers
// without contacting the server of a mapped one. Its words are translated:
// a drive is fixed when it is described like the one Windows started from.
function windowsPlaces({ run = spawnSync, systemDrive = driveOf(windowsFolder()) } = {}) {
  const known = new Map([[systemDrive, "fixed"]]);
  let letters, fixed;
  const ask = (...args) => {
    try {
      const { status, stdout } = run(windowsSystemTool("fsutil.exe"), ["fsinfo", ...args], { encoding: "utf8", timeout: 2_000, windowsHide: true });
      return status === 0 ? String(stdout) : "";
    } catch { return ""; }
  };
  const typeOf = letter => ask("drivetype", letter + ":").replace(/^\s*[a-z]:/i, "").trim();
  function find(letter) {
    letters ??= new Set([...ask("drives").matchAll(/([a-z]):\\/gi)].map(match => match[1].toUpperCase()));
    if (!letters.has(systemDrive)) return "unknown";
    if (!letters.has(letter)) return "none";
    fixed ??= typeOf(systemDrive);
    return fixed && typeOf(letter) === fixed ? "fixed" : "unknown";
  }
  return path => {
    const letter = driveOf(path);
    if (!known.has(letter)) known.set(letter, find(letter));
    return known.get(letter);
  };
}

const LINUX_DISKS = new Set(["ext2", "ext3", "ext4", "btrfs", "xfs", "zfs", "f2fs", "bcachefs", "jfs", "reiserfs", "tmpfs", "overlay",
  "ecryptfs", "vfat", "exfat", "ntfs", "ntfs3", "fuseblk", "hfsplus", "squashfs", "iso9660", "udf"]);
const unescaped = text => text.replace(/\\([0-7]{3})/g, (_, digits) => String.fromCharCode(Number.parseInt(digits, 8)));

// [folder, local] for each mounted file system, from the system's own table.
function linuxMounts(read) {
  return read("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => {
    const [before, after] = line.split(" - ");
    return [unescaped(before.split(" ")[4]), LINUX_DISKS.has(after.split(" ")[0])];
  });
}
function macMounts(run) {
  const { status, stdout } = run("/sbin/mount", [], { encoding: "utf8", timeout: 2_000 });
  if (status !== 0) return [];
  return [...String(stdout).matchAll(/^.*? on (\/.*) \(([^()]*)\)$/gm)].map(([, folder, about]) => [folder, about.split(", ").includes("local")]);
}

function posixPlaces({ platform = process.platform, run = spawnSync, read = readFileSync } = {}) {
  // macOS ignores case, and shows its data volume in two places.
  const plain = platform !== "darwin" ? path => path :
    path => path.normalize("NFC").toLowerCase().replace(/^\/system\/volumes\/data(?=\/|$)/, "") || "/";
  let mounts;
  return path => {
    try { mounts ??= platform === "darwin" ? macMounts(run) : linuxMounts(read); } catch { mounts = []; }
    const place = plain(path);
    let found = null;
    for (const [folder, local] of mounts) {
      const root = plain(folder);
      const holds = root === "/" || place === root || place.startsWith(root + "/");
      // A later mount at the same folder covers the earlier one.
      if (holds && (!found || root.length >= found.root.length)) found = { root, local };
    }
    return found?.local ? "fixed" : "unknown";
  };
}

// place(path): "fixed", "none" (no such drive) or "unknown". It remembers
// what it learned, so make one for each piece of work, not for good.
export const localPlaces = (options = {}) => (options.platform ?? process.platform) === "win32" ? windowsPlaces(options) : posixPlaces(options);

// Windows gives a volume's number in full or only its lower half.
const volumeOf = ({ dev }) => BigInt.asUintN(32, BigInt(dev));
export const isSameEntry = (a, b) => volumeOf(a) === volumeOf(b) && BigInt(a.ino) === BigInt(b.ino);

const exactStats = path => lstatSync(path, { bigint: true });

// { path, stats } of the entry itself, with every link on the way resolved;
// { missing: true }; or {} when it cannot be known without going elsewhere.
export function findLocalFile(path, { platform = process.platform, place = localPlaces({ platform }), lstat = exactStats, readlink = readlinkSync } = {}) {
  const paths = pathsFor(platform);
  let target = path;
  for (let links = 0; links <= MAX_LINKS; links++) {
    const kind = pathKind(target, platform);
    if (kind !== "local") return kind === "foreign" ? { missing: true } : {};
    target = paths.resolve(target);
    const { root } = paths.parse(target);
    const parts = target.slice(root.length).split(paths.sep).filter(Boolean);
    let current = root, stats = null, next = null, volume = null;
    for (const [index, part] of parts.entries()) {
      const entry = paths.join(current, part);
      const where = place(entry);
      if (where !== "fixed") return where === "none" ? { missing: true } : {};
      try {
        stats = lstat(entry);
        if (stats.isSymbolicLink()) {
          const link = readlink(entry);
          if (/^[\\/]{2}/.test(link)) return {};
          next = paths.resolve(current, link, ...parts.slice(index + 1));
          break;
        }
        // Node does not call a disk mounted in a folder a link. That disk may
        // be a removable one, whatever the drive letter it is seen under.
        if (platform === "win32" && volumeOf(stats) !== (volume ??= volumeOf(lstat(root)))) return {};
      } catch (error) { return ["ENOENT", "ENOTDIR"].includes(error.code) ? { missing: true } : {}; }
      current = entry;
    }
    if (next === null) return stats ? { path: current, stats } : {};
    target = next;
  }
  return {};
}

// NTFS keeps a file of a few hundred bytes in the file's own record.
const HOLDS_A_BLOCK = 512n;
const isInside = (folder, path) => {
  const [parent, child] = [folder, path].map(value => value.toLowerCase());
  return child.startsWith(parent) && /^[\\/]/.test(child.slice(parent.replace(/[\\/]+$/, "").length));
};

// Whether attrib shows the file as offline (O) or fetched when read (M). It
// asks for the attributes only, which does not fetch the file.
function isMarkedOffline(path, run) {
  try {
    const { status, stdout } = run(windowsSystemTool("attrib.exe"), [path], { encoding: "utf8", timeout: 2_000, windowsHide: true });
    return status === 0 && /[OM]/.test(String(stdout).split(/[a-z]:\\/i)[0]);
  } catch { return false; }
}

// A cloud drive's file that was never downloaded holds no blocks, and reading
// it would fetch it. A tiny file can hold none either way, so then its folder
// (cloud: the cloud drives' own folders) or its attributes have to tell.
export function isOnlineOnly(path, { size, blocks }, { platform = process.platform, cloud = [], run = spawnSync } = {}) {
  if ((platform !== "win32" && platform !== "darwin") || blocks > 0n || size === 0n) return false;
  return size >= HOLDS_A_BLOCK || cloud.some(folder => isInside(folder, path)) || (platform === "win32" && isMarkedOffline(path, run));
}
