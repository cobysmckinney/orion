import { covers } from '../../graph/permissions.js';
import { connectionState } from './connections-view.js';

// Search the local catalog. Names, account labels, actions and aliases are
// useful here. A search must never send a query to a third party.
export function matchingApps(apps, filter = '', search = '') {
  const words = search.trim().toLowerCase().split(/\s+/);
  return apps.filter(app => {
    if (filter === 'connected' ? !app.connected : filter && filter !== app.category) return false;
    // A Google connection's actions reflect the grants. Its catalog
    // description lists even the services the user left unchecked.
    const description = app.id === 'google' && app.connection ? '' : app.description;
    const text = [app.name, app.id, app.category, description, app.title, app.summary, app.account, app.aliases,
      ...(app.actions ?? [])].filter(Boolean).join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

const mailSkills = new Set(['mail-digest', 'expense-report']);
export const readsMail = skill => mailSkills.has(skill.name);

// A setup link can explain a possible read. Once connected, only suggest
// the mailbox if this account can actually read the message body.
function appUse(skill, app) {
  if (app.connection?.removing || app.problem) return '';
  if (readsMail(skill)) {
    if (app.id === 'google') {
      if ((app.connection || app.connected) && !app.connection?.granted?.includes('gmail')) return '';
      return 'Gmail · Message text only';
    }
    if (app.id === 'microsoft') {
      if (app.connected && !app.permissions?.some(grant => covers(grant, 'Mail.Read'))) return '';
      return 'Microsoft 365 · Outlook mail';
    }
    if (app.id === 'dropbox') return 'Dropbox · Find receipt names';
  }
  if (app.id === 'slack') return 'Slack · Joined public channels only';
  if (app.id === 'dropbox' || app.id === 'box') return app.name + ' · File names and details';
  return app.name;
}

export function relatedApps(skill, apps) {
  return skill.apps.flatMap(id => {
    const app = apps.find(entry => entry.id === id);
    const label = app && appUse(skill, app);
    return label ? [{ app, label }] : [];
  });
}

const read = operation => Promise.resolve().then(operation).catch(() => null);

// Adds whether one bot can read the connected mailboxes, without their
// names. The state is read from this computer. No provider is contacted.
export async function readMailAccess(api, owner, apps) {
  const [directory, accounts] = await Promise.all([
    read(() => api.connections.apps.status()), read(() => api.connections.status()),
  ]);
  const google = directory?.apps?.find(app => app.id === 'google');
  const { connection } = google ?? {};
  const allowed = connection && (connection.botIds == null || connection.botIds.includes(owner));
  const state = connectionState(accounts?.microsoft);
  const access = {
    google: { problem: Boolean(google?.problem), connected: Boolean(connection),
      ...(connection && { connection: { removing: connection.removing, granted: allowed ? connection.granted : [] } }) },
    microsoft: { problem: state === 'expired', connected: state === 'connected',
      permissions: accounts?.microsoft?.account?.permissions },
  };
  return apps.map(app => ({ ...app, ...access[app.id] }));
}

// What an app's setup form starts with. choices: the user's own from the
// last try (never the token or host), if it was refused or cancelled. They
// apply only as far as they still can: a bot may have been removed since,
// and secure storage locked.
export function setupChoices(app, directory, choices = {}) {
  const { api = 'gateway', c2c = false, selected = [] } = choices;
  const remember = Boolean(directory.storage) && (choices.remember ?? app.id !== 'tanium');
  const known = id => !directory.bots || directory.bots.some(bot => bot.id === id);
  const botIds = choices.botIds === undefined ? app.botIds ?? null : choices.botIds?.filter(known) ?? null;
  return { api, c2c, selected, remember, scheduled: remember && Boolean(choices.scheduled), botIds };
}

export function sortedApps(apps) {
  // Account rows keep their order during a sign-in, so focus stays put.
  const first = ['microsoft', 'google', 'github'];
  const rank = app => first.includes(app.id) ? first.indexOf(app.id) : first.length;
  return [...apps].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
