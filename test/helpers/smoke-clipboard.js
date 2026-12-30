// Only a disposable hosted runner gets to exercise the native clipboard.
// An isolated HOME alone still shares the desktop's clipboard (#1312).
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

const EMPTY = Symbol('empty clipboard');

// null means we cannot restore every format. Don't even read the text of
// a file selection, image or rich copy that also advertises plain text.
function plainClipboard(clipboard) {
  try {
    const formats = clipboard.availableFormats();
    if (!Array.isArray(formats)) return null;
    if (formats.length === 0) return clipboard.readText() === '' ? EMPTY : null;
    if (formats.length !== 1 || formats[0] !== 'text/plain') return null;
    const text = clipboard.readText();
    return typeof text === 'string' ? text : null;
  } catch { return null; }
}

// Runs in the page. Capture exactly what the button handed writeText, even
// when the assertion checks only part of it. Never send clipboard data in.
async function copyFrom(button, native) {
  const board = navigator.clipboard;
  const previous = Object.getOwnPropertyDescriptor(board, 'writeText');
  const write = board.writeText;
  let copied = null;
  Object.defineProperty(board, 'writeText', {
    configurable: true,
    value: async text => {
      // Wait for the native attempt even if the clipboard already held
      // the expected text. The app can still fall back to execCommand.
      try { if (native) await write.call(board, text); }
      finally { copied = String(text); }
    },
  });
  try {
    button.click();
    for (let i = 0; copied === null && i < 40; i++) await new Promise(resolve => setTimeout(resolve, 50));
    return copied;
  } finally {
    if (previous) Object.defineProperty(board, 'writeText', previous);
    else delete board.writeText;
  }
}

// Windows uses CRLF on the system clipboard. Keep every other character.
const lines = text => text.replace(/\r\n/g, '\n');

export function createCopyCheck({ window, clipboard, osFocus, env = process.env, warn = console.warn }) {
  const isolated = osFocus && env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted';
  let saved = isolated ? plainClipboard(clipboard) : null;
  if (osFocus && saved === null) warn(isolated
    ? 'Using the page stub because the clipboard cannot be safely restored.'
    : 'Using the page stub outside an isolated GitHub-hosted runner.');
  return async function checkCopy(button, matches, message) {
    if (saved !== null) {
      window.focus();
      window.webContents.focus();
      // Recheck after focus and before *every* click, including consecutive
      // chip copies. Once another copy appears, use the page stub from then on.
      if (plainClipboard(clipboard) !== saved) {
        saved = null;
        warn('The clipboard changed. Remaining copy checks will use the page stub.');
      }
    }
    const copied = await window.webContents.executeJavaScript(`(${copyFrom})(${button}, ${saved !== null})`, true);
    assert.ok(typeof copied === 'string', message);
    if (saved === null) return assert.ok(matches(lines(copied)), message);

    for (let i = 0; i < 40; i++) {
      const current = plainClipboard(clipboard);
      if (typeof current === 'string' && lines(current) === lines(copied)) {
        try { return assert.ok(matches(lines(current)), message); }
        finally {
          if (current !== saved && plainClipboard(clipboard) === current) {
            if (saved === EMPTY) clipboard.clear();
            else clipboard.writeText(saved);
          }
        }
      }
      if (current !== saved) break;
      await wait(50);
    }
    assert.fail(message);
  };
}
