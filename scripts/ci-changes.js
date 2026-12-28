// Which CI suites a pull request runs (#803), from the files it changes:
//   linux       tests and builds, except for changes to the documentation's
//               Markdown alone, which check the manual and release notes
//               without npm ci. Markdown the app, the tests or the evals
//               read (skills, PROTOCOL.md, fixtures) runs them;
//   windows     the Windows jobs (tests on the desktop runtime's Node and the
//               desktop smoke tests): any change but documentation, artwork
//               and the website's static pages;
//   powershell  the Windows PowerShell 5.1 lane (npm test -- --lane
//               powershell): a change to what starts PowerShell (shell,
//               PowerShell, update, install and Windows admin code), to the
//               tests of the lane, or to how tests and CI run.
// The `windows-full` label, a run by hand and a change list that could not be
// read run all suites. The nightly runs everything (.github/workflows/nightly.yml).
//
//   node scripts/ci-changes.js --merge [--labels <a,b>]
// uses the merge checkout. For local checks,
//   node scripts/ci-changes.js --files <list> [--labels <a,b>]
// reads the changed paths, one a line, and writes linux=..., windows=... and
// powershell=... to stdout. GitHub also gets the selected Windows jobs.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { isEntryPoint } from "../src/entry-point.js";
import { POWERSHELL_LANE } from "../test/helpers/lanes.js";

export const FULL_LABEL = "windows-full";

// The Windows smoke tests exercise the gallery and the built demo, and the
// Windows installer tests use the scripts in site/public.
const WINDOWS_IRRELEVANT = [
  /\.md$/i, /^docs\//, /^design\/(?!review\.(?:html|js)$|sample-work\.js$)/,
  /^site\/(?!demo\/|public\/(?:demo\/|install\.))/,
];

// Markdown that is an input of the app, its tests or its evals, not documentation.
const MARKDOWN_INPUT = /^(?:src|test|eval|vendor)\//;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lanePattern = new RegExp(`^test/(?:${POWERSHELL_LANE.map(escape).join("|")})$`);

// What starts PowerShell or installs Gizmo, and what decides how the tests run.
const POWERSHELL_RELEVANT = [
  /\.ps[dm]?1$/i,
  /^src\/(?:constants|debug|file-move|notify)\.js$/,
  /^src\/(?:shell[a-z-]*|ps-session|powershell-[a-z-]+|script-check[a-z-]*|elevation|health|remote|hosts|host-facts|command-scripts|data-transfer|windows-[a-z-]+|launcher-executable|protected-store)\.js$/,
  /^src\/features\/(?:windows-[a-z-]+|elevation|remote-hosts|health|script-check|shell[a-z-]*)\.js$/,
  /^src\/update\//,
  /^src\/desktop\/launch\.js$/,
  /^scripts\/(?:install-|uninstall)/,
  /^site\/public\/install\./,
  lanePattern,
  /^test\/helpers\//,
  /^scripts\/(?:run-tests|test-report|ci-changes)\.js$/,
  /^\.github\/workflows\/(?:ci|nightly)\.yml$/,
  /^package(?:-lock)?\.json$/,
];

// { linux, windows, powershell } for the changed paths and the pull request's labels.
// files null: the list could not be read, so everything runs.
export function classifyChanges(files, labels = []) {
  if (!files?.length || labels.includes(FULL_LABEL)) return { linux: true, windows: true, powershell: true };
  const paths = files.map((file) => file.trim().replace(/\\/g, "/")).filter(Boolean);
  if (!paths.length) return { linux: true, windows: true, powershell: true };
  const powershell = paths.some((path) => POWERSHELL_RELEVANT.some((pattern) => pattern.test(path)));
  const windows = powershell || paths.some((path) => !WINDOWS_IRRELEVANT.some((pattern) => pattern.test(path)));
  const linux = windows || paths.some((path) => !path.endsWith(".md") || MARKDOWN_INPUT.test(path));
  return { linux, windows, powershell };
}

// Node splits each lane by file (--test-shard). Keep the process concurrency
// limit on each runner and give each focus-sensitive desktop run its own VM.
export function windowsJobs({ windows, powershell }) {
  if (!windows) return [];
  const shards = (lane, count) => Array.from({ length: count }, (_, i) => ({ lane, shard: `${i + 1}/${count}` }));
  return [
    ...shards("main", 2),
    ...shards("process", 3),
    ...(powershell ? shards("powershell", 2) : []),
    { lane: "desktop" }, { lane: "setup" }, { lane: "review" },
  ];
}

// The PR checkout has its merge commit and the base parent (fetch-depth: 2).
// Report both sides of renames, so moving a file out of a protected path
// still runs its tests. Missing, partial or ambiguous output runs both lanes.
export function mergeChanges(run = spawnSync) {
  const { status, stdout, error } = run("git", ["diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD", "--"],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  if (error || status !== 0 || !stdout?.endsWith("\0")) return null;
  const names = stdout.slice(0, -1).split("\0");
  return names.some((name) => !name || /[\r\n\ufffd]/.test(name)) ? null : names;
}

function argument(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function main(args) {
  const listFile = argument(args, "--files");
  let files = args.includes("--merge") ? mergeChanges() : null;
  if (listFile) {
    try { files = readFileSync(listFile, "utf8").split(/\r?\n/); } catch { files = null; }
  }
  const labels = (argument(args, "--labels") ?? "").split(",").map((label) => label.trim()).filter(Boolean);
  const result = classifyChanges(files, labels);
  const lines = `linux=${result.linux}\nwindows=${result.windows}\npowershell=${result.powershell}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines + `jobs=${JSON.stringify(windowsJobs(result))}\n`);
  process.stdout.write(lines);
}

if (isEntryPoint(import.meta.url)) main(process.argv.slice(2));
