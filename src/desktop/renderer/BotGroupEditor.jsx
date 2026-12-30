import React, { useState } from 'react';
import { botNameKey, MAX_INVITES } from '../../bot-mentions.js';
import { editGroup, groupHandle, groupNameError, MAX_GROUP_NAME } from '../../bot-groups.js';
import { BotAvatar, BotOwner } from './BotAvatar.jsx';
import { EditorDialog, EditorForm } from './EditorForm.jsx';
import { Button, Field } from './ui.jsx';

// The member list is also the keyboard and touch alternative to dragging.
// Only ids and the group name leave this editor.
export function BotGroupEditor({ group, groups, profiles, notices, onSave, onClose }) {
  const [name, setName] = useState(group.name ?? '');
  const [selected, setSelected] = useState(group.botIds ?? []);
  const [deleting, setDeleting] = useState(false);
  const creating = !group.id;
  const title = deleting ? 'Delete group?' : creating ? 'New group' : 'Edit group';
  const trimmed = name.trim();
  const problem = groupNameError(trimmed, groups, group.id);
  const handle = groupHandle(trimmed, new Set(profiles.map(bot => botNameKey(bot.name))));
  // A chat can delete a member while the draft is open. Respect the
  // removal from saved preferences, but keep temporarily missing bots.
  const saved = groups.find(item => item.id === group.id)?.botIds ?? [];
  const members = selected.filter(id => !group.botIds?.includes(id) || saved.includes(id));
  const missing = [...new Set([...saved, ...members])].filter(id => !profiles.some(bot => bot.id === id));
  const choices = [...missing.map(id => ({ id, name: 'Unavailable bot', unavailable: true })), ...profiles];
  const save = async () => {
    if (!deleting && problem) throw new Error(problem);
    const id = group.id ?? 'group-' + crypto.randomUUID().slice(0, 8);
    const changes = deleting ? { id } : { id, name: trimmed, botIds: members };
    if (!await onSave(editGroup(groups, changes))) throw new Error('Couldn’t save the group. Try again.');
    onClose();
    // Creating the first group and deleting a group replace the opener.
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body && document.activeElement.id !== 'new-bot-group') return;
      const toggle = document.querySelector(`[aria-controls="${id}"]`);
      (toggle ?? document.getElementById('new-bot-group'))?.focus();
    });
  };
  return <EditorDialog key={String(deleting)} label={title} className="place-dialog group-dialog"
    initialFocus={deleting ? '.editor-actions .text-button' : '#group-name'} onCancel={onClose}>
    <EditorForm className="group-editor" onSubmit={save} onCancel={deleting ? () => setDeleting(false) : onClose}
      submitDisabled={!deleting && Boolean(problem)} submitVariant={deleting ? 'danger' : 'primary'}
      submitLabel={deleting ? 'Delete group' : creating ? 'Create group' : 'Save changes'}
      actions={!creating && !deleting && <Button variant="text" className="delete-profile" icon="trash" onClick={() => setDeleting(true)}>Delete group</Button>}>
      <h2>{title}</h2>
      {notices}
      {deleting ? <p>Delete “{group.name}”? Its bots will stay in the sidebar with their chats and settings.</p> : <>
        <Field label="Group name">
          <input id="group-name" value={name} onChange={event => setName(event.target.value)} maxLength={MAX_GROUP_NAME}
            required autoComplete="off" placeholder="Admin Team" aria-describedby="group-handle" />
        </Field>
        <p id="group-handle" className="subtext" role="status">
          {!trimmed ? 'Type @ in a message to invite the group.' : problem || <>Invite this group with <strong>@{handle}</strong></>}
        </p>
        <div className="spread group-members-title"><strong>Bots</strong><span className="caption">{members.length} of {MAX_INVITES} selected</span></div>
        <div className="group-members vstack" role="group" aria-label="Bots in this group">
          {choices.map(bot => {
            const owner = groups.find(item => item.id !== group.id && item.members.some(member => member.id === bot.id));
            const checked = members.includes(bot.id);
            return <label key={bot.id} className="hstack">
              <input type="checkbox" value={bot.id} checked={checked} disabled={!checked && members.length >= MAX_INVITES}
                onChange={() => setSelected(checked ? members.filter(id => id !== bot.id) : [...members, bot.id])} />
              <BotAvatar id={bot.id} size={26} /><BotOwner bot={bot} />
              {bot.unavailable && <span className="caption">~{bot.id}</span>}
              {owner && <span className="caption truncate" title={owner.name}>{checked ? 'Move from' : 'In'} {owner.name}</span>}
            </label>;
          })}
        </div>
        <p className="caption">Each bot belongs to one group. You can also drag bots into a group in the sidebar.</p>
      </>}
    </EditorForm>
  </EditorDialog>;
}
