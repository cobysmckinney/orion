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
const serverHost = "private-console.corp.example";
const server = { host: serverHost, accessToken, api: "server" };
const origin = "https://" + serverHost;
const session = { user: { id: 12, name: "private-user" }, permissions: ["private-role"] };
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
function setup(reply = (_, i) => Response.json({ data: responses[i] ?? user }), choose) {
  const directory = join(root, String(++serial));
  const secrets = new Map();
  const vault = {
    description: "in the test vault",
    put: async (key, value) => secrets.set(key, value), get: async key => secrets.get(key), remove: async key => secrets.delete(key),
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ url, ...init, body });
    return reply(body, calls.length - 1, init.signal);
  };
  const app = choose ? { ...TANIUM_APP, credential: (input, options) => TANIUM_APP.credential(input, options, choose) } : TANIUM_APP;
  const create = () => createAppService({ accounts: createAppAccounts({ directory, vault }), catalog: [app], fetchImpl });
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

test("Server and Gateway are explicit setup choices. A path cannot switch the API", async () => {
  const method = methodForChannel("apps-tanium");
  for (const api of ["server", "gateway", "gateway-cac"]) {
    const args = [serverHost, accessToken, false, false, api];
    assert.deepEqual(checkArguments(method, args), args);
  }
  for (const value of [serverHost, origin, origin + "/", origin + "/api/v2", origin + "/api/v2/session/current/"]) {
    assert.equal(taniumHost(value, "server"), serverHost);
  }
  const { controller, calls, service } = setup();
  for (const api of [null, "arbitrary", "server/other", false, {}]) {
    assert.throws(() => checkArguments(method, [serverHost, accessToken, false, false, api]));
    assert.throws(() => controller.tanium(serverHost, accessToken, false, false, api));
    await assert.rejects(service.connect("tanium", { ...server, api }, { remember: false, scheduled: false }));
  }
  for (const value of [expected, origin + "/api/v2?next=elsewhere", origin + "/api/v2/session/logout", origin + "/console",
    origin + "/api/v2/../session", origin + "/api/v2%2f", origin + ":443", "http://" + serverHost, "127.0.0.1",
    "https://user@" + serverHost, "tenant.cloud.tanium.com", origin + "#", origin + "//"]) {
    assert.throws(() => taniumHost(value, "server"));
  }
  assert.throws(() => taniumHost(origin + "/api/v2", "gateway"));
  assert.equal(calls.length, 0);
});

const cac = { ...credential, api: "gateway-cac" };
const cacUser = { currentUser: { name: "private-user" } };
const temporary = { remember: false, scheduled: false };
const compliance = { app: "tanium", action: "get_c2c_summary" };

function withCertificate(reply) {
  const picks = [], requests = [];
  const sample = setup(() => assert.fail("never fall back to a token-only request"), async (url, signal) => {
    picks.push({ url, signal });
    return async (address, init) => {
      const body = JSON.parse(init.body);
      requests.push({ address, ...init, body });
      return reply(body, requests.length - 1, init.signal);
    };
  });
  return { ...sample, picks, requests };
}

test("Windows CAC checks the script's currentUser, then uses the same certificate for every Gateway read in this session", async () => {
  const { service, controller, picks, requests, calls, secrets, create } = withCertificate((_, i) =>
    Response.json({ data: i < 2 ? cacUser : responses[i - 1] }));
  const args = [expected + "/", " " + accessToken + " ", false, false, "gateway-cac", false];
  const method = methodForChannel("apps-tanium");
  assert.deepEqual(checkArguments(method, args), args);
  assert.throws(() => checkArguments(method, [...args.slice(0, -1), "yes"]));
  const waiting = controller.tanium(...args);
  assert.equal(waiting.pending.phase, "certificate");
  safe(waiting);
  while (controller.view().pending) await setImmediate();
  const app = controller.view().apps[0];
  assert.equal(app.connection?.account, "Tanium Gateway (CAC)");
  assert.equal(app.connection.session, true);
  assert.equal(app.connection.scheduled, false);
  assert.deepEqual(app.connection.granted, ["gateway", "cac"]);
  assert.deepEqual(service.connected()[0].actions.map(item => item.name), ["get_patch_deployment", "get_report", "get_report_summary"]);
  assert.deepEqual(service.connected({ unattended: true }), []);
  assert.deepEqual(create().connected(), []);
  assert.equal(secrets.size, 0);
  await assert.rejects(service.allowScheduled("tanium", true));
  assert.equal((await read(service, "get_question_summary", "42")).reason, "permissions");
  assert.equal((await service.read(compliance)).reason, "permissions");
  await service.check("tanium");
  const status = await read(service, "get_patch_deployment", "17");
  const definition = await read(service, "get_report", reportId);
  const summary = await read(service, "get_report_summary", reportId);
  assert.equal(status.data.status, "ACTIVE");
  assert.equal(definition.data.column_count, 3);
  assert.equal(summary.data.rows, 16);
  safe({ status, definition, summary, directory: controller.view(), tools: service.connected() });
  assert.deepEqual(picks.map(pick => pick.url), [expected]);
  assert.equal(calls.length, 0);
  assert.equal(requests.length, 5);
  for (const request of requests) {
    assert.equal(request.address, expected);
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("session"), accessToken);
    assert.equal(request.headers.has("authorization"), false);
    assert.equal(request.redirect, "error");
    assert.equal(request.credentials, "omit");
  }
  for (const request of requests.slice(0, 2)) assert.deepEqual(request.body, { query: "query { currentUser { name } }" });
  await service.disconnect("tanium");
  assert.deepEqual(service.connected(), []);
  assert.ok((await read(service, "get_report", reportId)).error);
  assert.equal(requests.length, 5);
});

test("CAC validates the address, token and session-only choices before the picker and fails closed on a lost binding", async () => {
  const { service, picks, requests, calls } = withCertificate(() => Response.json({ data: cacUser }));
  for (const input of [{ ...cac, host: "http://" + host }, { ...cac, host: origin + "/api/v2" }, { ...cac, accessToken: "bad token" },
    { ...cac, c2c: 1 }, { ...server, c2c: true }, { ...credential, c2c: true }]) {
    await assert.rejects(service.connect("tanium", input, temporary), { reason: "invalid" });
  }
  for (const options of [{ remember: true, scheduled: false }, { remember: true, scheduled: true }, { remember: false, scheduled: true }]) {
    await assert.rejects(service.connect("tanium", cac, options), { reason: "invalid" });
  }
  const session = { certificateHost: host, accessToken, granted: ["gateway", "cac"], send: () => assert.fail() };
  for (const invalid of [JSON.parse(JSON.stringify(session)), { ...session, host }, { ...session, serverHost },
    { ...session, granted: ["gateway"] }, { ...session, granted: ["gateway", "cac", "server"] }, { ...credential, granted: ["gateway", "cac"] }]) {
    assert.throws(() => appRequest(TANIUM_APP, invalid));
  }
  assert.deepEqual([picks.length, requests.length, calls.length], [0, 0, 0]);
});

test("CAC cancellation before selection or during authentication cannot publish a late connection", async () => {
  for (const atPicker of [true, false]) {
    const delayed = Promise.withResolvers();
    const entered = Promise.withResolvers();
    let sent = 0;
    const { controller, service, calls, secrets } = setup(() => assert.fail(), async (_, signal) => {
      if (atPicker) {
        entered.resolve(signal);
        await delayed.promise;
      }
      return async (_, init) => {
        sent++;
        entered.resolve(init.signal);
        await delayed.promise;
        return Response.json({ data: cacUser });
      };
    });
    controller.tanium(host, accessToken, false, false, "gateway-cac");
    const signal = await entered.promise;
    controller.cancel();
    assert.equal(signal.aborted, true);
    delayed.resolve();
    while (controller.view().pending) await setImmediate();
    assert.equal(sent, atPicker ? 0 : 1);
    assert.equal(calls.length, 0);
    assert.deepEqual(service.connected(), []);
    assert.equal(secrets.size, 0);
    safe(controller.view());
  }
});

test("CAC rejects absent identities, partial or echoed replies and redirects without retry or disclosure", async () => {
  for (const reply of [() => new Response("private-login"), () => Response.redirect("https://private-site.invalid/"),
    () => new Response("private-data", { status: 401 }), () => Response.json({ data: user }),
    () => Response.json({ data: { currentUser: { name: " " } } }), () => Response.json({ data: { currentUser: { name: [] } } }),
    () => Response.json({ data: cacUser, errors: [{ message: host + accessToken }] }),
    () => Response.json({ data: cacUser, error: "private-error" }), () => Response.json({ data: cacUser, echo: accessToken }),
    () => { throw new Error(host + accessToken); }]) {
    const { controller, service, calls, requests, secrets } = withCertificate(reply);
    controller.tanium(host, accessToken, false, false, "gateway-cac");
    while (controller.view().pending) await setImmediate();
    assert.ok(controller.view().apps[0].problem);
    safe(controller.view());
    assert.deepEqual(service.connected(), []);
    assert.deepEqual([calls.length, requests.length, secrets.size], [0, 1, 0]);
  }
});

test("C2C counts are a separate opt-in for one fixed cached reading, with no endpoint details or live fallback", async () => {
  const edge = (...values) => ({ node: { name: "private-host", c2c: { columns: [
    { name: "C2C Compliance Status", values }, { name: "private-rule", values: ["private-data"] },
  ] } } });
  const page = { pageInfo: { hasNextPage: true, endCursor: "private-cursor" }, edges: [
    edge("Compliant"), edge("Non-Compliant | Failed Rule - private-rule"), edge("unknown"), edge("compliant", "noncompliant"),
    edge(""), { node: { c2c: null } }, edge("Non-Compliant"), edge("private-host"),
  ] };
  let reply = { data: { endpoints: page } };
  const { service, requests, calls, controller } = withCertificate((_, i) => Response.json(i ? reply : { data: cacUser }));
  controller.tanium(host, accessToken, false, false, "gateway-cac", true);
  while (controller.view().pending) await setImmediate();
  assert.ok(service.connected()[0].actions.some(action => action.name === compliance.action));
  assert.match(controller.view().apps[0].actions.join(" "), /cached C2C/i);
  for (const extra of [{ id: "42" }, { query: "host" }, { sensor: "private-sensor" }, { host }, { source: "ts" }, { limit: 26 }]) {
    assert.equal((await service.read({ ...compliance, ...extra })).reason, "invalid");
  }
  assert.equal((await service.read(compliance, { unattended: true })).reason, "disabled");
  assert.equal(requests.length, 1);
  const summary = await service.read(compliance);
  assert.deepEqual(summary.data.counts, { compliant: 1, non_compliant: 2, unknown: 5 });
  assert.equal(summary.data.sampled, 8);
  assert.equal(summary.data.truncated, true);
  assert.match(summary.data.note, /Partial sample.*stale/);
  safe(summary);
  const { body } = requests[1];
  assert.deepEqual(body.variables, { first: 10, sensor: "C2C Compliance Status" });
  assert.match(body.query, /endpoints\(first: \$first, source: \{tds: \{\}\}\)/);
  assert.match(body.query, /sensorReadings\(sensors: \{name: \$sensor\}\)/);
  assert.doesNotMatch(body.query, /\bid\b|computerID|ipAddress|lastLoggedInUser|node\s*\{\s*name|\bts:|mutation/i);
  page.pageInfo.hasNextPage = false;
  const capped = await service.read({ ...compliance, limit: 2 });
  assert.equal(capped.data.truncated, true);
  assert.equal(capped.data.sampled, 2);
  assert.equal((await service.read(compliance)).data.truncated, false);
  page.edges = [
    { node: { c2c: { columns: [{ values: ["Non-Compliant", "Failed Rule - private-rule"] }] } } },
    { node: { c2c: { columns: [{ name: "Result", values: ["Compliant"] }] } } },
    edge("Compliant", "Failed Rule - private-rule"), edge("Non-Compliant (Failed Rule - private-rule)"),
    edge("Non-Compliant", "Compliant"), { node: { c2c: { columns: null } } },
  ];
  const variants = await service.read(compliance);
  assert.deepEqual(variants.data.counts, { compliant: 1, non_compliant: 2, unknown: 3 });
  safe(variants);
  for (reply of [{ data: { endpoints: page }, errors: [{ message: "private-error" }] }, { data: { endpoints: {} } },
    { data: { endpoints: { ...page, pageInfo: {} } } }, { data: { endpoints: { ...page, edges: [{}] } } }]) {
    const failure = await service.read(compliance);
    assert.ok(failure.error);
    safe(failure);
  }
  assert.equal(calls.length, 0);
  for (const input of [credential, server]) {
    const standard = setup(() => Response.json({ data: input === server ? session : user }));
    await standard.service.connect("tanium", input, temporary);
    assert.equal((await standard.service.read(compliance)).reason, "permissions");
    assert.equal(standard.calls.length, 1);
  }
});

const answer = (...values) => values.map(text => ({ text }));
const question = {
  question_id: 42, columns: columns.columns, row_count: 11, error_count: 0,
  rows: [
    { cid: 88, data: [answer("workstation-01"), answer("INSTALLED"), answer("yes")] },
    { cid: 89, data: [answer("private-name"), answer("private-detail"), answer("yes", "no")] },
    { cid: 90, data: [answer("192.0.2.1"), answer("failed"), []] },
  ],
};

test("a Server sign-in survives restart, checks the same host, and offers only existing question counts", async () => {
  const { controller, create, directory, calls, secrets } = setup((_, i) =>
    Response.json({ data: i < 2 ? session : { result_sets: [question] } }));
  safe(controller.tanium(origin + "/api/v2", " " + accessToken + " ", true, false, "server"));
  while (controller.view().pending) await setImmediate();
  const app = controller.view().apps[0];
  assert.equal(app.connection?.account, "Tanium Server");
  assert.deepEqual(app.connection.granted, ["server"]);
  assert.equal(app.actions.length, 1);
  assert.match(app.actions[0], /question/);
  assert.doesNotMatch(app.actions[0], /Gateway/);
  safe(controller.view());
  safe(readFileSync(join(directory, "accounts.json"), "utf8"));
  assert.deepEqual(JSON.parse([...secrets.values()][0]), { serverHost, accessToken, granted: ["server"] });
  const restarted = create();
  assert.deepEqual(restarted.connected({ unattended: true }), []);
  assert.deepEqual(restarted.connected()[0].actions.map(item => item.name), ["get_question_summary"]);
  await restarted.check("tanium");
  for (const action of ["get_patch_deployment", "get_report", "get_report_summary"]) {
    assert.equal((await read(restarted, action, "42")).reason, "permissions");
  }
  for (const id of ["0", "-1", "1.2", "42/saved_question", "current", reportId, "123456789012345678901"]) {
    assert.ok((await read(restarted, "get_question_summary", id)).error);
  }
  for (const extra of [{ host }, { url: origin }, { api: "gateway" }, { query: "private-query" }, { operation: "session" }, { limit: 26 }]) {
    assert.ok((await read(restarted, "get_question_summary", "42", extra)).error);
  }
  assert.equal(calls.length, 2);
  const summary = await read(restarted, "get_question_summary", "42", { limit: 3 });
  assert.equal(summary.data.rows, 3);
  assert.equal(summary.data.count_basis, "result_rows");
  assert.equal(summary.data.total, 3);
  assert.match(summary.data.note, /Each result row counts once/);
  assert.equal(summary.data.truncated, true);
  assert.match(summary.data.note, /Partial sample/);
  assert.deepEqual(summary.data.counts, [
    { column: "installation status", position: 2, totals: { installed: 1, other: 1, failed: 1 } },
    { column: "pending reboot", position: 3, totals: { yes: 1, other: 2 } },
  ]);
  safe({ summary, directory: restarted.directory(), tools: restarted.connected() });
  assert.deepEqual(calls.map(call => call.url), [origin + "/api/v2/session/current", origin + "/api/v2/session/current",
    origin + "/api/v2/result_data/question/42?row_start=0&row_count=3"]);
  for (const call of calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.body, undefined);
    assert.equal(call.headers.get("session"), accessToken);
    assert.equal(call.headers.has("authorization"), false);
    assert.equal(call.redirect, "error");
    assert.equal(call.credentials, "omit");
  }
  await restarted.disconnect("tanium");
  assert.equal(secrets.size, 0);
});

test("Server requests reject unbound routes, changed grant types and tampered hosts before sending the key", async () => {
  const { calls, secrets, service, create } = setup(() => Response.json({ data: { user_id: "12" } }));
  await service.connect("tanium", server, { remember: true, scheduled: false });
  const [key, text] = [...secrets][0];
  const saved = JSON.parse(text);
  const request = appRequest(TANIUM_APP, saved, { fetchImpl: () => assert.fail("must not make a request") });
  for (const input of [{}, { operation: "session", url: origin }, { operation: "session", method: "POST" },
    { operation: "session", body: {} }, { operation: "question", id: "42/other", limit: 2 },
    { operation: "question", id: "42", limit: 26 }, { operation: "arbitrary" }]) {
    await assert.rejects(request(input), /outside/);
  }
  for (const bad of [{ ...saved, serverHost: "http://" + host }, { ...saved, host }, { ...saved, granted: [] },
    { ...saved, granted: ["gateway", "server"] }, credential]) {
    secrets.set(key, JSON.stringify(bad));
    const restarted = create();
    assert.ok((await read(restarted, "get_question_summary", "42")).error);
    await assert.rejects(restarted.check("tanium"));
  }
  assert.equal(calls.length, 1);
});

test("Server rejects mismatched, erroneous and incomplete results and reports short pages honestly", async () => {
  let reply;
  const { service } = setup((_, index) => Response.json(index ? reply : { data: session }));
  await service.connect("tanium", server, { remember: false, scheduled: false });
  const summarize = () => read(service, "get_question_summary", "42");
  for (const set of [null, { ...question, question_id: 41 }, { ...question, question_id: undefined },
    { ...question, error_count: 1 }, { ...question, row_count: -1 },
    { ...question, error: "private-error" }, { ...question, errors: [{ message: "private-error" }] },
    { ...question, row_count: 2 }, { ...question, row_count: undefined }, { ...question, rows: null },
    { ...question, rows: [{ data: [] }] }, { ...question, columns: [] }, { ...question, columns: [{ name: 3 }] }]) {
    reply = { data: { result_sets: [set] } };
    assert.ok((await summarize()).error);
  }
  for (const data of [{ result_sets: [] }, { result_sets: [question, question] }, { result_sets: [question], error: "private-error" }]) {
    reply = { data };
    const failure = await summarize();
    assert.ok(failure.error);
    safe(failure);
  }
  reply = { data: { result_sets: [{ ...question, row_count: 0, rows: [] }] } };
  assert.equal((await summarize()).data.truncated, false);
  reply = { data: { result_sets: [{ ...question, question_id: "42", row_count: 3 }] } };
  const capped = await read(service, "get_question_summary", "42", { limit: 1 });
  assert.equal(capped.data.rows, 1);
  assert.equal(capped.data.truncated, true);
  const full = await read(service, "get_question_summary", "42", { limit: 3 });
  assert.equal(full.data.truncated, null);
  assert.match(full.data.note, /More result rows may exist/);
  assert.equal((await summarize()).data.truncated, false);
});

test("Server summaries use Tanium's built-in Count, not a sensor with the same name", async () => {
  const count = { name: "Count", hash: 0, type: 3 };
  const grouped = {
    ...question,
    columns: [count, { name: "Patch Status" }, { name: "private-name" }],
    row_count: 2,
    rows: [{ data: [answer("950"), answer("Installed"), answer("workstation-01")] },
      { data: [answer("3"), answer("Failed"), answer("private-name")] }],
  };
  const { service } = setup((_, index) => Response.json({ data: index ? { result_sets: [grouped] } : session }));
  await service.connect("tanium", server, { remember: false, scheduled: false });
  const summarize = (limit = 10) => read(service, "get_question_summary", "42", { limit });
  const summary = (await summarize()).data;
  assert.equal(summary.rows, 2);
  assert.equal(summary.count_basis, "tanium_count");
  assert.equal(summary.total, 953);
  assert.deepEqual(summary.counts[0].totals, { installed: 950, failed: 3 });
  assert.equal(summary.truncated, false);
  assert.match(summary.note, /Count column/);
  safe(summary);
  const partial = (await summarize(1)).data;
  assert.equal(partial.truncated, true);
  assert.equal(partial.rows, 1);
  assert.equal(partial.total, 950);
  assert.deepEqual(partial.counts[0].totals, { installed: 950 });
  for (const sensor of [{ ...count, hash: 125 }, { ...count, type: 1 }, { name: "Count" }]) {
    grouped.columns[0] = sensor;
    const fallback = (await summarize()).data;
    assert.equal(fallback.count_basis, "result_rows");
    assert.equal(fallback.total, 2);
    assert.deepEqual(fallback.counts[0].totals, { installed: 1, failed: 1 });
  }
  grouped.columns[0] = count;
  for (const cell of [null, [], answer("3", "4"), answer("0"), answer("-1"), answer("1.5"), answer("private-name"),
    answer("9007199254740992"), answer(String(Number.MAX_SAFE_INTEGER))]) {
    grouped.rows[0].data[0] = cell;
    const invalid = await summarize();
    assert.ok(invalid.error);
    safe(invalid);
  }
  grouped.rows[0].data[0] = answer("1");
  grouped.columns[2] = count;
  grouped.rows[0].data[2] = answer("1");
  grouped.rows[1].data[2] = answer("1");
  assert.ok((await summarize()).error);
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

test("a failed check names the likely cause without exposing the server, trying another API or saving a key", async () => {
  const network = code => () => { throw new TypeError("private-error", { cause: Object.assign(new Error(serverHost + accessToken), { code }) }); };
  const status = code => () => new Response("private-error", { status: code });
  for (const [reply, hint] of [
    [network("ENOTFOUND"), /resolve.*network or VPN/],
    [network("UNABLE_TO_VERIFY_LEAF_SIGNATURE"), /trusted HTTPS.*certificate/],
    [network("ERR_TLS_CERT_ALTNAME_INVALID"), /trusted HTTPS/],
    [network("ECONNREFUSED"), /port 443/],
    [() => Response.redirect("https://private-portal.invalid/"), /redirect/],
    [() => new Response("<html>private-login</html>"), /browser sign-in/],
    [() => Response.json({ error: "private-error" }), /signed-in user.*API selection/],
    [status(400), /signed-in user.*API selection/], [status(405), /support this Tanium API/],
    [status(401), /token.*trusted IP/], [status(403), /permissions/], [status(429), /limiting requests/],
    [status(404), /Tanium Server.*not found/],
  ]) {
    const { calls, controller, service, secrets } = setup(reply);
    controller.tanium(serverHost, accessToken, true, false, "server");
    while (controller.view().pending) await setImmediate();
    assert.match(controller.view().apps[0].problem, hint);
    safe(controller.view());
    assert.deepEqual(service.connected(), []);
    assert.equal(secrets.size, 0);
    assert.deepEqual(calls.map(call => call.url), [origin + "/api/v2/session/current"]);
  }
  const { calls, service } = setup(status(404));
  await assert.rejects(connect(service), /Gateway.*Tanium Server \(REST\)/);
  assert.deepEqual(calls.map(call => call.url), [expected]);
  const graphql = setup(() => Response.json({ errors: [{ message: "private-schema" }] }));
  await assert.rejects(connect(graphql.service), error => {
    assert.match(error.message, /Gateway availability/);
    assert.doesNotMatch(error.message, /denied access/);
    safe(error.message);
    return true;
  });
  assert.equal(graphql.secrets.size, 0);
});

test("Server needs a verified session, including after cancellation or a late reply", async () => {
  for (const bad of [{}, { data: {} }, { data: user }, { data: { user: { id: 0 } } }, { data: { user_id: "private-user" } },
    { data: session, errors: [{ message: "private-error" }] }, { data: session, error: "private-failure" },
    { data: { ...session, echo: accessToken } }, { data: { ...session, user: { id: 2 ** 55 } } }]) {
    const { calls, secrets, service } = setup(() => Response.json(bad));
    await assert.rejects(service.connect("tanium", server, { remember: true, scheduled: false }), error => { safe(error.message); return true; });
    assert.equal(secrets.size, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(service.connected(), []);
  }
  const delayed = Promise.withResolvers();
  const { controller, calls, secrets, service } = setup(() => delayed.promise);
  controller.tanium(serverHost, accessToken, true, false, "server");
  await setImmediate();
  controller.cancel();
  assert.equal(calls[0].signal.aborted, true);
  delayed.resolve(Response.json({ data: session }));
  while (controller.view().pending) await setImmediate();
  assert.deepEqual(service.connected(), []);
  assert.equal(secrets.size, 0);
  safe(controller.view());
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

test("an invalid Gateway address or malformed permissions in the vault fail before any key is sent", async () => {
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
  for (const granted of [null, {}, 0, "", ["server"]]) {
    secrets.set(name, JSON.stringify({ ...credential, granted }));
    await assert.rejects(restarted.check("tanium"));
    assert.ok((await read(restarted, "get_report", reportId)).error);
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
