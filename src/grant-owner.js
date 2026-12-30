// The same identity owns scoped approvals and connected-app access. A
// rename keeps the grant. A reused id, ambiguous owner or lost bot cannot.
import { plainLine } from "./approval-wording.js";
import { MAIN_BOT_IDENTITY } from "./bot-mentions.js";
import { isBotId, isBotJob } from "./bot-tasks.js";
import { readJobs } from "./schedule.js";

export const validOwner = id => id === MAIN_BOT_IDENTITY.id || isBotId(id);
export const validDate = value => typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value));
export const sameOwner = (a, b) => a.owner === b?.owner && a.created === b.created;

export function grantOwner(id, jobs) {
  if (id === MAIN_BOT_IDENTITY.id) return { owner: id, created: null, name: MAIN_BOT_IDENTITY.name };
  if (!isBotId(id)) return null;
  const matches = (jobs ?? readJobs()).filter(job => job.id === id && isBotJob(job));
  const bot = matches.length === 1 && matches[0];
  if (!validDate(bot?.created_at)) return null;
  return { owner: id, created: bot.created_at, name: plainLine(bot.name, 100) || id };
}
