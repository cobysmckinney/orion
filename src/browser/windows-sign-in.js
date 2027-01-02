// Which sites Gizmo's browser may sign in to with the user's Windows account
// (NTLM and Kerberos, #1606). The list holds exact host names and starts
// empty. The user edits it in the Browser panel's options; an administrator's
// list in the machine policy (docs/deploying.md) replaces it. The model has
// no tool that reads or changes it.
//
// What Electron's allowNTLMCredentialsForDomains does, measured on the pinned
// 44.4.5 (test/helpers/browser-sign-in-smoke.js checks it):
//
//   - A plain host name matches that host only: not its subdomains, its
//     parent, a look-alike or the same name with a dot at the end. "*" and
//     ".example.com" match many hosts, so signInHost refuses them.
//   - An EMPTY list is not "nobody". Chromium then asks Windows' own security
//     zones, and signs in without asking to every site in the intranet zone,
//     which includes any single-word name. So the list given to it always
//     holds NOBODY, a name no site has.
//   - The list is the whole process's, not the session's, and is lost when
//     Chromium's network service restarts. src/desktop/page-hardening.js
//     gives NOBODY as a command-line switch too, which holds until the list
//     is set (again).
//   - It does not cover proxies: a proxy set in Windows gets the Windows
//     account when it asks, as in Edge and Chrome. There is no switch for it.
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { defineStore } from "../core/store.js";
import { NOBODY } from "../desktop/page-hardening.js";
import { machinePolicy } from "../machine-policy.js";
import { parseSignInHosts } from "../store-formats.js";
import { MAX_SIGN_IN_HOSTS, signInHost, SIGN_IN_HOST_HELP } from "./sign-in-host.js";

export const SIGN_IN_HOSTS_PATH = join(CONFIG_DIR, "windows-sign-in-hosts.json");
export const SIGN_IN_HOSTS_MANAGED = "Your administrator chooses the sites for Windows sign-in.";
// A record has no backup: a damaged list becomes an empty one, never an
// earlier one that still names a host the user has removed.
const store = defineStore({ name: "windows-sign-in-hosts", path: SIGN_IN_HOSTS_PATH, kind: "record", parse: parseSignInHosts });

// An entry edited by hand counts only if it could have been added here.
const usable = (list) => [...new Set((Array.isArray(list) ? list : []).map(signInHost).filter(Boolean))].slice(0, MAX_SIGN_IN_HOSTS);
function savedHosts() {
  try { return usable(store.read().hosts); } catch { return []; }
}

const isManaged = (policy) => policy.invalid === true || Array.isArray(policy.windowsSignInHosts);

// { available, managed, hosts } as the Browser panel shows it. A policy that
// cannot be read lets no site use the Windows account.
export function signInHostsView({ policy = machinePolicy(), platform = process.platform } = {}) {
  if (platform !== "win32") return { available: false, managed: false, hosts: [] };
  const managed = isManaged(policy);
  return { available: true, managed, hosts: managed ? [...policy.windowsSignInHosts ?? []] : savedHosts() };
}

async function change(edit, options) {
  const { available, managed } = signInHostsView(options);
  if (!available) throw new Error("Windows sign-in is available only on Windows.");
  if (managed) throw new Error(SIGN_IN_HOSTS_MANAGED);
  await store.updateAsync((saved) => ({ ...saved, version: 1, hosts: edit(usable(saved.hosts)) }));
  return signInHostsView(options);
}

export async function addSignInHost(value, options) {
  const host = signInHost(value);
  if (!host) throw new Error(SIGN_IN_HOST_HELP);
  return change((hosts) => {
    if (hosts.includes(host)) return hosts;
    if (hosts.length >= MAX_SIGN_IN_HOSTS) throw new Error(`Windows sign-in takes at most ${MAX_SIGN_IN_HOSTS} sites. Remove one first.`);
    return [...hosts, host].sort();
  }, options);
}

export const removeSignInHost = (value, options) => change((hosts) => hosts.filter((host) => host !== value), options);

// Gives Chromium the current list. Any session sets it for all of them.
export function applySignInHosts(session, view = signInHostsView()) {
  session.allowNTLMCredentialsForDomains([NOBODY, ...view.hosts].join(","));
}
