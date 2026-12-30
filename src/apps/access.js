// The connected-app service, watch adapters and account editor share one
// grant. Only the host binds the ids from Settings to existing profiles.
import { createHash } from "node:crypto";
import { plainLine } from "../approval-wording.js";
import { MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { isBotJob, MAX_BOTS, ownerOf } from "../bot-tasks.js";
import { isDailyBrief } from "../daily-brief.js";
import { grantOwner, sameOwner, validDate, validOwner } from "../grant-owner.js";
import { readJobs } from "../schedule.js";
import { AppProblem } from "./request.js";

const MAIN = MAIN_BOT_IDENTITY.id;
const invalid = () => new AppProblem("Choose one or more current bots in Settings, Accounts.", "invalid");

export function validSelection(selection) {
  return Array.isArray(selection) && selection.length > 0 && selection.length <= MAX_BOTS + 1 &&
    selection.every(item => item && validOwner(item.owner) && (item.owner === MAIN ? item.created === null : validDate(item.created))) &&
    new Set(selection.map(item => item.owner)).size === selection.length;
}

export function selectBots(ids, jobs = readJobs()) {
  if (ids === null) return undefined; // All bots, including future ones.
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BOTS + 1 || new Set(ids).size !== ids.length) throw invalid();
  return Array.from(ids, id => {
    const bot = grantOwner(id, jobs);
    if (!bot) throw invalid();
    return { owner: id, created: bot.created };
  });
}

export function canUseAccount(record, botId) {
  if (record.botAccess === undefined) return true;
  const id = botId === null ? MAIN : botId;
  const grant = record.botAccess.find(item => item.owner === id);
  return !!grant && sameOwner(grant, grantOwner(id));
}

// Show only names and dependencies. Some tasks choose their sources at
// run time. Include those as possible users without copying instructions.
function taskView(job) {
  if (!job.schedule || (!job.enabled && job.last_status !== "running")) return [];
  const gmail = job.kind === "gmail" || job.event?.source === "gmail";
  const brief = isDailyBrief(job);
  if (brief && job.briefSource !== "google") return [];
  const requires = gmail || brief ? "google" : job.event?.source === "linear" ? "linear" : null;
  if (!requires && job.kind && !isBotJob(job) && job.event?.action !== "run") return [];
  return [{ id: job.id, owner: ownerOf(job) ?? MAIN, name: plainLine(job.name, 100),
    ...(requires && { requires }) }];
}

export function accessRoster(jobs = readJobs()) {
  const owners = [grantOwner(MAIN), ...jobs.filter(isBotJob).map(job => grantOwner(job.id, jobs)).filter(Boolean)];
  const bots = owners.map(({ owner: id, name }) => ({
    id, name: owners.some(other => other.owner !== id && other.name === name) ? name + " · " + id : name,
  }));
  const tasks = jobs.flatMap(taskView);
  return { jobs, bots, tasks,
    selected: selection => selection === undefined ? null :
      owners.filter(bot => selection.some(item => sameOwner(item, bot))).map(bot => bot.owner),
    // Bind the review to this sign-in and the owners and tasks shown.
    // The account reference itself never crosses the desktop bridge.
    revision: record => createHash("sha256").update(JSON.stringify([
      record.ref, record.botAccess, record.scheduled, owners, tasks,
    ])).digest("hex"),
  };
}
