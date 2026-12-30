import React from 'react';
import { LoadError } from './LoadError.jsx';
import { SettingsGroup, Toggle, useLoader } from './ui.jsx';
import { LABS } from '../../labs/list.js';
import { labAnchor, LABS_BLOCKED } from '../../labs/rules.js';
import { ISSUE_REPOSITORY } from '../../legacy-names.js';

function LabRow({ lab, blocked, onSet, onOpen }) {
  const url = `https://github.com/${ISSUE_REPOSITORY}/issues/${lab.issue}`;
  return <div>
    <Toggle id={labAnchor(lab.id)} label={lab.name} description={lab.description} checked={lab.on} disabled={blocked}
      onChange={on => onSet(lab.id, on)} />
    <p className="caption">Since Gizmo {lab.since} · <a href={url} aria-label={`Progress and feedback for ${lab.name}`}
      onClick={event => { event.preventDefault(); onOpen(url); }}>Progress and feedback</a></p>
  </div>;
}

// Settings, Labs. view: labsView() from main, null while it loads.
export function LabsPage({ view, onSet, onOpen }) {
  const labs = view?.labs.filter(lab => !lab.graduated) ?? [];
  return <SettingsGroup id="settings-labs" title="Experimental features"
    description="These can change or disappear. Turning one off stops it and keeps its data.">
    {view?.blocked && <p className="settings-empty" role="status">{LABS_BLOCKED}</p>}
    {view && !labs.length && <p className="settings-empty">There are no experiments right now.</p>}
    {labs.map(lab => <LabRow key={lab.id} lab={lab} blocked={view.blocked} onSet={onSet} onOpen={onOpen} />)}
  </SettingsGroup>;
}

// The switches of features that have left Labs for this Settings tab.
export function GraduatedPage({ view, tab, onSet }) {
  const labs = view?.labs.filter(lab => lab.graduated?.tab === tab) ?? [];
  if (!labs.length) return null;
  return <SettingsGroup id="settings-graduated" title="More features">
    {labs.map(lab => <Toggle key={lab.id} id={labAnchor(lab.id)} label={lab.name} description={lab.description}
      checked={lab.on} onChange={on => onSet(lab.id, on)} />)}
  </SettingsGroup>;
}

function LoadedLabs({ api, Page, onError, ...props }) {
  const request = useLoader(api.labs);
  const set = (id, on) => api.setLab(id, on).then(request.setData).catch(onError);
  return <><LoadError request={request} label="Labs" /><Page view={request.data} onSet={set} onOpen={url => api.openExternal(url).catch(onError)} {...props} /></>;
}

export const LabsSettings = props => <LoadedLabs Page={LabsPage} {...props} />;
export const GraduatedSettings = ({ tab, labs = LABS, ...props }) =>
  labs.some(lab => lab.graduated?.tab === tab) ? <LoadedLabs Page={GraduatedPage} tab={tab} {...props} /> : null;
