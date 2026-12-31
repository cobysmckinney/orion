import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import { ErrorBoundary } from './ErrorBoundary.jsx';
import { reportRendererError } from './error-report.js';
import '../style.css';
import './pickers.css';
import './bot-motion.css';
import './review.css';
import './history.css';
import './artifact-actions.css';
import './schedule-preview.css';
import './app-directory.css';
import './place-dialog.css';
import './bot-panel.css';
import './trackers.css';
import './bot-groups.css';
import { watchTyping } from './focus-policy.js';
import { keyboard } from './prompt-keyboard.js';
import { IS_MAC } from './app-shortcuts.js';

// A prompt must not take focus from someone who is typing.
watchTyping(window, { mac: IS_MAC });
// The only way a page gets the keyboard without a click in it.
keyboard.connect(tab => window.orion.browser.focusPage(tab).catch(() => {}));
// Errors nothing caught reach main as names only (./error-report.js).
window.addEventListener('error', event => reportRendererError({ kind: 'script', area: 'window', error: event.error }));
window.addEventListener('unhandledrejection', event => reportRendererError({ kind: 'rejection', area: 'window', error: event.reason }));
createRoot(document.getElementById('root')).render(<ErrorBoundary area="app"><App /></ErrorBoundary>);
