import React, { useState } from 'react';
import { Button, Field, FormError, Select, useLoader } from './ui.jsx';
import { EditorDialog, useSubmission } from './EditorForm.jsx';

const author = entry => ({
  profile: 'Profile', tool: 'Bot tool', earlier: 'Earlier instructions',
  restore: `Restored revision ${entry.from}`, undo: 'Undo',
})[entry.by];
const details = entry => [entry.at ? new Date(entry.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) :
  'Unknown date', author(entry)].join(' · ');

function Instructions({ entry, title }) {
  return <section>
    <h3>{title} · Revision {entry.version}</h3>
    <p className="row-sub">{details(entry)}</p>
    {entry.text ? <div className="row-text">{entry.text}</div> :
      <p className="page-warning">Unavailable. Gizmo leaves credentials out of history.</p>}
  </section>;
}

// Fetch once per comparison. A background refresh must never change the
// revision under the user's Restore button, even for identical text.
export function InstructionHistory({ api, id, dirty, onRestored, onClose }) {
  const { data, error: loadError, reload, setData } = useLoader(() => api.bots.instructionHistory(id), null, id);
  const [version, setVersion] = useState(null);
  const [notice, setNotice] = useState('');
  const [current, ...earlier] = data?.versions ?? [];
  const selected = earlier.find(entry => entry.version === version) ?? earlier[0];
  const undo = current?.by === 'restore' && selected?.version === current.version - 1;
  const same = selected && selected.text === current.text;
  const ready = !dirty && !same && current?.text && selected?.text;
  const { submit, saving, error } = useSubmission(async () => {
    setNotice('');
    if (loadError || error) {
      setVersion(selected?.version ?? null);
      return reload();
    }
    if (!ready) return;
    const next = await api.bots.restoreInstructions(id, selected.version, data.revision, undo);
    setData(next);
    setVersion(null);
    onRestored(next.versions[0].text);
    setNotice(`${undo ? 'Undid the restore' : 'Restored revision ' + selected.version}. Saved as revision ${next.versions[0].version}.`);
  });
  const retry = loadError || error;
  return <EditorDialog className="task-dialog instruction-history" label="Instruction history" onCancel={onClose}>
    <form className="editor" onSubmit={submit} aria-busy={saving}>
      <fieldset disabled={saving}>
        <h2>Instruction history</h2>
        <p className="page-note">Restoring changes the instructions for future chats and runs. It won’t start a run or change the schedule, notebook or permissions.</p>
        {selected && <Field label="Compare with">
          <Select value={selected.version} onChange={event => { setNotice(''); setVersion(Number(event.target.value)); }}>
            {earlier.map(entry => <option key={entry.version} value={entry.version}>Revision {entry.version} · {details(entry)}</option>)}
          </Select>
        </Field>}
        {current ? <div className="instruction-comparison">
          <Instructions title="Current" entry={current} />
          {selected && <Instructions title="Earlier" entry={selected} />}
        </div> : !loadError && <p role="status">Loading history…</p>}
        {current && !selected && <p className="page-note">No earlier instructions are available.</p>}
        {selected && (dirty ? <p className="page-warning">Save or discard your instruction edits before restoring.</p> :
          same && <p className="page-note">The instructions are identical.</p>)}
        {notice && <p className="page-note" role="status">{notice}</p>}
        <FormError>{retry}</FormError>
        <div className="editor-actions">
          <Button variant="text" onClick={onClose}>Close</Button>
          {(selected || retry) && <Button type="submit" variant="primary" disabled={!retry && !ready}>
            {retry ? 'Compare again' : undo ? 'Undo' : `Restore revision ${selected.version}`}
          </Button>}
        </div>
      </fieldset>
    </form>
  </EditorDialog>;
}
