// Updates from the release server (HTTPS): check a channel's signed
// manifest, stage the release side by side under <install>/versions (its
// source archive, unpacked and checked file by file; a release published
// before the archive comes file by file, copying unchanged files from
// releases already on disk), prepare its dependencies and desktop runtime,
// then make it the channel's release. The launcher (src/main.js) starts it on
// the next launch; running copies are never modified. See src/update/versions.js.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { copyFile, readdir } from "node:fs/promises";
import { removeTree as removeTreeAsync, removeTreeSync } from "../core/remove-tree.js";
import { basename, dirname, join, resolve } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { removeUnusedFiles, removeUnusedModules, trimOcrDistribution, trimPdfDistribution } from "./unused-modules.js";
import { elevatedPowerShellHost, powerShellChildEnv, windowsSystemTool } from "../windows-system.js";
import { asNodeEnvironment } from "../launcher-executable.js";
import { pause } from "../core/wait.js";
import { recordDiagnostic } from "../diagnostics.js";
import { renameWithRetry } from "../store-file.js";
import { downloadBuffer, retrieve as transportRetrieve } from "./transport.js";
import { verifyRelease, MAX_SIGNATURE_CHARS } from "./signing.js";
import { currentRelease, isExpired, isNewer, parseChannelManifest, sameCommit, MAX_CHANNEL_MANIFEST_BYTES } from "./release.js";
import { readEnvelope, updateSources, MAX_ENVELOPE_BYTES } from "./release-envelope.js";
import { outranksAcrossChannels, preferredRelease } from "./version-scheme.js";
import { CHANNELS, channelCommit, COMPLETE_MARKER, isCompleteVersion, isPlainDirectory, readActive, runningCommits, validCommit, versionPath, versionsDir, writeActive } from "./versions.js";
import { readEnv } from "../env-names.js";
import { launcherNodeVersion, releaseNodeHold } from "../node-floor.js";

// The format-2 release tree on the Gizmo website (channels/, source/,
// objects/, modules/, models/). Releases are read first from the format-3
// envelopes beside it, with their files on GitHub Releases, and from this
// tree when there is none (updateSources, src/update/release-envelope.js).
// ORION_UPDATE_URL (or EDITH_UPDATE_URL) overrides it (https:// or http://),
// and every other address with it.
export const DEFAULT_UPDATE_URL = "https://agent.ascii.computer/content/";
export const UPDATES_DIR = join(CONFIG_DIR, "updates");
export const LAST_UPDATE_PATH = join(UPDATES_DIR, "last-update.json");
const DOWNLOAD_CONCURRENCY = 6;
const EMPTY_SHA256 = createHash("sha256").digest("hex");

export function updateBaseUrl(env = process.env) {
  const url = readEnv(env, "UPDATE_URL")?.trim() || DEFAULT_UPDATE_URL;
  return url.endsWith("/") ? url : `${url}/`;
}

// Why this copy cannot install updates itself, or null. install: the
// install folder's own release (currentRelease of the install root).
export function installBlocker(install, env = process.env) {
  if (install.checkout) return "This copy is a git checkout. Update it with git pull instead.";
  if (!readEnv(env, "NODE")) return "Start Gizmo from its shortcut to install updates.";
  return null;
}

export function hashFile(path, { signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const hash = createHash("sha256");
    let size = 0;
    // 8 MiB chunks: the default 64 KiB makes a 158 MB file take many seconds.
    // Settled once the file is closed, not at its end: on Windows a file still
    // open when the caller removes it stays in its folder until it closes.
    let ended = false, failure = null;
    createReadStream(path, { highWaterMark: 8 << 20, signal }).on("data", (chunk) => { hash.update(chunk); size += chunk.length; })
      .once("end", () => { ended = true; })
      .once("error", error => { failure = error; })
      .once("close", () => {
        if (signal?.aborted) reject(signal.reason);
        else if (failure || !ended) reject(failure ?? new Error(`${path} was closed before it was read whole.`));
        else resolve({ size, sha256: hash.digest("hex") });
      });
  });
}

// Streams the file through `retrieve`, hashing as it arrives.
async function streamToFile(url, partial, manifest, { retrieve, onProgress, signal }) {
  const hash = createHash("sha256");
  const output = openSync(partial, "w", 0o600);
  let received = 0;
  try {
    await retrieve(url, (chunk) => {
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) offset += writeSync(output, chunk, offset);
      received += chunk.length;
      onProgress({ phase: "downloading", received, total: manifest.size });
    }, { maxBytes: manifest.size, signal });
  } finally { closeSync(output); }
  return { size: received, sha256: hash.digest("hex") };
}

// Downloads manifest.file (relative to baseUrl, or manifest.url when a
// format-3 manifest gave the file's release asset) to path, checking its size
// and SHA-256 against the signed manifest before it is kept.
// downloadFile(url, path, options), when given (curl.exe on Windows), writes
// the file itself; it is hashed after. Its options carry the expected size
// (maxBytes) and sha256, so the update task can take the file from its inbox
// (src/update/update-inbox.js). mismatch: the error for a bad file.
export async function downloadRelease(manifest, path, { baseUrl = updateBaseUrl(), retrieve = transportRetrieve, downloadFile = null,
  onProgress = () => {}, signal, mismatch = "The downloaded release did not match its signed checksum, so it was discarded. Try again." } = {}) {
  signal?.throwIfAborted();
  const partial = `${path}.part`;
  const url = manifest.url ?? `${baseUrl}${manifest.file}`;
  let result;
  try {
    if (downloadFile) {
      await downloadFile(url, partial, { maxBytes: manifest.size, sha256: manifest.sha256, signal,
        onProgress: ({ received }) => onProgress({ phase: "downloading", received, total: manifest.size }) });
      result = await hashFile(partial, { signal });
    } else {
      result = await streamToFile(url, partial, manifest, { retrieve, onProgress, signal });
    }
    signal?.throwIfAborted();
    if (result.size !== manifest.size || result.sha256 !== manifest.sha256) throw new Error(mismatch);
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

const TREE_RETRIES = { maxRetries: 5, retryDelay: 200 };
const unpacked = (result) => !result.error && result.status === 0;
const unpackFailure = (result) => (result.error?.message || result.stderr || result.output || result.signal || `exit ${result.status}`).trim();

// The same tools and limits for the synchronous release scripts and the
// background updater. Look up PowerShell only if tar.exe couldn't do it.
function zipTools(archive, destination, { env = process.env, platform = process.platform, exists = existsSync, runtime = false }) {
  mkdirSync(destination, { recursive: true });
  const windows = platform === "win32";
  const options = { encoding: "utf8", windowsHide: true, timeout: runtime ? 300_000 : 600_000, maxBuffer: runtime ? 1_000_000 : 4_000_000 };
  // From System32 as Windows reports it, never %SystemRoot%: this runs elevated (#940).
  const path = windows && windowsSystemTool("tar.exe");
  const tar = path && exists(path) ? [path, ["-xf", archive, "-C", destination], options] : null;
  // The runtime has its own folder. Dependencies unpack beside the checked
  // release, which a failed tar must never take with it (#630).
  const clearAfterTar = tar && (runtime || readdirSync(destination).length === 0);
  function fallback() {
    if (!windows) return ["unzip", ["-q", "-o", archive, "-d", destination], options];
    // PowerShell 7 under the Program Files Windows names, even elevated (#945).
    const host = elevatedPowerShellHost(exists);
    return [host.path, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:ORION_ZIP -DestinationPath $env:ORION_DEST -Force"],
    { ...options, env: powerShellChildEnv(host, { ...env, ORION_ZIP: archive, ORION_DEST: destination }) }];
  }
  function finish(result, tarResult) {
    if (unpacked(result)) return windows ? "Expand-Archive" : "unzip";
    if (!windows) throw new Error(`Could not unpack ${basename(archive)}: ${unpackFailure(result)}`);
    const tarFailure = tarResult ? `tar.exe: ${unpackFailure(tarResult)}` : "tar.exe is not available";
    throw new Error(`Could not unpack ${runtime ? "the desktop runtime" : basename(archive)} (${tarFailure}; Expand-Archive: ${unpackFailure(result)}).`);
  }
  return { tar, clearAfterTar, fallback, finish };
}

// Release scripts use the extracted files immediately, before returning to the event loop.
export function extractZip(archive, destination, { run = spawnSync, ...options } = {}) {
  const tools = zipTools(archive, destination, options);
  const tar = tools.tar && run(...tools.tar);
  if (tar && unpacked(tar)) return "tar";
  if (tools.clearAfterTar) {
    removeTreeSync(destination, TREE_RETRIES);
    mkdirSync(destination, { recursive: true });
  }
  return tools.finish(run(...tools.fallback()), tar);
}

// An abort stops the extractor and waits for close before the caller
// removes the archive, the staging folder or its lock. Never retry an abort.
export async function extractZipAsync(archive, destination, { run = spawn, signal, ...options } = {}) {
  signal?.throwIfAborted();
  const tools = zipTools(archive, destination, options);
  const execute = async ([command, args, settings]) => {
    signal?.throwIfAborted();
    const result = await runQuietly(command, args, { ...settings, signal, killSignal: "SIGKILL", stdio: ["ignore", "ignore", "pipe"] }, run)
      .catch(error => ({ error }));
    signal?.throwIfAborted();
    return result;
  };
  const tar = tools.tar && await execute(tools.tar);
  if (tar && unpacked(tar)) return "tar";
  if (tools.clearAfterTar) {
    await removeTreeAsync(destination, TREE_RETRIES);
    signal?.throwIfAborted();
    mkdirSync(destination, { recursive: true });
  }
  return tools.finish(await execute(tools.fallback()), tar);
}

// The lockfile's dependencies, without Gizmo's own version, so a version
// bump alone does not change which node_modules a release uses.
export function lockFingerprint(path) {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  try {
    const lock = JSON.parse(text);
    delete lock.version;
    if (lock.packages?.[""]) delete lock.packages[""].version;
    return createHash("sha256").update(JSON.stringify(lock)).digest("hex");
  } catch { return createHash("sha256").update(text).digest("hex"); }
}

const CHILD_OUTPUT_CHARS = 20_000;
const NPM_ERROR_LINES = 12;

// Runs a program without blocking (a progress line keeps redrawing).
// Resolves with the exit code (null when it could not start or was stopped),
// any error or signal, and the end of what it wrote.
function runQuietly(command, args, options, run = spawn) {
  return new Promise((done) => {
    let error = null, output = "";
    const keep = (chunk) => { output = `${output}${chunk}`.slice(-CHILD_OUTPUT_CHARS); };
    const child = run(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...options });
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    // spawn's AbortError can arrive while the child still has files open.
    child.once("error", (failure) => { error = failure; });
    child.once("close", (status, signal) => done({ status: error ? null : status, signal, error, output }));
  });
}

// npm ci in directory (package.json and package-lock.json only). Needs
// registry access; used only when no prebuilt node_modules fits.
export async function installModules(directory, node, run = spawn) {
  // Windows keeps npm beside node.exe; Linux and macOS keep it under ../lib.
  const npm = node && [join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")].find((candidate) => existsSync(candidate));
  if (!npm) throw new Error("npm was not found next to Node.js, so the dependencies could not be installed.");
  // The desktop runtime (Windows) runs npm as Node; it has no npm of its own, so npm comes from a Node.js beside it, if any.
  const result = await runQuietly(node, [npm, "ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: directory, timeout: 900_000, env: asNodeEnvironment(node) }, run);
  if (result.status === 0) {
    const modules = join(directory, "node_modules");
    removeUnusedModules(modules);
    trimPdfDistribution(modules);
    trimOcrDistribution(modules);
    removeUnusedFiles(modules);
    return;
  }
  // npm's own last lines say why (no registry access, a proxy, a full disk).
  const reason = (result.error?.message || result.output).trim().split(/\r?\n/).slice(-NPM_ERROR_LINES).join("\n");
  throw new Error(`npm ci failed, so nothing was installed. This computer needs access to the npm registry (or your proxy or mirror).${reason ? `\n${reason}` : ""}`);
}

// --- Checking ---------------------------------------------------------------

// How long to wait before reading a manifest and its signature again when
// they did not match: a publish replaces the two files one after the other.
export const SIGNATURE_RETRY_MS = 3_000;

// The file at url when its signature (url.sig) verifies. A pair that does
// not match is read once more, after retryMs, before it is refused.
async function downloadSigned(url, { download, maxBytes, publicKeys, signal, retryMs = SIGNATURE_RETRY_MS }) {
  for (let attempt = 1; ; attempt++) {
    const bytes = await download(url, { maxBytes, signal });
    const signature = await download(`${url}.sig`, { maxBytes: MAX_SIGNATURE_CHARS, signal });
    if (verifyRelease(bytes, signature.toString("utf8"), publicKeys)) return bytes;
    if (attempt >= 2) {
      throw new Error("The release on the update server is not signed by the Gizmo release key, so it was not used. Ask whoever publishes Gizmo to republish it.");
    }
    await pause(retryMs, signal);
  }
}

// The channel's format-3 envelope (releases/<channel>.json), its signature
// checked: the release, with an address on each file it downloads. Rejects
// with error.notFound when there is none.
async function envelopeManifest(channel, { sources, download, publicKeys, signal }) {
  const bytes = await download(`${sources.releases}${channel}.json`, { maxBytes: MAX_ENVELOPE_BYTES, signal });
  return readEnvelope(bytes, channel, { publicKeys, assetBase: sources.assets });
}

// The channel's format-2 manifest (channels/<channel>.json and its .sig).
async function contentManifest(channel, { sources, download, publicKeys, signal, signatureRetryMs }) {
  const bytes = await downloadSigned(`${sources.content}channels/${channel}.json`, { download, maxBytes: MAX_CHANNEL_MANIFEST_BYTES, publicKeys, signal,
    ...(signatureRetryMs === undefined ? {} : { retryMs: signatureRetryMs }) });
  return parseChannelManifest(bytes, channel);
}

// One channel's newest release, or null if the server has no manifest for
// the channel: its format-3 envelope, else (while releases move to GitHub,
// until 27.2) its format-2 manifest. Throws when it has expired
// (error.expired), is malformed or is not signed. Only channel manifests are
// read: they expire, so a server cannot keep serving an old release forever.
export async function channelManifest(channel, { baseUrl = updateBaseUrl(), download = downloadBuffer, publicKeys, signal, now = Date.now(), signatureRetryMs } = {}) {
  const options = { sources: updateSources(baseUrl), download, publicKeys, signal, signatureRetryMs };
  let manifest;
  try { manifest = await envelopeManifest(channel, options); }
  catch (error) {
    if (!error.notFound) throw error;
    try { manifest = await contentManifest(channel, options); }
    catch (fallbackError) {
      if (fallbackError.notFound) return null;
      throw fallbackError;
    }
  }
  if (isExpired(manifest, now)) {
    throw Object.assign(new Error(`The ${channel} release information on the update server expired on ${manifest.expires.slice(0, 10)}, so it was not used. Ask whoever publishes Gizmo to republish it.`), { expired: true });
  }
  return manifest;
}

const releasedAt = (manifest) => Date.parse(manifest?.releasedAt ?? "") || 0;

// Beta reads two manifests, so one that is missing or has expired leaves the
// other: a channel nothing was published to for a while does not stop the
// other channel's releases. An expired manifest is never the answer itself.
async function publishedReleases(channel, options) {
  const unpublished = () => new Error(`No Gizmo release has been published at ${options.baseUrl ?? updateBaseUrl()} yet.`);
  if (channel !== "beta") {
    const stable = await channelManifest("stable", options);
    if (!stable) throw unpublished();
    return { stable, beta: null };
  }
  const expired = {};
  const usable = async (name) => {
    try { return await channelManifest(name, options); }
    catch (error) {
      if (!error.expired) throw error;
      expired[name] = error;
      return null;
    }
  };
  const stable = await usable("stable");
  const beta = await usable("beta");
  if (!stable && !beta) throw expired.beta ?? expired.stable ?? unpublished();
  return { stable, beta };
}

// A new installation follows the preferred release across its channels.
export async function latestForChannel(channel, options = {}) {
  const { stable, beta } = await publishedReleases(channel, options);
  return preferredRelease(stable, beta);
}

function updateTarget(stable, beta, installed) {
  const preferred = preferredRelease(stable, beta);
  // Do not roll back only to reinstall the very same commit from beta.
  if (sameCommit(preferred.commit, installed.commit)) return preferred;
  // A promoted stable build can outrank both live releases after a stable
  // rollback. Apply that rollback first. Otherwise the older beta is refused
  // on every check, or discarded during activation in favour of stale stable.
  if (installed.channel === "stable" && stable && beta && isNewer(stable, installed) &&
      preferredRelease(installed, beta) === installed) return stable;
  return preferred;
}

// Whether a copy running installed should take latest: a later published
// release of another commit (isNewer, as every copy decides inside a
// channel, so a rollback reaches it), or another channel's release that
// outranks it by version (a beta copy that ran a stable fix goes back to
// beta's higher version).
export function isUpdate(latest, installed) {
  return isNewer(latest, installed) || (!sameCommit(latest.commit, installed.commit) && outranksAcrossChannels(latest, installed));
}

// The folder a channel runs from: its complete release, else the install
// folder's own copy.
export function channelRoot(root, channel, active = readActive(root, { forUpdate: true })) {
  const commit = channelCommit(active, channel);
  const directory = commit ? versionPath(root, commit) : null;
  return directory && isCompleteVersion(directory) ? directory : resolve(root);
}

// { latest, installed, available, held } for a channel of the install at
// root. held: why a requested release is not staged, else null (available is
// then false): it needs a newer Node.js than the one that starts Gizmo
// here (#833). options.nodeVersion: that Node.js (default
// launcherNodeVersion; null when not known, which holds nothing).
export async function checkChannel(root, channel, options = {}) {
  const { stable, beta } = await publishedReleases(channel, options);
  const installed = currentRelease(channelRoot(root, channel));
  const latest = updateTarget(stable, beta, installed);
  // On a fresh beta install even Stable resolves to the beta at the root.
  // Use the resolved release, not the saved channel (the desktop selects
  // before checking, setup afterwards). Stable may have been published first.
  const needsRelease = (channel === "stable" && installed.channel === "beta") || isUpdate(latest, installed);
  const nodeVersion = "nodeVersion" in options ? options.nodeVersion : launcherNodeVersion({ env: options.env ?? process.env });
  const held = needsRelease ? releaseNodeHold(latest, nodeVersion) : null;
  return { latest, installed, available: needsRelease && !held, held };
}

// --- Staging ----------------------------------------------------------------

const modulesRoot = (root) => join(versionsDir(root), "modules");

function isLink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

// Removes a staged or old release. Its node_modules is a link to a shared
// set: removeTreeSync removes the link itself, never the shared files.
export function removeTree(directory) {
  removeTreeSync(directory, TREE_RETRIES);
}

function linkDirectory(target, path) {
  if (isLink(path)) unlinkSync(path);
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

// Copies a file from a release already on disk when one has the same path
// and content. A source of the right size but other content (a version
// number changed in place) is passed over before anything is copied: a
// copy removed again can stay pending deletion on Windows while another
// program (an antivirus scan) holds it, and the next copy to that name then
// fails (EPERM, seen with the desktop runtime's Node). The copy is verified
// too, not only the source.
async function copyFromLocal(file, trees, destination, signal) {
  for (const tree of trees) {
    signal?.throwIfAborted();
    const source = join(tree, ...file.path.split("/"));
    try { if (!statSync(source).isFile() || statSync(source).size !== file.size) continue; } catch { continue; }
    try { if ((await hashFile(source, { signal })).sha256 !== file.sha256) continue; }
    catch { signal?.throwIfAborted(); continue; }
    await copyFile(source, destination);
    if ((await hashFile(destination, { signal })).sha256 === file.sha256) return true;
    rmSync(destination, { force: true });
    return false;
  }
  return false;
}

// Runs work(item, signal) over items, `limit` at a time. When one fails the
// others are cancelled, and its error is thrown only once every worker has
// ended: nothing is still downloading into staging when the caller removes
// it and gives up the staging lock.
async function inParallel(items, limit, signal, work) {
  const stop = new AbortController();
  const either = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let next = 0, failure = null;
  const worker = async () => {
    while (next < items.length && !either.aborted) {
      try { await work(items[next++], either); }
      catch (error) {
        failure ??= { error };
        stop.abort(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  signal?.throwIfAborted();
}

// Writes every listed file into staging: from a release on disk when it is
// unchanged, else from objects/<sha256> on the server. Returns counts.
async function gatherFiles(manifest, staging, { trees, baseUrl, retrieve, downloadFile, onProgress, signal }) {
  const missing = [];
  let copied = 0;
  for (const file of manifest.files) {
    signal?.throwIfAborted();
    const destination = join(staging, ...file.path.split("/"));
    mkdirSync(dirname(destination), { recursive: true });
    if (file.size === 0 && file.sha256 === EMPTY_SHA256) { writeFileSync(destination, ""); continue; }
    if (await copyFromLocal(file, trees, destination, signal)) copied++;
    else missing.push({ ...file, destination });
  }
  // One download per distinct content; duplicates are copied from it.
  const bySha = new Map();
  for (const file of missing) bySha.set(file.sha256, [...(bySha.get(file.sha256) ?? []), file]);
  const unique = [...bySha.values()];
  const total = unique.reduce((sum, [file]) => sum + file.size, 0);
  const progress = new Map();
  const report = () => onProgress({ phase: "downloading", received: [...progress.values()].reduce((sum, value) => sum + value, 0), total });
  report();
  await inParallel(unique, DOWNLOAD_CONCURRENCY, signal, async ([first, ...duplicates], stopSignal) => {
    await downloadRelease({ file: `objects/${first.sha256}`, size: first.size, sha256: first.sha256 }, first.destination, {
      baseUrl, retrieve, downloadFile, signal: stopSignal, onProgress: ({ received }) => { progress.set(first.sha256, received); report(); },
      mismatch: `A downloaded file (${first.path}) did not match its signed checksum, so nothing was installed. Try again.`,
    });
    progress.set(first.sha256, first.size);
    report();
    for (const duplicate of duplicates) {
      stopSignal.throwIfAborted();
      await copyFile(first.destination, duplicate.destination);
    }
  });
  return { copied, downloaded: unique.length, bytes: total };
}

// Throws unless directory holds exactly the listed files (no more, no fewer,
// nothing but regular files and folders), each with its signed size and SHA-256.
export async function checkReleaseTree(directory, files, { signal } = {}) {
  const wrong = (why) => new Error(`The downloaded release ${why}, so nothing was installed. Try again.`);
  const listed = new Map(files.map((file) => [file.path, file]));
  const found = [];
  const walk = async (folder, prefix) => {
    signal?.throwIfAborted();
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(folder, entry.name), path);
      else if (entry.isFile()) found.push(path);
      else throw wrong(`holds ${path}, which is not a plain file`);
    }
  };
  await walk(directory, "");
  signal?.throwIfAborted();
  for (const path of found) {
    signal?.throwIfAborted();
    const file = listed.get(path);
    if (!file) throw wrong(`holds ${path}, which its signed manifest does not list`);
    listed.delete(path);
    const actual = await hashFile(join(directory, ...path.split("/")), { signal });
    if (actual.size !== file.size || actual.sha256 !== file.sha256) throw wrong(`file ${path} did not match its signed checksum`);
  }
  if (listed.size) throw wrong(`is missing ${[...listed.keys()][0]}`);
}

// Every file of the release from its source archive: one download checked
// against the signed size and SHA-256, unpacked into staging, then the
// unpacked tree checked against the signed file list. sourceArchive: the
// archive already on disk (the installer downloaded it to run this code);
// it is checked again here and left where it is.
async function unpackSource(manifest, staging, { sourceArchive, baseUrl, retrieve, downloadFile, onProgress, signal, extract }) {
  const local = sourceArchive ? await hashFile(sourceArchive, { signal }).catch(() => null) : null;
  signal?.throwIfAborted();
  const reuse = local?.size === manifest.source.size && local?.sha256 === manifest.source.sha256;
  const archive = reuse ? sourceArchive : `${staging}.zip`;
  try {
    if (!reuse) {
      await downloadRelease(manifest.source, archive, { baseUrl, retrieve, downloadFile, onProgress, signal,
        mismatch: "The downloaded release did not match its signed checksum, so nothing was installed. Try again." });
    }
    signal?.throwIfAborted();
    onProgress({ phase: "unpacking" });
    signal?.throwIfAborted();
    await extract(archive, staging, { signal });
    signal?.throwIfAborted();
  } finally { if (!reuse) rmSync(archive, { force: true }); }
  await checkReleaseTree(staging, manifest.files, { signal });
  return { copied: 0, downloaded: reuse ? 0 : 1, bytes: reuse ? 0 : manifest.source.size };
}

// Writes every file of the release into staging (an empty folder), each
// checked against the signed manifest: its source archive, or for a release
// published before the archive, file by file (copying unchanged files from
// `trees`). Returns { copied, downloaded, bytes }.
export async function writeReleaseFiles(manifest, staging, { trees = [], sourceArchive = null, baseUrl = updateBaseUrl(), retrieve = transportRetrieve,
  downloadFile = null, onProgress = () => {}, signal, extract = extractZipAsync } = {}) {
  const common = { baseUrl, retrieve, downloadFile, onProgress, signal, extract };
  return manifest.source ? unpackSource(manifest, staging, { ...common, sourceArchive }) : gatherFiles(manifest, staging, { ...common, trees });
}

// node_modules in folder (which holds the release's package.json and
// package-lock.json): the release's prebuilt archive for this platform when
// it was built from this lockfile (fingerprint), else npm ci. Returns
// "prebuilt" or "npm".
export async function addModules(manifest, fingerprint, folder, { baseUrl = updateBaseUrl(), retrieve = transportRetrieve, downloadFile = null,
  onProgress = () => {}, signal, extract = extractZipAsync, install = installModules, node, platformKey = `${process.platform}-${process.arch}` } = {}) {
  const build = fingerprint && manifest.modules?.fingerprint === fingerprint ? manifest.modules.builds?.[platformKey] : null;
  if (!build) {
    onProgress({ phase: "installing dependencies" });
    signal?.throwIfAborted();
    await install(folder, node);
    signal?.throwIfAborted();
    return "npm";
  }
  const archive = `${folder}.modules.zip`;
  try {
    await downloadRelease(build, archive, { baseUrl, retrieve, downloadFile, signal,
      onProgress: (progress) => onProgress({ ...progress, phase: "downloading dependencies" }),
      mismatch: "The downloaded dependencies did not match their signed checksum, so nothing was installed. Try again." });
    onProgress({ phase: "unpacking dependencies" });
    signal?.throwIfAborted();
    await extract(archive, folder, { signal });
    signal?.throwIfAborted();
  } finally { rmSync(archive, { force: true }); }
  if (!existsSync(join(folder, "node_modules"))) throw new Error("The downloaded dependencies archive has no node_modules folder.");
  return "prebuilt";
}

// The desktop plans inbox downloads from the manifest's fingerprint.
// Staging checks again with the fingerprint of the verified release files.
export function reusableModules(root, fingerprint) {
  if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) return null;
  if (existsSync(join(modulesRoot(root), fingerprint, COMPLETE_MARKER))) return "shared";
  if (lockFingerprint(join(root, "package-lock.json")) === fingerprint && isPlainDirectory(join(root, "node_modules"))) return "install_folder";
  return null;
}

// node_modules for the staged release: a shared set for its lockfile,
// reused when another release has it, else unpacked from the release's
// prebuilt archive, else installed with npm ci. Returns where it came from.
async function prepareModules(manifest, staging, { root, baseUrl, retrieve, downloadFile, onProgress, signal, extract, install, node, platformKey }) {
  const fingerprint = lockFingerprint(join(staging, "package-lock.json"));
  if (!fingerprint) return "none";
  const shared = join(modulesRoot(root), fingerprint);
  let source = reusableModules(root, fingerprint);
  if (!source) {
    const building = join(modulesRoot(root), `.staging-${fingerprint}`);
    await removeTreeAsync(building, TREE_RETRIES);
    signal?.throwIfAborted();
    mkdirSync(building, { recursive: true });
    try {
      copyFileSync(join(staging, "package.json"), join(building, "package.json"));
      copyFileSync(join(staging, "package-lock.json"), join(building, "package-lock.json"));
      source = await addModules(manifest, fingerprint, building, { baseUrl, retrieve, downloadFile, onProgress, signal, extract, install, node, platformKey });
      signal?.throwIfAborted();
      writeFileSync(join(building, COMPLETE_MARKER), `${fingerprint}\n`);
      await removeTreeAsync(shared, TREE_RETRIES);
      signal?.throwIfAborted();
      renameWithRetry(building, shared);
    } catch (error) {
      try { await removeTreeAsync(building, TREE_RETRIES); } catch { /* pruned later */ }
      throw error;
    }
  }
  linkDirectory(join(source === "install_folder" ? root : shared, "node_modules"), join(staging, "node_modules"));
  return source;
}

const releaseStamp = (manifest) => ({ version: manifest.version, commit: manifest.commit, releasedAt: manifest.releasedAt, channel: manifest.channel });
const stampText = (stamp) => `${JSON.stringify(stamp, null, 2)}\n`;

// release.json of a copy of the release (currentRelease in release.js reads it).
export function writeReleaseStamp(directory, manifest) {
  writeFileSync(join(directory, "release.json"), stampText(releaseStamp(manifest)));
}

// release.json of a release already on disk, from the manifest that uses it
// now: a beta promoted to stable, or a release published again, keeps its
// commit but not its version, channel or date (#925). Replaced in one step,
// and only when it says something else: a running copy may read it.
function restampRelease(directory, manifest) {
  const path = join(directory, "release.json");
  const stamp = releaseStamp(manifest);
  let saved = null;
  try { saved = JSON.parse(readFileSync(path, "utf8")); } catch { /* missing or unreadable: written below */ }
  if (saved && Object.entries(stamp).every(([key, value]) => saved[key] === value)) return;
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, stampText(stamp));
    renameWithRetry(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

// Stages a release into versions/<commit>. Returns { directory, reused,
// modules } (modules: where its node_modules came from, when staged now). A
// release already there is reused, its release.json rewritten from manifest.
// options: root (install folder), trees (folders to copy unchanged files
// from), sourceArchive (the release's source archive already on disk),
// baseUrl, retrieve, downloadFile, onProgress, signal, env, extract,
// install, platformKey, prepareRuntime(manifestPath, { onProgress, signal }),
// record (diagnostics).
export async function stageVersion(manifest, { root, trees = [], sourceArchive = null, baseUrl = updateBaseUrl(), retrieve = transportRetrieve, downloadFile = null,
  onProgress = () => {}, signal, env = process.env, extract = extractZipAsync, install = installModules,
  platformKey = `${process.platform}-${process.arch}`, prepareRuntime = null, record = recordDiagnostic } = {}) {
  signal?.throwIfAborted();
  const commit = validCommit(manifest.commit);
  if (!commit) throw new Error("The release manifest has an invalid commit.");
  const directory = versionPath(root, commit);
  if (isCompleteVersion(directory)) {
    restampRelease(directory, manifest);
    return { directory, reused: true };
  }
  const staging = join(versionsDir(root), `.staging-${commit}`);
  await removeTreeAsync(staging, TREE_RETRIES);
  signal?.throwIfAborted();
  mkdirSync(staging, { recursive: true });
  const timed = async (phase, work) => {
    signal?.throwIfAborted();
    const started = Date.now();
    const result = await work();
    record("update_stage", { phase, duration_ms: Date.now() - started, ...(result && typeof result === "object" ? result : {}) });
    return result;
  };
  const common = { root, baseUrl, retrieve, downloadFile, onProgress, signal, extract };
  try {
    const localTrees = [...new Set([...trees, root, ...completeVersions(root)].map((tree) => resolve(tree)))];
    await timed("files", async () => {
      const counts = await writeReleaseFiles(manifest, staging, { ...common, trees: localTrees, sourceArchive });
      return { count: counts.downloaded, items: counts.copied, bytes: counts.bytes };
    });
    const modules = await timed("dependencies", async () => ({ source: await prepareModules(manifest, staging, { ...common, install, node: readEnv(env, "NODE"), platformKey }) }));
    if (prepareRuntime && existsSync(join(staging, "src", "desktop", "electron-runtime.json"))) {
      await timed("runtime", async () => {
        await prepareRuntime(join(staging, "src", "desktop", "electron-runtime.json"), {
          signal, onProgress: (progress) => onProgress({ ...progress, phase: "downloading runtime" }) });
      });
    }
    // A dependency install or runtime preparation can finish after the
    // caller cancelled. Never publish the staging folder in that case.
    signal?.throwIfAborted();
    writeReleaseStamp(staging, manifest);
    writeFileSync(join(staging, COMPLETE_MARKER), `${JSON.stringify({ commit, staged: new Date().toISOString(), modules: modules.source })}\n`);
    await removeTreeAsync(directory, TREE_RETRIES);
    signal?.throwIfAborted();
    renameWithRetry(staging, directory);
    return { directory, reused: false, modules: modules.source };
  } catch (error) {
    // The error that stopped the update is the one to report, also when the
    // half-staged folder cannot be removed now; pruneVersions removes it later.
    try { await removeTreeAsync(staging, TREE_RETRIES); } catch { /* still in use */ }
    throw error;
  }
}

export function completeVersions(root) {
  let names = [];
  try { names = readdirSync(versionsDir(root)); } catch { return []; }
  return names.filter(validCommit).map((name) => versionPath(root, name)).filter(isCompleteVersion);
}

// Beta runs the preferred of the two channels' releases (preferredRelease),
// but the launcher (an install keeps the one it was installed with) starts
// beta's own release whenever active.json names one. So a beta release that
// stable has overtaken stops being beta's: beta then runs stable's, and the
// old one is pruned. Without both release dates nothing changes.
function withoutOvertakenBeta(root, active) {
  if (!active.beta || active.beta === active.stable) return active;
  const betaFolder = versionPath(root, active.beta);
  const beta = isCompleteVersion(betaFolder) ? currentRelease(betaFolder) : null;
  const stableFolder = channelRoot(root, "stable", active);
  const stable = currentRelease(stableFolder);
  // Stable can fall back to the original beta. It must never displace a
  // rollback on that same channel. For older stamps without a channel,
  // only a complete release explicitly selected for stable identifies it.
  if (stable.channel === "beta" || (!stable.channel && stableFolder === resolve(root))) return active;
  if (!releasedAt(beta) || !releasedAt(stable)) return active;
  // A beta pointer to a promoted stable release follows stable's rollbacks.
  if (beta.channel === "stable" && isNewer(stable, beta)) return { ...active, beta: null };
  return preferredRelease(beta, stable) === stable ? { ...active, beta: null } : active;
}

// previous for each channel whose release changes from `before` to `after`:
// the release it ran until now. A channel that keeps its release keeps its
// previous one.
function withPrevious(before, after) {
  const previous = { ...before.previous };
  for (const channel of CHANNELS) {
    const was = channelCommit(before, channel), now = channelCommit(after, channel);
    if (was && was !== now) previous[channel] = was;
  }
  return { ...after, previous };
}

// Makes a staged release the channel's release. A stable release that a
// beta user receives (it was newer than beta) also becomes stable's. The
// release each changed channel ran until now is kept as its previous one.
export function activateVersion(root, channel, manifest, { resultPath = LAST_UPDATE_PATH } = {}) {
  const before = readActive(root, { forUpdate: true });
  const active = { ...before };
  active[channel] = manifest.commit;
  if (manifest.channel === "stable") active.stable = manifest.commit;
  const written = writeActive(root, withPrevious(before, withoutOvertakenBeta(root, active)), renameWithRetry);
  // Machine updates report through their own status file. An elevated
  // process must never write a record into a user's data folder.
  if (resultPath === null) return written;
  try {
    mkdirSync(dirname(resultPath), { recursive: true });
    writeFileSync(resultPath, JSON.stringify({ ok: true, to: manifest.commit, version: manifest.version, channel, at: new Date().toISOString() }, null, 2));
  } catch { /* the record is informational */ }
  return written;
}

export function selectChannel(root, channel) {
  const active = readActive(root, { forUpdate: true });
  return writeActive(root, withoutOvertakenBeta(root, { ...active, channel }), renameWithRetry);
}

// Removes releases no channel uses or used last, and no live process runs,
// and node_modules sets no remaining release links to. keep: more commits to
// keep. A copy without running records to rely on
// cannot tell which releases are in use, so no release is removed in that
// run: disk space is cheaper than removing one a user runs. Returns the
// folders of the releases that remain, or null if the list is uncertain
// and runtime cleanup must wait too. Call it while holding lockStaging.
export function pruneVersions(root, { keep = [], isAlive } = {}) {
  if (!isPlainDirectory(versionsDir(root))) return null;
  let names, running, kept;
  try {
    const active = readActive(root, { forUpdate: true });
    if (!active.stable && !active.beta) return null;
    names = readdirSync(versionsDir(root));
    running = runningCommits(root, { isAlive, requireKnown: true });
    const required = [active.stable, active.beta, ...(running ?? [])].filter(Boolean);
    kept = new Set([...required, active.previous.stable, active.previous.beta, ...keep].filter(validCommit));
    // Only a rollback or extra copy can be missing. Confirm its absence
    // on disk before dropping any possible fallback.
    for (const commit of kept) {
      const directory = versionPath(root, commit);
      if (names.includes(commit)) {
        if (!isCompleteVersion(directory)) return null;
      } else if (required.includes(commit) || lstatSync(directory, { throwIfNoEntry: false })) return null;
    }
  } catch { return null; }
  const remaining = [];
  for (const name of names) {
    const directory = versionPath(root, name);
    if ((running !== null && validCommit(name) && !kept.has(name)) || /^\.staging-[0-9a-f]+(?:\.zip)?$/.test(name)) {
      try { removeTree(directory); continue; } catch { /* in use: count it below */ }
    }
    if (!validCommit(name)) continue;
    if (!isCompleteVersion(directory)) return null;
    remaining.push(directory);
  }
  pruneModules(root, remaining);
  return remaining;
}

function pruneModules(root, remaining) {
  const modules = modulesRoot(root);
  if (!isPlainDirectory(modules)) return;
  const usedModules = new Set();
  for (const directory of remaining) {
    const path = join(directory, "node_modules");
    try { usedModules.add(basename(dirname(realpathSync(path)))); }
    catch (error) {
      // Some releases have no dependencies. A link we cannot resolve, or
      // a release with a lockfile, is not evidence of an unused set.
      if (error.code !== "ENOENT" || isLink(path) || existsSync(join(directory, "package-lock.json"))) return;
    }
  }
  let sets;
  try { sets = readdirSync(modules); } catch { return; }
  for (const name of sets) {
    if (/^(?:[0-9a-f]{64}|\.staging-[0-9a-f]{64}(?:\.modules\.zip)?)$/.test(name) && !usedModules.has(name)) {
      try { removeTree(join(modules, name)); } catch { /* in use: next time */ }
    }
  }
}

export function lastUpdateResult(path = LAST_UPDATE_PATH) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}
