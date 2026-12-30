// What a restart into an update brings back (#736): the chat that was open
// and its unsent draft. Restart hands it to the main process,
// which gives it to the next window once (its ready(); #998), since this
// window's localStorage may still be held by the process it leaves behind.
// It is also saved in localStorage, for a release before that, and read once
// by the next window (App.jsx) when main has none. The side panels come back
// on their own (workspace-layout.js keeps them).
import { readStoredText, writeStoredText } from './stored-flag.js';
import { MAX_RESTORE_TEXT, restartRestoreOf } from '../ipc/contract.js';
import { hasDraftFiles } from './composer-input.js';
import { boundedText } from './text-format.js';

export const RESTART_RESTORE_KEY = 'orion.restartRestore';
// A restore older than this is left alone: the restart did not happen.
export const RESTORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Keep the chosen destination. A pending copy into an empty box during a
// task was going to the queue.
// A particular turn or bot handoff may no longer exist after restarting.
export function saveRestartRestore(draft, storage, now = Date.now()) {
  const { chatId, text, addressed, choice } = draft;
  const mode = draft.mode ?? (draft.staging?.queueEmptyDraft && !text?.trim() ? 'queue' : 'update');
  const review = hasDraftFiles(draft) ? 'files'
    : choice || (addressed && addressed !== 'new') ? 'destination' : draft.review;
  const restore = restartRestoreOf({ chatId, text: boundedText(text, MAX_RESTORE_TEXT),
    mode: mode === 'update' ? undefined : mode, review });
  if (restore) writeStoredText(RESTART_RESTORE_KEY, JSON.stringify({ ...restore, at: now }), storage);
  return restore;
}

// What the next window brings back: main's (handed: ready()'s restore), else
// the one in localStorage. The stored one is taken either way, so it never
// comes back later.
export function restoreToApply(handed, storage, now = Date.now()) {
  const stored = takeRestartRestore(storage, now);
  return restartRestoreOf(handed) ?? stored;
}

// The saved restore, once. Reading clears it.
export function takeRestartRestore(storage, now = Date.now()) {
  const saved = readStoredText(RESTART_RESTORE_KEY, '', storage);
  if (!saved) return null;
  writeStoredText(RESTART_RESTORE_KEY, '', storage);
  try {
    const value = JSON.parse(saved);
    if (!Number.isFinite(value?.at)) return null;
    if (now - value.at > RESTORE_MAX_AGE_MS || value.at > now + 60_000) return null;
    return restartRestoreOf(value);
  } catch { return null; }
}
