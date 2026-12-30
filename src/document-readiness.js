// File rules and automatic assignments observe a regular file twice,
// then recheck the chosen revision just before handing it to the agent.
import { lstatSync } from "node:fs";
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
  try {
    if (isManagedFolder(path)) checkBotFolder(path);
    const folder = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    if (!folder && canCreate) return "new";
    return folder?.isDirectory() && !folder.isSymbolicLink() ? `${folder.dev}:${folder.ino}` : null;
  } catch { return null; }
}
