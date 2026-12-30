import React, { useEffect, useState } from 'react';
import { BotAvatar } from './BotAvatar.jsx';
import { useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { Button, ConfirmButton, ExpandableRow, FormError, SettingsGroup, useLoader, whenLabel } from './ui.jsx';
import { plural } from './text-format.js';

function Pair({ pair, forget, saving }) {
  const { id, members, tasks, lastChat, agreed, suggested, previous } = pair;
  const names = members.map(bot => '@' + bot.handle).join(' and ');
  return <ExpandableRow
    icon={<span className="board-team">{members.map(bot => <BotAvatar key={bot.id} id={bot.id} size={24} />)}</span>}
    title={names} sub={<div className="row-sub">{plural(tasks, 'shared task')}</div>}>
    {members.some(bot => bot.masked) && <p className="caption">A name is hidden or the bot is unavailable.</p>}
    {[['Saved roles', agreed], ['Previous roles', previous], ['Suggested roles', suggested]].map(([label, roles]) =>
      roles && <React.Fragment key={label}>
        <strong>{label}</strong>
        {members.map(({ id, handle }, index) =>
          <p className="team-role" key={id}><strong>@{handle}</strong> · {roles[index]}</p>)}
      </React.Fragment>)}
    {!agreed && !suggested && !previous && <p>No saved roles.</p>}
    {lastChat > 0 && <p className="caption">Last conversation {whenLabel(new Date(lastChat).toISOString())}</p>}
    <div className="row-actions">
      <ConfirmButton disabled={saving} label={`Forget roles for ${names}`} confirmLabel="Forget roles and history?"
        onConfirm={() => forget(id)}>Forget pair</ConfirmButton>
    </div>
  </ExpandableRow>;
}

export function EarlierAgreements({ api }) {
  const request = useLoader(api.learning.legacyRoles);
  const { data, reload, setData } = request;
  const [limit, setLimit] = useState(5);
  useEffect(() => api.chats.onEvent(event => {
    if (event.type === 'schedule-changed') reload();
  }), [api, reload]);
  const { run, saving, error } = useSubmission(async id => setData(await api.learning.forgetLegacyRoles(id)), reload);
  return <SettingsGroup id="settings-legacy-roles" title="Earlier bot agreements"
    description="You can inspect or forget roles from older versions. Gizmo no longer uses these roles or starts conversations to choose them.">
    <LoadError request={request} label="earlier agreements" loading />
    <FormError>{error}</FormError>
    {data && (!data.length ? <p className="settings-empty">No earlier agreements.</p> : <div className="rows">
      {data.slice(0, limit).map(pair => <Pair key={pair.id} pair={pair} forget={run} saving={saving} />)}
      {data.length > limit && <Button variant="text" small onClick={() => setLimit(limit + 10)}>Show more pairs</Button>}
    </div>)}
  </SettingsGroup>;
}
