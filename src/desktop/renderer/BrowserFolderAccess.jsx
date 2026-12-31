import React from 'react';
import { HelpLink } from './HelpLink.jsx';

const PROBLEMS = {
  others: 'Other accounts on this computer can open',
  link: 'Gizmo did not check who can open',
  unknown: 'Gizmo could not check who can open',
};

// Settings, Data: who else can open the folder with the website sign-ins.
// access: browserFolderAccess (src/browser/folder-access.js). Nothing is said
// while only the user, administrators and the system can.
export function BrowserFolderAccess({ access, folder = 'your Gizmo data folder' }) {
  if (!Object.hasOwn(PROBLEMS, access ?? '')) return null;
  return <p id="browser-folder-access" className={access === 'others' ? 'page-warning' : 'settings-empty'}>
    {PROBLEMS[access]} the browser folder in {folder}, which holds your website sign-ins{access === 'link' ? ', because it is a link' : ''}.{' '}
    <HelpLink topic="tools" heading="How website sign-ins are stored">{access === 'others' ? 'How to close it' : 'How sign-ins are stored'}</HelpLink>
  </p>;
}
