// The form is the whole input to teaching. It never inspects the page,
// reads a field in it or listens to browser events.
import React, { useLayoutEffect, useRef, useState } from 'react';
import { TEACHING_LIMITS as limits } from '../ipc/contract.js';
import { api } from './chat-actions.js';
import { Button, FormError, Select } from './ui.jsx';
import { IconButton } from './Icons.jsx';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { focusIsLost } from './focus-policy.js';
import { WorkflowPreview } from './WorkflowEditor.jsx';
import { plural } from './text-format.js';

const kinds = { step: 'Action', input: 'Input name', check: 'Check', signin: 'Sign-in pause' };
const examples = { step: 'Choose Export CSV', input: 'report_week', check: 'The displayed week matches' };

function StepFields({ step, number, onChange }) {
  const { kind, text } = step;
  const label = number ? `Step ${number}` : 'New step';
  return <>
    <Select aria-label={`${label} type`} value={kind} onChange={event => onChange({ kind: event.target.value, text: '' })}>
      {Object.entries(kinds).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
    </Select>
    {kind === 'signin' ? <span className="teaching-pause">Wait for the user to sign in.</span> :
      <input aria-label={`${label} ${kinds[kind].toLowerCase()}`} type="text" required value={text} placeholder={examples[kind]}
        autoComplete="off" maxLength={kind === 'input' ? limits.input : limits.text}
        {...(kind === 'input' && { pattern: '[a-z][a-z0-9_]*', title: 'Start with a lowercase letter. Use lowercase letters, digits and underscores.' })}
        onChange={event => onChange({ kind, text: event.target.value })} />}
  </>;
}

function ConfirmStep({ tabId, session, onConfirm }) {
  const [step, setStep] = useState({ kind: 'step', text: '' });
  const { submit, saving, error } = useSubmission(() => onConfirm(() => api.browser.confirmTeachingStep(tabId, session.id, session.count, step)));
  if (session.count >= limits.steps) return <p>Step limit reached. Stop and review to edit the draft.</p>;
  return <form onSubmit={submit} aria-busy={saving} aria-label="Confirm a teaching step">
    <fieldset disabled={saving} className="teaching-fields wrap-row">
      <StepFields step={step} onChange={setStep} />
      <Button type="submit" small variant="primary" disabled={step.kind !== 'signin' && !step.text.trim()}>Confirm step</Button>
    </fieldset>
    <p className="caption">{step.kind === 'input' ? 'Name the input. The bot will ask for its value each time.' :
      step.kind === 'signin' ? 'Confirm to pause teaching while you sign in.' :
      'Only confirmed descriptions are kept. Leave out private details, links and values.'}</p>
    <FormError>{error}</FormError>
  </form>;
}

function TeachingReview({ tabId, session, botName, draft, setDraft, close }) {
  const [preview, setPreview] = useState(null);
  const panel = useRef(null);
  // What to focus once the changed list is on screen: { key, move }.
  const nextFocus = useRef(null);
  const { run, saving, error, setError } = useSubmission(async action => {
    if (action === 'discard') return api.browser.teachingAction(tabId, session.id, 'discard');
    if (action === 'save') return api.browser.saveTeaching(tabId, session.id, preview.previewId);
    const steps = draft.steps.map(({ kind, text }) => ({ kind, text }));
    setPreview(await api.browser.previewTeaching(tabId, session.id, { ...draft, steps }));
  });
  const { steps } = draft;
  const change = (key, value) => setDraft({ ...draft, [key]: value });
  const move = (index, offset) => {
    const next = [...steps];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    nextFocus.current = { key: steps[index].key, move: offset < 0 ? 'up' : 'down' };
    change('steps', next);
  };
  const add = kind => {
    const key = crypto.randomUUID();
    nextFocus.current = { key };
    change('steps', [...steps, { kind, text: '', key }]);
  };
  // Never leave focus on the next step's own Remove button. Holding Enter
  // would go on to delete that one too.
  const remove = index => {
    nextFocus.current = { key: (steps[index + 1] ?? steps[index - 1])?.key };
    change('steps', steps.toSpliced(index, 1));
  };
  useLayoutEffect(() => {
    if (!nextFocus.current) return;
    const { key, move } = nextFocus.current;
    nextFocus.current = null;
    const row = panel.current.querySelector('.teaching-steps').children[steps.findIndex(step => step.key === key)];
    const target = move ? row?.querySelector(`[data-move=${move}]:enabled`) ?? row?.querySelector('[data-move]:enabled')
      : row?.querySelector('input') ?? row?.querySelector('select');
    (target ?? panel.current.querySelector('.teaching-add button'))?.focus();
  }, [steps]);
  useLayoutEffect(() => {
    panel.current.scrollTop = 0;
    (preview ? panel.current : panel.current.querySelector('input'))?.focus({ preventScroll: true });
  }, [preview]);
  return <EditorDialog label="Review browser skill" className="task-dialog reply-editor workflow-editor teaching-review"
    initialFocus="input" onCancel={close}>
    <h2>Review browser skill</h2>
    <p className="subtext">Save to {botName}’s skills. Saving starts no task and grants no approvals.</p>
    <form className="editor workflow-form" aria-busy={saving} onKeyDown={event => {
      // Focus follows a moved or removed step. A held Enter would go on to
      // move it back, or to preview the list.
      if (event.key === 'Enter' && event.repeat) event.preventDefault();
    }} onSubmit={event => {
      event.preventDefault();
      if (!preview) run('preview');
    }}>
      <div className="workflow-scroll" ref={panel} tabIndex={preview ? 0 : undefined}
        role={preview ? 'region' : undefined} aria-label={preview ? 'Workflow instructions' : undefined}>
        {preview ? <WorkflowPreview instructions={preview.instructions}><p role="status">Preview only. No tools ran and no accounts were accessed.</p></WorkflowPreview> : <fieldset disabled={saving}>
          <label className="field"><span>Skill name</span>
            <input value={draft.name} onChange={event => change('name', event.target.value)} maxLength={limits.name}
              autoComplete="off" required placeholder="Weekly export" />
          </label>
          <label className="field"><span>Purpose</span>
            <input value={draft.purpose} onChange={event => change('purpose', event.target.value)} maxLength={limits.purpose}
              autoComplete="off" required placeholder="Export the weekly activity report as CSV" />
          </label>
          <h3>Steps</h3>
          <p className="caption">Remove private details. Use input names for values that change and add checks for the result.</p>
          <ol className="teaching-steps">
            {steps.map((step, i) => <li key={step.key} className="teaching-fields wrap-row">
              <span className="teaching-number">{i + 1}</span>
              <StepFields step={step} number={i + 1} onChange={value => change('steps', steps.with(i, { ...value, key: step.key }))} />
              <div className="hstack">
                <IconButton label={`Move step ${i + 1} up`} icon="chevron" className="teaching-up" data-move="up" disabled={!i} onClick={() => move(i, -1)} />
                <IconButton label={`Move step ${i + 1} down`} icon="chevron" data-move="down" disabled={i === steps.length - 1} onClick={() => move(i, 1)} />
                <IconButton label={`Remove step ${i + 1}`} icon="trash" onClick={() => remove(i)} />
              </div>
            </li>)}
          </ol>
          <div className="wrap-row teaching-add">
            <Button small icon="plus" disabled={steps.length >= limits.steps} onClick={() => add('step')}>Add step</Button>
            <Button small icon="plus" disabled={steps.length >= limits.steps} onClick={() => add('check')}>Add check</Button>
          </div>
        </fieldset>}
      </div>
      <FormError>{error}</FormError>
      <div className="editor-actions">
        <Button variant="text" disabled={saving} onClick={() => run('discard')}>Discard</Button>
        {preview ? <>
          <Button disabled={saving} onClick={() => { setError(''); setPreview(null); }}>Edit steps</Button>
          <Button variant="primary" disabled={saving} onClick={() => run('save')}>Save skill</Button>
        </> : <>
          <Button disabled={saving} onClick={close}>Back to page</Button>
          <Button type="submit" variant="primary" disabled={saving || !steps.length}>Preview instructions</Button>
        </>}
      </div>
    </form>
  </EditorDialog>;
}

// Keyed by the takeover's teaching id. An unconfirmed description, edited
// draft or delayed response can never carry over into the next session.
export function BrowserTeaching({ tabId, session, botName, selected, select, reviewing, onReview, onChat }) {
  const [draft, setDraft] = useState(null);
  const { phase, count, id } = session;
  const section = useRef(null);
  const resume = useRef(null);
  // The form for the next step replaces the one just confirmed. Keep typing
  // there, unless the user has gone to another control in the meantime.
  const moving = useRef(false);
  const advance = async act => {
    moving.current = true;
    try { return await act(); }
    catch (error) { moving.current = false; throw error; }
  };
  useLayoutEffect(() => {
    if (!moving.current) return;
    moving.current = false;
    if (!focusIsLost()) return;
    const root = section.current;
    (root.querySelector('form input') ?? resume.current ?? root.querySelector('button:enabled'))?.focus();
  }, [phase, count]);
  const { run, saving, error } = useSubmission(async action => {
    if (action === 'try') {
      await api.browser.tryTeaching(tabId, id);
      onChat(null);
    } else if (action === 'review') {
      const current = await api.browser.teachingAction(tabId, id, 'review');
      if (!draft) setDraft({ ...current, steps: current.steps.map((step, key) => ({ ...step, key })) });
      onReview(id);
    } else if (action === 'resume') await advance(() => api.browser.teachingAction(tabId, id, action));
    else await api.browser.teachingAction(tabId, id, action);
  });
  const saved = phase === 'saved';
  return <section ref={section} className="browser-teaching" aria-label="Teach a browser skill">
    <div className="wrap-row">
      <strong role="status">{saved ? `Saved “${session.name}”` :
        `${phase === 'review' ? 'Draft' : selected && phase === 'teaching' ? 'Teaching' : 'Teaching paused'} · ${plural(draft?.steps.length ?? count, 'step')}`}</strong>
      {!selected ? <Button small onClick={() => select(tabId)}>Return to tab</Button> :
        saved ? <Button small variant="primary" onClick={() => run('try')} disabled={saving}>Try it</Button> :
        <Button small disabled={saving || !count} onClick={() => run('review')}>{phase === 'review' ? 'Review draft' : 'Stop and review'}</Button>}
      <Button small variant="text" disabled={saving} onClick={() => run(saved ? 'done' : 'discard')}>{saved ? 'Done' : 'Discard'}</Button>
    </div>
    {selected && phase === 'teaching' && <ConfirmStep key={count} tabId={tabId} session={session} onConfirm={advance} />}
    {selected && phase === 'signin' && <div className="wrap-row">
      <span>Sign in on the page. No sign-in details are needed here.</span>
      <Button small ref={resume} disabled={saving} onClick={() => run('resume')}>Resume teaching</Button>
    </div>}
    {selected && saved && <p className="caption">Try it starts a separate task with the usual approvals. You keep this tab.</p>}
    <FormError>{error}</FormError>
    {reviewing && draft && <TeachingReview tabId={tabId} session={session} botName={botName} draft={draft} setDraft={setDraft} close={() => onReview(null)} />}
  </section>;
}
