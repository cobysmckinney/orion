import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { LogoMark } from './Logo.jsx';
import { Button, FormError, CopyButton } from './ui.jsx';
import { ProviderEditor } from './ProvidersSettings.jsx';
import { findPreset, isOtherService, OTHER_PRESET } from '../../provider-presets.js';
import { FIRST_RUN_SERVICES, BLANK_CONNECTION, NO_KEY_REQUEST, connectionDraft, setupConnection } from './first-run-view.js';

const api = window.orion;

// First run in three screens (#755, board M5): what Gizmo is, connecting a
// model, and getting started. It takes the whole window until setup is
// done; "Set up in Settings instead" leaves it for the full provider form
// (Settings, Models), the path earlier releases had. Microsoft 365 and
// browser sign-ins are not part of it: they are offered when first needed.

// The screen's heading takes the keyboard when the screen changes, so a
// screen reader starts at the top of the new one.
function Heading({ children }) {
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <h1 id="first-run-title" ref={heading} tabIndex={-1}>{children}</h1>;
}

function WelcomeScreen({ onNext, onImport }) {
  return <>
    <Heading>Welcome to Gizmo</Heading>
    <p className="first-run-lead">Research a question, prepare a document or handle a task on the web.</p>
    <ul className="first-run-list">
      <li><Icon name="folder" />Attach files or choose a folder to work in.</li>
      <li><Icon name="globe" />Watch Gizmo browse and take over at any time.</li>
      <li><Icon name="shield" />Gizmo handles routine changes and asks before sensitive actions.</li>
    </ul>
    <div className="first-run-actions">
      <Button id="first-run-start" variant="primary" onClick={onNext}>Get started</Button>
      <Button id="first-run-import" onClick={onImport}>Import setup</Button>
    </div>
  </>;
}

// Continue saves the provider with what the check found
// (tool mode, system messages; #791) and makes it the default. savedId: the
// provider an earlier Continue saved (null: none yet), and onSaved(id) when
// one is: Back and Continue again edit it instead of adding a second one.
// FirstRun keeps it and the non-secret fields when leaving this screen.
function ConnectScreen({ initial, shortcut, claudeCode, savedId, onSaved, onConnected, onLeave, onSettings }) {
  const save = async fields => {
    if (savedId) fields.id = savedId;
    const saved = await api.saveProvider(fields);
    const provider = savedId ? saved.providers.find(entry => entry.id === savedId) : saved.providers.at(-1);
    if (!provider) throw new Error('The provider was not saved. Try again.');
    onSaved(provider.id);
    onConnected(await api.useModel(provider.id, fields.model));
  };
  const actions = (values, needsKey) => <>
    <Button id="first-run-back" onClick={() => onLeave(shortcut ? 'no-key' : 'welcome', shortcut && !needsKey ? null : values)}>Back</Button>
    {!shortcut && <Button id={needsKey ? 'first-run-no-key' : 'first-run-options'} variant="text" onClick={() => onLeave('no-key', values)}>
      {needsKey ? "I don't have a key" : 'Other setup options'}
    </Button>}
    <p className="first-run-foot"><Button id="first-run-settings" variant="text" small onClick={onSettings}>Set up in Settings instead</Button></p>
  </>;
  return <ProviderEditor useAfterSave claudeCode={claudeCode} setup={{
    initial: setupConnection(shortcut || initial.service, initial), heading: <Heading>Connect a model</Heading>, save, actions,
  }} />;
}

// Show possible routes, without probing a client or server until chosen.
function NoKeyScreen({ onBack, onChoose, manual }) {
  const buttons = services => <div className="wrap-row">
    {services.map(({ id, name }) => <Button key={id} id={`first-run-${id}`} onClick={() => onChoose(id)}>{name}</Button>)}
  </div>;
  return <>
    <Heading>Ways to connect</Heading>
    <section className="first-run-option">
      <h2>Use an existing sign-in</h2>
      <p>Choose a client if you’ve installed it and signed in on this computer.</p>
      {buttons(FIRST_RUN_SERVICES.filter(service => service.kind !== 'api'))}
    </section>
    <section className="first-run-option">
      <h2>Connect a local server</h2>
      <p>Start the server and load a model on this computer first.</p>
      {buttons(FIRST_RUN_SERVICES.filter(service => findPreset(service.id)?.keyless))}
    </section>
    <section className="first-run-option">
      <h2>Request access</h2>
      <p>Ask whoever runs your service for the address, key and model to use.</p>
      <div className="wrap-row">
        <CopyButton text={NO_KEY_REQUEST} label="Copy request" className="outline-button first-run-copy-button" />
        <details>
          <summary>Read request</summary>
          <pre id="first-run-request" className="first-run-copy">{NO_KEY_REQUEST}</pre>
        </details>
      </div>
    </section>
    <div className="first-run-actions">
      <Button id="first-run-back" onClick={onBack}>Back</Button>
      <Button id="first-run-manual" variant="text" onClick={() => onChoose(manual)}>Enter a server manually</Button>
    </div>
  </>;
}

function ReadyScreen({ onFinish }) {
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState('');
  const finish = async () => {
    setFinishing(true); setError('');
    try { await onFinish(); } catch (problem) { setError(problem.message); setFinishing(false); }
  };
  return <>
    <Heading>Ready to start</Heading>
    <p className="first-run-lead">Gizmo works on its own and asks before sensitive actions.</p>
    <FormError>{error}</FormError>
    <div className="first-run-actions">
      <Button id="first-run-finish" variant="primary" disabled={finishing} onClick={finish}>{finishing ? 'Starting…' : 'Start using Gizmo'}</Button>
    </div>
  </>;
}

// providers: the providers view (its claudeCode says whether Claude Code is
// installed). onProvidersChanged(view) after Connect saved one; onFinish()
// ends setup (a promise; its failure is shown); onUseSettings leaves for
// the selected Settings tab.
export function FirstRun({ providers, onProvidersChanged, onFinish, onUseSettings }) {
  const [screen, setScreen] = useState('welcome');
  const step = screen === 'welcome' ? 1 : screen === 'ready' ? 3 : 2;
  const [savedId, setSavedId] = useState(null);
  const [draft, setDraft] = useState(BLANK_CONNECTION);
  const [shortcut, setShortcut] = useState('');
  const leave = (next, values) => {
    // Back from a local connection returns to the choices without overwriting
    // the original managed server's address and model.
    if (values) setDraft(connectionDraft(values));
    setShortcut('');
    setScreen(next);
  };
  const connect = service => { setShortcut(service); setScreen('connect'); };
  const connected = view => { onProvidersChanged(view); setScreen('ready'); };
  return <main className="first-run" aria-labelledby="first-run-title" data-screen={screen}>
    <div className="first-run-card">
      <div className="first-run-steps spread subtext"><LogoMark size={36} />Step {step} of 3</div>
      {screen === 'welcome' && <WelcomeScreen onNext={() => setScreen('connect')} onImport={() => onUseSettings('system')} />}
      {screen === 'connect' && <ConnectScreen initial={draft} shortcut={shortcut} claudeCode={providers?.claudeCode} savedId={savedId} onSaved={setSavedId} onConnected={connected}
        onLeave={leave} onSettings={() => onUseSettings('models')} />}
      {screen === 'no-key' && <NoKeyScreen onBack={() => connect('')} onChoose={connect}
        manual={isOtherService(draft.service) ? draft.service : OTHER_PRESET} />}
      {screen === 'ready' && <ReadyScreen onFinish={onFinish} />}
    </div>
  </main>;
}
