import React, { useRef, useState } from 'react';
import { diffCountText, notebookAuthorText } from './bots-view.js';
import { MAIN_BOT } from './bot-appearance.js';
import { useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { Markdown } from './Markdown.jsx';
import { NotebookDiff, useNotebookVersions } from './ScheduleParts.jsx';
import { Button, Empty, ExpandableRow, FormError, PageHeader, useChange, useMinute, whenLabel } from './ui.jsx';

function Updated({ at }) {
  const now = useMinute();
  return <time dateTime={at}>Updated {whenLabel(at, Math.max(now, Date.parse(at)))}</time>;
}

// Load the kept versions only while the list is open. Each row can be
// expanded independently to compare changes without losing your place.
function NotebookHistory({ bot, onRestore, saving }) {
  const request = useNotebookVersions(bot);
  const { versions, revision } = request.data ?? {};
  // A change can be saved even if its history entry could not be written.
  const latest = versions?.[0];
  const current = latest?.text === bot.notebook ? latest : null;
  return <section className="bot-notebook-history" aria-label="Standing instruction versions">
    <h3 className="section-title">Standing instruction versions</h3>
    <LoadError request={request} label="notebook versions" loading />
    {versions?.length === 0 && <Empty title="No versions yet">Changes to these instructions will appear here.</Empty>}
    <div className="rows">{versions?.map(entry => <ExpandableRow key={entry.version}
      title={<><span>Version {entry.version}</span>{entry === current && <span className="tag">Current</span>}</>}
      sub={<div className="row-sub">{notebookAuthorText(entry, whenLabel)} · {entry.at
        ? <time dateTime={entry.at}>Saved {whenLabel(entry.at)}</time> : 'Unknown time'}</div>}
      meta={diffCountText(entry.diff) || undefined}>
      <NotebookDiff diff={entry.diff} label={`Changes in version ${entry.version}`} />
      {!entry.diff && entry.text && <Markdown className="notebook-notes" text={entry.text} />}
      {entry !== current && <Button small icon="undo" disabled={saving || revision !== bot.notebookRevision}
        onClick={event => onRestore(event.currentTarget, entry.version)}>Restore version {entry.version}</Button>}
    </ExpandableRow>)}</div>
  </section>;
}

function NotebookReview({ text, onReviewed }) {
  return <div className="notebook-review">
    <p role="status">The instructions changed while you were editing. Review the latest version below. Your draft is still here.</p>
    {text ? <Markdown className="notebook-notes" text={text} /> : <p>The saved instructions are now empty.</p>}
    <Button small onClick={onReviewed}>Keep editing my draft</Button>
  </div>;
}

function NotebookText({ text, preview }) {
  if (text) return <Markdown className="notebook-notes" text={text} />;
  if (preview) return <p className="subtext">Saving this draft will clear the standing instructions.</p>;
  return <p className="subtext">No instructions yet. Add a lasting preference or an exclusion here.</p>;
}

export function BotNotebook({ bot, limit = 8000, onAction }) {
  const [draft, setDraft] = useState(null);
  const [preview, setPreview] = useState(false);
  const [history, setHistory] = useState(false);
  const editor = useRef(null);
  const editButton = useRef(null);
  const notice = useRef(null);
  const submitter = useRef(null);
  const revision = bot.notebookRevision;
  const changed = draft && draft.revision !== revision;
  const { run, saving, error, setError } = useSubmission(async (button, action, payload) => {
    submitter.current = button;
    await onAction(bot.id, action, payload);
    submitter.current = null;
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
  useChange(!draft && !saving && !error, ready => {
    if (ready && document.activeElement === document.body) editButton.current?.focus();
  });
  // A quick failure can arrive before the disabled button loses focus.
  // Leave the keyboard alone if the user has moved to another control.
  useChange(!saving && (changed || error), problem => {
    if (!problem) return;
    if (document.activeElement === document.body || document.activeElement === submitter.current) {
      notice.current?.focus({ preventScroll: true });
    }
    notice.current?.scrollIntoView({ block: 'nearest' });
  });

  return <section className="bot-notebook" aria-label="Standing instructions" aria-busy={saving}>
    <h2 className="section-title memory-heading">Standing instructions</h2>
    <PageHeader description={bot.id === MAIN_BOT
      ? 'Gizmo can use these instructions in its own chats and scheduled tasks. Only you can edit them here.'
      : 'This bot can use these instructions in its chats and tasks. Automatic missions can read them but cannot change them.'}>
      {draft
        ? <div className="segmented" role="group" aria-label="Standing instruction editor">
          <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>Write</button>
          <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>Preview</button>
        </div>
        : <>
          <Button icon="history" iconSize={15} aria-expanded={history} disabled={saving}
            onClick={() => setHistory(!history)}>{history ? 'Close versions' : 'Versions'}</Button>
          <Button ref={editButton} variant="primary" icon="pencil" iconSize={16} disabled={saving}
            onClick={() => edit(bot.notebook)}>Edit instructions</Button>
        </>}
    </PageHeader>
    {(changed || error) && <div ref={notice} tabIndex={-1} className="notebook-notice">
      {changed ? <NotebookReview text={bot.notebook} onReviewed={() => edit(draft.text)} /> : <FormError>{error}</FormError>}
    </div>}
    {!draft && history && <>
      <NotebookHistory bot={bot} saving={saving}
        onRestore={(button, version) => run(button, 'restore-notebook-version', { version, revision })} />
      <h3 className="section-title">Current instructions</h3>
    </>}
    <div className="notebook-content">
      {draft && <textarea ref={editor} hidden={preview} aria-label="Standing instructions" aria-describedby="notebook-hint notebook-count"
        className="bot-notebook-editor" rows={12} value={draft.text} maxLength={limit}
        placeholder="For North Star Ledger, skip canceled rows." disabled={saving}
        onChange={event => { setDraft({ ...draft, text: event.target.value }); setError(''); }} />}
      {(!draft || preview) && <NotebookText text={draft ? draft.text.trim() : bot.notebook} preview={Boolean(draft)} />}
    </div>
    {draft ? <>
      <div className="notebook-hints spread caption">
        <span id="notebook-hint">Saving replaces the current instructions. Keep reusable steps in Skills and progress in task history.</span>
        <span id="notebook-count">{draft.text.length.toLocaleString()} of {limit.toLocaleString()} characters</span>
      </div>
      <div className="editor-actions">
        {draft.text !== bot.notebook && <span className="subtext">Unsaved changes</span>}
        <Button variant="text" disabled={saving} onClick={() => { setDraft(null); setError(''); }}>Cancel</Button>
        <Button variant="primary" disabled={saving || changed} onClick={event => run(event.currentTarget, 'notebook', draft)}>{saving ? 'Saving…' : 'Save instructions'}</Button>
      </div>
    </> : (bot.notebookUpdated || bot.notebookHasPrevious) && <footer className="notebook-footer wrap-row caption">
      {bot.notebookUpdated && <Updated at={bot.notebookUpdated} />}
      {bot.notebookHasPrevious && <Button variant="text" icon="undo" iconSize={15} disabled={saving}
        onClick={event => run(event.currentTarget, 'restore-notebook', revision)}>Undo last change</Button>}
    </footer>}
  </section>;
}
