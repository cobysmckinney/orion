import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { fixtureHome } from "./helpers/fixture-home.js";
import { appRequest } from "../src/apps/request.js";
import { createAppService } from "../src/apps/service.js";
import { APP_INFO, directoryEntry } from "../src/apps/directory.js";
import { createAppConnections } from "../src/desktop/app-connections.js";
import { matchingApps, readMailAccess, relatedApps, setupChoices, sortedApps } from "../src/desktop/renderer/app-directory.js";
import { OPTIONAL_SKILLS } from "../src/optional-skills/catalog.js";

const { root } = fixtureHome("connected-apps");
const { createAppAccounts } = await import("../src/apps/accounts.js");
const { APP_CATALOG } = await import("../src/apps/index.js");
const { GOOGLE_APP, GOOGLE_SCOPES, googleAccess } = await import("../src/apps/google.js");
const { createAppsFeature } = await import("../src/features/apps.js");
const { checkArguments } = await import("../src/desktop/ipc/contract.js");
const { methodForChannel } = await import("../src/desktop/ipc/index.js");
const secret = "sample-sign-in-123";
const app = {
  id: "sample", name: "Sample", category: "Files", auth: "bearer", hosts: ["api.example.invalid"],
  check: async request => (await request({ url: "https://api.example.invalid/me" })).name,
  actions: {
    find: { description: "Search documents", required: ["query"], run: (args, request) =>
      request({ url: "https://api.example.invalid/search?" + new URLSearchParams({ q: args.query }) }) },
    item: { description: "Get a document", required: ["id"], run: (args, request) =>
      request({ url: "https://api.example.invalid/docs/" + encodeURIComponent(args.id) }) },
  },
};
const args = { app: "sample", action: "find", query: "meeting notes" };
const remember = { remember: true, scheduled: false };
const session = { remember: false, scheduled: false };

let serial = 0;
function sample(options = {}) {
  const secrets = new Map();
  const directory = join(root, String(++serial));
  const vault = {
    description: "in the test vault",
    put: async (name, value) => secrets.set(name, value),
    get: async name => secrets.get(name),
    remove: async name => secrets.delete(name),
  };
  const makeAccounts = () => createAppAccounts({ directory, vault });
  const accounts = makeAccounts();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, ...init });
    return Response.json(url.endsWith("/me") ? { name: "Pat" } : { items: [{ name: "Agenda" }] });
  };
  const service = createAppService({ accounts, catalog: [app], fetchImpl, ...options });
  return { service, calls, directory, secrets, makeAccounts, accounts, vault };
}

test("a saved connection is verified, the UI never receives a key, and unattended access is opt-in", async () => {
  const { calls, directory, service, makeAccounts, secrets } = sample();
  await service.connect(app.id, secret, remember);
  assert.equal(calls[0].headers.get("Authorization"), "Bearer " + secret);
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].credentials, "omit");
  assert.equal(service.directory().apps[0].connection.account, "Pat");
  assert.equal(JSON.stringify(service.directory()).includes(secret), false);
  assert.equal(readFileSync(join(directory, "accounts.json"), "utf8").includes(secret), false);
  assert.equal(secrets.size, 1);
  assert.equal(service.connected({ unattended: true }).length, 0);
  const feature = createAppsFeature(service);
  assert.match(feature.context().text, /Sample/);
  assert.equal(feature.context({ headless: () => true }).text, "");
  assert.equal(feature.context({ allows: () => false }).text, "");
  assert.equal((await service.read(args, { unattended: true })).reason, "disabled");
  assert.equal(calls.length, 1);
  await service.allowScheduled(app.id, true);
  assert.match(feature.context({ headless: () => true }).text, /Sample/);
  const result = await service.read(args, { unattended: true });
  assert.equal(result.data.items[0].name, "Agenda");
  assert.ok(Date.parse(result.checked_at));
  assert.equal(calls[1].url, "https://api.example.invalid/search?q=meeting+notes");
  const otherProcess = makeAccounts();
  assert.equal(otherProcess.current(app.id).scheduled, true);
  await otherProcess.disconnect(app.id);
  assert.equal(secrets.size, 0);
  assert.equal((await service.read(args)).reason, "unconfigured");
  assert.equal(service.connected().length, 0);
  assert.equal(calls.length, 2);
});

test("temporary access ends with the process and cannot be granted to background jobs", async () => {
  const { service, calls, makeAccounts, secrets } = sample();
  await service.connect(app.id, secret, session);
  assert.equal(makeAccounts().current(app.id), null);
  assert.equal(service.directory().apps[0].connection.session, true);
  assert.equal(secrets.size, 0);
  await assert.rejects(service.allowScheduled(app.id, true));
  for (const input of [
    { ...args, url: "https://example.invalid" }, { ...args, headers: {} }, { ...args, limit: 26 },
    { ...args, query: "\0" }, { ...args, action: "toString" }, { ...args, app: "__proto__" },
    { app: "sample", action: "item", id: "../secret" }, { app: "sample", action: "item", id: ".." },
    { ...args, query: " " }, { ...args, action: "__proto__" },
  ]) assert.equal((await service.read(input)).reason, "invalid");
  assert.equal(calls.length, 1);
  assert.equal((await service.read(args)).data.items.length, 1);
  await service.disconnect(app.id);
  assert.equal(service.connected().length, 0);
});

test("app credentials are restricted to exact HTTPS hosts and a bounded, non-redirecting request", async () => {
  const called = [];
  const request = appRequest(app, { accessToken: secret }, {
    fetchImpl: async url => { called.push(url); return Response.json({ ok: true }); },
  });
  for (const url of ["http://api.example.invalid", "https://api.example.invalid.trap.invalid",
    "https://api.example.invalid@other.invalid/test", "https://api.example.invalid:9999", "https://someone@api.example.invalid"]) {
    await assert.rejects(request({ url }));
  }
  const url = "https://api.example.invalid/check";
  await assert.rejects(request({ url, method: "DELETE" }));
  await assert.rejects(request({ url, headers: { Authorization: "value" } }));
  await assert.rejects(request({ url, headers: { host: "another.invalid" } }));
  await assert.rejects(request({ url, headers: { cookie: "a=b" } }));
  assert.equal(called.length, 0);
  assert.deepEqual(await request({ url }), { ok: true });
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(appRequest(app, { accessToken: secret }, { signal: cancel.signal })({ url }), { name: "AbortError" });
});

test("an account name that cleans up to nothing cannot strand a sign-in or replace a working one", async () => {
  let name = "\u0001\u202e\u2069";
  const { service, secrets, makeAccounts } = sample({ fetchImpl: async () => Response.json({ name }) });
  for (const options of [remember, session]) {
    await assert.rejects(service.connect(app.id, secret, options), { reason: "permissions" });
    assert.equal(secrets.size, 0);
    assert.deepEqual(service.connected(), []);
  }
  name = "Pat";
  await service.connect(app.id, secret, remember);
  name = "\u007f";
  await assert.rejects(service.check(app.id), { reason: "permissions" });
  assert.equal(makeAccounts().current(app.id).account, "Pat");
  await service.disconnect(app.id);
  assert.equal(secrets.size, 0);
});

test("provider failure, echoed auth, malformed or oversized responses never escape to the caller or persist", async () => {
  for (const fetchImpl of [
    async () => { throw new Error(secret); }, async () => Response.json({ name: secret }),
    async () => new Response(secret, { status: 401 }), async () => Response.json({ info: secret }, { status: 403 }),
    async () => new Response("not-json"), async () => new Response("x".repeat(4 * 1024 * 1024 + 1)),
  ]) {
    const { service, secrets } = sample({ fetchImpl });
    await assert.rejects(service.connect(app.id, secret, remember), error => !error.message.includes(secret));
    assert.equal(secrets.size, 0);
    assert.deepEqual(service.connected(), []);
  }
});

test("app responses cannot echo a quoted credential, a secret property name or just the Basic payload", async () => {
  const token = 'quoted-"fixture\\credential';
  const basic = Buffer.from(token + ":api_token").toString("base64");
  for (const data of [{ name: token }, { [token]: true }, { name: "value " + basic }]) {
    const request = appRequest({ ...app, auth: "basic-token" }, { accessToken: token }, {
      fetchImpl: async () => Response.json(data),
    });
    await assert.rejects(request({ url: "https://api.example.invalid/me" }), /unusable response/);
  }
});

test("an account change in another process invalidates a pending result and an old refresh", async () => {
  let answer;
  const reply = new Promise(resolve => { answer = resolve; });
  let dispatched;
  const started = new Promise(resolve => { dispatched = resolve; });
  const { service, accounts, makeAccounts, secrets } = sample({ fetchImpl: async url => {
    if (url.endsWith("/me")) return Response.json({ name: "Pat" });
    dispatched();
    return reply;
  } });
  await service.connect(app.id, secret, remember);
  const before = accounts.current(app.id);
  const result = service.read(args);
  await started;
  await makeAccounts().disconnect(app.id);
  await service.connect(app.id, "new-sample-token", remember);
  answer(Response.json({ contacts: ["old-account"] }));
  assert.equal((await result).reason, "changed");
  await assert.rejects(accounts.rotate(before, { accessToken: "obsolete" }));
  assert.equal(secrets.size, 1);
  assert.equal((await accounts.load(accounts.current(app.id))).accessToken, "new-sample-token");
});

test("a failed key deletion revokes reads first and can be retried", async () => {
  const { service, vault, secrets } = sample();
  await service.connect(app.id, secret, remember);
  const remove = vault.remove;
  vault.remove = async () => { throw new Error("locked"); };
  await assert.rejects(service.disconnect(app.id), /disabled/);
  assert.equal(service.directory().apps[0].connection.removing, true);
  assert.equal((await service.read(args)).reason, "unconfigured");
  vault.remove = remove;
  await service.disconnect(app.id);
  assert.equal(secrets.size, 0);
});

test("a sign-in for an app Gizmo no longer offers is removed, and a locked keyring is retried", async () => {
  const { accounts, secrets, vault, directory, makeAccounts } = sample();
  const save = id => accounts.connect(id, { accessToken: secret, granted: ["server"] }, "Tanium Server", { remember: true, scheduled: true });
  await save("tanium");
  await save(app.id);
  const restarted = () => createAppService({ accounts: makeAccounts(), catalog: [app] });
  const { remove } = vault;
  vault.remove = async () => { throw new Error("locked"); };
  await assert.rejects(restarted().removeRetired(), /disabled/);
  assert.equal(makeAccounts().current("tanium").scheduled, false);
  assert.equal(secrets.size, 2);
  vault.remove = remove;
  await restarted().removeRetired();
  await restarted().removeRetired();
  assert.equal(makeAccounts().current("tanium"), null);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(directory, "accounts.json"), "utf8")).accounts), [app.id]);
  assert.equal(secrets.size, 1);
  assert.equal(makeAccounts().current(app.id).scheduled, true);
});

test("a failed Google key rotation cleanup survives a restart and disconnect removes both keys", async () => {
  const { accounts, makeAccounts, directory, vault, secrets } = sample();
  const original = { accessToken: secret, refreshToken: "first-offline-token", granted: ["gmail", "drive"] };
  const replacement = { ...original, refreshToken: "second-offline-token", granted: ["gmail"] };
  await accounts.connect("google", original, "Pat", { ...remember, scheduled: true });
  const before = accounts.current("google");
  const [oldKey] = secrets.keys();
  const remove = vault.remove;
  vault.remove = async name => {
    if (name === oldKey) throw new Error(original.refreshToken);
    return remove(name);
  };
  await assert.rejects(accounts.rotate(before, replacement), error =>
    error.reason === "storage" && !error.message.includes(original.refreshToken));
  assert.equal(secrets.size, 2);
  assert.deepEqual(makeAccounts().current("google").granted, ["gmail"]);
  assert.doesNotMatch(readFileSync(join(directory, "accounts.json"), "utf8"), /offline-token|sample-sign-in/);
  await assert.rejects(makeAccounts().disconnect("google"), /disabled/);
  assert.equal(accounts.current("google").removing, true);
  assert.equal(accounts.current("google").scheduled, false);
  vault.remove = remove;
  await makeAccounts().disconnect("google");
  assert.equal(accounts.current("google"), null);
  assert.equal(secrets.size, 0);
});

test("the next read retries old key removal and never falls back to the previous Google sign-in", async () => {
  const { accounts, makeAccounts, vault, secrets } = sample();
  await accounts.connect("google", { accessToken: secret }, "Pat", remember);
  const before = accounts.current("google");
  const remove = vault.remove;
  vault.remove = async () => { throw new Error("locked"); };
  const next = { accessToken: "new-access" };
  await assert.rejects(accounts.rotate(before, next));
  await assert.rejects(accounts.load(before));
  vault.remove = remove;
  const restarted = makeAccounts();
  assert.deepEqual(await restarted.load(restarted.current("google")), next);
  assert.equal(secrets.size, 1);
  await assert.rejects(accounts.rotate(before, { accessToken: "stale" }));
  assert.equal(secrets.size, 1);
  await restarted.disconnect("google");
  assert.equal(secrets.size, 0);
});

test("queued Google reads preserve the grant and the reason when a renewal fails", async () => {
  const credential = { clientId: "gizmo-test.apps.googleusercontent.com", clientSecret: "test-client-secret",
    accessToken: "old-access-token", refreshToken: "1//test-offline", granted: ["gmail"], expiresAt: 0 };
  for (const [failure, reason] of [
    [new Response(null, { status: 429 }), "rate_limited"],
    [new Response("private error", { status: 503 }), "unavailable"],
    [new Response(null, { status: 408 }), "timeout"],
    [Response.json({ error: "disabled_client", error_description: "private error" }, { status: 401 }), "invalid_client"],
    [Response.json({ error: "invalid_grant", error_description: "private error" }, { status: 400 }), "expired"],
  ]) {
    const methods = [];
    const { service, accounts } = sample({ catalog: [GOOGLE_APP], googleAccess, fetchImpl: async (url, options) => {
      methods.push(options.method);
      if (url === "https://oauth2.googleapis.com/token") {
        assert.equal(new URLSearchParams(options.body).get("refresh_token"), credential.refreshToken);
        if (methods.length === 1) return failure;
        return Response.json({ access_token: "new-access-token", expires_in: 3600 });
      }
      assert.equal(new URL(url).hostname, "gmail.googleapis.com");
      assert.equal(options.headers.get("Authorization"), "Bearer new-access-token");
      return Response.json({ messages: [] });
    } });
    await accounts.connect("google", credential, "pat@example.invalid", { ...remember, scheduled: true });
    const before = accounts.current("google");
    const read = () => service.read({ app: "google", action: "gmail_search", query: "meeting" }, { unattended: true });
    const rejected = reason === "expired" || reason === "invalid_client";
    const [failed, recovered] = await Promise.all([read(), ...(rejected ? [] : [read()])]);
    assert.equal(failed.reason, reason);
    assert.doesNotMatch(JSON.stringify(failed), /private error|test-offline|access-token|test-client-secret/);
    assert.equal(accounts.current("google").ref, before.ref);
    if (rejected) {
      assert.deepEqual(methods, ["POST"]);
      assert.match(failed.error, reason === "expired" ? /expired|revoked/ : /Desktop app client/);
    } else {
      assert.doesNotMatch(failed.error, /reconnect|expired|sign in/i);
      assert.deepEqual(methods, ["POST", "POST", "GET"]);
      assert.deepEqual(recovered.data.items, []);
    }
  }
});

test("a restarted desktop removes the original offline grant when Google renews without a new refresh token", async () => {
  const credential = { clientId: "gizmo-test.apps.googleusercontent.com", clientSecret: "test-client-secret",
    accessToken: "old-access-token", refreshToken: "1//test-offline", granted: ["gmail"], expiresAt: 0 };
  const options = { catalog: [GOOGLE_APP], googleAccess, fetchImpl: async url => {
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ email: "pat@example.invalid", email_verified: true });
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "new-access-token", expires_in: 3600 });
    assert.fail("A failed cleanup must stop before reading mail.");
  } };
  const { service, secrets, vault, makeAccounts } = sample(options);
  await service.connect("google", credential, remember);
  const remove = vault.remove;
  vault.remove = async () => { vault.remove = remove; throw new Error(credential.refreshToken); };
  const failed = await service.read({ app: "google", action: "gmail_search", query: "meeting" });
  assert.equal(failed.reason, "storage");
  assert.doesNotMatch(JSON.stringify(failed), /test-offline/);
  assert.equal(secrets.size, 2);
  for (const saved of secrets.values()) assert.equal(JSON.parse(saved).refreshToken, credential.refreshToken);
  const restarted = createAppService({ ...options, accounts: makeAccounts() });
  const controller = createAppConnections({ service: restarted, googleScopes: GOOGLE_SCOPES });
  const { apps: [entry] } = await controller.disconnect("google");
  assert.equal(entry.problem, null);
  assert.equal(entry.connection, null);
  assert.equal(secrets.size, 0);
});

test("a vault that fails after writing leaves a recoverable, disabled connection", async () => {
  const { accounts, makeAccounts, vault, secrets } = sample();
  const remove = vault.remove;
  vault.put = async (name, value) => { secrets.set(name, value); throw new Error(secret); };
  vault.remove = async () => { throw new Error(secret); };
  await assert.rejects(accounts.connect("google", { accessToken: secret }, "Pat", remember),
    error => error.reason === "storage" && !error.message.includes(secret));
  assert.equal(secrets.size, 1);
  assert.equal(makeAccounts().current("google").removing, true);
  vault.remove = remove;
  await makeAccounts().disconnect("google");
  assert.equal(secrets.size, 0);
});

test("disconnect during an in-flight refresh revokes reads and cannot strand a late key", async () => {
  const { accounts, makeAccounts, vault, secrets } = sample();
  await accounts.connect("google", { accessToken: secret }, "Pat", { ...remember, scheduled: true });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  vault.put = async (name, value) => {
    started.resolve();
    await finish.promise;
    secrets.set(name, value);
  };
  const before = accounts.current("google");
  const rotating = accounts.rotate(before, { accessToken: "new-access" });
  const other = makeAccounts();
  await started.promise;
  try {
    await assert.rejects(other.rotate(before, { accessToken: "stale" }), { reason: "changed" });
    await assert.rejects(other.disconnect("google"), /disabled/);
    assert.equal(other.current("google").scheduled, false);
    await assert.rejects(other.load(before), { reason: "changed" });
  } finally {
    finish.resolve();
    await assert.rejects(rotating, { reason: "changed" });
  }
  assert.equal(other.current("google"), null);
  assert.equal(secrets.size, 0);
});

test("a cancelled initial save hides the reservation and removes a late key", async () => {
  const { accounts, makeAccounts, vault, secrets } = sample();
  const controller = new AbortController();
  const other = makeAccounts();
  let visible;
  vault.put = async (name, value) => {
    visible = other.list().has("google");
    controller.abort();
    secrets.set(name, value);
  };
  await assert.rejects(accounts.connect("google", { accessToken: secret }, "Pat",
    { ...remember, signal: controller.signal }), { name: "AbortError" });
  assert.equal(visible, false);
  assert.equal(other.current("google"), null);
  assert.equal(secrets.size, 0);
});

test("a Google connection uses only granted reads, renews the credential and refuses a late cancelled sign-in", async () => {
  const google = { ...app, id: "google", actions: { find: { ...app.actions.find, scope: "drive" }, item: { ...app.actions.item, scope: "calendar" } } };
  const { service, accounts, calls } = sample({ catalog: [google], googleAccess: async previous => ({ ...previous, refreshToken: "updated" }) });
  const controller = createAppConnections({
    service, googleScopes: [{ id: "drive", name: "Drive" }], chooseClient: async () => "{}",
    googleSignIn: async () => ({ granted: ["drive"], accessToken: secret, refreshToken: "original" }),
  });
  assert.throws(() => controller.google(["other"], true, false), /Invalid/);
  assert.throws(() => controller.token("google", secret, true, false), /Invalid/);
  assert.throws(() => controller.token("unlisted", secret, true, false), /Invalid/);
  assert.equal(controller.google(["drive"], true, false).pending.phase, "signing-in");
  controller.cancel();
  await setImmediate();
  assert.deepEqual(service.connected(), []);
  controller.google(["drive"], true, false);
  while (controller.view().pending) await setImmediate();
  assert.deepEqual(service.connected()[0].actions.map(item => item.name), ["find"]);
  assert.equal((await service.read({ app: "google", action: "item", id: "abc" })).reason, "permissions");
  assert.equal(calls.length, 1);
  assert.equal((await service.read({ ...args, app: "google" })).data.items[0].name, "Agenda");
  assert.equal((await accounts.load(accounts.current("google"))).refreshToken, "updated");
  await controller.disconnect("google");
  assert.equal(service.connected().length, 0);
});

test("a narrower Google grant after renewal immediately blocks the read and updates the directory", async () => {
  const google = { ...app, id: "google", actions: { find: { ...app.actions.find, scope: "drive" } } };
  const { service, calls } = sample({
    catalog: [google],
    googleAccess: async previous => ({ ...previous, granted: ["calendar"] }),
  });
  await service.connect("google", { accessToken: secret, granted: ["calendar", "drive"] }, remember);
  assert.equal((await service.read({ ...args, app: "google" })).reason, "permissions");
  assert.equal(calls.length, 1);
  assert.deepEqual(service.directory().apps[0].connection.granted, ["calendar"]);
  assert.deepEqual(service.connected()[0].actions, []);
});

test("the whole directory connects through the real transport and exposes only granted operations to tools", async () => {
  const identities = {
    google: { email: "alex@example.org", email_verified: true },
    slack: { ok: true, team_id: "T1", team: "Design" },
    notion: { id: "bot-1", name: "Library" },
    linear: { data: { viewer: { id: "A1", name: "Mina" } } },
    asana: { data: { gid: "34", name: "Sam" } },
    todoist: { id: "12", full_name: "Casey", token: secret },
    clickup: { user: { id: 123, username: "Morgan" } },
    airtable: { id: "usr12" },
    dropbox: { account_id: "dbid:ID", name: { display_name: "Alex" } },
    calendly: { resource: { uri: "https://api.calendly.com/users/USER-1", name: "Morgan" } },
    gitlab: { username: "dev" }, figma: { handle: "artist" }, hubspot: { results: [] },
    box: { name: "Box User" }, bitbucket: { display_name: "Coder" },
    toggl: [{ name: "Studio", api_token: secret }], monday: { data: { me: { name: "Planner" } } },
    webflow: { sites: [{ displayName: "Blog" }] }, miro: { data: [{ id: "abc=", team: { name: "Lab" } }] },
    raindrop: { result: true, user: { fullName: "Reader" } },
    coda: { name: "Casey" }, typeform: { items: [{ id: "ws1", name: "Studio" }] },
    workflowy: { targets: [{ key: "inbox", type: "system", name: "Inbox" }] }, readwise: { results: [] },
    contentful: { sys: { type: "User", id: "u1" }, firstName: "Alex", lastName: "Lee" },
    storyblok: { spaces: [{ id: 42, name: "Studio", region: "eu" }] },
    zeplin: { id: "5db81e73e1e36ee19f138c1a", username: "designer" },
    datocms: { data: { type: "site", id: "155", attributes: { name: "Store" } } },
    vercel: { projects: [] }, netlify: { id: "51f60d2d5803545326000005", full_name: "Alex" },
    render: [], digitalocean: { apps: [] },
    cloudflare: { success: true, result: { id: "0123456789abcdef0123456789abcdef", status: "active" } },
    betterstack: { data: [] }, pagerduty: { services: [] },
    sentry: { auth: { scopes: ["org:read", "event:read"] }, user: null },
  };
  const auth = {
    linear: ["Authorization", secret], clickup: ["Authorization", secret], monday: ["Authorization", secret],
    gitlab: ["Private-Token", secret], figma: ["X-Figma-Token", secret],
    storyblok: ["Authorization", secret], readwise: ["Authorization", "Token " + secret],
    pagerduty: ["Authorization", "Token token=" + secret],
    toggl: ["Authorization", "Basic " + Buffer.from(secret + ":api_token").toString("base64")],
  };
  const granted = GOOGLE_SCOPES.map(scope => scope.id);
  let current;
  const { service, secrets } = sample({
    catalog: APP_CATALOG, googleAccess: async previous => previous,
    fetchImpl: async (address, { headers, redirect, credentials }) => {
      const { id, hosts } = current;
      const url = new URL(address);
      assert.equal(url.protocol, "https:");
      assert.ok(hosts.includes(url.hostname), id);
      const [name, value] = auth[id] ?? ["Authorization", "Bearer " + secret];
      assert.equal(headers.get(name), value, id);
      assert.equal(redirect, "error");
      assert.equal(credentials, "omit");
      if (url.pathname.endsWith("/conversations.history")) return Response.json({ ok: false, error: "not_in_channel" });
      if (url.pathname.endsWith("/users.conversations")) return Response.json({ ok: true, channels: [{ id: "C42", name: "plans", token: secret }] });
      return Response.json(identities[id]);
    },
  });
  assert.deepEqual(APP_CATALOG.map(app => app.id).sort(), Object.keys(identities).sort());
  for (current of APP_CATALOG) {
    const input = current.id === "google" ? { accessToken: secret, granted }
      : secret;
    await service.connect(current.id, input, remember);
    await service.check(current.id);
  }
  assert.ok(service.directory().apps.every(app => app.connection?.account));
  assert.equal(JSON.stringify(service.directory()).includes(secret), false);
  const { handlers } = createAppsFeature(service);
  const unattended = { headless: () => true };
  assert.deepEqual(handlers.apps_list({}, unattended).apps, []);
  const listing = handlers.apps_list().apps;
  assert.deepEqual(listing.map(x => x.app), APP_CATALOG.map(app => app.id));
  assert.equal(listing.flatMap(x => x.actions).length, 141);
  current = APP_CATALOG.find(app => app.id === "slack");
  await service.allowScheduled("slack", true);
  assert.deepEqual(handlers.apps_list({}, unattended).apps.map(item => item.app), ["slack"]);
  const details = handlers.apps_list({ app: "slack" }, unattended).apps[0].actions;
  assert.deepEqual(details.find(a => a.name === "list_messages").required, ["parent"]);
  const channels = await handlers.app_read({ app: "slack", action: "list_channels" }, unattended);
  assert.equal(channels.data.items[0].name, "plans");
  assert.ok(!JSON.stringify(channels).includes(secret));
  const failure = await handlers.app_read({ app: "slack", action: "list_messages", parent: "C42" });
  assert.match(failure.error, /Invite the Slack app/);
  for (const entry of APP_CATALOG) await service.disconnect(entry.id);
  assert.equal(secrets.size, 0);
  assert.deepEqual(handlers.apps_list().apps, []);
});

test("the public directory matches installed adapters and uses account permissions, not API instructions", () => {
  const { service } = sample({ catalog: APP_CATALOG });
  const entries = service.directory().apps;
  assert.deepEqual(entries.map(app => app.id).sort(), Object.keys(APP_INFO).sort());
  for (const { id, setup, help, connection, ...fields } of entries) {
    assert.deepEqual({ id, ...fields }, directoryEntry(APP_INFO[id]));
    assert.ok(setup && help && !connection);
    assert.ok(fields.actions.length);
    assert.doesNotMatch(fields.actions.join(" "), /\b(?:parent|query|optional|omit)\b/i);
  }
  const calendarOnly = directoryEntry(APP_INFO.google, ["calendar"]);
  assert.equal(calendarOnly.actions.length, 1);
  assert.match(calendarOnly.actions[0], /Calendar/);
  assert.deepEqual(directoryEntry(APP_INFO.google, []).actions, []);
  assert.deepEqual(matchingApps(entries, "", "public channels").map(app => app.id), ["slack"]);
});

test("Slack is its own public-channel catch-up, never a mailbox or a private conversation", () => {
  const slack = directoryEntry(APP_INFO.slack);
  const directory = [slack, ...OPTIONAL_SKILLS];
  for (const query of ["Slack", "public channels"]) {
    assert.deepEqual(matchingApps(directory, "", query), [slack]);
  }
  assert.deepEqual(matchingApps(directory, "", "private conversation"), []);
  const mail = OPTIONAL_SKILLS.find(skill => skill.name === "mail-digest");
  assert.deepEqual(relatedApps(mail, [slack]), []);
  const project = OPTIONAL_SKILLS.find(skill => skill.name === "project-update");
  assert.match(relatedApps(project, [slack])[0].label, /joined public channels only/i);
});

test("mail and expenses offer only granted mailboxes, and receipt lookup never implies file access", () => {
  const google = granted => ({ ...directoryEntry(APP_INFO.google, granted), connection: { granted }, connected: true });
  const calendar = google(["calendar"]);
  const gmail = google(["gmail"]);
  const setup = directoryEntry(APP_INFO.google);
  const microsoft = { id: "microsoft", connected: true, permissions: ["Mail.ReadBasic"] };
  assert.deepEqual(matchingApps([calendar, gmail, setup], "", "Gmail"), [gmail, setup]);
  for (const name of ["mail-digest", "expense-report"]) {
    const skill = OPTIONAL_SKILLS.find(skill => skill.name === name);
    for (const account of [calendar, google([]), { ...gmail, connection: { removing: true, granted: ["gmail"] } }, microsoft]) {
      assert.deepEqual(relatedApps(skill, [account]), []);
    }
    for (const account of [setup, gmail]) assert.match(relatedApps(skill, [account])[0].label, /Gmail.*message text only/i);
    assert.match(relatedApps(skill, [{ ...microsoft, permissions: ["Mail.ReadWrite"] }])[0].label, /Outlook mail/);
  }
  const [expense] = matchingApps(OPTIONAL_SKILLS, "", "scanned receipt");
  assert.match(expense.fileHint, /Attach files in chat/);
  for (const connection of [null, { account: "Example" }]) {
    const dropbox = { ...directoryEntry(APP_INFO.dropbox), connection };
    assert.match(relatedApps(expense, [dropbox])[0].label, /Dropbox.*find receipt names/i);
    assert.match(dropbox.description, /contents stay in Dropbox/);
  }
});

test("an open mail skill learns only whether this bot can read each mailbox", async () => {
  const skill = OPTIONAL_SKILLS.find(skill => skill.name === "mail-digest");
  const apps = [directoryEntry(APP_INFO.google), { id: "microsoft", name: "Microsoft 365" }];
  const labels = async (connection, microsoft, owner = "main") => {
    const api = { connections: { status: async () => ({ microsoft }),
      apps: { status: async () => ({ apps: [{ id: "google", connection }] }) } } };
    const access = await readMailAccess(api, owner, apps);
    assert.doesNotMatch(JSON.stringify(access), /private@example\.test/);
    return relatedApps(skill, access).map(({ app }) => app.id);
  };
  const account = { username: "private@example.test", permissions: ["Mail.Read"] };
  const google = { account: "private@example.test", granted: ["gmail"], botIds: ["aaaaaaaa"] };
  assert.deepEqual(await labels(null, { signedIn: false, account: null }), ["google", "microsoft"], "both can still be set up");
  assert.deepEqual(await labels(google, { signedIn: true, account }, "aaaaaaaa"), ["google", "microsoft"]);
  assert.deepEqual(await labels(google, { signedIn: true, account }), ["microsoft"], "Google is shared only with another bot");
  assert.deepEqual(await labels({ ...google, botIds: null }, { signedIn: false, account, problem: "Expired" }), ["google"]);
  const failing = async () => { throw new Error("Unavailable"); };
  const access = await readMailAccess({ connections: { status: failing, apps: { status: failing } } }, "main", apps);
  assert.deepEqual(relatedApps(skill, access).map(({ app }) => app.id), ["google", "microsoft"]);
});

test("app IPC rejects unknown input shapes before use and app search stays local", () => {
  for (const invalid of [[], ["drive", "drive"], ["https://other.invalid"], [{}], ["a".repeat(33)]]) {
    assert.throws(() => checkArguments(methodForChannel("apps-google"), [invalid, true, false]));
  }
  assert.throws(() => checkArguments(methodForChannel("apps-connect"), ["abc", secret, "yes", false]));
  assert.deepEqual(checkArguments(methodForChannel("apps-google"), [["gmail", "calendar"], false, false]), [["gmail", "calendar"], false, false]);
  const apps = sortedApps([{ id: "test", name: "Folder", category: "Files", account: "Example", connected: true },
    { id: "google", name: "Google Workspace", actions: ["Read Gmail"] }]);
  assert.equal(apps[0].id, "google");
  assert.deepEqual(matchingApps(apps, "", "GOOGLE gmail"), [apps[0]]);
  assert.deepEqual(matchingApps(apps, "connected"), [apps[1]]);
  assert.deepEqual(matchingApps(apps, "Files", "example"), [apps[1]]);
});

test("a setup form keeps the last try's choices only as far as they still apply (#1547)", () => {
  const slack = { id: "slack" };
  const directory = { storage: "in the test vault", bots: [{ id: "main" }, { id: "aaaaaaaa" }] };
  const defaults = { selected: [], remember: true, scheduled: false, botIds: null };
  assert.deepEqual(setupChoices(slack, directory), defaults);
  assert.deepEqual(setupChoices({ ...slack, botIds: ["main"] }, directory).botIds, ["main"], "a reconnected app starts with its previous bots");
  assert.equal(setupChoices({ ...slack, botIds: ["main"] }, directory, { botIds: null }).botIds, null, "unless the user chose all of them");
  const tried = { remember: false, botIds: ["aaaaaaaa"] };
  assert.deepEqual(setupChoices(slack, directory, tried), { ...defaults, remember: false, botIds: ["aaaaaaaa"] });
  // A removed bot leaves no bot chosen. It never widens to all bots.
  assert.deepEqual(setupChoices(slack, { ...directory, bots: [{ id: "main" }] }, tried).botIds, []);
  assert.deepEqual(setupChoices(slack, { ...directory, storage: null }, { remember: true, scheduled: true }),
    { ...defaults, remember: false }, "nothing can be remembered while secure storage is unavailable");
});
