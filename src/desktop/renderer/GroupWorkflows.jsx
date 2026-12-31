import React, { useLayoutEffect, useRef, useState } from 'react';
import { MAX_DUTY } from '../../bot-duties.js';
import { PROCEDURE_FIELDS } from '../../group-workflow.js';
import { api, useChatActions } from './chat-actions.js';
import { EditorDialog, useFields, useSubmission } from './EditorForm.jsx';
import { Button, ConfirmButton, ExpandableRow, Field, FormError, useLoader, whenLabel } from './ui.jsx';
import { LoadError } from './LoadError.jsx';

function ReviewValue({ label, before, after }) {
  return <div>
    <strong>{label}</strong>
    {before !== undefined && before !== after && <del>{before}</del>}
    <div>{after}</div>
  </div>;
}

export function ProcedureReview({ original, plan }) {
  return <section aria-label="Group workflow details" className="procedure-review vstack">
    <ReviewValue label="Name" before={original?.name} after={plan.name} />
    {plan.owners.map((item, index) => <ReviewValue key={item.botId} label={item.handle ? '@' + item.handle : 'Unavailable bot'}
      before={original?.owners[index].duty} after={item.duty} />)}
    <ReviewValue label="First assessments" before={original && (original.independent ? 'Independent' : 'Shared')}
      after={plan.independent ? 'Independent' : 'Shared'} />
    {plan.procedure && PROCEDURE_FIELDS.map(([key, label]) =>
      <ReviewValue key={key} label={label} before={original?.procedure[key]} after={plan.procedure[key]} />)}
  </section>;
}

// A workflow draft never inherits approvals. The final submit is kept
// separate from the editable form so Enter first opens a preview. draft: the
// fields, held by a dialog that can show something else in between.
export function ProcedureEditor({ initial, draft, choose, close, approve, dismiss }) {
  const own = useFields(initial);
  const { values, change, input } = draft ?? own;
  const [preview, setPreview] = useState(false);
  const panel = useRef(null);
  useLayoutEffect(() => {
    panel.current.scrollTop = 0;
    if (preview) panel.current.focus();
    else panel.current.querySelector('input')?.focus({ preventScroll: true });
  }, [preview]);
  const { run, submit, saving, error } = useSubmission(async decision => {
    if (decision) return dismiss(decision);
    if (!preview) { setPreview(true); return; }
    await approve({ name: values.name, procedure: values.procedure, ...(values.independent && { independent: true }),
      duties: values.owners.map(({ groupId, botId, duty }) => ({ groupId, botId, duty })) });
  });
  const updateDuty = (index, duty) => change('owners', values.owners.with(index, { ...values.owners[index], duty }));
  return <form className="editor workflow-form procedure-editor" onSubmit={submit} aria-busy={saving}>
    <div className="workflow-scroll" ref={panel} tabIndex={preview ? 0 : undefined} role={preview ? 'region' : undefined}
      aria-label={preview ? 'Review group workflow' : undefined}>
      <fieldset disabled={saving}>
        {!preview && choose}
        <p className="caption">From the group reply on {new Date(initial.source).toLocaleString()}. Keep only instructions this group can see.</p>
        {initial.earlier && <div className="page-note">
          <p>In two separate jobs with these duties, two bots backed the same facts with different sources, including the one {whenLabel(initial.earlier)}. Review the owners, steps and checks to reuse.</p>
          {!preview && <div className="wrap-row">
            <Button small onClick={() => run('dismiss-procedure')}>Dismiss suggestion</Button>
            <Button small onClick={() => run('suppress-procedures')}>Stop suggestions for this bot</Button>
          </div>}
        </div>}
        <p className="subtext">To repeat this workflow, use its phrase and ask to work as before, or choose it when inviting the group. Invitations, schedules and approvals are separate.</p>
        {preview ? <div className="workflow-preview">
          <p role="status">Preview only. Superseded text is crossed out.</p>
          <ProcedureReview original={initial} plan={values} />
        </div> : <>
          <Field label="Name"><input required autoComplete="off" maxLength={64} {...input('name')} /></Field>
          {values.owners.map(({ botId, handle, duty }, index) =>
            <Field key={botId} label={'Duty for @' + handle}>
              <input required autoComplete="off" maxLength={MAX_DUTY} value={duty} onChange={event => updateDuty(index, event.target.value)} />
            </Field>)}
          {values.owners.length > 1 && <label className="wrap-row independent-checks"><input type="checkbox" checked={!!values.independent}
            onChange={event => change('independent', event.target.checked)} /> Review independently before comparing findings</label>}
          {PROCEDURE_FIELDS.map(([key, label, maxLength]) => {
            const field = { required: true, maxLength, name: key, autoComplete: 'off', value: values.procedure[key],
              onChange: event => change('procedure', { ...values.procedure, [key]: event.target.value }) };
            return <Field key={key} label={label}>{key === 'trigger' ? <input {...field} /> : <textarea rows={3} {...field} />}</Field>;
          })}
        </>}
      </fieldset>
    </div>
    <FormError>{error}</FormError>
    <div className="editor-actions">
      <Button variant="text" disabled={saving} onClick={close}>Cancel</Button>
      {preview && <Button disabled={saving} onClick={() => setPreview(false)}>Edit details</Button>}
      <Button disabled={saving} type="submit" variant="primary">{preview ? 'Approve and save' : 'Preview procedure'}</Button>
    </div>
  </form>;
}

// Available from the owning bot even after a group is deleted, a profile
// changes, or the user turns learning off.
export function GroupWorkflows({ botId, refresh, query }) {
  const request = useLoader(() => api.learning.workflowSettings(botId), refresh, botId);
  const [editing, setEditing] = useState(null);
  const actions = useChatActions();
  const { run, saving, error } = useSubmission(async (action, id) => {
    if (action === 'forget') {
      await api.learning.forgetGroupDuties(botId, id);
      request.reload();
      return;
    }
    const result = await api.learning.manageProcedure(botId, action, id ? { id } : {});
    if (action === 'task') actions.taskDraft(botId, { ...result, workflow: true, needsContext: true });
    else request.setData(result);
  }, request.reload);
  const plans = request.data?.plans.filter(plan => plan.name.toLowerCase().includes(query.trim().toLowerCase()));
  if (!plans?.length && !request.data?.suppressed) return <LoadError request={request} label="group workflows" />;
  return <section aria-label="Group workflows" className="group-workflows">
    <h2 className="section-title">Group workflows</h2>
    <FormError>{error}</FormError>
    {request.data.suppressed && <Button disabled={saving} onClick={() => run('resume')}>Show repeat suggestions again</Button>}
    <div className="rows">{plans.map(plan =>
      <ExpandableRow title={plan.name} key={plan.id} sub={<div className="row-sub">
        {plan.procedure ? 'Reviewed workflow' : 'Saved duties'}{plan.source && ' · From a reply ' + whenLabel(plan.source)}
      </div>}>
        {!plan.usable && <p className="page-note">{plan.disputed ? 'A result was disputed. Save a new workflow from corrected work.' :
          'Unavailable. Check learning, group membership and current bot profiles.'}</p>}
        <ProcedureReview plan={plan} />
        <div className="row-actions">
          {plan.procedure && plan.usable && <>
            <Button small disabled={saving} onClick={() => setEditing(plan)}>Edit workflow</Button>
            <Button small disabled={saving} onClick={() => run('task', plan.id)}>Draft scheduled task</Button>
          </>}
          <ConfirmButton disabled={saving} label={'Forget ' + plan.name} confirmLabel="Forget this plan?"
            onConfirm={() => run('forget', plan.id)}>Forget</ConfirmButton>
        </div>
      </ExpandableRow>)}</div>
    {editing && <EditorDialog className="task-dialog reply-editor workflow-editor" label="Edit group workflow" onCancel={() => setEditing(null)}>
      <h2>Edit group workflow</h2>
      <ProcedureEditor initial={editing} close={() => setEditing(null)} approve={async edit => {
        request.setData(await api.learning.manageProcedure(botId, 'edit', { id: editing.id, edit }));
        setEditing(null);
      }} />
    </EditorDialog>}
  </section>;
}
