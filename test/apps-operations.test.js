// Exercise the real request boundary with in-memory accounts and JSON
// fixtures. No provider, local data folder or operating system store is used.
import test from "node:test";
import assert from "node:assert/strict";
import { OPERATIONS_APPS } from "../src/apps/operations.js";
import { OPERATIONS_DIRECTORY } from "../src/apps/operations-directory.js";
import { createAppService } from "../src/apps/service.js";

const apps = Object.fromEntries(OPERATIONS_APPS.map(app => [app.id, app]));
const secret = "fixture-operations-token";
const hidden = "unselected-private-data";
const signed = `https://example.invalid/path?signature=${hidden}`;
const cloud = "0123456789abcdef0123456789abcdef";
const timestamp = "2026-01-01T00:00:00Z";
const success = result => ({ success: true, result, errors: [] });
const checks = {
  cloudflare: ["api.cloudflare.com", "/client/v4/user/tokens/verify", success({ id: cloud, status: "active" }), "Cloudflare API token"],
  betterstack: ["incidents.betterstack.com", "/api/v8/incidents?per_page=1", { data: [] }, "Better Stack Uptime"],
  pagerduty: ["api.pagerduty.com", "/services?limit=1", { services: [] }, "PagerDuty services"],
  sentry: ["sentry.io", "/api/0/", { auth: { scopes: ["org:read", "event:read"] }, user: null }, "Sentry integration"],
};
const session = { remember: false, scheduled: false };

function fixture(app, reply, { connected = true, status = 200 } = {}) {
  const calls = [];
  let record = connected ? { app, ref: "one", account: "Testing" } : null;
  const accounts = {
    current: id => id === app ? record : null,
    list: () => new Map(record ? [[app, record]] : []),
    load: async () => ({ accessToken: secret }),
    connect: async (id, credential, account) => {
      assert.equal(id, app);
      assert.deepEqual(credential, { accessToken: secret });
      record = { app, ref: "one", account };
    },
    checked: async (current, account) => { assert.equal(current, record); record.account = account; },
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, ...init, headers: Object.fromEntries(init.headers) });
    return Response.json(reply, { status });
  };
  return { calls, service: createAppService({ catalog: [apps[app]], accounts, fetchImpl }) };
}

function requestFor(app, call, path) {
  assert.equal(call.url, `https://${checks[app][0]}${path}`);
  assert.equal(call.method, "GET");
  assert.equal(call.body, undefined);
  assert.equal(call.credentials, "omit");
  assert.equal(call.redirect, "error");
  assert.deepEqual(call.headers, {
    accept: app === "pagerduty" ? "application/vnd.pagerduty+json;version=2" : "application/json",
    authorization: (app === "pagerduty" ? "Token token=" : "Bearer ") + secret,
  });
}

async function read(app, action, args, reply, path) {
  const { calls, service } = fixture(app, reply);
  const result = await service.read({ app, action, limit: 1, ...args });
  assert.equal(calls.length, 1, action);
  requestFor(app, calls[0], path);
  assert.equal(result.error, undefined, action);
  assert.equal(result.action, action);
  assert.ok(result.data.items.length <= (args.limit ?? 1));
  assert.ok(!JSON.stringify(result).includes(hidden));
  return result.data.items;
}

test("operations verify access on one fixed host per app and publish only their directory metadata and named reads", async () => {
  assert.deepEqual(OPERATIONS_DIRECTORY.map(row => row.id), Object.keys(checks));
  assert.deepEqual(OPERATIONS_APPS.map(row => row.id), Object.keys(checks));
  for (const entry of OPERATIONS_DIRECTORY) {
    assert.deepEqual(Object.keys(entry).sort(), ["category", "description", "id", "name", "reads"]);
    assert.equal(entry.category, "Operations");
    assert.ok(entry.description && entry.name && entry.reads.length);
    const { id } = entry;
    const [host, path, reply, expected] = checks[id];
    assert.deepEqual(apps[id].hosts, [host]);
    assert.equal(apps[id].auth, id === "pagerduty" ? "pagerduty" : "bearer");
    assert.ok(apps[id].setup);
    assert.equal(new URL(apps[id].help).protocol, "https:");
    const { calls, service } = fixture(id, reply, { connected: false });
    await service.connect(id, secret, session);
    await service.check(id);
    assert.equal(calls.length, 2);
    for (const call of calls) requestFor(id, call, path);
    const [listed] = service.directory().apps;
    assert.equal(listed.connection.account, expected);
    assert.deepEqual(listed.actions, entry.reads);
    const [{ actions }] = service.connected();
    assert.ok(actions.length >= 3 && actions.length <= 5);
    for (const action of actions) {
      assert.match(action.name, /^(list|get)_[a-z_]+$/);
      assert.ok(action.description);
      for (const key of [...action.optional, ...action.required]) assert.ok(["parent", "id"].includes(key));
    }
    assert.ok(!JSON.stringify(listed).includes(secret));
    assert.deepEqual(service.connected({ unattended: true }), []);
  }
});

test("Cloudflare returns only zone health and Pages deployment summaries with name-based project lookup", async () => {
  const zone = { id: cloud, paused: false, status: "active", activated_on: timestamp, modified_on: timestamp,
    name: hidden, name_servers: [hidden], owner: { email: hidden }, account: { id: hidden } };
  assert.deepEqual(await read("cloudflare", "get_zone", { id: cloud.toUpperCase() }, success(zone), `/client/v4/zones/${cloud}`),
    [{ id: cloud, paused: false, status: "active", activated_at: timestamp, updated_at: timestamp }]);
  const path = `/client/v4/accounts/${cloud}/pages/projects`;
  const deploy = {
    id: "abcd1234-1357-2468-1234-123456abcdef", environment: "production", latest_stage: { name: "deploy", status: "success" },
    created_on: timestamp, modified_on: timestamp, url: signed, env_vars: { password: hidden }, deployment_trigger: { metadata: hidden },
  };
  const project = { name: "docs-1", id: hidden, latest_deployment: deploy, domains: [hidden], deployment_configs: hidden };
  const [entry] = await read("cloudflare", "list_pages_projects", { parent: cloud }, success([project, null]), path + "?per_page=1");
  assert.deepEqual(entry, { id: "docs-1", latest_environment: "production", latest_stage: "deploy",
    latest_status: "success", latest_updated_at: timestamp });
  const args = { parent: cloud, id: entry.id };
  assert.deepEqual(await read("cloudflare", "get_pages_project", args, success(project), path + "/docs-1"), [entry]);
  assert.deepEqual(await read("cloudflare", "list_pages_deployments", args, success([deploy, null]), path + "/docs-1/deployments?per_page=1"),
    [{ id: deploy.id, environment: "production", stage: "deploy", status: "success", created_at: timestamp, updated_at: timestamp }]);
  const max = await read("cloudflare", "list_pages_projects", { parent: cloud, limit: 25 },
    success(Array(30).fill({ name: "draft", latest_deployment: null })), path + "?per_page=10");
  assert.equal(max.length, 10);
  assert.deepEqual(max[0], { id: "draft" });
});

const incident = {
  id: "14", type: "incident", attributes: {
    name: "Checkout", status: "Started", started_at: timestamp, team_name: hidden, url: signed,
    response_content: hidden, response_url: signed, cause: hidden, acknowledged_by: hidden, screenshot_url: signed,
  },
  relationships: { monitor: { data: { id: "21", type: "monitor" } }, heartbeat: { data: { id: hidden } } },
};
const sla = { id: "21", type: "monitor_sla", attributes: {
  availability: 99.999, total_downtime: 6, number_of_incidents: 2, longest_incident: 4, average_incident: 3, url: signed,
} };

test("Better Stack follows only monitor IDs into a seven-day summary and keeps response content and targets out", async () => {
  const page = { data: [incident, null], pagination: { next: signed } };
  const path = "/api/v8/incidents";
  const [entry] = await read("betterstack", "list_incidents", {}, page, path + "?per_page=1");
  assert.deepEqual(entry, { id: "14", name: "Checkout", status: "Started", started_at: timestamp, monitor_id: "21" });
  assert.deepEqual(await read("betterstack", "list_incidents", { parent: entry.monitor_id }, page, path + "?per_page=1&monitor_id=21"), [entry]);
  assert.deepEqual(await read("betterstack", "get_incident", { id: entry.id }, { data: incident }, path + "/14"), [entry]);
  assert.deepEqual(await read("betterstack", "get_availability", { id: entry.monitor_id }, { data: sla },
    "/api/v6/monitors/21/sla?from=now-6d"), [{ id: "21", availability_percent: 99.999, downtime_seconds: 6,
    incident_count: 2, longest_incident_seconds: 4, average_incident_seconds: 3 }]);
  assert.equal(await apps.betterstack.check(async () => page), "Better Stack Uptime");
  const unsafe = { ...incident, attributes: { ...incident.attributes, name: signed } };
  assert.equal((await read("betterstack", "get_incident", { id: "14" }, { data: unsafe }, path + "/14"))[0].name, undefined);
});

const pagerService = { id: "PIJ90N7", name: "Checkout", status: "active", integrations: [hidden], escalation_policy: hidden };
const pagerIncident = {
  id: "QABCDEFGHIJKLM", incident_number: 14, title: "Service degraded", status: "acknowledged", urgency: "high",
  priority: { summary: "P1", description: hidden }, service: { id: pagerService.id, summary: pagerService.name },
  created_at: timestamp, last_status_change_at: timestamp, updated_at: "2026-01-02T00:00:00Z",
  first_trigger_log_entry: hidden, incident_key: hidden,
  body: { details: hidden }, assignments: [hidden], conference_bridge: hidden, html_url: signed,
};

test("PagerDuty keeps repeated open statuses and a single service filter, with no responders, logs or integrations", async () => {
  const [service] = await read("pagerduty", "list_services", {}, { services: [pagerService, null] }, "/services?limit=1");
  assert.deepEqual(service, { id: pagerService.id, name: "Checkout", status: "active" });
  assert.deepEqual(await read("pagerduty", "get_service", { id: service.id }, { service: pagerService }, "/services/PIJ90N7"), [service]);
  const page = { incidents: [pagerIncident, null] };
  const path = "/incidents?limit=1&sort_by=created_at%3Adesc";
  const filter = "&service_ids%5B%5D=PIJ90N7";
  const open = "&date_range=all&statuses%5B%5D=triggered&statuses%5B%5D=acknowledged";
  const [summary] = await read("pagerduty", "list_incidents", { parent: service.id }, page, path + filter);
  assert.deepEqual(summary, { id: pagerIncident.id, number: 14, title: "Service degraded", status: "acknowledged", urgency: "high",
    priority: "P1", service_id: service.id, service: "Checkout", created_at: timestamp, last_status_change_at: timestamp,
    updated_at: pagerIncident.updated_at });
  assert.deepEqual(await read("pagerduty", "list_open_incidents", { parent: service.id }, page, path + open + filter), [summary]);
  assert.deepEqual(await read("pagerduty", "list_open_incidents", {}, { incidents: [] }, path + open), []);
  assert.deepEqual(await read("pagerduty", "list_incidents", {}, { incidents: [] }, path), []);
  assert.deepEqual(await read("pagerduty", "get_incident", { id: summary.id }, { incident: pagerIncident },
    "/incidents/" + summary.id), [summary]);
});

test("operational lists report partial results without exposing provider tokens or claiming unknown totals", async () => {
  for (const [app, action, reply, more, args = {}] of [
    ["pagerduty", "list_open_incidents", { incidents: [pagerIncident], more: true }, true],
    ["pagerduty", "list_incidents", { incidents: [pagerIncident], more: false }, false],
    ["pagerduty", "list_services", { services: [pagerService, null], more: false }, true],
    ["pagerduty", "list_services", { services: [pagerService], more: signed }, null],
    ["betterstack", "list_incidents", { data: [incident], pagination: { next: signed } }, true],
    ["betterstack", "list_incidents", { data: [incident], pagination: { next: null } }, false],
    ["cloudflare", "list_pages_projects", { ...success([{ name: "news" }]), result_info: { total_count: 3 } }, true, { parent: cloud }],
    ["sentry", "list_projects", [{ id: "5", name: "Shop" }], null, { parent: "shop" }],
  ]) {
    const { service, calls } = fixture(app, reply);
    const { data } = await service.read({ app, action, limit: 1, ...args });
    assert.equal(data.more, more);
    if (more === null) assert.match(data.note, /more items may exist/i);
    assert.equal(data.items.length, 1);
    assert.equal(calls.length, 1);
    assert.ok(!JSON.stringify(data).includes(hidden));
  }
});

test("Sentry scopes reads to a known organization and returns issue counts without exception text or event data", async () => {
  const path = "/api/0/organizations/acme-labs";
  const parent = "acme-labs";
  const project = { id: "42", name: "Checkout", slug: "checkout", platform: "python", dateCreated: timestamp, teams: [hidden] };
  const [entry] = await read("sentry", "list_projects", { parent }, [project, null], path + "/projects/?per_page=1");
  assert.deepEqual(entry, { id: "42", name: "Checkout", slug: "checkout", platform: "python", created_at: timestamp });
  const row = { id: "68", shortId: "CHECKOUT-B", status: "unresolved", priority: "high", level: "error", count: "15",
    userCount: 0, firstSeen: timestamp, lastSeen: timestamp, project, title: hidden, metadata: { value: hidden },
    culprit: hidden, assignedTo: hidden, tags: [hidden], entries: [{ stacktrace: hidden }], permalink: signed };
  const filtered = path + "/issues/?query=is%3Aunresolved&sort=date&limit=1&collapse=stats";
  const [issue] = await read("sentry", "list_issues", { parent, id: entry.id }, [row, null], filtered + "&project=42");
  assert.deepEqual(issue, { id: "68", short_id: "CHECKOUT-B", project_id: "42", status: "unresolved", priority: "high",
    level: "error", event_count: "15", user_count: 0, first_seen: timestamp, last_seen: timestamp });
  assert.deepEqual(await read("sentry", "list_issues", { parent }, [], filtered), []);
  assert.deepEqual(await read("sentry", "get_issue", { parent, id: issue.id }, row, path + "/issues/68/?collapse=tags"), [issue]);
});

test("anonymous responses, inactive tokens, missing scopes and provider errors never create a connection", async () => {
  const invalid = {
    cloudflare: [success({ id: cloud, status: "expired" }), success({ status: "active" }),
      { success: false, result: { status: "active", id: cloud } }, { ...checks.cloudflare[2], errors: [hidden] }],
    betterstack: [{ data: [null] }, { data: [{ ...incident, type: "monitor" }] }, { data: [], errors: hidden }],
    pagerduty: [{ services: [{}] }, { services: [], error: { message: hidden } }],
    sentry: [{ auth: null, user: null }, { auth: { scopes: ["org:read"] } }, { auth: { scopes: ["event:read"] } },
      { auth: { scopes: "org:read event:read" } }],
  };
  for (const [app, replies] of Object.entries(invalid)) {
    for (const reply of [...replies, null, { error: hidden }, { ...checks[app][2], echo: secret }]) {
      const { service, calls } = fixture(app, reply, { connected: false });
      await assert.rejects(service.connect(app, secret, session), error =>
        !error.message.includes(hidden) && !error.message.includes(secret));
      assert.equal(calls.length, 1);
      assert.deepEqual(service.connected(), []);
    }
  }
});

function validArgs(app, action) {
  if (app === "cloudflare") return { parent: cloud, id: action === "get_zone" ? cloud : "docs-1" };
  if (app === "pagerduty") return { parent: pagerService.id, id: pagerIncident.id };
  return { parent: app === "sentry" ? "acme" : "14", id: "21" };
}

test("each read rejects invalid IDs, transport overrides, unapproved filters and out-of-range limits before dispatch", async () => {
  for (const { id: app, actions } of OPERATIONS_APPS) {
    const { service, calls } = fixture(app, {});
    for (const [action, { required, optional }] of Object.entries(actions)) {
      const fields = [...required, ...optional];
      const values = validArgs(app, action);
      const input = { app, action, ...Object.fromEntries(fields.map(key => [key, values[key]])) };
      for (const extra of [{ limit: 0 }, { limit: 26 }, { limit: 2.1 }, { query: "all" }, { url: signed },
        { headers: {} }, { method: "POST" }, { body: {} }, { action: "list_targets" }, { action: "toString" }]) {
        assert.equal((await service.read({ ...input, ...extra })).reason, "invalid");
      }
      assert.equal((await service.read(input, { unattended: true })).reason, "disabled");
      for (const key of fields) {
        for (const value of [".", "..", "bad/path", "%2e%2e", "id?query=1", "bad.host", "user@host", "a:b", "-1", "1".repeat(65)]) {
          assert.ok((await service.read({ ...input, [key]: value })).error, `${app} ${action} ${key}`);
        }
      }
      for (const key of required) assert.equal((await service.read({ ...input, [key]: undefined })).reason, "invalid");
    }
    assert.equal(calls.length, 0);
  }
});

test("each operation safely reports malformed results, missing access and rate limits without forwarding provider bodies", async () => {
  for (const { id: app, actions } of OPERATIONS_APPS) {
    for (const [action, { required, optional }] of Object.entries(actions)) {
      const keys = [...required, ...optional];
      const values = validArgs(app, action);
      const input = { app, action, ...Object.fromEntries(keys.map(key => [key, values[key]])) };
      for (const [status, reason] of [[200, "unavailable"], [401, "expired"], [403, "permissions"], [429, "rate_limited"]]) {
        const { service, calls } = fixture(app, { message: hidden }, { status });
        const result = await service.read(input);
        assert.equal(calls.length, 1, action);
        assert.equal(result.reason, reason);
        assert.deepEqual(Object.keys(result).sort(), ["error", "reason"]);
        assert.ok(!JSON.stringify(result).includes(hidden));
      }
    }
  }
});

test("mismatched IDs, invalid resource types, impossible availability and partial-success responses fail closed", async () => {
  for (const [app, action, reply] of [
    ["cloudflare", "get_zone", success({ id: "f".repeat(32), status: "active" })],
    ["cloudflare", "get_zone", { success: false, result: { id: cloud, status: "active" } }],
    ["cloudflare", "get_pages_project", success({ name: "not-the-project" })],
    ["cloudflare", "list_pages_deployments", success([{ id: "bad/id" }])],
    ["betterstack", "get_incident", { data: incident }],
    ["betterstack", "get_availability", { data: { ...sla, type: "monitor" } }],
    ["betterstack", "get_availability", { data: { ...sla, attributes: { ...sla.attributes, availability: 101 } } }],
    ["betterstack", "get_availability", { data: { ...sla, attributes: { ...sla.attributes, number_of_incidents: -1 } } }],
    ["betterstack", "list_incidents", { data: [incident], errors: [hidden] }],
    ["pagerduty", "get_incident", { incident: { ...pagerIncident, id: "Q000001" } }],
    ["pagerduty", "list_services", { services: [pagerService], error: hidden }],
    ["pagerduty", "get_incident", { incident: { ...pagerIncident, status: { details: hidden } } }],
    ["sentry", "get_issue", { id: "22", status: "ignored", title: hidden }],
    ["sentry", "list_projects", [{ id: Number.MAX_SAFE_INTEGER + 1 }]],
  ]) {
    const { service, calls } = fixture(app, reply);
    const keys = apps[app].actions[action].required;
    const args = Object.fromEntries(keys.map(key => [key, validArgs(app, action)[key]]));
    const result = await service.read({ app, action, ...args });
    assert.equal(calls.length, 1);
    assert.equal(result.reason, "unavailable", action);
    assert.ok(!JSON.stringify(result).includes(hidden));
  }
});

test("oversized incident lists, nested values, credential-like titles and signed links are bounded or omitted", async () => {
  const rows = Array(60).fill({
    ...pagerIncident, title: "x".repeat(5000), priority: { summary: { details: hidden } },
    service: { id: "bad/id", summary: signed }, urgency: "hi\u202egh",
  });
  const items = await read("pagerduty", "list_incidents", { limit: 25 }, { incidents: rows }, "/incidents?limit=25&sort_by=created_at%3Adesc");
  assert.equal(items.length, 25);
  assert.equal(items[0].title.length, 240);
  assert.equal(items[0].urgency, "hi gh");
  for (const key of ["priority", "service", "service_id"]) assert.ok(!(key in items[0]));
  for (const title of [`Failure at ${signed}`, `access_token=${hidden}`, `Checkout?signature=${hidden}`,
    `Error\n${hidden}`, `Bearer ${hidden}`, { text: hidden }]) {
    const [entry] = await read("pagerduty", "get_incident", { id: pagerIncident.id }, { incident: { ...pagerIncident, title } },
      "/incidents/" + pagerIncident.id);
    assert.equal(entry.title, undefined);
  }
});
