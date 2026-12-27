import { action, array, get, item, label, link, list, numeric, one, segment } from "./services-common.js";

const HUBSPOT = "https://api.hubapi.com/crm/objects/2026-09";

function crmRecords(resource, name, properties) {
  const url = `${HUBSPOT}/${resource}`;
  const fields = properties.join(",");
  const project = row => item(row.id, {
    ...Object.fromEntries(properties.map(key => [key, row.properties?.[key]])),
    updated_at: row.updatedAt, url: link(row.url, "app.hubspot.com"),
  });
  return {
    [`list_${resource}`]: action(`List ${resource}. Optional query searches standard ${name} fields.`,
      [], ["query"], async ({ query, limit }, request) => {
        // Free text goes only in the search endpoint's query value. Filters
        // and the property list are never supplied by the caller.
        const page = query
          ? await request({ method: "POST", url: `${url}/search`, body: { query, limit, properties } })
          : await get(request, url, { limit, properties: fields });
        return list(page?.results, limit, project);
      }),
    [`get_${name}`]: action(`Read a ${name} by record id.`, ["id"], [], async ({ id }, request) =>
      one(await get(request, `${url}/${numeric(id)}`, { properties: fields }), project)),
  };
}

export const hubspot = {
  id: "hubspot", name: "HubSpot", category: "Business",
  description: "Find contacts and deals in your CRM.",
  setup: "Create a service key with crm.objects.contacts.read. Add crm.objects.deals.read to access deals.",
  help: "https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/account-service-keys",
  hosts: ["api.hubapi.com"], auth: "bearer",
  async check(request) {
    // A service key represents an account. Do not label it with a customer's name.
    const page = await get(request, `${HUBSPOT}/contacts`, { limit: 1, properties: "hs_object_id" });
    list(page?.results, 1, row => item(row.id, {}));
    return "HubSpot contacts";
  },
  actions: {
    ...crmRecords("contacts", "contact", ["firstname", "lastname", "email", "company", "jobtitle", "lifecyclestage"]),
    ...crmRecords("deals", "deal", ["dealname", "dealstage", "pipeline", "amount", "deal_currency_code", "closedate"]),
  },
};

// Toggl specifies a JSON content type even for GET requests.
function togglRead(request, path, parameters) {
  return get(request, `https://api.track.toggl.com/api/v9/me/${path}`, parameters, { "Content-Type": "application/json" });
}

function timeEntry(row) {
  // Running entries have a negative duration. Never report that marker as elapsed time.
  const seconds = Number.isFinite(row.duration) ? row.duration : undefined;
  return item(row.id, {
    description: row.description, start: row.start, stop: row.stop, billable: row.billable,
    duration_seconds: seconds >= 0 ? seconds : undefined, running: seconds == null ? undefined : seconds < 0,
    workspace_id: row.workspace_id, project_id: row.project_id, project: row.project_name, client: row.client_name, task: row.task_name,
  });
}

export const toggl = {
  id: "toggl", name: "Toggl Track", category: "Productivity",
  description: "Review recent time entries and check the running timer.",
  setup: "Use your Toggl Track API token from Profile settings. It carries your account permissions.",
  help: "https://support.toggl.com/en-us/article/where-is-my-api-key-located-e9ki6p/",
  hosts: ["api.track.toggl.com"], auth: "basic-token",
  async check(request) {
    const workspaces = array(await togglRead(request, "workspaces"));
    return workspaces.length ? label(workspaces[0]?.name) : "Toggl Track";
  },
  actions: {
    list_time_entries: action("List your latest time entries with project and duration.", [], [], async ({ limit }, request) =>
      list(await togglRead(request, "time_entries", { meta: true }), limit, timeEntry)),
    get_time_entry: action("Read a time entry by id.", ["id"], [], async ({ id }, request) =>
      one(await togglRead(request, `time_entries/${numeric(id)}`, { meta: true }), timeEntry)),
    get_current_entry: action("Read the current time entry if a timer is running.", [], [], async (_, request) => {
      const entry = await togglRead(request, "time_entries/current");
      return entry === null ? { items: [] } : one(entry, timeEntry);
    }),
  },
};

const WEBFLOW = "https://api.webflow.com/v2";
const webflowId = value => segment(value, /^[a-fA-F0-9]{24}$/);

function webflowPage(page) {
  return item(page.id, {
    title: page.title, site_id: page.siteId, path: page.publishedPath, slug: page.slug, draft: page.draft,
    archived: page.archived, updated_at: page.lastUpdated, seo_title: page.seo?.title, description: page.seo?.description,
  });
}

export const webflow = {
  id: "webflow", name: "Webflow", category: "Development",
  description: "Inspect sites, page paths, draft status and SEO metadata.",
  setup: "Generate a site API token with sites:read and pages:read for the site you want to use.",
  help: "https://developers.webflow.com/data/reference/authentication/site-token",
  hosts: ["api.webflow.com"], auth: "bearer",
  async check(request) {
    const sites = array((await get(request, `${WEBFLOW}/sites`))?.sites);
    return label(sites[0]?.displayName);
  },
  actions: {
    list_sites: action("List accessible sites and their IDs.", [], [], async ({ limit }, request) => {
      const page = await get(request, `${WEBFLOW}/sites`);
      return list(page?.sites, limit, site => item(site.id, {
        name: site.displayName, short_name: site.shortName, last_published: site.lastPublished,
      }));
    }),
    list_pages: action("List pages for site ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const page = await get(request, `${WEBFLOW}/sites/${webflowId(parent)}/pages`, { limit });
      return list(page?.pages, limit, webflowPage);
    }),
    get_page: action("Read page metadata by page id.", ["id"], [], async ({ id }, request) =>
      one(await get(request, `${WEBFLOW}/pages/${webflowId(id)}`), webflowPage)),
  },
};
