import React, { useEffect, useRef, useState } from 'react';
import { latestOnly } from './latest-only.js';
import {
  FIRST_RUN_SERVICES, setupConnection, checkFields, saveFields, missingForCheck, modelQueryReady, connectionToolMode,
  checkFailed, checkPassed, KEY_STORAGE_HINT,
} from './first-run-view.js';
import { EditorForm, inputsFor, useFields, useSubmission } from './EditorForm.jsx';
import { Button, FormError, Field, ConfirmButton, Toggle, SettingsGroup, SettingRow, MODE_LABEL, providerOff, offUntilLabel, savedWindow, Select } from './ui.jsx';
import { PALANTIR_HINT, presetConnection, ENVISION_TIMEOUT_SECONDS, ENVISION_ADDED_MODELS, isEnvisionModelName, OFFERED_PRESETS, OTHER_PRESET, formKey, presetModel, findPreset, presetForProvider, hasResource, presetAddress, resourceOf, needsModelCheck,
  serviceMenu, serviceMenuValue, isOtherService, otherService, canQueryModels, sameAddress, editConnection, compatibleBackup } from '../../provider-presets.js';
import { profileView } from '../../model-profiles.js';

const api = window.orion;
const FIRST_PRESET = findPreset(OFFERED_PRESETS[0]);
// How long the form waits after the last change to the address or key
// before it lists the models on its own.
const QUERY_DELAY_MS = 700;
const MANUAL_MODEL = '\u0000manual';
const BLANK = { timeoutSeconds: String(ENVISION_TIMEOUT_SECONDS), envisionModels: [], kind: 'api', service: FIRST_PRESET.id, name: '', apiUrl: FIRST_PRESET.apiUrl, resource: '', apiKey: '', toolMode: '', model: '', contextTokens: '', profile: '' };

// The form's values for a saved provider, or a new one.
function initialValues(provider) {
  if (!provider) return BLANK;
  const model = provider.models[0] ?? '';
  const service = (provider.kind ?? 'api') === 'api' ? presetForProvider(provider) : OTHER_PRESET;
  return { ...BLANK, ...provider, service, resource: resourceOf(findPreset(service), provider.apiUrl),
    apiKey: '', timeoutSeconds: String(provider.timeoutSeconds ?? ENVISION_TIMEOUT_SECONDS), envisionModels: provider.addedModels ?? [], model, contextTokens: windowOf(provider, model), profile: provider.profile ?? '' };
}

function windowOf(provider, model) {
  const tokens = provider?.windows?.[model];
  return Number.isInteger(tokens) ? String(tokens) : '';
}

// An Envision provider's models: the built-in ones, then the names added to
// it. A name is added only once a query with it answers (Gizmo checks it
// again on save unless this check just did).
function EnvisionModels({ preset, values, provider, checking, onChange, onCheck }) {
  const [name, setName] = useState('');
  const [problem, setProblem] = useState('');
  const added = values.envisionModels;
  const add = async () => {
    const typed = name.trim().replace(/ +/g, ' ');
    setProblem('');
    if (!isEnvisionModelName(typed)) { setProblem('Use up to 64 letters and digits, with single spaces, periods, hyphens, underscores or parentheses.'); return; }
    if (preset.models.includes(typed) || added.includes(typed)) { onChange({ model: typed }); setName(''); return; }
    if (added.length >= ENVISION_ADDED_MODELS) { setProblem(`Remove a model first: at most ${ENVISION_ADDED_MODELS} can be added.`); return; }
    const result = await onCheck(typed);
    if (!result || checkFailed(result)) return;
    onChange({ envisionModels: [...added, typed], model: typed, contextTokens: windowOf(provider, typed) }, true);
    setName('');
  };
  const remove = model => onChange({ envisionModels: added.filter(entry => entry !== model), ...(values.model === model ? { model: preset.models[0] } : {}) });
  return <>
    <Select id="provider-model" value={values.model} onChange={event => onChange({ model: event.target.value, contextTokens: windowOf(provider, event.target.value) })}>
      {[...preset.models, ...added].map(model => <option key={model}>{model}</option>)}
    </Select>
    <div className="model-row">
      <input value={name} onChange={event => setName(event.target.value)} placeholder="Another model's exact name" aria-label="Model to add" autoComplete="off" spellCheck={false}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); add(); } }} />
      <Button disabled={checking || !name.trim()} onClick={add}>Add model</Button>
    </div>
    <FormError>{problem}</FormError>
    {added.length > 0 && <div className="envision-models" aria-label="Added models">
      {added.map(model => <span key={model} className="tag">{model}
        <Button variant="text" small aria-label={`Remove ${model}`} onClick={() => remove(model)}>Remove</Button></span>)}
    </div>}
    <small>Text only. Replies arrive all at once. Tools use the text bridge. Gizmo shortens messages to fit the 256 KiB request limit. Sampling settings and output limits do not apply. Add model sends “Reply with OK” to check the name.</small>
  </>;
}

// Setup and Settings check different fields. Both discard replies as soon as
// the connection changes, even if no replacement check has started yet.
// Typing a model filters the current list, so only that edit keeps it.
export function useProviderCheck() {
  const [requests] = useState(latestOnly);
  const [check, setCheck] = useState(null);
  const [models, setModels] = useState(null);
  const resetCheck = field => {
    requests.start();
    setCheck(null);
    if (field !== 'model') setModels(null);
  };
  const testConnection = async (connection, running, missing) => {
    const newest = requests.start();
    if (missing) { setCheck({ error: missing }); return null; }
    setCheck({ running });
    let fields;
    try {
      // Building a typed address can itself fail validation.
      fields = typeof connection === 'function' ? connection() : connection;
      const result = await api.checkProvider(fields);
      if (!newest()) return null;
      const checked = { ...result, model: fields.model, probe: fields.probe };
      setCheck(checked);
      if (result.models?.length) setModels(result.models);
      return checked;
    } catch (problem) {
      if (newest()) setCheck({ error: problem.message, model: fields?.model, probe: fields?.probe });
      return null;
    }
  };
  return { check, checking: Boolean(check?.running), models, setModels, resetCheck, testConnection };
}

// Discovery and model verification are separate. Only a usable model
// gets the success color. The text bridge is a valid tool mode.
export function CheckResult({ check, setup = false, hasKey = true }) {
  if (!check) return null;
  if (check.running) return <p className="check-result" role="status">{check.running}</p>;
  const failed = checkFailed(check);
  const style = failed ? 'form-error ' : checkPassed(check) ? 'form-ok ' : '';
  const prefix = setup ? 'first-run' : 'provider';
  const editKey = hasKey && check.kind === 'authentication';
  const editModel = check.kind === 'model_not_found' || (check.model && check.reachable === true &&
    ['bad_request', 'permission_denied', 'malformed_stream', 'other'].includes(check.kind));
  const field = editModel ? 'model' : editKey ? 'key' : 'service';
  const message = setup && check.kind === 'model_not_found' ? 'This model is unavailable. Choose another.'
    : checkPassed(check) && !check.probe ? 'The model replied.' : check.error || check.message;
  const edit = () => {
    const address = field === 'service' && document.getElementById(`${prefix}-url`);
    const target = address || document.getElementById(`${prefix}-${field}`) || document.getElementById(`${prefix}-service`) || document.getElementById('provider-kind');
    target?.focus();
    if (target?.tagName === 'INPUT') target.select();
  };
  return <>
    <p className={style + 'check-result'} role={failed ? 'alert' : 'status'}>{message}</p>
    {failed && <Button variant="text" small onClick={edit}>{editModel ? 'Change model' : editKey ? 'Edit key' : 'Check service'}</Button>}
  </>;
}

// Lists the models on its own once the connection is complete (ready), and
// again whenever it changes (signature), after a short pause in typing.
// A manual check during that pause takes priority. Otherwise a delayed
// listing would supersede it and discard the manual check's result.
export function useModelQuery(ready, signature, query) {
  const timer = useRef(null);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => {
    if (!ready) return undefined;
    timer.current = setTimeout(query, QUERY_DELAY_MS);
    return cancel;
  }, [ready, signature]);
  return cancel;
}

// The model: a dropdown of the listed models once a query found some, with
// "Enter a model ID" for one the list leaves out; a typed ID otherwise.
// A model that is not in the list (a saved one, say) shows as typed.
//   onPick(model): a model chosen from the list; onChange(text): typing.
export function ModelPicker({ id, models, value, querying, placeholder, required, onPick, onChange }) {
  const [manual, setManual] = useState(false);
  const listed = models?.length ? models : null;
  const typed = value.trim();
  if (listed && !manual && (!typed || listed.includes(typed))) {
    return <Select id={id} value={typed} required={required}
      onChange={event => event.target.value === MANUAL_MODEL ? setManual(true) : onPick(event.target.value)}>
      <option value="">Choose a model ({listed.length} listed)</option>
      {listed.map(model => <option key={model} value={model}>{model}</option>)}
      <option value={MANUAL_MODEL}>Enter a model ID…</option>
    </Select>;
  }
  return <div className="model-row">
    <input id={id} value={value} onChange={event => onChange(event.target.value)} placeholder={querying ? 'Listing the models…' : placeholder}
      autoComplete="off" spellCheck={false} required={required} />
    {listed && <Button variant="text" small onClick={() => { setManual(false); if (!listed.includes(typed)) onChange(''); }}>Choose from the list</Button>}
  </div>;
}

// The service menu, and for "Other" the API format beside it. Both "Other"
// formats are one menu choice (src/provider-presets.js).
// Setup includes local sign-ins. Settings includes a saved service even
// when it is no longer offered for new connections.
export function ServiceChoice({ id, formatId, label, hint, options, service, onChoose }) {
  return <>
    <Field label={label} hint={hint}>
      <Select id={id} value={serviceMenuValue(service)} onChange={event => onChoose(event.target.value)}>
        {options.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </Select>
    </Field>
    {isOtherService(service) && <Field label="API format">
      <Select id={formatId} value={service === OTHER_PRESET ? 'openai' : 'google'} onChange={event => onChoose(otherService(event.target.value))}>
        <option value="openai">OpenAI-compatible (chat completions)</option>
        <option value="google">Google-compatible (Gemini API)</option>
      </Select>
    </Field>}
  </>;
}

// Claude Code is the user's own install (#811): the editor says whether it
// was found and, when not, how to get it.
export function ClaudeCodeNote({ status }) {
  if (status && !status.installed) return <div className="wide" role="status">
    <p className="form-error">{status.problem}</p>
    {status.setupUrl && <Button small onClick={() => api.openExternal(status.setupUrl).catch(() => {})}>How to install Claude Code</Button>}
  </div>;
  return <p className="wide">Sign in to Claude Code{status?.path ? <> ({status.path})</> : null} on this computer. Gizmo checks which models you can use and handles tool actions and permissions.</p>;
}

// Setup and Settings use the same address for the selected service.
// Presets with a fixed server or an Azure resource take no free-form URL.
export function ProviderAddress({ preset, setup, ...input }) {
  const envision = preset?.dialect === 'envision';
  if (preset && !envision && !preset.customAddress) return null;
  const palantir = preset?.id === 'palantir';
  const google = preset?.dialect === 'google';
  const hint = envision ? 'Paste the complete HTTPS address, including the version. Gizmo verifies the address before sending your token.'
    : palantir ? PALANTIR_HINT : google ? 'Google-compatible base URL, without /models. Most end in /v1beta.'
    : 'OpenAI-compatible base URL, without /chat/completions. Most end in /v1.';
  const placeholder = envision ? undefined : palantir ? 'https://foundry.example.com' : google ? 'https://example.com/v1beta' : 'https://example.com/v1';
  const field = <Field label={envision ? 'Envision query URL' : setup ? 'Server address' : 'API endpoint'} hint={hint}>
    <input type="url" {...input} autoComplete="off" spellCheck={false} placeholder={placeholder} required={!setup} />
  </Field>;
  return setup ? field : <div className="wide">{field}</div>;
}

// The ordinary form lists and verifies models automatically. Keep manual
// probes, the full reply to a successful probe and overrides together.
function ProviderTroubleshooting({ prefix, setup, values, preset, input, connection, check, checking, onCheck }) {
  const apiService = values.kind === 'api';
  const envision = preset?.dialect === 'envision';
  const detailed = checkPassed(check) || (setup && check?.kind === 'model_not_found');
  const checkedMode = checkPassed(check) && MODE_LABEL[check.toolMode];
  const profiles = profileView({ kind: values.kind, dialect: preset?.dialect, apiUrl: values.apiUrl, profile: values.profile || null });
  return <details className="wide provider-troubleshooting">
    <summary id={`${prefix}-troubleshooting`}>Troubleshooting</summary>
    <div className="editor-grid">
      <div className="wide check-row wrap-row">
        <Button id={`${prefix}-test`} disabled={checking} onClick={() => onCheck()}>{checking ? 'Checking…' : checkFailed(check) ? 'Check again' : 'Check connection'}</Button>
        {envision && <Button disabled={checking} onClick={() => onCheck(values.model, true)}>Test capabilities</Button>}
      </div>
      {apiService && <small className="wide">{envision
        ? 'Check connection sends “Reply with OK”. Test capabilities sends up to three prompts with a simulated file listing. It reads no files.'
        : 'With a model selected, the check tests tool calls with a simulated file listing. It reads no files.'}</small>}
      {check?.probe ? <div className="wide check-row wrap-row"><CheckResult check={check} /></div>
        : detailed && check.message && <p className="wide check-detail">{check.message}</p>}
      {apiService && !envision && <Field label="Tool mode" hint={checkedMode
        ? `The check suggests ${checkedMode}. A mode you choose here takes priority.`
        : 'Use the check result unless your service requires a specific mode. Later checks keep your saved mode.'}>
        <Select id={`${prefix}-tool-mode`} {...input('toolMode')}>
          <option value="">Use connection check</option>
          <option value="native">Native function calling</option><option value="bridge">Text bridge</option>
        </Select>
      </Field>}
      {!setup && apiService && <>
        {envision && <Field label="Query timeout (seconds)" hint="Allow 1 to 300 seconds for a complete reply. A shorter global request timeout still applies.">
          <input type="number" min="1" max="300" required {...connection('timeoutSeconds')} />
        </Field>}
        <Field label="Context window" hint={envision ? 'Tokens this model takes. Blank: Envision’s 256 KiB request limit decides.' : 'Tokens this model takes. Blank: what the server reports, else 32,000 assumed.'}>
          <input inputMode="numeric" {...input('contextTokens')} placeholder="Detected" aria-label="Context window in tokens" />
        </Field>
        {!envision && <Field label="Model profile" hint={`${profiles.description} It decides how Gizmo lays out requests for this provider.`}>
          <Select id="provider-profile" {...input('profile')}>
            <option value="">Detected: {profiles.detectedLabel}</option>
            {profiles.choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </Select>
        </Field>}
      </>}
    </div>
  </details>;
}

// One connection form for Setup and Settings. Setup supplies the initial
// service, navigation and save-and-activate step. Settings can also edit
// saved credentials, model profiles and advanced connection options.
export function ProviderEditor({ provider, onSaved, onCancel, useAfterSave, claudeCode, setup }) {
  const { values, setValues, change, input } = useFields(() => setup ? { ...BLANK, ...setup.initial } : initialValues(provider));
  const prefix = setup ? 'first-run' : 'provider';
  const { check, checking, models, resetCheck, testConnection } = useProviderCheck();
  const preset = values.kind === 'api' ? findPreset(values.service) : null;
  const envision = preset?.dialect === 'envision';
  const foundry = preset?.id === 'palantir' || preset?.id === 'envision-google';
  // Address, key or service changed: what an earlier check found no longer applies.
  const changeConnection = (key, value) => {
    resetCheck(key);
    setValues(previous => editConnection(previous, key, value));
  };
  const connection = inputsFor(values, changeConnection);
  // An Azure resource's name is part of its address.
  const changeResource = resource => {
    setValues(previous => ({ ...editConnection(previous, 'resource', resource), apiUrl: presetAddress(findPreset(previous.service), resource) }));
    resetCheck();
  };
  const chooseService = service => {
    resetCheck();
    if (setup) {
      setValues(previous => ({ ...BLANK, ...setupConnection(service, previous) }));
      return;
    }
    const next = findPreset(service);
    // A typed address stays while the choice is still one for a typed address.
    const typed = id => !findPreset(id) || findPreset(id).customAddress;
    setValues(previous => {
      // Another format for the same "Other" server keeps its key and model.
      const sameServer = isOtherService(service) && isOtherService(previous.service);
      return { ...previous, service, apiUrl: !typed(service) ? presetAddress(next, previous.resource) : typed(previous.service) ? previous.apiUrl : '',
        toolMode: sameServer ? previous.toolMode : '', model: sameServer ? previous.model : presetModel(next), apiKey: sameServer ? previous.apiKey : '',
        profile: '', contextTokens: sameServer ? previous.contextTokens : '', envisionModels: provider?.addedModels ?? [] };
    });
  };
  // The models are listed as soon as the connection is complete: a local
  // sign-in at once, an API service once it has an address and a key.
  const [savedService] = useState(() => provider && (provider.kind ?? 'api') === 'api' ? presetForProvider(provider) : '');
  const keySaved = Boolean(provider?.keyConfigured) && sameAddress(provider.apiUrl, values.apiUrl);
  const queryReady = setup ? modelQueryReady(values) : values.kind !== 'api' || canQueryModels({ preset, apiUrl: values.apiUrl, apiKey: values.apiKey, keySaved });
  const cancelListing = useModelQuery(queryReady, JSON.stringify([values.kind, values.service, values.apiUrl, values.apiKey]),
    () => testConnection(() => connectionFields(''), 'Listing the models…'));
  const chooseKind = kind => {
    resetCheck();
    setValues(previous => ({ ...previous, kind, model: kind === 'api' ? presetModel(findPreset(previous.service)) : '', apiKey: '', contextTokens: '', profile: '', toolMode: '' }));
  };
  // A keyless local server is sent a placeholder; a saved key is kept by
  // leaving it blank, while the address is still the one it was saved for.
  const keyToSend = () => formKey(values.apiKey, { preset, provider, apiUrl: values.apiUrl });
  const connectionFields = model => {
    if (setup) return checkFields(values, model);
    const fields = { kind: values.kind, name: values.name || preset?.name || '', model: model ?? '' };
    if (values.kind === 'api') Object.assign(fields, presetConnection(preset, values.apiUrl), { apiKey: keyToSend() });
    if (envision) fields.timeoutSeconds = values.timeoutSeconds;
    if (provider) fields.id = provider.id;
    return fields;
  };
  const runCheck = (model = values.model.trim(), capabilities = false) => {
    cancelListing();
    const running = capabilities ? 'Testing system instructions and a simulated tool exchange…'
      : model ? `Checking the connection with ${model}…` : 'Checking the connection…';
    return testConnection(() => ({ ...connectionFields(model), ...(capabilities && { probe: 'capabilities' }) }), running,
      setup ? missingForCheck(values) : '');
  };
  const pickModel = model => {
    setValues(previous => ({ ...previous, model, contextTokens: windowOf(provider, model) }));
    resetCheck('model');
    if (model) runCheck(model);
  };
  const rejected = (!setup || Boolean(check?.model)) && check?.probe !== 'capabilities' && check?.model === values.model.trim() && checkFailed(check);
  const submit = async () => {
    if (checking || rejected) return;
    const model = values.model.trim();
    if (useAfterSave && !model) throw new Error(foundry ? 'Enter the full Foundry model RID.' : 'Choose a model or enter its ID.');
    // Choosing the check again for an existing model needs an answer
    // even when its address and credentials have not changed.
    const detect = provider?.toolMode && model && values.kind === 'api' && !envision && !values.toolMode;
    // What the newest check of this model found about system messages
    // goes with the save (#791).
    let checked = check?.model === model && check?.probe !== 'capabilities' && checkPassed(check) ? check : null;
    if (!checked && (useAfterSave || detect || needsModelCheck(provider, values))) {
      checked = await runCheck(model);
      if (!checkPassed(checked)) return;
    }
    // Checks never write into the choice, even if it changed during a probe.
    const toolMode = connectionToolMode(values, checked);
    if (toolMode === 'native' && checked?.nativeTools === 'fail') throw new Error('This model did not complete the native tool check. Open Troubleshooting to choose Text bridge or check again.');
    if (setup) return setup.save(saveFields(values, checked));
    const fields = { ...connectionFields(values.model.trim()), toolMode };
    if (values.kind === 'api') fields.dialect ??= 'openai';
    if (envision) fields.envisionModels = values.envisionModels.join('\n');
    if (values.kind === 'api') { fields.contextTokens = values.contextTokens.trim(); fields.profile = values.profile; }
    if (values.kind === 'api' && typeof checked?.instructionRole === 'string') fields.instructionRole = checked.instructionRole;
    if (!fields.model) delete fields.model;
    const view = await api.saveProvider(fields);
    const saved = provider ? view.providers.find(entry => entry.id === provider.id) : view.providers.at(-1);
    await onSaved(view, useAfterSave && saved && fields.model ? { id: saved.id, model: fields.model } : null);
  };
  const needsKey = values.kind === 'api' && !preset?.keyless;
  const keyHint = preset?.keyless ? '' : KEY_STORAGE_HINT + (isOtherService(values.service) ? ' If the server needs no key, enter any placeholder.' : '');
  const form = setup ? {
    'aria-labelledby': 'first-run-title', submitId: 'first-run-continue', submitLabel: 'Continue', savingLabel: 'Connecting…',
    afterSubmit: setup.actions(values, needsKey),
  } : {
    'aria-label': provider ? `Edit ${provider.name}` : 'Add a provider', onCancel,
    submitLabel: useAfterSave ? 'Save and use' : 'Save provider', savingLabel: 'Saving…',
  };
  return <EditorForm onSubmit={submit} submitDisabled={checking || rejected} clearErrorOnChange {...form}>
    {setup ? setup.heading : <h2>{provider ? `Edit ${provider.name}` : 'Add a provider'}</h2>}
    <div className={setup ? 'first-run-fields' : 'editor-grid'}>
      {!setup && <Field label="Connection">
        <Select id="provider-kind" value={values.kind} onChange={event => chooseKind(event.target.value)}>
          <option value="api">API endpoint and key</option><option value="codex">Codex — local ChatGPT sign-in</option><option value="claude">Claude Code — local sign-in</option>
        </Select>
      </Field>}
      {(setup || values.kind === 'api') && <ServiceChoice id={`${prefix}-service`} formatId={setup ? 'first-run-format' : 'provider-service-format'}
        label={setup ? 'AI service' : 'Service'} hint={preset?.keyHint ?? (setup ? '' : 'Any OpenAI-compatible server: enter its address and key.')}
        options={setup ? FIRST_RUN_SERVICES : serviceMenu(savedService)} service={values.service} onChoose={chooseService} />}
      {values.kind === 'codex' && <p className="wide">Gizmo checks your Codex sign-in on this computer. If needed, install Codex and run codex login. Gizmo handles tool actions and permissions.</p>}
      {values.kind === 'claude' && <ClaudeCodeNote status={claudeCode} />}
      {!setup && <Field label="Name" hint="How it appears in the model picker.">
        <input {...input('name')} placeholder={preset?.name ?? (values.kind === 'api' ? 'My server' : '')} />
      </Field>}
      {values.kind === 'api' && <>
      <ProviderAddress preset={preset} setup={Boolean(setup)} id={`${prefix}-url`} {...connection('apiUrl')} />
      {hasResource(preset) && <div className="wide"><Field label="Resource name" hint={values.apiUrl ? `Endpoint: ${values.apiUrl}` : `The name in your endpoint address, ${preset.apiUrl.replace('{resource}', 'name')}.`}>
        <input id={`${prefix}-resource`} value={values.resource} onChange={event => changeResource(event.target.value)} placeholder="my-resource" autoComplete="off" spellCheck={false}
          pattern="[A-Za-z0-9][A-Za-z0-9\-]{0,62}[A-Za-z0-9]" title="2 to 64 letters, digits and hyphens, starting and ending with a letter or digit." required={!setup} />
      </Field></div>}
      {(!setup || needsKey) && <div className="wide"><Field label={foundry ? 'Foundry token' : envision ? 'Bearer token' : preset?.keyless ? 'API key (optional)' : setup ? 'Key' : 'API key'} hint={keyHint}>
        <input id={`${prefix}-key`} type="password" {...connection('apiKey')} autoComplete="off"
          placeholder={keySaved ? 'Saved. Leave blank to keep it.' : envision || foundry ? 'Paste the token' : preset?.keyless ? 'Not needed' : 'Paste the API key'} required={!setup && !keySaved && needsKey} />
      </Field></div>}
      </>}
      <div className="field wide"><label htmlFor={`${prefix}-model`}>Model</label>
        {envision ? <EnvisionModels preset={preset} values={values} provider={provider} checking={checking}
          onCheck={model => runCheck(model)}
          onChange={(changes, checked = false) => {
            // A newly chosen model voids the last check, except the one that just added it.
            if (changes.model !== undefined && !checked) resetCheck('model');
            setValues(previous => ({ ...previous, ...changes }));
          }} />
        : <>
        <ModelPicker key={`${values.kind}-${values.service}`} id={`${prefix}-model`} models={models} value={values.model} querying={checking} required={!setup && foundry}
          placeholder={foundry ? 'Model RID' : 'Model ID'} onPick={pickModel}
          onChange={model => { changeConnection('model', model); change('contextTokens', windowOf(provider, model)); }} />
        <small>{foundry ? 'Enter the full model RID.' : 'Choose a model or enter its ID.'} Gizmo checks it with a short test message.</small></>}
      </div>
      {check && !check.probe && <div className="wide check-row wrap-row">
        <CheckResult check={check} setup={Boolean(setup)} hasKey={needsKey || (!setup && values.kind === 'api')} />
      </div>}
      <ProviderTroubleshooting prefix={prefix} setup={Boolean(setup)} values={values} preset={preset} input={input} connection={connection}
        check={check} checking={checking} onCheck={runCheck} />
    </div>
  </EditorForm>;
}

// Keep the saved choice visible on the connection it applies to. Balancing
// independently permits any compatible API provider and takes precedence.
function QuotaFallback({ provider, view, onChanged, onError }) {
  const { run, saving, error } = useSubmission(async id => onChanged(await api.setQuotaFallback(provider.id, id || null)), onError);
  const backups = view.providers.filter(other => compatibleBackup(provider, other) && other.keyConfigured);
  const selected = provider.quotaFallbackId;
  if (view.balance?.enabled && (provider.kind ?? 'api') === 'api') return null;
  if (!backups.length && !selected) return <div className="row-sub">Only use this provider</div>;
  const id = `provider-fallback-${provider.id}`;
  return <>
    <div className="provider-fallback wrap-row">
      <label htmlFor={id}>When quota runs out<span className="sr-only"> for {provider.name}</span></label>
      <Select id={id} value={selected ?? ''} disabled={saving} onChange={event => run(event.target.value)}>
        <option value="">Only use this provider</option>
        {selected && !backups.some(other => other.id === selected) && <option value={selected} disabled>Backup unavailable</option>}
        {backups.map(other => <option key={other.id} value={other.id}>Use {other.name}
          {view.providers.some(entry => entry.id !== other.id && entry.name === other.name) ? ` · ${other.apiUrl}` : ''}</option>)}
      </Select>
    </div>
    {selected && provider.quotaFallbackReady === false && <div className="row-sub" role="status">
      No backup available for {view.model}. Check the backup’s key, usage limit and model list.
    </div>}
    <FormError>{error}</FormError>
  </>;
}

function balanceSummary(view) {
  const serving = view.balance?.providers ?? [];
  if (!view.model) return 'Choose a model to see which providers serve it.';
  if (serving.length > 1) return `${view.model} is balanced across ${serving.map(entry => entry.name).join(', ')}.`;
  return `Only one provider is known to serve ${view.model}. Refresh model lists, or add the model to another provider.`;
}

// Load balancing: the chosen model is spread across every saved API provider
// that lists it, moving to another provider when one fails or is rate limited.
function BalancingSettings({ view, onChanged, onError }) {
  const apiProviders = view.providers.filter(provider => (provider.kind ?? 'api') === 'api');
  const { run, saving: busy, error: notice, setError } = useSubmission(async action => {
    const { view: next, failed } = await action();
    onChanged(next);
    if (failed.length) setError(`Could not list models from ${failed.join(', ')}.`);
  }, onError);
  if (view.providers.length < 2 && !view.balance?.enabled) return null;
  return <div className="balance-settings vstack">
    {(apiProviders.length >= 2 || view.balance?.enabled) && <Toggle id="provider-balance" label="Load balance across API providers" checked={view.balance?.enabled === true} disabled={busy}
      description="Allow any compatible API provider to receive requests, including a second copy when the first is slow. This overrides each API provider’s quota choice until you turn it off."
      onChange={enabled => run(() => api.setBalancing(enabled))} />}
    {apiProviders.length > 0 && <div className="balance-status spread">
      <p>{view.balance?.enabled ? balanceSummary(view) : 'Backups must offer the same model, API format and tool mode. Refresh to check saved providers for more models.'}</p>
      <Button variant="text" small disabled={busy} onClick={() => run(() => api.refreshProviderCatalogs())}>
        {busy ? 'Refreshing…' : 'Refresh model lists'}
      </Button>
    </div>}
    <FormError>{notice}</FormError>
  </div>;
}

// Model providers: API endpoints and local vendor sign-ins. The chat picker switches between them.
export function ProvidersSettings({ view, onChanged, onUse, onError }) {
  const [editing, setEditing] = useState(null);
  useEffect(() => { if (view && !view.providers.length) setEditing('new'); }, [view]);
  if (!view) return null;
  const saved = async (next, use) => {
    onChanged(next);
    setEditing(null);
    if (use) await onUse(use.id, use.model);
  };
  const remove = id => api.deleteProvider(id).then(onChanged, onError);
  const enable = id => api.enableProvider(id).then(onChanged, onError);
  const useFirstModel = provider => provider.models[0] ? onUse(provider.id, provider.models[0]) : setEditing(provider.id);
  const addButton = editing !== 'new' && <Button small className="add-provider" icon="plus" onClick={() => setEditing('new')}> Add a provider</Button>;
  return <SettingsGroup id="settings-providers" title="Providers" action={addButton}
    description="Each request stays with your chosen provider by default. A backup can receive your conversation, tool results and attachments when that provider runs out of quota.">
      {view.providers.map(provider => editing === provider.id
        ? <ProviderEditor key={provider.id} provider={provider} onSaved={saved} onCancel={() => setEditing(null)} claudeCode={view.claudeCode} />
        : <div key={provider.id} className="provider-row hstack">
          <div className="row-main">
            <div className="row-title hstack"><span>{provider.name}</span>
              {provider.id === view.active && <span className="tag tag-sage">{providerOff(provider) ? 'Selected' : 'In use'}</span>}
              {provider.id !== view.active && view.balance?.providers.some(entry => entry.id === provider.id) && <span className="tag tag-brass">{view.balance.enabled ? 'Balancing' : 'Using backup'}</span>}
              <span className="tag">{MODE_LABEL[provider.toolMode]}</span>
              {provider.modelProfile && <span className="tag" title={`Model profile${provider.modelProfile.chosen ? ', chosen in Edit' : ', detected'}: ${provider.modelProfile.description}`}>{provider.modelProfile.label}</span>}
              {(!provider.kind || provider.kind === 'api') && !provider.keyConfigured && <span className="tag tag-rose">No key</span>}
              {provider.kind === 'claude' && view.claudeCode && !view.claudeCode.installed && <span className="tag tag-rose" title={view.claudeCode.problem}>Claude Code not installed</span>}
              {providerOff(provider) && <span className="tag tag-rose" title="Gizmo uses the provider again when the limit resets.">Usage limit, off {offUntilLabel(provider)}</span>}
            </div>
            <div className="row-sub">{provider.kind === 'codex' ? 'Local Codex sign-in' : provider.kind === 'claude' ? (view.claudeCode?.installed === false ? 'Claude Code is not installed on this computer. Edit for how to get it' : 'Your Claude Code and its sign-in') : provider.dialect === 'envision' ? `Envision · ${provider.timeoutSeconds}s timeout` : provider.dialect === 'google' ? `Google API · ${provider.apiUrl}` : provider.apiUrl}{provider.id === view.active && view.model ? `, ${view.model}` : ''}{view.balance?.enabled && provider.catalogSize ? `, ${provider.catalogSize} models listed` : ''}</div>
            <QuotaFallback provider={provider} view={view} onChanged={onChanged} onError={onError} />
          </div>
          <div className="provider-actions">
            {providerOff(provider) && <Button small title="Use it again now, for example after raising its limit" onClick={() => enable(provider.id)}>Re-enable</Button>}
            {provider.id !== view.active && <Button small onClick={() => useFirstModel(provider)}>Use</Button>}
            <Button variant="text" small icon="pencil" onClick={() => setEditing(provider.id)}> Edit</Button>
            {provider.id !== view.active && <ConfirmButton className="text-button small-button" confirmLabel="Confirm delete" onConfirm={() => remove(provider.id)}>Delete</ConfirmButton>}
          </div>
        </div>)}
    {editing === 'new' && <ProviderEditor claudeCode={view.claudeCode} onSaved={saved} onCancel={view.providers.length ? () => setEditing(null) : null} useAfterSave={!view.providers.length} />}
    <BalancingSettings view={view} onChanged={onChanged} onError={onError} />
  </SettingsGroup>;
}

// One model whose server does not report its context window: the window in
// tokens, saved for that model in its provider.
function WindowRow({ item, onChanged, onError }) {
  const [tokens, setTokens] = useState('');
  const { submit: save, saving, error: problem, setError } = useSubmission(async () => {
    const value = Number(tokens.replace(/[\s,._]/g, ''));
    if (!Number.isSafeInteger(value) || value <= 0) { setError('Enter the window in tokens, for example 131072.'); return; }
    onChanged(await api.setModelWindow(item.providerId, item.model, value));
  }, onError);
  const assumed = (item.assumedTokens ?? 32_000).toLocaleString('en-US');
  return <SettingRow label={item.model} description={`${item.provider ? `On ${item.provider}. ` : ''}The server does not report it; Gizmo assumes ${assumed} tokens.`}>
    <form className="window-form wrap-row" aria-busy={saving} onSubmit={save}>
      <input className="short-input" inputMode="numeric" disabled={saving} value={tokens} onChange={event => setTokens(event.target.value)} placeholder={assumed}
        aria-label={`Context window of ${item.model} in tokens`} aria-invalid={problem ? true : undefined} />
      <Button type="submit" small disabled={saving || !tokens.trim()}>{saving ? 'Saving…' : 'Set context window'}</Button>
    </form>
    <FormError>{problem}</FormError>
  </SettingRow>;
}

// Context window (#742, board M6): the models the open chats found without a
// reported window. Never a message in the chat; the model picker marks them
// and links here.
export function ContextWindowSettings({ unknown = [], view, onChanged, onError, requested }) {
  const open = unknown.filter(item => !savedWindow(view, item));
  if (!open.length && !requested) return null;
  return <SettingsGroup id="settings-context-window" title="Context window"
    description="How many tokens a model takes. A larger window lets Gizmo keep more of your message history before it needs to shorten it.">
    {!open.length && <p className="subtext">No models need a window size right now. If a model doesn’t report its limit, you can enter it here.</p>}
    {open.map(item => <WindowRow key={`${item.providerId}\n${item.model}`} item={item} onChanged={onChanged} onError={onError} />)}
  </SettingsGroup>;
}
