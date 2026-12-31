// Which files may be looked at without contacting another computer. The
// Windows and macOS rules run here on a made-up file system that records
// every call, so a share that is touched at all fails the test.
import test from "node:test";
import assert from "node:assert/strict";
import { findLocalFile, isOnlineOnly, isSameEntry, localPlaces, pathKind } from "../src/local-file.js";

const SHARES = ["\\\\host\\share\\a.csv", "//host/share/a.csv", "\\/host\\share\\a.csv", "/\\host/share/a.csv", "\\\\?\\UNC\\host\\share\\a.csv",
  "\\\\.\\UNC\\host\\share\\a.csv", "//?/UNC/host/share/a.csv", "\\\\?\\C:\\a.csv", "\\\\.\\PhysicalDrive0", "\\\\.\\pipe\\gizmo",
  "\\??\\UNC\\host\\share\\a.csv", "\\\\host@SSL\\DavWWWRoot\\a.csv", "\\\\?\\GLOBALROOT\\Device\\Mup\\host\\share\\a.csv"];

function windows({ files = {}, drives = " C:\\ D:\\ E:\\ Z:\\ ", types = { C: "Lokales Laufwerk", D: "Lokales Laufwerk", E: "CD-ROM", Z: "Netzlaufwerk" }, status = 0 } = {}) {
  const touched = [], asked = [];
  const run = (program, args) => {
    asked.push(args.at(-1));
    assert.match(program, /^[A-Z]:\\.*\\System32\\fsutil\.exe$/i);
    if (args[1] === "drives") return { status, stdout: `\r\nLaufwerke:${drives}\r\n` };
    return { status, stdout: `${args[2]} - ${types[args[2][0]] ?? "Kein Stammverzeichnis"}\r\n` };
  };
  const at = path => {
    touched.push(path);
    if (/^[a-z]:\\$/i.test(path)) return {};
    if (!Object.hasOwn(files, path)) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return files[path];
  };
  // A string is a link, true a file. A disk mounted in a folder (volume) is
  // no link to Node, but has the identity of that disk.
  const lstat = path => {
    const entry = at(path);
    return { isSymbolicLink: () => typeof entry === "string", isFile: () => entry === true, dev: entry.volume ?? 1n, ino: 5n };
  };
  const options = { platform: "win32", place: localPlaces({ platform: "win32", run, systemDrive: "C" }), lstat, readlink: at };
  return { touched, asked, find: path => findLocalFile(path, options) };
}

test("a share or a device is refused by its text, before any file call", () => {
  for (const path of SHARES) {
    const { find, touched, asked } = windows();
    assert.deepEqual(find(path), {}, path);
    assert.deepEqual([touched, asked], [[], []], path);
    if (/^[\\/]{2}/.test(path)) assert.equal(pathKind(path, "linux"), "refused", path);
  }
  for (const path of ["C:\\data\\NUL", "C:\\data\\com1.txt", "C:\\data\\a.csv:hidden", "C:data.csv", "C:\\??\\UNC\\host\\a", "a.csv", "", null, "C:\\a\0b"]) {
    assert.equal(pathKind(path, "win32"), "refused", String(path));
  }
  assert.equal(pathKind("/Users/maya/a.csv", "win32"), "foreign");
  assert.equal(pathKind("C:\\Users\\maya\\a.csv", "darwin"), "foreign");
});

test("only fixed drives are looked at, in any language of Windows", () => {
  const files = { "C:\\data": {}, "C:\\data\\a.csv": true, "d:\\a.csv": true };
  const { find, asked } = windows({ files });
  assert.equal(find("C:\\data\\a.csv").path, "C:\\data\\a.csv");
  assert.deepEqual(asked, [], "the drive Windows started from needs no question");
  assert.equal(find("d:/a.csv").path, "d:\\a.csv");
});

test("a mapped, removable or unknown drive is never looked at", () => {
  for (const path of ["Z:\\a.csv", "E:\\a.csv"]) {
    const { find, touched } = windows({ files: { [path]: true } });
    assert.deepEqual(find(path), {}, path);
    assert.deepEqual(touched, []);
  }
  // A letter that is not in use came with a memory from another computer.
  const { find, touched } = windows();
  assert.deepEqual(find("Q:\\a.csv"), { missing: true });
  assert.deepEqual(touched, []);
  // Where fsutil may not run, nothing but the system drive is known.
  const blocked = windows({ files: { "D:\\a.csv": true, "C:\\a.csv": true }, status: 1 });
  assert.deepEqual(blocked.find("D:\\a.csv"), {});
  assert.equal(blocked.find("C:\\a.csv").path, "C:\\a.csv");
});

test("a link is read, and its target passes the same checks before it is touched", () => {
  const files = { "C:\\data": {}, "C:\\data\\a.csv": true, "C:\\near": "data", "C:\\far": "\\\\host\\share", "C:\\kernel": "\\??\\UNC\\host\\share",
    "C:\\mapped": "Z:\\folder", "C:\\twice": "C:\\far\\deeper", "C:\\loop": "C:\\loop", "C:\\up": "..\\data" };
  assert.equal(windows({ files }).find("C:\\near\\a.csv").path, "C:\\data\\a.csv");
  assert.equal(windows({ files }).find("C:\\up\\a.csv").path, "C:\\data\\a.csv");
  for (const folder of ["far", "kernel", "mapped", "twice", "loop"]) {
    const { find, touched } = windows({ files });
    assert.deepEqual(find(`C:\\${folder}\\a.csv`), {}, folder);
    assert.ok(touched.every(path => /^C:\\(?:far|kernel|mapped|twice|loop|)$/.test(path)), touched.join());
  }
  assert.deepEqual(windows({ files }).find("C:\\data\\gone.csv"), { missing: true });
});

test("a disk mounted in a folder is not judged by the drive letter it sits on", () => {
  const files = { "C:\\mount": { volume: 2n }, "C:\\mount\\a.csv": true, "C:\\volume": "\\\\?\\Volume{0a1b}\\", "C:\\kernel": "\\??\\Volume{0a1b}\\", "C:\\a.csv": true };
  for (const folder of ["mount", "volume", "kernel"]) {
    const { find, touched } = windows({ files });
    assert.deepEqual(find(`C:\\${folder}\\a.csv`), {}, folder);
    assert.ok(!touched.some(path => path.endsWith("a.csv")), touched.join());
  }
  assert.equal(windows({ files }).find("C:\\a.csv").path, "C:\\a.csv");
});

test("a file that was swapped between the check and the read is told apart", () => {
  const seen = { dev: 0x1_0000_0001n, ino: 2n ** 60n + 1n };
  assert.equal(isSameEntry(seen, { ...seen }), true);
  // Windows may report a volume's number in full or only its lower half.
  assert.equal(isSameEntry(seen, { ...seen, dev: 1n }), true);
  assert.equal(isSameEntry(seen, { ...seen, dev: 2n }), false);
  assert.equal(isSameEntry(seen, { ...seen, ino: 2n ** 60n }), false);
});

test("a network or unknown mount is never looked at on Linux and macOS", () => {
  const row = (folder, type) => `30 25 0:1 / ${folder} rw,relatime shared:1 - ${type} source rw`;
  const linux = localPlaces({ platform: "linux", read: () => [row("/", "ext4"), row("/net", "autofs"), row("/mnt/team\\040files", "cifs"),
    row("/data", "nfs4"), row("/data/local", "xfs"), row("/proc", "proc")].join("\n") });
  assert.deepEqual(["/home/maya/a.csv", "/net/host/a.csv", "/mnt/team files/a.csv", "/mnt/other", "/data/a.csv", "/data/local/a.csv", "/proc/1/status"].map(linux),
    ["fixed", "unknown", "unknown", "fixed", "unknown", "fixed", "unknown"]);
  const mac = localPlaces({ platform: "darwin", run: () => ({ status: 0, stdout: ["/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
    "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)", "map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)",
    "//maya@files/Team on /Volumes/Team (smbfs, nodev, nosuid, mounted by maya)", "/dev/disk4s1 on /Volumes/Backup (apfs, local, nodev)"].join("\n") }) });
  assert.deepEqual(["/Users/maya/a.csv", "/Volumes/Team/a.csv", "/volumes/TEAM/a.csv", "/System/Volumes/Data/Volumes/Team/a.csv", "/home/maya/a", "/Volumes/Backup/a.csv"].map(mac),
    ["fixed", "unknown", "unknown", "unknown", "unknown", "fixed"]);
  for (const options of [{ platform: "linux", read() { throw new Error("no"); } }, { platform: "darwin", run: () => ({ status: 1 }) }]) {
    assert.equal(localPlaces(options)("/home/maya/a.csv"), "unknown");
  }
});

test("a file that is only in the cloud is not downloaded to check it", () => {
  const cloud = ["C:\\Users\\maya\\OneDrive - Harbor"];
  const inCloud = cloud[0].toLowerCase() + "\\a.csv";
  const attrib = text => (program, args) => {
    assert.match(program, /\\System32\\attrib\.exe$/i);
    return { status: 0, stdout: `${text}${args[0]}\r\n` };
  };
  const never = () => assert.fail("no program is needed");
  const online = (size, blocks, path = "C:\\data\\OI.csv", run = never, platform = "win32") =>
    isOnlineOnly(path, { size: BigInt(size), blocks: BigInt(blocks) }, { platform, cloud, run });
  assert.equal(online(90_000, 0), true);
  assert.equal(online(512, 0), true);
  assert.equal(online(90_000, 176), false);
  assert.equal(online(0, 0), false);
  // NTFS keeps a tiny file in its own record, so no blocks proves nothing.
  assert.equal(online(300, 0, "C:\\data\\OI.csv", attrib("A            ")), false);
  assert.equal(online(300, 0, "C:\\data\\OI.csv", attrib("A    O       ")), true);
  assert.equal(online(300, 0, "C:\\data\\OI.csv", attrib("A        M   ")), true);
  assert.equal(online(300, 0, inCloud), true);
  assert.equal(online(300, 1, inCloud), false);
  assert.equal(online(300, 0, cloud[0] + " old\\a.csv", attrib("A   ")), false);
  // Where attrib may not run, a tiny file outside a cloud folder still works.
  assert.equal(online(300, 0, "C:\\data\\a.csv", () => ({ status: 1, stdout: "" })), false);
  assert.equal(online(90_000, 0, "/home/maya/a.csv", never, "linux"), false);
});
