import React, { useRef, useState } from 'react';
import { Button, FormError } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { WorkbookActions } from './WorkbookActions.jsx';
import { REVIEW_LIMITS } from '../../artifacts/review.js';

// The section is entered by hand. This form never reads or modifies the
// preview page and has no way to send a message.
export function FileReview({ version, workbook, active, data, preparing, save, onPrepare }) {
  const [editor, setEditor] = useState(null);
  const [selected, setSelected] = useState([]);
  const add = useRef(null);
  const { key, notes } = data;
  const chosen = notes.filter(note => !note.stale && !note.resolved && selected.includes(note.id));
  const { run, saving, error, setError } = useSubmission(async change => {
    await save({ ...change, key });
    if (change.action === 'resolve') setSelected(ids => ids.filter(id => id !== change.id));
    if (editor) { setEditor(null); add.current?.focus(); }
  });
  const edit = value => { setError(''); setEditor(value); };
  const cancel = () => { edit(null); add.current?.focus(); };
  const submit = event => {
    event.preventDefault();
    run({ ...editor, action: editor.id ? 'edit' : 'add' });
  };
  return <div className="file-review" role="group" aria-label="Local review notes" aria-busy={saving}>
    <div className="file-actions-row">
      <strong>Version {version}</strong>
      <Button small ref={add} aria-disabled={saving || preparing} aria-expanded={!!editor}
        onClick={() => { if (!saving && !preparing) editor ? cancel() : edit({ section: '', comment: '' }); }}>{editor ? 'Cancel' : 'Add note'}</Button>
      {!workbook && !editor && <Button small variant="primary" disabled={saving || preparing || !chosen.length}
        onClick={() => onPrepare({ key, notes: chosen })}>Create a revised version</Button>}
    </div>
    {workbook && active && !editor && chosen.length > 0 && <WorkbookActions disabled={saving || preparing}
      onChoose={action => onPrepare({ key, notes: chosen }, action)} />}
    {editor && <form className="file-section" onSubmit={submit} onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); if (!saving) cancel(); }
    }}>
      <label>Section or excerpt
        <textarea autoFocus rows={2} required readOnly={saving} placeholder="Page, slide, heading, cell range or excerpt"
          value={editor.section} maxLength={REVIEW_LIMITS.section} onChange={event => setEditor({ ...editor, section: event.target.value })} />
      </label>
      <label>Comment
        <textarea rows={2} required readOnly={saving} placeholder="What should change?"
          value={editor.comment} maxLength={REVIEW_LIMITS.comment} onChange={event => setEditor({ ...editor, comment: event.target.value })} />
      </label>
      <div className="file-actions-row">
        <Button small type="submit" variant="primary" disabled={saving || !editor.section.trim() || !editor.comment.trim()}>Save note</Button>
        <span className="caption">Saved locally with this conversation.</span>
      </div>
    </form>}
    <FormError>{error}</FormError>
    {!notes.length && !editor && <p className="caption">Add a note for each part you’d like to change.</p>}
    {notes.length > 0 && <ol>{notes.map(({ id, section, comment, resolved, stale, version }, index) => {
      const label = `note ${index + 1} · ${section}`;
      const disabled = preparing || saving || !!editor;
      return <li key={id}>
        <div>{!resolved && !stale && <input type="checkbox" aria-label={`Include ${label}`} disabled={disabled}
          checked={selected.includes(id)} onChange={event => setSelected(event.target.checked
            ? [...selected, id] : selected.filter(value => value !== id))} />}
          <strong>{section}</strong>
        </div>
        <p>{comment}</p>
        <div className="file-actions-row">
          <span className="caption">{stale ? `Version ${version} · Needs review` : resolved ? 'Resolved' : 'Open'}</span>
          {!stale && <>
            <Button small variant="text" disabled={disabled} aria-label={`Edit ${label}`} onClick={() => edit({ id, section, comment })}>Edit</Button>
            <Button small variant="text" disabled={disabled} aria-label={`${resolved ? 'Reopen' : 'Resolve'} ${label}`}
              onClick={() => run({ action: resolved ? 'reopen' : 'resolve', id })}>{resolved ? 'Reopen' : 'Resolve'}</Button>
          </>}
        </div>
      </li>;
    })}</ol>}
  </div>;
}
