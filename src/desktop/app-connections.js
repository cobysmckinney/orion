// The user can bind a Tanium host and key together at sign-in. No read can
// override that address or choose an OAuth client. Only metadata returns over IPC.
import { open } from 'node:fs/promises';
import { AppProblem, appProblem } from '../apps/request.js';

const invalid = () => new AppProblem('Invalid app connection request.', 'invalid');

export async function readGoogleClient(path) {
  const file = await open(path, 'r');
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size < 2 || stats.size > 64 * 1024) throw invalid();
    const buffer = Buffer.alloc(stats.size);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stats.size) throw invalid();
    return buffer.toString('utf8');
  } finally { await file.close(); }
}

export function createAppConnections({ service, googleScopes, googleSignIn, chooseClient, openExternal }) {
  let pending = null;
  const problems = new Map();
  const scopes = googleScopes.map(({ id, name, description }) => ({ id, name, description }));
  const view = () => {
    const { apps, storage } = service.directory();
    return { apps: apps.map(app => ({ ...app, problem: problems.get(app.id) ?? null })),
      storage, googleScopes: scopes, taniumCac: process.platform === 'win32',
      pending: pending ? { app: pending.id, phase: pending.phase } : null };
  };
  const check = id => {
    if (pending) throw new AppProblem('Finish or cancel the current connection first.');
    if (!service.directory().apps.some(app => app.id === id)) throw invalid();
  };

  // Return the waiting state immediately. A sign-in survives changing the
  // settings tab. Cancel remains effective until the secure save commits.
  function start(id, phase, work) {
    check(id);
    const controller = new AbortController();
    const { signal } = controller;
    pending = { id, phase, controller };
    problems.delete(id);
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work(signal);
    }).catch(error => {
      if (!signal.aborted) problems.set(id, appProblem(error).message);
    }).finally(() => { pending = null; });
    return view();
  }

  function token(id, value, remember, scheduled) {
    if (id === 'google' || id === 'tanium' || typeof value !== 'string') throw invalid();
    return start(id, 'checking', signal => service.connect(id, value.trim(), { remember, scheduled, signal }));
  }

  function tanium(host, accessToken, remember, scheduled, api = 'gateway', c2c = false) {
    if (typeof host !== 'string' || typeof accessToken !== 'string' || !['gateway', 'gateway-cac', 'server'].includes(api)) throw invalid();
    return start('tanium', api === 'gateway-cac' ? 'certificate' : 'checking', signal => service.connect('tanium',
      { host, api, c2c, accessToken: accessToken.trim() }, { remember, scheduled, signal }));
  }

  function google(selected, remember, scheduled) {
    if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
        !selected.every(item => scopes.some(scope => item === scope.id))) throw invalid();
    return start('google', 'signing-in', async signal => {
      const clientJson = await chooseClient();
      signal.throwIfAborted();
      if (!clientJson) return;
      let credential;
      try {
        credential = await googleSignIn({ clientJson, scopes: selected, openExternal, signal });
      } catch (error) {
        if (error instanceof AppProblem) throw error;
        throw new AppProblem('Google sign-in didn’t finish. Check your desktop client file, enabled APIs and consent settings.');
      }
      signal.throwIfAborted();
      await service.connect('google', credential, { remember, scheduled, signal });
    });
  }

  async function update(id, action) {
    check(id);
    problems.delete(id);
    pending = { id, phase: 'saving' };
    try { await action(); }
    catch (error) { problems.set(id, appProblem(error).message); }
    finally { pending = null; }
    return view();
  }

  const cancel = () => {
    pending?.controller?.abort();
    return view();
  };
  return {
    view, token, google, tanium, cancel,
    refresh: id => start(id, 'checking', signal => service.check(id, signal)),
    disconnect: id => update(id, () => service.disconnect(id)),
    allowScheduled: (id, allowed) => update(id, () => service.allowScheduled(id, allowed)),
    dispose: () => pending?.controller?.abort(),
  };
}
