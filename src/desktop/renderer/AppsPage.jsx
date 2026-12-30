import React, { memo } from 'react';
import { BotAvatar, BotBadge, BotOwner } from './BotAvatar.jsx';
import { DirectoryPicker } from './DirectoryPicker.jsx';
import { Button, SettingsLink } from './ui.jsx';
import { libraryOwnerProps } from './bots-view.js';
import { SkillsPage } from './SkillsPage.jsx';

// The sidebar keeps its original destination and command aliases. Every
// way into the library uses the same per-bot skills and source previews.
export const AppsPage = memo(function AppsPage({ owner, profiles, onSelect, onCompose, onError, onChanged, refresh }) {
  if (!owner) return <main className="page apps-page" aria-label="Skills">
    <p className="page-note">This bot is unavailable.</p>
    <div className="wrap-row">
      {profiles.length > 0 && <Button small onClick={() => onSelect(profiles[0].id, 'apps')}>
        View skills for {profiles[0].name}
      </Button>}
      <SettingsLink tab="connections" />
    </div>
  </main>;
  return <SkillsPage owner={owner} refresh={refresh} onCompose={onCompose} onError={onError}
    {...libraryOwnerProps(owner.id, onChanged)}
    picker={(disabled, resetError) => <DirectoryPicker kind="skill-bot" label="Choose bot for skills" current={owner} options={profiles}
      disabled={disabled} onChoose={id => { resetError(); onSelect(id, 'apps'); }} renderOption={bot => <>
        <BotAvatar id={bot.id} size={26} />
        <span className="roster-name">
          <span className="truncate" title={bot.qualifiedName ?? bot.name}>{bot.name}</span> <BotBadge bot={bot} />
        </span>
      </>}>
      <BotAvatar id={owner.id} size={24} />
      <BotOwner bot={owner} />
    </DirectoryPicker>} />;
});
