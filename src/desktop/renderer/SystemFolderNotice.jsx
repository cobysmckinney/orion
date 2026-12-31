// A bot or task still working in a system folder (src/saved-folder.js):
// names it, and changes it only when the user says so.
import React, { useState } from 'react';
import { Button } from './ui.jsx';

export function SystemFolderNotice({ item, children, onAction }) {
  const [saving, setSaving] = useState(false);
  if (!item.systemFolder) return null;
  const choose = async action => {
    setSaving(true);
    try { await onAction(item.id, action, item.workspace); } finally { setSaving(false); }
  };
  return <div className="page-warning folder-notice" role="status">
    <p>{children} <span className="folder-path">{item.workspace}</span>, {item.systemFolder}. Your home folder is a safer place to work. Switching keeps the schedule, instructions and history. Checks for changes, such as in files, start afresh.</p>
    <div className="row-actions">
      <Button small variant="primary" className="use-home-folder" disabled={saving} onClick={() => choose('home-folder')}>Use home folder</Button>
      <Button small className="keep-folder" disabled={saving} onClick={() => choose('keep-folder')}>Keep this folder</Button>
    </div>
  </div>;
}
