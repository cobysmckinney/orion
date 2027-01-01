import React, { useId, useState } from 'react';
import { Button, Empty, useLoader, useMinute, useOfferedFilter, Select } from './ui.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { Icon } from './Icons.jsx';
import { EarlierRuns, RunReport } from './RunReport.jsx';
import { Confirmation } from './Dialogs.jsx';
import { LoadError } from './LoadError.jsx';
import { useSubmission } from './EditorForm.jsx';
import { formatDate } from './date-format.js';
import { MAIN_BOT } from './bot-appearance.js';
import { EXPIRED_ISSUES_PER_JOB, RUNS_KEPT_PER_JOB } from '../../run-report-text.js';
import { reviewRunCount } from '../../run-outcome.js';
import { REVIEW_KINDS, reviewLine } from '../../run-review-facts.js';
import { causesKey, causesText } from '../../run-causes.js';
import { isSuccess } from '../../outcomes.js';
import { WaitingRuns } from './WaitingRuns.jsx';
import { groupRepeats } from './review-groups.js';

const api = window.orion;
const states = {
  verified: 'Verified', submitted: 'Submitted', outcome_unknown: 'Check result',
  failed: 'Failed', not_executed: 'Did not run', unchanged: 'Unchanged',
  denied: 'Declined', skipped: 'Skipped unattended', blocked: 'Policy block', uncertain: 'Check result',
};

const decisions = {
  ready: 'Awaiting approval', checking: 'Approval open in chat', completed: 'Created and checked',
  denied: 'Declined in chat', blocked: 'Continuation blocked', failed: 'Creation failed',
  uncertain: 'Check the destination before retrying', stale: 'Proposal changed', expired: 'Proposal expired',
};

function when(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? formatDate(date, { dateStyle: 'medium', timeStyle: 'short' }) : 'Time unavailable';
}

const actionLabels = new Map([
  ['browser', 'Browser action'], ['graph_request', 'Microsoft 365 request'], ['a shell command', 'Shell command'],
  ['memory_save', 'Save memory'], ['schedule_task', 'Schedule task'], ['notify', 'Notification'],
]);

function actionLabel(label) {
  return actionLabels.get(label) ?? label.replace(/^edit_file on /, 'Edit ').replace(/^move_path on /, 'Move ')
    .replace(/^make_directory on /, 'Create folder ');
}

function Receipts({ actions }) {
  if (!actions.length) return null;
  return <><ul className="receipt-list">{actions.map(action => <li key={action.id}>
    <span className="receipt-state" data-state={action.approvalStatus ?? action.state}>{states[action.approvalStatus ?? action.state] ?? 'Check result'}</span>
    <span>{actionLabel(action.label)}
      {action.fileChecked && <span className="caption"> · File contents matched</span>}
      {action.inspectedAt && <span className="caption"> · Checked {when(action.inspectedAt)}, still uncertain</span>}
    </span>
    <span className="caption">{when(action.at)}</span>
  </li>)}</ul>
    {actions.some(action => action.state === 'submitted') && <p className="subtext">Submitted actions have no independent confirmation yet.</p>}
    {actions.some(action => action.state === 'outcome_unknown') && <p className="subtext">Check the destination before retrying. The change may already have happened.</p>}
  </>;
}

function Proposal({ item, proposal, next, disabled }) {
  const file = typeof proposal.text === 'string';
  const original = file ? proposal.filename : proposal.folder;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(original);
  const [text, setText] = useState(proposal.text);
  const changed = name !== original || text !== proposal.text;
  const valid = !!name.trim() && !/[\\/:]/.test(name) && name === name.trim() && (!file || /\.txt$/i.test(name) && !!text.trim());
  const reset = () => { setName(original); setText(proposal.text); setEditing(false); };
  const edit = changed ? { name, ...(file && { text }) } : undefined;
  return <section className="review-decision" aria-label={file ? 'Proposed text note' : 'Proposed folder'}>
    <h3>Create <bdi>{name}</bdi></h3>
    <p className="review-destination">In <code><bdi>{proposal.parent}</bdi></code></p>
    {editing ? <fieldset className="review-edit" disabled={disabled}>
      <label className="field">
        <span>{file ? 'New file name ending in .txt' : 'New folder name'}</span>
        <input autoFocus maxLength={100} value={name} onChange={event => setName(event.target.value)} />
      </label>
      {file && <label className="field">
        <span>Note to create</span>
        <textarea rows={5} maxLength={700} value={text} onChange={event => setText(event.target.value)} />
        <small>Plain text only. Leave out links, personal information and credentials.</small>
      </label>}
      {!valid && <p role="alert">Enter a name without a path{file ? ' and add the text for this note' : ''}.</p>}
    </fieldset> : file && <pre className="proposed-note">{proposal.text}</pre>}
    <p>{item.bot} will ask again in chat before creating just this {file ? 'note' : 'folder'}. This won’t replace anything, rerun the task or change its schedule.</p>
    <div className="review-decision-actions">
      <Button small variant="primary" disabled={disabled || !valid} onClick={() => next.run(proposal.ticket, edit)}>
        {next.saving ? 'Opening approval…' : 'Approve and continue'}
      </Button>
      {editing ? <Button small disabled={disabled} onClick={reset}>Cancel edit</Button>
        : <Button small disabled={disabled} onClick={() => setEditing(true)}>Edit</Button>}
      <span className="caption">Expires {when(proposal.expiresAt)}</span>
    </div>
  </section>;
}

function ReviewDecision({ item, run, next, disabled }) {
  const now = useMinute();
  const proposal = run.continuation;
  const state = proposal?.state === 'ready' && Date.parse(proposal.expiresAt) <= now ? 'expired' : proposal?.state;
  if (state === 'ready') return <Proposal key={proposal.ticket} item={item} proposal={proposal} next={next} disabled={disabled} />;
  if (state) return <p role="status" className="review-decision" data-state={state}>
    <strong>{decisions[state]}</strong>
    {state === 'completed' && '. The original report below still shows what the scheduled run skipped.'}
    {state === 'denied' && '. This step won’t run again without new instructions.'}
    {['blocked', 'expired', 'stale', 'failed'].includes(state) && '. Check the current task and destination in chat before making a new request.'}
    {state === 'uncertain' && '. The approval was interrupted and the change may already have happened.'}
  </p>;
  if (run.review?.uncertain) return <p className="review-decision">Check the destination. The change may already have happened.</p>;
  if (run.review?.blocked) return <p className="review-decision">A policy blocked this step. Review the restrictions with the bot before changing the task.</p>;
  if (run.review?.denied) return <p className="review-decision">You declined this step. It needs new instructions to proceed.</p>;
  return null;
}

const stepStates = {
  checking: 'Approval open in chat', completed: 'Approved and run', denied: 'Declined', blocked: 'Did not run',
  failed: 'Ran with an error', uncertain: 'Check the result before running it again', stale: 'No longer available', expired: 'Expired',
};

const oneLine = text => text.replace(/\s+/g, ' ').slice(0, 100);

function SkippedSteps({ item, steps = [], next, disabled }) {
  const [opening, setOpening] = useState('');
  if (!steps.length) return null;
  return <section className="review-decision" aria-label="Skipped steps">
    <h3>{steps.length === 1 ? 'Skipped step' : 'Skipped steps'}</h3>
    <p>{item.bot} asks again in chat before running a step. This doesn’t rerun the rest of the task.</p>
    <ol className="skipped-steps">{steps.map((step, index) => <li key={step.ticket ?? index} data-state={step.state}>
      <strong>{[REVIEW_KINDS[step.kind], step.state !== 'ready' && (stepStates[step.state] ?? stepStates.uncertain)].filter(Boolean).join(' · ')}</strong>
      {step.text && <pre className="proposed-note"><code>{step.text}</code></pre>}
      {step.folder && <p className="review-destination">In <code><bdi>{step.folder}</bdi></code></p>}
      {step.state === 'ready' && <div className="review-decision-actions">
        <Button small variant="primary" disabled={disabled} aria-label={`Review and run: ${oneLine(step.text)}`}
          onClick={() => { setOpening(step.ticket); next.run(step.ticket); }}>{next.saving && opening === step.ticket ? 'Opening approval…' : 'Review and run'}</Button>
        <span className="caption">Expires {when(step.expiresAt)}</span>
      </div>}
    </li>)}</ol>
  </section>;
}

function RunDetail({ item, handlers, next, disabled }) {
  return <div className="review-details">
    <RunReport key={`${item.continuation}/${item.steps}`} id={item.id}>{(run, body) => <>
      <SkippedSteps item={item} steps={run.steps} next={next} disabled={disabled} />
      <ReviewDecision item={item} run={run} next={next} disabled={disabled} />
      {!run.actions.length && run.review?.steps?.length > 0 && <ul className="review-steps">
        {run.review.steps.map(({ status, kind }, index) => <li key={index}>{REVIEW_KINDS[kind]} · {states[status]}</li>)}
      </ul>}
      <Receipts actions={run.actions} />
      {body}
      {item.owner !== MAIN_BOT ? <Button small onClick={() => handlers.openBot(item.owner)}>Open bot conversation</Button>
        : run.sessionId && <Button small onClick={() => handlers.openSession(run.sessionId)}>Open saved run</Button>}
    </>}</RunReport>
  </div>;
}

function ReviewRow({ item, handlers, onMark, saving }) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const followUp = useSubmission(() => handlers.reviewRun(item.id));
  const next = useSubmission((ticket, edit) => handlers.continueReview(item, ticket, edit), () => setOpen(false));
  const disabled = saving || followUp.saving || next.saving;
  const ready = item.continuation === 'ready' || item.steps > 0;
  const issues = [item.steps > 0 && `${item.steps} ${item.steps === 1 ? 'step awaits' : 'steps await'} approval`, decisions[item.continuation] || (!isSuccess(item.outcome) && !item.review && item.outcome),
    !item.continuation && !item.steps && item.refused > 0 && `${item.refused} skipped for approval`, reviewLine(item.review),
    item.gaps > 0 && `${item.gaps} ${item.gaps === 1 ? 'gap' : 'gaps'}`,
    !item.gaps && item.partial && 'Incomplete coverage',
    item.errorCount > 0 && `${item.errorCount} ${item.errorCount === 1 ? 'error' : 'errors'}`].filter(Boolean);
  const causes = causesKey(item.causes) && causesText(item.causes);
  const total = item.count ?? 1 + (item.repeats?.length ?? 0);
  return <li className="review-row">
    <div className="review-meta">
      {item.bot !== item.task && <strong>{item.bot}</strong>}<span className="caption">{item.count && 'Through '}{when(item.started)}</span>
      <span className="review-status" data-state={item.continuation}>{item.count ? `${item.count} earlier ${item.count === 1 ? 'issue' : 'issues'}` : issues.join(' · ') || item.outcome}</span>
    </div>
    <h2>{item.task}{item.watch?.subject && ` · ${item.watch.subject}`}</h2>
    {causes && !open && !item.summary?.startsWith(causes) && <p className="subtext">{causes}</p>}
    {item.expired ? <p className="subtext">{item.count > 1 ? 'These reports have expired.' : 'This report has expired.'}</p>
      : <div id={detailId}>{open ? <RunDetail item={item} handlers={handlers} next={next} disabled={disabled} />
        : <p className="subtext">{item.summary || 'No written report.'}</p>}</div>}
    <EarlierRuns runs={item.repeats} />
    {followUp.error && <p role="alert">{followUp.error}</p>}
    {next.error && <p role="alert">{next.error}</p>}
    <div className="page-actions">
      {item.watch && <Button small variant="primary" icon="clock" onClick={() => handlers.openRun({ jobId: item.watch.id })}>Open watch</Button>}
      {!item.expired && <>
        <Button small variant={item.watch || item.continuation || ready ? 'outline' : 'primary'} icon="chat" disabled={disabled} onClick={() => followUp.run()}>
          {item.review || item.refused ? 'Review and edit in chat' : 'Review in chat'}</Button>
        <Button small aria-expanded={open} aria-controls={detailId} variant={!open && ready ? 'primary' : 'outline'}
          onClick={() => { next.setError(''); setOpen(!open); }}>{open ? 'Hide report' : item.steps > 0 ? 'Review steps' : item.continuation === 'ready' ? 'Review proposal' : 'View report'}</Button>
      </>}
      <Button small icon="check" disabled={disabled} onClick={() => onMark(item, true)}>
        {total > 1 ? `Mark ${total} reviewed` : ready ? 'Dismiss' : 'Mark reviewed'}
      </Button>
    </div>
  </li>;
}

export function ReviewPage({ review, handlers }) {
  const now = useMinute();
  const waiting = review.waiting ?? [];
  const waitingRuns = review.data?.waiting ?? [];
  const anyWaiting = waiting.length + waitingRuns.length > 0;
  const [last, setLast] = useState(null);
  const [limit, setLimit] = useState(25);
  const items = review.data?.items ?? [];
  const owners = new Map(items.map(item => [item.owner, item.bot]));
  const [owner, setOwner] = useOfferedFilter([...owners.keys()]);
  const filtered = owner ? items.filter(item => item.owner === owner) : items;
  const rows = groupRepeats(filtered);
  const visible = rows.slice(0, limit);
  const count = reviewRunCount(filtered);
  const { run, saving, error } = useSubmission(async (item, done) => {
    for (const { id } of [item, ...(item.repeats ?? [])]) await api.review.mark(id, done);
    setLast(done ? item : null);
    await review.reload();
  });
  return <main className="page review-page" aria-label="Needs review">
    <section aria-label={anyWaiting ? 'Waiting now' : undefined}>
      {anyWaiting && <h2>Waiting now</h2>}
      <WaitingRuns rows={waitingRuns} decide={api.review.wait} onOpenSite={review.openSite} onChanged={review.reload} />
      {waiting.length > 0 && <ul className="review-list">{waiting.map(row => {
        const minutes = Math.max(0, Math.floor((now - row.since) / 60000));
        return <li className="review-row review-wait" key={row.key}>
          <BotAvatar id={row.owner} state="waiting" size={36} />
          <div><strong>{row.bot}</strong> <span className="caption">{minutes ? `${minutes} min` : 'Just now'}</span>
            <div className="subtext">{row.reason}{row.title && row.title !== row.bot && ` · ${row.title}`}</div></div>
          <Button small onClick={() => review.openWaiting(row)}>{row.browser ? 'Open browser' : 'Open chat'}</Button>
        </li>;
      })}</ul>}
    </section>
    <div className="page-toolbar">
      {count > 0 && <h2>{anyWaiting ? 'Scheduled issues' : `${count} ${count === 1 ? 'run' : 'runs'}`}</h2>}
      {owners.size > 1 && <Select aria-label="Filter by bot" value={owner} onChange={event => setOwner(event.target.value)}>
        <option value=""><Icon name="agents" size={18} />All bots</option>
        {[...owners].map(([id, name]) => <option key={id} value={id}><BotAvatar id={id} size={24} />{name}</option>)}
      </Select>}
      <Button small icon="reload" onClick={review.reload}>Refresh</Button>
    </div>
    {visible.length > 0 && <p className="subtext">
      {visible.some(item => !item.expired) && 'Review in chat drafts a follow-up you can edit before sending. '}
      Mark reviewed dismisses the issue without running anything.
    </p>}
    <LoadError request={review} label="scheduled runs" loading />
    {error && <p role="alert">{error}</p>}
    {last && <div className="review-notice" role="status">Reviewed {last.task}
      <Button small icon="undo" disabled={saving} onClick={() => run(last, false)}>Undo</Button></div>}
    {review.data?.unreadable > 0 && <p role="alert">{review.data.unreadable} run records could not be read.</p>}
    {review.data && !items.length && !anyWaiting && !review.error && !review.data.unreadable &&
      <Empty title="You’re caught up." />}
    {visible.length > 0 && <ul className="review-list">{visible.map(item =>
      <ReviewRow key={item.id} item={item} handlers={handlers} saving={saving} onMark={run} />)}</ul>}
    {rows.length > limit && <Button small onClick={() => setLimit(limit + 25)}>Show more runs</Button>}
    {visible.some(item => item.expired) && <p className="page-note">Gizmo keeps the latest {RUNS_KEPT_PER_JOB} reports per task.
      After reports expire, the latest {EXPIRED_ISSUES_PER_JOB} issues stay listed individually. Earlier issues are grouped by task.</p>}
  </main>;
}

export function ChangesPage({ chatId, refresh }) {
  const changes = useLoader(() => api.chats.changes(chatId), refresh, chatId);
  const [confirm, setConfirm] = useState(null);
  const [notice, setNotice] = useState('');
  const { run, saving, error } = useSubmission(async () => {
    const { file, scope } = confirm;
    setConfirm(null);
    setNotice('');
    if (file) await api.chats.undoChange(chatId, scope, file.id);
    else await api.chats.clearChanges(chatId, scope);
    setNotice(file ? 'File change undone.' : 'File history cleared.');
    await changes.reload();
  });
  const { actions = [], files = [], scope } = changes.data ?? {};
  return <main className="page review-page" aria-label="Action history" aria-busy={saving}>
    <LoadError request={changes} label="action history" loading />
    {error && <p role="alert">{error}</p>}
    {notice && <p className="review-notice" role="status">{notice}</p>}
    {changes.data && <>
      <h2>Latest task</h2>
      {actions.length ? <Receipts actions={actions} /> : <p className="subtext">No recorded actions for this task.</p>}
      <div className="page-toolbar">
        <h2>File changes in this chat</h2>
        {files.length > 0 && <Button small disabled={saving} onClick={() => setConfirm({ scope })}>Clear file history</Button>}
      </div>
      <p className="subtext">Gizmo keeps plain local restore copies for eligible edits and records moves for up to seven days. These stay separate from chat saves and exports. Undo checks that the file is unchanged.</p>
      {!files.length && <Empty title="No restorable changes">New files, folders and files larger than 4 MiB are excluded.</Empty>}
      <ul className="review-list">{files.map(file => <li className="review-row" key={file.id}>
        <div className="review-meta"><strong>{file.kind === 'edit' ? 'Edited' : 'Moved'}</strong><span className="caption">{when(file.savedAt)}</span>
          {file.undoneAt ? <span>Undone</span> : <Button small disabled={saving} icon="undo" onClick={() => setConfirm({ file, scope })}>Undo {file.kind}</Button>}</div>
        <p>{file.path}</p>
        {file.originalPath && <p className="subtext">From {file.originalPath}</p>}
        {!file.undoneAt && <p className="caption">Available until {when(file.expiresAt)}</p>}
      </li>)}</ul>
    </>}
    {confirm && <Confirmation id="confirm-file-change" title={confirm.file ? 'Undo this file change?' : 'Clear file history?'}
      onCancel={() => setConfirm(null)} action={<Button variant="primary" onClick={() => run()}>{confirm.file ? 'Undo change' : 'Clear history'}</Button>}>
      {confirm.file ? confirm.file.kind === 'edit' ? `Restore the previous contents of ${confirm.file.path}?` :
        `Move ${confirm.file.path} back to ${confirm.file.originalPath}?` :
        'This permanently removes the restore copies and move history for this conversation. Your current files will stay in place.'}
    </Confirmation>}
  </main>;
}
