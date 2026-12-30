// A desktop launch or profile save can queue work, never a roster read.
// Process existing profiles one at a time after the model is ready.
import { sideRequest } from '../agent/side-request.js';
import { accessRevision, backgroundAllowed, readAutomaticAccess, subscribed } from '../automatic-access.js';
import { needsSpecialty, suggestSpecialty } from '../bot-specialty.js';
import { findBot, isBotId, listBots } from '../bots.js';
import { machinePolicy } from '../machine-policy.js';

export function createSpecialtyQueue({ callModel = sideRequest, changed = () => {} } = {}) {
  const pending = new Map();
  let tail = Promise.resolve();
  let started = false;
  let closed = false;

  function cancel(id) {
    pending.get(id)?.controller.abort();
    pending.delete(id);
  }

  function enqueue(bot, { automatic = false } = {}) {
    if (closed || !bot || !isBotId(bot.id)) return;
    const { id, prompt, created_at: createdAt } = bot;
    const previous = pending.get(id);
    const same = previous && previous.prompt === prompt && previous.createdAt === createdAt;
    // If startup and a save overlap, the explicit retry wins in either order.
    if (same) automatic = automatic && previous.automatic;
    if (!needsSpecialty(bot, { automatic })) return cancel(id);
    if (same) {
      previous.automatic = automatic;
      return;
    }
    cancel(id);
    const job = { prompt, createdAt, automatic, controller: new AbortController() };
    // A profile the user just saved can still request its own label.
    // Filling in old profiles at launch requires permission for idle work.
    const revision = automatic && accessRevision(bot);
    function allowed(current) {
      if (!job.automatic) return true;
      const access = readAutomaticAccess();
      return subscribed(current, access) && backgroundAllowed(access, machinePolicy()) && accessRevision(current, access) === revision;
    }
    if (!allowed(bot)) return;
    pending.set(id, job);
    tail = tail.then(async () => {
      if (pending.get(id) !== job) return;
      // A different window or chat may have changed this bot while it waited.
      const current = findBot(id);
      if (current?.prompt === prompt && current.created_at === createdAt && allowed(current)) {
        await suggestSpecialty(current, callModel, job.controller.signal, { automatic: job.automatic, allowed });
      }
    }).finally(() => {
      if (pending.get(id) !== job) return;
      pending.delete(id);
      changed();
    }).catch(() => { /* A failed refresh must not block the remaining profiles. */ });
  }

  function start() {
    if (started || closed) return;
    started = true;
    try { for (const bot of listBots()) enqueue(bot, { automatic: true }); }
    catch { /* The directory reports schedule errors. */ }
    if (pending.size) changed();
  }

  function saved(id) {
    if (!isBotId(id) || closed) return;
    try { enqueue(findBot(id)); } catch { /* The profile save itself succeeded. */ }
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

  return { start, saved, view, cancel, close, idle: () => tail };
}
