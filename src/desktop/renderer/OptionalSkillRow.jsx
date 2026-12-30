import React, { useLayoutEffect, useRef } from 'react';
import { Markdown } from './Markdown.jsx';
import { skillStatsText } from './learning-view.js';
import { Button, Toggle } from './ui.jsx';
import { Icon } from './Icons.jsx';
import { AppMark } from './AppMarks.jsx';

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
        <p>{example}</p>
        {stats && <p className="subtext">{stats}</p>}
        {enabled && !conflict && !library.demo && <div className="wrap-row">
          <Button small icon="chat" disabled={library.disabled} onClick={() => library.compose(skill, example)}>Try in chat</Button>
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
      {skill.apps.length > 0 && <div className="related-apps wrap-row">
        <span>Optional apps in Accounts</span>
        {skill.apps.map(app => <button key={app.id} className="inline-row" type="button" aria-label={'View ' + app.name + ' in Accounts'} onClick={() => onOpenApp(app.id)}>
          <AppMark id={app.id} />{app.name}
        </button>)}
      </div>}
    </div>}
  </li>;
}
