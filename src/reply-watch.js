// Shared by the two mailbox adapters. Choices are short-lived capabilities
// in this process only. Only the adapter can supply an id or a mailbox.
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isBotId } from './bot-tasks.js';
import { WATCH_NOTICES, watchTiming } from './outlook-watch.js';

export const messageStamp = id => createHash('sha256').update(id).digest('base64url');
// Mail servers use their own clocks. Allow a small offset when validating
// a snapshot, never when deciding whether a reply met the user's deadline.
export const CLOCK_TOLERANCE_MS = 90_000;
export const headerText = value => typeof value === 'string'
  ? value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 160).toWellFormed() : '';

// An unavailable inbox can be checked again at the next normal interval.
// A changed grant, an incomplete result or a policy denial cannot.
export class InboxUnavailable extends Error {}

// Keep the existing mode readable across channel switches. The additional
// deadline alert augments a reply watch and never changes mailbox access.
export const watchAlerts = mode => mode === 'both' ? { mode: 'reply', alsoDeadline: true } : { mode };
export const watchMode = watch => watch.mode === 'reply' && watch.alsoDeadline === true ? 'both' : watch.mode;

export function watchChoices(now) {
  const choices = new Map();
  function offer(row) {
    const key = randomUUID();
    choices.set(key, { ...row, expires: now() + 10 * 60000 });
    while (choices.size > 200) choices.delete(choices.keys().next().value);
    return key;
  }
  function select(choice, botId, mode, minutes, deadline) {
    const selected = choices.get(choice);
    if (!selected || selected.expires <= now()) throw new Error('Refresh the thread list and choose a conversation again.');
    if (!WATCH_NOTICES.includes(mode) || (botId !== null && !isBotId(botId))) throw new Error('Invalid watch.');
    watchTiming(minutes, deadline, now());
    return selected;
  }
  function consume(choice, minutes, deadline) {
    watchTiming(minutes, deadline, now());
    if (!(choices.get(choice)?.expires > now()) || !choices.delete(choice)) throw new Error('Choose the conversation again.');
  }
  return { offer, select, consume };
}

// Never let a stale check undo a pause, acknowledge a replaced watch or
// announce the same message twice. Commit the decision before reporting it.
export function sameWatch(entry, job) {
  return entry?.id === job.id && entry.kind === job.kind && entry.enabled && entry.ownerBotId === job.ownerBotId &&
    entry.watch_revision === job.watch_revision && isDeepStrictEqual(entry[job.kind], job[job.kind]);
}

export async function finishWatch(job, { start, checked, match, gap, unavailable, link, label, update, accessProblem, stillScheduled }) {
  const { failures = 0, ...watch } = job[job.kind];
  const late = start > watch.deadline + 60000;
  const expired = start >= watch.deadline;
  let committed = false;
  await update(jobs => jobs.map(entry => {
    if (!sameWatch(entry, job) || !stillScheduled()) return entry;
    gap ||= accessProblem?.();
    if (!gap && unavailable) {
      // The scheduler already booked the next poll, capped at the
      // deadline. Leave that slot, the baseline and Last checked intact.
      if (!expired && (failures === 0 || failures === 1)) {
        return { ...entry, [job.kind]: { ...watch, failures: failures + 1, closed: null, gap: null } };
      }
      gap = expired
        ? label + ' was unavailable at the deadline. Check the mailbox for replies.'
        : label + ' was unavailable for three checks. Check the mailbox for replies before resuming.';
    }
    if (gap) match = false;
    const closed = match ? 'Reply received' : expired ? (gap ? 'Check failed' : 'Deadline reached') : null;
    committed = true;
    return { ...entry, [job.kind]: { ...watch, ...(link && !gap && { link }), checked: gap ? watch.checked : checked, closed, gap: gap || null },
      ...(closed || gap ? { enabled: false, next_run_at: null } : {}) };
  }));
  if (!committed || (!gap && !match && !expired)) return { outcome: 'Finished', quiet: true };
  const missed = late ? 'The deadline passed while checks were unavailable. ' : '';
  const message = missed + (gap || (match ? 'An incoming reply arrived.' : 'No incoming reply by the deadline.'));
  const alert = gap || late || watchMode(watch) === 'both' || (match ? watch.mode === 'reply' : watch.mode === 'deadline');
  const last = (gap || late) && Number.isSafeInteger(watch.checked)
    ? '\n\nLast successful check before this attempt: ' + new Date(watch.checked).toLocaleString() + '.' : '';
  return { outcome: gap || late ? 'Partial' : 'Finished', notify: alert ? message : null,
    reply: message + last + (link && !gap ? '\n\n[Open the ' + label + ' thread](' + link + ')' : '') };
}
