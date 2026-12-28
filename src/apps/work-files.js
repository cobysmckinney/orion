import { APP_INFO } from "./directory.js";
import { AppProblem } from "./request.js";
import { isRecord } from "../is-record.js";
import { account, action, detail, items, key, text, unexpected } from "./work-common.js";

const airtableApi = "https://api.airtable.com/v0";

function airtablePath(base, table) {
  if (!/^app[a-zA-Z0-9]+$/.test(base) || (table !== undefined && !/^tbl[a-zA-Z0-9]+$/.test(table))) {
    throw new AppProblem("Use Airtable base and table IDs from the lists.");
  }
  return encodeURIComponent(base) + (table === undefined ? "" : "/" + encodeURIComponent(table));
}

// Airtable columns have arbitrary names and shapes. Keep only a few simple
// cells. Omit credential columns, attachment links and collaborator objects.
function cells(fields) {
  if (!isRecord(fields)) unexpected();
  const result = [];
  for (const [column, value] of Object.entries(fields)) {
    if (/password|passcode|secret|token|api[_ -]?key|credential|authorization|cookie|private[_ -]?key/i.test(column)) continue;
    if (typeof value === "string" && /https?:\/\//i.test(value)) continue;
    const name = text(column, 64);
    const cell = Number.isFinite(value) || typeof value === "boolean" ? value : text(value, 160);
    if (name && cell !== undefined) result.push({ name, value: cell });
    if (result.length === 6) break;
  }
  return result;
}

export const airtable = {
  ...APP_INFO.airtable,
  setup: "Create a personal access token with schema.bases:read and data.records:read. Grant it access only to the bases you need.",
  help: "https://support.airtable.com/docs/creating-personal-access-tokens",
  hosts: ["api.airtable.com"], auth: "bearer",
  async check(request) {
    const user = await request({ url: airtableApi + "/meta/whoami" });
    const id = key(user?.id);
    if (!/^usr[a-zA-Z0-9]+$/.test(id)) unexpected();
    return account(id, "Airtable " + id);
  },
  actions: {
    list_bases: action("List the Airtable bases this token can access.", [], [], async ({ limit }, request) => {
      const result = await request({ url: airtableApi + "/meta/bases" });
      return items(result?.bases, limit, base => ({
        id: key(base.id), name: text(base.name), url: "https://airtable.com/" + airtablePath(base.id),
      }), { next: result?.offset });
    }),
    list_tables: action("List tables in a base. Set parent to the Airtable base ID starting with app.", ["parent"], [], async ({ parent, limit }, request) => {
      const result = await request({ url: `${airtableApi}/meta/bases/${airtablePath(parent)}/tables` });
      return items(result?.tables, limit, table => ({
        id: key(table.id), name: text(table.name), url: "https://airtable.com/" + airtablePath(parent, table.id),
      }), { more: false });
    }),
    list_records: action("Preview up to six simple cells per record. Set parent to the base ID and id to the table ID starting with tbl.", ["parent", "id"], [], async ({ parent, id, limit }, request) => {
      const path = airtablePath(parent, id);
      const params = new URLSearchParams({ pageSize: limit, maxRecords: limit });
      const result = await request({ url: `${airtableApi}/${path}?${params}` });
      return items(result?.records, limit, record => ({
        id: key(record.id), fields: cells(record.fields), url: `https://airtable.com/${path}/${encodeURIComponent(record.id)}`,
      }), { next: result?.offset });
    }),
  },
};

const dropboxApi = "https://api.dropboxapi.com/2";

function dropboxId(id) {
  if (typeof id !== "string" || !/^id:[a-zA-Z0-9_-]+$/.test(id)) throw new AppProblem("Include the id: prefix in the Dropbox ID.");
  return key(id);
}

// Addresses are private file IDs, never paths or shared links. Generating a
// link for a file would require capabilities beyond reading metadata.
function metadata(row) {
  const type = row?.[".tag"];
  if (type !== "file" && type !== "folder") unexpected();
  return {
    id: dropboxId(row.id), type, name: text(row.name), path: text(row.path_display, 500),
    bytes: Number.isSafeInteger(row.size) ? row.size : undefined, modified: text(row.server_modified),
  };
}

export const dropbox = {
  ...APP_INFO.dropbox,
  setup: "Use a Dropbox OAuth access token with account_info.read and files.metadata.read. Replace short-lived tokens when they expire.",
  help: "https://docs.dropboxapi.com/dropbox-api/docs/oauth",
  hosts: ["api.dropboxapi.com"], auth: "bearer",
  async check(request) {
    const user = await request({ url: dropboxApi + "/users/get_current_account", method: "POST" });
    return account(user?.account_id, user?.name?.display_name);
  },
  actions: {
    list_folder: action("List Dropbox files and folders. Use a folder ID as parent or omit it for the root.", [], ["parent"], async ({ parent, limit }, request) => {
      const body = { path: parent ? dropboxId(parent) : "", limit };
      const result = await request({ url: dropboxApi + "/files/list_folder", method: "POST", body });
      return items(result?.entries, limit, metadata, { more: result?.has_more });
    }),
    search: action("Find Dropbox files and folders by name in query. Optionally set parent to a folder ID.", ["query"], ["parent"], async ({ query, parent, limit }, request) => {
      const options = { filename_only: true, max_results: limit };
      if (parent) options.path = dropboxId(parent);
      const result = await request({ url: dropboxApi + "/files/search_v2", method: "POST", body: { query, options } });
      return items(result?.matches, limit, match => metadata(match.metadata?.metadata), { more: result?.has_more });
    }),
    get_metadata: action("Read metadata for one Dropbox file or folder. Use the full ID including the id: prefix.", ["id"], [], async ({ id }, request) => {
      const body = { path: dropboxId(id) };
      const result = await request({ url: dropboxApi + "/files/get_metadata", method: "POST", body });
      return detail(result, metadata);
    }),
  },
};
