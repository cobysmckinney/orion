import React, { memo } from 'react';
import { BotAvatar, BotBadge, BotOwner } from './BotAvatar.jsx';
import { ConnectionsSettings } from './ConnectionsSettings.jsx';
import { useSubmission } from './EditorForm.jsx';
import { DirectoryPicker } from './DirectoryPicker.jsx';
import { Button, FormError, useLoader } from './ui.jsx';
import { LoadError } from './LoadError.jsx';
import { libraryOwnerProps } from './bots-view.js';
import { OPTIONAL_SKILLS } from '../../optional-skills/catalog.js';
import { BRIDGE_NAME } from '../ipc/contract.js';

const api = window[BRIDGE_NAME];

export const AppsPage = memo(function AppsPage({ owner, profiles, onSelect, onCompose, onError, onChanged }) {
  return <main className="page apps-page" aria-label="Apps & skills">
    {owner ? <Directory owner={owner} profiles={profiles} onSelect={onSelect}
      onCompose={onCompose} onError={onError} {...libraryOwnerProps(owner.id, onChanged)} />
      : <>
          <div className="wrap-row">
            <p className="page-note">This bot is unavailable.</p>
            {profiles.length > 0 && <Button small onClick={() => onSelect(profiles[0].id, 'apps')}>
              View skills for {profiles[0].name}
            </Button>}
          </div>
          <ConnectionsSettings onError={onError} />
        </>}
  </main>;
});

function SkillBotPicker({ owner, profiles, disabled, onChoose }) {
  return <DirectoryPicker kind="skill-bot" label="Choose bot for skills" current={owner} options={profiles}
    disabled={disabled} onChoose={onChoose} renderOption={bot => <>
      <BotAvatar id={bot.id} size={26} />
      <span className="roster-name">
        <span className="truncate" title={bot.qualifiedName ?? bot.name}>{bot.name}</span> <BotBadge bot={bot} />
      </span>
    </>}>
    <BotAvatar id={owner.id} size={24} />
    <BotOwner bot={owner} />
  </DirectoryPicker>;
}

function Directory({ owner, botId, profiles, onSelect, onCompose, onError, onChanged }) {
  // Key only the skills request so the picker, search and filters stay put.
  // A late reply cannot change another bot's switches.
  const request = useLoader(() => api.optionalSkills(botId), null, botId);
  const { data } = request;
  const { run, saving, error, setError } = useSubmission(async (name, checked) => {
    request.setData(await api.setOptionalSkill(botId, name, checked));
    onChanged();
  });
  const name = owner.qualifiedName ?? owner.name;
  const options = OPTIONAL_SKILLS.map(skill => ({
    ...skill, conflict: data?.conflicts.includes(skill.name), enabled: data?.enabled.includes(skill.name) ?? false,
  }));
  const library = {
    options, name, demo: data?.demo, disabled: saving || !data,
    toggle: run,
    compose: skill => onCompose(owner.id, `/skills run ${skill.name} ${skill.example}`),
    heading: <div className="skills-heading wrap-row">
      <div className="inline-row">
        <h2>Skills for</h2>
        <SkillBotPicker owner={owner} profiles={profiles} disabled={saving}
          onChoose={id => { setError(''); onSelect(id, 'apps'); }} />
      </div>
      <Button variant="text" small onClick={() => onSelect(owner.id, 'skills')}>Skill library</Button>
    </div>,
  };
  return <>
    <LoadError request={request} label="optional skills" />
    <FormError>{error}</FormError>
    <ConnectionsSettings onError={onError} library={library} />
  </>;
}
