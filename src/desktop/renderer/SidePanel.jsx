import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CloseButton } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { Spinner } from './Turn.jsx';
import { Button, ConfirmButton, CopyButton, FormError, useLoader, usePreferences } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { api } from './chat-actions.js';
import { BRAND } from './brand.js';

// How long the panel takes to slide away; matches side-fall in style.css.
export const SIDE_CLOSE_MS = 160;

// Mounted for the current conversation only, while there is no open panel.
// This is a fresh local lookup even after a renderer reload, never replay.
export function KeptSides({ chatId }) {
  const request = useLoader(() => api.chats.listSides(chatId), null, chatId);
  const { saving, run, error } = useSubmission(id => api.chats.openSide(chatId, id), request.reload);
  if (request.error) return <LoadError request={request} label="kept side questions" />;
  if (!request.data?.length) return <FormError>{error}</FormError>;
  return <div className="kept-sides">
    <select aria-label="Reopen a kept side question" value="" disabled={saving} onChange={event => run(event.target.value)}>
      <option value="" disabled>Kept side questions ({request.data.length})</option>
      {request.data.map(item => <option key={item.id} value={item.id}>{item.title} · {item.count} {item.count === 1 ? 'answer' : 'answers'}</option>)}
    </select>
    <FormError>{error}</FormError>
  </div>;
}

function SideBody({ side, author }) {
  const body = useRef(null);
  const latest = useRef(null);
  // Show the new question first, with older exchanges a scroll away. Do
  // not follow the stream while the reader is reviewing a definition.
  useLayoutEffect(() => {
    if (side.previous?.length) body.current.scrollTop = latest.current.offsetTop;
  }, [side.id]);
  return <div className="side-body" ref={body} tabIndex={0} aria-live="polite">
    {side.previous?.map(({ question, answer }, index) => <div className="side-earlier" key={index}>
      <p className="side-question">{question}</p>
      <Markdown text={answer} />
    </div>)}
    <p className="side-question" ref={latest}>{side.question}</p>
    {side.text ? <Markdown text={side.text} />
      : side.status === 'answering' ? <p className="side-waiting subtext">{author} is answering while work continues…</p> : null}
    {side.status === 'error' && <p className="side-error" role="alert">{side.error || 'The side question could not be answered.'}</p>}
  </div>;
}

// This form has no connection to the task composer, attachments or queue.
// Its text goes with the panel; onDraft says whether there is any (#1540).
function SideActions({ chatId, side, onClose, usage, onDraft }) {
  const { showUsage } = usePreferences();
  const [text, setText] = useState('');
  const typed = Boolean(text.trim());
  useEffect(() => {
    if (!typed) return undefined;
    onDraft(true);
    return () => onDraft(false);
  }, [typed]);
  const { saving, run, error } = useSubmission(async action => {
    if (action === 'keep') await api.chats.keepSide(chatId, side.id);
    if (action === 'continue') await api.chats.continueSide(chatId, side.id, text.trim());
    if (action === 'forget') { await api.chats.forgetSide(chatId, side.id); onClose(); }
  });
  const ready = !saving && side.status !== 'answering';
  return <footer className="side-foot caption">
    <div className="side-actions spread">
      <span id="side-storage">{side.previous ? 'Kept on this computer · Separate from your main request'
        : side.canKeep ? 'Save this exchange, follow-ups and a short excerpt from when you asked as plain text on this computer.'
        : 'Separate from your main request'}</span>
      {side.canKeep && <Button small onClick={() => run('keep')} aria-describedby="side-storage" disabled={!ready}>Keep and continue</Button>}
      {side.previous && <ConfirmButton confirmLabel="Confirm forget" disabled={!ready} onConfirm={() => run('forget')}>Forget</ConfirmButton>}
      {side.text && side.status !== 'answering' && <CopyButton text={side.text} />}
    </div>
    {side.previous && <form className="side-follow-up hstack" onSubmit={event => {
      event.preventDefault();
      if (ready && text.trim()) run('continue');
    }}>
      <input aria-label="Follow up on this side question" placeholder="Ask about this answer…" maxLength={4000}
        autoFocus value={text} readOnly={!ready} onChange={event => setText(event.target.value)} />
      <Button type="submit" small disabled={!ready || !text.trim()}>Ask here</Button>
    </form>}
    {showUsage && usage && <span>{usage} in this session</span>}
    <FormError>{error}</FormError>
  </footer>;
}

// A temporary answer or an explicitly kept exchange. Closing it only stops
// the side question in flight. The parent runs independently.
export function SidePanel({ chatId, side, closing, onClose, author = BRAND, usage, onDraft }) {
  if (!side) return null;
  const answering = side.status === 'answering';
  const keyDown = event => {
    if (event.nativeEvent.isComposing || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
    document.getElementById('input')?.focus();
  };
  return <section id="side-panel" className={`side-panel vstack${closing ? ' closing' : ''}`} role="dialog" aria-modal="false" aria-label="Side question" aria-busy={answering} onKeyDown={keyDown}>
    <header className="side-head spread">
      <span className="side-kicker inline-row">{answering && <Spinner />}{side.previous ? 'Kept side question' : 'Side question'}</span>
      <CloseButton className="side-close" label="Close side answer" title="Close (Esc)" onClick={onClose} />
    </header>
    <SideBody side={side} author={author} />
    <SideActions chatId={chatId} side={side} onClose={onClose} usage={usage} onDraft={onDraft} />
  </section>;
}
