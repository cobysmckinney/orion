import React, { useContext } from 'react';
import { NavigationContext } from './ui.jsx';

// A link from a setting to the part of Help that explains it. topic is the
// name of a docs file, heading one of its headings as written there
// (test/settings-text.test.js checks both).
export function HelpLink({ topic, heading, children }) {
  const navigate = useContext(NavigationContext);
  return <button type="button" className="settings-link" onClick={() => navigate?.('help', topic, heading)}>{children}</button>;
}
