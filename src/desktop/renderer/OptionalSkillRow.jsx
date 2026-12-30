import React, { useLayoutEffect, useRef } from 'react';
import { Markdown } from './Markdown.jsx';
import { skillStatsText } from './learning-view.js';
import { Button, Toggle, useLoader } from './ui.jsx';
import { Icon } from './Icons.jsx';
import { AppMark } from './AppMarks.jsx';
import { readsMail, relatedApps } from './app-directory.js';

// Accounts stay in Settings. Opening a mail skill reads only whether this bot
// can read message text there, and shows no account.
function RelatedApps({ skill, library, onOpenApp }) {
  const { name: skillName, apps } = skill;
  const mail = readsMail(skill);
  const access = useLoader(() => mail ? library.mailAccess(apps) : null, null, `${library.owner}:${skillName}`);
  const known = mail ? access.data : apps;
  const related = known ? relatedApps({ name: skillName, apps: apps.map(app => app.id) }, known) : [];
  if (!related.length) return null;
  return <div className="related-apps wrap-row">
    <span>Optional apps in Accounts</span>
    {related.map(({ app: { id, name }, label }) => <button key={id} className="inline-row" type="button"
      aria-label={label === name ? 'View ' + name + ' in Accounts' : label + '. View in Accounts'} onClick={() => onOpenApp(id)}>
      <AppMark id={id} />{label}
    </button>)}
  </div>;
}

export function OptionalSkillRow({ skill, library, expanded, onExpand, onOpenApp, focused }) {
  const { name, title, icon, summary, example, enabled, conflict } = skill;
  const stats = skillStatsText(skill);
  const trigger = useRef(null);
  useLayoutEffect(() => {
    if (focused && enabled && !conflict) trigger.current.focus();
  }, [focused, enabled, conflict]);
  return <li className="optional-skill" data-optional-skill={name} data-skill-name={enabled && !conflict ? name : undefined}>
    <div className="skill-choice">
      <button ref={trigger} className="app-row" type="button" onClick={onExpand} aria-expanded={expanded}>
        <span className="app-symbol skill-symbol"><Icon name={icon} /></span>
        <span className="app-identity"><strong>{title}</strong>
          <small>{conflict ? 'A personal skill has this name. Rename its file to use this one.' : summary}</small>
        </span>
        <Icon name="chevron" size={15} />
      </button>
      {conflict && enabled
        ? <Button small disabled={library.disabled} onClick={() => library.toggle(name, false)}>Turn off</Button>
        : <Toggle hideLabel label={title + ' for ' + library.name} checked={enabled}
            disabled={library.disabled || conflict} onChange={value => library.toggle(name, value)} />}
    </div>
    {expanded && <div className="app-details skill-details">
      <div>
        {skill.fileHint && <p>{skill.fileHint}</p>}
        <p>{example}</p>
        {stats && <p className="subtext">{stats}</p>}
        {enabled && !conflict && !library.demo && <div className="wrap-row">
          <Button small icon="chat" disabled={library.disabled} onClick={() => library.compose(skill, example)}>
            {skill.fileHint ? 'Start in chat' : 'Try in chat'}
          </Button>
          <Button small disabled={library.disabled} onClick={() => library.compose(skill)}>Use skill</Button>
        </div>}
        {name === 'mail-digest' && !conflict && library.inbox && <>
          <p>Chat uses your usual approvals. For a read-only report with verified source checks, choose a one-time or repeating task.</p>
          <Button small icon="clock" disabled={library.disabled} onClick={library.inbox}>Check my inbox</Button>
        </>}
      </div>
      {skill.content && <details>
        <summary>Read instructions</summary>
        <div className="report"><Markdown text={skill.content} /></div>
      </details>}
      {skill.apps.length > 0 && <RelatedApps skill={skill} library={library} onOpenApp={onOpenApp} />}
    </div>}
  </li>;
}
