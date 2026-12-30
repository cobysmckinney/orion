import React, { useLayoutEffect, useRef, useState } from 'react';
import { api, useChatActions } from './chat-actions.js';
import { Button, Select, useLoader } from './ui.jsx';
import { EditorDialog, useFields, useSubmission } from './EditorForm.jsx';
import { ProcedureEditor } from './GroupWorkflows.jsx';
import { LoadError } from './LoadError.jsx';

const fields = [
  ['name', 'Name', 64], ['purpose', 'Purpose', 240], ['trigger', 'Trigger or schedule', 360, 2],
  ['inputs', 'Required inputs', 500, 2], ['variables', 'What changes each time', 500, 2],
  ['procedure', 'Procedure', 3800, 7], ['output', 'Expected output', 500, 2],
  ['verify', 'How to verify the result', 900, 3], ['accounts', 'Connected accounts', 320, 2],
  ['approvals', 'Required approvals', 400, 3], ['failure', 'If a step fails', 600, 3],
];
const destinations = [
  ['skill', 'Skill', 'Save skill'], ['schedule', 'Scheduled task', 'Choose schedule'], ['specialist', 'Specialist', 'Review new bot'],
];

export function WorkflowPreview({ instructions }) {
  return <section aria-label="Preview" className="workflow-preview">
    <p role="status">Preview only. No tools ran and no accounts were accessed.</p>
    {instructions.trim().split(/\n\n/).map((block, index) => {
      // Render the skill's headings. Keep user-supplied links, markup
      // and account references literal and inactive in this preview.
      if (index === 0 && block.startsWith('# ')) return <h3 key={index}>{block.slice(2)}</h3>;
      if (/^## (When to use|Procedure|Pitfalls|Verification)$/.test(block)) return <h4 key={index}>{block.slice(3)}</h4>;
      return <pre key={index}>{block}</pre>;
    })}
  </section>;
}

function SavedProcedure({ result, owner, close }) {
  const [undone, setUndone] = useState(false);
  const { run, saving, error } = useSubmission(async () => {
    await api.learning.forgetGroupDuties(owner, result.id);
    setUndone(true);
  });
  return <>
    <p role="status">{undone ? 'Workflow removed.' : 'Saved “' + result.name + '”. Review or edit it under Skills for this bot.'}</p>
    {error && <p role="alert">{error}</p>}
    <div className="editor-actions">
      {!undone && <Button disabled={saving} onClick={() => run()}>Undo</Button>}
      <Button variant="primary" disabled={saving} onClick={close}>Done</Button>
    </div>
  </>;
}

function WorkflowForm({ chatId, id, data, close }) {
  const actions = useChatActions();
  const choices = [
    ...(data.duties ? [['duties', 'Group duties', 'Save duties']] : []),
    ...(data.procedure ? [['procedure', 'Group workflow']] : []),
    ...destinations,
  ];
  const suggested = data.procedure?.earlier ? 'procedure' : data.canSaveSkill || choices[0][0] !== 'skill' ? choices[0][0] : 'schedule';
  const [destination, setDestination] = useState(suggested);
  const duties = destination === 'duties';
  const [result, setResult] = useState(null);
  const [preview, setPreview] = useState(null);
  const { values, input } = useFields(data.fields);
  const panel = useRef(null);
  const first = useRef(null);
  useLayoutEffect(() => {
    if (!panel.current) return;
    panel.current.scrollTop = 0;
    (preview ? panel : first).current?.focus({ preventScroll: true });
  }, [preview]);
  const { run, submit, saving, error } = useSubmission(async (check = false) => {
    const draft = await api.chats.prepareWorkflow(chatId, id, check ? 'preview' : destination, duties ? { name: values.name } : values);
    if (check) { setPreview(draft); return; }
    if (draft.saved) { setResult(draft); return; }
    const handoff = { name: draft.name, instructions: draft.instructions, workflow: true, needsContext: true };
    close();
    if (destination === 'schedule') actions.taskDraft(draft.owner, handoff);
    else actions.specialistDraft(handoff);
  });
  const choose = <label className="field"><span>Save as</span>
    <Select ref={first} value={destination} onChange={event => setDestination(event.target.value)}>
      {choices.map(([value, label]) => <option key={value} value={value} disabled={value === 'skill' && !data.canSaveSkill}>{label}</option>)}
    </Select>
  </label>;
  if (result?.procedure) return <SavedProcedure result={result} owner={data.owner} close={close} />;
  if (result?.dismissed) return <>
    <p role="status">Suggestion dismissed. You can still save a workflow yourself.</p>
    <div className="editor-actions"><Button onClick={close}>Done</Button></div>
  </>;
  if (destination === 'procedure') {
    const decide = async (decision, fields = {}) => setResult(await api.chats.prepareWorkflow(chatId, id, decision, fields));
    return <ProcedureEditor initial={data.procedure} choose={choose} close={close} approve={edit => decide('procedure', edit)} dismiss={decide} />;
  }
  if (result?.duties) return <>
    <p role="status">Saved “{result.name}”. Invite the group again and choose Assign duties to reuse it.</p>
    <div className="editor-actions"><Button variant="primary" onClick={close}>Done</Button></div>
  </>;
  if (result) return <>
    <p role="status">Saved “{result.name}” as a skill for this bot.</p>
    {!result.recorded && <p role="alert">The skill was saved, but this chat’s history could not be updated.</p>}
    <div className="editor-actions">
      <Button onClick={() => { close(); actions.openLibrary(result.owner, 'skill', result.name); }}>View skills</Button>
      <Button variant="primary" onClick={close}>Done</Button>
    </div>
  </>;
  return <form className="editor workflow-form" onSubmit={submit} aria-busy={saving}>
    <div className="workflow-scroll" ref={panel} tabIndex={preview ? 0 : undefined}
      role={preview ? 'region' : undefined} aria-label={preview ? 'Workflow instructions' : undefined}>
      {preview ? <WorkflowPreview instructions={preview.instructions} /> : <fieldset disabled={saving}>
      <p className="subtext">Review the steps from this task. Fill in the details and remove anything private.</p>
      {choose}
      {!data.canSaveSkill && <p className="caption">Your administrator has disabled skill saving.</p>}
      {destination === 'schedule' && <p className="caption">Choose and confirm the actual schedule on the next screen. No task starts here.</p>}
      {destination === 'specialist' && <p className="caption">A new bot gets only these instructions. It starts with its own memory and no inherited approvals.</p>}
      {duties && <section aria-label="Duties from this reply" className="workflow-duties">
        <p>Keep these duties for this bot’s next invitation to the same group. Each use is your choice.</p>
        {data.duties.map(row => <p key={row.botId}><strong>@{row.handle}</strong> · {row.duty}</p>)}
      </section>}
      {fields.filter(([key]) => !duties || key === 'name').map(([key, label, maxLength, rows]) => <label key={key} className="field">
        <span>{label}</span>
        {rows ? <textarea {...input(key)} required rows={rows} maxLength={maxLength} />
          : <input {...input(key)} required maxLength={maxLength} autoComplete="off" />}
      </label>)}
      </fieldset>}
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="editor-actions">
      <Button variant="text" disabled={saving} onClick={close}>Cancel</Button>
      {preview ? <Button disabled={saving} onClick={() => setPreview(null)}>Edit details</Button>
        : !duties && <Button disabled={saving} onClick={() => run(true)}>Preview instructions</Button>}
      <Button disabled={saving} type="submit" variant="primary">{saving ? 'Checking…' : choices.find(item => item[0] === destination)[2]}</Button>
    </div>
  </form>;
}

export function WorkflowEditor({ chatId, id, close }) {
  const request = useLoader(() => api.chats.workflow(chatId, id), null, id);
  return <EditorDialog className="task-dialog reply-editor workflow-editor" label="Save workflow" onCancel={close}>
    <h2>Save workflow</h2>
    <LoadError request={request} label="workflow" loading />
    {request.data ? <WorkflowForm chatId={chatId} id={id} data={request.data} close={close} /> :
      <Button onClick={close}>Cancel</Button>}
  </EditorDialog>;
}
