import React, { useEffect } from 'react';
import { api } from './chat-actions.js';
import { useSubmission } from './EditorForm.jsx';
import { HelpLink } from './HelpLink.jsx';
import { LoadError } from './LoadError.jsx';
import { Button, FormError, Select, SettingsGroup, useLoader, useMinute } from './ui.jsx';

const modes = [
  ['quiet', 'Quiet', 'Only work you ask for, including schedules and triggers.'],
  ['suggestions', 'Suggestions', 'Bots may message you first. To decide, they send your provider a recent exchange, assignments, notes and task names and statuses.'],
  ['private', 'Suggestions and private work', 'Also prepare drafts, and let eligible specialists run their instructions and create files in Work.'],
];

const choice = mode => ({ automaticFollowUps: mode !== 'quiet', automaticActions: mode === 'private' });

export function AutomaticWorkNotice({ onReview, onPreferences }) {
  return <section className="automatic-notice wrap-row" aria-label="Choose idle work">
    <span>Allow suggestions while Gizmo is idle? Model usage may cost money. Gizmo stays quiet until you choose.</span>
    <div className="hstack">
      <Button id="keep-quiet" small variant="text" onClick={() => onPreferences(choice('quiet'))}>Keep quiet</Button>
      <Button id="review-idle-work" small onClick={onReview}>Review options</Button>
    </div>
  </section>;
}

function pauseReason(settings) {
  if (settings.runsDisabled) return 'Paused by your administrator.';
  if (!settings.schedulerEnabled) return 'Paused while scheduled tasks are off.';
  return '';
}

const assignmentReasons = {
  folder: 'A separate folder is required for assignments.',
  permissions: 'File creation is restricted.',
  unavailable: 'The assignment folder is unavailable or restricted.',
  instructions: 'No assignment instructions are saved.',
  scheduled: 'Its assigned task stays under its own controls in Activity.',
  queued: 'A requested run takes priority.',
};

// Show the effect of the current selection, including unsaved changes.
// The host independently checks the saved choice at execution and delivery.
export function botChoice(bot, preferences, pause) {
  const stopped = bot.demo ? 'The demo does not run background work.' : pause ||
    (bot.starter && !bot.enabled ? 'Follow-ups are off. The briefing has its own schedule.'
      : bot.quiet ? 'Follow-ups are off. Allow them in Activity.'
      : !bot.enabled ? 'This bot is paused.'
      : preferences.mutedFollowUps?.includes(bot.id) ? 'Follow-ups are muted in Activity.'
      : preferences.automaticFollowUps !== true ? 'Quiet for all bots.' : '');
  if (stopped) {
    const watched = bot.folder && bot.folder.scope !== 'off';
    return { mode: 'Quiet', why: stopped + (watched ? ' The folder watch is paused.' : '') };
  }
  const messagesOnly = preferences.automaticActions !== true ? 'Private work is off for all bots.'
    : preferences.mutedActions?.includes(bot.id) ? 'Private work is muted in Activity.'
    : bot.restricted ? 'This bot needs your approval for actions.'
    : !bot.drafts && !bot.assignment ? 'Private work is unavailable under the current permissions.' : '';
  const assignment = !messagesOnly && bot.assignment;
  let why = messagesOnly || [
    bot.drafts && 'Can save drafts and checklists in Files.',
    assignment && 'Can run its saved assignment and create files in Work.',
    assignmentReasons[bot.assignmentBlock],
  ].filter(Boolean).join(' ');
  if (bot.running) why += ' Waiting for this bot’s current run to finish.';
  if (bot.folder?.scope === 'names' || (bot.folder?.scope === 'documents' && !assignment)) why += ' Only new filenames from this folder can reach the provider.';
  if (bot.folder?.scope === 'documents' && assignment) why += ' New filenames and eligible document contents can reach the provider.';
  if (bot.folder?.scope === 'off') why += ' No folder is watched.';
  return { mode: messagesOnly ? 'Suggestions' : 'Suggestions and private work', why, names: true, documents: assignment };
}

function AutomaticBots({ preferences, pause }) {
  const request = useLoader(api.automaticOptions, Math.floor(useMinute() / 60_000));
  useEffect(() => api.chats.onEvent(event => {
    if (event.type === 'schedule-changed') request.reload();
  }), [request.reload]);
  const { saving, error, run } = useSubmission(async (bot, scope) => {
    request.setData(await api.setAutomaticFolder(bot.id, bot.folder.revision, scope));
  }, request.reload);
  return <SettingsGroup id="settings-automatic-bots" title="Automatic work by bot"
    description="Choose which folder each bot may watch on this computer.">
    <LoadError request={request} label="bot choices" loading />
    {request.data?.map(bot => {
      const { mode, why, names, documents } = botChoice(bot, preferences, pause);
      const { folder } = bot;
      return <div className="automatic-bot" key={bot.id} data-automatic-bot={bot.id}>
        <div className="wrap-row"><strong>{bot.name}</strong><span>{mode}</span></div>
        <p className="subtext" id={'automatic-reason-' + bot.id}>{why}</p>
        {folder && <>
          {folder.changed && <p className="subtext">The previous folder is unavailable or has changed. Choose again to watch it.
            {' '}<Button variant="text" small disabled={saving} onClick={() => run(bot, 'off')}>Forget previous folder</Button></p>}
          {folder.path ? <div className="automatic-folder">
            <label htmlFor={'automatic-folder-' + bot.id}>Folder access for {bot.name}
              <span className="caption">{folder.path}</span>
            </label>
            <Select id={'automatic-folder-' + bot.id} value={folder.scope} aria-describedby={'automatic-reason-' + bot.id + ' idle-documents'}
              disabled={saving || (!names && folder.scope === 'off')} onChange={event => run(bot, event.target.value)}>
              <option value="off">Don’t watch</option>
              <option value="names" disabled={!names}>Filenames only</option>
              <option value="documents" disabled={!documents}>Names and documents</option>
            </Select>
          </div> : !folder.changed && <p className="caption">This folder is unavailable or restricted.</p>}
        </>}
      </div>;
    })}
    <FormError>{error}</FormError>
  </SettingsGroup>;
}

export function AutomaticWorkSettings({ preferences, values, onPreferences }) {
  const selected = preferences.automaticFollowUps !== true ? 'quiet' : preferences.automaticActions === true ? 'private' : 'suggestions';
  const pause = pauseReason(values);
  const intro = preferences.automaticChoiceMade ? '' : 'Gizmo stays quiet until you choose. ';
  return <>
    <SettingsGroup id="settings-automatic-work" title="When Gizmo is idle"
      description={pause || intro + 'Model requests can cost money, even in the tray.'}>
      <div role="radiogroup" aria-label="Idle work" className="automatic-modes" aria-describedby="idle-cost">
        {modes.map(([mode, title, detail]) => <label key={mode}>
          <input type="radio" name="idle-work" id={'idle-' + mode} value={mode}
            aria-label={title} aria-describedby={'idle-detail-' + mode}
            checked={preferences.automaticChoiceMade && selected === mode} disabled={Boolean(pause) && mode !== 'quiet'}
            onChange={() => onPreferences(choice(mode))} />
          <span><strong>{title}</strong><span className="subtext" id={'idle-detail-' + mode}>{detail}</span></span>
        </label>)}
      </div>
      <div className="automatic-cost subtext">
        <p id="idle-cost">In 24 hours, all bots together make up to 16 checks, four messages and two private actions. A specialist’s action can use more requests.</p>
        <p id="idle-documents">A folder you choose to watch sends new filenames to your provider, and document text only if you allow it.</p>
        <p>Private work can never replace or delete files, run commands, use connected accounts or message other people.</p>
        <p><HelpLink topic="bots-and-schedules" heading="Choose what happens while Gizmo is idle">How idle work runs</HelpLink></p>
      </div>
    </SettingsGroup>
    <AutomaticBots preferences={preferences} pause={pause} />
  </>;
}
