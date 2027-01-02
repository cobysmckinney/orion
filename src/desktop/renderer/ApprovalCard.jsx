import React, { useEffect, useRef, useState } from 'react';
import { CloseButton } from './Icons.jsx';
import { approvalView, canDraftAnswer } from './chat-store.js';
import { Button, SettingsLink } from './ui.jsx';
import { usePromptFocus } from './focus-policy.js';
import { approvalReasonText, skippedExplanation } from '../../run-review-facts.js';

// A question from the agent, shown inline in the chat that asked it: an
// approval for a tool call, a choice, a line of text (masked for secrets) or
// a multi-line editor. Other chats keep working while it waits.

function dismissOnEscape(dismiss) {
  return event => {
    if (event.nativeEvent.isComposing || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  };
}

function PromptHeading({ icon, title, onDismiss, action, children }) {
  return <header className="prompt-head">
    {icon && <span className="prompt-icon" aria-hidden="true">{icon}</span>}
    <div><h2 id="prompt-title">{title}</h2>{children}</div>
    {action}
    {onDismiss && <CloseButton id="dismiss" label="Dismiss question" onClick={onDismiss} />}
  </header>;
}

// The hosts a remote command will run on: the count first, production hosts
// marked, and why this approval cannot be skipped.
function TargetHosts({ targets }) {
  return <div className={`target-hosts${targets.production ? ' target-production' : ''}`} aria-label="Target hosts">
    <strong className="target-count">Runs on {targets.count} host{targets.count === 1 ? '' : 's'}
      {targets.production ? ` · ${targets.production} production` : ''}</strong>
    <ul>
      {targets.hosts.map(host => <li key={host.name} className={host.production ? 'production' : ''}>
        {host.name}{host.production && <span className="host-badge">production</span>}{host.readOnly && <span className="host-badge">read-only</span>}
        {host.destination && <small>{host.destination}</small>}
      </li>)}
      {targets.count > targets.hosts.length && <li>+{targets.count - targets.hosts.length} more</li>}
    </ul>
    {targets.reasons.map((reason, index) => <p key={index} className="target-reason">Always asks: {reason}</p>)}
  </div>;
}

// What, Where, Undo and Why: written by Gizmo's code from the call, except
// Why, the model's own reason, quoted and labelled as such. Plain text only.
function EffectLines({ lines, undoable }) {
  return <dl id="approval-effect" className="approval-effect" aria-label="What will happen">
    {lines.map(line => <React.Fragment key={line.label}>
      <dt>{line.label}</dt>
      <dd className={line.label === 'Undo' ? `undo-${undoable}` : line.note ? 'approval-why' : undefined}>
        {line.text}{line.note && <small>{line.note}</small>}
      </dd>
    </React.Fragment>)}
  </dl>;
}

// Username and password for a remote host. The password field is never
// pre-filled or echoed: the answer goes to the main process, which stores it
// encrypted (DPAPI) and never sends it back here or to the model.
function CredentialCard({ prompt, onCredential }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const cardRef = useRef(null);
  const first = useRef(null);
  usePromptFocus(prompt.id, cardRef, first);
  const cancel = () => { setPassword(''); onCredential(null); };
  const submit = event => {
    event.preventDefault();
    if (!username.trim() || !password) return;
    const value = { username, password };
    setPassword('');
    onCredential(value);
  };
  return <section id="prompt" ref={cardRef} tabIndex={-1} className="prompt-card" data-kind="credential" aria-labelledby="prompt-title"
    onKeyDown={dismissOnEscape(cancel)}>
    <form id="prompt-form" onSubmit={submit} autoComplete="off">
      <PromptHeading icon="•" title={typeof prompt.title === 'string' ? prompt.title.slice(0, 200) : 'Credential'}>
        <p id="prompt-label">{typeof prompt.host === 'string' && prompt.host ? `Host ${prompt.host.slice(0, 80)}${prompt.address ? ` (${String(prompt.address).slice(0, 253)})` : ''}. ` : ''}
          {typeof prompt.label === 'string' ? prompt.label.slice(0, 500) : ''}</p>
      </PromptHeading>
      <label className="credential-field vstack subtext">User name
        <input ref={first} id="credential-username" type="text" value={username} onChange={event => setUsername(event.target.value)}
          maxLength={256} autoComplete="off" spellCheck={false} placeholder={'DOMAIN\\user or user@domain'} />
      </label>
      <label className="credential-field vstack subtext">Password
        <input id="credential-password" type="password" value={password} onChange={event => setPassword(event.target.value)}
          maxLength={1024} autoComplete="new-password" />
      </label>
      <div className="prompt-actions">
        <Button id="cancel" onClick={cancel}>Cancel</Button>
        <Button id="confirm" type="submit" variant="primary" disabled={!username.trim() || !password}>Store securely</Button>
      </div>
    </form>
  </section>;
}

// The request's own text. Where a line can hold a title someone else wrote,
// what wraps is set in, so no row of it starts where a line does (#1542).
function RequestText({ view }) {
  if (view.effect?.kind !== 'organize_conversations') return view.details;
  return view.details.split('\n').map((line, index, lines) => <span key={index} className="request-line">{line}{index < lines.length - 1 && '\n'}</span>);
}

function ApprovalCard({ prompt, actor, onAnswer }) {
  const view = approvalView(prompt);
  const bot = actor || view.approvalOwner || 'Gizmo';
  const decision = approvalReasonText(prompt.approvalReason);
  const previous = prompt.approvalReason === 'review' && approvalReasonText(prompt.skippedReason)
    && skippedExplanation(bot, { skipped: 1, lastSkipped: { kind: view.tool, reason: prompt.skippedReason } });
  const cardRef = useRef(null);
  const approveRef = useRef(null);
  const denyRef = useRef(null);
  // Deny is the default focus for risky and Administrator actions and for
  // required approvals (outbound mail, production hosts), so Enter never
  // approves one. No button gets focus while the user is typing, and Approve
  // accepts nothing for a moment after the prompt appears.
  const careful = view.defaultAction === 'deny';
  const armed = usePromptFocus(prompt.id, cardRef, careful ? denyRef : approveRef, { affirmative: !careful });
  const [always, setAlways] = useState(false);
  const alwaysRef = useRef(null);
  const returned = useRef(false);
  // Back from the "Always allow…" step puts the focus where it was.
  useEffect(() => {
    if (always || !returned.current) return;
    returned.current = false;
    alwaysRef.current?.focus();
  }, [always]);
  const affirm = value => { if (armed) onAnswer(value); };
  if (always) return <AlwaysAllowStep prompt={prompt} view={view} onAnswer={onAnswer} onBack={() => { returned.current = true; setAlways(false); }} />;
  // With What, Where and Undo the request itself is the evidence: the exact
  // command stays in view for risky and Administrator actions (on a managed
  // computer it is the record of what was approved) and goes under Details
  // for routine ones. Without them the card describes the call as before.
  const plain = view.lines.length > 0;
  const evidenceLabel = view.details.startsWith('$ ') ? 'Exact command' : 'Exact request';
  const evidence = view.details && <pre id="prompt-label" className="prompt-details" tabIndex={0}
    role="group" aria-label={evidenceLabel}><RequestText view={view} /></pre>;
  return <section id="prompt" ref={cardRef} tabIndex={-1} className={`prompt-card approval${view.risky ? ' approval-risky' : ''}${view.elevated ? ' approval-elevated' : ''}`} data-kind="confirm"
    role="alertdialog" aria-modal="false" aria-labelledby="prompt-title"
    aria-describedby={(plain ? 'approval-effect' : 'prompt-description') + (decision ? ' approval-decision' : '')}
    aria-details={careful && evidence ? 'prompt-label' : undefined} onKeyDown={dismissOnEscape(() => onAnswer(null))}>
    <header className="prompt-head">
      <span className="prompt-icon" aria-hidden="true">{careful ? '⚠' : '?'}</span>
      <div>
        {view.elevated && <p className="admin-badge">Runs as Administrator</p>}
        <h2 id="prompt-title">{view.title}</h2>
        {view.agent && <p className="agent-badge">Requested by the {view.agent} subagent</p>}
        {!plain && <p id="prompt-description">{view.description || view.tool || 'Gizmo wants to take an action.'}</p>}
      </div>
      {!plain && view.tool && <code className="prompt-tool">{view.tool}</code>}
    </header>
    {decision && <p id="approval-decision" className="always-scope subtext">
      {previous || `${bot} needs your decision.`} {decision} Allow once covers just this action.
      {prompt.approvalReason === 'rule' && <> See <SettingsLink tab="permissions" />.</>}
    </p>}
    {plain && <EffectLines lines={view.lines} undoable={view.effect.undoable} />}
    {view.targets && <TargetHosts targets={view.targets} />}
    {view.findings.length > 0 && <ul className="risk-findings vstack" aria-label="Why this needs care">
      {view.findings.map((finding, index) => <li key={index}>
        <strong>{finding.label || finding.categoryLabel}</strong>
        {finding.reason && finding.reason !== finding.label && <p>{finding.reason}</p>}
      </li>)}
    </ul>}
    {!plain && evidence}
    {plain && evidence && (careful || view.elevated)
      && <div className="approval-exact"><div className="approval-exact-label">{evidenceLabel}</div>{evidence}</div>}
    {plain && <details className="approval-more">
      <summary>Details</summary>
      {evidence && !(careful || view.elevated) && <><div className="approval-exact-label">{evidenceLabel}</div>{evidence}</>}
      {view.tool && <p>Tool: <code>{view.tool}</code></p>}
    </details>}
    {view.alwaysUnavailable && <p className="always-scope subtext">Always allow is not offered: {view.alwaysUnavailable}</p>}
    <div className="prompt-actions">
      <Button id="cancel" ref={denyRef} variant={careful ? 'primary' : 'outline'} onClick={() => onAnswer(null)}>Don't allow</Button>
      {view.allowAlways && <Button id="always" ref={alwaysRef} aria-disabled={!armed} aria-haspopup="dialog"
        onClick={() => { if (armed) setAlways(true); }} title="Choose how long this permission lasts and who can use it">
        {view.allowBot ? 'Allow for longer…' : 'Always allow…'}</Button>}
      <Button id="confirm" ref={approveRef} variant={careful ? 'danger' : 'primary'} aria-disabled={!armed} onClick={() => affirm('approve')}>
        Allow once
      </Button>
    </div>
  </section>;
}

// "Always allow…" in its own step: what the saved rule covers, stated before
// anything is saved. Back returns to the request; Always allow accepts nothing
// for a moment after the step appears, and Back has the focus.
function AlwaysAllowStep({ prompt, view, onAnswer, onBack }) {
  const cardRef = useRef(null);
  const backRef = useRef(null);
  const inviting = view.effect?.kind === 'invite_bot';
  const armed = usePromptFocus(`${prompt.id}:always`, cardRef, backRef, { affirmative: false });
  const choice = (id, value, label, consequence) => <div className="approval-choice">
    <Button id={id} aria-disabled={!armed} aria-describedby={`always-scope ${id}-effect`} onClick={() => { if (armed) onAnswer(value); }}>{label}</Button>
    <p className="subtext" id={`${id}-effect`}>{consequence}</p>
  </div>;
  return <section id="prompt" ref={cardRef} tabIndex={-1} className="prompt-card approval always-step" data-kind="confirm"
    role="alertdialog" aria-modal="false" aria-labelledby="prompt-title" aria-describedby="always-scope" onKeyDown={dismissOnEscape(onBack)}>
    <PromptHeading icon="!" title={inviting ? 'Allow automatic bot invitations?' : 'Who can do this without asking?'}
      action={<Button id="always-back" ref={backRef} onClick={onBack}>Back</Button>}>
      <p>{inviting ? 'Any bot, including a guest or a new bot, can invite other bots to read your current message and the board posts.'
        : view.effect ? view.effect.what : view.description || view.tool}</p>
    </PromptHeading>
    <p id="always-scope" className="always-scope subtext">If this succeeds, skip future prompts for <strong>{view.alwaysScope || 'this action'}</strong>.</p>
    {view.tool === 'run_shell' && view.details && <pre className="prompt-details" tabIndex={0}
      role="group" aria-label="Exact command">{view.details}</pre>}
    <div className="approval-choices">
      {view.allowTask && choice('allow-task', 'task', 'Allow for this task',
        'Only in this open task. Closing the chat or restarting clears it. It never covers background runs.')}
      {view.allowBot && choice('allow-bot', 'bot', 'Always allow for this bot',
        <>Only <strong>{view.approvalOwner}</strong>, including its future chats and scheduled work.</>)}
      {choice('always-confirm', 'always', 'Always allow for all bots', inviting
        ? 'Guests can only read. A returning bot can reuse its own work and original assignment. Other messages, attachments and browser notes stay with the lead bot.'
        : 'Every bot, including new bots and scheduled work. Saves a global rule.')}
    </div>
    <p className="subtext">Blocks still apply. Revoke in <SettingsLink tab="permissions" />.</p>
  </section>;
}

// Setup choices, text and editor prompts share the same controls as
// ask_user. Its suggestions are optional and the free-text field stays
// available, so focus only goes to a choice in a standalone picker.
function QuestionCard({ prompt, onAnswer, draft, onDraft }) {
  const { kind } = prompt;
  const asking = kind === 'question';
  const choice = kind === 'choice';
  const items = (asking || choice) && Array.isArray(prompt.items) ? prompt.items : [];
  const [local, setLocal] = useState(asking ? '' : prompt.initial || '');
  const keep = canDraftAnswer(prompt) && onDraft;
  const value = keep ? (draft?.id === prompt.id ? draft.text : '') : local;
  const setValue = keep || setLocal;
  const cardRef = useRef(null);
  const first = useRef(null);
  const armed = usePromptFocus(prompt.id, cardRef, first);
  const cancel = () => onAnswer(null);
  const invalid = asking && !value.trim();
  const submit = event => { event.preventDefault(); if (!invalid) onAnswer(value); };
  const title = prompt.title || (asking ? 'Gizmo asks' : 'Gizmo needs an answer');
  const label = typeof prompt.label === 'string' ? prompt.label : '';
  const field = { id: 'prompt-input', ref: first, value, onChange: event => setValue(event.target.value), maxLength: asking ? 10000 : 100000 };
  return <section id="prompt" ref={cardRef} tabIndex={-1} className={asking ? 'prompt-card ask-card' : 'prompt-card'}
    data-kind={kind} aria-labelledby="prompt-title" onKeyDown={dismissOnEscape(cancel)}>
    <form id="prompt-form" onSubmit={submit}>
      <PromptHeading icon={asking ? '?' : null} title={title} onDismiss={cancel}>
        {label && <p id="prompt-label" className={asking ? 'ask-question' : undefined}>{label}</p>}
      </PromptHeading>
      {(choice || items.length > 0) && <div className="choices" role="group" aria-label={choice && prompt.title ? prompt.title : 'Choices'}>
        {items.map((item, index) => <button ref={choice && index === 0 ? first : null} type="button" className="choice" key={item.key}
          aria-disabled={!armed} onClick={() => { if (armed) onAnswer(String(item.key)); }}>{item.label}</button>)}
      </div>}
      {kind === 'editor' && <textarea {...field} aria-label={label || 'Text'} />}
      {kind === 'input' && <input {...field} type={prompt.secret ? 'password' : 'text'} autoComplete="off" aria-label={label || 'Answer'} />}
      {asking && <input {...field} type="text" autoComplete="off" aria-label="Your answer" aria-describedby={label ? 'prompt-label' : undefined}
        placeholder={items.length ? 'Or type your own answer' : 'Your answer'} />}
      {!choice && <div className="prompt-actions">
        <Button id="cancel" onClick={cancel}>{asking ? 'Skip' : 'Cancel'}</Button>
        <Button id="confirm" type="submit" variant="primary" disabled={invalid}>{asking ? 'Answer' : kind === 'editor' ? 'Save' : 'Continue'}</Button>
      </div>}
    </form>
  </section>;
}

export function PromptCard({ prompt, actor, onAnswer, onCredential, draft, onDraft }) {
  if (prompt.kind === 'credential') return <CredentialCard key={prompt.id} prompt={prompt} onCredential={onCredential} />;
  if (prompt.kind === 'confirm') return <ApprovalCard key={prompt.id} prompt={prompt} actor={actor} onAnswer={onAnswer} />;
  return <QuestionCard key={`${prompt.kind}:${prompt.id}`} prompt={prompt} onAnswer={onAnswer} draft={draft} onDraft={onDraft} />;
}
