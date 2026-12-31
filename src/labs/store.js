// Which Labs are on (#1537), for every process: the desktop, the terminal,
// the scheduler and the runs it starts. Choices are kept in labs.json in the
// data folder, away from the config, because 6.4 warns about config keys it
// does not know. No older release reads this file.
//
//   { "version": 1, "choices": { "<lab id>": true | false } }
//
// Only an explicit choice is saved, so graduation can tell someone who
// turned a Lab off from someone who never touched it.
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { defineStore } from "../core/store.js";
import { isRecord } from "../is-record.js";
import { machinePolicy } from "../machine-policy.js";
import { parseLabs } from "../store-formats.js";
import { LABS } from "./list.js";
import { findLab, labIsOn, LABS_BLOCKED } from "./rules.js";

export const LABS_PATH = join(CONFIG_DIR, "labs.json");
const store = defineStore({ name: "labs", path: LABS_PATH, parse: parseLabs });

const listeners = new Set();
// Called after this process saved a choice.
export function onLabsChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// An unreadable folder turns nothing on, and never stops a request.
function savedChoices() {
  try { return store.read().choices ?? {}; } catch { return {}; }
}

const state = (policy) => ({ choices: savedChoices(), blocked: policy.disableLabs === true });

// Whether a Lab is on now. Read when it is needed, never kept: another
// process or the Settings page can change it at any time.
export function isLabOn(id, { policy = machinePolicy() } = {}) {
  const lab = findLab(id);
  return Boolean(lab) && labIsOn(lab, state(policy));
}

// The whole list as Settings shows it: { blocked, labs: [{ ...entry, on }] }.
export function labsView({ policy = machinePolicy() } = {}) {
  const now = state(policy);
  return { blocked: now.blocked, labs: LABS.map((lab) => ({ ...lab, on: labIsOn(lab, now) })) };
}

export async function setLab(id, on, { policy = machinePolicy() } = {}) {
  const lab = findLab(id);
  if (!lab || typeof on !== "boolean") throw new Error("Unknown Lab.");
  if (policy.disableLabs === true && !lab.graduated) throw new Error(LABS_BLOCKED);
  await store.updateAsync((saved) => ({ ...saved, version: 1, choices: { ...(isRecord(saved.choices) ? saved.choices : {}), [id]: on } }));
  for (const listener of [...listeners]) { try { listener(); } catch { /* the choice is saved */ } }
  return labsView({ policy });
}
