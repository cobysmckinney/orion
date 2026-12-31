// Exercise both sides of the Worker boundary with an in-memory stand-in
// for synchronous Durable Object storage and a synthetic GitHub installation.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { ISSUE_REPOSITORY } from "../src/legacy-names.js";
import { FEEDBACK_URL, ISSUES_URL, REPORT_SCHEMA, TECHNICAL_SCHEMA, prepareReport } from "../src/feedback/report.js";
import { receiveFeedback, submitFeedback } from "../site/feedback/relay.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const secrets = {
  GITHUB_APP_CLIENT_ID: "Iv1.test-client", GITHUB_APP_INSTALLATION_ID: "789",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
};
const feature = action => prepareReport({ kind: "feature", action, subject: "tasks", option: "in bulk" }, null);
const report = feature("Pause");
const headers = { "Content-Type": "application/json" };
const personal = "fictional@example.test";
const token = "synthetic-installation-token";
const created = (input, number = 123) => Response.json({ ...input, number, html_url: `${ISSUES_URL}/${number}` }, { status: 201 });

function relay(t, { issue = created, install = () => Response.json({ token }, { status: 201 }), credentials = secrets } = {}) {
  const storage = new Map();
  const kv = {
    get: key => structuredClone(storage.get(key)),
    put: (key, value) => storage.set(key, structuredClone(value)),
  };
  const inbox = { getByName: name => {
    if (name !== "gizmo") throw new Error("Unexpected inbox.");
    return { submit: payload => submitFeedback(payload, kv, credentials) };
  } };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const input = JSON.parse(options.body);
    calls.push({ url, ...options, input });
    return url.endsWith("/access_tokens") ? install(input) : issue(input);
  });
  const send = (body = report.payload, options = {}, url = FEEDBACK_URL) =>
    receiveFeedback(new Request(url, { method: "POST", body, headers, ...options }), { INBOX: inbox });
  return { send, calls, entries: () => kv.get("recent") };
}

test("the Worker has one dedicated host and no preview or application logs", () => {
  const config = JSON.parse(readFileSync(new URL("../site/feedback/wrangler.jsonc", import.meta.url)));
  assert.deepEqual(config.routes, [{ pattern: new URL(FEEDBACK_URL).host, custom_domain: true }]);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.observability.enabled, false);
  assert.deepEqual(config.secrets.required.sort(), Object.keys(secrets).sort());
  assert.equal(config.durable_objects.bindings[0].name, "INBOX");
});

test("the only two upstream requests are a scoped installation token and the exact reviewed issue", async t => {
  const { send, calls, entries } = relay(t);
  const response = await send(report.payload, { headers: { ...headers, "User-Agent": personal, Authorization: `Bearer ${personal}`,
    "CF-Connecting-IP": "192.0.2.42", Cookie: `session=${personal}` } });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { number: 123, digest: report.digest });
  assert.equal(calls.length, 2);
  const [auth, issue] = calls;
  assert.equal(auth.url, "https://api.github.com/app/installations/789/access_tokens");
  const [header, claims, signature] = auth.headers.Authorization.slice(7).split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "RS256", typ: "JWT" });
  const { iss, exp, iat } = JSON.parse(Buffer.from(claims, "base64url"));
  assert.equal(iss, secrets.GITHUB_APP_CLIENT_ID);
  assert.ok(iat < Date.now() / 1000 && exp > Date.now() / 1000 && exp - iat <= 600);
  assert.ok(verify("RSA-SHA256", Buffer.from(header + "." + claims), publicKey, Buffer.from(signature, "base64url")));
  assert.deepEqual(auth.input, { repositories: [ISSUE_REPOSITORY.split("/")[1]], permissions: { issues: "write" } });
  assert.equal(issue.url, `https://api.github.com/repos/${ISSUE_REPOSITORY}/issues`);
  assert.equal(issue.headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(issue.input, { title: report.title, body: report.body });
  for (const call of calls) {
    assert.equal(call.method, "POST");
    assert.equal(call.redirect, "manual");
    assert.equal(call.headers["User-Agent"], "Gizmo-Feedback");
    assert.doesNotMatch(JSON.stringify(call), /fictional|192\.0\.2\.42|PRIVATE KEY/);
  }
  assert.deepEqual(entries(), [{ at: entries()[0].at, digest: report.digest, number: 123 }]);
  const same = await send();
  assert.equal(same.status, 200);
  assert.deepEqual(await same.json(), { number: 123, digest: report.digest });
  assert.equal(calls.length, 2);
});

test("reject arbitrary content, client metadata, drift and malformed envelopes before reserving a write", async t => {
  const { send, entries, calls } = relay(t);
  const { payload, digest } = report;
  const original = JSON.parse(payload);
  const extra = fields => JSON.stringify({ ...original, ...fields });
  for (const body of ["", "not json", "null", payload + " ", extra({ title: personal }), extra({ repo: "other/repo" }),
    extra({ version: "28.2.0+custom" }), extra({ choices: { ...original.choices, email: personal } }),
    extra({ choices: { ...original.choices, steps: [personal] } }), extra({ choices: { kind: "bug" } }),
    payload.replace('{"choices"', '{"__proto__":{"path":"private"},"choices"'),
    payload.replace('{"choices"', '{"choices":"private","choices"')]) {
    const response = await send(body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid" });
  }
  assert.equal((await send(payload.replace(digest, "different"))).status, 409);
  assert.equal((await send(payload, {}, FEEDBACK_URL + "?debug=true")).status, 404);
  assert.equal((await send(payload, {}, FEEDBACK_URL + "/other")).status, 404);
  assert.equal((await send(null, { method: "GET" })).status, 405);
  for (const h of [{ Origin: "https://example.test" }, { "Content-Encoding": "gzip" }, { "Content-Type": "text/plain" }]) {
    assert.equal((await send(payload, { headers: { ...headers, ...h } })).status, 400);
  }
  assert.equal((await send(payload, { headers: { ...headers, "Content-Length": "4097" } })).status, 413);
  assert.equal((await send("é".repeat(2049))).status, 413);
  assert.equal(entries(), undefined);
  assert.equal(calls.length, 0);
});

test("technical facts are checked again and never decide whether a report was filed", async t => {
  const choices = { kind: "bug", action: "Run", subject: "bots", observed: "The result is incomplete" };
  const facts = times => ({ system: "Windows 11", failed_steps: [{ tool: "bot_run", problem: "timed out", times }] });
  const first = prepareReport(choices, null, facts("once"));
  const { send, calls, entries } = relay(t);
  const { technical, ...rest } = JSON.parse(first.payload);
  for (const bad of [{ ...technical, user: personal }, { ...technical, system: personal }, { failed_steps: [{ tool: personal, problem: "timed out", times: "once" }] },
    null, [], personal]) {
    assert.equal((await send(JSON.stringify({ choices: rest.choices, version: null, technical: bad, digest: rest.digest }))).status,
      bad === null ? 409 : 400);
  }
  assert.equal((await send(JSON.stringify({ choices: JSON.parse(report.payload).choices, version: null, technical: {}, digest: report.digest }))).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await send(first.payload)).status, 201);
  assert.deepEqual(calls[1].input, { title: first.title, body: first.body });
  // Trying again after more has failed, leaving the facts out, or from an older release.
  for (const again of [prepareReport(choices, null, facts("2 to 5 times")), prepareReport(choices, null, {}), prepareReport(choices, null)]) {
    const same = await send(again.payload);
    assert.equal(same.status, 200);
    assert.deepEqual(await same.json(), { number: 123, digest: again.digest });
  }
  assert.equal(calls.length, 2);
  assert.equal(entries().length, 1);
});

test("the longest report the choices can make is accepted", async t => {
  const longest = (values, count = 1) => [...values].sort((a, b) => b.length - a.length).slice(0, count);
  const fill = schema => schema.type === "object"
    ? Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, fill(value)]))
    : schema.type !== "array" ? longest(schema.enum)[0]
      : schema.items.enum ? longest(schema.items.enum, schema.maxItems) : Array.from({ length: schema.maxItems }, () => fill(schema.items));
  const { benefit, today, needs, how_often, ...choices } = fill(REPORT_SCHEMA);
  const full = prepareReport({ ...choices, kind: "bug" }, "27.3.0-beta.20261230.99", fill(TECHNICAL_SCHEMA));
  assert.ok(full.title.length <= 256);
  const { send } = relay(t);
  assert.equal((await send(full.payload)).status, 201);
});

test("concurrent receipts preserve other reservations and a pending issue cannot be posted twice", async t => {
  const first = Promise.withResolvers(), started = Promise.withResolvers();
  const { send, calls } = relay(t, { issue: input => {
    if (input.title !== report.title) return created(input, 456);
    started.resolve();
    return first.promise;
  } });
  const pending = send();
  await started.promise;
  assert.equal((await send()).status, 502);
  const next = feature("Resume").payload;
  assert.equal((await send(next)).status, 201);
  first.resolve(created(report));
  assert.equal((await pending).status, 201);
  assert.equal((await (await send()).json()).number, 123);
  assert.equal((await (await send(next)).json()).number, 456);
  assert.equal(calls.length, 4);
});

test("a definite upstream refusal allows another approved attempt, an uncertain outcome suppresses it", async t => {
  for (const options of [{ credentials: {} }, { credentials: { ...secrets, GITHUB_APP_INSTALLATION_ID: "../other" } },
    { install: () => new Response(personal, { status: 401 }) }, { install: () => Response.json({}, { status: 201 }) },
    { issue: () => new Response(personal, { status: 422 }) }]) {
    const { send, calls } = relay(t, options);
    const refused = await send();
    assert.equal(refused.status, 503);
    assert.deepEqual(await refused.json(), { error: "unavailable" });
    assert.equal((await send()).status, 503);
    assert.equal(calls.length, options.credentials ? 0 : options.issue ? 4 : 2);
  }
  for (const issue of [() => { throw new Error(personal); }, () => new Response(personal, { status: 500 }),
    () => new Response(personal, { status: 201 }), () => new Response("x".repeat(65537), { status: 201 }),
    () => new Response(null, { status: 307 }), () => created({ title: "Different", body: report.body }),
    () => Response.json({ ...report, number: 7, html_url: "https://example.test/" }, { status: 201 })]) {
    const { send, calls } = relay(t, { issue });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await send();
      assert.equal(result.status, 502);
      assert.deepEqual(await result.json(), { error: "unknown" });
    }
    assert.equal(calls.length, 2);
  }
});

test("submission caps are shared across all senders and expire without an identifier", async t => {
  const { send, entries, calls } = relay(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const actions = ["Start", "Pause", "Resume", "Stop", "Run"];
  const subjects = ["tasks", "chats", "messages", "skills", "dictation", "downloads", "bots", "notifications"];
  for (const subject of subjects) {
    for (const action of actions) {
      const { payload } = prepareReport({ kind: "feature", action, subject }, null);
      assert.equal((await send(payload)).status, 201);
    }
    assert.equal((await send()).status, 429);
    now += 600_000;
  }
  assert.equal((await send()).status, 429);
  assert.equal(entries().length, 40);
  assert.equal(calls.length, 80);
  now += 86_400_000;
  assert.equal((await send()).status, 201);
  assert.equal(entries().length, 1);
});

async function expectLimited(response, seconds) {
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "limited" });
  assert.equal(response.headers.get("retry-after"), String(seconds));
  assert.equal(response.headers.get("cache-control"), "no-store");
}

// A burst can block submissions alone, outlast the daily limit or expire well before it.
const firstSevenBatches = [0, 10, 20, 30, 40, 50, 60];
for (const { batches, opens } of [
  { batches: [0], opens: 10 },
  { batches: [...firstSevenBatches, 70], opens: 1440 },
  { batches: [...firstSevenBatches, 1439], opens: 1449 },
]) {
  test(`after five refusals at minute ${batches.at(-1)} the shared limit opens at minute ${opens}`, async t => {
    const start = Date.now();
    let now = start, healthy = false;
    t.mock.method(Date, "now", () => now);
    const { send, calls, entries } = relay(t, {
      issue: input => healthy ? created(input) : new Response(null, { status: 422 }),
    });
    const first = { headers: { ...headers, "CF-Connecting-IP": "192.0.2.1" } };
    const other = { headers: { ...headers, "CF-Connecting-IP": "192.0.2.2" } };
    const recovered = feature("Resume");
    for (const minute of batches) {
      now = start + minute * 60_000;
      for (let i = 0; i < 5; i++) {
        const refused = await send(report.payload, first);
        assert.equal(refused.status, 503);
        assert.equal(refused.headers.has("retry-after"), false);
      }
    }
    healthy = true;
    const retry = () => send(recovered.payload, other);
    await expectLimited(await retry(), (opens - batches.at(-1)) * 60);
    if (opens > 1440) {
      now = start + 86_400_000;
      await expectLimited(await retry(), 540);
    }
    now = start + opens * 60_000 - 1;
    await expectLimited(await retry(), 1);
    const attempts = batches.length * 5;
    assert.equal(calls.length, attempts * 2);
    assert.equal(entries().length, attempts);
    assert.ok(entries().every(entry => !entry.digest && !entry.number));
    now = start + opens * 60_000;
    assert.equal((await retry()).status, 201);
    const replay = await send(recovered.payload, first);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { number: 123, digest: recovered.digest });
    assert.equal(calls.length, attempts * 2 + 2);
  });
}

test("a full window still identifies confirmed and uncertain duplicates before checking the limit", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const unknown = feature("Start");
  const { send, calls } = relay(t, {
    issue: input => input.title === unknown.title ? new Response(null, { status: 500 }) : created(input),
  });
  assert.equal((await send()).status, 201);
  now += 1_001;
  assert.equal((await send(unknown.payload)).status, 502);
  for (const action of ["Stop", "Run", "Resume"]) assert.equal((await send(feature(action).payload)).status, 201);
  await expectLimited(await send(feature("Open").payload), 599);
  assert.equal((await send()).status, 200);
  assert.equal((await send(unknown.payload)).status, 502);
  assert.equal(calls.length, 10);
});
