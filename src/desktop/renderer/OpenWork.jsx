import React, { useState } from 'react';
import { api, useChatActions } from './chat-actions.js';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { IconButton } from './Icons.jsx';
import { LoadError } from './LoadError.jsx';
import { Button, FormError, useLoader, useMinute } from './ui.jsx';

export function WorkSuggestions({ chatId, replyId, close }) {
  const request = useLoader(() => api.chats.workSuggestions(chatId, replyId), null, replyId);
  const { run, saving, error } = useSubmission(async row => {
    await api.chats.addWork(chatId, row.title, replyId, row.key);
    request.setData(request.data.map(item => item.key === row.key ? { ...item, added: true } : item));
  }, request.reload);
  return <EditorDialog label="Add to Open work" className="task-dialog work-suggestions" onCancel={close}>
    <h2>Add to Open work</h2>
    <p className="subtext">Pick lines to keep in this bot’s Activity. You can edit their titles there. Adding an item never schedules a task or grants permission.</p>
    {request.data?.some(row => row.linked) && <p className="caption">If automatic follow-ups are on, the bot can reconsider each accepted line separately.</p>}
    <LoadError request={request} label="suggestions" loading />
    {request.data?.length === 0 && <p role="status">No short suggestions in this reply. Add your own in Activity.</p>}
    <ul>{request.data?.map(row => <li key={row.key} className="spread">
      <span>{row.title}</span>
      {row.added ? <span className="caption" role="status">Added</span> :
        <Button small disabled={saving} aria-label={'Add ' + row.title} onClick={() => run(row)}>Add</Button>}
    </li>)}</ul>
    <FormError>{error}</FormError>
    <div className="editor-actions"><Button variant="primary" onClick={close}>Done</Button></div>
  </EditorDialog>;
}

function WorkTitle({ initial = '', saving, save, cancel }) {
  const [title, setTitle] = useState(initial);
  return <form aria-busy={saving} onSubmit={event => { event.preventDefault(); save(title); }}>
    <label className="field"><span>{initial ? 'Edit title' : 'New item'}</span>
      <input autoFocus required maxLength={140} autoComplete="off" value={title} onChange={event => setTitle(event.target.value)} />
    </label>
    <div className="row-actions">
      <Button small type="submit" disabled={saving || !title.trim()}>{initial ? 'Save' : 'Add item'}</Button>
      <Button small variant="text" disabled={saving} onClick={cancel}>Cancel</Button>
    </div>
  </form>;
}

export function OpenWork({ chatId, bot, onClose, onManage }) {
  const actions = useChatActions();
  const request = useLoader(() => api.chats.openWork(chatId), Math.floor(useMinute() / 60_000), chatId);
  const [edit, setEdit] = useState(null);
  const [remove, setRemove] = useState(null);
  const [all, setAll] = useState(false);
  const { run, error, saving, setError } = useSubmission(async (item, action, title) => {
    const rows = item ? await api.chats.changeWork(chatId, item.id, item.revision, action, title)
      : await api.chats.addWork(chatId, title);
    request.setData(rows);
    if (!item && rows.length > 3) setAll(true);
    setEdit(null);
    setRemove(null);
  }, request.reload);
  const cancel = () => { setEdit(null); setRemove(null); setError(''); };
  const items = request.data ?? [];
  const busy = saving || edit === 'new' || items.some(item => item.id === edit?.id || item.id === remove?.id);
  return <section className="open-work" aria-label="Open work">
    <div className="bot-panel-heading spread">
      <h3>Open work</h3>
      <IconButton label="Add work item" icon="plus" size={18} disabled={!request.data || busy} onClick={() => setEdit('new')} />
    </div>
    <div className="bot-panel-group">
      <LoadError request={request} label="Open work" loading />
      {edit === 'new' && <WorkTitle saving={saving} save={title => run(null, 'add', title)} cancel={cancel} />}
      {!items.length && request.data && !edit &&
        <p className="caption">Add an item here or choose Add to Open work under a reply. Your list stays on this device and starts no tasks.</p>}
      <ul>{items.slice(0, all ? items.length : 3).map((item, index) => <li key={item.id} aria-label={'Item ' + (index + 1)}>
        {edit?.id === item.id ? <WorkTitle initial={edit.title} saving={saving} cancel={cancel} save={title => run(edit, 'rename', title)} /> : <>
          <div className="work-title"><strong>{item.title}</strong>
            {item.done && <span className="caption">Done</span>}</div>
          <div className="caption">{item.linked ? 'Automatic follow-up linked' : 'No linked follow-up'}</div>
          {item.source ? <button type="button" className="work-source truncate" disabled={busy}
            onClick={() => { onClose(); actions.openWorkSource(chatId, bot.id, item.id); }}>
            Open conversation{item.source.title && ' · ' + item.source.title}</button>
            : item.source === null && <span className="caption">Source conversation unavailable</span>}
          {remove?.id === item.id ? <>
            <p className="caption">Remove this item and stop its automatic follow-up?</p>
            <div className="row-actions">
              <Button small variant="danger" disabled={saving} onClick={() => run(remove, 'remove')}>Remove</Button>
              <Button small variant="text" disabled={saving} onClick={cancel}>Cancel</Button>
            </div>
          </> : <div className="row-actions">
            <Button small disabled={busy} aria-label={(item.done ? 'Reopen ' : 'Mark done · ') + item.title}
              onClick={() => run(item, item.done ? 'reopen' : 'complete')}>{item.done ? 'Reopen' : 'Mark done'}</Button>
            <IconButton icon="pencil" label={'Edit title · ' + item.title} disabled={busy} onClick={() => setEdit(item)} />
            <IconButton icon="trash" label={'Remove · ' + item.title} disabled={busy} onClick={() => setRemove(item)} />
          </div>}
        </>}
      </li>)}</ul>
      {items.length > 3 && <button type="button" className="bot-panel-more" disabled={busy} aria-expanded={all}
        onClick={() => setAll(!all)}>{all ? 'Show fewer items' : 'Show all ' + items.length + ' items'}</button>}
      {items.length > 0 && <p className="caption">Marking an item done stops only its automatic follow-up. Reopening schedules nothing.
        {' '}<button className="work-manage" type="button" onClick={() => onManage('tasks')}>Manage schedules and reply watches separately</button></p>}
      <FormError>{error}</FormError>
    </div>
  </section>;
}
