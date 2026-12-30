import React, { useEffect, useState } from 'react';
import { BotAvatar } from './BotAvatar.jsx';
import { useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { Button, ConfirmButton, ExpandableRow, FormError, Select, SettingRow, SettingsGroup, useLoader, whenLabel } from './ui.jsx';
import { plural } from './text-format.js';

function Roles({ members, roles }) {
  return members.map(({ id, handle }, index) =>
    <p className="team-role" key={id}><strong>@{handle}</strong> can {roles[index]}.</p>);
}

function Pair({ pair, decide, saving, paused }) {
  const { id, members, conversations, tasks, lastChat, agreed, suggested } = pair;
  const masked = members.some(bot => bot.masked);
  const names = members.map(bot => '@' + bot.handle).join(' and ');
  return <ExpandableRow
    icon={<span className="board-team">{members.map(bot => <BotAvatar key={bot.id} id={bot.id} size={24} />)}</span>}
    title={<><span>{names}</span>{suggested && <span className="tag tag-brass">Review</span>}</>}
    sub={<div className="row-sub">{plural(tasks, 'shared task')} · {plural(conversations, 'conversation')}</div>}>
    {masked && <p className="caption">Teamwork is paused for this pair. A bot name is hidden for privacy. Rename that bot to resume.</p>}
    {agreed && <><strong>Saved roles</strong><Roles members={members} roles={agreed} /></>}
    {pair.recent?.tasks > 0 && <p className="caption">
      Since saving these roles, the pair finished {pair.recent.tasks - pair.recent.partial} of {plural(pair.recent.tasks, 'task')} in full.
    </p>}
    {suggested && <><strong>Suggested roles</strong><Roles members={members} roles={suggested} /></>}
    {!agreed && !suggested && <p>No saved roles yet.</p>}
    <p className="caption">
      {lastChat > 0 && <>Last conversation {whenLabel(new Date(lastChat).toISOString())} · </>}
      {plural(pair.followUps, 'task')} with a follow-up · {pair.partial} incomplete
    </p>
    <div className="row-actions">
      {suggested && <>
        <Button small variant="primary" disabled={saving || paused || masked} onClick={() => decide(id, 'approve')}>Use these roles</Button>
        <Button small disabled={saving} onClick={() => decide(id, 'dismiss')}>Dismiss</Button>
      </>}
      {pair.canUndo && <Button small disabled={saving} onClick={() => decide(id, 'undo')}>Undo role change</Button>}
      <ConfirmButton disabled={saving} label={`Forget teamwork for ${names}`} confirmLabel="Forget roles and history?"
        onConfirm={() => decide(id, 'forget')}>Forget pair</ConfirmButton>
    </div>
  </ExpandableRow>;
}

export function TeamworkSettings({ api, learningMode, privateWork }) {
  const request = useLoader(api.learning.teamwork);
  const { data, reload, setData } = request;
  const [limit, setLimit] = useState(5);
  useEffect(() => api.chats.onEvent(event => {
    if (event.type === 'teamwork-changed' || event.type === 'schedule-changed') reload();
  }), [api, reload]);
  const { run, saving, error } = useSubmission(async (id, decision) => {
    setData(await (decision ? api.learning.decideTeamwork(id, decision) : api.learning.setTeamScope(id)));
  }, reload);
  const paused = learningMode === 'off' || data?.scope === 'off';
  return <SettingsGroup id="settings-teamwork" title="Teamwork"
    description="After 90 seconds of quiet, two bots can agree on roles for their next shared task. They use their @handles and teamwork history. These conversations exclude your messages, files and bot notebooks.">
    <LoadError request={request} label="teamwork" loading />
    {data && <>
      <SettingRow label="Background conversations" description={learningMode === 'off'
        ? 'Paused while Learn from my work is off.'
        : paused ? 'Conversations and saved roles are paused. You can still invite bots with @.'
        : !privateWork ? 'Idle conversations are paused. Both bots must allow private work and scheduled tasks must be on.'
        : 'Up to two conversations a day. Each reserves two model requests from your daily learning limit.'}>
        <Select value={data.scope} aria-label="Background conversations" disabled={saving}
          onChange={event => run(event.target.value)}>
          <option value="shared">After shared tasks</option>
          <option value="all">All bots</option>
          <option value="off">Off</option>
        </Select>
      </SettingRow>
      <FormError>{error}</FormError>
      <p className="settings-empty">
        {data.scope === 'all' ? 'After a solo task, two bots can also introduce themselves. ' : ''}
        {!paused && learningMode === 'suggest' && 'Review suggested roles here before the pair uses them. '}
        {data.pairs.length ? 'Choose a pair to review its roles or forget its history.' : 'Invite bots with @ to start working together.'}
      </p>
      {!!data.pairs.length && <div className="rows">
        {data.pairs.slice(0, limit).map(pair => <Pair key={pair.id} pair={pair} decide={run} saving={saving} paused={paused} />)}
        {data.pairs.length > limit && <Button variant="text" small onClick={() => setLimit(limit + 10)}>Show more pairs</Button>}
      </div>}
    </>}
  </SettingsGroup>;
}
