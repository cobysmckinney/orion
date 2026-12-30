import React, { useEffect, useRef, useState } from 'react';
import { Button, FormError, SearchField, Toggle, useLoader, useOfferedFilter, usePoll, Select } from './ui.jsx';
import { LoadError } from './LoadError.jsx';
import { Icon } from './Icons.jsx';
import { AccountActions, AccountBots, AccountImpact, ManageBots } from './AccountBots.jsx';
import { AppMark } from './AppMarks.jsx';
import { DirectoryPicker } from './DirectoryPicker.jsx';
import { useSubmission } from './EditorForm.jsx';
import { matchingApps, setupChoices, sortedApps } from './app-directory.js';

const api = window.orion;

// The choices of each app's last try, by app id, until it is connected. A
// check replaces the form and goes on if the user leaves this page, so they
// can't live in either. They hold no token, host or account name.
const triedChoices = new Map();

function GooglePermissions({ scopes, selected, onChange }) {
  return <fieldset className="app-permissions">
    <legend>What may Gizmo read?</legend>
    {scopes.map(scope => <label key={scope.id}>
      <input type="checkbox" checked={selected.includes(scope.id)} onChange={event =>
        onChange(event.target.checked ? [...selected, scope.id] : selected.filter(id => id !== scope.id))} />
      <span>{scope.name}<small>{scope.description}</small></span>
    </label>)}
  </fieldset>;
}

// The token only lives in the password input until submission. Never put
// it in React state, preferences, error text, a task or the chat draft.
function ConnectApp({ app, directory, run, busy, onError }) {
  const token = useRef(null);
  const host = useRef(null);
  const [choices, setChoices] = useState(() => triedChoices.get(app.id));
  const { api: taniumApi, c2c, selected, remember, scheduled, botIds } = setupChoices(app, directory, choices);
  const choose = change => setChoices(current => ({ ...current, ...change }));
  const google = app.id === 'google';
  const tanium = app.id === 'tanium';
  const cac = tanium && taniumApi === 'gateway-cac';
  function chooseTaniumApi(event) {
    const { value } = event.target;
    choose({ api: value, c2c: false, ...(value === 'gateway-cac' && { remember: false, scheduled: false }) });
  }
  function connect(event) {
    event.preventDefault();
    if (busy || botIds?.length === 0) return;
    triedChoices.set(app.id, choices);
    if (google) return run(() => api.connections.apps.google(selected, remember, scheduled, botIds));
    const value = token.current.value.trim();
    token.current.value = '';
    if (tanium) {
      const address = host.current.value.trim();
      host.current.value = '';
      return run(() => api.connections.apps.tanium(address, value, remember, scheduled, taniumApi, c2c, botIds));
    }
    run(() => api.connections.apps.connect(app.id, value, remember, scheduled, botIds));
  }
  return <form className="app-setup" onSubmit={connect} autoComplete="off">
    <div>
      <p>{app.setup}</p>
      <Button small variant="text" icon="external" onClick={() => api.openExternal(app.help).catch(onError)}>
        {google ? 'Set up a Google desktop client' : tanium ? 'Tanium API token setup' : 'Get a token for ' + app.name}
      </Button>
    </div>
    {tanium && <>
      <label className="app-secret">Tanium API
        <Select value={taniumApi} onChange={chooseTaniumApi}>
          <option value="gateway">Tanium Gateway (GraphQL)</option>
          <option value="gateway-cac" disabled={!directory.taniumCac}>Tanium Gateway (Windows CAC)</option>
          <option value="server">Tanium Server (REST)</option>
        </Select>
        <small>{cac
          ? 'Insert your CAC. Choose your authentication certificate in Windows and enter your PIN only if Windows asks.'
          : taniumApi === 'server'
          ? 'Summarize an existing question by ID without Gateway. Patch deployments and saved reports require Gateway.'
          : 'Read patch deployments and saved reports. If your site needs a client certificate, choose Windows CAC.'}</small>
      </label>
      <label className="app-secret">Tanium API host
        <input ref={host} type="text" autoComplete="off" spellCheck={false} autoCapitalize="none" minLength={4} maxLength={320}
          placeholder="e.g. tanium.example.org" required />
        <small>Enter the approved hostname only. Gizmo sends the key there over HTTPS.</small>
      </label>
    </>}
    {google
      ? <GooglePermissions scopes={directory.googleScopes} selected={selected} onChange={value => choose({ selected: value })} />
      : <label className="app-secret">{tanium ? 'API key' : 'Access token'}
        <input ref={token} type="password" autoComplete="off" spellCheck={false} minLength={6} maxLength={8192} required />
      </label>}
    {cac
      ? <>
        <Toggle label="Allow cached C2C compliance counts" checked={c2c} onChange={value => choose({ c2c: value })}
          description="Summarize up to 25 endpoints per request. No live scan or device details." />
        <p className="subtext">The token and certificate choice last until you disconnect or close Gizmo. Scheduled reads are off.</p>
      </>
      : directory.storage
      ? <Toggle label="Remember on this computer" description={'Stored ' + directory.storage + '.'}
          checked={remember} onChange={value => choose({ remember: value, ...(!value && { scheduled: false }) })} />
      : <p className="subtext">Secure storage is unavailable. This connection ends when you close Gizmo.</p>}
    <AccountBots directory={directory} ids={botIds} onChange={value => choose({ botIds: value })} disabled={busy} />
    {!cac && remember && <Toggle label="Allow scheduled reads" description="Let the chosen bots read this account when you’re away."
      checked={scheduled} onChange={value => choose({ scheduled: value })} />}
    {remember && scheduled && <AccountImpact directory={directory} app={app} before={[]} after={botIds} />}
    <p className="subtext">The chosen bots can read this account in chat. Results go to your model provider.</p>
    <div>
      <Button type="submit" variant="primary" disabled={busy || botIds?.length === 0 || (google && !selected.length)}>
        {google ? 'Choose client file and sign in' : cac ? 'Choose certificate and connect' : 'Check and connect'}
      </Button>
    </div>
  </form>;
}

function ManageApp({ app, directory, run, busy }) {
  const { connection } = app;
  const granted = directory.googleScopes.filter(scope => connection.granted.includes(scope.id)).map(scope => scope.name);
  return <div className="app-setup">
    {!connection.removing && <>
      <p>{connection.session ? 'Connected until Gizmo closes.' : 'Saved on this computer.'}
        {' '}Last checked {new Date(connection.checkedAt).toLocaleString()}.</p>
      {granted.length > 0 && <p>Allowed apps · {granted.join(', ')}</p>}
      <ManageBots key={connection.accessRevision} app={app} directory={directory} run={run} busy={busy} />
    </>}
    <AccountActions key={connection.accessRevision} app={app} directory={directory} run={run} busy={busy} />
  </div>;
}

function AppAccess({ app }) {
  return <ul>{app.actions.map(action => <li key={action}>{action}</li>)}</ul>;
}

// The public demo never mounts a credential input, file chooser or sign-in form.
function AppPreview({ app }) {
  if (app.id === 'microsoft') return <p>Sign in with Microsoft. Your organization controls which permissions are available.</p>;
  if (app.id === 'github') return <p>Gizmo uses GitHub CLI on your computer. You can switch accounts and review their permissions.</p>;
  return <div className="connection-options">
    <p>{app.id === 'tanium' ? 'Choose Tanium Server (REST) or Gateway in the desktop app. Gateway also supports a CAC on Windows. Use your approved host and a read-only API token.'
      : app.id === 'google' ? 'Set up a desktop client in Google Cloud, then choose which services Gizmo can read.'
      : 'Read-only access with a token'}</p>
    <AppAccess app={app} />
  </div>;
}

function AppContents({ app, directory, run, busy, onError }) {
  if (directory?.demo) return <AppPreview app={app} />;
  if (app.panel) return <>
    {app.account && <p className="subtext">Shared across all bots. {app.id === 'github'
      ? 'Switching or signing out changes GitHub CLI on this computer for every bot that uses it.'
      : 'Signing out affects every bot and task that uses Microsoft 365.'}
      {directory?.bots?.length > 0 && <> Bots with access include {directory.bots.map(bot => bot.name).join(', ')}.</>}
    </p>}
    {app.panel}
  </>;
  const pending = directory.pending?.app === app.id && directory.pending.phase;
  return <>
    {app.problem && <FormError>{app.problem}</FormError>}
    {pending ? <div className="spread" role="status">
      <span className="inline-row"><span className="spinner" />
        {pending === 'certificate' ? 'Checking access. Look for the Windows certificate or PIN prompt.'
          : pending === 'signing-in' ? 'Finish signing in with Google in your browser.' : pending === 'saving' ? 'Saving…' : 'Checking access…'}
      </span>
      {pending !== 'saving' && <Button small onClick={() => run(() => api.connections.apps.cancel())}>Cancel</Button>}
    </div> : app.connection
      ? <ManageApp app={app} directory={directory} run={run} busy={busy} />
      : <ConnectApp app={app} directory={directory} run={run} busy={busy} onError={onError} />}
    {!app.connection?.removing && (app.id !== 'google' || app.connection) && <details className="connection-options">
      <summary>What Gizmo can read</summary>
      <AppAccess app={app} />
      {app.id === 'tanium' && <p>Device names and raw rows stay out of the results sent to the model.</p>}
    </details>}
  </>;
}

function AppRow({ app, expanded, onSelect, demo, directory, children }) {
  const { id, name, connected, account, problem, waiting } = app;
  const showScope = id === 'slack' || id === 'dropbox';
  const status = waiting ? 'Connecting…' : problem ? 'Check access' : connected ? 'Connected'
    : demo ? '' : 'Set up';
  const ids = app.connection?.botIds;
  const scope = ids == null ? 'All bots' : directory?.bots?.filter(bot => ids.includes(bot.id)).map(bot => bot.name).join(', ') || 'No current bots';
  return <li id={'settings-connection-' + id}>
    <button type="button" className="app-row" aria-expanded={expanded} onClick={onSelect}>
      <AppMark id={id} />
      <span className="app-identity"><strong>{name}</strong>
        {(account || connected) && <small>{account}{connected && <>{account && ' · '}{scope}</>}</small>}
        {(!account || showScope) && <small>{app.description}</small>}
      </span>
      {status && <span className={'app-state' + (problem ? ' app-issue' : connected ? ' app-connected' : '')}>{status}</span>}
      <Icon name="chevron" size={15} />
    </button>
    {expanded && <div className="app-details">{children}</div>}
  </li>;
}

const categoryIcons = {
  Business: 'chart', Communication: 'chat', Data: 'table', Design: 'layout', Development: 'code',
  Engineering: 'network', Files: 'folder', 'Google Workspace': 'apps', Hosting: 'server', Operations: 'sliders',
  Product: 'agents', Productivity: 'clock', Projects: 'pin', Windows: 'monitor', Writing: 'pencil',
};

function CategoryPicker({ categories, connected, appCount, filter, onChoose }) {
  const options = [
    { id: '', name: `All apps (${appCount})`, icon: 'layers' },
    { id: 'connected', name: `Connected (${connected})`, icon: 'pulse' },
    ...categories.map(name => ({ id: name, name, icon: categoryIcons[name] ?? 'folder' })),
  ];
  return <DirectoryPicker kind="category" label="Filter apps" current={options.find(item => item.id === filter)}
    options={options} onChoose={onChoose} renderOption={item => <>
      <Icon name={item.icon} size={17} /><span>{item.name}</span>
    </>} />;
}

export function AppDirectory({ nativeApps, onError, only, initialApp }) {
  const request = useLoader(() => api.connections.apps.status());
  const { data, reload, setData } = request;
  const { saving, run, error } = useSubmission(async action => setData(await action()));
  usePoll(Boolean(data?.pending) && !saving, reload, 600);
  // A later account, even of the same app, starts from the defaults.
  useEffect(() => {
    for (const app of data?.apps ?? []) if (app.connection) triedChoices.delete(app.id);
  }, [data]);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(only ?? initialApp ?? null);
  const searchField = useRef(null);
  const thirdParty = (data?.apps ?? []).map(app => ({
    ...app, account: app.connection?.account, connected: Boolean(app.connection && !app.connection.removing),
    waiting: app.id === data.pending?.app, problem: app.problem || (app.connection?.removing && 'Unlock secure storage to finish disconnecting.'),
  }));
  const apps = sortedApps([...nativeApps, ...thirdParty]);
  const categories = [...new Set(apps.map(app => app.category))].sort();
  const connected = apps.filter(app => app.connected).length;
  const [filter, setFilter] = useOfferedFilter(['connected', ...categories]);
  const visible = matchingApps(apps, filter, search);
  const filterBy = value => { setFilter(value); setOpen(null); };
  const rows = items => <ul className="app-list">{items.map(app =>
    <AppRow key={app.id} app={app} demo={data?.demo} directory={data} expanded={open === app.id} onSelect={() => setOpen(open === app.id ? null : app.id)}>
      <AppContents app={app} directory={data} run={run} onError={onError} busy={saving || Boolean(data?.pending)} />
    </AppRow>)}</ul>;
  if (only) return <div className="app-directory">
    <LoadError request={request} label="account" />
    <FormError>{error}</FormError>
    {!data && !request.error && <p role="status">Loading account…</p>}
    {data && rows(apps.filter(app => app.id === only))}
  </div>;
  return <div id="settings-apps" className="app-directory">
    <div className="app-search wrap-row">
      <SearchField inputRef={searchField} value={search} onChange={value => { setSearch(value); setOpen(null); }} label="Find an app" placeholder="Find an app" />
      <CategoryPicker categories={categories} connected={connected} appCount={apps.length}
        filter={filter} onChoose={filterBy} />
    </div>
    <LoadError request={request} label="apps" />
    <FormError>{error}</FormError>
    {data?.demo && <p className="settings-empty">Browse permissions here. Connect accounts in the desktop app.</p>}
    {data && !visible.length && <p role="status" className="settings-empty">No matching apps.
      <Button small variant="text" onClick={() => { setSearch(''); filterBy(''); searchField.current?.focus(); }}>Show all</Button></p>}
    {rows(visible)}
  </div>;
}
