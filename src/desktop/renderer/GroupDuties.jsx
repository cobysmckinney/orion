import React, { useState } from 'react';
import { dutySeats, invitedDuties, MAX_DUTY, sameSeat } from '../../bot-duties.js';
import { MAX_INVITES } from '../../bot-mentions.js';
import { api } from './chat-actions.js';
import { EditorDialog, EditorForm, useSubmission } from './EditorForm.jsx';
import { Button, ConfirmButton, Field, FormError, useLoader } from './ui.jsx';
import { LoadError } from './LoadError.jsx';
import { ProcedureReview } from './GroupWorkflows.jsx';

function SavedDuties({ botId, invited, selected, choose }) {
  const request = useLoader(() => api.learning.groupDuties(botId), null, botId);
  const { run, saving, error } = useSubmission(async id => {
    request.setData(await api.learning.forgetGroupDuties(botId, id));
    if (selected === id) choose(null);
  }, request.reload);
  return <>
    <LoadError request={request} label="saved duties" />
    <FormError>{error}</FormError>
    {!!request.data?.length && <details className="saved-duties">
      <summary>Saved duties for this bot</summary>
      {request.data.map(item => {
        const plan = { duties: item.duties, savedId: item.id, ...(item.independent && { independent: true }) };
        const usable = item.usable && invitedDuties(plan, invited);
        return <div className="wrap-row duty-option" key={item.id}>
          <strong>{item.name}</strong>
          <Button small disabled={!usable || saving} aria-label={`Use duties for ${item.name}`}
            onClick={() => choose(plan)}>{selected === item.id ? 'Selected' : 'Use'}</Button>
          <ConfirmButton disabled={saving} label={`Forget duties for ${item.name}`} confirmLabel="Forget these duties?"
            onConfirm={() => run(item.id)}>Forget</ConfirmButton>
          {item.procedure && <details className="duty-checklist">
            <summary>Review workflow for {item.name}</summary>
            <ProcedureReview plan={item} />
          </details>}
          {!usable && <p className="caption">Requires learning and an invitation to the same group with unchanged profiles.</p>}
        </div>;
      })}
    </details>}
  </>;
}

// The editor works on a copy. Nothing is sent or remembered here.
export function GroupDuties({ botId, invited, assignments, onChange, close }) {
  const [plan, setPlan] = useState(assignments);
  const seats = dutySeats(invited);
  const duties = plan?.duties ?? [];
  const update = (seat, duty) => {
    const other = duties.filter(item => !sameSeat(item, seat));
    if (duty) other.push({ groupId: seat.groupId, botId: seat.botId, duty });
    setPlan(other.length ? { duties: other, ...(plan?.independent && other.length > 1 && { independent: true }) } : null);
  };
  const apply = () => {
    const rows = duties.filter(row => row.duty.trim()).map(row => ({ ...row, duty: row.duty.trim() }));
    if (rows.length > MAX_INVITES) throw new Error(`Choose duties for up to ${MAX_INVITES} bots.`);
    onChange(rows.length ? { duties: rows, ...(plan.savedId && { savedId: plan.savedId }), ...(plan.independent && rows.length > 1 && { independent: true }) } : null);
    close();
  };
  return <EditorDialog label="Assign group duties" className="place-dialog group-dialog" initialFocus=".duty-fields input" onCancel={close}>
    <EditorForm onSubmit={apply} submitLabel="Apply to message" onCancel={close} className="duty-editor"
      actions={!!duties.length && <Button variant="text" onClick={() => setPlan(null)}>Clear duties</Button>}>
      <h2>Assign group duties</h2>
      <p className="subtext">Everyone invited in this message can see these duties. Leave any blank to let that bot choose its part. Guests can only read.</p>
      <SavedDuties botId={botId ?? null} invited={invited} selected={plan?.savedId} choose={setPlan} />
      {plan?.savedId && <p className="caption">A saved checklist goes only to the lead and the bots with duties. Changing the split here leaves the checklist out.</p>}
      <div className="duty-fields vstack">
        {seats.map(seat => <Field key={seat.botId} label={`Duty for @${seat.handle}`}>
          <input autoComplete="off" maxLength={MAX_DUTY} value={duties.find(row => sameSeat(row, seat))?.duty ?? ''}
            onChange={event => update(seat, event.target.value)} placeholder="What should this bot check or return?" />
        </Field>)}
      </div>
      {duties.length > 1 && <label className="wrap-row">
        <input type="checkbox" checked={!!plan?.independent} onChange={event => setPlan({ duties, ...(event.target.checked && { independent: true }) })} />
        Review independently before comparing findings
      </label>}
      <p className="caption">If the split works well, choose Save workflow in the reply’s actions to keep it.</p>
    </EditorForm>
  </EditorDialog>;
}
