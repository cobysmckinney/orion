import React, { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Button } from './ui.jsx';
import { api } from './chat-actions.js';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { focusIsLost } from './focus-policy.js';

const marks = { pending: '○', in_progress: '◐', done: '✓', blocked: '!' };
const states = { pending: 'Pending', in_progress: 'In progress', done: 'Done', blocked: 'Blocked' };
const requests = { skip: 'Skip requested', up: 'Earlier priority requested', down: 'Later priority requested', instruct: 'Instructions sent' };

function StepDetails({ chatId, selected, revision, plan, busy, pausing, close }) {
  // Keep the original version open so a plan change cannot move an
  // instruction being typed to a different step with the same number.
  const { item, index } = selected;
  const [text, setText] = useState('');
  const pending = item.status === 'pending';
  const current = selected.revision && revision === selected.revision;
  // A run can end or pause while the user types. Their text stays on screen
  // with the reason until they close the step or the same run goes on.
  const waiting = !busy ? 'There’s no running task to update. Continue the conversation to work on this step.'
    : pausing ? 'The task is pausing. Resume it before changing a step.' : '';
  const outdated = waiting ? waiting + ' Copy any instructions you want to keep.'
    : !current ? 'The plan changed. Copy any instructions you want to keep and reopen the step.' : '';
  // The empty field or a button that had focus goes with the run. Go to the
  // reason, not to a button the next key press would use.
  const reason = useRef(null);
  useLayoutEffect(() => { if (outdated && focusIsLost()) reason.current?.focus(); }, [outdated]);
  const change = useSubmission(async action => {
    await api.chats.controlPlan(chatId, selected.revision, index, action, action === 'instruct' ? text.trim() : '');
    close();
  });
  const before = plan.slice(0, index).some(item => item.status === 'pending');
  const after = plan.slice(index + 1).some(item => item.status === 'pending');
  const cancel = () => { if (!change.saving) close(); };
  return <EditorDialog label={'Plan step ' + (index + 1)} className="task-dialog plan-step-dialog" onCancel={cancel}>
    <div className="spread">
      <h2>Step {index + 1} · {states[item.status]}</h2>
      <Button small disabled={change.saving} onClick={cancel}>Close</Button>
    </div>
    <p className="step-title">{item.text}</p>
    {item.status === 'in_progress' && <p>This step has already started. Send an update in the message box to change the remaining work.</p>}
    {item.status === 'blocked' && <p><strong>What’s blocking it</strong><br />{item.note || 'No reason was recorded. Check the last reply or ask for details.'}</p>}
    {item.status === 'done' && <p><strong>Reported result</strong><br />{item.note || 'Marked done without a separate result. Check the reply for details.'}</p>}
    {!!item.activity?.length && <>
      <h3>Activity while this step was current</h3>
      <ul>{item.activity.map((entry, i) => <li key={i}>{entry}</li>)}</ul>
      <p className="caption">For verification and undo, check the action history under the reply.</p>
    </>}
    {pending && waiting && !text.trim() && <p ref={reason} tabIndex={-1}>{waiting}</p>}
    {pending && (!waiting || text.trim()) && <form className="editor" aria-busy={change.saving} onSubmit={event => {
      event.preventDefault();
      if (!outdated && text.trim()) change.run('instruct');
    }}>
      {outdated && <p role="alert" ref={reason} tabIndex={-1}>{outdated}</p>}
      <label className="field">
        <span>Add instructions for this step</span>
        <textarea rows={3} maxLength={2000} value={text} onChange={event => setText(event.target.value)} readOnly={change.saving || !!outdated} />
      </label>
      <div className="wrap-row">
        <Button type="submit" small variant="primary" disabled={change.saving || !!outdated || !text.trim()}>Send instructions</Button>
      </div>
      <p className="subtext">Changes are requests. Dependencies, required checks and approvals still apply. Work already started can finish.</p>
      <fieldset disabled={change.saving || !!outdated || !!text.trim()}>
        <div className="wrap-row">
          <Button small disabled={!before} onClick={() => change.run('up')}>Move up</Button>
          <Button small disabled={!after} onClick={() => change.run('down')}>Move down</Button>
          <Button small onClick={() => change.run('skip')}>Request skip</Button>
        </div>
      </fieldset>
      {change.error && <p role="alert">{change.error}</p>}
    </form>}
  </EditorDialog>;
}

export function PlanPanel({ chatId, plan, control, busy, pausing, waiting }) {
  const [expanded, setExpanded] = useState(null);
  const [selected, setSelected] = useState(null);
  if (!plan.length && !selected) return null;
  const done = plan.filter(item => item.status === 'done').length;
  const open = expanded ?? (!waiting && (busy || done !== plan.length));
  const revision = busy && !pausing && control?.revision;
  return <section id="plan" aria-label="Plan">
    <button type="button" className="plan-head hstack" aria-expanded={open} onClick={() => setExpanded(!open)}>
      <Icon name="chevron" size={14} /> Plan <span>{done} of {plan.length} done</span>
    </button>
    {open && <ol className="plan-items">
      {plan.map((item, index) => {
        const request = revision && control.requests?.find(entry => entry.index === index);
        const label = requests[request?.action] ?? (item.status === 'pending' && revision ? 'Change' :
          item.status === 'done' ? 'Result' : item.status === 'blocked' ? 'Why?' : states[item.status]);
        return <li key={index} className={'plan-item subtext plan-' + item.status}>
          <button type="button" aria-haspopup="dialog" onClick={() => setSelected({ item, index, revision })}>
            <span className="plan-mark" aria-label={states[item.status]}>{marks[item.status] ?? '•'}</span>
            <span className="plan-text">{item.text}</span>
            <span className="plan-action">{label}</span>
          </button>
        </li>;
      })}
    </ol>}
    {selected && <StepDetails chatId={chatId} selected={selected} revision={revision} plan={plan} busy={busy} pausing={pausing} close={() => setSelected(null)} />}
  </section>;
}
