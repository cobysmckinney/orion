// Moving to another computer: which tasks both computers would run, what the
// user already reviewed, and what an export leaves behind.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";

const { root, home } = fixtureHome("transfer-scheduling");
const { dataDir } = await import("../src/data-dir.js");
const { CATEGORIES, DATA_FOLDER, MANIFEST_NAME, STAYS, exportData, exportForDesktop, finishDesktopImport, importData, importPreviewForDesktop,
  readExport, reviewDesktopImport, runTransfer } = await import("../src/data-transfer.js");
const { parseConfig, readTunables, saveConfigAsync } = await import("../src/config.js");
const { readJobs } = await import("../src/schedule.js");
const { startScheduler } = await import("../src/scheduler.js");
const { runStem } = await import("../src/run-records.js");
const { reviewList, setReviewed } = await import("../src/desktop/run-review.js");

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
let serial = 0;
const place = name => join(root, `${name}-${++serial}`);
const profileOf = folder => dataDir({ home: folder });
const hourly = { id: "ab12cd34", name: "Inbox", prompt: "Check the inbox.", schedule: "every 1h", enabled: true,
  created_at: "2026-01-01T10:00:00.000Z", next_run_at: "2026-01-01T11:00:00.000Z" };
const paused = { ...hourly, id: "ab12cd35", name: "Paused", enabled: false, next_run_at: null, disabled_reason: "paused" };

// A profile elsewhere, exported. files: { name in the data folder: text }.
function exported(jobs, files = {}) {
  const source = place("old");
  if (jobs) write(join(profileOf(source), "schedule.json"), JSON.stringify({ jobs }));
  for (const [name, text] of Object.entries(files)) write(join(profileOf(source), name), text);
  return { source, ...exportData(place("export"), { home: source }) };
}
function terminal(mode, args, options) {
  const lines = [];
  const code = runTransfer(mode, args, { running: [], ...options, write: line => lines.push(line) });
  return { code, text: lines.join("\n") };
}
const switchIn = folder => parseConfig(readFileSync(join(profileOf(folder), "config"), "utf8"), "config").SCHEDULER_ENABLED;
const NOTE = /Both computers will run these tasks\. Turn off scheduling on this one once you've moved\./;

// --- #1558 --------------------------------------------------------------------

test("only an export with tasks that are on says both computers will run them", () => {
  const cases = [
    [[hourly, paused], {}, 1],
    [[paused], {}, 0],
    [null, { "notes.md": "No schedule" }, 0],
    // This computer already leaves them to the other one.
    [[hourly], { config: "SCHEDULER_ENABLED=0\n" }, 0],
    [[{ ...hourly, kind: "bot", bot_tasks: [{ ...hourly, id: "ab12cd36" }] }], {}, 2],
    // A bot that only runs when asked has no next run.
    [[{ ...hourly, kind: "bot", schedule: null, next_run_at: null }], {}, 0],
  ];
  for (const [jobs, files, count] of cases) {
    const { source } = exported(jobs, files);
    const { code, text } = terminal("export", [place("terminal")], { home: source });
    assert.equal(code, 0);
    if (count) assert.match(text, NOTE); else assert.doesNotMatch(text, /Both computers/);
    const parent = place("parent");
    mkdirSync(parent);
    assert.equal(exportForDesktop(parent, false, { home: source }).activeTasks, count);
  }
});

test("an unreadable schedule never stops an export or claims that its tasks are on", () => {
  const { source } = exported(null, { "schedule.json": "{broken", "notes.md": "A note" });
  const { code, text } = terminal("export", [place("terminal")], { home: source });
  assert.equal(code, 0);
  assert.doesNotMatch(text, /Both computers/);
});

test("the import review counts the tasks that are on and offers a command for either choice", () => {
  const { folder } = exported([hourly, paused]);
  const view = importPreviewForDesktop(folder, { home: place("new"), platform: "linux" });
  assert.equal(view.activeTasks, 1);
  assert.doesNotMatch(view.command, /scheduling-off/);
  assert.equal(view.commandSchedulingOff, view.command + " --scheduling-off");
  const windows = importPreviewForDesktop(folder, { home: place("new"), platform: "win32", program: "C:\\electron.exe" });
  assert.match(windows.commandSchedulingOff, /'.*' --scheduling-off; Remove-Item /);
  assert.equal(importPreviewForDesktop(exported([paused]).folder, { home: place("new") }).activeTasks, 0);
});

test("the terminal import prints the note, or what turning scheduling back on takes", () => {
  const { folder } = exported([hourly]);
  const on = terminal("import", [folder], { home: place("new") });
  assert.equal(on.code, 0);
  assert.match(on.text, /1 scheduled task is on\. Both computers will run it\. Turn off scheduling on the old computer once you've moved\./);
  const target = place("new");
  const off = terminal("import", [folder, "--scheduling-off"], { home: target });
  assert.equal(off.code, 0);
  assert.doesNotMatch(off.text, /Both computers/);
  assert.match(off.text, /Scheduling is off on this computer.*Settings, Bots and automation/);
  assert.equal(switchIn(target), "0");
  assert.doesNotMatch(terminal("import", [exported([paused]).folder], { home: place("new") }).text, /Both computers|Scheduling is off/);
  assert.equal(terminal("export", [place("x"), "--scheduling-off"], { home: target }).code, 2);
});

test("scheduling off keeps every other setting and needs none in the export", () => {
  const settings = "# mine\nMODEL=m1\nSCHEDULER_ENABLED=1\n";
  const { folder } = exported([hourly], { config: settings });
  const target = place("new");
  importData(folder, { home: target, schedulingOff: true });
  assert.equal(readFileSync(join(profileOf(target), "config"), "utf8"), "# mine\nMODEL=m1\nSCHEDULER_ENABLED=0\n");
  assert.equal(readFileSync(join(folder, DATA_FOLDER, "config"), "utf8"), settings, "the export stays as it was");

  // Without settings in the export, the ones here keep everything but the switch.
  const bare = exported([hourly]).folder, local = place("new");
  write(join(profileOf(local), "config"), "MODEL=mine\n");
  const { backup, imported } = importData(bare, { home: local, schedulingOff: true });
  assert.deepEqual(imported.map(({ id }) => id), ["schedule"]);
  assert.equal(readFileSync(join(profileOf(local), "config"), "utf8"), "MODEL=mine\nSCHEDULER_ENABLED=0\n");
  assert.equal(readFileSync(join(backup, "config"), "utf8"), "MODEL=mine\n");
  assert.throws(() => importData(bare, { home: place("new"), schedulingOff: "yes" }), /Choose whether/);
});

// Stop the import as each file is created or moved, as a crash or a power cut
// would: nothing is cleaned up. At every point either the schedule is absent
// or the switch is already off.
test("an interrupted import with scheduling off never leaves a task that can start", () => {
  for (const files of [{ config: "MODEL=m1\nSCHEDULER_ENABLED=1\n", "approvals.json": '{"rules":[]}', "notes.md": "n" }, { "notes.md": "n" }]) {
    const { folder } = exported([hourly], files);
    const target = place("interrupted"), profile = profileOf(target);
    write(join(profile, "config"), "MODEL=here\n");
    write(join(profile, "config.bak"), "MODEL=here\n");
    const local = JSON.stringify({ jobs: [{ ...hourly, id: "ab12cd99" }] });
    write(join(profile, "schedule.json"), local);
    write(join(profile, "schedule.json.bak"), local);
    let seen = 0, imports = 0;
    const check = () => {
      seen++;
      const path = join(profile, "schedule.json");
      if (!existsSync(path) || readFileSync(path, "utf8") === local) return;
      imports++;
      assert.ok(existsSync(join(profile, "config")), "the schedule arrived before the settings");
      assert.equal(switchIn(target), "0");
    };
    const originals = Object.fromEntries(["openSync", "renameSync", "closeSync"].map(name => [name, fs[name]]));
    const restore = () => { Object.assign(fs, originals); syncBuiltinESMExports(); };
    const watch = () => {
      for (const [name, original] of Object.entries(originals)) fs[name] = (...args) => {
        const result = original(...args);
        restore();
        try { check(); } finally { watch(); }
        return result;
      };
      syncBuiltinESMExports();
    };
    watch();
    try { importData(folder, { home: target, replace: true, schedulingOff: true }); } finally { restore(); }
    assert.ok(seen > 5 && imports > 0, "the check saw the import");
    assert.equal(switchIn(target), "0");
  }
});

test("a failed import with scheduling off puts the settings and the schedule back", t => {
  const { folder } = exported([hourly]);
  const target = place("rollback"), profile = profileOf(target);
  write(join(profile, "config"), "MODEL=here\n");
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (path, flags, ...rest) => {
    if (path === join(profile, "schedule.json") && flags === "wx") throw new Error("disk full");
    return open(path, flags, ...rest);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => importData(folder, { home: target, schedulingOff: true }), /disk full.*Nothing was imported/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(readdirSync(profile), ["config"]);
  assert.equal(readFileSync(join(profile, "config"), "utf8"), "MODEL=here\n");
});

test("a reviewed import with scheduling off starts no task until the user turns it on", async () => {
  const { folder } = exported([hourly], { config: "SCHEDULER_ENABLED=1\n" });
  const { review, view } = reviewDesktopImport(folder, { home });
  assert.equal(view.activeTasks, 1);
  finishDesktopImport({ folder, review, schedulingOff: true }, { home, running: () => [] });
  assert.equal(readTunables().tunables.schedulerEnabled, false);
  assert.equal(readJobs()[0].enabled, true, "the task itself stays on");
  const ran = [];
  const check = async () => {
    const loop = startScheduler({ runJob: async job => { ran.push(job.id); return { outcome: "Finished" }; } });
    try { await loop.tick(); } finally { loop.stop(); await loop.idle(); }
  };
  await check();
  assert.deepEqual(ran, []);
  await saveConfigAsync({ SCHEDULER_ENABLED: "1" }, { reviewMissed: () => "include" });
  await check();
  assert.deepEqual(ran, [hourly.id]);
});

// --- #1577 --------------------------------------------------------------------

const started = ["2026-01-02T10:00:00.000Z", "2026-01-02T11:00:00.000Z", "2026-01-02T12:00:00.000Z"];
const reports = Object.fromEntries(started.map(at => [`schedule-runs/${hourly.id}/${runStem(at)}.json`,
  JSON.stringify({ started: at, outcome: "Partial", reply: "Some of it" })]));
const clean = () => removeTree(profileOf(home));

test("results the user reviewed stay out of Needs review after a move, with the summaries of older issues", async () => {
  clean();
  for (const [name, text] of Object.entries({ ...reports, "schedule.json": JSON.stringify({ jobs: [paused, { ...hourly, enabled: false }] }) })) {
    write(join(profileOf(home), name), text);
  }
  const before = (await reviewList()).items;
  assert.equal(before.length, 3);
  for (const { id } of before) await setReviewed(id, true);
  const file = join(profileOf(home), "reviewed-runs.json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  record.expired = [{ jobId: paused.id, rows: [{ stem: runStem("2025-12-01T10:00:00.000Z"), outcome: "Failed", refused: 0, gaps: 0, done: false }] }];
  writeFileSync(file, JSON.stringify(record));
  const { folder } = exportData(place("export"), { home });
  clean();
  const { imported } = importData(folder, { home });
  assert.ok(imported.some(({ id }) => id === "reviewed"));
  const { items } = await reviewList();
  assert.deepEqual(items.map(item => [item.task, item.expired]), [["Paused", true]]);
});

test("a damaged review history is left out and the rest is imported; the one here moves aside with its copy", () => {
  const files = { ...reports, "notes.md": "Still here", "reviewed-runs.json": '{"ids":[42]}' };
  const { folder } = exported([paused], files);
  const target = place("new");
  const { imported, redo } = importData(folder, { home: target });
  assert.deepEqual(imported.map(({ id }) => id).sort(), ["notes", "runs", "schedule"]);
  assert.ok(redo.some(line => /^Reviewed results: not imported/.test(line)));
  assert.equal(existsSync(join(profileOf(target), "reviewed-runs.json")), false);

  const good = exported([paused], { "reviewed-runs.json": '{"ids":["a"]}' }).folder;
  for (const suffix of ["", ".bak"]) write(join(profileOf(target), "reviewed-runs.json" + suffix), '{"ids":["mine"]}');
  const { backup } = importData(good, { home: target, replace: true });
  assert.ok(existsSync(join(backup, "reviewed-runs.json.bak")), "a stale copy cannot come back");
  assert.equal(readFileSync(join(profileOf(target), "reviewed-runs.json"), "utf8"), '{"ids":["a"]}');
});

// How a version that does not know an entry reads an export that has it.
test("an entry this version does not know never stops the rest of an export", () => {
  const { folder, manifest } = exported([paused], { "notes.md": "A note" });
  manifest.categories.push({ id: "from-a-later-version", path: "later.json", files: 1, bytes: 2 });
  writeFileSync(join(folder, MANIFEST_NAME), JSON.stringify(manifest));
  write(join(folder, DATA_FOLDER, "later.json"), "{}");
  assert.deepEqual(readExport(folder).categories.map(({ id }) => id), ["schedule", "notes"]);
  const target = place("new");
  assert.deepEqual(importData(folder, { home: target }).imported.map(({ id }) => id), ["schedule", "notes"]);
  assert.equal(existsSync(join(profileOf(target), "later.json")), false);
});

test("an export names the private work it leaves behind", () => {
  const files = { "task-queues/one.json": "{}", "side-questions/one.json": "{}", "bot-permissions.json": "{}", "shared-results.json": "{}",
    "brief-decisions.json": "{}", "open-work/main.json": "{}", "notes.md": "A note" };
  const { folder, manifest } = exported(null, files);
  assert.deepEqual(manifest.categories.map(({ id }) => id), ["notes"]);
  const { text } = terminal("export", [place("terminal")], { home: exported(null, files).source });
  for (const kind of [/queued messages/i, /side questions/i, /permissions given to one bot/i, /results your bots share/i, /daily brief/i, /open work/i, /file change history/i]) {
    assert.ok(manifest.not_moved.some(line => kind.test(line)), String(kind));
    assert.match(text, kind);
  }
  assert.ok(importPreviewForDesktop(folder, { home: place("new") }).notMoved.some(line => /queued messages/i.test(line)));
});

// Names in the data folder: those joined to it in src/, and those the manual
// lists in docs/files.md. The ones the app makes for itself hold no user data.
function dataFolderEntries() {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const found = new Map();
  for (const name of readdirSync(join(project, "src"), { recursive: true })) {
    if (!/\.c?js$/.test(name) || /(^|[\\/])dist[\\/]/.test(name)) continue;
    const text = readFileSync(join(project, "src", name), "utf8");
    for (const [, entry] of text.matchAll(/\bjoin\(\s*(?:CONFIG_DIR|DATA_DIR|configDir|dataDir(?:\([^()]*\))?)\s*,\s*["'`]([^"'`$]+)["'`]/g)) {
      found.set(entry.split("/")[0], `src/${name}`);
    }
  }
  const table = readFileSync(join(project, "docs", "files.md"), "utf8").split("## What is in it")[1].split("\nOutside ")[0];
  for (const [, cell] of table.matchAll(/^\| (`.*?) \|/gm)) {
    for (const [, entry] of cell.matchAll(/`([^`]+)`/g)) {
      const [first] = entry.split("/");
      if (!first.includes("<")) found.set(first, "docs/files.md");
    }
  }
  return found;
}

test("every file and folder in the data folder is exported or named as staying", () => {
  const known = new Set([...CATEGORIES.map(category => category.path), ...STAYS.flatMap(({ paths }) => paths)]);
  const entries = dataFolderEntries();
  for (const name of ["config", "sessions", "task-queues", "reviewed-runs.json", "desktop-window.json", "graph"]) assert.ok(entries.has(name), `the search for entries misses ${name}`);
  for (const [name, where] of entries) {
    assert.ok(known.has(name), `"${name}" (${where}) is in the data folder, but moving to another computer neither copies it nor says it stays. ` +
      "In src/data-transfer.js, add a line to CATEGORIES to export it, or add its name to the paths of the line in STAYS that describes it (or add a line).");
  }
  // A line that says one thing stays while the export copies it would be wrong.
  for (const { paths } of STAYS) for (const path of paths) assert.ok(!CATEGORIES.some(category => category.path === path), path);
});
