// The renderer and the model have different views. Only Settings can
// configure a connection. The tool can select a named read on an account
// that the user connected. It cannot provide transport settings or secrets.
import { AppProblem, appProblem, appRequest, appToken } from "./request.js";
import { directoryEntry } from "./directory.js";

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

// A connection made before an app offered multiple APIs has no saved
// scopes. Keep exactly the operations that were available when it was made.
function grantsFor(app, account) {
  if (!account) return undefined;
  return account.granted?.length ? account.granted : app.legacyGrants ?? [];
}

function availableActions(app, record) {
  const granted = grantsFor(app, record);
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

  function checkCurrent(id, ref, { unattended, guard }) {
    const current = accounts.current(id);
    if (!current || current.removing) throw disconnected();
    if (ref && ref !== current.ref) throw new AppProblem("The app account changed. Try again.", "changed");
    if (unattended && !current.scheduled) throw new AppProblem("Allow scheduled reads for this app in Settings, Accounts.", "disabled");
    guard?.(current);
    return current;
  }

  function directory() {
    const records = accounts.list();
    return {
      storage: accounts.storage,
      apps: catalog.map(app => {
        const record = records.get(app.id);
        return {
          ...directoryEntry(app, grantsFor(app, record)), setup: app.setup, help: app.help,
          connection: record ? {
            account: publicLabel(record.account), checkedAt: record.checkedAt, removing: Boolean(record.removing),
            session: Boolean(record.session), scheduled: Boolean(record.scheduled), granted: record.granted ?? [],
          } : null,
        };
      }),
    };
  }

  function connected({ app: requested, unattended = false } = {}) {
    const records = accounts.list();
    const choices = requested ? [find(requested)] : catalog;
    return choices.flatMap(app => {
      const record = records.get(app.id);
      if (!record || record.removing || (unattended && !record.scheduled)) return [];
      return [{ app: app.id, name: app.name, actions: availableActions(app, record) }];
    });
  }

  async function connect(id, credential, { remember, scheduled, signal } = {}) {
    const app = find(id);
    if (typeof remember !== "boolean" || typeof scheduled !== "boolean" || (!remember && scheduled)) throw invalid();
    if (accounts.current(id)) throw new AppProblem("Disconnect the existing account before connecting another.", "changed");
    if (app.credential) credential = await app.credential(credential, { remember, scheduled, signal });
    else if (id !== "google") credential = { accessToken: appToken(credential) };
    const request = appRequest(app, credential, { signal, fetchImpl });
    const label = publicLabel(await app.check(request, grantsFor(app, credential)));
    if (label.includes(credential.accessToken)) throw invalid();
    await accounts.connect(id, credential, label, { remember, scheduled, signal });
  }

  // Concurrent calendar and mail checks may need the same renewal. Read
  // the published credential again after a preceding check has finished.
  async function renewGoogle(record, connection) {
    const { signal, guard } = connection;
    const current = checkCurrent(record.app, record.ref, connection);
    const previous = await accounts.load(current);
    // A watch can lose scheduled access in the renewal queue or while
    // the keyring is opening. Recheck before sending a refresh request.
    if (guard) checkCurrent(record.app, record.ref, connection);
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

  async function withConnection(app, connection, run) {
    const { signal, scope, gmailInbox } = connection;
    const record = checkCurrent(app.id, null, connection);
    signal?.throwIfAborted();
    let credential;
    if (app.id === "google") {
      const access = () => renewGoogle(record, connection);
      refreshing = refreshing ? refreshing.then(access, access) : access();
      const pending = refreshing;
      try { credential = await pending; }
      finally { if (refreshing === pending) refreshing = null; }
    } else credential = await accounts.load(record);
    if (scope && !grantsFor(app, credential).includes(scope)) {
      throw new AppProblem("Review this app’s permissions in Settings, Accounts.", "permissions");
    }
    const request = appRequest(app, credential, { signal, fetchImpl, gmailInbox });
    const result = await run(async options => {
      checkCurrent(app.id, record.ref, connection);
      return request(options);
    }, record);
    signal?.throwIfAborted();
    checkCurrent(app.id, record.ref, connection);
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

  function gmailAccount(expected) {
    return gmailBinding(checkCurrent("google", expected?.ref, { unattended: true }), expected);
  }

  // No generic request interface or additional action for app_read. Recheck
  // the binding and scheduled grant after renewal, on every GET and on return.
  async function gmailHeaders(account, selection, { signal, check } = {}) {
    if (!account?.ref) throw invalid();
    const app = find("google");
    const guard = record => { gmailBinding(record, account); check?.(); };
    const gmailInbox = selection.threadId === undefined && selection.inboxSince !== undefined;
    return withConnection(app, { signal, unattended: true, scope: "gmail", guard, gmailInbox },
      request => app.gmailHeaders(request, selection));
  }

  // The saved sign-in, not a display name or a new connection for the
  // same person, owns a Linear watch. Use the actual task owner's grants.
  function linearAccount(botId, ref) {
    const record = checkCurrent("linear", ref, { unattended: true, botId });
    if (!record.ref || record.session || record.scheduled !== true ||
        !connected({ app: "linear", unattended: true, botId }).some(app => app.actions.some(action => action.name === "get_issue"))) {
      throw new AppProblem("Check this bot’s scheduled Linear access.", "disabled");
    }
    return { ref: record.ref, label: publicLabel(record.account) };
  }

  async function linearIssue(botId, ref, id, { choices, signal, check } = {}) {
    if (!ref) throw invalid();
    const app = find("linear");
    const guard = () => { linearAccount(botId, ref); check?.(); };
    return withConnection(app, { signal, unattended: true, botId, guard },
      request => app.watchIssue(request, id, choices));
  }

  async function check(id, signal) {
    const app = find(id);
    return withConnection(app, { signal }, async (request, record) => {
      const label = publicLabel(await app.check(request, grantsFor(app, record)));
      signal?.throwIfAborted();
      await accounts.checked(record, label);
    });
  }

  async function read(args, { signal, unattended = false } = {}) {
    try {
      if (!args || typeof args !== "object" || Array.isArray(args)) throw invalid();
      const app = find(args.app);
      if (typeof args.action !== "string" || !Object.hasOwn(app.actions, args.action)) throw invalid();
      const action = app.actions[args.action];
      const input = inputsFor(action, args);
      const record = checkCurrent(app.id, null, { unattended });
      if (action.scope && !grantsFor(app, record).includes(action.scope)) {
        throw new AppProblem("This app does not have the requested access. Review its permissions in Settings, Accounts.", "permissions");
      }
      const data = await withConnection(app, { signal, unattended, scope: action.scope }, request => action.run(input, request));
      if (data == null || data.error) throw new AppProblem("The app could not read this item. Check the account and permissions.");
      return { app: app.id, action: args.action, checked_at: new Date().toISOString(), data };
    } catch (error) {
      signal?.throwIfAborted();
      const problem = appProblem(error);
      return { error: problem.message, reason: problem.reason };
    }
  }

  return {
    directory, connected, connect, read, check, gmailAccount, gmailHeaders, linearAccount, linearIssue,
    allowScheduled: (id, allow) => accounts.allowScheduled(find(id).id, allow),
    disconnect: id => accounts.disconnect(find(id).id),
  };
}
