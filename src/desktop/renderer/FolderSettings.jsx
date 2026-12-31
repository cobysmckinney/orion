import React, { useLayoutEffect, useRef, useState } from 'react';
import { Button, FormError, SettingsGroup, Toggle } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { FOLDER_SETTINGS } from './bots-view.js';
import { taskTitle } from './task-thread.js';
import { describeSchedule } from './schedule-view.js';

function Locations({ bot, settings, next = false }) {
  const { ownFolder, ownBrowser } = settings;
  const folder = ownFolder ? bot.locations?.separate : bot.locations?.original;
  const downloads = ownFolder ? bot.locations?.downloads : bot.downloadsFolder;
  return <div className={next ? 'next-location' : 'current-location'}>
    <h4>{next ? 'After saving' : 'Current'}</h4>
    <dl>
      <dt>Working folder</dt>
      <dd>{(next ? folder : bot.workspace) || (ownFolder ? 'Separate working folder' : 'Original workspace')}</dd>
      <dt>Downloads</dt>
      <dd>{downloads || (ownFolder ? 'Downloads in the working folder' : 'Your usual Downloads folder')}</dd>
      <dt>Website sign-ins and history</dt>
      <dd>{ownBrowser ? 'Only this bot and its tasks' : 'Shared with Gizmo and bots using its profile'}</dd>
    </dl>
  </div>;
}

function Tasks({ bot, tasks }) {
  return <div className="folder-tasks">
    <h4>Affected tasks ({tasks.length})</h4>
    {tasks.length ? <ul>{tasks.map(task => <li key={task.id}>
      {taskTitle(bot, task)}{task.schedule && <span> · {describeSchedule(task.schedule)}</span>}
    </li>)}</ul> : <p className="page-note">No tasks use these settings yet.</p>}
  </div>;
}

export function FolderSettings({ api, bot, active, onSave, onFolder }) {
  const primary = bot.id === MAIN_BOT;
  const current = bot.computer ?? { ownFolder: false, ownBrowser: false };
  const tasks = bot.schedule ? [bot, ...bot.tasks] : bot.tasks;
  const taskIds = tasks.map(task => task.id).sort();
  const revision = bot.locations?.revision;
  const [draft, setDraft] = useState(null);
  const settings = draft?.settings ?? current;
  const [wait, setWait] = useState(true);
  const [saved, setSaved] = useState(false);
  const changed = current.ownFolder !== settings.ownFolder || current.ownBrowser !== settings.ownBrowser;
  // Leaving the separate folder can lead back to a system folder.
  const system = !settings.ownFolder && current.ownFolder && bot.locations?.originalSystem;
  const [accepted, setAccepted] = useState(false);
  const unconfirmed = Boolean(system) && !accepted;
  const recreate = bot.folderUnavailable && settings.ownFolder;
  const saveLabel = recreate ? changed ? 'Create folder and save' : 'Create folder' : 'Save changes';
  const stale = draft && (draft.revision !== revision || draft.taskIds.join() !== taskIds.join());
  const request = useRef(null);
  const cancelWait = () => {
    if (request.current) api.bots.action(bot.id, 'cancel-computer', request.current).catch(problem => setError(problem.message));
  };
  // Switching tabs keeps the choices, but never leaves a pending switch
  // to run silently after the person has left this review.
  useLayoutEffect(() => { if (active) return cancelWait; }, [active, bot.id]);
  const { submit: apply, saving, error, setError } = useSubmission(async () => {
    if (stale || !revision) return;
    request.current = crypto.randomUUID();
    try {
      await onSave(bot.id, 'computer', { ...settings, taskIds, revision, waitForDownloads: wait, request: request.current,
        ...(system && accepted && { systemFolder: bot.locations.original }) });
      setDraft(null);
      setSaved(true);
      setWait(true);
    } finally { request.current = null; }
  });
  const edit = next => {
    setDraft(next ? { settings: next, taskIds, revision } : null);
    setError('');
    setSaved(false);
    setAccepted(false);
    if (!next || (next.ownFolder === current.ownFolder && next.ownBrowser === current.ownBrowser)) setWait(true);
  };
  const open = () => api.bots.openFolder(primary ? null : bot.id).catch(problem => setError(problem.message));
  return <SettingsGroup id="bot-computer" title={FOLDER_SETTINGS}
    description="This bot runs on your device with your account’s permissions. Choosing another folder doesn’t restrict access to other files."
    action={!bot.folderUnavailable && <Button small icon="folder" iconSize={15} onClick={open}>Open current folder</Button>}>
    {!primary && <>
      <Toggle id="bot-own-folder" label="Separate working folder" disabled={saving} checked={settings.ownFolder}
        onChange={ownFolder => edit({ ...settings, ownFolder })} />
      <Toggle id="bot-own-browser" label="Separate browser profile" disabled={saving} checked={settings.ownBrowser}
        onChange={ownBrowser => edit({ ...settings, ownBrowser })} />
    </>}
    <div className="folder-review" aria-live="polite">
      <Locations bot={bot} settings={current} />
      {(changed || bot.folderUnavailable) && <Locations bot={bot} settings={settings} next />}
    </div>
    {system && <div className="page-warning folder-notice">
      <p>The original folder is {system}. Your home folder is a safer place to work.</p>
      <label><input id="bot-system-folder" type="checkbox" checked={accepted} disabled={saving} onChange={event => setAccepted(event.target.checked)} /> Work in this system folder anyway</label>
      <div><Button small className="use-home-folder" disabled={saving} onClick={() => onFolder(bot.id, 'home-folder', bot.locations.original)}>Use home folder instead</Button></div>
    </div>}
    {!primary && <Tasks bot={bot} tasks={tasks} />}
    <p className="page-note">All bots share bookmarks. Connected accounts and their permissions stay as set in Settings → Accounts.</p>
    {bot.folderUnavailable && <p className="page-warning" role="status">
      This folder is unavailable. Put it back or create an empty folder for this bot. Gizmo won’t replace a link.
    </p>}
    {(changed || bot.folderUnavailable) && <>
      <Toggle id="bot-wait-downloads" label="Wait for downloads to finish" disabled={saving} checked={wait} onChange={setWait}
        description={wait ? 'Downloads finish in the current folder before the switch.' : 'Saving now stops this bot’s unfinished downloads.'} />
      <div>
        <p className="page-note">Saving closes this bot’s tabs. Existing files stay where they are.</p>
        {saving && wait && <p role="status" className="page-note">Waiting for this bot’s downloads to finish…</p>}
        {!saving && stale && !error && <p role="alert" className="page-warning">The settings or tasks changed. Review them again before saving.</p>}
        <div className="row-actions">
          {saving && wait ? <Button variant="text" onClick={cancelWait}>Cancel switch</Button>
            : changed && <Button variant="text" disabled={saving} onClick={() => edit(null)}>Cancel</Button>}
          {!saving && stale ? <Button onClick={() => edit(settings)}>Review updated choices</Button>
            : <Button variant="primary" disabled={saving || !revision || unconfirmed} onClick={apply}>
              {wait ? saveLabel : recreate ? 'Stop downloads and create folder' : 'Stop downloads and save'}
            </Button>}
        </div>
      </div>
    </>}
    {saved && !changed && <p role="status" className="page-note">Folder and browser profile saved.</p>}
    <FormError>{error}</FormError>
  </SettingsGroup>;
}
