import React, { memo } from 'react';
import { BotAvatar } from './BotAvatar.jsx';
import { ConnectionsSettings } from './ConnectionsSettings.jsx';
import { useSubmission } from './EditorForm.jsx';
import { Button, FormError, useLoader } from './ui.jsx';
import { LoadError } from './LoadError.jsx';
import { libraryOwnerProps } from './bots-view.js';
import { OPTIONAL_SKILLS } from '../../optional-skills/catalog.js';
import { BRIDGE_NAME } from '../ipc/contract.js';

const api = window[BRIDGE_NAME];

// Bind each save to a particular bot. A late reply may refresh its own
// library but cannot update another bot's switches or start a chat.
export const AppsPage = memo(function AppsPage({ owner, profiles, onSelect, onCompose, onError, onChanged }) {
  return <main className="page apps-page" aria-label="Apps & skills">
    {owner ? <Directory key={owner.id} owner={owner} profiles={profiles} onSelect={onSelect}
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

function Directory({ owner, botId, profiles, onSelect, onCompose, onError, onChanged }) {
  const request = useLoader(() => api.optionalSkills(botId));
  const { data } = request;
  const { run, saving, error } = useSubmission(async (name, checked) => {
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
        <BotAvatar id={owner.id} size={24} />
        <select aria-label="Choose bot for skills" value={owner.id} disabled={saving}
          onChange={event => onSelect(event.target.value, 'apps')}>
          {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.qualifiedName ?? profile.name}</option>)}
        </select>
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
