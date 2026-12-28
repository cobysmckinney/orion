import { AppProblem } from "./request.js";

// The caller owns authentication, transport and argument validation. Each
// adapter further restricts IDs where the service also has named routes.
export function action(description, required, optional, run) {
  return { description, required, optional, run };
}

export function get(request, url, parameters = {}, headers) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(parameters)) {
    if (value != null && value !== "") query.set(name, value);
  }
  return request({ method: "GET", url: query.size ? `${url}?${query}` : url, ...(headers ? { headers } : {}) });
}

export function segment(value, pattern = /^[a-zA-Z0-9_.-]+$/) {
  if (typeof value !== "string" || value.length > 256 || value === "." || value === ".." || !pattern.test(value)) {
    throw new AppProblem("Invalid ID for this app.");
  }
  return encodeURIComponent(value);
}

export const numeric = value => segment(value, /^\d+$/);

function invalidResponse() {
  throw new AppProblem("The app returned an unexpected response.");
}

export function array(value) {
  return Array.isArray(value) ? value : invalidResponse();
}

export function list(rows, limit, project) {
  return { items: array(rows).slice(0, limit).map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) invalidResponse();
    return project(row);
  }) };
}

export const one = (row, project) => list([row], 1, project);

// A capped page is never proof that the list ends there. Project only
// requested rows and never expose or follow a provider's next-page URL.
export function firstPage(rows, limit, project, { more, total, next } = {}) {
  const { items } = list(rows, limit, project);
  const counted = Number.isSafeInteger(total) && total >= items.length;
  if (rows.length > limit || more === true || (counted && total > items.length) || (typeof next === "string" && next)) {
    return { items, more: true };
  }
  if (more === false || counted || next === null || next === "") return { items, more: false };
  return { items, more: null, ...(items.length === limit ? { note: "Result limit reached. More items may exist." } : {}) };
}

export function text(value, max = 240) {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean || undefined;
}

export const label = value => text(value, 96) || invalidResponse();

// Keep only the selected scalars. Even a field normally containing a string
// must never pass a nested provider response through to the tool.
export function item(id, fields) {
  if (Number.isSafeInteger(id)) id = String(id);
  if (typeof id !== "string" || !/^[a-zA-Z0-9_@.+:=-]{1,256}$/.test(id) || id === "." || id === "..") invalidResponse();
  const result = { id };
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") {
      const clean = text(value, key === "url" ? 1024 : key === "description" ? 1200 : 240);
      if (clean) result[key] = clean;
    } else if (Number.isFinite(value) || typeof value === "boolean") result[key] = value;
  }
  return result;
}

// Links are output only. Avoid forwarding credentials, signed query strings
// and fragments, and keep service links on the expected web origin.
export function link(value, host) {
  if (typeof value !== "string" || value.length > 1024 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
  if (host && url.hostname !== host && !(host === "monday.com" && url.hostname.endsWith(".monday.com"))) return undefined;
  const clean = url.origin + url.pathname;
  if (clean.length <= 1024) return clean;
}
