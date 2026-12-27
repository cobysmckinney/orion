import { AppProblem } from "./request.js";
import { action, get, item, label, list, link, numeric, one, text } from "./services-common.js";
import { bitbucket, gitlab } from "./services-development.js";
import { figma, miro, monday } from "./services-projects.js";
import { hubspot, toggl, webflow } from "./services-business.js";

const BOX = "https://api.box.com/2.0";
const BOX_FIELDS = "id,type,name,size,modified_at";

function boxItem(row) {
  const entry = item(row.id, {
    type: row.type, name: row.name, size: row.size, updated_at: row.modified_at,
    description: row.description, parent: row.parent?.id,
  });
  if (row.type === "file" || row.type === "folder") entry.url = `https://app.box.com/${row.type}/${numeric(entry.id)}`;
  return entry;
}

function boxDetail(type) {
  return action(`Read ${type} metadata by id.`, ["id"], [], async ({ id }, request) => {
    const row = await get(request, `${BOX}/${type}s/${numeric(id)}`, { fields: `${BOX_FIELDS},description,parent` });
    return one(row, boxItem);
  });
}

const box = {
  id: "box", name: "Box", category: "Files",
  description: "Browse folders and read file metadata.",
  setup: "Use a Box access token with root_readonly. Developer tokens for testing expire after 60 minutes.",
  help: "https://developer.box.com/guides/authentication/tokens/developer-tokens",
  hosts: ["api.box.com"], auth: "bearer",
  async check(request) {
    return label((await get(request, `${BOX}/users/me`, { fields: "name" }))?.name);
  },
  actions: {
    list_folder: action("List files and folders in folder ID parent. Omit parent for the root folder.",
      [], ["parent"], async ({ parent, limit }, request) => {
        const page = await get(request, `${BOX}/folders/${numeric(parent ?? "0")}/items`, { fields: BOX_FIELDS, limit });
        return list(page?.entries, limit, boxItem);
      }),
    get_folder: boxDetail("folder"),
    get_file: boxDetail("file"),
  },
};

const RAINDROP = "https://api.raindrop.io/rest/v1";

async function raindropRead(request, path, parameters) {
  const page = await get(request, `${RAINDROP}/${path}`, parameters);
  if (page?.result !== true) throw new AppProblem("Raindrop.io could not complete the request.");
  return page;
}

function bookmark(row) {
  const entry = item(row._id, {
    title: row.title, url: link(row.link), type: row.type, collection_id: row.collection?.$id,
    description: row.excerpt, note: row.note, created_at: row.created,
  });
  if (Array.isArray(row.tags)) entry.tags = row.tags.slice(0, 10).map(tag => text(tag, 64)).filter(Boolean);
  return entry;
}

const raindrop = {
  id: "raindrop", name: "Raindrop.io", category: "Productivity",
  description: "Explore bookmark collections, saved links, notes and tags.",
  setup: "For your own account, use your app’s test token from Integrations. This token has access to your library.",
  help: "https://developer.raindrop.io/v1/authentication/token",
  hosts: ["api.raindrop.io"], auth: "bearer",
  async check(request) {
    return label((await raindropRead(request, "user")).user?.fullName);
  },
  actions: {
    list_collections: action("List top-level bookmark collections.", [], [], async ({ limit }, request) => {
      const page = await raindropRead(request, "collections");
      return list(page.items, limit, row => item(row._id, { title: row.title, count: row.count }));
    }),
    list_bookmarks: action("List recent bookmarks. Optional parent limits them to one collection ID.",
      [], ["parent"], async ({ parent, limit }, request) => {
        const page = await raindropRead(request, `raindrops/${numeric(parent ?? "0")}`, { perpage: limit });
        return list(page.items, limit, bookmark);
      }),
    get_bookmark: action("Read one saved bookmark by id.", ["id"], [], async ({ id }, request) =>
      one((await raindropRead(request, `raindrop/${numeric(id)}`)).item, bookmark)),
  },
};

export const SERVICES_APPS = [gitlab, figma, hubspot, box, bitbucket, toggl, monday, webflow, miro, raindrop];
