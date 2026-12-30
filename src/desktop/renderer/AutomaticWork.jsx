import React, { useEffect } from 'react';
import { api } from './chat-actions.js';
import { useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { Button, FormError, Select, SettingsGroup, useLoader, useMinute } from './ui.jsx';

const modes = [
  ['quiet', 'Quiet', 'Only run work you request, including timers, triggers and reply watches.'],
  ['suggestions', 'Suggestions', 'Let bots send a recent exchange, assignments, notes and unresolved task names and statuses to your model to decide whether to message you.'],
  ['private', 'Suggestions and private work', 'Also allow private drafts and checklists. Eligible specialists can run their on-demand instructions and create new files in Work.'],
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
    : !bot.drafts && !bot.assignment && !bot.teamwork ? 'Private work is unavailable under the current permissions.' : '';
  const assignment = !messagesOnly && bot.assignment;
  let why = messagesOnly || [
    bot.drafts && 'Can save drafts and checklists in Files.',
    assignment && 'Can run its saved assignment and create files in Work.',
    bot.teamwork && 'Can discuss roles under Teamwork settings.',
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
    if (event.type === 'teamwork-changed' || event.type === 'schedule-changed') request.reload();
  }), [request.reload]);
  const { saving, error, run } = useSubmission(async (bot, scope) => {
    request.setData(await api.setAutomaticFolder(bot.id, bot.folder.revision, scope));
  }, request.reload);
  return <SettingsGroup id="settings-automatic-bots" title="Automatic work by bot"
    description="Mute a bot in Activity. Watching a folder is a separate choice on this computer. Files already present are skipped. A bot’s file triggers take priority.">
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
  const intro = preferences.automaticChoiceMade ? 'Schedules and triggers keep their own controls.' : 'Gizmo stays quiet until you choose.';
  return <>
    <SettingsGroup id="settings-automatic-work" title="When Gizmo is idle"
      description={pause || intro + ' Model requests can incur charges, even in the tray.'}>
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
        <p id="idle-cost">Across all bots, up to 16 checks, four follow-ups and two private actions in 24 hours, with one action per bot. Missing specialty labels at startup, specialist runs and Teamwork conversations can use additional requests.</p>
        <p id="idle-documents">A watched folder can send new filenames to your provider. Choose <strong>Names and documents</strong> to also allow text from up to 20 new text, Markdown, CSV, TSV, Word, Excel, PowerPoint or PDF files per run, each up to 16 MiB.</p>
        <p>Private work cannot replace or delete files, run commands, use connected accounts or send messages to others.</p>
      </div>
    </SettingsGroup>
    <AutomaticBots preferences={preferences} pause={pause} />
  </>;
}
