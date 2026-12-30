import React, { useRef, useState } from 'react';
import { CHAT_LIMIT, MAX_OPEN_CHATS } from '../chat-capacity.js';
import { MAIN_BOT } from './bot-appearance.js';
import { chatStatusView, chatTitle } from './chat-store.js';
import { hasUnsent } from './composer-input.js';
import { filterByWords } from './search-view.js';
import { Button } from './ui.jsx';
import { Icon } from './Icons.jsx';
import { Confirmation } from './Dialogs.jsx';
import { useSubmission } from './EditorForm.jsx';

// Blanks and unsent input have no saved row. Keep the open list in the
// window so a draft never enters the history worker or another bot's search.
export function openConversations(list, profiles, savedDraft, scope, query) {
  const names = new Map(profiles.map(bot => [bot.id, bot.qualifiedName ?? bot.name]));
  const rows = [];
  for (const chat of list) {
    const owner = chat.botId ?? MAIN_BOT;
    if (scope !== 'all' && scope !== owner) continue;
    const draft = savedDraft(chat.id);
    const unsent = hasUnsent(draft) || chat.hasDraft;
    const waiting = chat.browserPaused || chat.browserWait || chat.status === 'awaiting_approval';
    const busy = chat.background || chat.answering || chat.status === 'working';
    if (chat.settled && !unsent && !waiting && !busy && !chat.hasTabs) continue;
    const blank = !chat.customTitle && !chat.sessionId && !chat.conversationId && !chat.botId;
    const title = blank ? 'New conversation' : chatTitle(chat);
    const status = chatStatusView(chat);
    const activity = chat.browserPaused ? 'Browser paused' : chat.answering ? 'Answering' : status.label;
    const note = draft?.failedCount ? 'Unsent message' : draft?.sending ? 'Sending' : draft?.staging ? 'Adding files'
      : draft?.attachments?.length ? 'Draft with files' : draft?.text ? 'Draft' : chat.pending ? 'Queued tasks' : unsent ? 'Unsent input' : '';
    const detail = [chat.active && 'Current', activity, note, chat.kept && 'Pinned', chat.hasTabs && 'Tabs open'].filter(Boolean).join(' · ');
    const reason = waiting || busy || chat.admin || chat.unseen ? 'Open to review before closing'
      : unsent ? 'Open to send or clear first' : '';
    rows.push({ chat, title, owner: names.get(owner) ?? 'Bot', detail, reason,
      preview: draft?.text?.trim().slice(0, 120), rank: waiting ? 0 : unsent ? 1 : busy || chat.unseen ? 2 : 3 });
  }
  return filterByWords(rows, query, row => [row.title, row.owner, row.detail, row.preview, row.chat.directory])
    .sort((a, b) => a.rank - b.rank || b.chat.lastActivity - a.chat.lastActivity);
}

export function OpenConversations({ rows, list, handlers, onClosed }) {
  const [review, setReview] = useState(null);
  const trigger = useRef(null);
  const current = review && rows.find(row => row.chat.id === review.chat.id);
  const changed = review && (!current || current.reason || current.chat.sessionId !== review.chat.sessionId ||
    current.chat.conversationId !== review.chat.conversationId || current.title !== review.title);
  const close = useSubmission(async () => {
    await handlers.closeIdle(review.chat);
    setReview(null);
    onClosed();
  });
  const cancel = () => {
    setReview(null);
    (trigger.current?.isConnected && !trigger.current.disabled ? trigger.current : document.getElementById('history-search'))?.focus();
  };
  const full = rows.some(row => !row.chat.botId) && list.filter(chat => !chat.botId).length >= MAX_OPEN_CHATS;
  if (!rows.length && !review) return null;
  return <section className="open-conversations" aria-labelledby="open-conversations-title">
    <h2 id="open-conversations-title">Open conversations ({rows.length})</h2>
    {full && <p className="page-note" role="status">{CHAT_LIMIT}</p>}
    <ul className="history-results">
      {rows.map(({ chat, title, owner, detail, preview, reason }) =>
        <li className="history-item open-conversation" key={chat.id} data-live-chat={chat.id}>
          <button type="button" className="history-hit" onClick={() => handlers.openWork(chat.id)}>
            <Icon name="chat" size={17} />
            <span className="history-copy">
              <span className="history-meta caption"><span><b>{owner}</b>{detail && ' · ' + detail}</span></span>
              <strong>{title}</strong>
              {preview && <span className="history-snippet subtext">{preview}</span>}
              <span className="caption">{chat.directory || 'Default workspace'}</span>
            </span>
            <span className="sr-only">Open conversation</span>
            <Icon name="arrow" size={15} />
          </button>
          {reason ? <span className="caption close-reason">{reason}</span>
            : <Button small aria-label={`Close conversation “${title}” · ${owner} · ${chat.directory || 'Default workspace'}`} onClick={event => {
              trigger.current = event.currentTarget;
              close.setError('');
              setReview({ chat, title });
            }}>Close…</Button>}
        </li>)}
    </ul>
    {review && <Confirmation id="close-conversation" title={`Close “${review.title}”?`} onCancel={cancel}
      action={<Button id="close-conversation-confirm" variant="primary" disabled={Boolean(changed || close.saving)}
        onClick={() => close.run()}>Close conversation</Button>}>
      {review.chat.sessionId || review.chat.conversationId ? 'Messages stay in History.' : 'This empty conversation will leave the open list.'}
      {' '}Its browser tabs will close and can’t be reopened. Files on your computer stay where they are.
      {changed && <span role="alert"> The conversation changed. Review it again before closing.</span>}
      {close.error && <span role="alert"> {close.error}</span>}
    </Confirmation>}
  </section>;
}
