// What Gizmo's requests cost (#783): the terminal and desktop surfaces in
// native, bridge and the Claude Code and Codex runtimes, measured from real
// requests of a scripted scenario and compared with the committed snapshot
// test/fixtures/request-budget.json. Any change in size fails, so a prompt
// change is seen and recorded on purpose. To accept one, run
//   npm run budget:update
// and commit the snapshot with the change (details in the snapshot's
// "about" and in test/fixtures/request-budget.js).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { familyOf, matching, measureFamily, readFixture, snapshotDifferences, updateFixture } from "./fixtures/request-budget.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const UPDATE = process.env.UPDATE_REQUEST_BUDGET === "1";
const family = familyOf();
const fixture = readFixture();
// Each request as sent, for the check of what the model reads below.
const dump = process.env.REQUEST_BUDGET_DUMP || temporaryFolder("orion-budget-dump-");
const measured = UPDATE ? (await updateFixture())[family] : await measureFamily(family, dump);

test("a standalone macOS measurement stays in its temporary home and matches the POSIX snapshot",
    { skip: process.platform === "win32" }, t => {
  const root = temporaryFolder("orion-budget-guard-", t);
  const temp = join(root, "temp");
  mkdirSync(temp);
  // No inherited test context. Only the disposable temporary folder is
  // writable. File search uses a worker thread, without child processes.
  const text = execFileSync(process.execPath, [
    "--permission", "--allow-worker", `--allow-fs-read=${join(import.meta.dirname, "..")}`,
    `--allow-fs-read=${root}`, `--allow-fs-write=${temp}`,
    join(import.meta.dirname, "fixtures", "request-budget-run.js"), "terminal", "darwin",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: {
    HOME: root, TMPDIR: temp, ELECTRON_RUN_AS_NODE: "1",
    ORION_HOME: join(root, "inherited"), WINGMAN_HOME: join(root, "older"),
  } });
  assert.deepEqual(JSON.parse(text), measured.terminal);
  assert.deepEqual(readdirSync(root), ["temp"]);
});

test("requests match the recorded budget snapshot", { skip: UPDATE && "the snapshot was just rewritten" }, () => {
  const recorded = fixture.families?.[family];
  assert.ok(recorded, `request-budget.json has no ${family} snapshot: run npm run budget:update`);
  const differences = snapshotDifferences(recorded, measured, family);
  assert.deepEqual(differences, [], `Request sizes changed (${differences.length} values). If that is intended, run ` +
    `npm run budget:update and commit test/fixtures/request-budget.json:\n${differences.slice(0, 40).join("\n")}`);
});

test("no request or section is over its budget", () => {
  const over = Object.entries(fixture.budgets).flatMap(([pattern, limit]) => {
    const field = pattern.split(".").at(-1);
    return matching(measured, pattern.split(".").slice(0, 3).join("."))
      .filter(([, entry]) => entry[field] > limit).map(([path, entry]) => `${path}.${field}: ${entry[field]} > ${limit}`);
  });
  assert.deepEqual(over, []);
});

// What the model reads never uses old product names (#764): prompts, tool descriptions,
// host-request framing and tool results, on every surface, mode and model
// runtime. The one exception is the data folder's path (~/.edith/skills, a
// tool's path in its result) until #765 moves it (src/legacy-names.js).
test("no request uses an old product name, except the data folder's path", { skip: UPDATE && "the snapshot was just rewritten" }, () => {
  const files = readdirSync(dump).filter((name) => name.endsWith(".txt"));
  assert.ok(files.length >= 16, `only ${files.length} requests were written`);
  const found = files.flatMap((name) => {
    const text = readFileSync(join(dump, name), "utf8").replace(/(?:~|\\\\|\\|\/)\.(?:edith|wingman|orion)(?=\\|\/|\b)/g, "<data folder>");
    return [...text.matchAll(/.{0,40}(?:edith|wingman|orion).{0,40}/gi)].map((match) => `${name}: ${match[0]}`);
  });
  assert.deepEqual(found, []);
});

test("request guidance batches independent reads on both surfaces and suggests a single browser round", { skip: UPDATE }, () => {
  const requests = readdirSync(dump).filter(name => name.endsWith(".txt")).map(name => readFileSync(join(dump, name), "utf8"));
  const prompts = requests.filter(text => text.includes("WORKFLOW FOCUS"));
  assert.ok(prompts.length >= 4);
  for (const text of prompts) assert.match(text, /independent read-only calls together in one reply/);
  assert.ok(requests.some(text => text.includes("Open a url with snapshot: true when you need controls")));
});

test("consecutive requests share at least their target prefix", () => {
  const under = Object.entries(fixture.prefix_targets).flatMap(([pattern, target]) =>
    matching(measured, pattern).filter(([, entry]) => entry.shared_prefix / entry.chars < target)
      .map(([path, entry]) => `${path}: ${(entry.shared_prefix / entry.chars).toFixed(3)} < ${target}`));
  assert.deepEqual(under, []);
});

// volatile_known_before_conversation lists what is still early today, with
// the issue that moves it; an entry that is no longer seen must go.
test("volatile text (time, plan, workflows, approval policy) comes after the conversation", () => {
  const known = new Set(Object.keys(fixture.volatile_known_before_conversation ?? {}));
  const seen = new Set();
  const early = matching(measured, "*.*.*").flatMap(([path, entry]) => entry.volatile_before_conversation
    .filter((name) => { seen.add(name); return !known.has(name); }).map((name) => `${path}: ${name}`));
  assert.deepEqual(early, []);
  const gone = [...known].filter((name) => !seen.has(name));
  assert.deepEqual(gone, [], "no longer before the conversation: remove from volatile_known_before_conversation");
});
