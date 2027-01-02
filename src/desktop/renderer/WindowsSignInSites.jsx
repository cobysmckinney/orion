import React, { useState } from 'react';
import { Button, FormError, useLoader } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { signInHost, SIGN_IN_HOST_HELP } from '../../browser/sign-in-host.js';

// The Browser panel's options: the sites that may use the Windows account.
// view: signInHostsView() from main, null while it loads.
export function SignInSites({ view, saving = false, error = '', onAdd, onRemove }) {
  const [host, setHost] = useState('');
  const [problem, setProblem] = useState('');
  if (!view?.available) return null;
  const add = async event => {
    event.preventDefault();
    if (!signInHost(host)) { setProblem(SIGN_IN_HOST_HELP); return; }
    setProblem('');
    if (await onAdd(host)) setHost('');
  };
  return <section className="windows-sign-in vstack" aria-labelledby="windows-sign-in-title">
    <h3 id="windows-sign-in-title">Windows sign-in</h3>
    <p>{view.managed ? 'Your administrator chooses the sites that sign you in with your Windows account.'
      : 'These sites sign you in with your Windows account without asking, for every bot. Add only sites your organization runs.'}</p>
    {view.hosts.length > 0 ? <ul className="vstack" aria-label="Sites for Windows sign-in">
      {view.hosts.map(name => <li key={name} className="hstack"><span>{name}</span>
        {!view.managed && <Button variant="text" small disabled={saving} aria-label={`Remove ${name}`} onClick={() => onRemove(name)}>Remove</Button>}
      </li>)}
    </ul> : <p>No sites.</p>}
    {!view.managed && <form className="wrap-row" onSubmit={add}>
      <input type="text" aria-label="Host name" placeholder="portal.example.com" maxLength={253} value={host} spellCheck={false} autoCapitalize="none"
        aria-describedby={problem || error ? 'windows-sign-in-error' : undefined} onChange={event => { setHost(event.target.value); setProblem(''); }} />
      <Button type="submit" variant="outline" small disabled={saving || !host.trim()}>Add site</Button>
    </form>}
    <div id="windows-sign-in-error"><FormError>{problem || error}</FormError></div>
  </section>;
}

export function WindowsSignInSites({ load, add, remove }) {
  const request = useLoader(load);
  const { run, saving, error } = useSubmission(async (save, host) => request.setData(await save(host)));
  const change = save => async host => {
    let saved = false;
    await run(async value => { const view = await save(value); saved = true; return view; }, host);
    return saved;
  };
  return <SignInSites view={request.data} saving={saving} error={error || request.error} onAdd={change(add)} onRemove={change(remove)} />;
}
