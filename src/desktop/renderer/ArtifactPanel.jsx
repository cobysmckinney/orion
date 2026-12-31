import React, { useEffect, useLayoutEffect, useRef, useState, memo } from 'react';
import { Button, FormError, useLoader } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { SECTION_LIMIT } from './file-draft.js';
import { FileReview } from './FileReview.jsx';
import { WorkbookActions } from './WorkbookActions.jsx';
import { Icon, IconButton, CloseButton } from './Icons.jsx';
import { OutputRows } from './FileRows.jsx';
import { PanelHead } from './PanelHead.jsx';
import { useStage } from './use-stage.js';
import { artifactDetail, kindIcon, kindLabel, linkView, openLabel, opensInOwnApp } from './artifact-view.js';

const api = window.orion;
const SAVED_NOTICE_MS = 5000;

// Loads the artifact into the panel's page (a native view owned by the main
// process) whenever it, its version or its file changes. Returns the view's state:
// { note, problem } once loaded, null while loading.
function useArtifactPage(chatId, artifact, onError) {
  const [view, setView] = useState(null);
  const request = useRef(0);
  const load = (action) => {
    const mine = ++request.current;
    setView(null);
    action().then(state => { if (request.current === mine) setView(state ?? { problem: 'The file changed. Reload it to continue.' }); },
      error => { if (request.current === mine) { setView({ note: '', problem: error?.message || 'The document could not be shown.' }); onError(error); } });
  };
  useEffect(() => { load(() => api.artifacts.show(chatId, artifact.id)); }, [chatId, artifact.id, artifact.version, artifact.updatedAt, artifact.name]);
  // The panel closed: the page shows nothing.
  useEffect(() => () => { request.current++; api.artifacts.clear().catch(() => {}); }, []);
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type === 'artifact-view' && event.state && event.state.chatId === chatId && event.state.id === artifact.id) setView(event.state);
  }), [chatId, artifact.id]);
  return { view, reload: () => load(() => api.artifacts.reload()) };
}

// A link the page asked to open. The page itself cannot go anywhere: the
// user decides, seeing where it leads.
function useRequestedLink(artifactKey) {
  const [link, setLink] = useState(null);
  useEffect(() => { setLink(null); }, [artifactKey]);
  useEffect(() => api.chats.onEvent(event => { if (event?.type === 'artifact-link') { const next = linkView(event.url); if (next) setLink(next); } }), []);
  return [link, () => setLink(null)];
}

// Only an artifact can be selected for preview. A Word document or CSV
// can be revealed without replacing or reloading the current native view.
export const FilesPanel = memo(function FilesPanel({ chatId, conversation, conversationId, artifact, files, inputs, head, onPick, onDraft, onOpenLink, onError, onReveal, onHistory }) {
  const { previews, others, shown, count } = files;
  const picker = item => <button key={item.id} type="button" className="files-item" data-artifact-id={item.id}
    aria-pressed={item.id === artifact?.id} aria-label={`Preview ${item.title}`}
    onClick={() => onPick(item.id)} title={`Preview ${item.title}`}><Icon name={kindIcon(item.kind)} size={15} /><span>{item.title}</span></button>;
  return <section id="artifact-panel" className="browser-panel vstack artifact-panel"
    role={head.solo ? 'main' : undefined} aria-label={`Files in this conversation with ${head.botName}`}>
    {head.solo && <h1 className="sr-only">Files in this conversation with {head.botName}</h1>}
    <PanelHead head={head} scope={head.botName} />
    <div className="file-scope hstack">
      <h2 className="caption">Outputs in this conversation ({count})</h2>
      <Button small variant="text" onClick={onHistory}>All files from this bot</Button>
    </div>
    <div className={`conversation-files${artifact ? ' with-preview' : ''}`}>
      {count > 0 && <div id="files-list" role="group" aria-label="Outputs in this conversation">
        {previews.length > 0 && <div className="files-list">{previews.map(picker)}</div>}
        {others.length > 0 && <ul className="file-locations">
          <OutputRows files={others} onReveal={id => onReveal(chatId, id)} />
        </ul>}
      </div>}
      {shown.length > 0 && <div className="files-list" role="group" aria-label="Previewed files">
        <span className="caption">Previewed files</span>{shown.map(picker)}
      </div>}
      {inputs.length > 0 && <div className="files-list incoming-files" role="group" aria-label="Incoming attachments">
        <span className="caption">Incoming attachments ({inputs.length})</span>
        {inputs.map((name, index) => <span key={index} className="incoming-file truncate" title={name}><Icon name="clip" size={14} />{name}</span>)}
      </div>}
    </div>
    {artifact
      ? <FileView key={`${chatId}:${conversation}`} chatId={chatId} conversationId={conversationId}
        artifact={artifact} onDraft={onDraft} onChat={head.onChat} onOpenLink={onOpenLink} onError={onError} />
      : !count && !inputs.length && <div className="browser-empty vstack files-empty">
        <Icon name="doc" size={30} />
        <h2>No files yet</h2>
        <p>Ask for a report, slide deck, or spreadsheet. Files from this conversation will appear here.</p>
      </div>}
  </section>;
});

// One document of the chat, shown in the panel's page (a native view).
function FileView({ chatId, conversationId, artifact, onDraft, onChat, onOpenLink, onError }) {
  const stage = useRef(null);
  const covered = useStage(stage, true, api.artifacts.setBounds);
  const { view, reload } = useArtifactPage(chatId, artifact, onError);
  const [link, dismissLink] = useRequestedLink(`${chatId}:${artifact.id}`);
  const [saved, setSaved] = useState('');
  useEffect(() => {
    if (!saved) return undefined;
    const timer = setTimeout(() => setSaved(''), SAVED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [saved]);
  const act = name => () => api.artifacts[name](chatId, artifact.id).catch(onError);
  const saveCopy = () => api.artifacts.saveAs(chatId, artifact.id).then(name => { if (name) setSaved(`Saved a copy as ${name}`); }, onError);
  const note = view?.problem || view?.note || '';
  return <>
    <header className="artifact-head hstack">
      <span className={`artifact-kind artifact-kind-${artifact.kind}`} aria-hidden="true"><Icon name={kindIcon(artifact.kind)} size={17} /></span>
      <div className="artifact-heading">
        <h2 id="artifact-title" className="artifact-title truncate">{artifact.title}</h2>
        <span className="artifact-detail">{artifactDetail(artifact)} · {artifact.name}</span>
      </div>
      <div className="browser-head-actions hstack">
        <IconButton id="artifact-reload" icon="reload" label="Reload from the file" onClick={reload} />
        <IconButton id="artifact-save" icon="download" label="Save a copy" title="Save a copy…" onClick={saveCopy} />
        {opensInOwnApp(artifact.kind) && <IconButton id="artifact-open" icon="external" label={openLabel(artifact.kind)} onClick={act('open')} />}
        <IconButton id="artifact-reveal" icon="folder" label="Show in its folder" onClick={act('reveal')} />
      </div>
    </header>
    {view && !view.problem && view.chatId === chatId && view.id === artifact.id && view.version === artifact.version &&
      (conversationId
        ? <FileActions key={`${conversationId}:${artifact.id}:${artifact.version}:${artifact.updatedAt}`}
          chatId={chatId} conversationId={conversationId} artifact={artifact} view={view} onDraft={onDraft} onChat={onChat} />
        : <p className="artifact-note" role="status">Open the conversation to ask about this file.</p>)}
    {note && <p className={`artifact-note${view?.problem ? ' artifact-problem' : ''}`} role={view?.problem ? 'alert' : 'note'}>{note}</p>}
    {saved && <p className="artifact-note" role="status">{saved}</p>}
    {link && <div className="artifact-link hstack" role="status">
      <span className="artifact-link-text vstack">This {kindLabel(artifact.kind).toLowerCase()} links to <strong>{link.host}</strong><span className="artifact-link-url truncate">{link.shown}</span></span>
      <Button small onClick={() => { onOpenLink(link.url); dismissLink(); }}>Open in Browser</Button>
      <CloseButton label="Dismiss" onClick={dismissLink} />
    </div>}
    <div ref={stage} id="artifact-stage" className="browser-stage artifact-stage" aria-busy={view === null}>
      <p className="browser-stage-note caption">{covered ? 'The document is hidden while something is open over it.' : view === null ? 'Opening…' : ''}</p>
    </div>
  </>;
}

// Inline controls keep focus and the section field outside the native
// preview. No page text, selection or script crosses into the renderer.
function FileActions({ chatId, conversationId, artifact, view, onDraft, onChat }) {
  const workbook = artifact.kind === 'xlsx';
  const [more, setMore] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const reviewButton = useRef(null);
  const review = change => api.artifacts.review(chatId, conversationId, artifact.id, artifact.version, artifact.updatedAt, change);
  // The page can be loaded again under these controls: the notes then get a
  // new key, while the form keeps what is being typed.
  const notes = useLoader(() => review(), view, artifact.id);
  const stale = notes.data?.notes.some(note => note.stale);
  const [explaining, setExplaining] = useState(false);
  const [section, setSection] = useState('');
  const toggle = useRef(null);
  const explain = useRef(null);
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { run, saving, error, setError } = useSubmission(async (action, review) => {
    if (action === 'refresh') {
      const started = await api.artifacts.refreshComparison(chatId, conversationId, artifact.id, artifact.version, artifact.updatedAt);
      // A full-window preview would hide the tool approval in chat.
      if (started && mounted.current) onChat(null);
      return;
    }
    const prepared = await onDraft({ chatId, conversationId, artifact, action, section, review, current: () => mounted.current });
    if (prepared && mounted.current) { setSection(''); setExplaining(false); setMore(false); setReviewing(false); }
  });
  const closeSection = () => { setExplaining(false); setError(''); explain.current?.focus(); };
  const escape = event => {
    if (event.nativeEvent.isComposing || event.key !== 'Escape' || (!more && !reviewing && !error)) return;
    event.preventDefault();
    event.stopPropagation();
    if (saving) return;
    if (reviewing) { setReviewing(false); setError(''); reviewButton.current?.focus(); }
    else if (explaining) closeSection();
    else { setMore(false); setError(''); toggle.current?.focus(); }
  };
  return <div className="file-actions" role="group" aria-label="File actions" aria-busy={saving} onKeyDown={escape}>
    <div className="file-actions-row">
      {artifact.comparison && <Button small icon="reload" variant="primary" disabled={saving}
        onClick={() => run('refresh')}>Refresh</Button>}
      <Button small icon="chat" aria-disabled={saving} onClick={() => run('ask')}>Ask about this file</Button>
      <Button small variant="text" aria-disabled={saving} onClick={() => run('summarize')}>Summarize</Button>
      <Button small variant="text" ref={reviewButton} aria-expanded={reviewing} aria-controls="file-review" aria-disabled={saving}
        onClick={() => { if (!saving) { setReviewing(!reviewing); setMore(false); setExplaining(false); setError(''); } }}>
        Review notes{notes.data?.notes.length ? ` (${notes.data.notes.length})` : ''}
      </Button>
      <Button small variant="text" ref={toggle} aria-expanded={more} aria-controls="more-file-actions"
        aria-label="More file actions" aria-disabled={saving}
        onClick={() => { if (!saving) { setMore(!more); setReviewing(false); setExplaining(false); setError(''); } }}>
        More <Icon name="chevron" size={13} />
      </Button>
    </div>
    {stale && <p role="status" className="caption">The file changed. Review it again and add fresh notes. Earlier notes can’t be used.</p>}
    <div id="file-review" hidden={!reviewing}>
      {notes.data ? <FileReview version={artifact.version} workbook={workbook} active={reviewing} data={notes.data} preparing={saving}
        save={async change => notes.setData(await review(change))} onPrepare={(selection, action = 'review') => run(action, selection)} />
        : notes.error ? <FormError>{notes.error}</FormError> : <p role="status">Loading notes…</p>}
    </div>
    <div id="more-file-actions" hidden={!more}>
      <div className="file-actions-row">
        <Button small variant="text" ref={explain} aria-expanded={explaining} aria-disabled={saving}
          onClick={() => { if (!saving) { setExplaining(!explaining); setError(''); } }}>Explain this section</Button>
        {!workbook && <>
          <Button small variant="text" aria-disabled={saving} onClick={() => run('suggest')}>Suggest improvements</Button>
          <Button small variant="text" aria-disabled={saving} onClick={() => run('revise')}>Create a revised version</Button>
        </>}
        <Button small variant="text" aria-disabled={saving} onClick={() => run('compare')}>Compare with another file</Button>
      </div>
      {explaining && <form className="file-section" onSubmit={event => { event.preventDefault(); run('explain'); }}>
        <label>Which part should I explain?
          <textarea rows={2} autoFocus required maxLength={SECTION_LIMIT} value={section} readOnly={saving}
            placeholder="Enter a page, heading, cell range or excerpt" onChange={event => setSection(event.target.value)} />
        </label>
        <div className="file-actions-row">
          <Button small type="submit" variant="primary" disabled={!section.trim()} aria-disabled={saving}>Add to draft</Button>
          <Button small variant="text" aria-disabled={saving} onClick={() => { if (!saving) closeSection(); }}>Cancel</Button>
        </div>
      </form>}
      {workbook && more && <WorkbookActions disabled={saving} onChoose={action => run(action)} />}
    </div>
    <p className="caption" role="status">{saving ? 'Preparing attachments…' : reviewing
      ? 'Only selected notes go into the draft. Nothing is sent. Notes stay open until you resolve them.'
      : artifact.comparison ? 'Refresh checks the sources and updates this file. Other actions add a copy to your draft.'
        : 'Adds a copy to a draft you can edit before sending.'}{more && !workbook && !saving && ' Revisions request a new file.'}</p>
    <FormError>{error}</FormError>
  </div>;
}
