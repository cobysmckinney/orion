// The GitHub release of a signed release folder (scripts/release-sign.js),
// for the release workflow (docs/github-releases-plan.md, 3.2 steps 6 and 8),
// through the gh command line and the workflow's own token.
//
//   node scripts/release-github.js draft --release <folder> [--deps <folder>] --target <commit>
//        --title <title> --body-file <file> [--repo <owner/name>]
//     uploads the assets SHA256SUMS lists to a draft release, and a new
//     dependencies archive to the draft deps-<fingerprint:12>-<recipe> release; then
//     checks GitHub holds each one with the right size and SHA-256. Refresh
//     a previous draft's target and notes only when all its assets belong
//     to the current release. Published releases never change.
//   node scripts/release-github.js publish --release <folder> [--repo <owner/name>]
//     publishes the deps release (when it is a draft), then the release:
//     stable as Latest, beta as a pre-release. A release a run already
//     published, holding these assets, is left as it is, so a re-run
//     goes on to record it (#987).
//   node scripts/release-github.js check --release <folder> [--repo <owner/name>]
//     every asset the envelope names answers at its public address, whole
//   node scripts/release-github.js discard --release <folder> [--repo <owner/name>]
//     deletes the run's draft releases (never a published one, never a tag)
//   node scripts/release-github.js body --channel <c> --version <v> [--since <commit>]
//     the release's body: scripts/release-notes.js body when this commit has
//     it, else the commit subjects since the channel's previous release
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { argument, isMain } from "./cli.js";
import { assetReference, assetUrl, RELEASE_ASSET_URL, RELEASE_REPOSITORY, validAssetName, validTag } from "../src/update/release-envelope.js";

const root = fileURLToPath(new URL("../", import.meta.url));

export function runGh(args, { input } = {}) {
  const result = spawnSync("gh", args, { encoding: "utf8", input, maxBuffer: 64_000_000 });
  if (result.error || result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(result.stderr || result.error?.message || "").trim()}`);
  return result.stdout;
}

// { name: sha256 } from a SHA256SUMS file.
export function readChecksums(text) {
  const sums = {};
  for (const line of String(text).split(/\r?\n/).filter(Boolean)) {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!match || !validAssetName(match[2])) throw new Error(`SHA256SUMS has a line that is not "<sha256>  <asset>": ${line}`);
    sums[match[2]] = match[1];
  }
  return sums;
}

// What a signed release folder uploads: [{ tag, name, path, size, sha256 }]
// for the release's own assets (SHA256SUMS and what it lists) and the new
// dependencies archives in deps (withDeps false: the release's own only).
export function plannedAssets(release, deps = null, { withDeps = true } = {}) {
  const unsigned = JSON.parse(readFileSync(join(release, "unsigned.json"), "utf8"));
  if (!validTag(unsigned.tag)) throw new Error(`${unsigned.tag} is not a release tag.`);
  const assets = [];
  const add = (tag, name, path) => {
    const bytes = readFileSync(path);
    assets.push({ tag, name, path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  };
  const sums = readChecksums(readFileSync(join(release, "SHA256SUMS"), "utf8"));
  for (const [name, hash] of Object.entries(sums)) {
    add(unsigned.tag, name, join(release, name));
    if (assets.at(-1).sha256 !== hash) throw new Error(`${name} does not match SHA256SUMS.`);
  }
  add(unsigned.tag, "SHA256SUMS", join(release, "SHA256SUMS"));
  if (unsigned.depsTag && withDeps) {
    if (!validTag(unsigned.depsTag) || !deps) throw new Error("The release built a dependencies archive: pass --deps <folder>.");
    for (const value of Object.values(unsigned.assets)) {
      const reference = assetReference(value, unsigned.tag);
      if (reference?.tag === unsigned.depsTag && existsSync(join(deps, reference.name))) add(unsigned.depsTag, reference.name, join(deps, reference.name));
    }
  }
  return { unsigned, assets };
}

// Every release: { id, tag, target, draft, prerelease, assets: [{ name, size, digest }] }.
// GitHub leaves drafts out, without an error, for a token that cannot write contents.
export function listReleases({ repo = RELEASE_REPOSITORY, gh = runGh } = {}) {
  const lines = gh(["api", "--paginate", `repos/${repo}/releases?per_page=100`, "--jq",
    ".[] | {id, tag: .tag_name, target: .target_commitish, draft, prerelease, assets: [.assets[] | {name, size, digest}]}"]);
  return lines.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

// The release of a tag, drafts included, or null.
export const findRelease = (tag, options) => listReleases(options).find((release) => release.tag === tag) ?? null;

// Problems with what GitHub holds for these assets of one release.
export function compareAssets(planned, release) {
  const problems = [];
  for (const asset of planned) {
    const held = release?.assets?.find((item) => item.name === asset.name);
    if (!held) { problems.push(`${asset.tag}/${asset.name} is missing`); continue; }
    if (held.size !== asset.size) problems.push(`${asset.tag}/${asset.name} is ${held.size} bytes, not ${asset.size}`);
    if (held.digest && held.digest !== `sha256:${asset.sha256}`) problems.push(`${asset.tag}/${asset.name} has digest ${held.digest}, not sha256:${asset.sha256}`);
  }
  return problems;
}

const byTag = (assets) => Map.groupBy(assets, (asset) => asset.tag);

function checkTarget(target, unsigned) {
  if (!/^[0-9a-f]{40}$/.test(target ?? "")) throw new Error("--target must be the full commit.");
  if (!target.startsWith(unsigned.manifest.commit)) throw new Error(`The target of ${unsigned.tag} does not match its manifest commit.`);
}

// A dependency release can serve multiple builds. A product release
// should contain exactly the assets of one build.
function checkDraft(draft, list, unsigned) {
  const names = new Set(list.map(asset => asset.name));
  const extra = draft.assets.find(asset => !names.has(asset.name));
  if (extra) throw new Error(`The draft ${unsigned.tag} contains an unexpected asset (${extra.name}). Review the draft before retrying.`);
}

export function draftRelease({ release, deps = null, target, title, bodyFile, repo = RELEASE_REPOSITORY, gh = runGh, log = console.log }) {
  const { unsigned, assets } = plannedAssets(release, deps);
  checkTarget(target, unsigned);
  for (const [tag, list] of byTag(assets)) {
    const existing = findRelease(tag, { repo, gh });
    const isDeps = tag !== unsigned.tag;
    if (existing && !existing.draft) {
      // A published deps release is reused when it already holds these files.
      const problems = compareAssets(list, existing);
      if (isDeps && !problems.length) { log(`${tag} is published and holds ${list.length} matching assets.`); continue; }
      throw new Error(`${tag} is already published, and published releases never change: ${problems.join("; ") || "pick another tag"}.`);
    }
    if (existing && !isDeps) {
      checkDraft(existing, list, unsigned);
      gh(["release", "edit", tag, "--repo", repo, "--draft", "--target", target, "--title", title, "--notes-file", bodyFile,
        unsigned.channel === "beta" ? "--prerelease" : "--prerelease=false"]);
    }
    if (!existing) {
      const kind = isDeps || unsigned.channel === "beta" ? ["--prerelease"] : [];
      const notes = isDeps ? ["--notes", `Dependency files only for Gizmo releases with lockfile fingerprint ${unsigned.manifest.modules.fingerprint}.`]
        : ["--notes-file", bodyFile];
      gh(["release", "create", tag, "--repo", repo, "--draft", "--target", target, "--title", isDeps ? `Dependencies ${tag}` : title, ...notes, ...kind]);
    }
    gh(["release", "upload", tag, "--repo", repo, "--clobber", ...list.map((asset) => asset.path)]);
    const held = findRelease(tag, { repo, gh });
    const problems = compareAssets(list, held);
    if (problems.length) throw new Error(`The draft ${tag} does not hold what was uploaded: ${problems.join("; ")}.`);
    if (!isDeps) {
      checkTarget(held.target, unsigned);
      checkDraft(held, list, unsigned);
    }
    log(`Draft ${tag}: ${list.length} assets uploaded and checked.`);
  }
  return { tag: unsigned.tag, depsTag: unsigned.depsTag ?? null };
}

export function publishRelease({ release, repo = RELEASE_REPOSITORY, gh = runGh, log = console.log }) {
  const { unsigned, assets } = plannedAssets(release, null, { withDeps: false });
  const existing = findRelease(unsigned.tag, { repo, gh });
  if (!existing) throw new Error(`${unsigned.tag} is not a draft release.`);
  const problems = compareAssets(assets, existing);
  if (existing.prerelease !== (unsigned.channel !== "stable")) problems.push(`it is ${existing.prerelease ? "" : "not "}a pre-release`);
  if (!existing.draft) {
    // Published by an earlier attempt of this run, whose later steps failed:
    // done, when it is this release (#987).
    if (problems.length) throw new Error(`${unsigned.tag} is already published, and not as this release: ${problems.join("; ")}.`);
    log(`${unsigned.tag} is already published and holds this release's assets.`);
    return;
  }
  checkTarget(existing.target, unsigned);
  checkDraft(existing, assets, unsigned);
  // The candidate tests may run long after upload. Check both drafts before
  // making either one public, including dependencies reused from older runs.
  const modules = Object.values(unsigned.manifest.modules?.builds ?? {}).map(build => {
    const reference = assetReference(unsigned.assets[build.file], unsigned.tag);
    if (!reference) throw new Error(`Missing release asset for ${build.file}.`);
    return { ...reference, size: build.size, sha256: build.sha256 };
  });
  let publishDeps = false;
  for (const [tag, list] of byTag(modules)) {
    const held = findRelease(tag, { repo, gh });
    problems.push(...compareAssets(list, held));
    if (held?.draft && tag !== unsigned.depsTag) problems.push(`${tag} is not published`);
    if (held?.draft && tag === unsigned.depsTag) publishDeps = true;
  }
  if (problems.length) throw new Error(`Cannot publish ${unsigned.tag}: ${problems.join("; ")}.`);
  if (publishDeps) {
    gh(["release", "edit", unsigned.depsTag, "--repo", repo, "--draft=false", "--prerelease", "--latest=false"]);
    log(`Published ${unsigned.depsTag}.`);
  }
  const kind = unsigned.channel === "stable" ? ["--latest"] : ["--prerelease", "--latest=false"];
  gh(["release", "edit", unsigned.tag, "--repo", repo, "--draft=false", ...kind]);
  log(`Published ${unsigned.tag}.`);
}

// A dry run also reaches cleanup after an upload failure. Never delete a
// draft for a different commit, one with other assets or a published release.
export function discardRelease({ release, repo = RELEASE_REPOSITORY, gh = runGh, log = console.log }) {
  const { unsigned, assets } = plannedAssets(release, join(release, "..", "deps"));
  for (const [tag, list] of byTag(assets)) {
    const existing = findRelease(tag, { repo, gh });
    if (!existing) continue;
    if (!existing.draft) { log(`${tag} is published; left as it is.`); continue; }
    const names = new Set(list.map(asset => asset.name));
    if (!existing.target?.startsWith(unsigned.manifest.commit) || existing.assets.some(asset => !names.has(asset.name)) ||
        compareAssets(list, existing).length) {
      log(`The draft ${tag} does not match this run. Left it in place for inspection.`);
      continue;
    }
    gh(["release", "delete", tag, "--repo", repo, "--yes"]);
    log(`Deleted the draft ${tag}.`);
  }
}

const headRequest = (url) => fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(60_000) });

// Every archive the envelope names answers at its public address with its size.
export async function checkPublished({ release, head = headRequest, assetBase = RELEASE_ASSET_URL }) {
  const unsigned = JSON.parse(readFileSync(join(release, "unsigned.json"), "utf8"));
  const { manifest } = unsigned;
  const problems = [];
  for (const file of [manifest.source, ...Object.values(manifest.modules?.builds ?? {})]) {
    const reference = assetReference(unsigned.assets[file.file], unsigned.tag);
    const url = assetUrl(reference.tag, reference.name, assetBase);
    const response = await head(url);
    const length = response.headers.get("content-length");
    if (!response.ok || Number(length) !== file.size) problems.push(`${url}: HTTP ${response.status}, ${length ?? "no"} bytes, expected ${file.size}`);
  }
  if (problems.length) throw new Error(`Published assets are not whole: ${problems.join("; ")}.`);
}

// The GitHub release's body. notesBody(): scripts/release-notes.js's body
// when this commit has it (#873), else null.
export function releaseBody({ channel, version, since = null, git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim(),
  notesBody = defaultNotesBody }) {
  const body = notesBody({ channel, version, since });
  if (body) return body;
  const range = since && spawnSync("git", ["merge-base", "--is-ancestor", since, "HEAD"], { cwd: root }).status === 0 ? `${since}..HEAD` : "-1";
  const subjects = git("log", "--no-merges", "--format=%s", ...(range === "-1" ? ["-1", "HEAD"] : [range])).split("\n").filter(Boolean);
  return `${subjects.map((subject) => `- ${subject}`).join("\n")}\n`;
}

function defaultNotesBody({ channel, version, since }) {
  const script = join(root, "scripts", "release-notes.js");
  if (!existsSync(script)) return null;
  const result = spawnSync(process.execPath, [script, "body", "--channel", channel, "--version", version, ...(since ? ["--since", since] : [])],
    { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`scripts/release-notes.js body failed: ${result.stderr.trim()}`);
  return result.stdout;
}

async function main(argv = process.argv.slice(2)) {
  const [command] = argv;
  const repo = argument(argv, "--repo") || RELEASE_REPOSITORY;
  const release = argument(argv, "--release");
  if (command === "body") {
    process.stdout.write(releaseBody({ channel: argument(argv, "--channel"), version: argument(argv, "--version"), since: argument(argv, "--since") || null }));
    return;
  }
  if (!release) throw new Error("Usage: node scripts/release-github.js draft|publish|check|discard --release <folder> ... | body --channel <c> --version <v>");
  if (command === "draft") {
    draftRelease({ release, deps: argument(argv, "--deps"), target: argument(argv, "--target"), title: argument(argv, "--title"),
      bodyFile: argument(argv, "--body-file"), repo });
  } else if (command === "publish") publishRelease({ release, repo });
  else if (command === "discard") discardRelease({ release, repo });
  else if (command === "check") await checkPublished({ release });
  else throw new Error(`Unknown command ${command}.`);
}

if (isMain(import.meta.url)) {
  main().catch((error) => { console.error(`release-github: ${error.message}`); process.exitCode = 1; });
}
