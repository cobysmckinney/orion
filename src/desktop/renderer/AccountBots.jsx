import React, { useId, useState } from 'react';
import { Button } from './ui.jsx';
import { BRIDGE_NAME } from '../ipc/contract.js';
import { MAIN_BOT_IDENTITY } from '../../bot-mentions.js';

const api = window[BRIDGE_NAME];
const includes = (ids, id) => ids == null || ids.includes(id);
const roster = directory => directory.bots ?? [MAIN_BOT_IDENTITY];
const names = bots => bots.map(bot => bot.name).join(', ');

export function AccountBots({ directory, ids, onChange, disabled }) {
  const group = useId();
  return <fieldset className="app-permissions account-bots" disabled={disabled}>
    <legend>Which bots can use this account?</legend>
    <label>
      <input type="radio" name={group} checked={ids === null} onChange={() => onChange(null)} />
      <span>All bots<small>Includes Gizmo and any bots you create later.</small></span>
    </label>
    <label>
      <input type="radio" name={group} checked={ids !== null} onChange={() => onChange([])} />
      <span>Selected bots<small>New bots won’t have access. Older versions of Gizmo won’t see this connection.</small></span>
    </label>
    {ids !== null && <div className="account-choices">
      {roster(directory).map(bot => <label key={bot.id}>
        <input type="checkbox" checked={ids.includes(bot.id)} onChange={event =>
          onChange(event.target.checked ? [...ids, bot.id] : ids.filter(id => id !== bot.id))} />
        <span>{bot.name}</span>
      </label>)}
    </div>}
    {ids?.length === 0 && <p role="status">Select at least one bot.</p>}
  </fieldset>;
}

// Only a saved task with an explicit source has a known dependency.
// Never infer from a task name that a free-form prompt needs this account.
export function AccountImpact({ directory, app, before, after }) {
  const bots = roster(directory);
  const losing = bots.filter(bot => includes(before, bot.id) && !includes(after, bot.id));
  const gaining = bots.filter(bot => !includes(before, bot.id) && includes(after, bot.id));
  const tasks = (directory.tasks ?? []).filter(task => !task.requires || task.requires === app.id);
  return <div className="account-impact" role="status">
    {[losing, gaining].map((changed, i) => {
      if (!changed.length) return null;
      const affected = tasks.filter(task => changed.some(bot => bot.id === task.owner));
      return <div key={i}>
        <p><strong>{names(changed)}</strong> {i ? 'will gain access.' : 'will lose access.'}</p>
        {affected.length > 0 && <ul>{affected.map(task => <li key={task.id}>
          {task.name} · {bots.find(bot => bot.id === task.owner).name}
          {i ? ' can use the account.' : task.requires ? ' won’t be able to check this source.' : ' may need this account.'}
        </li>)}</ul>}
      </div>;
    })}
  </div>;
}

export function ManageBots({ directory, app, run, busy }) {
  const { botIds = null, accessRevision, scheduled } = app.connection;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(botIds);
  const selected = roster(directory).filter(bot => includes(botIds, bot.id));
  const same = draft === null ? botIds === null : botIds && draft.length === botIds.length && draft.every(id => botIds.includes(id));
  function save() {
    run(() => api.connections.apps.botAccess(app.id, draft, accessRevision));
  }
  return <div className="account-access">
    <p><strong>Bot access</strong> · {botIds === null ? 'All bots, including new bots' : names(selected) || 'No current bots'}
      {botIds !== null && ' · New bots are excluded'}</p>
    {editing ? <>
      <AccountBots directory={directory} ids={draft} onChange={setDraft} disabled={busy} />
      {!same && <AccountImpact directory={scheduled ? directory : { ...directory, tasks: [] }} app={app} before={botIds} after={draft} />}
      <p className="subtext">{scheduled ? 'Scheduled reads are on for the bots you choose.' : 'Scheduled reads stay off.'}</p>
      <div className="wrap-row">
        <Button small variant="primary" onClick={save} disabled={busy || same || draft?.length === 0}>Save bot access</Button>
        <Button small variant="text" onClick={() => setEditing(false)} disabled={busy}>Cancel</Button>
      </div>
    </> : <div><Button small disabled={busy} onClick={() => { setDraft(botIds); setEditing(true); }}>Change bot access</Button></div>}
  </div>;
}
