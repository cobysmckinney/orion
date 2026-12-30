import React, { createContext, useContext, useState } from 'react';
import { Correction, learningPaused } from './Correction.jsx';
import { api, useChatActions } from './chat-actions.js';
import { Button, useLoader } from './ui.jsx';
import { Confirmation } from './Dialogs.jsx';
import { LoadError } from './LoadError.jsx';
import { useSubmission } from './EditorForm.jsx';
import { formatDate } from './date-format.js';

export const ReplyChat = createContext(null);

const status = {
  submitted: 'Ran · result unverified', verified: 'Verified', unchanged: 'No change', failed: 'Failed',
  skipped: 'Skipped', denied: 'Denied by you', blocked: 'Blocked by policy', unknown: 'Outcome unknown',
  completed: 'Completed', partial: 'Incomplete',
};
const kinds = { skill: 'Skill', memory: 'Memory', document: 'Document', attachment: 'File', app: 'Account' };
function When({ at }) {
  return <time className="caption" dateTime={at}>{formatDate(new Date(at), { dateStyle: 'medium', timeStyle: 'short' })}</time>;
}

function Sources({ chatId, data, reload }) {
  const actions = useChatActions();
  const { run, saving, error } = useSubmission(async task => { await task(); });
  const [notice, setNotice] = useState('');
  const recall = async source => {
    await api.setMemoryRecall(data.owner, source.label, source.revision, source.excluded);
    setNotice(source.excluded ? 'Automatic recall is back on.' : 'Excluded from future recall. Earlier messages are unchanged.');
    await reload();
  };
  return <>
    <p className="caption">What Gizmo accessed for this reply. Opening a source doesn’t confirm a claim. Links omit private parameters.</p>
    <ul>{data.sources.map((item, index) => <li key={index}>
      <div className="reply-item">
        <span>{kinds[item.kind] && kinds[item.kind] + ' · '}
          {item.url ? <a href={item.url} title={item.url} onClick={event => { event.preventDefault(); run(() => api.openExternal(item.url)); }}>
            {item.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}
          </a> : item.title || item.label}</span>
        <span className={item.access === 'unavailable' || item.incomplete ? 'reply-warning' : 'subtext'}>
          {item.access === 'metadata' ? 'file details only' : item.access}{item.incomplete && ' · partial coverage'}{item.helper && ' · helper'}
        </span>
        <When at={item.at} />
      </div>
      {item.file && <Button small disabled={saving} onClick={() => run(() => actions.openHistoryFile(chatId, item.file))}>Open in Files</Button>}
      {item.superseded && <span className="caption">This version is no longer in Files.</span>}
      {item.reveal && <Button small disabled={saving} onClick={() => run(() => api.chats.revealSource(chatId, data.id, index))}>Show in folder</Button>}
      {item.kind === 'skill' && <Button small onClick={() => actions.openLibrary(data.owner, item.kind, item.label)}>View skills</Button>}
      {item.preview && <div className="subtext">{item.preview}</div>}
      {item.changed && <span className="caption">This memory has changed since this reply.</span>}
      {item.kind === 'memory' && (item.revision ? <div className="row-actions">
        <Button small onClick={() => actions.openLibrary(data.owner, item.kind, item.label)}>View or correct</Button>
        <Button small disabled={saving} onClick={() => run(() => recall(item))}>
          {item.excluded ? 'Include in automatic recall' : 'Exclude from automatic recall'}
        </Button>
      </div> : <span className="caption">No longer active</span>)}
    </li>)}</ul>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}

function ActionList({ chatId, data, reload }) {
  const changes = useLoader(() => data.actions.some(item => item.undo) ? api.chats.changes(chatId) : { files: [] }, null, data.id);
  const [confirm, setConfirm] = useState(null);
  const [notice, setNotice] = useState('');
  const { run, saving, error } = useSubmission(async () => {
    const { file, scope, item } = confirm;
    setConfirm(null);
    setNotice('');
    if (file) await api.chats.undoChange(chatId, scope, file.id);
    else await api.chats.undoLearning(chatId, data.id, confirm.index, item.version);
    setNotice('Change undone.');
    if (file) await changes.reload();
    else await reload();
  });
  return <>
    <LoadError request={changes} label="restore copies" />
    <ul>{data.actions.map((item, index) => {
      const file = item.undo && changes.data?.files.find(candidate => candidate.actionId === item.id && candidate.kind === item.undo);
      const eligible = file || (item.library && item.available);
      const changed = ['submitted', 'verified'].includes(item.state);
      return <li key={index}>
        <div className="reply-item">
          <span>{item.label}{item.helper && ' · helper'}</span>
          <span className={['unknown', 'failed', 'partial'].includes(item.state) ? 'reply-warning' : 'subtext'}>{status[item.state]}</span>
          <When at={item.at} />
        </div>
        {item.verifiedAt && <div className="caption">
          {item.format ? (item.tool === 'write_document' ? 'Contents matched on read-back' : 'Saved bytes matched') : 'Checked'}
          {' '}<When at={item.verifiedAt} />{item.format && ' · Layout not checked'}
        </div>}
        {file?.undoneAt || item.undoneAt ? <span className="caption">Undone <When at={file?.undoneAt || item.undoneAt} /></span>
          : eligible ? <div className="row-actions">
            <Button small icon="undo" disabled={saving} onClick={() => setConfirm({ file, item, index, scope: changes.data?.scope })}>Undo {file?.kind ?? 'change'}</Button>
            {file && <span className="caption">Available until <When at={file.expiresAt} /></span>}
          </div> : item.undo && changes.data ? <span className="caption">Restore copy expired or unavailable</span>
          : item.library ? <span className="caption">The saved version changed or is no longer available to undo.</span>
          : (changed || ['memory_save', 'memory_delete', 'save_skill'].includes(item.tool) && item.state === 'completed') && !item.undo &&
            <span className="caption">Can’t undo here</span>}
      </li>;
    })}</ul>
    {data.learningPaused && <p className="caption">{learningPaused}</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {confirm && <Confirmation id="reply-undo" title="Undo this change?" onCancel={() => setConfirm(null)}
      action={<Button variant="primary" onClick={() => run()}>Undo change</Button>}>
      {confirm.file ? confirm.file.kind === 'edit' ? 'Restore the previous contents of ' + confirm.file.path + '?' :
        'Move ' + confirm.file.path + ' back to ' + confirm.file.originalPath + '?' :
        confirm.item.library === 'memory' ? 'Remove this saved preference or memory from this bot? A newer edit will be kept.' :
          'Undo the saved skill “' + confirm.item.name + '”? A newer edit will be kept.'}
    </Confirmation>}
  </>;
}

function ReplyPanel({ chatId, id, section, revision }) {
  const request = useLoader(() => api.chats.reply(chatId, id), revision, id);
  return <div className="reply-panel">
    <LoadError request={request} label="reply details" loading />
    {request.data && (section === 'sources' ? <Sources chatId={chatId} data={request.data} reload={request.reload} /> :
      <ActionList chatId={chatId} data={request.data} reload={request.reload} />)}
    {request.data?.more && <p className="caption">Only part of this reply’s activity is available.</p>}
  </div>;
}

// Details are loaded only for a reply the user opens. No reads for a
// transcript of collapsed replies, including saved conversations.
export function ReplyDetails({ receipt }) {
  const chatId = useContext(ReplyChat);
  const [section, setSection] = useState('');
  const [notice, setNotice] = useState('');
  const save = useSubmission(() => api.artifacts.saveComparison(chatId, receipt.id));
  if (!chatId || !(receipt.sources || receipt.actions || receipt.more || receipt.correction || notice)) return null;
  const toggle = name => setSection(current => current === name ? '' : name);
  return <div className="reply-details">
    {receipt.correction && <Correction chatId={chatId} id={receipt.id} onNotice={setNotice} />}
    {notice && <p role="status">{notice}</p>}
    <div className="reply-tabs">
      {receipt.remembered && !notice && <span className="caption" role="status">Saved for this bot</span>}
      {!!receipt.sources && <Button small variant="text" aria-expanded={section === 'sources'} onClick={() => toggle('sources')}>
        Sources and context · {receipt.sources}
      </Button>}
      {!!receipt.actions && <Button small variant="text" aria-expanded={section === 'actions'} onClick={() => toggle('actions')}>
        Action history · {receipt.actions}
      </Button>}
      {receipt.comparison && <Button small variant="text" disabled={save.saving} onClick={() => save.run()}>
        Save for later comparison
      </Button>}
      {receipt.unavailable > 0 && <span className="caption reply-warning">{receipt.unavailable} unavailable</span>}
      {receipt.more && <span className="caption">Partial history</span>}
    </div>
    {save.error && <p role="alert">{save.error}</p>}
    {section && <ReplyPanel chatId={chatId} id={receipt.id} section={section} revision={receipt} />}
  </div>;
}
