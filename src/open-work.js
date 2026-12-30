// A private checklist, separate from the schedule, learning and the
// follow-up log. The title is the only text copied from a conversation.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isBotId } from "./bot-tasks.js";
import { OPEN_WORK_DIR } from "./constants.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { containsSecret } from "./learning/redact.js";

export const WORK_LIMIT = 64;
export const RETIRED_LIMIT = 256;
const parse = jsonObjectParser("Invalid Open work list.");
const id = value => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const stamp = value => typeof value === "string" && /^[\w-]{43}$/.test(value);
const source = value => value && [value.conversation, value.exchange, value.suggestion].every(stamp) &&
  Number.isSafeInteger(value.observed) && value.observed >= 0;
const valid = item => item && id(item.id) && id(item.revision) && item.title && workTitle(item.title) === item.title &&
  typeof item.done === "boolean" && (item.source === undefined || source(item.source)) &&
  (item.linked === undefined || (item.linked === true && !item.done && item.source));

export function workTitle(text) {
  if (typeof text !== "string" || text.length > 140 || !text.isWellFormed() ||
      /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|:\/\/|www\.|mailto:|\]\s*\(/i.test(text) || containsSecret(text)) return "";
  return text.trim();
}

export function openWorkStore(botId) {
  if (botId !== "main" && !isBotId(botId)) throw new Error("Invalid bot.");
  const path = join(OPEN_WORK_DIR, botId + ".json");
  return defineStore({
    name: "open-work",
    path() {
      const directory = lstatSync(OPEN_WORK_DIR, { throwIfNoEntry: false });
      if (directory && !directory.isDirectory()) throw new Error("Open work needs a private folder.");
      for (const name of [path, path + ".bak"]) {
        const file = lstatSync(name, { throwIfNoEntry: false });
        if (file && (!file.isFile() || file.nlink > 1)) throw new Error("Open work needs a private file.");
      }
      return path;
    },
    empty: () => ({ items: [], retired: [] }),
    parse(text) {
      const value = parse(text);
      if (!stamp(value.owner) || !Array.isArray(value.items) || value.items.length > WORK_LIMIT ||
          !value.items.every(valid) || new Set(value.items.map(item => item.id)).size !== value.items.length ||
          !Array.isArray(value.retired) || value.retired.length > RETIRED_LIMIT || !value.retired.every(source)) {
        throw new Error("Invalid Open work list.");
      }
      return value;
    },
  });
}
