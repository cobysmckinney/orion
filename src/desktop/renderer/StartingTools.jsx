// Starting tools in a bot's settings: which tool groups are ready from its
// first step (src/desktop/starting-tools.js). Each switch saves by itself.
import React, { useRef, useState } from 'react';
import { FormError, SettingsGroup, Toggle, useLoader } from './ui.jsx';

const count = tokens => tokens.toLocaleString();
const added = tokens => tokens ? `about ${count(tokens)} tokens` : 'under 100 tokens';

// What a group costs and where it can load now, in one line.
export function startingToolText({ about, chats, runs, always, tokens }) {
  if (!chats && !runs) return `${about ? about + ' ' : ''}Not available to this bot now, so it’s skipped. Your choice stays saved.`;
  const cost = always ? `Always ready in chats. Adds ${added(tokens)} to each request of its tasks.` : `Adds ${added(tokens)} to every request.`;
  const where = always || (chats && runs) ? '' : chats ? ' Chats only: scheduled tasks can’t use it now.' : ' Scheduled tasks only.';
  return `${about} ${cost}${where}`;
}

export function StartingToolsList({ groups, onChange }) {
  const chosen = groups.filter(group => group.chosen && (group.chats || group.runs));
  // Tools every chat has anyway are not part of what the choice adds there.
  const total = chosen.filter(group => !group.always).reduce((sum, group) => sum + group.tokens, 0);
  if (!groups.length) return <p className="page-note">This bot has no tool groups to choose from.</p>;
  return <>
    {groups.map(group => <Toggle key={group.id} id={`starting-tool-${group.id}`} label={group.title} description={startingToolText(group)}
      checked={group.chosen} onChange={on => onChange(group.id, on)} />)}
    <p className="page-note" role="status">{total ? `Your choices add about ${count(total)} tokens to every request.`
      : chosen.length ? 'Your choices add nothing to this bot’s chats.' : 'Nothing chosen. This bot loads tools when it needs them.'}</p>
  </>;
}

export function StartingTools({ api, bot, refresh }) {
  const { data, error, setData, reload } = useLoader(() => api.bots.startingTools(bot.id), refresh, bot.id);
  const [problem, setProblem] = useState('');
  // One change at a time, so the last answer is the current one. The switches
  // stay enabled: disabling the one in use would lose the keyboard's place.
  const saves = useRef(Promise.resolve());
  const change = (group, on) => {
    setProblem('');
    saves.current = saves.current.then(() => api.bots.setStartingTool(bot.id, group, on)).then(setData, failure => {
      setProblem(failure.message);
      reload();
    });
  };
  return <SettingsGroup id="bot-starting-tools" title="Starting tools"
    description="Have tools ready from the first step of this bot’s chats and scheduled tasks. This saves a step each time, but makes every request larger. It gives no new permission: accounts and approval rules apply as before.">
    {data ? <StartingToolsList groups={data.groups} onChange={change} /> : !error && <p className="page-note">Loading…</p>}
    <p className="page-note">A change counts from the next message or run. A conversation keeps the tools it has already loaded.</p>
    <FormError>{problem || error}</FormError>
  </SettingsGroup>;
}
