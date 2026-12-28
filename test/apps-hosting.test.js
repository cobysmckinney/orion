// All requests go through the real service and transport with an in-memory
// account and an injected response. No connection or credential is saved.
import test from "node:test";
import assert from "node:assert/strict";
import { HOSTING_DIRECTORY } from "../src/apps/hosting-directory.js";
import { HOSTING_APPS } from "../src/apps/hosting.js";
import { createAppService } from "../src/apps/service.js";

const token = "offline-hosting-fixture";
const hidden = "unselected-private-value";
const when = "2026-02-03T10:30:40.000Z";
const projectId = "prj_12HKQaOmR5t5Uy6vdcQsNIiZgHGB";
const vercelId = "dpl_2euZBFqxYdDMDG1jTrHFnNZ2eUVa";
const siteId = "3970e0fe-8564-4903-9a55-c5f8de49fb8b";
const netlifyId = "52465f435803544542000001";
const serviceId = "srv-c24q2tmcie6so2aq3n90";
const renderId = "dep-c3rfdgg6n88pa7t3a6ag";
const appId = "4f6c71e2-70e1-436b-b8be-28228570ea96";
const oceanId = "991dfa59-6a23-459f-86d6-67dfa2c6f1e3";
const checks = {
  vercel: ["api.vercel.com", "/v10/projects?limit=1", { projects: [] }, "Vercel projects"],
  netlify: ["api.netlify.com", "/api/v1/user", { id: "51f60d2d5803545326000005", full_name: "Alex", email: hidden }, "Alex"],
  render: ["api.render.com", "/v1/services?limit=1", [], "Render services"],
  digitalocean: ["api.digitalocean.com", "/v2/apps?per_page=1", { apps: [] }, "DigitalOcean App Platform"],
};

function fixture(app, reply, { status = 200, connected = true } = {}) {
  const calls = [];
  const records = new Map();
  if (connected) records.set(app, { app, ref: "session" });
  const service = createAppService({
    catalog: HOSTING_APPS,
    accounts: {
      current: id => records.get(id),
      list: () => records,
      load: () => ({ accessToken: token }),
      connect: (id, credential, account) => {
        assert.deepEqual(credential, { accessToken: token });
        records.set(id, { app: id, account, ref: "session" });
      },
      checked: (record, account) => assert.equal(record.account, account),
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      return Response.json(reply, { status });
    },
  });
  return { service, calls, read: (action, args) => service.read({ app, action, ...args }) };
}

function requestIs(call, app, path) {
  assert.equal(call.url, "https://" + checks[app][0] + path);
  assert.equal(call.method, "GET");
  assert.equal(call.body, undefined);
  assert.equal(call.credentials, "omit");
  assert.equal(call.redirect, "error");
  assert.deepEqual(Object.fromEntries(call.headers), { accept: "application/json", authorization: "Bearer " + token });
}

async function read(app, action, args, path, reply) {
  const sample = fixture(app, reply);
  const result = await sample.read(action, { limit: 1, ...args });
  assert.equal(sample.calls.length, 1, action);
  requestIs(sample.calls[0], app, path);
  assert.equal(result.error, undefined, action);
  assert.equal(result.app, app);
  assert.equal(result.action, action);
  assert.ok(!JSON.stringify(result).includes(hidden));
  return result.data;
}

test("hosting metadata stays public, with fixed hosts and one least-privilege connection check per app", async () => {
  assert.deepEqual(HOSTING_APPS.map(app => app.id), Object.keys(checks));
  assert.deepEqual(HOSTING_DIRECTORY, HOSTING_APPS.map(({ id, name, category, description, reads }) =>
    ({ id, name, category, description, reads })));
  for (const app of HOSTING_APPS) {
    const [host, path, reply, expected] = checks[app.id];
    assert.equal(app.category, "Hosting");
    assert.ok(app.description && app.setup && app.reads.length && app.help.startsWith("https://"));
    assert.deepEqual(app.hosts, [host]);
    assert.equal(app.auth, "bearer");
    assert.equal(Object.keys(app.actions).length, 4);
    for (const name of Object.keys(app.actions)) assert.match(name, /^(list|get)_[a-z_]+$/);
    const { calls, service } = fixture(app.id, reply, { connected: false });
    await service.connect(app.id, token, { remember: false, scheduled: false });
    await service.check(app.id);
    assert.equal(calls.length, 2);
    for (const call of calls) requestIs(call, app.id, path);
    const entry = service.directory().apps.find(value => value.id === app.id);
    assert.equal(entry.connection.account, expected);
    assert.ok(!JSON.stringify(entry).includes(token));
    assert.ok(!JSON.stringify(entry).includes(hidden));
  }
});

test("Vercel handles both project list shapes and maps deployment IDs and millisecond timestamps", async () => {
  const app = "vercel";
  const project = { id: projectId, name: "web", paused: false, createdAt: Date.parse(when), updatedAt: Date.parse(when),
    env: [{ value: hidden }], targets: { production: hidden }, link: { repo: hidden }, buildCommand: hidden };
  const expected = { id: projectId, name: "web", paused: false, created_at: when, updated_at: when };
  assert.deepEqual(await read(app, "list_projects", { query: "web" }, "/v10/projects?limit=2&search=web",
    { projects: [project], pagination: { next: 123 } }), { items: [expected], more: true });
  assert.deepEqual(await read(app, "list_projects", {}, "/v10/projects?limit=2", [project]), { items: [expected], more: false });
  assert.deepEqual(await read(app, "get_project", { id: projectId }, `/v9/projects/${projectId}`, project), { items: [expected] });
  const deploy = { uid: vercelId, projectId, state: "READY", created: Date.parse(when), ready: Date.parse(when),
    url: hidden, inspectorUrl: hidden, aliases: [hidden], creator: { email: hidden }, meta: { secret: hidden } };
  const result = { id: vercelId, project_id: projectId, state: "READY", created_at: when, ready_at: when };
  assert.deepEqual(await read(app, "list_deployments", { parent: projectId }, `/v7/deployments?projectId=${projectId}&limit=2`,
    { deployments: [deploy, null], pagination: { next: null } }), { items: [result], more: true });
  assert.deepEqual(await read(app, "get_deployment", { id: vercelId }, `/v13/deployments/${vercelId}`,
    { id: vercelId, readyState: "ERROR", errorMessage: hidden, env: hidden }), { items: [{ id: vercelId, state: "ERROR" }] });
});

test("staged builds, deleted deployments and missing timestamps do not imply a live release", async () => {
  const result = await read("vercel", "list_deployments", { parent: projectId, limit: 2 },
    `/v7/deployments?projectId=${projectId}&limit=3`, { deployments: [
      { uid: vercelId, id: vercelId, readyState: "READY", readySubstate: "STAGED" },
      { uid: "dpl_older", readyState: "DELETED", ready: 0 },
    ] });
  assert.deepEqual(result, { items: [{ id: vercelId, state: "READY", ready_substate: "STAGED" },
    { id: "dpl_older", state: "DELETED" }], more: false });
  const queued = { id: renderId, status: "queued" };
  assert.deepEqual(await read("render", "get_deployment", { parent: serviceId, id: renderId },
    `/v1/services/${serviceId}/deploys/${renderId}`, { ...queued, startedAt: "0001-01-01T00:00:00Z", finishedAt: null }),
    { items: [queued] });
});

test("Netlify links a site to its published deploy and never returns passwords, settings, URLs or deploy errors", async () => {
  const app = "netlify";
  const deploy = { id: netlifyId, site_id: siteId, state: "ready", created_at: when, updated_at: when, published_at: when,
    deploy_url: hidden, deploy_ssl_url: hidden, context: hidden, commit_ref: hidden, error_message: hidden, logs: [hidden] };
  const site = { id: siteId, name: "landing", updated_at: when, published_deploy: deploy, url: hidden, custom_domain: hidden,
    password: hidden, session_id: hidden, notification_email: hidden, build_settings: { env: hidden } };
  const expected = { id: siteId, name: "landing", updated_at: when, published_deploy_id: netlifyId, published_at: when };
  assert.deepEqual(await read(app, "list_sites", { query: "landing" }, "/api/v1/sites?name=landing&per_page=2", [site, site]),
    { items: [expected], more: true });
  assert.deepEqual(await read(app, "get_site", { id: siteId }, `/api/v1/sites/${siteId}`, site), { items: [expected] });
  const result = { id: netlifyId, site_id: siteId, state: "ready", created_at: when, updated_at: when, published_at: when };
  assert.deepEqual(await read(app, "list_deployments", { parent: siteId }, `/api/v1/sites/${siteId}/deploys?per_page=2`, [deploy]),
    { items: [result], more: false });
  assert.deepEqual(await read(app, "get_deployment", { id: netlifyId }, `/api/v1/deploys/${netlifyId}`, deploy), { items: [result] });
});

test("Render unwraps services and deploys, reads cron jobs too and never treats a cursor alone as another page", async () => {
  const app = "render";
  const service = { id: serviceId, name: "portal", type: "web_service", suspended: "not_suspended", createdAt: when,
    serviceDetails: { region: "oregon", url: hidden, buildCommand: hidden, envSpecificDetails: { startCommand: hidden } },
    dashboardUrl: hidden, repo: hidden, envVars: hidden, ipAllowList: hidden, ownerId: hidden };
  const expected = { id: serviceId, name: "portal", type: "web_service", suspended: false, region: "oregon", created_at: when };
  assert.deepEqual(await read(app, "list_services", { query: "portal" }, "/v1/services?name=portal&limit=2", [{ service, cursor: hidden }]),
    { items: [expected], more: false });
  const cron = { id: "crn-c24q2tmcie6so2aq3n90", name: "nightly", type: "cron_job", suspended: "suspended" };
  assert.deepEqual(await read(app, "get_service", { id: cron.id }, `/v1/services/${cron.id}`, cron),
    { items: [{ ...cron, suspended: true }] });
  const deploy = { id: renderId, status: "build_failed", createdAt: when, startedAt: when, finishedAt: when,
    commit: { message: hidden }, image: { ref: hidden }, trigger: hidden };
  const result = { id: renderId, status: "build_failed", created_at: when, started_at: when, finished_at: when };
  const path = `/v1/services/${serviceId}/deploys`;
  assert.deepEqual(await read(app, "list_deployments", { parent: serviceId }, path + "?limit=2", [{ deploy, cursor: hidden }, null]),
    { items: [result], more: true });
  assert.deepEqual(await read(app, "get_deployment", { parent: serviceId, id: renderId }, path + "/" + renderId, deploy),
    { items: [result] });
});

test("DigitalOcean separates active and in-progress deployments and exposes counts without step details or app specs", async () => {
  const app = "digitalocean";
  const deploy = { id: oceanId, phase: "DEPLOYING", created_at: when, phase_last_updated_at: when, cause: hidden,
    progress: { steps: [{ message: hidden }], total_steps: 6, success_steps: 3, error_steps: 0 }, services: [hidden] };
  const resource = { id: appId, spec: { name: "shop", services: [hidden], envs: [hidden], domains: [hidden] },
    region: { slug: "fra", data_centers: [hidden] }, updated_at: when, live_url: hidden, ingress: hidden, egress: hidden,
    active_deployment: { id: siteId, phase: "ACTIVE", spec: hidden }, in_progress_deployment: deploy };
  const expected = { id: appId, name: "shop", region: "fra", active_deployment_id: siteId, active_phase: "ACTIVE",
    in_progress_deployment_id: oceanId, in_progress_phase: "DEPLOYING", updated_at: when };
  const links = { pages: { next: `https://untrusted.invalid/${hidden}` } };
  assert.deepEqual(await read(app, "list_apps", {}, "/v2/apps?per_page=2", { apps: [resource], links }),
    { items: [expected], more: true });
  assert.deepEqual(await read(app, "get_app", { id: appId }, `/v2/apps/${appId}`, { app: resource }), { items: [expected] });
  const path = `/v2/apps/${appId}/deployments`;
  const result = { id: oceanId, phase: "DEPLOYING", created_at: when, phase_updated_at: when,
    total_steps: 6, successful_steps: 3, failed_steps: 0 };
  assert.deepEqual(await read(app, "list_deployments", { parent: appId }, path + "?per_page=2", { deployments: [deploy] }),
    { items: [result], more: false });
  assert.deepEqual(await read(app, "list_deployments", { parent: appId }, path + "?per_page=2", { deployments: [deploy], links }),
    { items: [result], more: true });
  assert.deepEqual(await read(app, "get_deployment", { parent: appId, id: oceanId }, path + "/" + oceanId, { deployment: deploy }),
    { items: [result] });
});

const ids = {
  vercel: [projectId, vercelId], netlify: [siteId, netlifyId], render: [serviceId, renderId], digitalocean: [appId, oceanId],
};

function inputs(app, action) {
  const [parent, deployment] = ids[app.id];
  const values = { id: action === "get_deployment" ? deployment : parent, parent };
  return Object.fromEntries(app.actions[action].required.map(key => [key, values[key]]));
}

test("rejects route aliases, traversal, URLs, unlisted actions, extra arguments and invalid limits before fetching", async () => {
  for (const app of HOSTING_APPS) {
    const { calls, read } = fixture(app.id, {});
    for (const name of ["delete", "get_logs", "get_env", "toString", "__proto__"]) {
      assert.equal((await read(name, {})).reason, "invalid");
    }
    for (const [name, action] of Object.entries(app.actions)) {
      const valid = inputs(app, name);
      for (const key of action.required) {
        for (const bad of [undefined, 5, ".", "..", "prod", "default", "latest", "abc.example.org", "a..b",
          "https://example.org", "../env", "%2e%2e", "id?limit=33", "id#fragment", "id@host", "a".repeat(257),
          "prj_", "dpl_a.b", "crn-1", "srv-xyz", "dep-xyz", "a".repeat(23), "00000000-0000-0000-0000-00000000000z"]) {
          assert.equal((await read(name, { ...valid, [key]: bad })).reason, "invalid", name);
        }
      }
      for (const query of ["..", "https://example.org", "name&token=bad", "x".repeat(101)]) {
        assert.equal((await read(name, { ...valid, query })).reason, "invalid");
      }
      for (const extra of [{ method: "POST" }, { url: "https://example.org" }, { headers: {} }, { cursor: "x" }]) {
        assert.equal((await read(name, { ...valid, ...extra })).reason, "invalid");
      }
      for (const limit of [0, 26, -1, 1.5, "1"]) {
        assert.equal((await read(name, { ...valid, limit })).reason, "invalid");
      }
    }
    assert.deepEqual(calls, []);
  }
});

test("provider errors and malformed identities never establish an account or leak response text", async () => {
  const invalid = {
    vercel: { projects: [{ id: projectId, name: { secret: hidden } }] },
    netlify: { id: "51f60d2d5803545326000005", full_name: { secret: hidden } },
    render: [{ cursor: hidden, service: null }],
    digitalocean: { apps: [{ id: appId, spec: { name: "https://example.org" } }] },
  };
  for (const app of HOSTING_APPS) {
    for (const [reply, status, reason] of [
      [invalid[app.id], 200, "unavailable"], [{ error: hidden }, 200, "unavailable"],
      [{ id: "forbidden", message: hidden }, 200, "unavailable"],
      [{ message: hidden }, 401, "expired"], [{ message: hidden }, 403, "permissions"],
    ]) {
      const { service, calls } = fixture(app.id, reply, { status, connected: false });
      await assert.rejects(service.connect(app.id, token, { remember: false, scheduled: false }),
        error => error.reason === reason && !error.message.includes(hidden));
      assert.equal(calls.length, 1);
      assert.deepEqual(service.connected(), []);
    }
  }
});

test("connection labels keep profile addresses and hosted resource names out of Settings", async () => {
  for (const [app, reply, label] of [
    ["vercel", [{ id: projectId, name: hidden }], "Vercel projects"],
    ["netlify", { id: "51f60d2d5803545326000005", full_name: "alex@example.org" }, "Netlify account"],
    ["netlify", { id: "51f60d2d5803545326000005", full_name: null }, "Netlify account"],
    ["render", [{ service: { id: serviceId, name: hidden, type: "static_site", suspended: "not_suspended" } }], "Render services"],
    ["digitalocean", { apps: [{ id: appId, spec: { name: hidden } }] }, "DigitalOcean App Platform"],
  ]) {
    const { service } = fixture(app, reply, { connected: false });
    await service.connect(app, token, { remember: false, scheduled: false });
    assert.equal(service.directory().apps.find(entry => entry.id === app).connection.account, label);
  }
});

test("all reads fail closed on unexpected envelopes, HTTP errors and echoed credentials", async () => {
  for (const app of HOSTING_APPS) {
    for (const name of Object.keys(app.actions)) {
      for (const [status, reason, reply] of [
        [200, "unavailable", null], [200, "unavailable", { error: hidden }],
        [200, "unavailable", { unexpected: token }], [401, "expired"], [403, "permissions"],
        [404, "missing"], [429, "rate_limited"],
      ]) {
        const sample = fixture(app.id, status === 200 ? reply : { message: hidden }, { status });
        const result = await sample.read(name, inputs(app, name));
        assert.equal(sample.calls.length, 1);
        assert.equal(result.reason, reason, name);
        assert.ok(result.error && !result.error.includes(hidden) && !result.error.includes(token));
        assert.equal(result.data, undefined);
      }
    }
  }
});

test("rejects mismatched or ambiguous records and malformed scalar fields, even in a successful response", async () => {
  const deploy = { id: vercelId, state: "READY" };
  for (const [app, action, args, reply] of [
    ["vercel", "get_project", { id: projectId }, { id: "prj_other", name: "other" }],
    ["vercel", "list_projects", {}, { projects: [], errors: [{ message: hidden }] }],
    ["vercel", "list_deployments", { parent: projectId }, { deployments: [{ ...deploy, uid: "dpl_other" }] }],
    ["vercel", "list_deployments", { parent: projectId }, { deployments: [{ ...deploy, projectId: "prj_other" }] }],
    ["vercel", "get_deployment", { id: vercelId }, { ...deploy, created: { value: hidden } }],
    ["netlify", "get_site", { id: siteId }, { id: siteId, name: "192.0.2.2" }],
    ["netlify", "get_site", { id: siteId }, { id: siteId, name: "site", published_deploy: { id: netlifyId, site_id: appId } }],
    ["netlify", "list_deployments", { parent: siteId }, [{ id: netlifyId, site_id: appId, state: "ready" }]],
    ["netlify", "get_deployment", { id: netlifyId }, { id: netlifyId, state: "ready", published_at: hidden }],
    ["render", "list_services", {}, [{ service: { id: serviceId, name: "site", type: "web_service", suspended: hidden } }]],
    ["render", "list_deployments", { parent: serviceId }, [{ id: renderId, status: "live" }]],
    ["render", "get_deployment", { id: renderId, parent: serviceId }, { id: renderId, status: { value: hidden } }],
    ["digitalocean", "list_apps", {}, { apps: [{ id: appId, spec: { name: "shop" }, region: { slug: "192.0.2.2" } }] }],
    ["digitalocean", "get_app", { id: appId }, { app: { id: siteId, spec: { name: "shop" } } }],
    ["digitalocean", "list_deployments", { parent: appId }, { deployments: [{ id: oceanId, phase: hidden }] }],
    ["digitalocean", "get_deployment", { parent: appId, id: oceanId },
      { deployment: { id: oceanId, phase: "ACTIVE", progress: { error_steps: -1 } } }],
  ]) {
    const result = await fixture(app, reply).read(action, args);
    assert.equal(result.reason, "unavailable", action);
    assert.ok(!result.error.includes(hidden));
  }
});

test("list limits cap output even when the server ignores them, and empty lists stay empty", async () => {
  const projects = Array.from({ length: 80 }, (_, index) => ({ id: "prj_" + index, name: "project-" + index }));
  const result = await read("vercel", "list_projects", { limit: 25 }, "/v10/projects?limit=26", { projects });
  assert.deepEqual(result, { items: projects.slice(0, 25), more: true });
  for (const [app, name, path, reply] of [
    ["vercel", "list_projects", "/v10/projects?limit=11", { projects: [] }],
    ["netlify", "list_sites", "/api/v1/sites?per_page=11", []],
    ["render", "list_services", "/v1/services?limit=11", []],
    ["digitalocean", "list_apps", "/v2/apps?per_page=11", { apps: [] }],
  ]) {
    assert.deepEqual(await read(app, name, { limit: undefined }, path, reply), { items: [], more: false });
  }
});
