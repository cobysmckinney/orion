import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { defineStore, jsonObjectParser } from "../core/store.js";
import { CONFIG_DIR } from "../constants.js";
import { systemSecretBackend } from "../key-backends.js";
import { processAlive, PROCESS_STARTED_AT } from "../process-owner.js";
import { AppProblem } from "./request.js";

const KEY_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const storageError = () => new AppProblem("Couldn’t access secure storage. Unlock your keyring or connect only for this session.", "storage");
const changed = () => new AppProblem("The account changed. Check the connection in Settings, Accounts.", "changed");
const saving = record => record.writer && processAlive(record.writer.pid, record.writer.startedAt);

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

// A connection can own two random keys while a refresh replaces one with
// the other. Keep both references until the keyring confirms the deletion.
// Only keyRef can be read. A late refresh cannot undo a disconnect.
export function createAppAccounts({ directory = join(CONFIG_DIR, "apps"), vault = keyStore(join(directory, "keys")) } = {}) {
  const records = defineStore({ name: "app-accounts", path: join(directory, "accounts.json"), kind: "config",
    parse: jsonObjectParser("Unreadable app accounts.") });
  const temporary = new Map();
  const key = (id, ref) => "app:" + id + "-" + ref;
  const valid = (id, record) => record && typeof record.ref === "string" && KEY_ID.test(record.ref) &&
    typeof record.keyRef === "string" && KEY_ID.test(record.keyRef) && record.app === id &&
    (record.pendingKeyRef === undefined || (typeof record.pendingKeyRef === "string" &&
      KEY_ID.test(record.pendingKeyRef) && record.pendingKeyRef !== record.keyRef)) &&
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
      return next;
    }
    const saved = await records.updateAsync(data => {
      const accounts = { ...data.accounts };
      const record = accounts[id];
      if (ref ? !valid(id, record) || ref !== record.ref : valid(id, record)) throw changed();
      const next = edit(record);
      if (next) accounts[id] = next;
      else delete accounts[id];
      return { ...data, accounts };
    });
    return saved.accounts[id];
  }

  // A failed cleanup is retried on the next read or disconnect, including
  // after a restart. Never erase an in-flight write in another process.
  async function cleanPending(record) {
    const { app: id, ref, pendingKeyRef } = record;
    if (!pendingKeyRef) return;
    if (saving(record)) throw new AppProblem("Gizmo is updating this sign-in. Try again in a moment.", "changed");
    try { await vault.remove(key(id, pendingKeyRef)); }
    catch { throw new AppProblem("Gizmo couldn’t remove an unused sign-in. Unlock your keyring and try again.", "storage"); }
    await change(id, ref, item => item.pendingKeyRef === pendingKeyRef
      ? { ...item, pendingKeyRef: undefined, writer: undefined } : item);
  }

  // Reserve the name before the OS write. It can succeed even if the
  // worker then fails or is interrupted. A new sign-in stays disabled
  // until published. A refresh keeps the previous key until publication.
  async function save(record, credential, { first = false, signal } = {}) {
    if (!vault) throw storageError();
    const { app: id, ref, keyRef } = record;
    const next = first ? keyRef : randomUUID();
    const writer = { pid: process.pid, startedAt: PROCESS_STARTED_AT };
    await change(id, first ? null : ref, item => {
      signal?.throwIfAborted();
      if (first) return { ...record, removing: true, scheduled: false, writer };
      if (item.removing || item.keyRef !== keyRef || item.pendingKeyRef) throw changed();
      return { ...item, pendingKeyRef: next, writer };
    });
    let published;
    try {
      await vault.put(key(id, next), JSON.stringify(credential));
      published = await change(id, ref, item => {
        signal?.throwIfAborted();
        if (!item.writer || item.writer.cancelled) throw changed();
        if (first) return record;
        if (item.removing || item.keyRef !== keyRef || item.pendingKeyRef !== next) throw changed();
        return { ...item, keyRef: next, pendingKeyRef: keyRef, writer: undefined, granted: credential.granted ?? [] };
      });
    } catch (error) {
      const failed = await change(id, ref, item => ({ ...item, writer: undefined }));
      if (failed.removing) await disconnect(id, ref);
      else await cleanPending(failed);
      signal?.throwIfAborted();
      if (error instanceof AppProblem) throw error;
      throw storageError();
    }
    await cleanPending(published);
  }

  async function connect(id, credential, account, { remember, scheduled, signal }) {
    if (current(id)) throw changed();
    const ref = randomUUID();
    const record = { app: id, ref, keyRef: ref, account, checkedAt: new Date().toISOString(), scheduled: remember && scheduled,
      granted: credential.granted ?? [] };
    signal?.throwIfAborted();
    if (remember) return save(record, credential, { first: true, signal });
    temporary.set(id, { record: { ...record, session: true }, credential });
  }

  async function load(record) {
    const { app: id, ref } = record;
    const latest = current(id);
    if (latest?.ref !== ref || latest.keyRef !== record.keyRef || latest.removing) throw changed();
    let credential;
    if (record.session) credential = temporary.get(id)?.credential;
    else {
      if (!vault) throw storageError();
      await cleanPending(latest);
      try {
        const text = await vault.get(key(id, record.keyRef));
        if (text) credential = JSON.parse(text);
      } catch { throw storageError(); }
    }
    const after = current(id);
    if (!credential || after?.ref !== ref || after.keyRef !== record.keyRef || after.removing) throw changed();
    return credential;
  }

  // A rotated refresh token must be durable before replacing the old
  // reference. Compare both the sign-in and its generation under the lock.
  async function rotate(record, credential) {
    const { app: id, ref } = record;
    if (record.session) {
      if (current(id)?.ref !== ref) throw changed();
      temporary.get(id).credential = credential;
      temporary.get(id).record = { ...record, granted: credential.granted ?? [] };
      return;
    }
    await save(record, credential);
  }

  async function disconnect(id, expectedRef) {
    const record = current(id);
    if (!record) return;
    if (expectedRef && record.ref !== expectedRef) throw changed();
    if (!record.session) {
      const disabled = await change(id, record.ref, item => ({
        ...item, removing: true, scheduled: false, writer: item.writer && { ...item.writer, cancelled: true },
      }));
      if (saving(disabled)) throw new AppProblem("This app is disabled. A sign-in is still being saved. Retry disconnecting in a moment.", "storage");
      try {
        if (!vault) throw storageError();
        if (disabled.pendingKeyRef) await vault.remove(key(id, disabled.pendingKeyRef));
        await vault.remove(key(id, disabled.keyRef));
      } catch {
        throw new AppProblem("This app is disabled. Unlock your keyring and retry disconnecting to remove its saved sign-in.", "storage");
      }
    }
    await change(id, record.ref, () => null);
  }

  function list() {
    const saved = records.read().accounts ?? {};
    const view = new Map();
    for (const [id, record] of Object.entries(saved)) {
      if (!valid(id, record)) continue;
      // While a new sign-in is being saved, Settings shows its progress.
      // Only offer removal if that save was cancelled or interrupted.
      if (record.removing && !record.writer?.cancelled && saving(record)) continue;
      view.set(id, record);
    }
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
