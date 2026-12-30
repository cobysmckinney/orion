// This is a preview of local settings for reads. The host checks the actual
// call again at run time. Guess only named sources, never a provider from
// generic words such as “inbox” or from whichever account is signed in.
import { APP_INFO, GOOGLE_SCOPES } from '../../apps/directory.js';
import { MAIL_ONLY, requiredBriefSources } from '../../daily-brief.js';
import { MAIN_BOT } from './bot-appearance.js';
import { briefingAccount, briefingSetup, googleBriefingAccount } from '../briefing-setup.js';

export const BRIEF_SOURCES = {
  google: ['gmail', 'calendar'],
  microsoft: ['outlook', 'outlook-calendar'],
};

// Mail comes first for both providers. Null: a source saved by a newer version.
export function briefSourceIds(source, requiredSources) {
  if (!Object.hasOwn(BRIEF_SOURCES, source)) return null;
  const ids = BRIEF_SOURCES[source];
  return requiredBriefSources({ requiredSources }) === MAIL_ONLY ? ids.slice(0, 1) : ids;
}

const google = GOOGLE_SCOPES.map(({ id, name }) => ({
  id, name: id === 'gmail' ? name : 'Google ' + name, app: 'google', scope: id,
}));
const microsoft = [
  ['outlook', 'Outlook mail', 'messages', 'mail'],
  ['outlook-calendar', 'Outlook Calendar', 'calendarView', 'calendar'],
  ['onedrive', 'OneDrive', 'drive', 'files'],
  ['todo', 'Microsoft To Do', 'todo', 'tasks'],
  ['contacts', 'Outlook contacts', 'contacts', 'contacts'],
].map(([id, name, resource, label]) => ({ id, name, app: 'microsoft', resource, label }));
const others = Object.values(APP_INFO).filter(app => app.id !== 'google').map(({ id, name }) => ({ id, name, app: id }));
export const SOURCE_CHOICES = [...google, ...microsoft,
  { id: 'browser', name: 'Browser' }, { id: 'folder', name: 'Working folder' }, ...others];
const byId = new Map(SOURCE_CHOICES.map(source => [source.id, source]));
export const sourceName = id => byId.get(id)?.name;

const namedApps = others.map(({ id, name }) => {
  // Avoid treating ordinary words in prose as brand names.
  if (name === 'Render') return [id, /\b(?:(?:check|review|in|on|from) Render|Render (?:services?|deployments?))\b/i];
  const flags = ['Box', 'Linear', 'Notion', 'Sentry'].includes(name) ? '' : 'i';
  const brand = name === 'Tanium ARAD' ? 'Tanium' : name;
  return [id, new RegExp('\\b' + RegExp.escape(brand) + '\\b', flags)];
});

export function suggestedSources(instructions = '') {
  const ids = [];
  if (/\bgmail\b|\bmail\.google\.com\b/i.test(instructions)) ids.push('gmail');
  for (const { id, name } of google.slice(1)) {
    if (new RegExp('\\b' + name + '\\b', 'i').test(instructions)) ids.push(id);
  }
  const mail = instructions.replace(/\b(?:outlook|microsoft(?: 365)?) calendar\b/gi, '').replace(/\boutlook contacts\b/gi, '');
  if (/\boutlook\b|\bmicrosoft(?: 365)? (?:mail|inbox)\b/i.test(mail)) ids.push('outlook');
  if (/\b(?:outlook|microsoft(?: 365)?) calendar\b/i.test(instructions)) ids.push('outlook-calendar');
  if (/\bonedrive\b/i.test(instructions)) ids.push('onedrive');
  if (/\bmicrosoft to do\b/i.test(instructions)) ids.push('todo');
  if (/\boutlook contacts\b/i.test(instructions)) ids.push('contacts');
  if (/\b(?:browser|web ?site|web ?page|visit https?:\/\/|open https?:\/\/)/i.test(instructions)) ids.push('browser');
  if (/\b(?:working folder|workspace|local (?:files?|folders?)|downloads folder|folder on (?:this|my) computer)\b/i.test(instructions)) ids.push('folder');
  for (const [id, pattern] of namedApps) if (pattern.test(instructions)) ids.push(id);
  return ids;
}

export function sourceChecks(ids) {
  const providers = ids.map(id => byId.get(id)?.app);
  return { apps: providers.some(app => app && app !== 'microsoft'), microsoft: providers.includes('microsoft'), folder: ids.includes('folder') };
}

const read = operation => Promise.resolve().then(operation).catch(() => null);

// Neither opening the preview nor rechecking it contacts a provider, opens
// the folder, changes the scheduled flag or sends task text to the host.
export async function readSourceStatus(api, { apps, microsoft, folder }, botId, taskId) {
  const [directory, accounts, local] = await Promise.all([
    apps && read(() => api.connections.apps.status()),
    microsoft && read(() => api.connections.status()),
    read(() => api.bots.taskSources(botId, taskId, folder)),
  ]);
  return { directory, microsoft: accounts?.microsoft ?? null, local };
}

const setup = detail => ({ status: 'Needs setup', detail });
const now = detail => ({ status: 'Available now', detail });
const scheduled = detail => ({ status: 'Available on schedule', detail });

function accountStatus(source, owner, { directory, microsoft }) {
  if (source.app === 'microsoft') {
    const { name, warning, missing } = briefingAccount(microsoft, [[source.resource, source.label]]);
    if (!microsoft?.signedIn || microsoft.problem) return setup(warning || 'Check your Microsoft 365 sign-in.');
    if (!microsoft.account?.permissions?.length) return setup('Check read permissions for Microsoft 365.');
    if (warning) return !missing && microsoft.saved === false ? now(name + ' · ' + warning) : setup(name + ' · ' + warning);
    if (microsoft.saved !== true) return now(name + ' · Check saved access for scheduled runs.');
    if (microsoft.refreshError) return setup('Check your Microsoft 365 connection.');
    return scheduled(name);
  }
  const app = directory?.apps?.find(entry => entry.id === source.app);
  if (!app) return setup('Account status unavailable.');
  const account = app.connection;
  const name = APP_INFO[source.app].name;
  if (!account || account.removing) return setup('Connect ' + name + '.');
  if (account.botIds != null && !account.botIds.includes(owner.id)) return setup(owner.name + ' doesn’t have access to this account.');
  if (app.problem || directory.pending?.app === app.id) return setup('Check the connection to ' + name + '.');
  if (source.scope && !account.granted?.includes(source.scope)) {
    return setup(googleBriefingAccount(account, [source.scope]).warning + '.');
  }
  const label = account.account || name;
  if (account.session) return now(label + ' · This connection ends when Gizmo closes. Scheduled reads need a saved account.');
  if (account.scheduled !== true) return now(label + ' · Chat only. Scheduled reads are off.');
  return scheduled(label);
}

function browserStatus(owner, scheduler) {
  const profile = owner.id !== MAIN_BOT && owner.computer?.ownBrowser
    ? owner.name + '’s own browser profile has separate website sign-ins.'
    : 'Uses Gizmo’s shared browser profile and website sign-ins.';
  if (scheduler?.running && !scheduler.here && ['terminal', 'background'].includes(scheduler.role)) {
    const host = scheduler.role === 'terminal' ? 'The terminal' : 'The background scheduler';
    return setup(host + ' has no browser. Run with the desktop app open. ' + profile);
  }
  const detail = profile + ' The desktop app must be running. Website sign-ins aren’t checked.';
  return scheduler?.running && (scheduler.here || scheduler.role === 'desktop') ? scheduled(detail) : now(detail);
}

export function sourceStatus(id, { owner, scheduler, status }) {
  const source = byId.get(id);
  if (!source || !status?.local) return setup('Couldn’t check the task’s owner or permissions.');
  const { limits, folder, unavailable } = status.local;
  const tools = id === 'folder' ? ['read_file'] : id === 'browser' ? ['browser']
    : source.app === 'microsoft' ? ['graph_request'] : ['apps_list', 'app_read'];
  if (tools.some(tool => limits[tool] === 'deny')) return setup('A rule blocks access. Check Permissions.');
  let result;
  if (id === 'folder') result = unavailable || !folder ? setup('Restore or reconnect the working folder.' + (folder ? ' ' + folder : '')) : scheduled(folder);
  else if (id === 'browser') result = browserStatus(owner, scheduler);
  else result = accountStatus(source, owner, status);
  if (result.status !== 'Needs setup') {
    if (tools.some(tool => limits[tool] === 'ask')) return now('Requires approval. Scheduled runs can’t ask you.');
    if (scheduler?.runsDisabled || scheduler?.enabled === false || scheduler?.blocked) return now('Scheduled runs are disabled or blocked.');
  }
  return result;
}

// Turning on a briefing needs every source ready for this bot's scheduled
// run. Setup in Tasks and the host's final check both decide it here.
export function briefingReview(source, context) {
  const { directory, microsoft } = context.status;
  const connection = source === 'google' ? directory?.apps?.find(app => app.id === 'google')?.connection ?? null : microsoft;
  const account = briefingSetup(source, connection);
  if (account.warning) return account;
  const missing = BRIEF_SOURCES[source].map(id => sourceStatus(id, context)).find(({ status }) => status !== 'Available on schedule');
  return missing ? { name: account.name, warning: missing.detail } : account;
}

export const sourceApp = id => byId.get(id)?.app;
