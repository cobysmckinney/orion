// Optional Windows deployment policy. It lives outside versions and the
// user's data folder. Every host reads it once, before using a managed
// capability. Neither user settings nor the environment select its location.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TOOL_NAME_PATTERN } from "./constants.js";
import { knownMachineFolders } from "./windows-system.js";
import { MAX_SIGN_IN_HOSTS, signInHost } from "./browser/sign-in-host.js";

// disableLabs keeps every Lab off (src/labs/store.js). Builds before #1536 reject it.
const FLAGS = ["disableCustomTools", "disableScheduledRuns", "disableLabs"];
const LISTS = ["disabledTools", "requireApproval"];
// The sites for Windows sign-in (#1606). Present, even empty, it replaces the
// user's own list; left out, the user chooses. Builds before #1606 reject it.
const SIGN_IN_HOSTS = "windowsSignInHosts";
// Any other key makes the whole policy invalid, on purpose (#1536). It may be
// a misspelled restriction or one only a newer build knows, and running on
// without it would lift a restriction the administrator believes is in force.
// So a build must accept a new key before a release needs it, and
// docs/deploying.md names the oldest version that does.
// Older administrator policies still include the retired disableRemoteDesktop.
const KEYS = new Set(["version", "disableRemoteDesktop", SIGN_IN_HOSTS, ...FLAGS, ...LISTS]);
const MAX_BYTES = 32 * 1024;
const NONE = Object.freeze([]);
const UNMANAGED = Object.freeze({ managed: false, disabledTools: NONE, requireApproval: NONE });
const INVALID = Object.freeze({ ...UNMANAGED, managed: true, invalid: true,
  disableCustomTools: true, disableScheduledRuns: true, disableLabs: true });
export const SCHEDULE_BLOCKED = "Scheduled tasks and bot runs are disabled by your administrator.";

export function parseMachinePolicy(value) {
  if (value?.version !== 1 || Object.keys(value).some(key => !KEYS.has(key))) return INVALID;
  if (Object.hasOwn(value, "disableRemoteDesktop") && typeof value.disableRemoteDesktop !== "boolean") return INVALID;
  const result = { managed: true };
  for (const key of FLAGS) {
    if (Object.hasOwn(value, key) && typeof value[key] !== "boolean") return INVALID;
    result[key] = value[key] === true;
  }
  for (const key of LISTS) {
    if (!Object.hasOwn(value, key)) { result[key] = NONE; continue; }
    const list = value[key];
    if (!Array.isArray(list) || list.length > 256 ||
        list.some(name => typeof name !== "string" || !TOOL_NAME_PATTERN.test(name))) return INVALID;
    result[key] = Object.freeze([...new Set(list)]);
  }
  if (Object.hasOwn(value, SIGN_IN_HOSTS)) {
    const list = value[SIGN_IN_HOSTS];
    if (!Array.isArray(list) || list.length > MAX_SIGN_IN_HOSTS || !list.every(signInHost)) return INVALID;
    result[SIGN_IN_HOSTS] = Object.freeze([...new Set(list.map(signInHost))]);
  }
  return Object.freeze(result);
}

export function readMachinePolicy({ platform = process.platform, folders, stat = lstatSync, read = readFileSync } = {}) {
  if (platform !== "win32") return UNMANAGED;
  try {
    const folder = join(knownMachineFolders(folders).programFiles, "Wingman");
    const path = join(folder, "policy.json");
    // Missing is the only case where an unmanaged install is assumed.
    // A read failure after finding the file must never lift restrictions.
    let file;
    try {
      if (!stat(folder).isDirectory()) return INVALID;
      file = stat(path);
    } catch (error) {
      return error.code === "ENOENT" ? UNMANAGED : INVALID;
    }
    if (!file.isFile() || file.size > MAX_BYTES) return INVALID;
    const bytes = read(path);
    if (bytes.length > MAX_BYTES) return INVALID;
    return parseMachinePolicy(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    return INVALID;
  }
}

let cached;
export function machinePolicy() {
  return cached ??= readMachinePolicy();
}

export function toolDisabled(name, policy = machinePolicy()) {
  return policy.invalid === true || policy.disabledTools.includes(name);
}
