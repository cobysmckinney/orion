// Results one bot shares with others (#1605). The user creates each one in
// the desktop app: its name, which bot or task publishes it, which bots may
// read it and when it goes out of date. A bot adds versions of what it
// publishes. It can never create a result or change who reads one.
//
//   { version: 1, results: { <id>: { id, name, created,
//     publisher: { owner, created, task, taskCreated },  task null: the bot itself
//     readers: [{ owner, created }], expires_hours, next,
//     versions: [{ version, published, summary, data, sources, run }] } } }
//
// Permissions and content are one file, so a version never outlives the
// permission it was published under. Every read and publish checks the bots
// and tasks of now by id and creation time: once the publisher is deleted
// nobody can read the result, whoever deleted it. 6.4 does not know the file.
import { randomUUID } from "node:crypto";
import { BLANKS, plainLine } from "./approval-wording.js";
import { MAIN_BOT_IDENTITY } from "./bot-mentions.js";
import { isBotId, isBotJob, ownerOf } from "./bot-tasks.js";
import { SHARED_RESULTS_PATH } from "./constants.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { isBriefFollowUp, isDailyBrief } from "./daily-brief.js";
import { grantOwner, sameOwner, validDate, validOwner } from "./grant-owner.js";
import { isRecord } from "./is-record.js";
import { containsSecret, redactText, redactValue } from "./learning/redact.js";
import { jobRunMode, readJobs } from "./schedule.js";
import { MAX_EXPIRY_HOURS, MAX_NAME, SHARED_RESULTS_LAB } from "./shared-result-limits.js";
import { canonicalJson } from "./tool-results.js";

export { MAX_EXPIRY_HOURS, MAX_NAME, SHARED_RESULTS_LAB };
export const MAX_RESULTS = 30;
export const KEPT_VERSIONS = 5;
// A version always fits in one tool result (SENT_RESULT_CHARS), so a reader
// never gets a part of it.
export const MAX_CONTENT_CHARS = 8_000;
export const MAX_SUMMARY = 2_000;
export const MAX_SOURCES = 20;
export const MAX_SOURCE = 500;
const MAX_DATA_DEPTH = 6;
const HOUR = 3_600_000;
const RESULT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAIN = MAIN_BOT_IDENTITY.id;

const parseObject = jsonObjectParser("Invalid shared results.");
// No backup copy: a restored one could bring back a reader the user removed.
const store = defineStore({
  name: "shared-results", path: SHARED_RESULTS_PATH, kind: "record", empty: () => ({ version: 1, results: {} }),
  parse(text) {
    const saved = parseObject(text);
    if (!isRecord(saved.results)) throw new Error("Invalid shared results.");
    return saved;
  },
});

const positive = value => Number.isSafeInteger(value) && value > 0;
const validPerson = person => isRecord(person) && validOwner(person.owner) &&
  (person.owner === MAIN ? person.created === null : validDate(person.created));
const validPublisher = publisher => validPerson(publisher) &&
  (publisher.task === null ? publisher.taskCreated === null : isBotId(publisher.task) && validDate(publisher.taskCreated));
export const validExpiry = hours => hours === null || (positive(hours) && hours <= MAX_EXPIRY_HOURS);
const validRun = run => run === null || (isRecord(run) && isBotId(run.task) && validDate(run.started));
const validVersion = item => isRecord(item) && positive(item.version) && validDate(item.published) && typeof item.summary === "string" &&
  isRecord(item.data) && Array.isArray(item.sources) && item.sources.every(source => typeof source === "string") && validRun(item.run);
// A damaged or hand-edited entry gives nobody access. It stays in the file.
const validEntry = (id, entry) => isRecord(entry) && RESULT_ID.test(id) && entry.id === id && typeof entry.name === "string" &&
  plainLine(entry.name, MAX_NAME) === entry.name && entry.name !== "" && validPublisher(entry.publisher) &&
  Array.isArray(entry.readers) && entry.readers.every(validPerson) && validExpiry(entry.expires_hours) && positive(entry.next) &&
  Array.isArray(entry.versions) && entry.versions.every(validVersion);

const entriesOf = saved => Object.entries(saved.results).filter(([id, entry]) => validEntry(id, entry)).map(([, entry]) => entry);
const person = owner => ({ owner: owner.owner, created: owner.created });
// What goes with a deleted bot or task (forgetSharing).
const publishedUnder = (entry, id) => entry.publisher.owner === id || entry.publisher.task === id;
const reads = (entry, me) => entry.readers.some(reader => sameOwner(reader, me));
const publishes = (entry, me, run) => sameOwner(entry.publisher, me) && (entry.publisher.task === null || entry.publisher.task === run?.task);

// Whether a run of this task can publish: a health check, a reply watch and a
// trigger that only alerts run no model, and a briefing only reads.
const canPublish = job => !isBotJob(job) && validDate(job.created_at) && jobRunMode(job) !== null && !isDailyBrief(job) && !isBriefFollowUp(job);
// The tasks of a bot (null: Gizmo) that a result can be given to.
export const publishingTasks = (bot, jobs) => jobs.filter(job => ownerOf(job) === bot && canPublish(job));

function sharingTask(id, owner, jobs) {
  const matches = jobs.filter(job => job.id === id && !isBotJob(job));
  const task = matches.length === 1 ? matches[0] : null;
  return task && validDate(task.created_at) && (ownerOf(task) ?? MAIN) === owner ? task : null;
}

// { bot, task } names of who publishes a result now, or null once the bot or
// task is gone. A new one with the same id is somebody else.
function publisherNow({ publisher }, jobs) {
  const bot = grantOwner(publisher.owner, jobs);
  if (!bot || !sameOwner(publisher, bot)) return null;
  if (publisher.task === null) return { bot: nameLine(bot.name), task: null };
  const task = sharingTask(publisher.task, publisher.owner, jobs);
  return task?.created_at === publisher.taskCreated ? { bot: nameLine(bot.name), task: nameLine(task.name) || task.id } : null;
}

const refuse = message => { throw Object.assign(new Error(message), { refused: true }); };
const UNAVAILABLE = "No shared result with this id is available to this bot. Call shared_result_read without arguments for its list.";
const GONE = "This result is no longer shared: the bot or task that published it was deleted.";

const latestOf = entry => entry.versions.reduce((latest, item) => (!latest || item.version > latest.version ? item : latest), null);
// The expiry is the user's setting of now, so a change counts for what is
// published already. A clock that was set back never makes a result newer.
const expiryOf = (entry, item) => entry.expires_hours === null ? null : new Date(Date.parse(item.published) + entry.expires_hours * HOUR).toISOString();
const isExpired = (entry, item, now) => entry.expires_hours !== null && now >= Date.parse(item.published) + entry.expires_hours * HOUR;
export function ageText(published, now) {
  const minutes = Math.floor(Math.max(0, now - Date.parse(published)) / 60_000);
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return count === 0 ? "less than a minute" : `${count} ${unit}${count === 1 ? "" : "s"}`;
}
const timing = (entry, item, now) => ({ version: item.version, published: item.published, age: ageText(item.published, now),
  expires: expiryOf(entry, item), expired: isExpired(entry, item, now) });

// --- What a bot may do. bot: its id, null for Gizmo -----------------------

function access(bot, saved = store.read()) {
  const jobs = readJobs();
  const me = grantOwner(bot ?? MAIN, jobs);
  if (!me) refuse("This bot is unavailable.");
  return { jobs, me, entries: entriesOf(saved) };
}

// What this bot may read or publish: names, versions and times, no content.
// run: { task, started } of a scheduled run, null in a chat.
export function sharedResultsFor(bot, { run = null, now = Date.now() } = {}) {
  const { jobs, me, entries } = access(bot);
  return entries.flatMap(entry => {
    const canRead = reads(entry, me), canPublish = publishes(entry, me, run);
    const by = canRead || canPublish ? publisherNow(entry, jobs) : null;
    if (!by) return [];
    const latest = latestOf(entry);
    return [{ result_id: entry.id, name: entry.name, published_by: by, can_read: canRead, can_publish: canPublish,
      latest: latest && timing(entry, latest, now) }];
  });
}

// Whether the user gave this bot, or one of its tasks, a part in any result.
export function sharesResults(bot) {
  const { jobs, me, entries } = access(bot);
  return entries.some(entry => (reads(entry, me) || sameOwner(entry.publisher, me)) && publisherNow(entry, jobs));
}

export function readSharedResult(bot, id, { version, now = Date.now() } = {}) {
  const { jobs, me, entries } = access(bot);
  const entry = entries.find(item => item.id === id);
  if (!entry || !reads(entry, me)) refuse(UNAVAILABLE);
  const by = publisherNow(entry, jobs);
  if (!by) refuse(GONE);
  const latest = latestOf(entry);
  if (!latest) refuse(`Nothing has been published to ${JSON.stringify(entry.name)} yet.`);
  const item = version === undefined ? latest : entry.versions.find(candidate => candidate.version === version);
  if (!item) refuse(`Version ${version} is not kept. Kept versions: ${entry.versions.map(candidate => candidate.version).join(", ")}.`);
  return { result_id: entry.id, name: entry.name, published_by: { ...by, run_started: item.run?.started ?? null },
    ...timing(entry, item, now), latest_version: latest.version, kept_versions: entry.versions.map(candidate => candidate.version),
    content: { summary: item.summary, data: item.data, sources: item.sources } };
}

// --- Publishing -----------------------------------------------------------

// What cannot be seen when the user looks at a result must not be in it:
// control characters, marks that change the direction text is read in, and
// characters that look like nothing (BLANKS). The two joiners and the style
// marks stay, but no run of them: words and emoji are written with them. So
// do the three flags that emoji write with tag characters.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const FLAGS = ["gbeng", "gbsct", "gbwls"].map(code => "\u{1f3f4}" + [...code, "\x7f"].map(char => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join(""));
const BLANK_OR_FLAG = new RegExp(`${FLAGS.join("|")}|${BLANKS.source}`, "gu");
// One that takes up room separates what is beside it. The others do not show.
const WIDE = /[\u115f\u1160\u2800\u3164\uffa0]/;
const visible = text => text.replace(/\r\n?/g, "\n").replace(HIDDEN, " ")
  .replace(BLANK_OR_FLAG, found => FLAGS.includes(found) ? found : WIDE.test(found) ? " " : "")
  .replace(/([\u200c\u200d\ufe00-\ufe0f]{2})[\u200c\u200d\ufe00-\ufe0f]+/g, "$1");
// The model names tasks and bots, and a reader gets those names too.
const nameLine = text => plainLine(visible(text), 100);

// Free-form data with every string cleaned and without secrets. key: the
// name a value has, since "password" says what its value is.
function cleanData(value, key = "", depth = 0) {
  if (typeof value === "string") return redactValue({ [key]: visible(value) }, Infinity)[key];
  if (value === null || typeof value === "boolean" || Number.isFinite(value)) return value;
  if (typeof value !== "object") refuse("Data can hold text, numbers, true, false, null, lists and objects.");
  if (depth >= MAX_DATA_DEPTH) refuse(`Data can be nested ${MAX_DATA_DEPTH} levels deep at most.`);
  if (Array.isArray(value)) return value.map(item => cleanData(item, key, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([field, item]) => {
    const name = visible(field);
    if (name === "__proto__") refuse("Data has a field name that is not allowed.");
    return [redactText(name), cleanData(item, name, depth + 1)];
  }));
}

// { content, redacted }: what is saved, and whether a secret was taken out.
export function checkContent({ summary, data = {}, sources = [] } = {}) {
  if (typeof summary !== "string") refuse("Give a summary.");
  if (!isRecord(data)) refuse("Give data as an object.");
  if (!Array.isArray(sources) || sources.length > MAX_SOURCES || sources.some(source => typeof source !== "string" || !source.trim() || source.length > MAX_SOURCE)) {
    refuse(`Give at most ${MAX_SOURCES} sources of up to ${MAX_SOURCE} characters.`);
  }
  const plain = { summary: visible(summary).trim(), sources: sources.map(source => plainLine(visible(source), MAX_SOURCE)).filter(Boolean) };
  if (!plain.summary) refuse("Give a summary.");
  const content = { summary: redactText(plain.summary), data: cleanData(data), sources: plain.sources.map(redactText) };
  if (content.summary.length > MAX_SUMMARY) refuse(`The summary is longer than ${MAX_SUMMARY} characters. Shorten it.`);
  const size = JSON.stringify(content).length;
  if (size > MAX_CONTENT_CHARS) refuse(`The result has ${size} characters and can have ${MAX_CONTENT_CHARS}. Publish the essential values, not the full report.`);
  const redacted = JSON.stringify(content).split("<redacted>").length > JSON.stringify([plain, data]).split("<redacted>").length;
  return { content, redacted };
}

// A full disk or a lock held too long leaves the file as it was: the store
// replaces it whole or not at all.
async function save(change) {
  try { return await store.updateAsync(change); }
  catch (error) {
    if (error.refused) throw error;
    throw Object.assign(new Error(`Shared results could not be saved (${error.code ?? "write failed"}). Nothing changed.`, { cause: error }), { refused: true });
  }
}

const publishable = (entries, id, me, run) => entries.find(entry => entry.id === id && publishes(entry, me, run)) ?? refuse(UNAVAILABLE);

// Refuses a publish that cannot succeed, before the user is asked about it.
export function checkPublisher(bot, id, { run = null } = {}) {
  const { jobs, me, entries } = access(bot);
  if (!publisherNow(publishable(entries, id, me, run), jobs)) refuse(GONE);
}

export async function publishSharedResult(bot, id, input, { run = null } = {}) {
  const { content, redacted } = checkContent(input);
  let published;
  await save(saved => {
    // Checked again under the lock: the user may have just taken it away.
    const { jobs, me, entries } = access(bot, saved);
    const entry = publishable(entries, id, me, run);
    if (!publisherNow(entry, jobs)) refuse(GONE);
    const latest = latestOf(entry);
    // A run that repeats its own publish after an interruption adds nothing.
    const { version: _version, published: _published, ...before } = latest ?? {};
    if (run && latest && canonicalJson(before) === canonicalJson({ ...content, run })) {
      published = { name: entry.name, version: latest.version, published: latest.published, unchanged: true };
      return undefined;
    }
    const version = Math.max(entry.next, (latest?.version ?? 0) + 1);
    const item = { version, published: new Date().toISOString(), ...content, run };
    published = { name: entry.name, version, published: item.published };
    const versions = [...entry.versions, item].sort((a, b) => a.version - b.version).slice(-KEPT_VERSIONS);
    return { ...saved, results: { ...saved.results, [id]: { ...entry, next: version + 1, versions } } };
  });
  return { ...published, redacted };
}

// --- The user's own choices, from the desktop app -------------------------

const MISSING = "That shared result is no longer there.";

function changeEntry(id, change) {
  return save(saved => {
    const entry = Object.hasOwn(saved.results, id) ? saved.results[id] : null;
    if (!entry || !validEntry(id, entry)) refuse(MISSING);
    return { ...saved, results: { ...saved.results, [id]: change(entry, readJobs()) } };
  });
}

function checkName(value, entries) {
  const name = plainLine(visible(value), MAX_NAME + 1);
  if (!name || name.length > MAX_NAME) refuse(`Give the result a name of up to ${MAX_NAME} characters.`);
  if (containsSecret(name)) refuse("The name looks like a password or key. Bots see the name, so choose another one.");
  if (entries.some(entry => entry.name.toLowerCase() === name.toLowerCase())) refuse("Another shared result has this name.");
  return name;
}

function liveBot(id, jobs) {
  const bot = grantOwner(id ?? MAIN, jobs);
  if (!bot) refuse("That bot is unavailable.");
  return person(bot);
}

// publisher: a bot id (null for Gizmo), task: one of its tasks or null,
// readers: bot ids. All of them are looked up here.
export async function createSharedResult({ name, publisher, task = null, readers = [], expiresHours = null }) {
  if (!validExpiry(expiresHours)) refuse("Choose when the result is out of date.");
  const id = randomUUID();
  await save(saved => {
    const jobs = readJobs();
    // An entry this version cannot read is not shown, so it does not count:
    // the user could not delete it to make room.
    if (entriesOf(saved).length >= MAX_RESULTS) refuse(`There can be ${MAX_RESULTS} shared results. Delete one first.`);
    const owner = liveBot(publisher, jobs);
    const publishing = task === null ? null : sharingTask(task, owner.owner, jobs);
    if (task !== null && !publishing) refuse("That task is unavailable.");
    if (publishing && !canPublish(publishing)) refuse("That task cannot publish: it only reads, checks or alerts. Choose another one.");
    const entry = { id, name: checkName(name, entriesOf(saved)), created: new Date().toISOString(),
      publisher: { ...owner, task, taskCreated: publishing?.created_at ?? null },
      readers: [...new Set(readers)].map(reader => liveBot(reader, jobs)), expires_hours: expiresHours, next: 1, versions: [] };
    return { ...saved, version: 1, results: { ...saved.results, [id]: entry } };
  });
  return id;
}

export const setSharedReader = (id, bot, on) => changeEntry(id, (entry, jobs) => {
  const others = entry.readers.filter(reader => reader.owner !== (bot ?? MAIN));
  return { ...entry, readers: on ? [...others, liveBot(bot, jobs)] : others };
});

export function setSharedExpiry(id, hours) {
  if (!validExpiry(hours)) refuse("Choose when the result is out of date.");
  return changeEntry(id, entry => ({ ...entry, expires_hours: hours }));
}

export const removeSharedResult = id => save(saved => {
  if (!Object.hasOwn(saved.results, id)) refuse(MISSING);
  const { [id]: _removed, ...results } = saved.results;
  return { ...saved, results };
});

// Everything the desktop shows about results, for the user only.
export function sharedResultsList(jobs = readJobs()) {
  return entriesOf(store.read()).map(entry => ({ entry, by: publisherNow(entry, jobs), latest: latestOf(entry),
    readers: entry.readers.filter(reader => sameOwner(reader, grantOwner(reader.owner, jobs))).map(reader => reader.owner) }));
}

// The names of what would be deleted with a bot or task: id => names. The
// Lab does not matter, since the saved results go whether it is on or off.
export function publishedBy() {
  const entries = entriesOf(store.read());
  return id => entries.filter(entry => publishedUnder(entry, id)).map(entry => entry.name);
}

// A deleted bot or task takes what it published with it, and its place among
// the readers. Without this (an older release deleted it) nobody can read the
// result either: the user sees it as no longer shared and can delete it.
export async function forgetSharing(job) {
  const forget = saved => {
    const results = {};
    let changed = false;
    for (const [id, entry] of Object.entries(saved.results)) {
      if (!validEntry(id, entry)) { results[id] = entry; continue; }
      if (publishedUnder(entry, job.id)) { changed = true; continue; }
      const readers = entry.readers.filter(reader => reader.owner !== job.id);
      changed ||= readers.length !== entry.readers.length;
      results[id] = readers.length === entry.readers.length ? entry : { ...entry, readers };
    }
    return changed ? { ...saved, results } : undefined;
  };
  if (forget(store.read()) !== undefined) await store.updateAsync(forget);
}
