// The Files panel keeps a record even when the user moves the document.
// Keep file paths and system error details in the main process.
import { copyFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { isPrivateConfigFile, sameFile } from "../paths.js";
import { usableOutputPath } from "../conversation-files.js";

export async function requireArtifactFile(path) {
  let info;
  try { info = await stat(path); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new Error("The file is no longer there. It may have been moved or deleted.");
    throw new Error("The file could not be accessed. Check its permissions and try again.");
  }
  if (!info.isFile()) throw new Error("The document is no longer a file.");
}

// An output reference can outlive the process that wrote it. Check what
// it points to now, even if the session file came from an older version.
export async function requireOutputFile(path) {
  if (!usableOutputPath(path)) throw new Error("Invalid file.");
  await requireArtifactFile(path);
  if (isPrivateConfigFile(path)) throw new Error("This file is private to the app.");
}

export async function saveArtifactCopy(source, destination) {
  // Check again after the save dialog, which can stay open indefinitely.
  await requireArtifactFile(source);
  if (sameFile(source, destination)) throw new Error("That is the original file. Choose a different name or folder for the copy.");
  try { await copyFile(source, destination); }
  catch { throw new Error("The copy could not be saved. Check the destination and try again."); }
  return basename(destination);
}
