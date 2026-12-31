import React, { useEffect, useRef, useState } from 'react';
import { MAX_BATCH, MAX_INBOX_MESSAGES } from '../../event-task.js';
import { EditorDialog } from './EditorForm.jsx';
import { Button, Destination } from './ui.jsx';

// No account or mailbox lookup here. Only the conversation picker needs
// recent threads, and a filter takes its first snapshot on Save.
export function MailWatchChooser({ owner, onChoose, onCancel }) {
  return <EditorDialog className="task-dialog mail-watch-chooser" label="Watch mail" onCancel={onCancel}>
    <h2>What should {owner.name} watch?</h2>
    <div className="bot-panel-group">
      <Destination icon="chat" label="This conversation" onClick={() => onChoose('reply')}
        detail="Choose a thread. Stop at a reply or deadline. No model runs." />
      <Destination icon="bell" label="New messages matching a filter" onClick={() => onChoose('filter')}
        detail="Keep checking the inbox. Get an alert or start a task when messages match." />
    </div>
    <div className="editor-actions"><Button variant="text" onClick={onCancel}>Cancel</Button></div>
  </EditorDialog>;
}

export const intervalName = minutes => minutes < 60 ? minutes + ' minutes' : minutes === 60 ? '1 hour' : minutes / 60 + ' hours';

const replyNotice = {
  reply: 'Alert on a reply.',
  deadline: 'Alert if still waiting at the deadline.',
  both: 'Alert once, whichever happens first.',
};

// One short line for a screen reader: only what the last change altered.
export function mailWatchChange(before, after) {
  const { account, minutes, mode, deadline, run } = after;
  if (minutes !== before.minutes) return `Checks every ${minutes === 60 ? 'hour' : intervalName(minutes)}.`;
  if (mode !== before.mode) return replyNotice[mode] ?? '';
  if (deadline !== before.deadline) return `Ends by ${deadline}.`;
  if (run !== before.run) return run ? 'Starts a task on new matches.' : 'Alerts you on new matches.';
  return account !== before.account ? `Watches ${account}.` : '';
}

function useMailWatchChange(details) {
  const previous = useRef(details);
  const [change, setChange] = useState('');
  useEffect(() => {
    const next = mailWatchChange(previous.current, details);
    previous.current = details;
    if (next) setChange(next);
  }, Object.values(details));
  return change;
}

export function MailWatchPreview({ account, minutes, mode, deadline, run, children }) {
  const conversation = Boolean(mode);
  const change = useMailWatchChange({ account, minutes, mode, deadline, run });
  return <section className="schedule-preview mail-watch-preview" aria-label="Mail watch details">
    <p className="sr-only" role="status">{change}</p>
    <h3>{account} · Every {minutes === 60 ? 'hour' : intervalName(minutes)}</h3>
    {children}
    <dl className="schedule-preview-facts">
      <div><dt>Ends</dt><dd>{conversation ? `At the first reply or ${deadline}, whichever comes first.`
        : 'Keeps watching after each match until you stop it.'}</dd></div>
      <div><dt>Response</dt><dd>{conversation ? replyNotice[mode] + ' No model runs.'
        : run ? 'Only new matches start a model task. It receives the matching headers and message IDs.'
          : 'Alerts you and saves a report. No model runs.'}</dd></div>
      <div><dt>After a pause</dt><dd>{conversation
        ? 'The deadline stays fixed. Replies during the pause can still count.'
        : 'Messages received while paused are skipped by default. You can review them when you resume.'}</dd></div>
    </dl>
    <p className="subtext">{conversation
      ? 'Gizmo checks headers only and reports failed checks or a missed deadline.'
      : `Mail that leaves the inbox between checks can be missed. Gizmo pauses for review if a check finds more than ${MAX_INBOX_MESSAGES} messages before filtering or more than ${MAX_BATCH} new matches.`}</p>
  </section>;
}
