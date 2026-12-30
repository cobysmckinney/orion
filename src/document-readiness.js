// File rules and automatic assignments observe a regular file twice,
// then recheck the chosen revision just before handing it to the agent.
import { lstatSync, statSync } from "node:fs";
import { checkBotFolder, isManagedFolder } from "./bot-computer.js";
import { messageStamp } from "./reply-watch.js";

// Keep each existing store's encoding. Rules key the revision by a
// filename stamp. Automatic work also uses its version for saved outputs,
// where an intentionally empty file is allowed.
export function observeFile(name, file, triggerStamp) {
  if (!file?.isFile() || file.nlink !== 1n) return null;
  const identity = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(String);
  const revision = messageStamp(triggerStamp ? [triggerStamp, ...identity].join(":") : JSON.stringify([name, ...identity]));
  return { revision, input: file.size > 0n ? revision : null };
}

export const stableInput = (revision, previous) => Boolean(revision && previous?.has(revision));

// An explicit workspace must exist. Automatic work may create its Work
// subfolder, but never follow a link or switch folders during startup.
export function destinationIdentity(path, { canCreate = false } = {}) {
  return folderIdentity(path, lstatSync, canCreate);
}

// A working folder the user chose may be a link. It is identified by the
// folder it leads to, so pointing it elsewhere during startup still shows.
// A folder Gizmo made for a bot is never one.
export function workspaceIdentity(path) {
  return folderIdentity(path, isManagedFolder(path) ? lstatSync : statSync);
}

function folderIdentity(path, stat, canCreate = false) {
  try {
    if (isManagedFolder(path)) checkBotFolder(path);
    const folder = stat(path, { throwIfNoEntry: false, bigint: true });
    if (!folder && canCreate) return "new";
    return folder?.isDirectory() ? `${folder.dev}:${folder.ino}` : null;
  } catch { return null; }
}
