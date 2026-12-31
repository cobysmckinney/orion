// Which sign-in problems the user has been told about: one notice for each,
// until the sign-in changes. Everything that can find one shares these marks:
// the check before a run (src/sign-in-check.js), a run's own notification
// (src/scheduler.js) and the periodic Microsoft 365 renewal
// (src/graph/connection.js), in whichever Gizmo process each of them runs.
//
// Only a sign-in confirmed to work after the problem was found clears its
// mark. One that has not been checked yet, as after a restart, does not.
//
// A site that a waiting run needs the user to sign in to (#1609,
// src/waiting-runs.js) is marked the same way, for each browser profile. The
// mark is a digest: the file names no site.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CONFIG_DIR } from "./constants.js";
import { defineStore } from "./core/store.js";
import { isRecord } from "./is-record.js";
import { isSignInCause, runAccounts } from "./run-causes.js";

export const SIGN_IN_NOTICES_PATH = join(CONFIG_DIR, "sign-in-notices.json");
// How long a notice may take to send. A process that ended before it was
// sent does not keep the next one from trying again.
const SENDING_MS = 2 * 60_000;

function parseNotices(text) {
  const value = JSON.parse(text);
  if (!isRecord(value)) throw new Error("Expected an object.");
  return value;
}

// { accounts: { <account id>: mark }, sites: { <digest>: mark } }, where a
// mark is { cause, at (ms), sent }. 27.1 and earlier keep sites as it is.
const store = defineStore({ name: "sign-in-notices", path: SIGN_IN_NOTICES_PATH, kind: "record", parse: parseNotices });

const without = (marks, ids) => Object.fromEntries(Object.entries(marks).filter(([id]) => !ids.includes(id)));

// The marks in one field of the file. known(ids): the ids it may hold.
function marksIn(field, known) {
  function marksOf(saved) {
    const marks = isRecord(saved?.[field]) ? saved[field] : {};
    return Object.fromEntries(known(Object.keys(marks)).map(id => [id, marks[id]])
      .filter(([, mark]) => isSignInCause(mark?.cause) && Number.isFinite(mark.at)));
  }
  const readMarks = () => marksOf(store.read());

  const saveMarks = change => store.updateAsync(saved => {
    const marks = change(marksOf(saved));
    return marks ? { ...saved, version: 1, [field]: marks } : undefined;
  });

  // The clock was set back since these were marked: they count from now.
  async function correctDates(now) {
    const ahead = marks => Object.entries(marks).filter(([, mark]) => mark.at > now + SENDING_MS);
    if (!ahead(readMarks()).length) return;
    await saveMarks(marks => ({ ...marks, ...Object.fromEntries(ahead(marks).map(([id, mark]) => [id, { ...mark, at: now }])) }));
  }

  // The problems nobody was told about, now marked as being reported. A mark
  // that cannot be saved holds nothing back: twice is better than never.
  async function claim(problems, now) {
    let fresh = problems;
    const isNew = marks => ({ account, cause }) => {
      const mark = marks[account];
      return mark?.cause !== cause || (!mark.sent && now - mark.at >= SENDING_MS);
    };
    try {
      await correctDates(now);
      if (!problems.some(isNew(readMarks()))) return [];
      await saveMarks(marks => {
        fresh = problems.filter(isNew(marks));
        return fresh.length ? { ...marks, ...Object.fromEntries(fresh.map(({ account, cause }) => [account, { cause, at: now, sent: false }])) } : null;
      });
    } catch { /* reported without a mark */ }
    return fresh;
  }

  async function report(problems, send, { now = Date.now() } = {}) {
    const fresh = problems.length ? await claim(problems, now) : [];
    if (!fresh.length) return false;
    let shown = false;
    try { shown = !(await send(fresh))?.error; } catch { /* not shown */ }
    const ours = (marks, { account, cause }) => marks[account]?.cause === cause && marks[account].at === now;
    try {
      await saveMarks(marks => {
        const mine = fresh.filter(problem => ours(marks, problem));
        if (!mine.length) return null;
        if (!shown) return without(marks, mine.map(({ account }) => account));
        return { ...marks, ...Object.fromEntries(mine.map(({ account }) => [account, { ...marks[account], sent: true }])) };
      });
    } catch { /* the claim runs out by itself */ }
    return shown;
  }

  async function reported(problems, { now = Date.now() } = {}) {
    if (!problems.length) return;
    try { await saveMarks(marks => ({ ...marks, ...Object.fromEntries(problems.map(({ account, cause }) => [account, { cause, at: now, sent: true }])) })); }
    catch { /* they may hear of it once more */ }
  }

  async function work(confirmed) {
    const settled = marks => Object.keys(marks).filter(id => confirmed.get(id) >= marks[id].at);
    if (!confirmed.size) return;
    try {
      await correctDates(Date.now());
      if (!settled(readMarks()).length) return;
      await saveMarks(marks => {
        const ids = settled(marks);
        return ids.length ? without(marks, ids) : null;
      });
    } catch { /* tried again at the next check */ }
  }
  return { report, reported, work };
}

const accounts = marksIn("accounts", runAccounts);

// Tells the user about the problems they do not know of yet. problems:
// [{ account, cause }]; send(problems) shows one notice for them, and one it
// could not show ({ error } or a rejection) is tried again next time.
export const reportSignIns = accounts.report;

// The user was told of these in another notification, such as a run's own.
export const signInsReported = accounts.reported;

// Sign-ins confirmed to work: Map of account id -> when (ms).
export const signInsWork = accounts.work;

const MAX_SITES = 200;
const sites = marksIn("sites", ids => ids.filter(id => /^[a-f0-9]{64}$/.test(id)).slice(-MAX_SITES));
const siteMark = (site, profile) => createHash("sha256").update(JSON.stringify([profile ?? null, site])).digest("hex");

// The same for a site in a browser profile (null: the shared one). send()
// shows the notice of a run that waits for the user to sign in there.
export const reportSite = (site, profile, send, options) => sites.report([{ account: siteMark(site, profile), cause: "sign_in_needed" }], send, options);

// The user says they signed in, or the site showed its pages: Map of site ->
// when (ms). The next time it asks is news again.
export const sitesWork = (seen, profile) => sites.work(new Map([...seen].map(([site, at]) => [siteMark(site, profile), at])));
