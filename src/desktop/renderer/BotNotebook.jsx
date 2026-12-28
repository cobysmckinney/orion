import React, { useRef, useState } from 'react';
import { useBotProfiles } from './BotAvatar.jsx';
import { facePaint } from './bot-appearance.js';
import { diffCountText, notebookAuthorText } from './bots-view.js';
import { useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { Markdown } from './Markdown.jsx';
import { NotebookDiff, useNotebookVersions } from './ScheduleParts.jsx';
import { Button, ExpandableRow, FormError, useChange, useMinute, whenLabel } from './ui.jsx';

function NotebookCover({ fill, eyes }) {
  return <svg aria-hidden="true" width="44" height="46" viewBox="0 0 44 46" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
    <rect x="5" y="2" width="37" height="42" rx="6" fill={fill} />
    <path d="M25 2v14l4.5-3.5L34 16V2Z" fill="var(--ground)" stroke={eyes} />
    {[10, 21, 32].map(y => <rect key={y} x="1" y={y} width="10" height="4" rx="2" fill="var(--ground)" />)}
  </svg>;
}

function NotebookTitle({ paint, updated, unsaved }) {
  const now = useMinute();
  return <div className="notebook-title hstack">
    <NotebookCover {...paint} />
    <div>
      <h3>Notebook</h3>
      <div className="subtext">{unsaved ? 'Unsaved changes' : updated
        ? <time dateTime={updated}>Updated {whenLabel(updated, Math.max(now, Date.parse(updated)))}</time>
        : 'No notes yet'}</div>
    </div>
  </div>;
}

// Load the kept versions only while the list is open. Each row can be
// expanded independently to compare changes without losing your place.
function NotebookHistory({ bot, onRestore, saving }) {
  const request = useNotebookVersions(bot);
  const versions = request.data;
  // A change can be saved even if its history entry could not be written.
  const latest = versions?.[0];
  const current = latest?.text === bot.notebook ? latest : null;
  return <section className="bot-notebook-history" aria-label="Notebook versions">
    <h4>Notebook versions</h4>
    <LoadError request={request} label="notebook versions" loading />
    {versions?.length === 0 && <p className="subtext">No versions yet. Changes to the notebook will appear here.</p>}
    <div className="rows">{versions?.map(entry => <ExpandableRow key={entry.version}
      title={<><span>Version {entry.version}</span>{entry === current && <span className="tag">Current</span>}</>}
      sub={<div className="row-sub">{notebookAuthorText(entry, whenLabel)} · {entry.at
        ? <time dateTime={entry.at}>Saved {whenLabel(entry.at)}</time> : 'Unknown time'}</div>}
      meta={diffCountText(entry.diff) || undefined}>
      <NotebookDiff diff={entry.diff} label={`Changes in version ${entry.version}`} />
      {!entry.diff && entry.text && <Markdown className="notebook-notes" text={entry.text} />}
      {entry !== current && <Button small icon="undo" disabled={saving}
        onClick={() => onRestore(entry.version)}>Restore version {entry.version}</Button>}
    </ExpandableRow>)}</div>
  </section>;
}

function NotebookReview({ text, onReviewed }) {
  return <div className="notebook-review">
    <p role="status">The notebook changed while you were editing. Review the latest notes below. Your draft is still here.</p>
    {text ? <Markdown className="notebook-notes" text={text} /> : <p>The notebook is now empty.</p>}
    <Button small onClick={onReviewed}>Keep editing my draft</Button>
  </div>;
}

export function BotNotebook({ bot, limit = 8000, onAction }) {
  const { lookFor } = useBotProfiles();
  const paint = facePaint(lookFor(bot.id).color);
  const [draft, setDraft] = useState(null);
  const [preview, setPreview] = useState(false);
  const [history, setHistory] = useState(false);
  const editor = useRef(null);
  const editButton = useRef(null);
  const notice = useRef(null);
  const revision = bot.notebookRevision;
  const changed = draft && draft.revision !== revision;
  const { run, saving, error, setError } = useSubmission(async (action, payload) => {
    await onAction(bot.id, action, payload);
    setDraft(null);
    setHistory(false);
  });
  function edit(text) {
    setDraft({ text, revision });
    setPreview(false);
    setError('');
  }
  useChange(Boolean(draft && !preview && !changed), writing => { if (writing) editor.current?.focus(); });
  // Save can clear the draft before useSubmission enables the button again.
  useChange(!draft && !saving, ready => {
    if (ready && document.activeElement === document.body) editButton.current?.focus();
  });
  // Save can be a long way below a preview or an expanded version.
  useChange(!saving && (changed || error), problem => {
    if (problem) notice.current?.scrollIntoView({ block: 'nearest' });
  });

  return <section className="bot-notebook" aria-label="Notebook" aria-busy={saving}
    style={{ '--notebook-color': paint.edge ? 'var(--ink)' : paint.fill }}>
    <header className="notebook-header spread">
      <NotebookTitle paint={paint} updated={bot.notebookUpdated} unsaved={draft && draft.text !== bot.notebook} />
      {!draft && bot.notebookHasPrevious && <Button variant="text" icon="undo" iconSize={16} disabled={saving}
        aria-label="Undo last change" onClick={() => run('restore-notebook', revision)}>
        <span>Undo<span className="undo-detail"> last change</span></span>
      </Button>}
      {draft
        ? <div className="segmented" role="group" aria-label="Notebook editor">
          <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>Write</button>
          <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>Preview</button>
        </div>
        : <div className="page-actions">
          <Button icon="history" iconSize={17} aria-expanded={history} disabled={saving}
            onClick={() => setHistory(!history)}>{history ? 'Close versions' : 'Versions'}</Button>
          <Button ref={editButton} variant="primary" icon="pencil" iconSize={17} disabled={saving}
            onClick={() => edit(bot.notebook)}>Edit notebook</Button>
        </div>}
    </header>
    {(changed || error) && <div ref={notice} className="notebook-notice">
      {changed ? <NotebookReview text={bot.notebook} onReviewed={() => edit(draft.text)} /> : <FormError>{error}</FormError>}
    </div>}
    {draft
      ? <>
        <div className="notebook-sheet">
          <textarea ref={editor} hidden={preview} aria-label="Notebook" aria-describedby="notebook-hint notebook-count"
            className="bot-notebook-editor" rows={12} value={draft.text} maxLength={limit}
            placeholder="Add notes, headings or a list…" disabled={saving}
            onChange={event => { setDraft({ ...draft, text: event.target.value }); setError(''); }} />
          {preview && (draft.text.trim() ? <Markdown className="notebook-notes" text={draft.text.trim()} />
            : <p className="subtext">Saving this draft will leave the notebook empty.</p>)}
        </div>
        <div className="notebook-footer spread">
          <span className="subtext" id="notebook-hint">Saving replaces the current notes. The bot reads them at the start of every run.</span>
          <span className="subtext" id="notebook-count">{draft.text.length.toLocaleString()} of {limit.toLocaleString()} characters</span>
        </div>
        <div className="row-actions">
          <Button disabled={saving} onClick={() => { setDraft(null); setError(''); }}>Cancel</Button>
          <Button variant="primary" disabled={saving || changed} onClick={() => run('notebook', draft)}>{saving ? 'Saving…' : 'Save notebook'}</Button>
        </div>
      </>
      : <>
        {history && <NotebookHistory bot={bot} saving={saving}
          onRestore={version => run('restore-notebook-version', { version, revision })} />}
        <div className="notebook-sheet">
          {bot.notebook ? <Markdown className="notebook-notes" text={bot.notebook} />
            : <p className="row-text">Add a preference or a step you want this bot to remember. You can also teach it by sending a message.</p>}
        </div>
      </>}
  </section>;
}
