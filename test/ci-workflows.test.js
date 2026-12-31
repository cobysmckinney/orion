// CI (#803): what a pull request runs on Windows (scripts/ci-changes.js),
// the nightly's verdict (scripts/nightly-verdict.js), the gate the nightly
// beta waits on (scripts/nightly-gate.js), and ci.yml and nightly.yml as text.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyChanges, mergeChanges, windowsJobs, FULL_LABEL } from "../scripts/ci-changes.js";
import { flakyText, readReports, summaryText, verdict } from "../scripts/nightly-verdict.js";
import { nightlyGate } from "../scripts/nightly-gate.js";
import { POWERSHELL_LANE } from "./helpers/lanes.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const root = new URL("../", import.meta.url);
const read = (name) => readFileSync(new URL(`.github/workflows/${name}`, root), "utf8").replace(/\r\n/g, "\n");

test("Markdown alone checks the manual and release notes without installing dependencies or leaving required jobs pending", () => {
  const files = ["docs/releases/unreleased/a.md", "README.md"];
  assert.deepEqual(classifyChanges(files), { linux: false, windows: false, powershell: false });
  assert.deepEqual(classifyChanges([...files, ""]), { linux: false, windows: false, powershell: false });
  assert.deepEqual(classifyChanges(files, [FULL_LABEL]), { linux: true, windows: true, powershell: true });
  assert.deepEqual(classifyChanges([...files, "src/index.js"]), { linux: true, windows: true, powershell: false });
  const ci = read("ci.yml").split("\n  windows:\n")[0];
  assert.doesNotMatch(ci, /paths(?:-ignore)?:/);
  assert.match(ci, /if: needs\.changes\.outputs\.linux == 'false'\n\s+run: npm run docs:check/);
  const scripts = JSON.parse(readFileSync(new URL("package.json", root), "utf8")).scripts;
  assert.match(scripts["docs:check"], /--test test\/docs\.test\.js test\/deployment\.test\.js test\/bridge-names\.test\.js && node scripts\/release-notes\.js check/);
  const heavySteps = ci.split(/\n      - /).filter((step) => /run: npm (?:ci|test|run build)|git diff --quiet/.test(step));
  assert.equal(heavySteps.length, 4);
  for (const step of heavySteps) {
    assert.match(step, /if: needs\.changes\.outputs\.linux != 'false'/);
  }
});

test("Markdown the app, the tests or the evals read runs the suite", () => {
  for (const path of ["src/skills/ask_bot.md", "src/desktop/PROTOCOL.md", "test/fixtures/wingman-6.4/README.md", "eval/skills/trip-approval.md"]) {
    assert.deepEqual(classifyChanges([path]), { linux: true, windows: false, powershell: false }, path);
  }
  assert.equal(classifyChanges(["docs/deploying.md", "AGENTS.md", "site/README.md"]).linux, false);
});

test("documentation, artwork and static pages run nothing on Windows", () => {
  assert.deepEqual(classifyChanges(["docs/providers.md", "README.md", "design/orion.png", "docs/releases/unreleased/x.md", "site/public/index.html"]),
    { linux: true, windows: false, powershell: false });
});

test("the Windows smoke tests check the gallery when its controls or sample data change", () => {
  for (const path of ["design/review.js", "design/review.html", "design/sample-work.js", "site/demo/backend.js", "site/public/demo/index.html"]) {
    assert.deepEqual(classifyChanges([path]), { linux: true, windows: true, powershell: false }, path);
  }
  for (const file of ["ci.yml", "nightly.yml"]) {
    assert.ok(read(file).includes("run: npm run design:review -- --check"), file);
  }
});

test("a renderer-only pull request runs the Windows tests but not the 5.1 lane", () => {
  assert.deepEqual(classifyChanges(["src/desktop/renderer/App.jsx", "src/desktop/styles.css"]), { linux: true, windows: true, powershell: false });
  assert.deepEqual(classifyChanges(["src/agent/turn-loop.js"]), { linux: true, windows: true, powershell: false });
});

test("host selection, diagnostics, move recovery and notifications run their own checks in the 5.1 lane", () => {
  for (const [path, suite] of [
    ["src/constants.js", "shell-platform.test.js"],
    ["src/debug.js", "launcher-modes.test.js"],
    ["src/file-move.js", "file-tools.test.js"],
    ["src/notify.js", "notify.test.js"],
  ]) {
    assert.deepEqual(classifyChanges([path]), { linux: true, windows: true, powershell: true }, path);
    assert.ok(POWERSHELL_LANE.includes(suite), suite);
    assert.equal(classifyChanges([`test/${suite}`]).powershell, true, suite);
  }
});

test("what starts PowerShell, updates or installs runs the 5.1 lane", () => {
  for (const path of ["src/ps-session.js", "src/shell.js", "src/powershell-run.js", "src/script-check-worker.ps1", "src/windows-system.js",
    "src/features/remote-hosts.js", "src/features/windows-admin.js", "src/update/updater.js", "src/desktop/launch.js", "scripts/install-orion.ps1", "scripts/install-wingman.ps1", "scripts/install-edith.ps1",
    "site/public/install.ps1", "site/public/install.mjs", "test/helpers/lanes.js", "package-lock.json", ".github/workflows/ci.yml",
    ...POWERSHELL_LANE.map((name) => `test/${name}`)]) {
    assert.deepEqual(classifyChanges([path]), { linux: true, windows: true, powershell: true }, path);
  }
  assert.deepEqual(classifyChanges(["src\\update\\versions.js"]), { linux: true, windows: true, powershell: true }, "Windows separators");
});

test("the windows-full label, or a change list that could not be read, runs everything", () => {
  assert.deepEqual(classifyChanges(["docs/a.md"], [FULL_LABEL]), { linux: true, windows: true, powershell: true });
  assert.deepEqual(classifyChanges(null), { linux: true, windows: true, powershell: true });
  assert.deepEqual(classifyChanges([]), { linux: true, windows: true, powershell: true });
  assert.equal(FULL_LABEL, "windows-full");
});

test("the merge diff includes deletions and both sides of renames, and errors run both lanes", () => {
  const names = mergeChanges((command, args) => {
    assert.equal(command, "git");
    assert.deepEqual(args, ["diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD", "--"]);
    return { status: 0, stdout: "docs/renamed guide.md\0src/update/old.js\0" };
  });
  assert.deepEqual(names, ["docs/renamed guide.md", "src/update/old.js"]);
  assert.deepEqual(classifyChanges(names), { linux: true, windows: true, powershell: true });
  for (const result of [{ status: 1 }, { status: 0, stdout: "" }, { status: 0, stdout: "docs/a.md" },
    { status: 0, stdout: "docs/a\nb.md\0" }, { status: 0, stdout: "docs/a.md\0", error: new Error("truncated") }]) {
    assert.deepEqual(classifyChanges(mergeChanges(() => result)), { linux: true, windows: true, powershell: true });
  }
});

const report = (failed = [], lanes = { main: { passed: !failed.length, complete: true }, process: { passed: true, complete: true } }) =>
  ({ passed: !failed.length, lanes, files: {}, failed: failed.map((name) => ({ lane: "main", file: "test/a.test.js", name })) });

test("the nightly: a test failing in every run is broken, in some runs flaky", () => {
  const result = verdict({
    "powershell-7": [report(["always", "once"]), report(["always"]), report(["always", "twice"])],
    "powershell-5.1": [report(), report(["twice"]), report()],
  });
  assert.equal(result.red, true);
  assert.deepEqual(result.broken.map((entry) => `${entry.edition} ${entry.test}`), ["powershell-7 test/a.test.js › always"]);
  assert.deepEqual(result.flaky.map((entry) => `${entry.edition} ${entry.test} ${entry.failures}/${entry.runs}`),
    ["powershell-7 test/a.test.js › once 1/3", "powershell-5.1 test/a.test.js › twice 1/3", "powershell-7 test/a.test.js › twice 1/3"]);
  assert.match(summaryText(result), /## Nightly: red[\s\S]*Failed in every run:[\s\S]*Failed only sometimes/);
  assert.match(flakyText(result, { commit: "abc", date: "2026-12-12" }), /^Nightly 2026-12-12 at abc: these tests failed only in some runs\.\n\n- `test\/a\.test\.js › once`/);
});

test("the nightly: flaky tests alone stay green; a run that did not finish is red", () => {
  const flakyOnly = verdict({ "powershell-7": [report(["once"]), report(), report()] });
  assert.equal(flakyOnly.red, false);
  assert.equal(flakyOnly.flaky.length, 1);
  assert.equal(verdict({ "powershell-7": [report(), report(), report()] }).red, false);
  assert.equal(flakyText(verdict({ "powershell-7": [report()] })), "");
  const missing = verdict({ "powershell-7": [report(), null, report()] });
  assert.equal(missing.red, true);
  assert.match(missing.incomplete[0].reason, /did not finish/);
  const crashed = verdict({ "powershell-7": [report([], { main: { passed: false, complete: false } }), report(), report()] });
  assert.equal(crashed.red, true);
  const unnamed = verdict({ "powershell-7": [report([], { main: { passed: false, complete: true } }), report(), report()] });
  assert.match(unnamed.incomplete[0].reason, /failed without a named test/);
});

test("the nightly reads each run's report, as artifacts download them", (t) => {
  const folder = temporaryFolder("edith-nightly-", t);
  mkdirSync(join(folder, "powershell-7-1"));
  writeFileSync(join(folder, "powershell-7-1", "powershell-7-1.json"), JSON.stringify(report(["x"])));
  writeFileSync(join(folder, "powershell-7-2.json"), "not json");
  const reports = readReports(folder, 2, ["powershell-7"]);
  assert.equal(reports["powershell-7"][0].failed[0].name, "x");
  assert.equal(reports["powershell-7"][1], null);
});

test("the nightly beta waits for a green scheduled nightly of the last day, and takes its commit", () => {
  assert.match(read("release.yml"), /EVENT="\$GITHUB_EVENT_NAME" STATE_DIR=state SHA="\$SHA" node scripts\/release-plan\.js/);
  const now = Date.parse("2026-12-12T11:17:00Z");
  const run = { status: "completed", conclusion: "success", head_sha: "a".repeat(40), created_at: "2026-12-12T08:17:00Z", html_url: "https://example.test/run" };
  assert.deepEqual(nightlyGate({ workflow_runs: [run] }, now), { green: true, sha: "a".repeat(40), reason: "the nightly (https://example.test/run) passed" });
  assert.match(nightlyGate({ workflow_runs: [{ ...run, conclusion: "failure" }] }, now).reason, /finished failure/);
  assert.match(nightlyGate({ workflow_runs: [{ ...run, status: "in_progress", conclusion: null }] }, now).reason, /still in_progress/);
  assert.match(nightlyGate({ workflow_runs: [{ ...run, created_at: "2026-12-10T08:17:00Z" }] }, now).reason, /older than 24 hours/);
  assert.match(nightlyGate({ workflow_runs: [{ ...run, head_sha: "next" }] }, now).reason, /no commit/);
  assert.equal(nightlyGate({ workflow_runs: [] }, now).green, false);
  assert.match(nightlyGate({ workflow_runs: [] }, now).reason, /no scheduled nightly/);
  for (const answer of [null, { message: "Not Found" }]) {
    assert.deepEqual(nightlyGate(answer, now), { green: false, sha: "", reason: "GitHub did not return the list of nightly runs" });
  }
});

test("Windows jobs cover every shard of each selected lane and isolate the two focus tests", () => {
  const jobs = (files, labels) => windowsJobs(classifyChanges(files, labels));
  assert.deepEqual(jobs(["README.md"]), []);
  assert.deepEqual(jobs(["site/public/index.html"]), []);
  const regular = jobs(["src/agent/turn-loop.js"]);
  const full = jobs(["src/shell.js"]);
  assert.deepEqual(jobs(null), full);
  assert.deepEqual(jobs(["README.md"], [FULL_LABEL]), full);
  assert.deepEqual(regular, full.filter(({ lane }) => lane !== "powershell"));
  for (const lane of ["main", "process", "powershell"]) {
    const shards = full.filter((job) => job.lane === lane).map((job) => job.shard);
    assert.ok(shards.length > 1, lane);
    assert.deepEqual(shards, shards.map((_, i) => (i + 1) + "/" + shards.length), lane);
  }
  assert.deepEqual(full.filter(({ shard }) => !shard).map(({ lane }) => lane), ["desktop", "setup", "review"]);
});

test("ci.yml: Linux and the selected Windows jobs start together after the merge diff", () => {
  const ci = read("ci.yml");
  assert.match(ci, /test-linux:\n    name: Tests \(ubuntu-latest\)\n    needs: changes\n/);
  assert.match(ci, /\n  windows:\n    name: .*\n    needs: changes\n    if: needs\.changes\.outputs\.windows != 'false'/);
  assert.match(ci, /jobs: \$\{\{ steps\.classify\.outputs\.jobs \}\}/);
  assert.match(ci, /fail-fast: false\n\s+matrix:\n\s+include: \$\{\{ fromJSON\(needs\.changes\.outputs\.jobs\) \}\}/);
  assert.match(ci, /fetch-depth: 2[\s\S]*gh api --paginate [^\n]*windows-full[\s\S]*unset GH_TOKEN\n\s+node scripts\/ci-changes\.js --merge --labels "\$labels"/);
  assert.doesNotMatch(ci, /pulls\/\$PR\/files/);
});

test("ci.yml: every Windows shard runs on the desktop runtime's Node and propagates failures", () => {
  const windows = read("ci.yml").split("\n  windows:\n")[1].split("\n  test-windows:\n")[0];
  assert.doesNotMatch(windows, /run: npm test|continue-on-error/);
  const steps = windows.split("\n      - ").filter((step) => step.includes("scripts/run-tests.js"));
  assert.equal(steps.length, 2);
  for (const step of steps) {
    assert.match(step, /ELECTRON_RUN_AS_NODE: '1'/);
    assert.match(step, /SHARD: \$\{\{ matrix\.shard \}\}/);
    assert.match(step, /& \$env:ORION_TEST_ELECTRON scripts\/run-tests\.js --lane \S+ "--test-shard=\$env:SHARD" \| Out-Host\n\s+if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/);
  }
  assert.match(steps[0], /if: matrix\.lane == 'main' \|\| matrix\.lane == 'process'/);
  assert.match(steps[0], /LANE: \$\{\{ matrix\.lane \}\}[\s\S]*--lane \$env:LANE/);
  assert.doesNotMatch(steps[0], /ProgramW6432:/);
  assert.match(steps[1], /if: matrix\.lane == 'powershell'[\s\S]*ProgramW6432: .*no-powershell-7[\s\S]*New-Item .* -Path \$env:ProgramW6432[\s\S]*--lane powershell/);
});

test("ci.yml: each desktop check runs once and failures upload separate screenshots", () => {
  const steps = read("ci.yml").split("\n      - ");
  for (const [lane, command] of [
    ["desktop", "test:desktop -- --os-focus"], ["setup", "test:desktop -- --setup --os-focus"],
    ["review", "test:desktop -- --review"], ["review", "test:desktop -- --events"], ["review", "test:a11y"],
    ["review", "design:review -- --check"], ["review", "test:desktop:kill"], ["review", "test:desktop:sign-ins"],
  ]) {
    const matches = steps.filter((step) => step.split("\n").some((line) => line.trim() === "run: npm run " + command));
    assert.equal(matches.length, 1, command);
    assert.ok(matches[0].includes("if: matrix.lane == '" + lane + "'"), command);
  }
  assert.match(read("ci.yml"), /if: failure\(\) && !matrix\.shard[\s\S]*name: desktop-smoke-screenshots-\$\{\{ matrix\.lane \}\}/);
});

test("the required Windows check runs after failure and only accepts an intentional skip", () => {
  const gate = read("ci.yml").split("\n  test-windows:\n")[1];
  assert.match(gate, /name: Tests and desktop smoke test \(windows-latest\)\n    needs: \[changes, windows\]/);
  assert.match(gate, /if: \$\{\{ always\(\) && !github\.event\.pull_request\.draft \}\}/);
  assert.match(gate, /SELECTION: \$\{\{ needs\.changes\.result \}\}/);
  assert.match(gate, /EXPECTED: \$\{\{ needs\.changes\.outputs\.windows == 'false' && 'skipped' \|\| 'success' \}\}/);
  assert.match(gate, /WINDOWS: \$\{\{ needs\.windows\.result \}\}/);
  assert.ok(gate.includes('[[ "$SELECTION" == success && "$WINDOWS" == "$EXPECTED" ]]'));
});

// electron.exe is a Windows GUI program: PowerShell starts one without waiting
// for it or reading its exit code unless its output is piped, so an unpiped
// test step passes after the first few tests (wave 8's first Windows run).
test("every workflow pipes electron.exe, so PowerShell waits for the tests and reads their exit code", () => {
  let steps = 0;
  for (const file of ["ci.yml", "nightly.yml", "release.yml"]) {
    for (const line of read(file).split("\n").filter((text) => /^\s*(run: '?)?& \$env:ORION_TEST_ELECTRON\b/.test(text))) {
      steps += 1;
      assert.match(line, /\| Out-Host'?$/, `${file}: ${line.trim()}`);
    }
  }
  assert.ok(steps >= 4, `found ${steps} electron.exe test steps`);
});

test("nightly.yml: three runs on each PowerShell edition, a verdict, and the flaky-tests issue", () => {
  const nightly = read("nightly.yml");
  assert.match(nightly, /schedule:\n\s+# .*\n\s+- cron: '17 8 \* \* \*'/);
  assert.match(nightly, /edition: \[powershell-7, powershell-5\.1\]\n\s+run: \[1, 2, 3\]/);
  assert.match(nightly, /scripts\/run-tests\.js @lane --report/);
  for (const command of ["npm run test:desktop -- --review", "npm run test:desktop -- --events", "npm run test:a11y", "npm run test:desktop:kill", "npm run test:desktop:sign-ins"]) {
    assert.ok(nightly.includes("run: " + command), command);
  }
  assert.match(nightly, /node scripts\/nightly-verdict\.js --reports reports --runs 3/);
  assert.match(nightly, /--title "Flaky tests \(nightly\)" --label flaky/);
  assert.match(nightly, /\npermissions:\n {2}contents: read\n/);
  // Only the verdict may write issues.
  assert.equal((nightly.match(/issues: write/g) ?? []).length, 1);
  assert.doesNotMatch(nightly, /pull_request|workflow_run|secrets\./);
  for (const [, action, comment] of nightly.matchAll(/uses:\s*(\S+)(.*)$/gm)) {
    assert.match(action, /^actions\/[a-z-]+@[0-9a-f]{40}$/, action);
    assert.match(comment, /^ # v\d+\.\d+\.\d+$/, action);
  }
});
