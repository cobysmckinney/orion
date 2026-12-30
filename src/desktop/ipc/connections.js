// window.orion.connections: Settings, Accounts, the Microsoft 365
// sign-in. signIn starts it and resolves at once; poll status() while its
// phase is 'signing-in'. Every method resolves the same view. Main
// re-validates the options.
//
// connections.github: the user's own GitHub CLI (gh) and the accounts it is
// signed in to (src/github/accounts.js). The same shape: signIn starts gh's
// web sign-in and resolves at once; poll status() while it waits. No token
// ever crosses the bridge.
import { MAX_BOTS } from '../../bot-tasks.js';
import { arg, methodsFor, v } from './declare.js';

const connections = methodsFor('connections');
const appId = arg('app', v.string({ min: 1, max: 26, nonBlank: true }));
const access = [arg('remember', v.boolean()), arg('scheduled', v.boolean())];
const botIds = v.nullOr(v.botInvites(MAX_BOTS + 1));
const selection = arg('botIds', botIds, { optional: true });
const appView = '`connections.apps.status()` result';

export default [
  connections('apps.status', 'apps-status', {
    returns: '`{ apps, bots, tasks, storage, googleScopes, taniumCac, pending }`',
    notes: 'Local app directory, account labels and bot access. A null botIds includes future bots. Poll until pending is null. No tokens or client credentials.',
  }),
  connections('apps.connect', 'apps-connect', {
    params: [appId, arg('token', v.string({ min: 6, max: 8192, nonBlank: true })), ...access, selection],
    invalid: 'Invalid app connection.', returns: appView,
    notes: 'Checks the supplied token with a built-in app before saving. Scheduled reads require secure storage.',
  }),
  connections('apps.google', 'apps-google', {
    params: [arg('scopes', v.appScopes()), ...access, selection], invalid: 'Invalid Google access request.', returns: appView,
    notes: 'Starts the main-process client file chooser and Google consent for the selected app IDs.',
  }),
  connections('apps.tanium', 'apps-tanium', {
    params: [arg('host', v.string({ min: 4, max: 320, nonBlank: true })), arg('key', v.string({ min: 6, max: 8192, nonBlank: true })),
      ...access, arg('api', v.oneOf('gateway', 'gateway-cac', 'server'), { optional: true }),
      arg('c2c', v.boolean(), { optional: true }), selection],
    invalid: 'Invalid Tanium connection.', returns: appView,
    notes: 'Verifies Gateway (default), Gateway with a Windows CAC (session only, optional cached C2C counts), or Server REST. The API and HTTPS host are fixed at sign-in. No key, hostname or certificate details return to the renderer.',
  }),
  connections('apps.cancel', 'apps-cancel', { returns: appView, notes: 'Cancels a sign-in or a connection check.' }),
  connections('apps.refresh', 'apps-refresh', { params: [appId], invalid: 'Invalid app.', returns: appView, notes: 'Checks the saved sign-in.' }),
  connections('apps.disconnect', 'apps-disconnect', { params: [appId], invalid: 'Invalid app.', returns: appView, notes: 'Removes access locally.' }),
  connections('apps.botAccess', 'apps-bot-access', {
    params: [appId, arg('botIds', botIds), arg('revision', v.string({ min: 64, max: 64 }))],
    invalid: 'Invalid bot access.', returns: appView,
    notes: 'Save all bots (null) or a nonempty selection after reviewing this account, its bots and scheduled tasks. Main validates the revision and owner identities.',
  }),
  connections('apps.scheduled', 'apps-scheduled', {
    params: [appId, arg('allow', v.boolean())], invalid: 'Invalid app access.', returns: appView, notes: 'Allows or stops scheduled reads of a saved account.',
  }),
  connections('status', 'connections', {
    returns: '`{ microsoft }`',
    notes: 'See the view below. Poll it (the page uses 700 ms) while `phase` is not `idle`.',
  }),
  connections('signIn', 'connection-sign-in', {
    params: [arg('options', v.signIn(), { default: {} })],
    invalid: 'Invalid sign-in request.',
    returns: '`status()` result',
    notes: '`{ cloud: \'Global\'\\|\'USGov\'\\|\'USGovDedicated\', tenant?, method?: \'browser\'\\|\'device_code\', grantedOnly? }`; the previous identifier for the dedicated cloud is also accepted. Starts the sign-in and resolves at once with `phase: \'signing-in\'`. The client id and permissions are never taken from the renderer.',
    signature: 'signIn(options)',
  }),
  connections('cancelSignIn', 'connection-cancel', {
    returns: '`status()` result',
    notes: 'Ends a sign-in started here. One started by `graph_sign_in` in a chat belongs to that chat.',
  }),
  connections('signOut', 'connection-sign-out', {
    returns: '`status()` result',
    notes: 'Removes the sign-in from this computer.',
  }),
  connections('refresh', 'connection-refresh', {
    returns: '`status()` result',
    notes: '"Check now": renews the sign-in at once.',
  }),
  connections('github.status', 'github-accounts', {
    returns: '`{ installed, accounts, problem, phase, code, url, error }`',
    notes: '`accounts`: `[{ host, login, active, ok, source, protocol, scopes, problem }]`, as gh reports them. Runs `gh auth status`; while `phase` is `signing-in` it returns the waiting sign-in without asking gh again.',
  }),
  connections('github.signIn', 'github-sign-in', {
    returns: '`github.status()` result',
    notes: 'Starts `gh auth login --web` for github.com and resolves at once with `phase: \'signing-in\'` and, once gh prints them, the one-time `code` and the `url` to enter it at.',
  }),
  connections('github.cancelSignIn', 'github-cancel', {
    returns: '`github.status()` result',
    notes: 'Stops a waiting GitHub sign-in.',
  }),
  connections('github.switchAccount', 'github-switch', {
    params: [arg('host', v.string({ min: 1, max: 253 })), arg('login', v.string({ min: 1, max: 39 }))],
    invalid: 'Invalid GitHub account.',
    returns: '`github.status()` result',
    notes: 'Makes an account gh is already signed in to the active one for its host (`gh auth switch`). Main checks the host and login again.',
  }),
  connections('github.signOut', 'github-sign-out', {
    params: [arg('host', v.string({ min: 1, max: 253 })), arg('login', v.string({ min: 1, max: 39 }))],
    invalid: 'Invalid GitHub account.',
    returns: '`github.status()` result',
    notes: 'Removes gh\'s sign-in for that account on this computer (`gh auth logout`); the account on GitHub is untouched.',
  }),
];
