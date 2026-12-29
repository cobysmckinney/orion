import React, { useRef, useState } from 'react';
import { Button, Select, ConfirmButton } from './ui.jsx';

const labels = {
  make_directory: 'Create folders', edit_file: 'Edit files', copy_path: 'Copy',
  move_path: 'Move', delete_path: 'Delete', run_shell: 'One exact shell command',
};

function Grant({ grant, name, pending, onRevoke }) {
  const task = grant.scope === 'task';
  const tree = grant.path?.endsWith('/**');
  const scope = tree ? grant.path.slice(0, -3) : grant.path || grant.cwd;
  const label = labels[grant.tool] ?? grant.tool;
  return <li className="scoped-rule">
    <div>
      <p><strong>{name}</strong> <span className="tag">{grant.active ? (task ? 'This task' : 'This bot') : 'Inactive'}</span></p>
      <p>{label}{(tree || grant.tool === 'run_shell') && ' in'} <code><bdi>{scope}</bdi></code>{tree && ' and its subfolders'}</p>
      {grant.scriptCount > 0 && <p className="caption">Only with unchanged scripts ({grant.scriptCount})</p>}
      <p className="caption">#{grant.id.slice(0, 8)} · {new Date(grant.added).toLocaleString()} · {task ? 'Until this task or chat ends' : 'Includes scheduled work'}</p>
    </div>
    <ConfirmButton className="text-button small-button" confirmLabel="Confirm revoke" disabled={pending}
      label={`Revoke ${label} for ${name} in ${scope}, permission ${grant.id.slice(0, 8)}`} onConfirm={() => onRevoke(grant)}>Revoke</ConfirmButton>
  </li>;
}

export function ScopedPermissions({ scopes: { bots, grants, warnings }, request, onError, remove }) {
  const [selected, setSelected] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const selector = useRef(null);
  const names = new Map(bots.map(bot => [bot.id, bot.name]));
  const available = new Map(names);
  for (const grant of grants) if (!available.has(grant.owner)) available.set(grant.owner, `Removed bot · ${grant.owner}`);
  const owner = available.has(selected) ? selected : '';
  const visible = grants.filter(grant => !owner || grant.owner === owner);
  async function revoke({ scope, owner, id }) {
    if (pending) return;
    setPending(true);
    setNotice('');
    try {
      request.setData(await remove(scope, owner === 'main' ? null : owner, id));
      setNotice('Permission revoked. Any other matching rules still apply.');
      selector.current?.focus();
    } catch (error) {
      await request.reload();
      onError(error);
    } finally { setPending(false); }
  }
  return <section className="scoped-permissions" aria-label="Permissions by bot">
    <div className="scoped-toolbar">
      <h3 className="rule-section-head">Task and bot permissions</h3>
      <Select aria-label="Filter permissions by bot" ref={selector} value={owner} onChange={event => { setSelected(event.target.value); setNotice(''); }}>
        <option value="">All bots</option>
        {[...available].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </Select>
      <Button small disabled={pending} onClick={() => { setNotice(''); request.reload(); }}>Refresh</Button>
    </div>
    <p className="settings-empty">Choose these when Gizmo asks. Task permissions last only in the open chat. Bot permissions stay until revoked.</p>
    {warnings.map(warning => <p key={warning} className="form-error">{warning}</p>)}
    {visible.length ? <ul className="scoped-list">{visible.map(grant => <Grant key={grant.id} grant={grant} pending={pending}
      name={grant.active ? names.get(grant.owner) : `Removed bot · ${grant.owner}`} onRevoke={revoke} />)}</ul>
      : <p className="settings-empty">No task or bot permissions{owner && ' for this bot'}.</p>}
    {notice && <p role="status" className="caption">{notice}</p>}
  </section>;
}
