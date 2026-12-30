// Real app adapters, host account store and bot profiles. The transport and
// keyring live in this test only, including the second process's view.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";

fixtureHome("app-owners", { workspace: true });
const { CONFIG_DIR } = await import("../src/constants.js");
const { createAppAccounts } = await import("../src/apps/accounts.js");
const { createAppService } = await import("../src/apps/service.js");
const { APP_CATALOG } = await import("../src/apps/index.js");
const { createAppConnections } = await import("../src/desktop/app-connections.js");
const { createAppsFeature } = await import("../src/features/apps.js");
const { createBot, updateBot, deleteBot } = await import("../src/bots.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { addJob, updateJobs } = await import("../src/schedule.js");
const { briefFields } = await import("../src/daily-brief.js");
const { checkArguments } = await import("../src/desktop/ipc/contract.js");
const { methodForChannel } = await import("../src/desktop/ipc/index.js");

beforeEach(() => removeTree(CONFIG_DIR));
const path = join(CONFIG_DIR, "apps", "accounts.json");
const saved = (suffix = "") => JSON.parse(readFileSync(path + suffix, "utf8"));
const token = "test-only-credential";
const calendar = { app: "google", action: "calendar_events" };
const channels = { app: "slack", action: "list_channels" };
const bot = name => createBot({ name, mission: "Look for appointments." });
const entry = (service, id = "google") => service.directory().apps.find(app => app.id === id);
const select = (service, ids, id = "google") => service.setBotAccess(id, ids, entry(service, id).connection.accessRevision);

function fixture() {
  const secrets = new Map();
  const vault = { get: name => secrets.get(name), put: (name, value) => secrets.set(name, value), remove: name => secrets.delete(name) };
  const box = { vault, calls: [], renewals: 0 };
  const fetchImpl = async url => {
    const path = new URL(url).pathname;
    box.calls.push(path);
    if (path.endsWith("/userinfo")) return Response.json({ email: "work@example.invalid", email_verified: true });
    if (path.endsWith("/auth.test")) return Response.json({ ok: true, team_id: "T1", team: "Office" });
    await box.beforeResponse?.();
    if (path.endsWith("/events")) return Response.json({ items: [] });
    if (path.endsWith("/users.conversations")) return Response.json({ ok: true, channels: [{ id: "C1", name: "private-report" }] });
    throw new Error("Unexpected route");
  };
  const make = (accounts = createAppAccounts({ vault })) => createAppService({ accounts,
    catalog: APP_CATALOG.filter(app => ["google", "slack"].includes(app.id)), fetchImpl,
    googleAccess: async previous => { box.renewals++; return box.renew?.(previous) ?? previous; },
  });
  box.accounts = createAppAccounts({ vault });
  box.service = make(box.accounts);
  box.restart = make;
  box.connect = (options = {}, id = "google") => box.service.connect(id,
    id === "google" ? { accessToken: token, granted: ["calendar"] } : token,
    { remember: true, scheduled: false, ...options });
  return box;
}

test("connected-app tools, model context and scheduled reads use the host's bot and still require service scope", async () => {
  const { id: inbox } = bot("Inbox"), { id: research } = bot("Research");
  const { service, connect, calls } = fixture();
  await connect();
  const feature = createAppsFeature(service);
  const { apps_list, app_read } = feature.handlers;
  for (const id of [null, inbox, research]) assert.equal(service.connected({ botId: id }).length, 1);
  await select(service, [inbox]);
  const later = bot("New bot");
  for (const scheduled of [false, true]) {
    await service.allowScheduled("google", scheduled);
    for (const id of [inbox, research, null, later.id]) {
      for (const unattended of [false, true]) {
        const allowed = id === inbox && (!unattended || scheduled);
        const before = calls.length;
        // Supplying a different owner on the feature context cannot override
        // the actual initiating bot. No owner is accepted in tool arguments.
        const ctx = { headless: () => unattended, botId: inbox };
        await withBotKnowledge(id, async () => {
          assert.equal(feature.context(ctx).text.includes("Google Workspace"), allowed);
          assert.equal(apps_list({}, ctx).apps.length, Number(allowed));
          assert.equal(apps_list({ app: "google", botId: inbox }, ctx).apps.length, Number(allowed));
          const reply = await app_read(calendar, ctx);
          assert.equal(!!reply.data, allowed, JSON.stringify(reply));
          if (!allowed) assert.equal(reply.reason, id === inbox ? "disabled" : "unconfigured");
          assert.equal((await app_read({ ...calendar, botId: inbox }, ctx)).reason, "invalid");
        });
        assert.equal(calls.length - before, Number(allowed));
      }
    }
  }
  const allowed = { botId: inbox, unattended: true };
  assert.deepEqual(service.connected(allowed)[0].actions.map(action => action.name), ["calendar_events"]);
  assert.equal((await service.read({ app: "google", action: "gmail_search", query: "invoice" }, allowed)).reason, "permissions");
  withBotKnowledge(inbox, () => assert.equal(feature.context({ allows: () => false }).text, ""));
  await service.check("google"); // The user's Settings check is independent of the main bot.
  assert.deepEqual(service.connected(), []);
  await select(service, ["main", inbox]);
  assert.equal(service.connected().length, 1);
  await select(service, null);
  assert.equal(service.connected({ botId: bot("Another").id }).length, 1);
  assert.equal(saved().accounts.google.scheduled, true);
  assert.equal(saved().restrictedAccounts.google, undefined);
});

test("a selection survives restart, rename and reconnect, without a legacy grant or a name-based transfer", async () => {
  const inbox = bot("Inbox");
  const { connect, service, restart, accounts } = fixture();
  await connect({ botIds: [inbox.id], scheduled: true });
  const original = accounts.current("google");
  for (const suffix of ["", ".bak"]) {
    const data = saved(suffix);
    assert.equal(data.accounts.google, undefined, "a previous build only knows accounts");
    assert.equal(data.restrictedAccounts.google.ref, original.ref);
    assert.doesNotMatch(JSON.stringify(data), /test-only-credential|Inbox/);
  }
  const other = restart();
  updateBot(inbox.id, { name: "Calendar" });
  const replacement = bot("Inbox");
  assert.equal(other.connected({ botId: inbox.id, unattended: true }).length, 1);
  assert.equal(other.connected({ botId: replacement.id }).length, 0);
  assert.deepEqual(other.directory().bots.find(bot => bot.id === inbox.id), { id: inbox.id, name: "Calendar" });
  const old = entry(other).connection;
  await service.disconnect("google");
  assert.equal(entry(other).connection, null);
  assert.deepEqual(entry(other).botIds, [inbox.id]);
  assert.doesNotMatch(JSON.stringify(saved()), /work@example|keyRef|"ref"/);
  await connect();
  assert.notEqual(accounts.current("google").ref, original.ref);
  assert.deepEqual(entry(other).connection.botIds, [inbox.id]);
  assert.equal(entry(other).connection.scheduled, false);
  await assert.rejects(other.setBotAccess("google", null, old.accessRevision), { reason: "changed" });
  deleteBot(inbox.id);
  assert.deepEqual(other.connected({ botId: inbox.id }), []);
  assert.deepEqual(entry(other).connection.botIds, []);
  assert.deepEqual(other.connected({ botId: replacement.id }), []);
  updateJobs(jobs => jobs.map(job => job.id === replacement.id
    ? { ...job, id: inbox.id, created_at: new Date(Date.parse(inbox.created_at) + 1000).toISOString() } : job));
  assert.deepEqual(other.connected({ botId: inbox.id }), [], "a reused id also needs its original creation time");
  assert.deepEqual(other.connected(), []);
});

test("an in-flight token read loses its result when only its bot is revoked, and another bot can still read", async () => {
  const inbox = bot("Inbox"), research = bot("Research");
  const box = fixture();
  await box.connect({ scheduled: true }, "slack");
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  box.beforeResponse = () => { started.resolve(); return delayed.promise; };
  const pending = box.service.read(channels, { botId: inbox.id, unattended: true });
  await started.promise;
  try { await select(box.restart(), [research.id], "slack"); }
  finally { delayed.resolve(); }
  const refused = await pending;
  assert.equal(refused.reason, "unconfigured");
  assert.doesNotMatch(JSON.stringify(refused), /private-report|Office/);
  assert.equal((await box.service.read(channels, { botId: research.id, unattended: true })).data.items[0].name, "private-report");
  assert.deepEqual(box.service.connected({ botId: inbox.id }), []);
});

test("revocation while the keyring is opening blocks renewal, and a session refresh cannot restore old grants", async () => {
  const inbox = bot("Inbox");
  const box = fixture();
  await box.connect({ botIds: [inbox.id], scheduled: true });
  const get = box.vault.get;
  box.vault.get = async name => {
    await select(box.restart(), ["main"]);
    return get(name);
  };
  assert.equal((await box.service.read(calendar, { botId: inbox.id })).reason, "unconfigured");
  assert.equal(box.renewals, 0);
  assert.equal(box.calls.length, 1);
  await box.service.disconnect("google");
  await box.connect({ botIds: [inbox.id], remember: false });
  box.renew = async previous => {
    await select(box.service, ["main"]);
    return { ...previous, accessToken: "replacement-token" };
  };
  assert.equal((await box.service.read(calendar, { botId: inbox.id })).reason, "unconfigured");
  assert.deepEqual(entry(box.service).connection.botIds, ["main"]);
  assert.deepEqual(box.restart().connected(), []);
  assert.deepEqual(box.calls, ["/v1/userinfo", "/v1/userinfo"], "only the two sign-in checks");
});

test("the account editor validates real owners and the reviewed tasks before changing access", async () => {
  const inbox = bot("Inbox"), research = bot("Research");
  const { connect, service } = fixture();
  await connect({ scheduled: true });
  const editor = createAppConnections({ service, googleScopes: [{ id: "gmail" }], chooseClient: () => assert.fail("unexpected picker") });
  assert.throws(() => editor.google(["gmail"], true, true, ["1234abcd"]), { reason: "invalid" });
  const first = entry(service).connection;
  const task = addJob({ name: "Research brief", schedule: "every 2h", prompt: "private instruction", botId: research.id, ...briefFields("google") });
  const stale = await editor.botAccess("google", [inbox.id], first.accessRevision);
  const account = stale.apps.find(app => app.id === "google");
  assert.match(account.problem, /Review access/);
  assert.equal(account.connection.botIds, null);
  assert.deepEqual(stale.tasks, [{ name: task.name, id: task.id, owner: research.id, requires: "google" }]);
  assert.doesNotMatch(JSON.stringify(stale), /private instruction|test-only-credential|keyRef|"ref":|created_at/);
  const { accessRevision } = account.connection;
  const ipc = methodForChannel("apps-bot-access");
  for (const invalid of [["other"], [inbox.id, inbox.id], {}, "main", [null]]) {
    assert.throws(() => checkArguments(ipc, ["google", invalid, accessRevision]));
  }
  for (const invalid of [[], ["1234abcd"], [task.id], [research.id, research.id]]) {
    await assert.rejects(service.setBotAccess("google", invalid, accessRevision), { reason: "invalid" });
  }
  const args = checkArguments(ipc, ["google", [inbox.id], accessRevision]);
  const result = await editor.botAccess(...args);
  assert.deepEqual(result.apps.find(app => app.id === "google").connection.botIds, [inbox.id]);
  assert.deepEqual(service.connected({ botId: research.id }), []);
});

test("a damaged restricted selection is never interpreted as all bots", async () => {
  const { connect, service } = fixture();
  await connect({ botIds: ["main"] });
  const original = saved();
  for (const botAccess of [undefined, null, [], ["main"], [{ owner: "main", created: "bad" }]]) {
    writeFileSync(path, JSON.stringify({ ...original, restrictedAccounts: { google: { ...original.restrictedAccounts.google, botAccess } } }));
    assert.deepEqual(service.connected(), []);
    assert.equal((await service.read(calendar)).reason, "unconfigured");
  }
});
