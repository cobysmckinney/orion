// The scheduled runs that wait for the user to sign in to a site (#1609),
// saved so that a restart or an update keeps them. One entry for each task:
// what the run needs to go on, never a page's content, an address beyond
// the site or anything a sign-in uses. The run's conversation is an ordinary
// saved session, named here by its id. Gizmo 27.1 and earlier do not know
// this file: they see a run that ended as Paused, and its report.
//
// An entry moves only forward, and each step compares its ticket under the
// file's lock, so of two processes one takes it:
//   waiting     nothing runs. The user signs in and chooses Continue
//   queued      Continue was chosen: the desktop's scheduler starts it next
//   continuing  its run was started, once. It is never started again
import { join } from "node:path";
import { CONFIG_DIR } from "./constants.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { isRecord } from "./is-record.js";

export const WAITING_RUNS_PATH = join(CONFIG_DIR, "waiting-runs.json");
const STATES = new Set(["waiting", "queued", "continuing"]);
const TICKET = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SITE = /^[a-z0-9_.:[\]-]{1,255}$/;
const isTime = value => typeof value === "string" && Number.isFinite(Date.parse(value));

// No backup copy: a restored one could offer a run that already went on.
const store = defineStore({ name: "waiting-runs", path: WAITING_RUNS_PATH, kind: "record", parse: jsonObjectParser("Invalid waiting runs."), empty: () => ({}) });

function isWebOrigin(value) {
  try { const { protocol, origin } = new URL(value); return /^https?:$/.test(protocol) && origin === value; } catch { return false; }
}

const isEntry = entry => isRecord(entry) && STATES.has(entry.state) && TICKET.test(entry.ticket) && typeof entry.session === "string" &&
  [entry.started, entry.since, entry.until].every(isTime) && typeof entry.stem === "string" && SITE.test(entry.site) && isWebOrigin(entry.origin) && isRecord(entry.basis);

const entriesOf = saved => isRecord(saved?.runs) ? saved.runs : {};

// Job id -> entry. A damaged entry is not offered: its report stays.
export function waitingEntries() {
  return new Map(Object.entries(entriesOf(store.read())).filter(([, entry]) => isEntry(entry)));
}

export const waitingEntry = id => waitingEntries().get(id) ?? null;

// Whether a run of the task waits, so that no other one starts beside it.
export const isWaiting = id => waitingEntry(id) !== null;

const save = (saved, id, entry) => {
  const { [id]: _previous, ...runs } = entriesOf(saved);
  return { ...saved, version: 1, runs: entry ? { ...runs, [id]: entry } : runs };
};

export const saveEntry = (id, entry) => store.updateAsync(saved => save(saved, id, entry));

// Changes the task's entry if it is still the one with this ticket, in one of
// these states. change(entry): the next entry, or null to remove it. Resolves
// the entry as it was, or null when it had moved on.
export async function moveEntry(id, ticket, states, change) {
  let taken = null;
  const move = saved => {
    taken = null;
    const entry = entriesOf(saved)[id];
    if (!isEntry(entry) || entry.ticket !== ticket || !states.includes(entry.state)) return undefined;
    taken = entry;
    return save(saved, id, change(entry));
  };
  if (move(store.read()) === undefined) return null;
  await store.updateAsync(move);
  return taken;
}

// Entries that cannot be read any more would stay in the file for good.
export const dropEntry = id => store.updateAsync(saved => Object.hasOwn(entriesOf(saved), id) ? save(saved, id, null) : undefined);
