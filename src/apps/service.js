// The renderer and the model have different views. Only Settings can
// configure a connection. The tool can select a named read on an account
// that the user connected. It cannot provide transport settings or secrets.
import { AppProblem, appProblem, appRequest, appToken } from "./request.js";
import { directoryEntry } from "./directory.js";
import { accessRoster, canUseAccount, selectBots } from "./access.js";

// Apps that earlier releases could connect.
const RETIRED_APPS = ["tanium"];
const inputNames = ["query", "id", "parent"];
const itemId = /^[a-zA-Z0-9_@.+:=-]{1,256}$/;
const invalid = () => new AppProblem("Choose an available app and operation from apps_list.", "invalid");
const disconnected = () => new AppProblem("Connect this app in Settings, Accounts before using it.", "unconfigured");

function inputsFor(action, args) {
  const { required = [], optional = [] } = action;
  const names = new Set([...required, ...optional]);
  const limit = args.limit === undefined ? 10 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new AppProblem("Choose 1 to 25 results.", "invalid");
  const input = { limit };
  for (const name of Object.keys(args)) {
    if (!["app", "action", "limit"].includes(name) && !names.has(name)) throw invalid();
  }
  for (const name of names) {
    if (!inputNames.includes(name)) throw invalid();
    const value = args[name];
    if (value === undefined && optional.includes(name)) continue;
    if (typeof value !== "string" || !value.trim() ||
        (name === "query" ? value.length > 500 || /[\0-\x1f\x7f]/.test(value)
          : !itemId.test(value) || value === "." || value === "..")) {
      throw new AppProblem("Provide a valid " + name + " for this operation.", "invalid");
    }
    input[name] = value.trim();
  }
  return input;
}

function publicLabel(label) {
  const name = typeof label === "string" ? label.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim() : "";
  if (!name) throw new AppProblem("The app didn’t confirm this account. Check the token and permissions.", "permissions");
  return name.slice(0, 120);
}

function grantsFor(account) {
  return account && (account.granted ?? []);
}

function availableActions(app, record) {
  const granted = grantsFor(record);
  return Object.entries(app.actions)
    .filter(([, action]) => !action.scope || granted.includes(action.scope))
    .map(([name, { description, required = [], optional = [] }]) => ({ name, description, required, optional }));
}

export function createAppService({ catalog, accounts, googleAccess, fetchImpl }) {
  const byId = new Map(catalog.map(app => [app.id, app]));
  let refreshing;
  function find(id) {
    const app = byId.get(id);
    if (!app) throw invalid();
    return app;
  }

  function checkCurrent(id, ref, { unattended, botId = null, settings = false }) {
    const current = accounts.current(id);
    if (!current || current.removing) throw disconnected();
    if (!settings && !canUseAccount(current, botId)) throw Object.assign(disconnected(), { notAllowed: true });
    if (ref && ref !== current.ref) throw new AppProblem("The app account changed. Try again.", "changed");
    if (unattended && !current.scheduled) throw new AppProblem("Allow scheduled reads for this app in Settings, Accounts.", "disabled");
    return current;
  }

  function directory() {
    const roster = accessRoster();
    const choices = new Map();
    const records = accounts.list({ choices });
    return {
      storage: accounts.storage, bots: roster.bots, tasks: roster.tasks,
      apps: catalog.map(app => {
        const record = records.get(app.id);
        return {
          ...directoryEntry(app, grantsFor(record)), setup: app.setup, help: app.help,
          ...(!record && choices.get(app.id) && { botIds: roster.selected(choices.get(app.id)) }),
          connection: record ? {
            account: publicLabel(record.account), checkedAt: record.checkedAt, removing: Boolean(record.removing),
            session: Boolean(record.session), scheduled: Boolean(record.scheduled), granted: record.granted ?? [],
            botIds: roster.selected(record.botAccess), accessRevision: roster.revision(record),
          } : null,
        };
      }),
    };
  }

  function connected({ app: requested, unattended = false, botId = null } = {}) {
    const records = accounts.list();
    const choices = requested ? [find(requested)] : catalog;
    return choices.flatMap(app => {
      const record = records.get(app.id);
      if (!record || record.removing || (unattended && !record.scheduled) || !canUseAccount(record, botId)) return [];
      return [{ app: app.id, name: app.name, actions: availableActions(app, record) }];
    });
  }

  async function connect(id, credential, { remember, scheduled, signal, botIds } = {}) {
    const app = find(id);
    if (typeof remember !== "boolean" || typeof scheduled !== "boolean" || (!remember && scheduled)) throw invalid();
    if (accounts.current(id)) throw new AppProblem("Disconnect the existing account before connecting another.", "changed");
    const botAccess = botIds == null ? botIds : selectBots(botIds);
    if (id !== "google") credential = { accessToken: appToken(credential) };
    const request = appRequest(app, credential, { signal, fetchImpl });
    const label = publicLabel(await app.check(request, grantsFor(credential)));
    if (label.includes(credential.accessToken)) throw invalid();
    await accounts.connect(id, credential, label, { remember, scheduled, signal, botAccess });
  }

  function setBotAccess(id, botIds, revision) {
    return accounts.setBotAccess(find(id).id, record => {
      const roster = accessRoster();
      if (revision !== roster.revision(record)) {
        throw new AppProblem("The account, bots or tasks changed. Review access again.", "changed");
      }
      return selectBots(botIds, roster.jobs);
    });
  }

  // Concurrent calendar and mail checks may need the same renewal. Read
  // the published credential again after a preceding check has finished.
  async function renewGoogle(signal, verify) {
    const current = verify();
    const previous = await accounts.load(current);
    // A watch can lose scheduled access in the renewal queue or while
    // the keyring is opening. Recheck before sending a refresh request.
    verify();
    let next;
    try { next = await googleAccess(previous, { signal, fetchImpl }); }
    catch (error) {
      signal?.throwIfAborted();
      // Here "invalid" concerns the saved OAuth client. An invalid search
      // or message ID from a later Gmail request needs different guidance.
      const problem = appProblem(error);
      if (problem.reason === "invalid") throw new AppProblem(problem.message, "invalid_client");
      throw problem;
    }
    signal?.throwIfAborted();
    if (next !== previous) await accounts.rotate(current, next);
    return next;
  }

  async function withConnection(app, access, run) {
    const { signal, scope, guard, gmailInbox } = access;
    const record = checkCurrent(app.id, null, access);
    const verify = () => {
      signal?.throwIfAborted();
      const current = checkCurrent(app.id, record.ref, access);
      if (scope && !grantsFor(current).includes(scope)) {
        throw new AppProblem("Review this app’s permissions in Settings, Accounts.", "permissions");
      }
      guard?.(current);
      return current;
    };
    guard?.(record);
    signal?.throwIfAborted();
    let credential;
    if (app.id === "google") {
      const renew = () => renewGoogle(signal, verify);
      refreshing = refreshing ? refreshing.then(renew, renew) : renew();
      const pending = refreshing;
      try { credential = await pending; }
      finally { if (refreshing === pending) refreshing = null; }
    } else credential = await accounts.load(record);
    if (scope && !grantsFor(credential).includes(scope)) {
      throw new AppProblem("Review this app’s permissions in Settings, Accounts.", "permissions");
    }
    const request = appRequest(app, credential, { signal, fetchImpl, gmailInbox });
    const result = await run(async options => {
      verify();
      const response = await request(options);
      // The Gmail watch checks once per GET and again before exposing
      // any headers. Avoid rereading the account twice between GETs.
      if (!guard || scope !== "gmail") verify();
      return response;
    }, record);
    verify();
    return result;
  }

  // Private to the watch adapter. A refresh may change keyRef, never ref.
  // Reconnecting even the same email address requires a new selection.
  function gmailBinding(record, expected) {
    if (record.session || record.scheduled !== true || !record.ref || !record.account ||
        (expected && (expected.ref !== record.ref || expected.address !== record.account))) {
      throw new AppProblem("Check the saved Google account.", "changed");
    }
    if (!record.granted?.includes("gmail")) throw new AppProblem("Gmail access is required.", "permissions");
    return { ref: record.ref, address: record.account };
  }

  function gmailAccount(expected, botId = null) {
    return gmailBinding(checkCurrent("google", expected?.ref, { unattended: true, botId }), expected);
  }

  // No generic request interface or additional action for app_read. Recheck
  // the binding and scheduled grant after renewal, on every GET and on return.
  async function gmailHeaders(account, selection, { signal, check, botId = null } = {}) {
    if (!account?.ref) throw invalid();
    const app = find("google");
    const guard = record => { gmailBinding(record, account); check?.(); };
    const gmailInbox = selection.threadId === undefined && selection.inboxSince !== undefined;
    return withConnection(app, { signal, unattended: true, scope: "gmail", botId, guard, gmailInbox },
      request => app.gmailHeaders(request, selection));
  }

  // The owner check and the Linear watch must use the same account record.
  function linearBinding(record, ref) {
    if (!record.ref || (ref && record.ref !== ref) || record.session || record.scheduled !== true ||
        !availableActions(find("linear"), record).some(action => action.name === "get_issue")) {
      throw new AppProblem("Check this bot’s scheduled Linear access.", "disabled");
    }
    return { ref: record.ref, label: publicLabel(record.account) };
  }

  function linearAccount(botId, ref) {
    return linearBinding(checkCurrent("linear", ref, { unattended: true, botId }), ref);
  }

  async function linearIssue(botId, ref, id, { choices, signal, check } = {}) {
    if (!ref) throw invalid();
    const app = find("linear");
    const guard = record => { linearBinding(record, ref); check?.(); };
    return withConnection(app, { signal, unattended: true, botId, guard },
      request => app.watchIssue(request, id, choices));
  }

  async function check(id, signal) {
    const app = find(id);
    return withConnection(app, { signal, settings: true }, async (request, record) => {
      const label = publicLabel(await app.check(request, grantsFor(record)));
      signal?.throwIfAborted();
      await accounts.checked(record, label);
    });
  }

  async function read(args, { signal, unattended = false, botId = null } = {}) {
    try {
      if (!args || typeof args !== "object" || Array.isArray(args)) throw invalid();
      const app = find(args.app);
      if (typeof args.action !== "string" || !Object.hasOwn(app.actions, args.action)) throw invalid();
      const action = app.actions[args.action];
      const input = inputsFor(action, args);
      const record = checkCurrent(app.id, null, { unattended, botId });
      if (action.scope && !grantsFor(record).includes(action.scope)) {
        throw new AppProblem("This app does not have the requested access. Review its permissions in Settings, Accounts.", "permissions");
      }
      const data = await withConnection(app, { signal, unattended, botId, scope: action.scope }, request => action.run(input, request));
      if (data == null || data.error) throw new AppProblem("The app could not read this item. Check the account and permissions.");
      return { app: app.id, action: args.action, checked_at: new Date().toISOString(), data };
    } catch (error) {
      signal?.throwIfAborted();
      const problem = appProblem(error);
      return { error: problem.message, reason: problem.reason, ...(problem.unreachable ? { failure: "network" } : problem.notAllowed && { failure: "access_denied" }) };
    }
  }

  // An app Gizmo no longer offers has no row in Settings to disconnect it
  // from. Remove its saved sign-in, or it stays in the keyring for good. If
  // the keyring is locked, the account is disabled and the next start retries.
  async function removeRetired(ids = RETIRED_APPS) {
    for (const id of ids) if (!byId.has(id)) await accounts.disconnect(id);
  }

  return {
    directory, connected, removeRetired, connect, read, check, gmailAccount, gmailHeaders, linearAccount, linearIssue, setBotAccess,
    allowScheduled: (id, allow) => accounts.allowScheduled(find(id).id, allow),
    disconnect: id => accounts.disconnect(find(id).id),
  };
}
