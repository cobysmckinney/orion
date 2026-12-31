// The tool groups the user chose for a bot to start with (Starting tools in
// its settings, #1626). They load with the first request of its chats and
// scheduled runs, through the hook that loads them for a cue in a message
// (featureRequiredGroups, src/features/index.js), and only while they can be
// used. Loading grants nothing: every call is still checked.
//
// Kept on the bot in schedule.json as starting_tools, a list of group ids.
// 6.4 and earlier 27.x ignore the field and write it back. An id this release
// does not know (a feature of another release, a Lab since removed) stays.
import { findBot } from "./bots.js";
import { isBotJob } from "./bot-tasks.js";
import { updateJobsAsync } from "./schedule.js";

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_GROUPS = 32;

export function savedStartingTools(bot) {
  if (!Array.isArray(bot?.starting_tools)) return [];
  return [...new Set(bot.starting_tools.filter((id) => typeof id === "string" && ID.test(id)))].slice(0, MAX_GROUPS);
}

// Read for every message, so a change counts from the next one. A schedule
// file that cannot be read only costs the step that loads the tools.
export function startingTools(botId) {
  if (!botId) return [];
  try { return savedStartingTools(findBot(botId)); } catch { return []; }
}

// Adds or removes one group. Only that group: another window or process may
// have changed the rest of the bot, and its other groups, in the meantime.
export async function chooseStartingTool(botId, group, on) {
  if (typeof group !== "string" || !ID.test(group)) throw new Error("Choose a tool group.");
  let found = false;
  await updateJobsAsync((jobs) => jobs.map((job) => {
    if (job.id !== botId || !isBotJob(job)) return job;
    found = true;
    const others = savedStartingTools(job).filter((id) => id !== group);
    if (on && others.length >= MAX_GROUPS) throw new Error(`Choose at most ${MAX_GROUPS} tool groups.`);
    const { starting_tools, ...rest } = job;
    const chosen = on ? [...others, group] : others;
    return chosen.length ? { ...rest, starting_tools: chosen } : rest;
  }));
  if (!found) throw new Error("That bot no longer exists.");
}
