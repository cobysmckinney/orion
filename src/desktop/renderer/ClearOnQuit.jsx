import React from 'react';
import { FormError, Toggle, useLoader } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { HelpLink } from './HelpLink.jsx';

// The Browser panel's options: clearing the profile's website sign-ins at
// quit. view: { on, pending, lost } from main, null while it loads.
export function ClearOnQuitSetting({ view, botName, ownBrowser, saving = false, error = '', onChange }) {
  return <>
    <Toggle id="browser-clear-on-quit" label="Clear website sign-ins when Gizmo quits" checked={view?.on === true} disabled={saving || !view} onChange={onChange}
      description={`Signs ${ownBrowser ? `${botName} and its tasks` : 'Gizmo and every bot that shares this profile'} out of every site and deletes the sites’ stored data. History, bookmarks and downloads stay.`} />
    {view?.on && <p>Closing the window to the tray doesn’t quit Gizmo. After a crash or shutdown, sign-ins are cleared before this browser opens again. Tasks that need a sign-in stop until you sign in.</p>}
    {view?.lost && <p role="status">Gizmo could not read this setting, so it is now on for every browser that had been used. Turn it off here if you don’t want it.</p>}
    {view?.pending && <p role="status">Some earlier sign-in data is still on this computer. Gizmo deletes it before this browser opens again.</p>}
    <FormError>{error}</FormError>
    <p>Gizmo doesn’t encrypt cookies, and programs you run could copy them. <HelpLink topic="tools" heading="How website sign-ins are stored">How sign-ins are stored</HelpLink></p>
  </>;
}

export function ClearOnQuit({ load, save, ...text }) {
  const request = useLoader(load);
  const { run, saving, error } = useSubmission(async on => request.setData(await save(on)));
  return <ClearOnQuitSetting {...text} view={request.data} saving={saving} error={error || request.error} onChange={run} />;
}
