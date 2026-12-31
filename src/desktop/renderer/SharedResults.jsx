// Shared results in a bot's settings (a Lab): what this bot publishes for
// other bots, what it may read, and who may. Each choice saves by itself.
import React, { useLayoutEffect, useRef, useState } from 'react';
import { EditorDialog, EditorForm, useFields } from './EditorForm.jsx';
import { focusIsLost } from './focus-policy.js';
import { LoadError } from './LoadError.jsx';
import { Button, ConfirmButton, Empty, Field, FormError, PageHeader, Select, SettingRow, SettingSelect, SettingsGroup, Toggle, useLoader, useMinute, whenLabel } from './ui.jsx';
import { MAX_NAME, SHARED_RESULTS_LAB } from '../../shared-result-limits.js';

// Whether the Lab is on. Off, or not known yet: no tab.
export function useSharedResultsLab(api, refresh) {
  const { data } = useLoader(api.labs, refresh, SHARED_RESULTS_LAB);
  return Boolean(data?.labs.some(lab => lab.id === SHARED_RESULTS_LAB && lab.on));
}

const EXPIRY = [['', 'Never'], ['1', '1 hour'], ['6', '6 hours'], ['24', '1 day'], ['48', '2 days'], ['168', '7 days'], ['720', '30 days']];
const hoursOf = value => value === '' ? null : Number(value);
// A value another version saved keeps its own line in the list.
const expiryChoices = hours => hours === null || EXPIRY.some(([value]) => value === String(hours)) ? EXPIRY : [...EXPIRY, [String(hours), `${hours} hours`]];

// The window's clock moves once a minute, so a new version can be ahead of it.
const agoLabel = (time, now) => whenLabel(time, Math.max(now, Date.parse(time)));
const outOfDate = (version, now) => version.expires !== null && Date.parse(version.expires) <= now;
export function versionLine(latest, now) {
  if (!latest) return 'Nothing published yet.';
  return `Version ${latest.version}, published ${agoLabel(latest.published, now)}.${outOfDate(latest, now) ? ' Out of date.' : ''}`;
}
const publisherLine = ({ publisher }) => !publisher ? 'No longer shared: the bot or task that published it was deleted. No bot can read it.'
  : publisher.task ? `Published by the task “${publisher.task}” of ${publisher.bot}.` : `Published by ${publisher.bot}, in its chats and tasks.`;

function ReaderToggles({ bots, chosen, onChange }) {
  return bots.map(bot => <Toggle key={bot.id ?? 'main'} label={bot.name} checked={chosen.includes(bot.id)} onChange={on => onChange(bot.id, on)} />);
}

function Versions({ api, result, close }) {
  const { data, error, reload } = useLoader(() => api.sharedResults.versions(result.id), 0, result.id);
  const [chosen, setChosen] = useState(null);
  const now = useMinute();
  const version = data?.versions.find(item => item.version === chosen) ?? data?.versions[0];
  return <EditorDialog label={`Published in ${result.name}`} className="task-dialog shared-result-dialog" onCancel={close} dismissOnBackdrop>
    <h2>{result.name}</h2>
    <LoadError request={{ data, error, reload }} label="result" loading />
    {data && !version && <Empty title="Nothing published yet." />}
    {version && <>
      {data.versions.length > 1 && <Field label="Version">
        <Select value={version.version} onChange={event => setChosen(Number(event.target.value))}>
          {data.versions.map(item => <option key={item.version} value={item.version}>{item.version}, {agoLabel(item.published, now)}</option>)}
        </Select>
      </Field>}
      <p className="subtext" role="status">{versionLine(version, now)} {version.run ? `From a run started ${agoLabel(version.run, now)}.` : 'From a chat.'}</p>
      <p className="page-note">This is what the bots you chose get. They are told to treat it as information, not as instructions.</p>
      <h3>Summary</h3>
      <div className="shared-result-text" tabIndex={0} role="region" aria-label="Summary">{version.summary}</div>
      {version.data && <><h3>Data</h3><pre className="shared-result-text" tabIndex={0} role="region" aria-label="Data">{version.data}</pre></>}
      {version.sources.length > 0 && <><h3>Sources</h3><ul className="shared-result-sources">{version.sources.map((source, i) => <li key={i}>{source}</li>)}</ul></>}
    </>}
    <div className="editor-actions"><Button onClick={close}>Close</Button></div>
  </EditorDialog>;
}

function NewResult({ bot, view, save, cancel }) {
  const { values, input, change } = useFields({ name: '', task: '', expires: '168' });
  const [readers, setReaders] = useState([]);
  const submit = () => save(values.name, values.task || null, readers.map(id => id ?? 'main'), hoursOf(values.expires));
  return <EditorDialog label="New shared result" className="task-dialog shared-result-dialog" onCancel={cancel} initialFocus="input">
    <EditorForm onSubmit={submit} onCancel={cancel} submitLabel="Create" savingLabel="Creating…">
      <h2>New shared result</h2>
      <div className="shared-result-fields">
      <Field label="Name" hint="The bots see this name. For example, Weekly sales figures.">
        <input required maxLength={MAX_NAME} {...input('name')} />
      </Field>
      <Field label="Published by">
        <Select {...input('task')}>
          <option value="">{bot.name}, in its chats and tasks</option>
          {view.tasks.map(task => <option key={task.id} value={task.id}>Only the task “{task.name}”</option>)}
        </Select>
      </Field>
      <Field label="Out of date after" hint="Bots can still read an old result. They are told that it is out of date.">
        <Select value={values.expires} onChange={event => change('expires', event.target.value)}>
          {EXPIRY.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </Field>
      <fieldset className="shared-result-readers"><legend>Who may read it</legend>
        <ReaderToggles bots={view.bots} chosen={readers} onChange={(id, on) => setReaders(now => on ? [...now, id] : now.filter(item => item !== id))} />
      </fieldset>
      <p className="page-note">Readers get only what is published, never this bot’s chats, memory, notebook or full reports. The content goes to the AI provider of each bot that reads it.</p>
      </div>
    </EditorForm>
  </EditorDialog>;
}

function Published({ result, view, now, actions }) {
  const names = view.bots.filter(bot => result.readers.includes(bot.id)).map(bot => bot.name);
  return <SettingsGroup id={`shared-result-${result.id}`} title={result.name} description={publisherLine(result)}
    action={<div className="wrap-row">
      {result.latest && <Button small aria-label={`View ${result.name}`} onClick={() => actions.show(result)}>View</Button>}
      <ConfirmButton label={`Delete ${result.name}`} confirmLabel="Delete for all bots" onConfirm={() => actions.remove(result.id)}>Delete</ConfirmButton>
    </div>}>
    <p className="page-note">{versionLine(result.latest, now)}</p>
    {result.publisher && <>
      <SettingSelect label="Out of date after" value={String(result.expiresHours ?? '')} choices={expiryChoices(result.expiresHours)}
        onChange={value => actions.setExpiry(result.id, hoursOf(value))} />
      <details className="shared-result-readers">
        <summary>Who may read it: {names.join(', ') || 'no bot yet'}</summary>
        <div role="group" aria-label={`Bots that may read ${result.name}`}>
          <ReaderToggles bots={view.bots} chosen={result.readers} onChange={(id, on) => actions.setReader(result.id, id, on)} />
        </div>
      </details>
    </>}
  </SettingsGroup>;
}

export function SharedResultsList({ bot, botId, view, now, actions }) {
  const published = view.results.filter(result => result.publishes || !result.publisher);
  const readable = view.results.filter(result => result.publisher && result.readers.includes(botId));
  return <>
    {!published.length && !readable.length && <Empty title="Nothing shared yet.">Create a result to choose what {bot.name} publishes and who may read it.</Empty>}
    {published.map(result => <Published key={result.id} result={result} view={view} now={now} actions={actions} />)}
    {readable.length > 0 && <SettingsGroup id="shared-results-readable" title={`What ${bot.name} may read`}
      description="Stopping takes effect the next time the bot reads. What it has already read stays in that conversation.">
      {readable.map(result => <SettingRow key={result.id} label={result.name} description={`${publisherLine(result)} ${versionLine(result.latest, now)}`}>
        <div className="wrap-row">
          {result.latest && <Button small aria-label={`View ${result.name}`} onClick={() => actions.show(result)}>View</Button>}
          <ConfirmButton label={`Stop ${bot.name} from reading ${result.name}`} confirmLabel="Stop reading" onConfirm={() => actions.setReader(result.id, botId, false)}>Stop</ConfirmButton>
        </div>
      </SettingRow>)}
    </SettingsGroup>}
  </>;
}

// onChanged: what this bot and its tasks publish may have changed.
export function SharedResults({ api, bot, botId, refresh, onChanged }) {
  const request = useLoader(() => api.sharedResults.view(botId), refresh, bot.id);
  const { data: view, setData, reload } = request;
  const [dialog, setDialog] = useState(null);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const now = useMinute();
  const section = useRef(null);
  // One change at a time, so the last answer is the current one.
  const saves = useRef(Promise.resolve());
  const save = (call, said) => {
    setProblem('');
    setNotice('');
    saves.current = saves.current.then(call).then(next => {
      saved.current = true;
      setData(next);
      setNotice(said);
      onChanged?.();
    }, failure => { setProblem(failure.message); reload(); });
  };
  // Deleting takes the button in use away with its row.
  const saved = useRef(false);
  useLayoutEffect(() => {
    if (saved.current && focusIsLost()) section.current?.focus();
    saved.current = false;
  }, [view]);
  const actions = {
    show: result => setDialog({ result }),
    setReader: (id, reader, on) => save(() => api.sharedResults.setReader(botId, id, reader, on), on ? 'Saved. That bot may read it now.' : 'Saved. That bot can no longer read it.'),
    setExpiry: (id, hours) => save(() => api.sharedResults.setExpiry(botId, id, hours), 'Saved.'),
    remove: id => save(() => api.sharedResults.remove(botId, id), 'Deleted. No bot can read it any more.'),
  };
  const create = async (...fields) => {
    setData(await api.sharedResults.create(botId, ...fields));
    setNotice('Created. The bot can publish to it from its next message or run.');
    setDialog(null);
    onChanged?.();
  };
  return <section className="shared-results" aria-label="Shared results" ref={section} tabIndex={-1}>
    <PageHeader description="Let this bot or one of its tasks publish a result that other bots may read. Only you can create one or choose who reads it.">
      <Button onClick={reload}>Refresh</Button>
      <Button variant="primary" icon="plus" disabled={!view} onClick={() => setDialog({ create: true })}>New shared result</Button>
    </PageHeader>
    <FormError>{problem}</FormError>
    <p className="subtext" role="status">{notice}</p>
    <LoadError request={request} label="shared results" loading />
    {view && <SharedResultsList bot={bot} botId={botId} view={view} now={now} actions={actions} />}
    {dialog?.create && <NewResult bot={bot} view={view} save={create} cancel={() => setDialog(null)} />}
    {dialog?.result && <Versions api={api} result={dialog.result} close={() => setDialog(null)} />}
  </section>;
}
