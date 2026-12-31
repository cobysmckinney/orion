// Says that a page's prompt is gone or was replaced while the user typed in
// it, that keys go nowhere for now, and how to go on (prompt-keyboard.js).
import React, { useSyncExternalStore } from 'react';
import { keyboard } from './prompt-keyboard.js';

export function HeldKeys() {
  const text = useSyncExternalStore(keyboard.subscribe, keyboard.notice);
  return <p id="held-keys" className={text ? 'browser-held-keys' : 'sr-only'} role="alert" tabIndex={-1}>{text}</p>;
}
