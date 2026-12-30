import React, { useState } from 'react';
import { api } from './chat-actions.js';
import { Button, ConfirmButton, CopyButton, useLoader } from './ui.jsx';
import { Icon } from './Icons.jsx';
import { EditorDialog, EditorForm, useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';

const holds = {
  restart: 'Check the saved tasks before resuming. Reopening a chat never starts a task automatically.',
  interrupted: 'A task may have started in another session. Check its results, then remove that entry. Gizmo won’t run it again.',
  failed: 'The earlier task needs attention. Finish it or choose Start a new task instead, then resume the queue.',
  unavailable: 'Gizmo couldn’t start the next task. Check this conversation before resuming.',
  user: 'Queue paused. The current task can finish. Later requests wait until you resume the queue.',
  files: 'An attachment changed or is missing. Replace the files on that task before resuming.',
  folder: 'This chat opened in a different folder. Check the tasks and attachments before using it. You can also remove them.',
};

function QueueEditor({ item, revision, request, save, close }) {
  const [text, setText] = useState(item.text);
  // Keep the original item and draft across refreshes. Only borrow a newer
  // queue revision when this exact task is still waiting, unchanged.
  const current = request.data?.items.find(entry => entry.id === item.id);
  const pending = current?.status === 'pending';
  const conflict = !pending || !item.revision || item.revision !== current.revision;
  const blocked = conflict || !!request.error || (!text.trim() && !item.files.length);
  return <EditorForm onSubmit={() => !blocked && save(text)} onCancel={close} submitLabel="Save task" savingLabel="Saving…"
    submitDisabled={blocked} actions={conflict && text && <CopyButton text={text} label="Copy draft" />}>
    <h2>Edit queued task</h2>
    <label className="field">
      <span>Instructions</span>
      <textarea autoFocus rows={7} maxLength={50000} value={text} onChange={event => setText(event.target.value)} />
      {!conflict && !!item.files.length && <small>Attached to this task · {item.files.join(', ')}</small>}
    </label>
    <LoadError request={request} label="queued tasks" />
    {conflict ? <>
      <p role="alert">{pending ? 'This task or its files changed.' : 'This task is no longer pending.'} Copy your draft before cancelling.</p>
      {pending && <details><summary>Current task</summary>
        {current.text && <p className="queue-instructions">{current.text}</p>}
        {!!current.files.length && <p>Files · {current.files.join(', ')}</p>}
      </details>}
    </> : !request.error && request.data.revision !== revision ? <p role="status">The queue changed. This task is unchanged.</p> :
      <p className="subtext">Only pending tasks can change. Pause the queue first to keep this task from starting.</p>}
  </EditorForm>;
}

function QueueDialog({ chatId, pending, close }) {
  const request = useLoader(() => api.chats.taskQueue(chatId), pending?.revision, chatId);
  const [edit, setEdit] = useState(null);
  const queue = request.data;
  const apply = async (action, id = null, text = '') => {
    const files = action === 'pick' ? await api.chats.attachDialog(chatId) : [];
    if (action === 'pick' && !files.length) return;
    try {
      const changed = await api.chats.editQueue(chatId, queue.revision, action === 'pick' ? 'files' : action, id, text, files.map(file => file.id));
      request.setData(changed);
      setEdit(null);
      // Resuming can immediately surface an approval. Return focus to
      // the conversation instead of holding it in a now-empty dialog.
      if (action === 'resume') close();
    } catch (error) {
      await Promise.allSettled(files.map(file => api.chats.removeAttachment(chatId, file.id)));
      await request.reload();
      throw error;
    }
  };
  const { run, saving, error } = useSubmission(apply);
  const cancel = () => { if (!saving) { if (edit) setEdit(null); else close(); } };
  return <EditorDialog label="Task queue" className="task-dialog queue-dialog" onCancel={cancel}>
    {edit ? <QueueEditor item={edit.item} revision={edit.revision} request={request} close={cancel} save={text => apply('edit', edit.item.id, text)} /> :
      <>
        <div className="spread">
          <h2>Task queue</h2>
          <Button small onClick={close} disabled={saving}>Close</Button>
        </div>
        <LoadError request={request} label="queued tasks" loading />
        {queue && (queue.items.length ? <>
          <p className="subtext" role="status" id="queue-status">{holds[queue.paused] || 'Each task starts after the previous one succeeds. Pause queue keeps later requests from starting. The current task can finish.'}</p>
          {queue.review ? <div className="queue-folder">
            <p>Previous folder <bdi>{queue.review.from}</bdi></p>
            <p>Current folder <bdi>{queue.review.to}</bdi></p>
            <ConfirmButton key={queue.review.check} className="small-button" confirmLabel="Confirm folder change" disabled={saving}
              onConfirm={() => run('use-folder', null, queue.review.check)}>Use current folder for these tasks</ConfirmButton>
            <p className="caption">You’ll still need to resume the queue. Paths in your instructions stay the same.</p>
          </div> : <Button small aria-describedby="queue-status" disabled={saving || ['interrupted', 'folder'].includes(queue.paused)}
            onClick={() => run(queue.paused ? 'resume' : 'pause')}>
            <Icon name={queue.paused ? 'play' : 'pause'} size={14} />{queue.paused ? 'Resume queue' : 'Pause queue'}
          </Button>}
          {error && <p role="alert">{error}</p>}
          <ol aria-label="Queued tasks" aria-busy={saving}>
            {queue.items.map((item, i) => <li key={item.id}>
              <strong>{item.status === 'running' ? 'Started' : item.status === 'uncertain' ? 'Outcome unknown' : 'Pending'}</strong>
              <span className="caption"> · {new Date(item.addedAt).toLocaleString()}</span>
              {item.text && (item.text.length > 320 || item.text.split('\n').length > 6
                ? <details><summary>{item.text.slice(0, 80).trim()}… · Full request</summary>
                  <p className="queue-instructions">{item.text}</p></details>
                : <p className="queue-instructions">{item.text}</p>)}
              {!!item.files.length && <p className="caption">Files · {item.files.join(', ')}</p>}
              <div className="wrap-row">
                {item.status === 'pending' && <>
                  <Button small disabled={saving} onClick={() => setEdit({ item, revision: queue.revision })}>Edit</Button>
                  <Button small disabled={saving} onClick={() => run('pick', item.id)}>{item.files.length ? 'Replace files…' : 'Attach files…'}</Button>
                  {!!item.files.length && !!item.text && <Button small disabled={saving} onClick={() => run('files', item.id)}>Clear files</Button>}
                  {queue.items.length > 1 && <>
                    <Button small disabled={saving || queue.items[i - 1]?.status !== 'pending'} onClick={() => run('up', item.id)}>Move up</Button>
                    <Button small disabled={saving || i === queue.items.length - 1} onClick={() => run('down', item.id)}>Move down</Button>
                  </>}
                </>}
                {item.status !== 'running' && <Button small variant="text" disabled={saving} onClick={() => run('remove', item.id)}>Remove</Button>}
              </div>
            </li>)}
          </ol>
        </> : <p role="status">No more queued tasks.</p>)}
      </>}
  </EditorDialog>;
}

export function TaskQueue({ chatId, pending }) {
  const [open, setOpen] = useState(false);
  return <>
    {pending && <div className="task-queue">
      <button className="inline-row" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Icon name={pending.paused ? 'pause' : 'clock'} size={15} />
        <span>Task queue · {pending.count}{pending.paused ? ' · Paused' : ''}</span>
        <span className="manage-queue">{pending.paused ? 'Review' : 'Manage'}</span>
      </button>
    </div>}
    {open && <QueueDialog chatId={chatId} pending={pending} close={() => setOpen(false)} />}
  </>;
}
