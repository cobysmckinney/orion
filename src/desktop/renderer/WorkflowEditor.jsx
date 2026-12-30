import React, { useLayoutEffect, useRef, useState } from 'react';
import { api, useChatActions } from './chat-actions.js';
import { Button, FormError, useLoader } from './ui.jsx';
import { EditorDialog, useFields, useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { repeatDraft, skillDraft } from './bot-editor.js';

const fields = [
  ['name', 'Name', 64], ['purpose', 'Purpose', 240], ['trigger', 'Trigger or schedule', 360, 2],
  ['inputs', 'Required inputs and missing context', 500, 2], ['variables', 'What changes each time', 500, 2],
  ['procedure', 'Procedure', 3800, 7], ['output', 'Expected output', 500, 2],
  ['verify', 'How to verify the result', 900, 3], ['accounts', 'Connected accounts', 320, 2],
  ['approvals', 'Required approvals', 400, 3], ['failure', 'If a step fails', 600, 3],
];
const destinations = {
  skill: { label: 'Save as skill', action: 'Save skill', hint: 'Save these instructions in this bot’s skill library.' },
  schedule: { label: 'Schedule', action: 'Choose schedule', hint: 'Choose a time and confirm the task in the schedule editor.' },
  specialist: { label: 'Create a specialist', action: 'Review new bot', hint: 'Review a new bot with its own memory and no schedule. Automatic work stays off unless you allow it.' },
};
const originalSkill = { label: 'Draft skill', action: 'Review message', hint: 'Review an unsent message asking this bot to help write a skill.' };

// Show the exact text prepared for all three destinations. Keep links,
// account references and user-supplied markup literal and inactive.
function Instructions({ text }) {
  return <section className="workflow-preview" aria-label="Preview">
    {text.trim().split(/\n\n/).map((block, index) => {
      if (index === 0 && block.startsWith('# ')) return <h3 key={index}>{block.slice(2)}</h3>;
      if (/^## (When to use|Procedure|Pitfalls|Verification)$/.test(block)) return <h4 key={index}>{block.slice(3)}</h4>;
      const label = /^(Required inputs|Changes each run|Connected accounts|Expected output|Approvals)\n/.exec(block);
      return <pre key={index}>{label && <strong>{label[0]}</strong>}{label ? block.slice(label[0].length) : block}</pre>;
    })}
  </section>;
}

function OriginalRequest({ draft }) {
  return <section className="workflow-preview" aria-label="Original request">
    <h3>Original request only</h3>
    <p>Saved preferences, follow-ups, files and approvals stay out of this draft.</p>
    {draft.instructions ? <pre>{draft.instructions}</pre> :
      <p>There’s no request text that can safely be copied. Add the instructions in the next step.</p>}
    {draft.needsContext && <p className="page-warning">{draft.attached
      ? 'Specify which files to use each time. The originals won’t be attached.'
      : 'Check for missing details before using this task again.'}</p>}
  </section>;
}

function WorkflowForm({ chatId, id, data, bot, original, close }) {
  const actions = useChatActions();
  const [destination, setDestination] = useState(data?.canLearn ? 'skill' : 'schedule');
  const [originalOnly, setOriginalOnly] = useState(!data);
  const [result, setResult] = useState(null);
  const [preview, setPreview] = useState(data?.preview);
  const [editing, setEditing] = useState(false);
  // Destination and source switches must never reconstruct an edited task
  // from a receipt, or replace its confirmed preferences with a fresh draft.
  const { values, input } = useFields(data?.fields);
  const panel = useRef(null);
  useLayoutEffect(() => {
    if (!panel.current) return;
    panel.current.scrollTop = 0;
    (editing ? panel.current.querySelector('input') : panel.current)?.focus({ preventScroll: true });
  }, [editing, originalOnly]);
  const { submit, saving, error, setError } = useSubmission(async () => {
    if (originalOnly) {
      close();
      if (destination === 'skill') actions.draftSkill(bot, skillDraft({ text: original.instructions, attached: original.attached }));
      else if (destination === 'schedule') actions.taskDraft(bot, original);
      else actions.specialistDraft(original);
      return;
    }
    const draft = await api.chats.prepareWorkflow(chatId, id, editing ? 'preview' : destination, values);
    if (editing) { setPreview(draft); setEditing(false); return; }
    if (draft.saved) { setResult(draft); return; }
    const handoff = { name: draft.name, instructions: draft.instructions, workflow: true, needsContext: true };
    close();
    if (destination === 'schedule') actions.taskDraft(draft.owner, handoff);
    else actions.specialistDraft(handoff);
  });
  if (result) return <>
    <p role="status">Saved “{result.name}” as a skill for this bot.</p>
    {!result.recorded && <p role="alert">The skill was saved, but this chat’s history could not be updated.</p>}
    <div className="editor-actions">
      <Button onClick={() => { close(); actions.openLibrary(result.owner, 'skill', result.name); }}>View skills</Button>
      <Button variant="primary" autoFocus onClick={close}>Done</Button>
    </div>
  </>;
  // Saving a skill needs learning. A drafted message only asks for one.
  const noSkill = !originalOnly && data?.canLearn === false;
  const choices = originalOnly ? { ...destinations, skill: originalSkill } : destinations;
  return <form className="editor workflow-form" onSubmit={submit} aria-busy={saving}>
    {data && !editing && <div className="workflow-source spread">
      <div className="segmented" role="group" aria-label="Source">
        <button type="button" disabled={saving} aria-pressed={!originalOnly}
          onClick={() => {
            setError('');
            setOriginalOnly(false);
            if (destination === 'skill' && !data.canLearn) setDestination('schedule');
          }}>Reviewed instructions</button>
        <button type="button" disabled={saving} aria-pressed={originalOnly}
          onClick={() => { setError(''); setOriginalOnly(true); }}>Original request only</button>
      </div>
      {!originalOnly && <Button variant="text" icon="pencil" disabled={saving}
        onClick={() => { setError(''); setEditing(true); }}>Edit details</Button>}
    </div>}
    <div className="workflow-scroll" ref={panel} tabIndex={editing ? undefined : 0}
      role="region" aria-label={editing ? 'Edit details' : 'Task preview'}>
      {editing ? <fieldset disabled={saving}>
        <p className="subtext">Remove anything private and specify the inputs to confirm each time.</p>
        {fields.map(([key, label, maxLength, rows]) => <label key={key} className="field">
          <span>{label}</span>
          {rows ? <textarea {...input(key)} name={key} required rows={rows} maxLength={maxLength} />
            : <input {...input(key)} name={key} required maxLength={maxLength} autoComplete="off" />}
        </label>)}
      </fieldset> : originalOnly ? <OriginalRequest draft={original} /> : <>
        <p className="caption">Check for missing inputs. Attachments, previous approvals and pending corrections stay in the chat.</p>
        <Instructions text={preview.instructions} />
      </>}
    </div>
    {!editing && <div className="workflow-destination">
      <div className="segmented" role="group" aria-label="Destination">
        {Object.entries(choices).map(([value, { label }]) =>
          <button key={value} type="button" aria-pressed={destination === value}
            disabled={saving || (value === 'skill' && noSkill)}
            onClick={() => { setError(''); setDestination(value); }}>{label}</button>)}
      </div>
      {noSkill && <p className="caption">Skill saving is unavailable while learning is off.</p>}
      <p className="caption" aria-live="polite">{choices[destination].hint}</p>
    </div>}
    <FormError>{error}</FormError>
    <div className="editor-actions">
      <Button variant="text" disabled={saving} onClick={close}>Cancel</Button>
      <Button disabled={saving} type="submit" variant="primary">{saving ? 'Checking…' : editing
        ? 'Preview instructions' : choices[destination].action}</Button>
    </div>
  </form>;
}

export function WorkflowEditor({ chatId, id, bot, request, close }) {
  const review = useLoader(async () => {
    if (!id) return null;
    const data = await api.chats.workflow(chatId, id);
    if ((data.owner ?? MAIN_BOT) !== (bot ?? MAIN_BOT)) throw new Error('Reopen the conversation with the original bot.');
    const preview = await api.chats.prepareWorkflow(chatId, id, 'preview', data.fields);
    return { ...data, preview };
  }, null, id);
  return <EditorDialog className="task-dialog reply-editor workflow-editor" label="Reuse this task" initialFocus=".workflow-scroll" onCancel={close}>
    <h2>Reuse this task</h2>
    {id && <LoadError request={review} label="reviewed instructions" loading />}
    {!id || review.data || review.error ? <WorkflowForm key={review.data ? 'reviewed' : 'original'} chatId={chatId} id={id} bot={bot} data={review.data}
      original={review.data?.original ?? repeatDraft(request)} close={close} /> :
      <Button onClick={close}>Cancel</Button>}
  </EditorDialog>;
}
