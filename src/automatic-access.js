// A pause can begin and end between two idle checks, or while a worker
// is running in another process. Keep a revision of the permission that
// allowed a check. It is independent of the bot's identity and daily limits.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { CONFIG_DIR } from "./constants.js";
import { readTunables, schedulingRevision } from "./config.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { messageStamp } from "./reply-watch.js";

export const PREFERENCES_PATH = join(CONFIG_DIR, "desktop-preferences.json");
export const parsePreferences = jsonObjectParser("Not a preferences file.");
export const preferencesStore = path => defineStore({ name: "desktop-preferences", path, parse: parsePreferences });
const desktop = preferencesStore(PREFERENCES_PATH);

// Called under the preferences lock. A mute takes effect immediately
// via the setting itself. On resuming, discard the old file observations
// for just the affected bots. Disabling actions still allows messages.
export function recordResumes(previous, changes, next) {
  if ((!previous.automaticFollowUps && changes.automaticFollowUps) ||
      (!previous.automaticActions && changes.automaticActions)) {
    next.automaticResumes = { all: randomUUID() };
    return;
  }
  const unmuted = [
    ...previous.mutedFollowUps.filter(id => changes.mutedFollowUps && !changes.mutedFollowUps.includes(id)),
    ...previous.mutedActions.filter(id => changes.mutedActions && !changes.mutedActions.includes(id)),
  ];
  if (!unmuted.length) return;
  next.automaticResumes = { ...next.automaticResumes };
  for (const id of unmuted) next.automaticResumes[id] = randomUUID();
}

export function readAutomaticAccess() {
  const saved = desktop.read();
  return { resumed: saved.automaticResumes, scheduler: schedulingRevision(), folders: saved.automaticFolders,
    automaticFollowUps: saved.automaticFollowUps, automaticActions: saved.automaticActions,
    mutedFollowUps: Array.isArray(saved.mutedFollowUps) ? saved.mutedFollowUps : [],
    mutedActions: Array.isArray(saved.mutedActions) ? saved.mutedActions : [] };
}

// Run now temporarily enables a paused or quiet bot for just that one
// request. The bot's own follow-up permission is independent of it.
export const subscribed = (bot, prefs) => bot?.enabled === true && !bot.pause_after_run && bot.outreach_since !== null &&
  prefs.automaticFollowUps === true && !prefs.mutedFollowUps?.includes(bot.id);

export function backgroundAllowed(preferences, policy) {
  return preferences.automaticFollowUps === true && !policy.disableScheduledRuns && readTunables().tunables.schedulerEnabled === true;
}

export function accessRevision(bot, { resumed, scheduler } = readAutomaticAccess()) {
  const revisions = [scheduler, resumed?.all, resumed?.[bot.id], bot.automatic_resume];
  // Keep observations from installations that have never paused.
  return revisions.some(Boolean) ? messageStamp(JSON.stringify(revisions)) : undefined;
}
