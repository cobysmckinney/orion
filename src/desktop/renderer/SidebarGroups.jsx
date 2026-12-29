import React, { useLayoutEffect, useRef, useState } from 'react';
import { MAX_INVITES } from '../../bot-mentions.js';
import { MAX_GROUPS, moveToGroup } from '../../bot-groups.js';
import { Icon, IconButton } from './Icons.jsx';
import { Button } from './ui.jsx';

export function NewGroup({ onEdit, full }) {
  return <Button id="new-bot-group" variant="text" icon="plus" disabled={!onEdit || full}
    title={full ? `You can create up to ${MAX_GROUPS} groups` : 'Create a group of bots'}
    onClick={() => onEdit({})}>New group</Button>;
}

const BOT_DRAG = 'application/x-gizmo-bot';

// Accept only a drag started by a bot row in this list. Neither files
// nor text dragged in from another window can change group membership.
export function SidebarGroups({ roster, mainBot, selected, pinned, onEdit, onSave, row }) {
  const { groups, mainGrouped, others } = roster;
  const [closed, setClosed] = useState([]);
  const [over, setOver] = useState(null);
  const [dragging, setDragging] = useState(null);
  const list = useRef(null);
  const source = useRef(null);
  // Pins change presentation only. Invitations, drop targets and the
  // editor always use the full membership, even in an all-pinned group.
  const pinIds = new Set(pinned.map(bot => bot.id));
  const unpinned = bot => !pinIds.has(bot.id);
  const remaining = others.filter(unpinned);
  const active = !pinIds.has(selected) && groups.find(group => group.members.some(bot => bot.id === selected));
  const visible = active && !closed.includes(active.id);
  const movingOut = dragging && groups.some(group => group.members.some(bot => bot.id === dragging));
  const expand = id => setClosed(ids => ids.includes(id) ? ids.filter(item => item !== id) : ids);
  useLayoutEffect(() => {
    if (active) expand(active.id);
  }, [selected, active?.id]);
  useLayoutEffect(() => {
    if (visible) list.current.querySelector('.selected')?.scrollIntoView({ block: 'nearest', container: 'nearest' });
  }, [selected, visible]);

  const start = event => {
    const id = event.target.closest('.chat-open')?.closest('[data-bot-id]')?.dataset.botId;
    if (!id || !onEdit) { event.preventDefault(); return; }
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(BOT_DRAG, id);
    source.current = id;
    setDragging(id);
  };
  const finish = () => {
    source.current = null;
    setDragging(null);
    setOver(null);
  };
  const dropArea = group => {
    const id = group?.id ?? 'other';
    const full = group?.botIds.length >= MAX_INVITES;
    return {
      'data-drop': over === id ? (full ? 'full' : 'move') : undefined,
      onDragOver(event) {
        if (!source.current || (!group && !movingOut) || group?.members.some(bot => bot.id === source.current)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = full ? 'none' : 'move';
        setOver(id);
      },
      onDragLeave(event) {
        if (!event.currentTarget.contains(event.relatedTarget)) setOver(null);
      },
      onDrop(event) {
        const botId = source.current;
        if (!botId || event.dataTransfer.getData(BOT_DRAG) !== botId) return;
        event.preventDefault();
        finish();
        if (full || !onEdit) return;
        const next = moveToGroup(groups, botId, group);
        if (!next) return;
        if (group) expand(group.id);
        onSave(next);
      },
    };
  };
  return <ul ref={list} id="bots-list" className={pinned.length ? 'side-list with-tiles' : 'side-list vstack'} onDragStart={start} onDragEnd={finish}>
    {pinned.map(bot => {
      const group = groups.find(item => item.members.some(member => member.id === bot.id));
      return row(bot, true, group ? () => expand(group.id) : undefined);
    })}
    {!mainGrouped && unpinned(mainBot) && row(mainBot)}
    <li className="group-heading spread subtext"><span>Groups</span><NewGroup onEdit={onEdit} full={groups.length >= MAX_GROUPS} /></li>
    {groups.map(group => {
      const { id, name, handle, members, unavailable, botIds } = group;
      const rows = members.filter(unpinned);
      const above = members.filter(bot => pinIds.has(bot.id));
      const open = !closed.includes(id);
      const full = over === id && botIds.length >= MAX_INVITES;
      return <li key={id} className="sidebar-group" data-group-id={id} {...dropArea(group)}>
        <div className="group-head hstack">
          <button type="button" className="group-toggle hstack" aria-controls={id} aria-expanded={open}
            aria-current={!open && active === group ? 'page' : undefined}
            title={`${name} (@${handle})`} onClick={() => open ? setClosed(ids => [...ids, id]) : expand(id)}>
            <Icon name="chevron" size={15} />
            <span className="truncate">{name}</span>
            <span className="caption">{full ? `Full · ${MAX_INVITES} bots` : <>
              {botIds.length}<span className="sr-only">{botIds.length === 1 ? ' bot' : ' bots'}</span>
            </>}</span>
          </button>
          <IconButton icon="pencil" size={15} label={`Edit group ${name}`} onClick={() => onEdit(group)} disabled={!onEdit} />
        </div>
        <div id={id} hidden={!open}>
          {above.length > 0 && <div className="subtext pinned-members">Pinned above · {above.map(bot => bot.name).join(', ')}</div>}
          {rows.length > 0 && <ul className="side-list vstack" aria-label={name}>{rows.map(bot => row(bot))}</ul>}
          {(!members.length || unavailable > 0) && <button type="button" className="empty-group subtext"
            onClick={() => onEdit(group)} disabled={!onEdit}>
            {unavailable ? `${unavailable} unavailable · Edit group` : 'Drag bots here or choose bots'}
          </button>}
        </div>
      </li>;
    })}
    {(remaining.length > 0 || movingOut) && <li className="ungrouped" {...dropArea(null)}>
      <div className="subtext">{movingOut ? 'Move out of group' : 'Other bots'}</div>
      <ul className="side-list vstack" aria-label="Other bots">{remaining.map(bot => row(bot))}</ul>
    </li>}
  </ul>;
}
