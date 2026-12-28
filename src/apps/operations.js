import { OPERATIONS_DIRECTORY } from "./operations-directory.js";
import { AppProblem } from "./request.js";
import { action, firstPage, get, item, list, one, segment } from "./services-common.js";

const info = Object.fromEntries(OPERATIONS_DIRECTORY.map(app => [app.id, app]));
const numberId = /^[1-9]\d{0,19}$/;

function unexpected() {
  throw new AppProblem("The app returned an unexpected response.");
}

async function read(request, url, parameters, headers) {
  const page = await get(request, url, parameters, headers);
  if (!page || page.error || (page.errors != null && (!Array.isArray(page.errors) || page.errors.length))) unexpected();
  return page;
}

// Incident names and other display fields can contain a monitor URL,
// signed link or pasted credentials. Check before item() shortens text.
const linkOrMultiline = /[\r\n]|\/\/|[?&][\w.%-]+=/;
const credential = /\bbearer\s+|\b(?:(?:access|refresh|api|client)[_-]?)?(?:token|password|secret|key|authorization)\s*[:=]/i;

function summary(id, pattern, fields) {
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string" && (linkOrMultiline.test(value) || credential.test(value))) delete fields[key];
  }
  const entry = item(id, fields);
  if (!pattern.test(entry.id)) unexpected();
  return entry;
}

function reference(id, pattern) {
  if (typeof id === "string" && pattern.test(id)) return id;
}

function checkedStatus(value) {
  if (typeof value !== "string" || !/^[a-z][a-z_-]{0,63}$/i.test(value)) unexpected();
  return value;
}

function detail(row, id, project) {
  const result = one(row, project);
  if (result.items[0].id !== id) unexpected();
  return result;
}

const cloudId = /^[a-f0-9]{32}$/i;
const pagesName = /^[a-z0-9][a-z0-9-]{0,62}$/;

async function cloudflareRead(request, path, parameters) {
  const page = await read(request, `https://api.cloudflare.com/client/v4/${path}`, parameters);
  if (page.success !== true) unexpected();
  return page;
}

function pagesProjects(parent) {
  return `accounts/${segment(parent, cloudId)}/pages/projects`;
}

// A Pages project is addressed by name. Never return domains, repository
// details, build commands, deployment URLs or environment variables.
function pagesProject(row) {
  const latest = row.latest_deployment;
  return summary(row.name, pagesName, {
    created_at: row.created_on, latest_environment: latest?.environment, latest_stage: latest?.latest_stage?.name,
    latest_status: latest?.latest_stage?.status, latest_updated_at: latest?.modified_on,
  });
}

const cloudflare = {
  ...info.cloudflare,
  setup: "Create a user API token with Zone Read for selected zones or Pages Read for your account. Have the zone or account ID ready.",
  help: "https://developers.cloudflare.com/fundamentals/api/get-started/create-token/",
  hosts: ["api.cloudflare.com"], auth: "bearer",
  async check(request) {
    const { result: token } = await cloudflareRead(request, "user/tokens/verify");
    if (token?.status !== "active" || typeof token.id !== "string" || !cloudId.test(token.id)) {
      throw new AppProblem("Use an active Cloudflare user API token.", "permissions");
    }
    return "Cloudflare API token";
  },
  actions: {
    get_zone: action("Read zone status by Cloudflare zone id.", ["id"], [], async ({ id }, request) => {
      const zoneId = segment(id, cloudId).toLowerCase();
      const { result: zone } = await cloudflareRead(request, `zones/${zoneId}`);
      return detail(zone, zoneId, row => summary(row.id, cloudId, {
        status: checkedStatus(row.status), paused: row.paused, activated_at: row.activated_on, updated_at: row.modified_on,
      }));
    }),
    list_pages_projects: action("List up to 10 Pages projects for account ID parent. Each id is a project name.",
      ["parent"], [], async ({ parent, limit }, request) => {
        const count = Math.min(limit, 10);
        const page = await cloudflareRead(request, pagesProjects(parent), { per_page: count });
        return firstPage(page.result, count, pagesProject, { total: page.result_info?.total_count });
      }),
    get_pages_project: action("Read the latest deployment status by account ID parent and Pages project name id.",
      ["parent", "id"], [], async ({ parent, id }, request) => {
        const { result: project } = await cloudflareRead(request, `${pagesProjects(parent)}/${segment(id, pagesName)}`);
        return detail(project, id, pagesProject);
      }),
    list_pages_deployments: action("List deployments by account ID parent and Pages project name id.",
      ["parent", "id"], [], async ({ parent, id, limit }, request) => {
        const path = `${pagesProjects(parent)}/${segment(id, pagesName)}/deployments`;
        const page = await cloudflareRead(request, path, { per_page: limit });
        return firstPage(page.result, limit, row => summary(row.id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{9,12}$/i, {
          environment: row.environment, stage: row.latest_stage?.name, status: row.latest_stage?.status,
          created_at: row.created_on, updated_at: row.modified_on,
        }), { total: page.result_info?.total_count });
      }),
  },
};

const BETTER_STACK = "https://incidents.betterstack.com/api";
const INCIDENTS = `${BETTER_STACK}/v8/incidents`;

function incident(row) {
  const data = row.attributes;
  if (row.type !== "incident" || !data) unexpected();
  const monitor = row.relationships?.monitor?.data;
  return summary(row.id, numberId, {
    name: data.name, status: checkedStatus(data.status), started_at: data.started_at, acknowledged_at: data.acknowledged_at,
    resolved_at: data.resolved_at, monitor_id: monitor?.type === "monitor" ? reference(monitor.id, numberId) : undefined,
  });
}

function availability(row) {
  const data = row.attributes;
  if (row.type !== "monitor_sla" || !Number.isFinite(data?.availability) || data.availability < 0 || data.availability > 100 ||
      ![data.total_downtime, data.number_of_incidents, data.longest_incident, data.average_incident]
        .every(value => Number.isSafeInteger(value) && value >= 0)) unexpected();
  return summary(row.id, numberId, {
    availability_percent: data.availability, downtime_seconds: data.total_downtime, incident_count: data.number_of_incidents,
    longest_incident_seconds: data.longest_incident, average_incident_seconds: data.average_incident,
  });
}

const betterstack = {
  ...info.betterstack,
  setup: "Use a team-based Incidents API token for the team you want to check. This token can also manage that team’s resources.",
  help: "https://betterstack.com/docs/uptime/api/getting-started-with-uptime-api/",
  hosts: ["incidents.betterstack.com"], auth: "bearer",
  async check(request) {
    // Escalated incidents can belong to another team. Never use an
    // incident or its team's display name as the account label.
    list((await read(request, INCIDENTS, { per_page: 1 })).data, 1, incident);
    return "Better Stack Uptime";
  },
  actions: {
    list_incidents: action("List recent incidents. Optional parent filters by monitor ID.", [], ["parent"],
      async ({ parent, limit }, request) => {
        const page = await read(request, INCIDENTS, {
          per_page: limit, monitor_id: parent === undefined ? undefined : segment(parent, numberId),
        });
        return firstPage(page.data, limit, incident, { next: page.pagination?.next });
      }),
    get_incident: action("Read incident status and times by incident id.", ["id"], [], async ({ id }, request) => {
      const page = await read(request, `${INCIDENTS}/${segment(id, numberId)}`);
      return detail(page.data, id, incident);
    }),
    get_availability: action("Read uptime and downtime by monitor id for the last seven UTC calendar days including today.",
      ["id"], [], async ({ id }, request) => {
        const page = await read(request, `${BETTER_STACK}/v6/monitors/${segment(id, numberId)}/sla`, { from: "now-6d" });
        return detail(page.data, id, availability);
      }),
  },
};

const pagerId = /^[PQR][A-Z0-9]{6,31}$/;

function pagerRead(request, path, parameters) {
  return read(request, `https://api.pagerduty.com/${path}`, parameters, { Accept: "application/vnd.pagerduty+json;version=2" });
}

function pagerService(row) {
  return summary(row.id, pagerId, { name: row.name, status: checkedStatus(row.status) });
}

function pagerIncident(row) {
  return summary(row.id, pagerId, {
    number: row.incident_number, title: row.title, status: checkedStatus(row.status), urgency: row.urgency,
    priority: row.priority?.summary, service_id: reference(row.service?.id, pagerId), service: row.service?.summary,
    created_at: row.created_at, updated_at: row.updated_at, last_status_change_at: row.last_status_change_at, resolved_at: row.resolved_at,
  });
}

const pagerduty = {
  ...info.pagerduty,
  setup: "For a US account, create a general access REST API key in API Access Keys. Select Read-only API Key.",
  help: "https://docs.pagerduty.com/account-admin/api-access-keys",
  hosts: ["api.pagerduty.com"], auth: "pagerduty",
  async check(request) {
    // General access keys have no /users/me identity.
    list((await pagerRead(request, "services", { limit: 1 })).services, 1, pagerService);
    return "PagerDuty services";
  },
  actions: {
    list_services: action("List services and their current status.", [], [], async ({ limit }, request) => {
      const page = await pagerRead(request, "services", { limit });
      return firstPage(page.services, limit, pagerService, page);
    }),
    get_service: action("Read service status by service id.", ["id"], [], async ({ id }, request) => {
      const page = await pagerRead(request, `services/${segment(id, pagerId)}`);
      return detail(page.service, id, pagerService);
    }),
    list_incidents: action("List incidents from the past month, newest first. Optional parent filters by service ID.",
      [], ["parent"], async ({ parent, limit }, request) => {
        const page = await pagerRead(request, "incidents", {
          limit, sort_by: "created_at:desc", "service_ids[]": parent === undefined ? undefined : segment(parent, pagerId),
        });
        return firstPage(page.incidents, limit, pagerIncident, page);
      }),
    list_open_incidents: action("List triggered and acknowledged incidents, newest first. Optional parent filters by service ID.",
      [], ["parent"], async ({ parent, limit }, request) => {
        // PagerDuty requires a separate statuses[] parameter for each status.
        const params = new URLSearchParams({ limit, sort_by: "created_at:desc", date_range: "all" });
        params.append("statuses[]", "triggered");
        params.append("statuses[]", "acknowledged");
        if (parent !== undefined) params.set("service_ids[]", segment(parent, pagerId));
        const page = await pagerRead(request, `incidents?${params}`);
        return firstPage(page.incidents, limit, pagerIncident, page);
      }),
    get_incident: action("Read an incident by id.", ["id"], [], async ({ id }, request) => {
      const page = await pagerRead(request, `incidents/${segment(id, pagerId)}`);
      return detail(page.incident, id, pagerIncident);
    }),
  },
};

const SENTRY = "https://sentry.io/api/0";

function organization(parent) {
  return `${SENTRY}/organizations/${segment(parent, /^[a-z0-9][a-z0-9-]{0,62}$/)}`;
}

// Issue titles can contain raw exception text. Keep the short ID, severity,
// affected project and counts without exception messages or event details.
function sentryIssue(row) {
  return summary(row.id, numberId, {
    short_id: row.shortId, project_id: reference(row.project?.id, numberId), status: checkedStatus(row.status), level: row.level,
    priority: row.priority, event_count: row.count, user_count: row.userCount,
    first_seen: row.firstSeen, last_seen: row.lastSeen,
  });
}

const sentry = {
  ...info.sentry,
  setup: "Create a Sentry cloud internal integration with org:read and event:read. Use its token and supply the organization slug when reading.",
  help: "https://docs.sentry.io/api/guides/create-auth-token/",
  hosts: ["sentry.io"], auth: "bearer",
  async check(request) {
    // The API root also returns 200 for anonymous requests, while a valid
    // organization token may have no user record.
    const scopes = (await read(request, `${SENTRY}/`)).auth?.scopes;
    if (!Array.isArray(scopes) || !scopes.includes("org:read") || !scopes.includes("event:read")) {
      throw new AppProblem("Grant the Sentry integration org:read and event:read.", "permissions");
    }
    return "Sentry integration";
  },
  actions: {
    list_projects: action("List projects for organization slug parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const rows = await read(request, `${organization(parent)}/projects/`, { per_page: limit });
      return firstPage(rows, limit, row => summary(row.id, numberId, {
        name: row.name, slug: row.slug, platform: row.platform, created_at: row.dateCreated,
      }));
    }),
    list_issues: action("List unresolved issues by last seen for organization slug parent. Optional id filters by numeric project ID.",
      ["parent"], ["id"], async ({ parent, id, limit }, request) => {
        const rows = await read(request, `${organization(parent)}/issues/`, {
          query: "is:unresolved", sort: "date", limit, collapse: "stats", project: id === undefined ? undefined : segment(id, numberId),
        });
        return firstPage(rows, limit, sentryIssue);
      }),
    get_issue: action("Read issue metadata and counts by organization slug parent and numeric issue id.",
      ["parent", "id"], [], async ({ parent, id }, request) => {
        const row = await read(request, `${organization(parent)}/issues/${segment(id, numberId)}/`, { collapse: "tags" });
        return detail(row, id, sentryIssue);
      }),
  },
};

export const OPERATIONS_APPS = [cloudflare, betterstack, pagerduty, sentry];
