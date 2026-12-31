// What delete_path removes in the desktop app goes to the Recycle Bin or
// Trash. A stand-in takes the place of Electron's shell: no test may touch
// the real one.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture } from "./helpers/fixture-home.js";

const { root, workspace } = agentFixture("trash");
const { useTrash, TRASH_NAME } = await import("../src/trash.js");
const { deletePathTool } = await import("../src/file-tools.js");
const { approvalEffect } = await import("../src/approvals.js");

const bin = join(root, "bin");
mkdirSync(bin);
let count = 0;
const working = { trashItem: async (path) => renameSync(path, join(bin, String(++count))) };
const refusing = { trashItem: async () => { throw new Error("no Recycle Bin on this drive"); } };
afterEach(() => useTrash(null));

function tree(name) {
  const path = join(workspace, name);
  mkdirSync(join(path, "inner"), { recursive: true });
  writeFileSync(join(path, "inner", "notes.txt"), "keep me");
  return path;
}

test("a deleted file and folder can be restored from the trash", async () => {
  useTrash(working);
  const file = join(workspace, "one.txt");
  writeFileSync(file, "keep me");
  const removed = await deletePathTool({ path: file });
  assert.deepEqual([removed.action, removed.moved_to, removed.permanent], ["file_deleted", TRASH_NAME, undefined]);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(join(bin, String(count)), "utf8"), "keep me");
  const folder = tree("whole");
  assert.match((await deletePathTool({ path: folder })).error, /not empty/);
  assert.equal((await deletePathTool({ path: folder, recursive: true })).moved_to, TRASH_NAME);
  assert.equal(existsSync(folder), false);
  assert.equal(readFileSync(join(bin, String(count), "inner", "notes.txt"), "utf8"), "keep me");
});

test("a folder that cannot go to the trash is not deleted, and one file still is", async () => {
  useTrash(refusing);
  const folder = tree("on-a-share");
  const result = await deletePathTool({ path: folder, recursive: true });
  assert.match(result.error, /no Recycle Bin on this drive/);
  assert.equal(readFileSync(join(folder, "inner", "notes.txt"), "utf8"), "keep me");
  const file = join(workspace, "on-a-share.txt");
  writeFileSync(file, "x");
  assert.equal((await deletePathTool({ path: file })).permanent, true);
  assert.equal(existsSync(file), false);
});

test("a file that turns up in an empty folder while the trash fails is kept", async () => {
  const folder = join(workspace, "was-empty");
  mkdirSync(folder);
  useTrash({ trashItem: async () => { writeFileSync(join(folder, "new.txt"), "just saved"); throw new Error("busy"); } });
  assert.ok((await deletePathTool({ path: folder, recursive: true })).error);
  assert.equal(readFileSync(join(folder, "new.txt"), "utf8"), "just saved");
});

test("a file saved again while the trash fails is kept", async () => {
  const file = join(workspace, "saved-again.txt");
  writeFileSync(file, "old");
  useTrash({ trashItem: async () => { writeFileSync(file, "newer text"); throw new Error("busy"); } });
  assert.match((await deletePathTool({ path: file })).error, /changed while/);
  assert.equal(readFileSync(file, "utf8"), "newer text");
});

test("an item that is gone although the trash reported a problem is not called untouched", async () => {
  const file = join(workspace, "gone.txt");
  writeFileSync(file, "x");
  useTrash({ trashItem: async () => { renameSync(file, file + ".moved"); throw new Error("late error"); } });
  assert.match((await deletePathTool({ path: file })).error, /no longer in its folder/);
});

test("an item the trash left in place is not reported as deleted", async () => {
  useTrash({ trashItem: async () => {} });
  const folder = tree("still-there");
  assert.match((await deletePathTool({ path: folder, recursive: true })).error, /still there/);
  assert.ok(existsSync(folder));
});

test("a link is removed itself and its target stays", async () => {
  useTrash({ trashItem: async () => assert.fail("a link never goes to the trash") });
  const target = tree("linked-target"), link = join(workspace, "link");
  symlinkSync(target, link, "junction");
  assert.match(approvalEffect({ name: "delete_path", args: { path: link } }, {}).undo, /^Cannot be undone: the link/);
  assert.equal((await deletePathTool({ path: link, recursive: true })).error, undefined);
  assert.equal(existsSync(link), false);
  assert.ok(existsSync(join(target, "inner", "notes.txt")));
});

test("the working folder and Gizmo's own files never reach the trash", async () => {
  useTrash({ trashItem: async () => assert.fail("refused before the trash") });
  assert.ok((await deletePathTool({ path: workspace, recursive: true })).error);
  const { CONFIG_DIR } = await import("../src/constants.js");
  mkdirSync(CONFIG_DIR, { recursive: true });
  assert.ok((await deletePathTool({ path: CONFIG_DIR, recursive: true })).error);
  assert.equal((await deletePathTool({ path: tree("stopped"), recursive: true }, { signal: AbortSignal.abort() })).not_executed, true);
});

test("without a trash the delete is permanent, and the approval says which it is", () => {
  const folder = tree("for-good");
  const undo = () => approvalEffect({ name: "delete_path", args: { path: folder, recursive: true } }, {}).undo;
  assert.match(undo(), /^Cannot be undone/);
  assert.equal(deletePathTool({ path: folder, recursive: true }).permanent, true);
  assert.equal(existsSync(folder), false);
  useTrash(working);
  assert.ok(undo().startsWith("Can usually be undone") && undo().includes(TRASH_NAME));
});
