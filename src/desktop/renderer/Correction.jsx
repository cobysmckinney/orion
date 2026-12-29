import React, { useState } from 'react';
import { Button, Select, useLoader } from './ui.jsx';
import { EditorDialog, EditorForm, useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';

import { api } from './chat-actions.js';
export const learningPaused = 'Automatic learning is paused in this conversation. You can still ask me to save a preference or update a skill.';

function EditCorrection({ proposal, kind, save, close }) {
  const isSkill = kind === 'skill';
  const [selected, setSelected] = useState(0);
  const [drafts, setDrafts] = useState({});
  const skill = proposal.skills[selected];
  const key = isSkill ? skill.name : '';
  const text = drafts[key] ?? (isSkill ? skill.text.trimEnd() + '\n\n## User preference\n' + proposal.text + '\n' : proposal.text);
  const title = isSkill ? 'Update the relevant skill' : 'Remember for this bot';
  const submit = () => save(kind, isSkill ? { text, name: skill.name, revision: skill.revision, version: skill.version } : { text });
  return <EditorDialog label={title} className="task-dialog reply-editor" initialFocus="textarea" onCancel={close}>
    <EditorForm onSubmit={submit} onCancel={close} submitLabel={isSkill ? 'Save new version' : 'Save preference'} savingLabel="Saving…" submitDisabled={!text.trim()}>
      <h2>{title}</h2>
      {proposal.goal && <p className="subtext">For “{proposal.goal}”</p>}
      {isSkill && proposal.skills.length > 1 && <label className="field"><span>Skill used on this task</span>
        <Select value={selected} onChange={event => setSelected(Number(event.target.value))}>
          {proposal.skills.map((item, index) => <option key={item.name} value={index}>{item.name}</option>)}
        </Select>
      </label>}
      <label className="field">
        <span>{isSkill ? skill.name + ' · editing version ' + skill.version : 'Preference for future tasks'}</span>
        <textarea rows={isSkill ? 14 : 4} required maxLength={isSkill ? 12000 : 700}
          value={text} onChange={event => setDrafts({ ...drafts, [key]: event.target.value })} />
        <small>{isSkill ? 'Review the new instruction at the end. The current version stays in history.' :
          'Keep only the general rule. Leave out names, private details and credentials.'}</small>
      </label>
    </EditorForm>
  </EditorDialog>;
}

export function Correction({ chatId, id, onNotice }) {
  const [kind, setKind] = useState('');
  const request = useLoader(() => api.chats.correction(chatId, id), null, id);
  const save = async (choice, edit) => {
    const result = await api.chats.decideCorrection(chatId, id, choice, edit);
    setKind('');
    if (!result.recorded) onNotice(result.saved ? 'Saved, but the chat history could not be updated.' : 'The choice could not be saved with this chat.');
    else if (choice === 'dismiss') onNotice(learningPaused);
    else if (result.saved && !result.undoable) onNotice('Saved. To remove this preference, open Memory and choose Forget.');
  };
  const dismiss = useSubmission(() => save('dismiss', {}));
  if (!request.data) return <LoadError request={request} label="correction" />;
  return <div className="reply-correction">
    <div className="reply-tabs">
      <span>Should I remember that?</span>
      <Button small variant="text" title="Skip this save and pause automatic learning in this conversation" disabled={dismiss.saving} onClick={() => dismiss.run()}>Just this time</Button>
      <Button small disabled={dismiss.saving} onClick={() => setKind('memory')}>Remember for this bot</Button>
      {!!request.data.skills.length && <Button small disabled={dismiss.saving} onClick={() => setKind('skill')}>Update the relevant skill</Button>}
    </div>
    {dismiss.error && <p role="alert">{dismiss.error}</p>}
    {kind && <EditCorrection proposal={request.data} kind={kind} close={() => setKind('')} save={save} />}
  </div>;
}
