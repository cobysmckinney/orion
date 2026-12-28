import React from 'react';
import { Button, Toggle } from './ui.jsx';
import { Icon } from './Icons.jsx';
import { AppMark } from './AppMarks.jsx';

export function OptionalSkillRow({ skill, apps, library, expanded, onExpand, onOpenApp }) {
  const { name, title, icon, summary, example, enabled, conflict } = skill;
  const related = skill.apps.map(id => apps.find(app => app.id === id)).filter(Boolean);
  return <li className="optional-skill" data-optional-skill={name}>
    <div className="skill-choice">
      <button className="app-row" type="button" onClick={onExpand} aria-expanded={expanded}>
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
        {enabled && !conflict && !library.demo &&
          <Button small icon="chat" disabled={library.disabled} onClick={() => library.compose(skill)}>Try in chat</Button>}
      </div>
      {related.length > 0 && <div className="related-apps wrap-row">
        <span>Optional apps</span>
        {related.map(app => <button key={app.id} className="inline-row" type="button" onClick={() => onOpenApp(app)}>
          <AppMark id={app.id} />{app.name}
        </button>)}
      </div>}
    </div>}
  </li>;
}
