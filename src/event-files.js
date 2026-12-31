// Only regular files directly in the approved folder can trigger a bot.
// The scheduler listens for changes, then the isolated run reconciles a
// complete snapshot. No filename from the OS watcher is ever trusted.
import { lstatSync, watch } from "node:fs";
import { opendir, lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { decideApproval, loadApprovalRules } from "./approvals.js";
import { machinePolicy, toolDisabled } from "./machine-policy.js";
import { normalizeDirectory } from "./workspace.js";
import { canonicalPath, isProtectedPath } from "./paths.js";
import { messageStamp } from "./reply-watch.js";
import { isEventTask } from "./event-task.js";
import { observeFile, stableInput } from "./document-readiness.js";

export const MAX_FILES = 1000;

export function checkEventRead(tool, policy = machinePolicy()) {
  const { rules } = loadApprovalRules();
  if (policy.disableScheduledRuns || toolDisabled(tool.name, policy) || decideApproval(tool, {
    readOnly: true, rules, alwaysConfirm: policy.requireApproval.includes(tool.name),
  }).decision !== "allow") throw new Error("Check the permissions for " + tool.name + " before watching for events.");
}

function inspectFolder(path, policy) {
  // In particular, never resolve a network share proposed by a model as
  // part of preparing an approval. That can itself contact the server.
  if (typeof path !== "string" || /^[\\/]{2}/.test(path)) throw new Error("Choose a local folder.");
  path = normalizeDirectory(path);
  if (!path || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(path)) throw new Error("Choose a local folder.");
  checkEventRead({ name: "list_files", args: { path } }, policy);
  if (isProtectedPath(path)) throw new Error("Choose a folder outside Gizmo’s private data.");
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) throw Object.assign(new Error("Choose an existing folder."), { code: "ENOENT" });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Choose an existing folder. Links and shortcuts can’t be watched.");
  const key = messageStamp(JSON.stringify([canonicalPath(path), String(stat.dev), String(stat.ino)]));
  return { binding: { path, key }, version: String(stat.mtimeNs) };
}

export function eventFolder(path, policy) {
  return inspectFolder(path, policy).binding;
}

export function checkFolder(binding, policy) {
  const current = inspectFolder(binding?.path, policy);
  if (current.binding.key !== binding.key) throw new Error("The watched folder changed. Choose the folder again.");
  return current.version;
}

function matchesFile(name, suffix) {
  return name.toLowerCase().endsWith(suffix) &&
    !/^(?:\.|~\$)|\.(?:crdownload|part|tmp|download)$|[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd]/i.test(name);
}

// A paused rule and a name-only alert still own their matching names.
// Use the same test during discovery and again before automatic work.
export function coveredByFileRule(jobs, botId, binding, name) {
  return jobs.some(job => isEventTask(job) && job.ownerBotId === botId && job.event?.source === "file" &&
    job.event.binding?.key === binding.key && matchesFile(name, job.event.filter.toLowerCase()));
}

export function sameFileInputs(binding, files) {
  return files.every(({ item: { name }, stamp, revision }) => {
    try {
      const file = lstatSync(join(binding.path, name), { bigint: true, throwIfNoEntry: false });
      return Boolean(revision && revision === observeFile(name, file, stamp)?.input);
    } catch { return false; }
  });
}

// Count only files a known local tool says this run produced. Replacing the
// whole snapshot after a run would swallow unrelated arrivals during it.
export function outputStamp(event, tool, result) {
  if (event.source !== "file" || !result || result.error || result.not_executed) return null;
  let path;
  if ((tool.name === "edit_file" && result.action === "file_created") ||
      (tool.name === "write_document" && result.action === "document_created") ||
      (tool.name === "edit_document" && result.action === "document_edited_copy") ||
      (tool.name === "create_artifact" && result.action === "artifact_created")) path = result.path;
  else if ((tool.name === "copy_path" && result.action === "copied" && result.type === "file") ||
           (tool.name === "move_path" && result.action === "moved")) path = result.destination;
  else if (tool.name === "web_fetch") path = result.saved_path;
  if (typeof path !== "string" || !isAbsolute(path) || relative(event.binding.path, dirname(path))) return null;
  const name = basename(path);
  return matchesFile(name, event.filter.toLowerCase()) ? messageStamp(name) : null;
}

// A bounded observer can request less than the scheduler's full scan.
// Return null for an incomplete enumeration so it keeps its last snapshot.
// Optional details use the existing stat and stay outside the event item.
export async function folderSnapshot(event, policy, { limit, describe } = {}) {
  const { binding, filter } = event;
  const version = checkFolder(binding, policy);
  const suffix = filter.toLowerCase();
  // A copy may already have its final name while bytes are still arriving.
  // An action waits for the same file and metadata on two scheduler ticks.
  // The initial baseline and simple alerts only need the filename.
  const seen = event.action === "run" && event.seen ? new Set(event.seen) : null;
  const copies = seen && new Set(event.pendingFiles);
  const pendingFiles = [];
  const rows = [];
  let count = 0;
  for await (const entry of await opendir(binding.path)) {
    if (++count > 5000) {
      if (limit !== undefined) return null;
      throw new Error("Choose a folder with at most 5,000 entries.");
    }
    const name = entry.name;
    if (!entry.isFile() || !matchesFile(name, suffix)) continue;
    let info;
    try { info = await lstat(join(binding.path, name), { bigint: true }); }
    catch (error) {
      if (error.code === "ENOENT") continue; // Renamed or removed during enumeration.
      throw error;
    }
    if (!info.isFile() || info.nlink > 1) continue;
    if (rows.length + pendingFiles.length === limit) return null;
    if (rows.length + pendingFiles.length === MAX_FILES) throw new Error("Choose a folder or filter with at most 1,000 matching files.");
    const stamp = messageStamp(name);
    const row = { stamp, item: { name } };
    if (seen && !seen.has(stamp)) {
      const observed = observeFile(name, info, stamp);
      if (!observed) continue;
      if (!stableInput(observed.input, copies)) {
        // A placeholder wakes the next check without ever qualifying
        // as a nonempty input, however long its metadata stays the same.
        pendingFiles.push(observed.revision);
        continue;
      }
      row.revision = observed.input;
    }
    if (describe) row.details = describe(name, info);
    rows.push(row);
  }
  checkFolder(binding, policy);
  return { rows, version, pendingFiles };
}

// A hint only. Missing events (sleep, a restart, unsupported filesystems)
// are covered by the same five-minute check. The listener is held only by
// the scheduler owner and never touches file contents or runs a bot itself.
export function folderSignals() {
  const listeners = new Map();
  function close(id) {
    listeners.get(id)?.watcher?.close();
    listeners.delete(id);
  }
  function sync(jobs) {
    const active = new Set();
    for (const job of jobs) {
      if (!isEventTask(job) || !job.enabled || job.event?.source !== "file") continue;
      active.add(job.id);
      const { binding, version } = job.event;
      const prior = listeners.get(job.id);
      if (prior && prior.revision === job.watch_revision && prior.key === binding?.key) continue;
      close(job.id);
      try {
        const changed = checkFolder(binding) !== version;
        const entry = { changed, revision: job.watch_revision, key: binding.key };
        entry.watcher = watch(binding.path, { persistent: false }, (type) => {
          if (type === "rename") entry.changed = true;
        });
        entry.watcher.on("error", () => { if (listeners.get(job.id) === entry) close(job.id); });
        listeners.set(job.id, entry);
      } catch { /* The next scheduled check reports any access problem. */ }
    }
    for (const id of listeners.keys()) if (!active.has(id)) close(id);
  }
  return {
    sync,
    changed: id => listeners.get(id)?.changed,
    checking(id) { const item = listeners.get(id); if (item) item.changed = false; },
    dispose() { for (const id of listeners.keys()) close(id); },
  };
}
