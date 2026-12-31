// "Clear website sign-ins when Gizmo quits" (#1607): the choice, one per
// browser profile and off by default, and the profile's files on disk. What
// clears when is in src/desktop/browser-clearing.js.
//
// The choice is kept beside the profile, not in it: clearing removes
// everything Chromium stored there. 6.4 never reads this file (#826).
// Independent of Electron.
import { lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { checkProfileKey } from "../bot-computer.js";
import { BROWSER_PROFILE_DIR, CONFIG_DIR } from "../constants.js";
import { defineStore, storeIncidents } from "../core/store.js";
import { removeTree } from "../core/remove-tree.js";
import { isRecord } from "../is-record.js";
import { retryWhileBusy } from "../store-file.js";

export const CLEAR_ON_QUIT_PATH = join(CONFIG_DIR, "browser-clear-on-quit.json");
// The profile Gizmo and every bot without one of its own use. Elsewhere its
// key is null.
const SHARED = "shared";
const idOf = (key) => (key === null ? SHARED : checkProfileKey(key));

function parseChoices(text) {
  const data = JSON.parse(text);
  if (!isRecord(data) || (data.profiles !== undefined && !Array.isArray(data.profiles))) throw new Error("Not a list of browser profiles to clear.");
  return data;
}
// Damaged, with no copy left: which profiles were to be cleared is not known
// any more. The setting is then on for every profile there is, never silently
// off. `lost` names those until the user chooses for them; one made later
// starts with the setting off, as always.
const NAME = "browser-clear-on-quit";
const everyProfile = () => profileKeys(BROWSER_PROFILE_DIR).map(idOf);
const store = defineStore({ name: NAME, path: CLEAR_ON_QUIT_PATH, parse: parseChoices,
  onDamage: () => ({ version: 1, profiles: everyProfile(), lost: everyProfile() }) });
const listed = (list) => (Array.isArray(list) ? list : []);

export const clearsOnQuit = (key) => listed(store.read().profiles).includes(idOf(key));
// Whether the setting is on only because the user's choice was lost.
export const choiceWasLost = (key) => listed(store.read().lost).includes(idOf(key));
// Whether that happened in this process, for a notice.
export const choicesLostNow = () => storeIncidents().some(({ store: name, outcome }) => name === NAME && outcome === "set_aside");

// The keys of the profiles to clear; an entry this release cannot use is left alone.
export function profilesToClear() {
  return listed(store.read().profiles).flatMap((id) => {
    if (id === SHARED) return [null];
    try { return [checkProfileKey(id)]; } catch { return []; }
  });
}

export async function setClearsOnQuit(key, on) {
  const id = idOf(key);
  const change = (list, add) => [...listed(list).filter((item) => item !== id), ...(add ? [id] : [])];
  await store.updateAsync((saved) => ({ ...saved, version: 1, profiles: change(saved.profiles, on),
    ...(saved.lost !== undefined && { lost: change(saved.lost, false) }) }));
}

// --- A profile's files --------------------------------------------------------

// Bot profiles are inside the shared one's folder (src/desktop/browser-profiles.js).
const BOTS = "bots";
const SET_ASIDE = /^cleared-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const partsOf = (root, key) => (key === null ? [root] : [root, join(root, BOTS), join(root, BOTS, idOf(key)), join(root, BOTS, idOf(key), "sites")]);
export const profileFolder = (root, key) => partsOf(root, key).at(-1);

// The profile's folder, or null when there is none yet. A link in its path
// leads somewhere Gizmo did not make, where nothing may be deleted.
function ownFolder(root, key) {
  for (const part of partsOf(root, key)) {
    const stat = lstatSync(part, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isDirectory()) {
      throw Object.assign(new Error("Gizmo's browser folder is a link, so Gizmo does not clear what it leads to."), { link: true });
    }
  }
  return profileFolder(root, key);
}

const storedNames = (folder, key) => readdirSync(folder).filter((name) => !SET_ASIDE.test(name) && !(key === null && name === BOTS));

// Takes everything the profile stored out of Chromium's reach: a rename
// each, so it is quick however much there is, and a page can never load from
// half of it. removeSetAside deletes it. Throws when something stays. Only
// for a profile no process has open.
export function setProfileAside(root, key) {
  const folder = ownFolder(root, key);
  const names = folder ? storedNames(folder, key) : [];
  if (!names.length) return;
  const aside = join(folder, `cleared-${randomUUID()}`);
  mkdirSync(aside, { mode: 0o700 });
  for (const name of names) retryWhileBusy(() => renameSync(join(folder, name), join(aside, name)));
}

function setAsideIn(root, key) {
  const folder = ownFolder(root, key);
  return folder ? readdirSync(folder).filter((name) => SET_ASIDE.test(name)).map((name) => join(folder, name)) : [];
}

// Rejects when some of it cannot be deleted yet.
export async function removeSetAside(root, key) {
  for (const path of setAsideIn(root, key)) await removeTree(path, { maxRetries: 3, retryDelay: 100 });
}

// Whether the profile holds anything cleared from it but not deleted yet
// or, for one this process has not opened, anything at all.
export function profileHoldsData(root, key, { opened }) {
  if (setAsideIn(root, key).length) return true;
  const folder = opened ? null : ownFolder(root, key);
  return Boolean(folder) && storedNames(folder, key).length > 0;
}

// Every profile there is a folder for, by key.
export function profileKeys(root) {
  let names = [];
  try { names = readdirSync(join(root, BOTS)); } catch { /* no bot has its own yet */ }
  return [null, ...names.filter((name) => { try { return Boolean(checkProfileKey(name)); } catch { return false; } })];
}
