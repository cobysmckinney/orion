// Personal decisions are local. Store only owner-scoped fingerprints,
// decision states, expiry times and revisions. No message or calendar access.
import { createHash, randomUUID } from "node:crypto";
import { BRIEF_DECISIONS_PATH } from "./constants.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { findJob, isBotJob } from "./schedule.js";
import { briefDecision } from "./daily-brief.js";
import { isBotId } from "./bot-tasks.js";

const MAX_ITEMS = 256;
const MAX_TOTAL = 2048;
const validKey = key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key);
const digest = value => createHash("sha256").update(value).digest("hex");
const parseObject = jsonObjectParser("Invalid daily brief decisions.");
const invalid = () => new Error("Invalid daily brief decision.");

function ownerKey(botId) {
  if (botId === null) return digest("main");
  const bot = isBotId(botId) && findJob(botId);
  if (!isBotJob(bot)) throw new Error("That bot is no longer available.");
  return digest(bot.id + "/" + bot.created_at);
}

function active(row, now) {
  if (!validKey(row?.owner) || !validKey(row.key) || typeof row.revision !== "string" || row.revision.length !== 36) return false;
  return row.action === "snooze" ? Number.isSafeInteger(row.until) && row.until > now && row.until <= 8.64e15
    : (row.action === "resolve" || row.action === "dismiss") && row.until === null;
}

const view = ({ action, until, revision, hideUntilChanged }) => ({
  action, until, revision, ...(action === "dismiss" && hideUntilChanged === true && { hideUntilChanged: true }),
});

export function createBriefDecisions({ path = BRIEF_DECISIONS_PATH, now = Date.now } = {}) {
  const store = defineStore({
    name: "brief-decisions", path, empty: () => ({ items: [] }),
    parse(text) {
      const data = parseObject(text);
      if (!Array.isArray(data.items)) throw invalid();
      return data;
    },
  });

  function status(botId, ids) {
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every(validKey)) throw invalid();
    const owner = ownerKey(botId);
    const wanted = new Map(ids.map(id => [digest(owner + id), id]));
    const time = now();
    const result = {};
    for (const row of store.read().items.slice(0, MAX_TOTAL)) {
      if (row?.owner === owner && wanted.has(row.key) && active(row, time)) result[wanted.get(row.key)] = view(row);
    }
    return result;
  }

  async function change(botId, id, action, date, expected) {
    if (!validKey(id) || (expected !== null && (typeof expected !== "string" || expected.length !== 36))) throw invalid();
    const owner = ownerKey(botId);
    const key = digest(owner + id);
    let decision = null;
    await store.updateAsync(saved => {
      if (owner !== ownerKey(botId)) throw invalid();
      const time = now();
      const fields = briefDecision(action, date, time);
      const items = saved.items.slice(0, MAX_TOTAL).filter(row => active(row, time));
      const matches = row => row.owner === owner && row.key === key;
      const prior = items.find(matches);
      if ((prior?.revision ?? null) !== expected || (action === "undo" && !prior)) {
        throw new Error("This brief item changed. Review it before trying again.");
      }
      const rows = items.filter(row => !matches(row));
      if (fields) {
        decision = { ...fields, revision: randomUUID() };
        rows.unshift({ owner, key, ...decision });
      }
      let count = 0;
      return { ...saved, items: rows.filter(row => row.owner !== owner || ++count <= MAX_ITEMS).slice(0, MAX_TOTAL) };
    });
    return decision;
  }
  return { status, change };
}
