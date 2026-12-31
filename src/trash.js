// The computer's Recycle Bin or Trash, where delete_path (src/file-tools.js)
// puts what it deletes. It uses Electron's shell, which only the desktop
// app's main process has: src/desktop/main.js hands it over with useTrash. A
// process without it (the terminal, a scheduled run) deletes for good and
// says so in the result.
import { lstatSync } from "node:fs";

let trashItem = null;

// electronShell: Electron's shell module ({ trashItem }), or null to take it
// away again.
export function useTrash(electronShell) {
  trashItem = typeof electronShell?.trashItem === "function" ? (path) => electronShell.trashItem(path) : null;
}

export const trashAvailable = () => trashItem !== null;
export const TRASH_NAME = process.platform === "win32" ? "Recycle Bin" : "Trash";

const isThere = (path) => { try { lstatSync(path); return true; } catch (error) { return error.code !== "ENOENT"; } };

// Rejects when the item could not be moved there: a network drive has no
// Recycle Bin, another program holds the file. Nothing is deleted then.
export async function moveToTrash(path) {
  await trashItem(path);
  if (isThere(path)) throw new Error(`It is still there after moving it to the ${TRASH_NAME}.`);
}
