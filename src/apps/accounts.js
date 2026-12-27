import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { defineStore, jsonObjectParser } from "../core/store.js";
import { CONFIG_DIR } from "../constants.js";
import { systemSecretBackend } from "../key-backends.js";
import { AppProblem } from "./request.js";

const KEY_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const storageError = () => new AppProblem("Couldn’t access secure storage. Unlock your keyring or connect only for this session.", "storage");
const changed = () => new AppProblem("The account changed. Check the connection in Settings, Accounts.", "changed");

function keyStore(directory) {
  if (process.env.NODE_TEST_CONTEXT) return null;
  const backend = systemSecretBackend({ directory });
  if (!backend) return null;
  const run = (operation, name, value) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./key-worker.js", import.meta.url), { execArgv: [], workerData: { directory, name, operation, value } });
    const failed = () => reject(storageError());
    worker.once("message", result => result.failed ? failed() : resolve(result.value));
    worker.once("error", failed);
    worker.once("exit", failed);
  });
  return {
    description: backend.description,
    get: name => run("get", name),
    put: (name, value) => run("put", name, value),
    remove: name => run("remove", name),
  };
}

// One random key per connection. Publishing the non-secret record makes
// a key visible to other processes. Removing it disables new reads before
// touching the keyring. A late refresh cannot bring a signed-out app back.
export function createAppAccounts({ directory = join(CONFIG_DIR, "apps"), vault = keyStore(join(directory, "keys")) } = {}) {
  const records = defineStore({ name: "app-accounts", path: join(directory, "accounts.json"), kind: "config",
    parse: jsonObjectParser("Unreadable app accounts.") });
  const temporary = new Map();
  const key = (id, ref) => "app:" + id + "-" + ref;
  const valid = (id, record) => record && typeof record.ref === "string" && KEY_ID.test(record.ref) &&
    typeof record.keyRef === "string" && KEY_ID.test(record.keyRef) && record.app === id &&
    typeof record.account === "string" && record.account.trim() && record.account.length <= 120 &&
    typeof record.scheduled === "boolean" && !(record.scheduled && (record.session || record.removing)) &&
    typeof record.checkedAt === "string" && Number.isFinite(Date.parse(record.checkedAt)) &&
    Array.isArray(record.granted) && record.granted.length <= 32 && record.granted.every(x => typeof x === "string" && /^[a-z_]{1,64}$/.test(x));
  function current(id) {
    const record = temporary.get(id)?.record ?? records.read().accounts?.[id];
    return valid(id, record) ? record : null;
  }

  async function change(id, ref, edit) {
    if (temporary.has(id)) {
      const item = temporary.get(id);
      if (item.record.ref !== ref) throw changed();
      const next = edit(item.record);
      if (next) item.record = next;
      else temporary.delete(id);
      return;
    }
    await records.updateAsync(data => {
      const accounts = { ...data.accounts };
      const record = accounts[id];
      if (ref ? !valid(id, record) || ref !== record.ref : valid(id, record)) throw changed();
      const next = edit(record);
      if (next) accounts[id] = next;
      else delete accounts[id];
      return { ...data, accounts };
    });
  }

  async function connect(id, credential, account, { remember, scheduled, signal }) {
    if (current(id)) throw changed();
    const ref = randomUUID();
    const record = { app: id, ref, keyRef: ref, account, checkedAt: new Date().toISOString(), scheduled: remember && scheduled,
      granted: credential.granted ?? [] };
    signal?.throwIfAborted();
    if (!remember) {
      temporary.set(id, { record: { ...record, session: true }, credential });
      return;
    }
    if (!vault) throw storageError();
    const name = key(id, ref);
    try {
      await vault.put(name, JSON.stringify(credential));
      signal?.throwIfAborted();
      await change(id, null, () => {
        signal?.throwIfAborted();
        return record;
      });
    } catch (error) {
      await vault.remove(name).catch(() => {});
      signal?.throwIfAborted();
      if (error instanceof AppProblem) throw error;
      throw storageError();
    }
  }

  async function load(record) {
    const { app: id, ref } = record;
    let credential;
    if (record.session) credential = temporary.get(id)?.credential;
    else {
      if (!vault) throw storageError();
      try {
        const text = await vault.get(key(id, record.keyRef));
        if (text) credential = JSON.parse(text);
      } catch { throw storageError(); }
    }
    if (!credential || current(id)?.ref !== ref || record.removing) throw changed();
    return credential;
  }

  // A rotated refresh token must be durable before replacing the old
  // reference. Compare both the sign-in and its generation under the lock.
  async function rotate(record, credential) {
    const { app: id, ref, keyRef } = record;
    if (record.session) {
      if (current(id)?.ref !== ref) throw changed();
      temporary.get(id).credential = credential;
      temporary.get(id).record = { ...record, granted: credential.granted ?? [] };
      return;
    }
    const next = randomUUID();
    await vault.put(key(id, next), JSON.stringify(credential));
    try {
      await change(id, ref, item => {
        if (item.removing || item.keyRef !== keyRef) throw changed();
        return { ...item, keyRef: next, granted: credential.granted ?? [] };
      });
    } catch (error) {
      await vault.remove(key(id, next)).catch(() => {});
      throw error;
    }
    await vault.remove(key(id, keyRef));
  }

  async function disconnect(id) {
    const record = current(id);
    if (!record) return;
    if (!record.session) {
      let keyRef;
      await change(id, record.ref, item => {
        keyRef = item.keyRef;
        return { ...item, removing: true, scheduled: false };
      });
      try {
        if (!vault) throw storageError();
        await vault.remove(key(id, keyRef));
      } catch {
        throw new AppProblem("This app is disabled. Unlock your keyring and retry disconnecting to remove its saved sign-in.", "storage");
      }
    }
    await change(id, record.ref, () => null);
  }

  function list() {
    const saved = records.read().accounts ?? {};
    const view = new Map();
    for (const [id, record] of Object.entries(saved)) if (valid(id, record)) view.set(id, record);
    for (const [id, item] of temporary) view.set(id, item.record);
    return view;
  }

  return {
    storage: vault?.description ?? null, list, current, connect, load, rotate, disconnect,
    checked: ({ app, ref }, account) => change(app, ref, record => {
      if (record.removing) throw changed();
      return { ...record, account, checkedAt: new Date().toISOString() };
    }),
    allowScheduled: (id, scheduled) => change(id, current(id)?.ref, record => {
      if (!record || record.session || record.removing || typeof scheduled !== "boolean") throw changed();
      return { ...record, scheduled };
    }),
  };
}
