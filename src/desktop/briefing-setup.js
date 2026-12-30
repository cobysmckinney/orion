// Shared by the offline preview, the account status shown in Tasks and
// the final host check. This module never opens a connection.
import { GOOGLE_SCOPES } from '../apps/directory.js';
import { MORNING_BRIEFING } from '../daily-brief.js';
import { lacksPermission, requiredPermission } from '../graph/permissions.js';

export const MORNING_SKILL = Object.freeze({
  name: MORNING_BRIEFING,
  description: 'Prepare a read-only morning briefing from the selected calendar and recent mail.',
  body: [
    'Use only the selected account. Check today’s calendar and recent mail, including sent replies.',
    'Match changed meetings and follow-ups to the latest message. Skip cancellations and resolved requests.',
    'Lead with decisions, meeting preparation and overdue commitments. Link to sources and say what you could not check.',
    'Keep suggested replies in the report. Never send messages, save mailbox drafts or change events.',
  ].join('\n\n'),
});

// A status read never starts a sign-in. A temporary sign-in belongs to the
// desktop process and cannot be used by the scheduled task's process.
export function briefingAccount(microsoft, required = [['messages', 'mail'], ['calendarView', 'calendar']]) {
  if (microsoft === undefined) return { name: 'Checking Microsoft 365…' };
  if (!microsoft) return { name: 'Account status unavailable', warning: 'Check your connection' };
  const { username, name, permissions } = microsoft.account ?? {};
  const label = username || name || (microsoft.signedIn ? 'Signed in' : 'Not signed in');
  if (!microsoft.signedIn) return { name: label, warning: microsoft.problem ? 'Sign in again' : 'Sign in to Microsoft 365' };
  const missing = required
    .filter(([resource]) => lacksPermission(permissions, requiredPermission({ segments: ['me', resource], effect: 'read' })))
    .map(([, label]) => label);
  if (missing.length) return { name: label, warning: 'Allow read access to ' + missing.join(' and '), missing: true };
  if (microsoft.saved === false) return { name: label, warning: 'This sign-in is temporary. Check saved access for scheduled runs' };
  return { name: label };
}

export function googleBriefingAccount(connection, required = ['gmail', 'calendar']) {
  if (connection === undefined) return { name: 'Checking Google Workspace…' };
  if (!connection || connection.removing) return { name: 'Not connected', warning: 'Connect Google Workspace' };
  const name = connection.account || 'Google Workspace';
  const missing = GOOGLE_SCOPES.filter(({ id }) => required.includes(id) && !connection.granted?.includes(id));
  if (missing.length) return { name, warning: 'Reconnect and select ' + missing.map(scope => scope.name).join(' and ') };
  if (connection.session) return { name, warning: 'Reconnect with “Remember on this computer” and “Allow scheduled reads”' };
  return { name, ...(!connection.scheduled && { warning: 'Allow scheduled reads for Google Workspace' }) };
}

// Unlike a preview of an ordinary daily brief (which can be partial),
// activating a starter needs affirmative evidence for both reads. The
// account identity is compared in memory only. Never store it in a task.
export function briefingSetup(source, connection) {
  const google = source === 'google';
  const account = google ? googleBriefingAccount(connection) : source === 'microsoft'
    ? briefingAccount(connection) : { name: 'Unsupported source', warning: 'Check the saved account' };
  if (connection === undefined || account.warning) return account;
  const { username, tenant, cloud, signedInAt, permissions } = connection.account ?? {};
  if (google ? !connection.account || connection.scheduled !== true :
      !username || !Array.isArray(permissions) || !permissions.length || connection.saved !== true || connection.problem) {
    return { ...account, warning: 'Verify saved mail and calendar access' };
  }
  return { ...account, identity: JSON.stringify(google ? [source, connection.account, connection.checkedAt]
    : [source, username, tenant, cloud, signedInAt]) };
}
