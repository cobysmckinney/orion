// The desktop window's own preferences (#748, #749), in
// ~/.edith/desktop-preferences.json: a file of its own that no older release
// reads (#826), so 6.4 run on this data neither warns about unknown config
// keys nor drops them when it saves.
//
//   autoDoneDays  a chat left idle this many days becomes Done by itself
//                 (0: never). Never a chat at work, waiting on the user, with
//                 a result not yet seen, kept, a bot's or waiting in its browser
//                 (chats.js autoDone).
//   modelDone     Gizmo may suggest Finish after a reply (on unless
//                 turned off). Only the user can accept that suggestion.
//   showUsage     tokens and cost under each reply and in the chat's menu.
//                 New installs start with it off, an existing install keeps
//                 the figures it always showed.
//   theme         "system", "light" or "dark" (#747): the window's colours,
//                 applied through nativeTheme.themeSource before it opens.
//                 Text size is not here: it is the zoom level in
//                 desktop-zoom.json, which Ctrl+= and Ctrl+- also change.
//   botLooks      preset or custom avatars, keyed by bot id or "main"
//   animateBots   avatar motion (the system's reduced motion still wins)
//   pinnedBots    bot ids in sidebar pin order
//   automaticFollowUps  allow bots to decide when to message first
//   mutedFollowUps      bots excluded from automatic follow-ups
//   automaticActions   allow follow-ups to include private work
//   mutedActions       bots allowed to follow up only with a message
//   automaticResumes   local revisions of the permissions above, never exported
//   automaticFolders   device-local fingerprints of explicitly watched folders
//   botGroups     sidebar group names and ordered bot ids
//
// The file is written whole on the first start that has none, so an install
// that is new then stays new; fields it does not know are kept on save.
import { existsSync, readdirSync } from "node:fs";
import { PREFERENCES_PATH, parsePreferences, preferencesStore, recordResumes } from "../automatic-access.js";
import { CONFIG_PATH, USAGE_PATH, SESSION_DIR, PROVIDERS_PATH } from "../constants.js";
import { botLooks } from "./renderer/bot-appearance.js";
import { botPins } from "./renderer/bot-pins.js";
import { botGroups, moveToGroup } from "../bot-groups.js";
import { isBotId, MAX_BOTS } from "../bot-tasks.js";
import { MAIN_BOT_IDENTITY } from "../bot-mentions.js";

export { PREFERENCES_PATH };
// The choices Settings, Behavior offers for automatic Done, in days.
export const AUTO_DONE_CHOICES = Object.freeze([0, 1, 3, 7, 14, 30]);
export const DEFAULT_AUTO_DONE_DAYS = 7;
// Theme in Settings, General, Appearance; "system" follows the computer.
export const THEMES = Object.freeze(["system", "light", "dark"]);
// Public keys in the preferences view. Exports use saved fields only.
// automaticChoiceMade is derived from the saved follow-up choice.
// test/data-transfer.test.js fails when a name here looks like a secret.
export const PREFERENCE_KEYS = Object.freeze(["autoDoneDays", "showUsage", "modelDone", "theme", "botLooks", "animateBots", "botGroups", "pinnedBots",
  "automaticChoiceMade", "automaticFollowUps", "mutedFollowUps", "automaticActions", "mutedActions"]);

function mutedBots(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(id => id === MAIN_BOT_IDENTITY.id || isBotId(id)))].slice(0, MAX_BOTS + 1);
}

// Keep unknown top-level fields for other releases. Never copy arbitrary
// nested data as an avatar, even from a hand-edited import or old storage.
function portableCopy(value) {
  const copy = { ...value };
  // Local observations are not part of an exported preference.
  delete copy.automaticResumes;
  delete copy.automaticFolders;
  delete copy.automaticChoiceMade;
  if (Object.hasOwn(value, "botLooks")) copy.botLooks = botLooks(value.botLooks);
  if (Object.hasOwn(value, "pinnedBots")) copy.pinnedBots = botPins(value.pinnedBots);
  if (Object.hasOwn(value, "mutedFollowUps")) copy.mutedFollowUps = mutedBots(value.mutedFollowUps);
  if (typeof copy.automaticFollowUps !== "boolean") delete copy.automaticFollowUps;
  if (Object.hasOwn(value, "mutedActions")) copy.mutedActions = mutedBots(value.mutedActions);
  if (typeof copy.automaticActions !== "boolean") delete copy.automaticActions;
  if (Object.hasOwn(value, "botGroups")) copy.botGroups = botGroups(value.botGroups);
  if (typeof copy.animateBots !== "boolean") delete copy.animateBots;
  return copy;
}

export function portablePreferences(text) {
  return portableCopy(parsePreferences(text));
}

// Writes imported preferences through the store, under its lock.
export function restorePreferences(value, path = PREFERENCES_PATH) {
  preferencesStore(path).replace(portableCopy(value));
}

// Whether Gizmo was used here before this file existed: a setting, a
// provider, a usage ledger or a saved conversation. A first launch has none.
export function existingInstall({ config = CONFIG_PATH, providers = PROVIDERS_PATH, usage = USAGE_PATH, sessions = SESSION_DIR } = {}) {
  if ([config, providers, usage].some((path) => existsSync(path))) return true;
  try { return readdirSync(sessions).some((name) => name.endsWith(".json")); } catch { return false; }
}

// The preferences as the window uses them, from what is saved (missing or
// unusable values are the defaults; fresh: what a new install starts with).
export function preferencesView(saved = {}, { fresh = true } = {}) {
  const days = Number.isInteger(saved.autoDoneDays) && AUTO_DONE_CHOICES.includes(saved.autoDoneDays) ? saved.autoDoneDays : DEFAULT_AUTO_DONE_DAYS;
  const showUsage = typeof saved.showUsage === "boolean" ? saved.showUsage : !fresh;
  const modelDone = saved.modelDone !== false;
  const theme = THEMES.includes(saved.theme) ? saved.theme : "system";
  // null lets the window migrate its old localStorage choices once. An
  // explicit empty map or false always wins, including after an import.
  return { autoDoneDays: days, showUsage, modelDone, theme,
    automaticChoiceMade: typeof saved.automaticFollowUps === "boolean",
    automaticFollowUps: saved.automaticFollowUps === true, mutedFollowUps: mutedBots(saved.mutedFollowUps),
    automaticActions: saved.automaticActions === true, mutedActions: mutedBots(saved.mutedActions),
    pinnedBots: botPins(saved.pinnedBots),
    botLooks: saved.botLooks == null ? null : botLooks(saved.botLooks),
    animateBots: typeof saved.animateBots === "boolean" ? saved.animateBots : null,
    botGroups: botGroups(saved.botGroups) };
}

// A change from the renderer, checked whole before anything is saved.
export function checkPreferenceChanges(changes) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new Error("Invalid preferences.");
  const checked = {};
  for (const [key, value] of Object.entries(changes)) {
    if (key === "autoDoneDays") {
      if (!Number.isInteger(value) || !AUTO_DONE_CHOICES.includes(value)) throw new Error("Choose when inactive work moves to Done.");
      checked.autoDoneDays = value;
    } else if (key === "showUsage") {
      if (typeof value !== "boolean") throw new Error("Invalid usage setting.");
      checked.showUsage = value;
    } else if (key === "modelDone") {
      if (typeof value !== "boolean") throw new Error("Invalid Done setting.");
      checked.modelDone = value;
    } else if (key === "theme") {
      if (!THEMES.includes(value)) throw new Error("Choose System, Light or Dark.");
      checked.theme = value;
    } else if (key === "botLooks") {
      checked.botLooks = botLooks(value, { strict: true });
    } else if (key === "pinnedBots") {
      checked.pinnedBots = botPins(value, { strict: true });
    } else if (key === "automaticFollowUps" || key === "automaticActions") {
      if (typeof value !== "boolean") throw new Error("Invalid automatic follow-up setting.");
      checked[key] = value;
    } else if (key === "mutedFollowUps" || key === "mutedActions") {
      const ids = mutedBots(value);
      if (!Array.isArray(value) || ids.length !== value.length) throw new Error("Choose different bots to mute.");
      checked[key] = ids;
    } else if (key === "botGroups") {
      checked.botGroups = botGroups(value, { strict: true });
    } else if (key === "animateBots") {
      if (typeof value !== "boolean") throw new Error("Invalid avatar motion setting.");
      checked.animateBots = value;
    } else throw new Error("Unknown preference.");
  }
  return checked;
}

// path: the file; isExisting(): whether this is an install used before
// (existingInstall), asked only when the file is first written.
export function createPreferences({ path = PREFERENCES_PATH, isExisting = existingInstall } = {}) {
  const store = preferencesStore(path);
  let fresh = null;
  return {
    path,
    // Writes the file on the first start without one: showUsage records
    // whether this install is new. Safe to call on every start.
    async ensure() {
      await store.updateAsync((saved) => {
        if (typeof saved.showUsage === "boolean") return undefined;
        return { ...saved, showUsage: isExisting() };
      });
      return this.read();
    },
    read() {
      const saved = store.read();
      if (fresh === null) fresh = typeof saved.showUsage !== "boolean" && !isExisting();
      return preferencesView(saved, { fresh });
    },
    // Saves checked changes and returns the new view. guard(view) may throw
    // to refuse them, seeing under the lock what is saved now.
    async set(changes, { guard } = {}) {
      const checked = checkPreferenceChanges(changes);
      const saved = await store.updateAsync(current => {
        const view = preferencesView(current, { fresh: false });
        guard?.(view);
        const next = { ...current, ...checked };
        recordResumes(view, checked, next);
        return next;
      });
      return preferencesView(saved, { fresh: false });
    },
    // A confirmed deletion in a chat or Bot settings is final. Never infer
    // one from a missing row in the directory. Read all fields under lock.
    async forgetBot(id) {
      if (!isBotId(id)) throw new Error("Invalid bot id.");
      await store.updateAsync(current => {
        const groups = moveToGroup(botGroups(current.botGroups), id, null);
        const pins = botPins(current.pinnedBots);
        const muted = mutedBots(current.mutedFollowUps);
        const messagesOnly = mutedBots(current.mutedActions);
        const hasLook = Object.hasOwn(current.botLooks ?? {}, id);
        const resumed = Object.hasOwn(current.automaticResumes ?? {}, id);
        const watches = Object.hasOwn(current.automaticFolders ?? {}, id);
        if (!groups && !hasLook && !resumed && !watches && !pins.includes(id) && !muted.includes(id) && !messagesOnly.includes(id)) return undefined;
        const next = { ...current };
        if (watches) {
          next.automaticFolders = { ...current.automaticFolders };
          delete next.automaticFolders[id];
        }
        if (resumed) {
          next.automaticResumes = { ...current.automaticResumes };
          delete next.automaticResumes[id];
        }
        if (groups) next.botGroups = groups;
        if (pins.includes(id)) next.pinnedBots = pins.filter(pin => pin !== id);
        if (muted.includes(id)) next.mutedFollowUps = muted.filter(botId => botId !== id);
        if (messagesOnly.includes(id)) next.mutedActions = messagesOnly.filter(botId => botId !== id);
        if (hasLook) {
          next.botLooks = { ...current.botLooks };
          delete next.botLooks[id];
        }
        return next;
      });
    },
  };
}
