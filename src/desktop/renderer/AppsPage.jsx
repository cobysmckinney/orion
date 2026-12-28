import React, { memo, useEffect } from 'react';
import { BotAvatar, BotBadge, BotOwner } from './BotAvatar.jsx';
import { ConnectionsSettings } from './ConnectionsSettings.jsx';
import { useSubmission } from './EditorForm.jsx';
import { Icon } from './Icons.jsx';
import { Button, FormError, MenuItem, onMenuKeys, useLoader, useMenu } from './ui.jsx';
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

// Cycle through matching names by initial, including in a long roster.
function onBotKeys(event) {
  if (event.key.length !== 1 || !event.key.trim() || event.ctrlKey || event.altKey || event.metaKey) return onMenuKeys(event);
  const items = [...event.currentTarget.children];
  const start = items.indexOf(event.target) + 1;
  const letter = event.key.toLocaleLowerCase();
  const next = [...items.slice(start), ...items.slice(0, start)].find(item => item.textContent.toLocaleLowerCase().startsWith(letter));
  next?.focus();
}

function SkillBotPicker({ owner, profiles, disabled, onChoose }) {
  const { open, setOpen, root, trigger, act } = useMenu();
  useEffect(() => {
    if (!open) return;
    const page = root.current.closest('.apps-page');
    const dismiss = () => {
      if (root.current?.contains(document.activeElement)) trigger.current.focus({ preventScroll: true });
      setOpen(false);
    };
    page.addEventListener('scroll', dismiss);
    return () => page.removeEventListener('scroll', dismiss);
  }, [open]);

  return <div ref={root} className="skill-bot-picker">
    <button ref={trigger} type="button" className="skill-bot-trigger hstack" disabled={disabled}
      aria-label={`Choose bot for skills, ${owner.qualifiedName ?? owner.name}`} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)} onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        setOpen(true);
      }}>
      <BotAvatar id={owner.id} size={24} />
      <BotOwner bot={owner} />
      <Icon name="chevron" size={16} />
    </button>
    {open && <div className="header-menu" role="menu" aria-label="Choose bot for skills" onKeyDown={onBotKeys}
      onFocus={event => event.target.scrollIntoView({ block: 'nearest', container: 'nearest' })}>
      {profiles.map(bot => {
        const selected = bot.id === owner.id;
        return <MenuItem key={bot.id} role="menuitemradio" aria-checked={selected} autoFocus={selected}
          aria-label={bot.qualifiedName} title={bot.qualifiedName ?? bot.name}
          onClick={act(() => { if (!selected) onChoose(bot.id); })}>
          <BotAvatar id={bot.id} size={26} />
          <span className="roster-name"><span className="truncate">{bot.name}</span> <BotBadge bot={bot} /></span>
          {selected && <Icon name="check" size={18} />}
        </MenuItem>;
      })}
    </div>}
  </div>;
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
