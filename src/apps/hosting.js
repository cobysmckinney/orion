import { isRecord } from "../is-record.js";
import { HOSTING_DIRECTORY } from "./hosting-directory.js";
import { AppProblem } from "./request.js";
import { action, get, item, label, list, one } from "./services-common.js";
import { unexpected } from "./work-common.js";

const info = Object.fromEntries(HOSTING_DIRECTORY.map(app => [app.id, app]));
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const NAME = /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]{0,99}$/;

// Several routes also accept names or URLs. Only the provider's canonical
// resource IDs may go in a path or be used as a deployment filter.
function inputId(value, pattern) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new AppProblem("Use an ID returned by this app.", "invalid");
  }
  return value;
}

function nameFilter(query) {
  if (query != null && !NAME.test(query)) throw new AppProblem("Enter a name of up to 100 characters.", "invalid");
  return query;
}

function record(value) {
  if (!isRecord(value) || value.error || value.errors) unexpected();
  return value;
}

function checked(value, pattern) {
  if (typeof value !== "string" || !pattern.test(value)) unexpected();
  return value;
}

function resourceName(value) {
  const name = checked(value, NAME);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) unexpected();
  return name;
}

function choice(value, values) {
  if (!values.includes(value)) unexpected();
  return value;
}

function time(value) {
  if (value == null) return;
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value))) unexpected();
  const iso = new Date(value).toISOString();
  // The zero value of a Go timestamp can appear before a deploy starts.
  if (iso !== "0001-01-01T00:00:00.000Z") return iso;
}

// Read one extra row to distinguish a full last page from a partial list.
// Netlify advertises links in headers and Render gives even the last row a
// cursor. No provider-supplied link or cursor is returned or followed.
function page(rows, limit, project, next = false) {
  const result = list(rows, limit, row => project(record(row)));
  return { ...result, more: rows.length > limit || next };
}

function detail(row, id, project) {
  const result = one(record(row), project);
  if (result.items[0].id !== id) unexpected();
  return result;
}

const VERCEL = "https://api.vercel.com";
const PROJECT = /^prj_[a-zA-Z0-9]{1,64}$/;
const DEPLOYMENT = /^dpl_[a-zA-Z0-9]{1,64}$/;

function milliseconds(value) {
  if (value == null || value === 0) return;
  if (!Number.isSafeInteger(value) || value < 0 || value > 8.64e15) unexpected();
  return new Date(value).toISOString();
}

function vercelProject(row) {
  return item(checked(row.id, PROJECT), {
    name: resourceName(row.name), paused: typeof row.paused === "boolean" ? row.paused : undefined,
    created_at: milliseconds(row.createdAt), updated_at: milliseconds(row.updatedAt),
  });
}

function vercelDeployment(row, parent) {
  if (row.id != null && row.uid != null && row.id !== row.uid) unexpected();
  if (parent && row.projectId != null && row.projectId !== parent) unexpected();
  return item(checked(row.uid ?? row.id, DEPLOYMENT), {
    project_id: row.projectId == null ? undefined : checked(row.projectId, PROJECT),
    state: choice(row.readyState ?? row.state, ["BUILDING", "ERROR", "INITIALIZING", "QUEUED", "READY", "CANCELED", "BLOCKED", "DELETED"]),
    // A ready build can be staged. Even a promotion does not prove this
    // particular deployment still serves production traffic.
    ready_substate: row.readySubstate == null ? undefined : choice(row.readySubstate, ["PROMOTED", "ROLLING", "STAGED"]),
    created_at: milliseconds(row.createdAt ?? row.created), ready_at: milliseconds(row.ready),
  });
}

async function vercelProjects(request, limit, query) {
  const data = await get(request, `${VERCEL}/v10/projects`, { limit, search: nameFilter(query) });
  // Vercel documents both a bare array and a paginated response.
  return Array.isArray(data) ? { projects: data } : record(data);
}

const vercel = {
  ...info.vercel,
  setup: "Create an expiring Vercel access token scoped to one project, or one team for multiple projects. The token can also make changes.",
  help: "https://vercel.com/docs/accounts/access-tokens",
  hosts: ["api.vercel.com"], auth: "bearer",
  async check(request) {
    // A project-scoped token cannot read a user profile.
    page((await vercelProjects(request, 1)).projects, 1, vercelProject);
    return "Vercel projects";
  },
  actions: {
    list_projects: action("List the first page of projects. Optional query searches by name.", [], ["query"], async ({ limit, query }, request) => {
      const data = await vercelProjects(request, limit + 1, query);
      return page(data.projects, limit, vercelProject, data.pagination?.next != null);
    }),
    get_project: action("Check a project by id, including whether traffic is paused.", ["id"], [], async ({ id }, request) =>
      detail(await get(request, `${VERCEL}/v9/projects/${inputId(id, PROJECT)}`), id, vercelProject)),
    list_deployments: action("List the first page of deployments for project ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const data = record(await get(request, `${VERCEL}/v7/deployments`, { projectId: inputId(parent, PROJECT), limit: limit + 1 }));
      return page(data.deployments, limit, row => vercelDeployment(row, parent), data.pagination?.next != null);
    }),
    get_deployment: action("Check a deployment by id. READY alone does not mean it serves production traffic.", ["id"], [], async ({ id }, request) =>
      detail(await get(request, `${VERCEL}/v13/deployments/${inputId(id, DEPLOYMENT)}`), id, vercelDeployment)),
  },
};

const NETLIFY = "https://api.netlify.com/api/v1";
const NETLIFY_DEPLOY = /^[a-f0-9]{24}$/;

function netlifySite(row) {
  const id = checked(row.id, UUID);
  const published = row.published_deploy == null ? undefined : record(row.published_deploy);
  if (published?.site_id != null && published.site_id !== id) unexpected();
  return item(id, {
    name: resourceName(row.name), created_at: time(row.created_at), updated_at: time(row.updated_at),
    published_deploy_id: published && checked(published.id, NETLIFY_DEPLOY), published_at: time(published?.published_at),
  });
}

function netlifyDeploy(row, parent) {
  if (parent && row.site_id != null && row.site_id !== parent) unexpected();
  return item(checked(row.id, NETLIFY_DEPLOY), {
    site_id: row.site_id == null ? undefined : checked(row.site_id, UUID),
    state: choice(row.state, ["new", "pending_review", "accepted", "rejected", "enqueued", "building", "uploading",
      "uploaded", "preparing", "prepared", "processing", "processed", "ready", "error", "retrying", "old"]),
    created_at: time(row.created_at), updated_at: time(row.updated_at), published_at: time(row.published_at),
  });
}

const netlify = {
  ...info.netlify,
  setup: "Create an expiring personal access token under User settings, Applications. It carries your account permissions. Grant SSO team access only if needed.",
  help: "https://docs.netlify.com/manage/workspaces-and-account/personal-user-settings/overview/",
  hosts: ["api.netlify.com"], auth: "bearer",
  async check(request) {
    const user = record(await get(request, `${NETLIFY}/user`));
    checked(user.id, /^[a-zA-Z0-9_-]{1,128}$/);
    if (!Object.hasOwn(user, "full_name")) checked(user.uid, /^[a-zA-Z0-9_-]{1,128}$/);
    const name = user.full_name == null || user.full_name === "" ? "" : label(user.full_name);
    // A profile may use an email address instead of a display name.
    return /^[\p{L}\p{M} .'’-]+$/u.test(name) ? name : "Netlify account";
  },
  actions: {
    list_sites: action("List the first page of sites. Optional query filters by site name.", [], ["query"], async ({ query, limit }, request) =>
      page(await get(request, `${NETLIFY}/sites`, { name: nameFilter(query), per_page: limit + 1 }), limit, netlifySite)),
    get_site: action("Read a site and its published deploy by site id.", ["id"], [], async ({ id }, request) =>
      detail(await get(request, `${NETLIFY}/sites/${inputId(id, UUID)}`), id, netlifySite)),
    list_deployments: action("List the first page of deploys for site ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const rows = await get(request, `${NETLIFY}/sites/${inputId(parent, UUID)}/deploys`, { per_page: limit + 1 });
      return page(rows, limit, row => netlifyDeploy(row, parent));
    }),
    get_deployment: action("Check deploy status and publication time by deploy id.", ["id"], [], async ({ id }, request) =>
      detail(await get(request, `${NETLIFY}/deploys/${inputId(id, NETLIFY_DEPLOY)}`), id, netlifyDeploy)),
  },
};

const RENDER = "https://api.render.com/v1/services";
const SERVICE = /^(?:srv|crn)-[a-z0-9]{20}$/;
const RENDER_DEPLOY = /^dep-[a-z0-9]{20}$/;

function renderService(row) {
  const region = row.serviceDetails?.region;
  return item(checked(row.id, SERVICE), {
    name: resourceName(row.name),
    type: choice(row.type, ["static_site", "web_service", "private_service", "background_worker", "cron_job"]),
    region: region == null ? undefined : choice(region, ["frankfurt", "oregon", "ohio", "singapore", "virginia"]),
    suspended: choice(row.suspended, ["suspended", "not_suspended"]) === "suspended",
    created_at: time(row.createdAt), updated_at: time(row.updatedAt),
  });
}

function renderDeploy(row) {
  return item(checked(row.id, RENDER_DEPLOY), {
    status: choice(row.status, ["created", "queued", "build_in_progress", "update_in_progress", "live", "deactivated",
      "build_failed", "update_failed", "canceled", "pre_deploy_in_progress", "pre_deploy_failed"]),
    created_at: time(row.createdAt), started_at: time(row.startedAt), finished_at: time(row.finishedAt),
  });
}

// Render wraps each list entry with its cursor. Detail routes return the
// resource directly, without the wrapper.
const listedService = row => renderService(record(row.service));

const render = {
  ...info.render,
  setup: "Create a workspace API key. Grant Read only for services and deployment information. Leave environment variables and secret files off.",
  help: "https://render.com/docs/api-keys",
  hosts: ["api.render.com"], auth: "bearer",
  async check(request) {
    page(await get(request, RENDER, { limit: 1 }), 1, listedService);
    return "Render services";
  },
  actions: {
    list_services: action("List the first page of services. Optional query filters by name.", [], ["query"], async ({ limit, query }, request) =>
      page(await get(request, RENDER, { name: nameFilter(query), limit: limit + 1 }), limit, listedService)),
    get_service: action("Check a service’s region and suspension status by id.", ["id"], [], async ({ id }, request) =>
      detail(await get(request, `${RENDER}/${inputId(id, SERVICE)}`), id, renderService)),
    list_deployments: action("List the first page of deploys for service ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const rows = await get(request, `${RENDER}/${inputId(parent, SERVICE)}/deploys`, { limit: limit + 1 });
      return page(rows, limit, row => renderDeploy(record(row.deploy)));
    }),
    get_deployment: action("Check a deploy by service ID parent and deploy id.", ["parent", "id"], [], async ({ parent, id }, request) => {
      const url = `${RENDER}/${inputId(parent, SERVICE)}/deploys/${inputId(id, RENDER_DEPLOY)}`;
      return detail(await get(request, url), id, renderDeploy);
    }),
  },
};

const OCEAN = "https://api.digitalocean.com/v2/apps";
const phases = ["UNKNOWN", "PENDING_BUILD", "BUILDING", "PENDING_DEPLOY", "DEPLOYING", "ACTIVE", "SUPERSEDED", "ERROR", "CANCELED"];

function oceanApp(row) {
  const active = row.active_deployment == null ? undefined : record(row.active_deployment);
  const current = row.in_progress_deployment == null ? undefined : record(row.in_progress_deployment);
  return item(checked(row.id, UUID), {
    // Only the display name comes from the spec. Never include components,
    // build settings, source repositories or environment variables.
    name: resourceName(row.spec?.name), region: row.region?.slug == null ? undefined : checked(row.region.slug, /^[a-z]{3}\d?$/),
    active_deployment_id: active && checked(active.id, UUID),
    active_phase: active?.phase == null ? undefined : choice(active.phase, phases),
    in_progress_deployment_id: current && checked(current.id, UUID),
    in_progress_phase: current?.phase == null ? undefined : choice(current.phase, phases),
    created_at: time(row.created_at), updated_at: time(row.updated_at),
  });
}

function count(value) {
  if (value == null) return;
  if (!Number.isSafeInteger(value) || value < 0) unexpected();
  return value;
}

function oceanDeployment(row) {
  return item(checked(row.id, UUID), {
    phase: choice(row.phase, phases), phase_updated_at: time(row.phase_last_updated_at), created_at: time(row.created_at),
    total_steps: count(row.progress?.total_steps), successful_steps: count(row.progress?.success_steps),
    failed_steps: count(row.progress?.error_steps),
  });
}

const digitalocean = {
  ...info.digitalocean,
  setup: "Create a personal access token with custom scopes. Select app:read and its required scopes regions:read, sizes:read and actions:read.",
  help: "https://docs.digitalocean.com/reference/api/create-personal-access-token/",
  hosts: ["api.digitalocean.com"], auth: "bearer",
  async check(request) {
    page(record(await get(request, OCEAN, { per_page: 1 })).apps, 1, oceanApp);
    return "DigitalOcean App Platform";
  },
  actions: {
    list_apps: action("List the first page of App Platform apps and their active deployments.", [], [], async ({ limit }, request) => {
      const data = record(await get(request, OCEAN, { per_page: limit + 1 }));
      return page(data.apps, limit, oceanApp, Boolean(data.links?.pages?.next));
    }),
    get_app: action("Read an app’s region and deployment phases by app id.", ["id"], [], async ({ id }, request) => {
      const data = record(await get(request, `${OCEAN}/${inputId(id, UUID)}`));
      return detail(data.app, id, oceanApp);
    }),
    list_deployments: action("List the first page of deployments for app ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const data = record(await get(request, `${OCEAN}/${inputId(parent, UUID)}/deployments`, { per_page: limit + 1 }));
      return page(data.deployments, limit, oceanDeployment, Boolean(data.links?.pages?.next));
    }),
    get_deployment: action("Check deployment progress by app ID parent and deployment id.", ["parent", "id"], [],
      async ({ parent, id }, request) => {
        const url = `${OCEAN}/${inputId(parent, UUID)}/deployments/${inputId(id, UUID)}`;
        return detail(record(await get(request, url)).deployment, id, oceanDeployment);
      }),
  },
};

export const HOSTING_APPS = [vercel, netlify, render, digitalocean];
