import { AppProblem } from "./request.js";
import { firstPage, one } from "./services-common.js";

// The host checks the tool arguments and handles credentials. Keep the app
// boundary narrow in the other direction too, including for HTTP 200 errors.
export function unexpected() {
  throw new AppProblem("The app returned an unexpected response.");
}

export function text(value, size = 240) {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return clean.length > size ? clean.slice(0, size - 1).toWellFormed() + "…" : clean || undefined;
}

function isId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_@.+:=-]{1,256}$/.test(value) && value !== "." && value !== "..";
}

// Some providers return integer IDs. Never stringify an object or silently
// truncate an ID the caller might use in a second request.
export function key(value) {
  if (Number.isSafeInteger(value)) return String(value);
  if (!isId(value)) unexpected();
  return value;
}

export function account(id, name) {
  const fallback = key(id);
  return text(name, 100)?.replace(/\s+/g, " ") || text(fallback, 100);
}

// Never forward signed query parameters, credentials, or off-site links.
export function link(value, ...hosts) {
  if (typeof value !== "string" || value.length > 1024 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts.includes(url.hostname)) return undefined;
  return url.origin + url.pathname;
}

const compact = project => row => Object.fromEntries(Object.entries(project(row)).filter(([, value]) => value !== undefined));

export const items = (rows, limit, project, pagination) => firstPage(rows, limit, compact(project), pagination);
export const detail = (row, project) => one(row, compact(project));

export function action(description, required, optional, run) {
  return { description, required, optional, async run(args, request) {
    const { limit = 10, id, parent, query } = args;
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new AppProblem("Use a limit from 1 to 25.");
    for (const field of required) {
      if (typeof args[field] !== "string" || !args[field].trim()) throw new Error(`Provide a value for ${field}.`);
    }
    for (const value of [id, parent]) {
      if (value != null && value !== "" && !isId(value)) throw new AppProblem("Use an ID returned by the app.");
    }
    if (query != null && (typeof query !== "string" || query.length > 500)) throw new AppProblem("Use up to 500 characters for the query.");
    return run({ id, parent, limit, query: query?.trim() }, request);
  } };
}
