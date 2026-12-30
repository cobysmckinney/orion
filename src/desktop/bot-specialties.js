// A one-time request belongs to the saved instructions. Opening the app,
// reading the roster or saving another edit never grants another request.
import { sideRequest } from '../agent/side-request.js';
import { needsSpecialty, suggestSpecialty } from '../bot-specialty.js';
import { findBot, isBotId } from '../bots.js';

export function createSpecialtyQueue({ callModel = sideRequest, changed = () => {} } = {}) {
  const pending = new Map();
  let tail = Promise.resolve();
  let closed = false;

  function cancel(id) {
    pending.get(id)?.controller.abort();
    pending.delete(id);
  }

  function saved(id, fields) {
    if (closed || !isBotId(id)) return;
    const previous = pending.get(id);
    const requested = fields?.suggestSpecialty === true;
    if (!requested && !previous) return;
    let bot;
    try { bot = findBot(id); } catch { return cancel(id); }
    if (!bot || !needsSpecialty(bot)) return cancel(id);
    const { prompt, created_at: createdAt } = bot;
    if (previous?.prompt === prompt && previous.createdAt === createdAt) return;
    cancel(id);
    if (!requested || fields.mission?.trim() !== prompt) return;
    const job = { prompt, createdAt, controller: new AbortController() };
    pending.set(id, job);
    tail = tail.then(async () => {
      if (pending.get(id) !== job) return;
      // A different window or chat may have changed this bot while it waited.
      const current = findBot(id);
      if (current?.prompt === prompt && current.created_at === createdAt) {
        await suggestSpecialty(current, callModel, job.controller.signal);
      }
    }).finally(() => {
      if (pending.get(id) !== job) return;
      pending.delete(id);
      changed();
    }).catch(() => { /* A failed refresh must not block the remaining profiles. */ });
  }

  function view(directory) {
    for (const bot of directory.bots) {
      if (bot.mission && pending.get(bot.id)?.prompt === bot.mission && !bot.specialty) bot.specialtyPending = true;
    }
    return directory;
  }

  function close() {
    closed = true;
    for (const id of pending.keys()) cancel(id);
  }

  return { saved, view, cancel, close, idle: () => tail };
}
