// A scope owns tabs. A profile owns sign-ins and visited pages. Multiple
// scopes (a bot and its scheduled runs) can use the same profile, while
// never gaining access to one another's live tabs. The desktop host picks
// the mapping before a page opens, never the renderer or the model.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BROWSER_PROFILE_DIR } from "../constants.js";
import { childDirectory, checkProfileKey } from "../bot-computer.js";
import { createVisitStore } from "../browser/visits.js";
import { keepPrivate } from "../browser/folder-access.js";
import { createProfileClearing } from "./browser-clearing.js";

// A bot can switch to shared sign-ins and still have its old profile.
// Only expose whether there is a dedicated folder, never the key or its contents.
export function hasBotProfile(key, root = BROWSER_PROFILE_DIR) {
  if (!key) return false;
  try { return existsSync(join(root, "bots", checkProfileKey(key))); }
  catch { return false; }
}

// forgetSignIns(session): HTTP sign-ins, which clearStorageData leaves.
// claim and borrow: see createProfileClearing (src/desktop/browser-clearing.js).
export function createBrowserProfiles({ root, visits, computerForChat, open, claim, borrow = work => work(), forgetSignIns = async () => {} }) {
  const scopes = new Map();
  const shared = { key: null, path: root, visits };
  const profiles = new Map([[null, shared]]);
  const clearing = createProfileClearing({ root, claim, borrow });
  // What Chromium has open, by profile key: clearing at quit comes after dispose.
  const sessions = new Map();

  function profileFor(key) {
    let profile = profiles.get(key);
    if (!profile) {
      claim();
      const created = !hasBotProfile(key, root);
      const parent = childDirectory(root, "bots", key);
      keepPrivate(parent, { created });
      profile = { key, path: childDirectory(parent, "sites"), visits: createVisitStore({ path: join(parent, "visits.json") }) };
      profiles.set(key, profile);
    }
    if (profile.clearing) throw new Error("This bot’s browser data is being cleared.");
    return profile;
  }

  function bind(scope, computer) {
    if (scopes.has(scope)) return scopes.get(scope);
    const profile = profileFor(computer?.profile == null ? null : checkProfileKey(computer.profile));
    const binding = { profile, folder: computer?.folder ?? null };
    scopes.set(scope, binding);
    return binding;
  }

  function resolve(scope) {
    if (scopes.has(scope)) return scopes.get(scope);
    if (scope.startsWith("run:")) throw new Error("This run's browser is closed.");
    return bind(scope, scope.startsWith("chat:") ? computerForChat(scope.slice(5)) : null);
  }

  function sessionFor(profile) {
    if (!profile.session) {
      claim();
      clearing.beforeOpen(profile.key);
      profile.session = open(profile.path);
      sessions.set(profile.key, profile.session);
    }
    return profile.session;
  }

  // The profile a scope uses, without making or claiming it.
  function keyOf(scope) {
    if (scopes.has(scope)) return scopes.get(scope).profile.key;
    const key = scope.startsWith("chat:") ? computerForChat(scope.slice(5))?.profile : null;
    return key == null ? null : checkProfileKey(key);
  }

  async function clearSites(profile) {
    const active = sessionFor(profile);
    await active.clearStorageData();
    await active.clearCache();
    await forgetSignIns(active);
  }

  return {
    bindRun: bind,
    // Never create or claim a profile just to draw the panel.
    ownBrowser: scope => scopes.has(scope) ? scopes.get(scope).profile !== shared : undefined,
    end: scope => scopes.delete(scope),
    openSessions: () => [...profiles.values()].map(profile => profile.session).filter(Boolean),
    session: scope => sessionFor(resolve(scope).profile),
    history: scope => resolve(scope).profile.visits,
    downloads(scope, fallback) {
      const { folder } = resolve(scope);
      return folder ? childDirectory(folder, "Downloads") : fallback;
    },
    // Capture the profile now. The user may switch bots while clearing it.
    async clear(scope, forgetHistory, tabs, all, expectedOwn) {
      const { profile } = resolve(scope);
      if (expectedOwn !== undefined && expectedOwn !== (profile !== shared)) {
        throw new Error("The browser profile has changed. Check the bot’s sign-ins and try again.");
      }
      if (all) await clearSites(profile);
      for (const [key, binding] of scopes) if (binding.profile === profile) forgetHistory(key);
      await profile.visits.clear();
      if (all) for (const tab of tabs.values()) {
        if (scopes.get(tab.scope)?.profile === profile && !tab.unloaded && !tab.view.webContents.isDestroyed()) tab.restorePage();
      }
    },
    // Only the desktop can request this, after closing the bot. Never
    // fall back to shared storage, reopen tabs or read any page data.
    async clearBot(key) {
      checkProfileKey(key);
      if (!hasBotProfile(key, root)) return;
      const profile = profileFor(key);
      if ([...scopes.values()].some(binding => binding.profile === profile)) {
        throw new Error("This bot’s browser is still in use. Wait for its tasks to finish and try again.");
      }
      profile.clearing = true;
      try {
        await clearSites(profile);
        await profile.visits.clear();
      } finally { profile.clearing = false; }
    },
    // Whether the profile clears its sign-ins at quit: { ownBrowser, on, pending, lost }.
    async clearOnQuit(scope) {
      const key = keyOf(scope);
      return { ownBrowser: key !== null, ...await clearing.view(key) };
    },
    async setClearOnQuit(scope, on, expectedOwn) {
      const key = keyOf(scope);
      if (expectedOwn !== (key !== null)) throw new Error("The browser profile has changed. Check the bot’s sign-ins and try again.");
      await clearing.set(key, on);
    },
    tidy: clearing.tidy,
    clearAtQuit: options => clearing.atQuit(sessions, options),
    dispose(onDownload) {
      for (const profile of profiles.values()) {
        profile.session?.off?.("will-download", onDownload);
        profile.visits.flush();
      }
      scopes.clear();
      profiles.clear();
    },
  };
}
