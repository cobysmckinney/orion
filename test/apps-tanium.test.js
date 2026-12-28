import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fixtureHome } from "./helpers/fixture-home.js";
import { appRequest } from "../src/apps/request.js";
import { createAppService } from "../src/apps/service.js";
import { taniumHost, TANIUM_APP } from "../src/apps/tanium.js";
import { createAppConnections } from "../src/desktop/app-connections.js";
import { checkArguments } from "../src/desktop/ipc/contract.js";
import { methodForChannel } from "../src/desktop/ipc/index.js";

const { root } = fixtureHome("tanium");
const { createAppAccounts } = await import("../src/apps/accounts.js");
const host = "gateway.example.invalid";
const accessToken = "token-application-fixture";
const credential = { host, accessToken };
const expected = "https://" + host + "/plugin/products/gateway/graphql";
const reportId = "12345678-90ab-cdef-1234-567890abcdef";
const user = { currentUserContext: { user: { id: "123", username: "private-user" } } };
const privateText = /gateway\.example\.invalid|token-application-fixture|private-|workstation-|192\.0\.2\./i;
const safe = value => assert.doesNotMatch(JSON.stringify(value), privateText);
const patch = {
  id: "17", type: "INSTALL", platform: "WINDOWS", status: "ACTIVE", restart: true,
  updatedTime: "2026-06-24T18:00:00Z", stoppedTime: null, name: "private-job",
  schedule: { type: "SINGLE", startTime: "2026-06-25T18:00:00Z", endTime: null, overrideMaintenanceWindows: false },
  targets: { computerGroups: [{ name: "private-group" }] },
};
const columns = { columns: [{ name: "private-host" }, { name: "Installation Status" }, { name: "Pending Reboot" }] };
const report = { id: reportId, viewDetails: columns, name: "private-report", description: "private-details",
  createdTime: "2026-06-24T18:00:00Z", modifiedTime: "2026-06-25T11:00:00Z" };
const row = (count, status, reboot = ["Yes"]) => ({
  node: { count, columns: [{ values: ["workstation-01"] }, { values: [status] }, { values: reboot }] },
});
const results = { viewDetails: columns, pageInfo: { hasNextPage: false }, edges: [row(4, "INSTALLED"), row(6, "installed", ["No"]),
  row(3, "private-status", ["192.0.2.40"]), row(2, "FAILED", ["No"]), row(1, "Installing")] };
const responses = [user, { patchDeployment: patch }, { report }, { reportResultData: results }];

let serial = 0;
function setup(reply = (_, i) => Response.json({ data: responses[i] ?? user })) {
  const directory = join(root, String(++serial));
  const secrets = new Map();
  const vault = {
    description: "in the test vault",
    put: async (key, value) => secrets.set(key, value), get: async key => secrets.get(key), remove: async key => secrets.delete(key),
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, ...init, body });
    return reply(body, calls.length - 1, init.signal);
  };
  const create = () => createAppService({ accounts: createAppAccounts({ directory, vault }), catalog: [TANIUM_APP], fetchImpl });
  const service = create();
  const controller = createAppConnections({ service, googleScopes: [] });
  return { directory, secrets, calls, service, create, controller };
}

const connect = service => service.connect("tanium", credential, { remember: true, scheduled: false });
const read = (service, action, id, extra = {}) => service.read({ app: "tanium", action, id, ...extra });

test("Tanium setup accepts a DNS host or exact HTTPS Gateway URL, with no hidden routing inputs", () => {
  for (const input of [host, expected, "  " + host.toUpperCase(), expected + "/", "https://" + host + "/"]) assert.equal(taniumHost(input), host);
  assert.equal(taniumHost("example-api.cloud.tanium.com"), "example-api.cloud.tanium.com");
  for (const input of [null, 1, {}, "", "localhost", "x.localhost", "http://" + host, "127.0.0.1", "127.1", "0x7f.0x1",
    "[::1]", host + ":8443", host + "#x", host + "?x", host + "/console", expected + "/../other",
    host + "\\other", host + "/%2e", host + "@example.invalid", "http:/" + host, "x:.example.org",
    "name..example.org", "a.b.", "xn--abcd.example.org", "x".repeat(64) + ".org", "x".repeat(321),
    "-bad.example.org", "bad-.example.org", "example.cloud.tanium.com", "ü.example.org", "foo\nbar.invalid"]) {
    assert.throws(() => taniumHost(input), /Tanium/);
  }
  const method = methodForChannel("apps-tanium");
  assert.deepEqual(checkArguments(method, [host, accessToken, true, false]), [host, accessToken, true, false]);
  for (const values of [[null, accessToken, true, false], [host, {}, true, false], [host, accessToken, 1, false], [host, accessToken, false]]) {
    assert.throws(() => checkArguments(method, values));
  }
});

test("identity, saved host binding, patch windows and report summaries use fixed Gateway queries and bounded output", async () => {
  const { directory, calls, create, secrets, controller } = setup();
  assert.throws(() => controller.token("tanium", accessToken, false, false));
  const waiting = controller.tanium(host, accessToken, true, false);
  safe(waiting);
  while (controller.view().pending) await setImmediate();
  assert.equal(controller.view().apps[0].connection?.account, "Tanium Gateway");
  safe(controller.view());
  safe(readFileSync(join(directory, "accounts.json"), "utf8"));
  assert.deepEqual(JSON.parse([...secrets.values()][0]), credential);
  const restarted = create();
  assert.deepEqual(restarted.connected({ unattended: true }), []);
  const notAllowed = await restarted.read({ app: "tanium", action: "get_patch_deployment", id: "17" }, { unattended: true });
  assert.ok(notAllowed.error);
  assert.equal(calls.length, 1);
  const status = await read(restarted, "get_patch_deployment", "17");
  assert.equal(status.data.restart, true);
  assert.deepEqual(status.data.schedule, { type: "SINGLE", start: "2026-06-25T18:00:00.000Z", end: null, overrides_maintenance_windows: false });
  const info = await read(restarted, "get_report", reportId);
  assert.deepEqual(info.data.status_columns, ["installation status", "pending reboot"]);
  assert.equal(info.data.column_count, 3);
  const summary = await read(restarted, "get_report_summary", reportId, { limit: 4 });
  assert.equal(summary.data.rows, 15);
  assert.equal(summary.data.truncated, true);
  assert.match(summary.data.note, /Partial sample/);
  assert.equal(summary.data.grouped_rows, 4);
  assert.deepEqual(summary.data.counts, [
    { column: "installation status", position: 2, totals: { installed: 10, other: 3, failed: 2 } },
    { column: "pending reboot", position: 3, totals: { yes: 4, no: 8, other: 3 } },
  ]);
  safe({ status, info, summary, directory: restarted.directory(), tools: restarted.connected() });
  assert.deepEqual(calls.map(c => c.body.variables), [{}, { id: "17" }, { id: reportId }, { id: reportId, first: 4 }]);
  assert.match(calls.at(-1).body.query, /pageInfo\s*\{\s*hasNextPage\s*\}/);
  assert.doesNotMatch(calls.at(-1).body.query, /cursor/i);
  for (const call of calls) {
    assert.equal(call.url, expected);
    assert.equal(call.method, "POST");
    assert.equal(call.headers.get("session"), accessToken);
    assert.equal(call.headers.has("authorization"), false);
    assert.equal(call.redirect, "error");
    assert.equal(call.credentials, "omit");
    assert.match(call.body.query, /^query Gizmo/);
    assert.doesNotMatch(call.body.query, /mutation|sensors|computerGroups|username|targets|name\s*\(/i);
    safe(call.body);
  }
  await restarted.disconnect("tanium");
  assert.equal(secrets.size, 0);
  assert.ok((await read(restarted, "get_patch_deployment", "17")).error);
  assert.equal(calls.length, 4);
});

test("no key is sent for an invalid setup or on calls that try to change the endpoint or supply a query", async () => {
  const { calls, service } = setup();
  const options = { remember: false, scheduled: false };
  for (const value of [accessToken, { host: "http://" + host, accessToken }, { host, accessToken: "bad key" }]) {
    await assert.rejects(service.connect("tanium", value, options));
  }
  assert.equal(calls.length, 0);
  const request = appRequest(TANIUM_APP, credential, { fetchImpl: () => assert.fail("must not send a request") });
  for (const input of [{ url: "https://example.invalid", method: "POST" }, { url: expected, method: "POST" }, { method: "GET" }]) {
    await assert.rejects(request(input), /outside/);
  }
  await service.connect("tanium", credential, options);
  for (const [action, id, extra] of [["get_patch_deployment", "1.0"], ["get_patch_deployment", "0"],
    ["get_report", "17"], ["get_report_summary", "abc"], ["get_report", reportId, { query: "private-text" }],
    ["get_patch_deployment", "17", { host }], ["get_patch_deployment", "17", { url: expected }],
    ["get_report_summary", reportId, { limit: 26 }], ["mutation", "17"]]) {
    assert.ok((await read(service, action, id, extra)).error);
  }
  assert.equal(calls.length, 1);
});

test("failed authentication, expired tokens and partial GraphQL results disclose no private server data and save nothing", async () => {
  for (const reply of [() => Response.json({ data: { currentUserContext: { user: {} } } }),
    () => Response.json({ errors: [{ message: "private-error" }], data: user }),
    () => Response.json({ data: user, secretEcho: accessToken }), () => new Response("private-html", { status: 404 }),
    () => new Response("private-error", { status: 401 }), () => Response.redirect("https://example.invalid/", 302),
    () => { throw new Error(host + accessToken); }]) {
    const { service, secrets } = setup(reply);
    await assert.rejects(connect(service), error => { safe(error.message); return true; });
    assert.deepEqual(service.connected(), []);
    assert.equal(secrets.size, 0);
  }
});

test("cancel during the Gateway check leaves no credential, even after a late success", async () => {
  const delayed = Promise.withResolvers();
  const { controller, calls, secrets, service } = setup(() => delayed.promise);
  controller.tanium(host, accessToken, true, false);
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, false);
  controller.cancel();
  assert.equal(calls[0].signal.aborted, true);
  delayed.resolve(Response.json({ data: user }));
  while (controller.view().pending) await setImmediate();
  assert.deepEqual(service.connected(), []);
  assert.equal(secrets.size, 0);
  safe(controller.view());
});

test("a revoked scheduled grant also discards a late report and leaves interactive access intact", async () => {
  const delayed = Promise.withResolvers();
  const { calls, service } = setup((_, index) => index === 1 ? delayed.promise : Response.json({ data: index ? { report } : user }));
  await connect(service);
  await service.allowScheduled("tanium", true);
  assert.deepEqual(service.connected({ unattended: true }).map(entry => entry.app), ["tanium"]);
  const pending = service.read({ app: "tanium", action: "get_report", id: reportId }, { unattended: true });
  await setImmediate();
  assert.equal(calls.length, 2);
  await service.allowScheduled("tanium", false);
  delayed.resolve(Response.json({ data: { report } }));
  const refused = await pending;
  assert.equal(refused.reason, "disabled");
  assert.equal(refused.data, undefined);
  assert.equal((await read(service, "get_report", reportId)).data.id, reportId);
  safe(refused);
});

test("an invalid address in the vault fails before any key is sent", async () => {
  const { calls, service, secrets, create } = setup();
  await connect(service);
  const [name] = secrets.keys();
  const restarted = create();
  for (const bad of ["http://gateway.example.invalid", null, "https://gateway.example.invalid/other", "localhost"]) {
    secrets.set(name, JSON.stringify({ host: bad, accessToken }));
    const result = await read(restarted, "get_report", reportId);
    assert.equal(result.reason, "invalid");
    safe(result);
  }
  assert.equal(calls.length, 1);
});

test("refuse mismatched, malformed and partial reads. Never invent a complete count", async () => {
  let data;
  const { service } = setup((_, index) => Response.json(index ? data : { data: user }));
  await connect(service);
  for (const item of [null, { ...patch, id: "18" }, { ...patch, status: "private-status" }, { ...patch, restart: "true" },
    { ...patch, schedule: undefined }, { ...patch, schedule: false }, { ...patch, updatedTime: undefined },
    { ...patch, updatedTime: "bad" }, { ...patch, updatedTime: "2025-13-32T91:00:00" },
    { ...patch, updatedTime: "2026-02-30T07:00:00Z" }, { ...patch, updatedTime: "2026-02-28T07:00:00" }]) {
    data = { data: { patchDeployment: item } };
    assert.ok((await read(service, "get_patch_deployment", "17")).error);
  }
  for (const item of [null, { ...report, id: "18" }, { ...report, viewDetails: {} }, { ...report, viewDetails: { columns: [{}] } }]) {
    data = { data: { report: item } };
    assert.ok((await read(service, "get_report", reportId)).error);
  }
  for (const item of [null, { ...results, edges: {} }, { ...results, edges: [row(-1)] },
    { ...results, pageInfo: undefined }, { ...results, pageInfo: { hasNextPage: "false" } },
    { ...results, edges: [row(1.3)] }, { ...results, edges: [row(Number.MAX_SAFE_INTEGER), row(1)] },
    { ...results, edges: [{ node: { count: 3, columns: [] } }] }]) {
    data = { data: { reportResultData: item } };
    assert.ok((await read(service, "get_report_summary", reportId)).error);
  }
  data = { data: { reportResultData: results }, errors: [{ message: host + "private-data" }] };
  const partial = await read(service, "get_report_summary", reportId);
  assert.ok(partial.error);
  safe(partial);
  data = { data: { reportResultData: { ...results, edges: [] } } };
  const empty = await read(service, "get_report_summary", reportId);
  assert.equal(empty.data.rows, 0);
  assert.equal(empty.data.truncated, false);
  data = { data: { reportResultData: { ...results, pageInfo: { hasNextPage: true, endCursor: "private-token" },
    edges: [row(3, "failed")] } } };
  const short = await read(service, "get_report_summary", reportId, { limit: 25 });
  assert.equal(short.data.truncated, true);
  assert.equal(short.data.rows, 3);
  assert.match(short.data.note, /Partial sample/);
  safe(short);
  data = { data: { reportResultData: { ...results, viewDetails: { columns: [{ name: "private-host" }] },
    edges: [{ node: { count: 2, columns: [{ values: ["workstation-01"] }] } }] } } };
  const unlabeled = await read(service, "get_report_summary", reportId);
  assert.match(unlabeled.data.note, /No recognized status/);
  assert.deepEqual(unlabeled.data.counts, []);
  assert.equal(unlabeled.data.rows, 2);
  safe(unlabeled);
  data = { data: { reportResultData: { ...results, edges: [row(1, null, ["yes", "no"])] } } };
  assert.deepEqual((await read(service, "get_report_summary", reportId)).data.counts.map(x => x.totals), [{ other: 1 }, { other: 1 }]);
  data = { data: { patchDeployment: { ...patch, schedule: null } } };
  assert.equal((await read(service, "get_patch_deployment", "17")).data.schedule, null);
});
