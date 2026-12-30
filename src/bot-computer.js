// A local computer is a working folder plus a browser profile. Both run
// with the same OS permissions as Gizmo. Neither is a sandbox for tools.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkDirectory, normalizeDirectory } from "./workspace.js";
import { MAX_BOTS } from "./bot-tasks.js";

const KEY = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LABEL = /^[\p{L}\p{N} _-]{1,48}$/u;

export function checkComputerSettings(value) {
  if (typeof value?.ownFolder !== "boolean" || typeof value.ownBrowser !== "boolean") {
    throw new Error("Choose a working folder and browser profile for this bot.");
  }
  return { ownFolder: value.ownFolder, ownBrowser: value.ownBrowser };
}

export function checkProfileKey(value) {
  if (typeof value !== "string" || !KEY.test(value)) throw new Error("Invalid browser profile.");
  return value;
}

// Never use a bot name, a path supplied by the renderer, or a reusable
// eight-character job id as a browser partition. Only a host-issued key.
function identity(bot) {
  const label = [...String(bot.name ?? "").replace(/[^\p{L}\p{N} _-]/gu, " ").replace(/\s+/g, " ").trim()].slice(0, 48).join("") || "Bot";
  return { key: randomUUID(), label, root: "Orion", original: bot.workspace };
}

function regularFolder(folder) {
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The bot needs a regular folder here.");
}

// A user can replace an existing folder with a link while Gizmo is
// running. Recheck the managed path before starting work or downloading.
const BOT_ROOTS = ["Orion", "Wingman"];
export const isManagedFolder = folder => BOT_ROOTS.some(name => dirname(folder) === join(homedir(), name, "Bots"));

// Only the host chooses a root. A saved computer without one predates
// Gizmo and must still find its files after switching back from shared.
function computerRoot(computer) {
  const root = computer.root ?? "Wingman";
  if (!BOT_ROOTS.includes(root)) throw new Error("Invalid working folder.");
  return root;
}

function folderParts(folder) {
  if (!isManagedFolder(folder)) return [folder];
  const parent = dirname(folder);
  return [dirname(parent), parent, folder];
}

export function checkBotFolder(folder) {
  for (const part of folderParts(folder)) regularFolder(part);
  return folder;
}

// Inspect each new component rather than following a junction in it.
export function childDirectory(parent, ...names) {
  if (parent !== homedir()) checkBotFolder(parent);
  let folder = parent;
  for (const part of names) {
    if (!part || part === "." || part === ".." || /[\\/:\0]/.test(part)) throw new Error("Invalid folder name.");
    folder = join(folder, part);
    try { mkdirSync(folder, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    regularFolder(folder);
  }
  return folder;
}

function folderName(computer) {
  if (typeof computer.label !== "string" || !LABEL.test(computer.label)) throw new Error("Invalid working folder.");
  return `${computer.label} - ${checkProfileKey(computer.key).slice(0, 8)}`;
}

// An older profile has no key. Reserve one in memory so the exact path
// shown in the preview survives refreshes, without creating a directory
// or changing the saved bot. A new host needs a fresh review.
const proposed = new Map();
const proposalId = bot => JSON.stringify([bot.id, bot.created_at, bot.name, bot.workspace]);
function proposedComputer(bot) {
  if (bot.computer) return bot.computer;
  const id = proposalId(bot);
  if (!proposed.has(id)) {
    if (proposed.size >= MAX_BOTS) proposed.delete(proposed.keys().next().value);
    proposed.set(id, identity(bot));
  }
  return proposed.get(id);
}

const separateFolder = computer => join(homedir(), computerRoot(computer), "Bots", folderName(computer));

// Only a revision and display paths cross the bridge. Bind the review to
// this exact pair of choices. A folder lost during a download needs a
// fresh preview before a save can create a replacement.
export function computerLocations(bot, unavailable = botFolderUnavailable(bot)) {
  const computer = proposedComputer(bot);
  const separate = separateFolder(computer);
  const { ownBrowser, ownFolder } = computerSettings(bot);
  const revision = createHash("sha256").update(JSON.stringify([bot.id, bot.created_at, bot.name, bot.workspace,
    computer.key, computer.original, separate, ownFolder, ownBrowser, unavailable])).digest("hex");
  return { original: computer.original, separate, downloads: join(separate, "Downloads"), revision };
}

// Called under the schedule lock. Keep the same folder and sign-ins when
// a bot is renamed or comes back from using Gizmo's shared computer.
export function withComputer(bot, options) {
  const computer = { ...(bot.computer ?? identity(bot)), ...checkComputerSettings(options) };
  const leaf = folderName(computer);
  const workspace = computer.ownFolder
    ? childDirectory(homedir(), computerRoot(computer), "Bots", leaf) : checkDirectory(computer.original);
  return { ...bot, computer, workspace };
}

export function applyComputerChoice(bot, options) {
  const updated = withComputer({ ...bot, computer: proposedComputer(bot) }, options);
  // Restoring a pre-switch backup must not claim an old private profile.
  if (!bot.computer) proposed.delete(proposalId(bot));
  return updated;
}

// Existing installations have no computer field. Keep their normal
// sign-ins, working folders and scheduled jobs exactly as they were.
export function computerSettings(bot) {
  return bot?.computer === undefined ? { ownBrowser: false, ownFolder: false } : checkComputerSettings(bot.computer);
}

export function botComputer(bot) {
  if (!bot) throw new Error("This bot is no longer available.");
  const { ownFolder, ownBrowser } = computerSettings(bot);
  const profile = ownBrowser ? checkProfileKey(bot.computer.key) : null;
  const folder = ownFolder ? separateFolder(bot.computer) : null;
  if (folder && normalizeDirectory(bot.workspace) !== folder) throw new Error("This bot's working folder has moved.");
  return { profile, folder };
}

function regularFolderExists(folder) {
  try { regularFolder(folder); return true; } catch { return false; }
}

// Share positive and negative checks only within one roster display.
// Admission, downloads and scheduled work always call checkBotFolder afresh.
export function botFolderUnavailable(bot, checked = new Map()) {
  if (!bot.computer) return false;
  try {
    const { folder } = botComputer(bot);
    if (!folder) return false;
    for (const part of folderParts(folder)) {
      if (!checked.has(part)) checked.set(part, regularFolderExists(part));
      if (!checked.get(part)) return true;
    }
    return false;
  } catch { return true; }
}
