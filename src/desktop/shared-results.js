// Shared results in a bot's settings (a Lab, #1605): what this bot publishes,
// what it may read, and the user's choices about both. The window names a
// result, a bot or a task by id. src/shared-results.js looks each one up.
import { MAIN_BOT_IDENTITY } from '../bot-mentions.js';
import { listBots } from '../bots.js';
import { isLabOn } from '../labs/store.js';
import { readJobs } from '../schedule.js';
import { createSharedResult, publishedBy, publishingTasks, removeSharedResult, setSharedExpiry, setSharedReader, SHARED_RESULTS_LAB, sharedResultsList, sharingCheck } from '../shared-results.js';

const idOf = owner => owner === MAIN_BOT_IDENTITY.id ? null : owner;
const expiry = (entry, item) => entry.expires_hours === null ? null : new Date(Date.parse(item.published) + entry.expires_hours * 3_600_000).toISOString();

// Main asks again on every call: a page can be older than the choice.
export function requireSharedResults() {
  if (!isLabOn(SHARED_RESULTS_LAB)) throw new Error('Shared results are off. Turn them on in Settings, Labs.');
}

// botId: null for Gizmo. A result whose bot or task is gone is listed for
// Gizmo and for its readers, so the user can still see and delete it.
export function sharedResultsView(botId) {
  requireSharedResults();
  const jobs = readJobs();
  const bots = [{ id: null, name: MAIN_BOT_IDENTITY.name }, ...listBots(jobs).map(({ id, name }) => ({ id, name }))];
  if (!bots.some(bot => bot.id === botId)) throw new Error('That bot is unavailable.');
  const results = sharedResultsList(jobs).map(({ entry, by, latest, readers }) => ({
    id: entry.id, name: entry.name, publisher: by, publishes: Boolean(by) && idOf(entry.publisher.owner) === botId,
    readers: readers.map(idOf), expiresHours: entry.expires_hours,
    latest: latest && { version: latest.version, published: latest.published, expires: expiry(entry, latest) },
  })).filter(result => result.publishes || result.readers.includes(botId) || (!result.publisher && botId === null));
  return { bots, results, tasks: publishingTasks(botId, jobs).map(({ id, name }) => ({ id, name })) };
}

// id => { sharedResults: [{ id, name }] } for a bot or task that publishes,
// else {}. Its Delete button names them and sends back their ids. A file that
// cannot be read now hides no list: the check before the removal refuses.
export function sharingFields() {
  let published;
  try { published = publishedBy(); } catch { return () => ({}); }
  return id => { const sharedResults = published(id); return sharedResults.length ? { sharedResults } : {}; };
}

// The check for a removal the window confirmed. review.resultIds: the results
// it named. Without them it named none.
export function reviewedSharing(id, review) {
  const ids = review?.resultIds ?? [];
  if (!Array.isArray(ids) || !ids.every(item => typeof item === 'string')) throw new Error('Invalid review of the shared results.');
  return sharingCheck(id, ids);
}

// The kept versions, newest first, exactly as other bots get them.
export function sharedResultVersions(id) {
  requireSharedResults();
  const found = sharedResultsList().find(({ entry }) => entry.id === id);
  if (!found) throw new Error('That shared result is no longer there.');
  return { name: found.entry.name, versions: found.entry.versions.toReversed().map(item => ({ version: item.version, published: item.published,
    expires: expiry(found.entry, item), run: item.run?.started ?? null, summary: item.summary,
    data: Object.keys(item.data).length ? JSON.stringify(item.data, null, 2) : '', sources: item.sources })) };
}

const change = action => async (botId, ...args) => {
  requireSharedResults();
  await action(...args);
  return sharedResultsView(botId);
};
export const setSharedReaderFromDesktop = change(setSharedReader);
export const setSharedExpiryFromDesktop = change(setSharedExpiry);
export const removeSharedResultFromDesktop = change(removeSharedResult);

export async function createSharedResultFromDesktop(botId, name, task, readers, expiresHours) {
  requireSharedResults();
  await createSharedResult({ publisher: botId, name, task, readers, expiresHours });
  return sharedResultsView(botId);
}
