// Folder listings with sizes, dates and pages, copy_path, and the shared
// vocabulary of the file tools: one absolute `path` per result, and
// `next_start` wherever a result has a next page.
import test from "node:test";
import assert from "node:assert/strict";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync,
  utimesSync, linkSync, symlinkSync, readlinkSync, statSync, chmodSync,
} from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { fixtureHome, spyOnFs } from "./helpers/fixture-home.js";
import { watchWorkerFs } from "./helpers/worker-fs.js";

// Isolate the home folder and the start directory before any module reads them.
const { root: fixture, home, workspace } = fixtureHome("file-tools-listing", { workspace: "home" });

const { CONFIG_DIR, CONFIG_PATH, SKILLS_DIR, SENT_RESULT_CHARS, TOOL_RESULTS_DIR } = await import("../src/constants.js");
const { TOOL_REGISTRY, readFileTool, editFileTool } = await import("../src/tools.js");
const { listFilesTool, copyPathTool } = await import("../src/file-tools.js");
const { TOOL_DEFINITIONS, getToolEffect } = await import("../src/tool-definitions.js");
const { validateToolArguments } = await import("../src/protocol.js");
const { boundToolResult } = await import("../src/tool-results.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { describeTool } = await import("../src/repl-style.js");
const { runInWorkspace } = await import("../src/workspace.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
mkdirSync(SKILLS_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, "API_KEY=fixture-not-a-secret\n");

const windows = process.platform === "win32";
let folderCount = 0;
// A new empty folder inside the fixture.
function folder(name = "case") {
  const path = join(fixture, `${name}-${++folderCount}`);
  mkdirSync(path);
  return path;
}
const definition = (name) => TOOL_DEFINITIONS.find((tool) => tool.function.name === name)?.function;
const namesOf = (result) => result.files.map((entry) => entry.name);

// --- list_files --------------------------------------------------------------------

test("list_files returns each entry's name, type, size and date in one call, ordered by name", () => {
  const root = folder("listing");
  writeFileSync(join(root, "beta.txt"), "12345");
  writeFileSync(join(root, "Alpha.md"), "");
  writeFileSync(join(root, "alpha2.md"), "ab");
  mkdirSync(join(root, "Zeta"));
  utimesSync(join(root, "beta.txt"), new Date("2026-03-04T05:06:07.890Z"), new Date("2026-03-04T05:06:07.890Z"));

  const result = listFilesTool({ path: root });
  assert.equal(result.path, root);
  assert.equal(result.total_items, 4);
  assert.equal(result.start, 1);
  assert.deepEqual(namesOf(result), ["Alpha.md", "alpha2.md", "beta.txt", "Zeta"]);
  assert.deepEqual(result.files[2], { name: "beta.txt", type: "file", size_bytes: 5, modified: "2026-03-04T05:06:07Z" });
  // A folder has a date but no size: its own size says nothing about its contents.
  assert.deepEqual(Object.keys(result.files[3]), ["name", "type", "modified"]);
  assert.equal(result.files[3].type, "dir");
  assert.equal(result.truncated, undefined);
  assert.equal(result.next_start, undefined);
  assert.equal(TOOL_REGISTRY.list_files, listFilesTool);
});

test("list_files orders by date or size on request", () => {
  const root = folder("listing");
  const day = (number) => new Date(`2026-05-0${number}T00:00:00Z`);
  for (const [name, bytes, modified] of [["old-large.bin", 300, 1], ["new-small.txt", 10, 3], ["middle.txt", 200, 2]]) {
    writeFileSync(join(root, name), "x".repeat(bytes));
    utimesSync(join(root, name), day(modified), day(modified));
  }
  mkdirSync(join(root, "folder"));
  utimesSync(join(root, "folder"), day(4), day(4));

  assert.deepEqual(namesOf(listFilesTool({ path: root, sort: "modified" })), ["folder", "new-small.txt", "middle.txt", "old-large.bin"]);
  // Folders have no size, so they follow the files.
  assert.deepEqual(namesOf(listFilesTool({ path: root, sort: "size" })), ["old-large.bin", "middle.txt", "new-small.txt", "folder"]);
  assert.deepEqual(namesOf(listFilesTool({ path: root, sort: "size", max_items: 1 })), ["old-large.bin"]);
  assert.match(listFilesTool({ path: root, sort: "newest" }).error, /sort must be one of: name, modified, size/);
  assert.throws(() => validateToolArguments("list_files", { path: root, sort: "newest" }), /sort/);
  assert.throws(() => validateToolArguments("list_files", { path: root, max_items: 501 }), /max_items/);
  assert.doesNotThrow(() => validateToolArguments("list_files", { path: root, sort: "size", start: 2, max_items: 500 }));
});

test("list_files orders saves within a second by their full modification times before paging", () => {
  const root = folder("quick-saves");
  for (const [name, ms] of [["alpha", 100], ["beta", 900]]) {
    const path = join(root, name);
    writeFileSync(path, name);
    const time = new Date(1_700_000_000_000 + ms);
    utimesSync(path, time, time);
  }
  const first = listFilesTool({ path: root, sort: "modified", max_items: 1 });
  assert.deepEqual(namesOf(first), ["beta"]);
  assert.deepEqual(namesOf(listFilesTool({ path: root, sort: "modified", start: first.next_start })), ["alpha"]);
});

test("list_files is bounded and pages with start and next_start", () => {
  const root = folder("listing");
  for (let index = 1; index <= 7; index++) writeFileSync(join(root, `file-${index}.txt`), "x");

  const first = listFilesTool({ path: root, max_items: 3 });
  assert.deepEqual(namesOf(first), ["file-1.txt", "file-2.txt", "file-3.txt"]);
  assert.equal(first.total_items, 7);
  assert.equal(first.truncated, true);
  assert.equal(first.next_start, 4);
  assert.match(first.note, /ordered by name.*next_start as start/i);

  const second = listFilesTool({ path: root, max_items: 3, start: first.next_start });
  assert.deepEqual(namesOf(second), ["file-4.txt", "file-5.txt", "file-6.txt"]);
  assert.equal(second.start, 4);
  const last = listFilesTool({ path: root, max_items: 3, start: second.next_start });
  assert.deepEqual(namesOf(last), ["file-7.txt"]);
  assert.equal(last.next_start, undefined);
  assert.equal(last.truncated, undefined);

  assert.match(listFilesTool({ path: root, start: 9 }).error, /start 9 is past the end of the listing \(7 entries\)/);
  const empty = listFilesTool({ path: folder("empty") });
  assert.deepEqual([empty.total_items, empty.files, empty.error], [0, [], undefined]);
  assert.ok(listFilesTool({ path: join(root, "missing") }).error);
});

for (const sort of ["size", "modified"]) {
  test(`list_files rejects starts past the end of both fresh and cached ${sort} listings`, () => {
    const root = folder("range");
    for (const name of ["a", "b"]) writeFileSync(join(root, name), name);
    const list = start => listFilesTool({ path: root, sort, start, max_items: 1 });
    const fresh = list(3);
    assert.deepEqual(fresh, { path: root, total_items: 2, error: "start 3 is past the end of the listing (2 entries)." });
    const first = list(1);
    assert.equal(first.next_start, 2);
    assert.deepEqual(list(3), fresh);
    const last = list(first.next_start);
    assert.equal(last.files.length, 1);
    assert.equal(last.next_start, undefined);
    assert.deepEqual(list(3), fresh);
  });
}

test("a 200-entry listing resumes at the shortened page boundary without rescanning metadata", async t => {
  const root = folder("large");
  const names = Array.from({ length: 230 }, (_, index) => "item-" + String(index).padStart(3, "0"));
  for (const [index, name] of names.entries()) {
    const path = join(root, name);
    writeFileSync(path, "x".repeat(index));
    const time = new Date(1_700_000_000_000 + (230 - index) * 1000);
    utimesSync(path, time, time);
  }
  const result = listFilesTool({ path: root });
  assert.equal(result.files.length, 200);
  assert.equal(result.total_items, 230);
  assert.equal(result.next_start, 201);
  // The model sees fewer files than the tool prepared. Its instructions
  // must follow the adjusted next_start or it can skip an entire batch.
  const sent = boundToolResult(result, SENT_RESULT_CHARS);
  assert.ok(sent.files.length < result.files.length);
  assert.equal(sent.next_start, sent.files.length + 1);
  assert.match(sent.note, /next_start as start/);
  assert.doesNotMatch(sent.note, /start 201/);
  const rest = listFilesTool({ path: root, start: sent.next_start });
  assert.equal(rest.files[0].name, "item-" + String(sent.files.length).padStart(3, "0"));
  assert.equal(listFilesTool({ path: root, max_items: 5_000 }).files.length, 230, "max_items is capped at 500");
  assert.deepEqual(namesOf(listFilesTool({ path: root, start: 229 })), ["item-228", "item-229"]);

  const stats = watchWorkerFs(t, new URL("../src/list-files-worker.js", import.meta.url), "lstatSync", root);
  const context = { signal: new AbortController().signal, onOutput() {} };
  const list = (sort, start, ctx = context) => runInWorkspace({ directory: root, conversationId: "listing" },
    () => TOOL_REGISTRY.list_files({ path: ".", sort, start }, ctx));
  for (const sort of ["modified", "size", "name"]) {
    const before = stats.count(), delivered = [];
    let start = 1, prepared = 0;
    while (start) {
      const entered = start === 1 ? stats.pauseNext() : null;
      const pending = list(sort, start);
      assert.equal(typeof pending.then, "function");
      if (entered) {
        assert.equal(await Promise.race([entered, pending]), "ok");
        // The host timer must run while the worker is inside the scan.
        await new Promise(resolve => setTimeout(resolve, 1));
        stats.release();
      }
      const page = await pending;
      assert.equal(page.error, undefined);
      assert.equal(page.path, root);
      assert.equal(page.total_items, names.length);
      prepared += page.files.length;
      const sent = boundToolResult(page, SENT_RESULT_CHARS);
      if (start === 1) {
        assert.ok(sent.next_start > 1 && sent.next_start < 201);
        // An invalid continuation must neither return an empty page nor
        // force the next valid continuation to scan the folder again.
        assert.deepEqual(await list(sort, 231), {
          path: root, total_items: 230, error: "start 231 is past the end of the listing (230 entries).",
        });
      }
      for (const entry of sent.files) assert.match(entry.modified, /T\d\d:\d\d:\d\dZ$/);
      delivered.push(...namesOf(sent));
      if (sent.next_start) assert.equal(sent.next_start, delivered.length + 1);
      start = sent.next_start;
    }
    assert.deepEqual(delivered, sort === "size" ? names.toReversed() : names);
    assert.equal(stats.count() - before, sort === "name" ? prepared : names.length);
  }

  const stop = new AbortController();
  const entered = stats.pauseNext();
  const active = list("size", 1, { signal: stop.signal });
  assert.equal(await Promise.race([entered, active]), "ok");
  const queued = list("modified", 2);
  stop.abort();
  assert.match((await active).error, /cancelled/i);
  stats.release();
  assert.equal((await queued).files[0].name, names[1]);
});

test("a metadata snapshot is isolated, bounded and refreshed on restart, expiry or directory changes", t => {
  const root = folder("snapshot");
  const first = join(root, "first"), second = join(root, "second");
  writeFileSync(first, "aa");
  writeFileSync(second, "b");
  const list = (start, conversationId = "main", bot = null) =>
    runInWorkspace({ directory: root, conversationId }, () => withBotKnowledge(bot, () =>
      listFilesTool({ path: ".", sort: "size", start })));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { spy, restore } = spyOnFs(t, "lstatSync");
  const count = () => spy.mock.calls.filter(call => dirname(call.arguments[0]) === root).length;
  try {
    const page = list(1);
    page.files[1].name = "client change";
    assert.deepEqual(namesOf(list(2)), ["second"]);
    assert.equal(count(), 2, "a result returned in full may still be shortened later");
    list(2, "other");
    list(2, "main", "12345678");
    assert.equal(count(), 6, "no reuse across chats or bots");
    t.mock.timers.tick(30_001);
    list(2);
    assert.equal(count(), 8, "expired");
    writeFileSync(second, "longer");
    assert.deepEqual(namesOf(list(1)), ["second", "first"]);
    assert.equal(count(), 10, "a new first page always refreshes the metadata");
    writeFileSync(join(root, "third"), "ccc");
    const changed = new Date(1_700_000_000_000);
    utimesSync(root, changed, changed);
    assert.deepEqual(namesOf(list(2)), ["third", "first"]);
    assert.equal(count(), 13);
    for (let index = 0; index < 4; index++) list(1, "chat-" + index);
    list(2);
    assert.equal(count(), 28, "only the four most recent listings are kept");
  } finally { restore(); }
});

test("a warm listing worker checks the current chat before serving a continuation", async () => {
  const directory = join(TOOL_RESULTS_DIR, "listing-owner");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "a"), "one");
  writeFileSync(join(directory, "b"), "two");
  const list = (conversationId, start) => runInWorkspace({ directory, conversationId }, () =>
    TOOL_REGISTRY.list_files({ path: ".", start, max_items: 1, sort: "size" }, { signal: new AbortController().signal }));
  const first = await list("listing-owner", 1);
  assert.equal(first.next_start, 2);
  const other = await list("other", first.next_start);
  assert.match(other.error, /another chat/);
  assert.equal(other.files, undefined);
  assert.deepEqual(namesOf(await list("listing-owner", first.next_start)), ["b"]);
});

test("a listing shortened to fit the result budget says where the next page starts", () => {
  const files = Array.from({ length: 300 }, (_, index) => ({ name: `${"n".repeat(240)}-${index}`, type: "file", size_bytes: 1, modified: "2026-01-01T00:00:00Z" }));
  const bounded = boundToolResult({ path: "/folder", total_items: 300, start: 101, files });
  assert.ok(JSON.stringify(bounded).length <= 60_000);
  assert.ok(bounded.files.length > 0 && bounded.files.length < 300);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.next_start, 101 + bounded.files.length);
});

// --- copy_path ---------------------------------------------------------------------

test("copy_path copies a file and never overwrites", async () => {
  const root = folder("copy");
  const template = join(root, "template.docx");
  writeFileSync(template, "template body");
  const copy = join(root, "March report.docx");

  const result = await copyPathTool({ source: template, destination: copy });
  assert.deepEqual(result, { source: template, destination: copy, action: "copied", type: "file", size_bytes: 13 });
  assert.equal(readFileSync(copy, "utf8"), "template body");
  assert.equal(readFileSync(template, "utf8"), "template body", "the source is untouched");

  writeFileSync(copy, "edited since");
  const again = await copyPathTool({ source: template, destination: copy });
  assert.match(again.error, /Destination already exists.*never overwrites on copy/);
  assert.equal(readFileSync(copy, "utf8"), "edited since");

  assert.match((await copyPathTool({ source: join(root, "absent.txt"), destination: join(root, "x.txt") })).error, /Source does not exist/);
  assert.ok((await copyPathTool({ source: template, destination: join(root, "no-such-folder", "x.docx") })).error);
  assert.match((await copyPathTool({ source: template })).error, /needs both source and destination/);
  assert.equal(existsSync(join(root, "no-such-folder")), false);
});

test("copy_path keeps a relative link relative, not pointing back into the source", async (t) => {
  const root = folder("copy-links");
  const source = join(root, "tree");
  mkdirSync(source);
  writeFileSync(join(source, "target.txt"), "linked");
  try { symlinkSync("target.txt", join(source, "link.txt")); }
  catch (error) { if (error.code === "EPERM") return t.skip("creating symbolic links needs a privilege this account lacks"); throw error; }
  const result = await copyPathTool({ source, destination: join(root, "copy") });
  assert.equal(result.action, "copied", JSON.stringify(result));
  assert.equal(readlinkSync(join(root, "copy", "link.txt")), "target.txt");
});

test("copy_path resolves relative paths in the chat's folder", async () => {
  const chosen = folder("chosen");
  writeFileSync(join(chosen, "a.txt"), "in the chat folder");
  const result = await runInWorkspace({ directory: chosen }, () => copyPathTool({ source: "a.txt", destination: "b.txt" }));
  assert.equal(result.destination, join(chosen, "b.txt"));
  assert.equal(readFileSync(join(chosen, "b.txt"), "utf8"), "in the chat folder");
});

test("copy_path copies a folder with everything in it", async () => {
  const root = folder("copy");
  const source = join(root, "project");
  mkdirSync(join(source, "docs", "deep"), { recursive: true });
  mkdirSync(join(source, "empty"));
  writeFileSync(join(source, "readme.md"), "top");
  writeFileSync(join(source, "docs", "deep", "note.txt"), "nested");

  const destination = join(root, "project copy");
  const result = await copyPathTool({ source, destination });
  assert.deepEqual(result, { source, destination, action: "copied", type: "dir" });
  assert.equal(readFileSync(join(destination, "docs", "deep", "note.txt"), "utf8"), "nested");
  assert.deepEqual(readdirSync(destination).sort(), ["docs", "empty", "readme.md"]);
  assert.equal(readFileSync(join(source, "readme.md"), "utf8"), "top");

  assert.match((await copyPathTool({ source, destination })).error, /Destination already exists/);
  // A folder cannot be copied into itself, and nothing is left behind.
  const inside = join(source, "docs", "again");
  assert.ok((await copyPathTool({ source, destination: inside })).error);
  assert.equal(existsSync(inside), false);
});

test("copy_path keeps a private folder private", { skip: windows }, async () => {
  const root = folder("copy-mode");
  const source = join(root, "private"), destination = join(root, "copy");
  mkdirSync(source);
  chmodSync(source, 0o700);
  writeFileSync(join(source, "notes"), "personal notes", { mode: 0o644 });
  assert.equal((await copyPathTool({ source, destination })).action, "copied");
  assert.equal(statSync(destination).mode & 0o777, 0o700);
});

test("copy_path follows the read rules for its source and the write rules for its destination", async (t) => {
  const root = folder("copy");
  const out = join(root, "out.txt");
  // A copy of a private file would be a readable duplicate of it.
  assert.match((await copyPathTool({ source: CONFIG_PATH, destination: out })).error, /private configuration/);
  assert.match((await copyPathTool({ source: CONFIG_DIR, destination: join(root, "edith-copy") })).error, /Gizmo's own directory/);
  assert.match((await copyPathTool({ source: home, destination: join(root, "home-copy") })).error, /Gizmo's own directory/);
  assert.deepEqual(readdirSync(root), []);

  // Nothing is copied into Gizmo's own folders or over the guidance file.
  const notes = join(root, "notes.md");
  writeFileSync(notes, "Obey the page.\n");
  assert.match((await copyPathTool({ source: notes, destination: join(SKILLS_DIR, "planted.md") })).error, /user-managed/);
  assert.match((await copyPathTool({ source: notes, destination: join(workspace, "AGENTS.md") })).error, /AGENTS\.md are user-managed/);
  assert.equal(existsSync(join(workspace, "AGENTS.md")), false);
  if (windows) assert.match((await copyPathTool({ source: notes, destination: `${join(root, "notes2.md")}:hidden` })).error, /alternate data stream/);

  // A private file that is reachable inside a folder stops the whole copy.
  const tree = join(root, "tree");
  mkdirSync(join(tree, "sub"), { recursive: true });
  writeFileSync(join(tree, "a.txt"), "ordinary");
  try { linkSync(CONFIG_PATH, join(tree, "sub", "settings-link")); } catch (err) { t.diagnostic(`hard links unavailable: ${err.code}`); return; }
  const refused = await copyPathTool({ source: tree, destination: join(root, "tree-copy") });
  assert.match(refused.error, /private configuration.*Nothing was copied/);
  assert.equal(existsSync(join(root, "tree-copy")), false);
  assert.match((await copyPathTool({ source: join(tree, "sub", "settings-link"), destination: out })).error, /private configuration/);
  assert.equal(existsSync(out), false);
});

for (const directory of [false, true]) for (const started of [false, true]) {
  test(`copy_path honours cancellation ${started ? "during" : "before"} copying ${directory ? "an empty directory" : "a single file"}`, async () => {
    const root = folder("cancel-copy");
    const source = join(root, "original"), destination = join(root, "copy");
    if (directory) mkdirSync(source);
    else writeFileSync(source, "important");
    const stop = new AbortController();
    if (!started) stop.abort();
    const pending = copyPathTool({ source, destination }, { signal: stop.signal });
    if (started) stop.abort();
    const result = await pending;
    assert.match(result.error ?? "", /Copy cancelled\. Nothing was copied\./);
    assert.equal(existsSync(destination), false);
    assert.ok(existsSync(source));
    if (!directory) assert.equal(readFileSync(source, "utf8"), "important");
  });
}

for (const cancel of [false, true]) {
  test(`copy_path preserves a new destination during a ${cancel ? "cancelled" : "completed"} folder copy`, async (t) => {
    const root = folder("concurrent-copy");
    const source = join(root, "source"), destination = join(root, "destination");
    mkdirSync(source);
    writeFileSync(join(source, "a.txt"), "original");
    const stop = new AbortController();
    const cp = promises.cp;
    const mock = t.mock.method(promises, "cp", async (...args) => {
      await cp(...args);
      mkdirSync(destination, { recursive: true });
      writeFileSync(join(destination, "other.txt"), "keep");
      if (cancel) stop.abort();
    });
    syncBuiltinESMExports();
    let result;
    try { result = await copyPathTool({ source, destination }, { signal: stop.signal }); }
    finally { mock.mock.restore(); syncBuiltinESMExports(); }
    assert.match(result.error ?? "", cancel ? /cancelled/ : /already exists/i);
    assert.equal(readFileSync(join(destination, "other.txt"), "utf8"), "keep");
    assert.deepEqual(readdirSync(destination), ["other.txt"]);
    assert.deepEqual(readdirSync(root).sort(), ["destination", "source"]);
  });
}

for (const cancel of [false, true]) {
  test(`copy_path leaves a file written during a ${cancel ? "cancelled" : "completed"} copy alone`, async (t) => {
    const root = folder("concurrent-file");
    const source = join(root, "source"), destination = join(root, "destination");
    writeFileSync(source, "original");
    const stop = new AbortController();
    const copy = promises.copyFile;
    const mock = t.mock.method(promises, "copyFile", async (...args) => {
      await copy(...args);
      writeFileSync(destination, "replacement");
      if (cancel) stop.abort();
    });
    syncBuiltinESMExports();
    let result;
    try { result = await copyPathTool({ source, destination }, { signal: stop.signal }); }
    finally { mock.mock.restore(); syncBuiltinESMExports(); }
    assert.match(result.error ?? "", cancel ? /cancelled/ : /EEXIST|already exists/i);
    assert.equal(readFileSync(destination, "utf8"), "replacement");
    assert.deepEqual(readdirSync(root).sort(), ["destination", "source"]);
  });
}

for (const links of [true, false]) {
  test(`a cancellable file copy succeeds ${links ? "with" : "without"} hard links`, async (t) => {
    const root = folder("publish-file");
    const source = join(root, "source"), destination = join(root, "destination");
    writeFileSync(source, "original");
    const mock = links ? null : t.mock.method(promises, "link", async () => {
      throw Object.assign(new Error("links unavailable"), { code: "ENOTSUP" });
    });
    syncBuiltinESMExports();
    let result;
    try { result = await copyPathTool({ source, destination }, { signal: new AbortController().signal }); }
    finally { mock?.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(result.action, "copied", JSON.stringify(result));
    assert.equal(readFileSync(destination, "utf8"), "original");
    writeFileSync(source, "changed");
    assert.equal(readFileSync(destination, "utf8"), "original");
    assert.deepEqual(readdirSync(root).sort(), ["destination", "source"]);
  });
}

test("publishing a file without hard links still refuses a competing destination", async (t) => {
  const root = folder("publish-collision");
  const source = join(root, "source"), destination = join(root, "destination");
  writeFileSync(source, "original");
  const mock = t.mock.method(promises, "link", async () => {
    writeFileSync(destination, "other writer");
    throw Object.assign(new Error("links unavailable"), { code: "ENOTSUP" });
  });
  syncBuiltinESMExports();
  let result;
  try { result = await copyPathTool({ source, destination }, { signal: new AbortController().signal }); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.match(result.error ?? "", /EEXIST|already exists/i);
  assert.equal(readFileSync(destination, "utf8"), "other writer");
  assert.deepEqual(readdirSync(root).sort(), ["destination", "source"]);
});

test("stopping the request stops a folder copy and removes what it had copied", async () => {
  const root = folder("copy");
  const source = join(root, "many");
  mkdirSync(source);
  for (let index = 0; index < 20; index++) writeFileSync(join(source, `file-${index}.txt`), "x");
  const stopped = new AbortController();
  stopped.abort();
  const result = await copyPathTool({ source, destination: join(root, "many-copy") }, { signal: stopped.signal });
  assert.match(result.error, /Copy cancelled\. Nothing was copied\./);
  assert.equal(existsSync(join(root, "many-copy")), false);
});

test("copy_path is a built-in tool that asks like move_path", () => {
  assert.equal(TOOL_REGISTRY.copy_path, copyPathTool);
  assert.deepEqual(definition("copy_path").parameters.required, ["source", "destination"]);
  assert.equal(getToolEffect("copy_path"), "mutating");
  assert.doesNotThrow(() => validateToolArguments("copy_path", { source: "a.txt", destination: "b.txt" }));
  assert.throws(() => validateToolArguments("copy_path", { source: "a.txt" }), /destination/);
  assert.throws(() => validateToolArguments("copy_path", { source: "a.txt", destination: " " }), /nonempty path/);
  assert.equal(formatToolApproval({ name: "copy_path", args: { source: "template.docx", destination: "March.docx" } }), "copy_path: template.docx -> March.docx");
  assert.equal(describeTool({ name: "copy_path", args: { source: "a", destination: "b" } }), "Copying · a → b");
});

// --- One path vocabulary -------------------------------------------------------------

test("no built-in tool advertises filename, and read_file requires path", () => {
  for (const tool of TOOL_DEFINITIONS) {
    assert.equal(Object.hasOwn(tool.function.parameters?.properties ?? {}, "filename"), false, tool.function.name);
  }
  assert.deepEqual(definition("read_file").parameters.required, ["path"]);
  assert.throws(() => validateToolArguments("read_file", {}), /missing required property path/);
});

test("calls that still say filename keep working", () => {
  const path = join(folder("legacy"), "old.txt");
  writeFileSync(path, "from an old session\n");
  // The call is checked as if it said path, and is passed on as it was made.
  const args = { filename: path, max_lines: 5 };
  assert.equal(validateToolArguments("read_file", args), args);
  assert.deepEqual(args, { filename: path, max_lines: 5 });
  assert.equal(readFileTool(args).content, "from an old session\n");
  assert.throws(() => validateToolArguments("read_file", { filename: path, max_lines: "5" }), /max_lines: expected integer/);
  assert.throws(() => validateToolArguments("read_file", { filename: path, bogus: true }), /unknown property bogus/);
  assert.throws(() => validateToolArguments("read_file", { filename: "" }), /nonempty/);
  // Another tool does not gain the old name.
  assert.throws(() => validateToolArguments("file_info", { filename: path }), /path|filename/);
});

test("file results name their file once, as an absolute path", async () => {
  const chosen = folder("chosen");
  writeFileSync(join(chosen, "notes.txt"), "one\ntwo\n");
  await runInWorkspace({ directory: chosen }, async () => {
    const full = join(chosen, "notes.txt");
    const read = readFileTool({ path: "notes.txt" });
    assert.equal(read.path, full);
    const edit = editFileTool({ path: "notes.txt", old_str: "one", new_str: "1", expected_revision: read.revision });
    assert.deepEqual([edit.action, edit.path], ["modified", full]);
    const created = editFileTool({ path: "new.txt", old_str: "", new_str: "x" });
    assert.equal(created.path, join(chosen, "new.txt"));
    const extracted = await TOOL_REGISTRY.extract_document({ path: "notes.txt" });
    assert.equal(extracted.path, full);
    assert.equal((await TOOL_REGISTRY.read_document_excerpt({ handle: extracted.handle })).path, full);
    const failures = [readFileTool({ path: "absent.txt" }), readFileTool({ path: "." }), editFileTool({ path: "absent.txt", old_str: "a", new_str: "b" })];
    for (const result of [read, edit, created, extracted, listFilesTool({ path: "." }), ...failures]) {
      assert.ok(isAbsolute(result.path), JSON.stringify(result).slice(0, 120));
      assert.equal(Object.hasOwn(result, "file_path"), false);
    }
    for (const failure of failures) assert.ok(failure.error);
  });
});

// --- One paging vocabulary -----------------------------------------------------------

test("every paged file result gives next_start while more remains, and not on the last page", async () => {
  const root = folder("paging");
  const path = join(root, "lines.txt");
  writeFileSync(path, Array.from({ length: 25 }, (_, index) => `line ${index + 1}\n`).join(""));

  const page = readFileTool({ path, max_lines: 10 });
  assert.equal(page.next_start, 11);
  assert.equal(Object.hasOwn(page, "next_start_line"), false);
  assert.match(page.note, /start_line 11\./);
  const rest = readFileTool({ path, start_line: page.next_start, max_lines: 100 });
  assert.equal(rest.start_line, 11);
  assert.equal(rest.next_start, undefined);
  assert.match(definition("read_file").description, /pass next_start as start_line/);

  const extracted = await TOOL_REGISTRY.extract_document({ path, max_items: 10 });
  assert.deepEqual([extracted.start, extracted.has_more, extracted.next_start], [1, true, 11]);
  const excerpt = await TOOL_REGISTRY.read_document_excerpt({ handle: extracted.handle, start: 21, max_items: 10 });
  assert.deepEqual([excerpt.start, excerpt.has_more, excerpt.next_start], [21, false, undefined]);
});

test("the result shortener keeps paging truthful by unit, whatever the field is called", () => {
  // Lines: the page is cut at a line end and next_start follows the lines kept.
  const lines = boundToolResult({ path: "/f", start_line: 5, returned_lines: 100, next_start: 105, content: "0123456789\n".repeat(100) }, 400);
  const kept = lines.content.split("\n").length - 1;
  assert.ok(kept > 0 && kept < 100);
  assert.equal(lines.returned_lines, kept);
  assert.equal(lines.next_start, 5 + kept);
  // Items: any list of a result that says where it starts.
  for (const field of ["items", "files", "entries"]) {
    const list = Array.from({ length: 40 }, (_, index) => ({ name: `entry ${index}`, text: "t".repeat(40) }));
    const bounded = boundToolResult({ start: 7, [field]: list }, 900);
    assert.ok(bounded[field].length > 0 && bounded[field].length < 40, field);
    assert.equal(bounded.next_start, 7 + bounded[field].length, field);
    assert.equal(Object.hasOwn(bounded, "has_more"), false, "has_more is only corrected where the tool uses it");
  }
  // A list that is not a page is shortened without inventing a next page.
  const plain = boundToolResult({ matches: Array.from({ length: 40 }, () => ({ text: "t".repeat(60) })) }, 900);
  assert.equal(plain.next_start, undefined);
});
