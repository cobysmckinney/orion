// Scheduled work is read and changed through the same checked bridge as chats.
import * as bots from './bots-data.js';
import * as data from './data.js';
import { reviewList, reviewDetail, setReviewed, continueReview } from './run-review.js';
import { outlookPicker } from '../graph/outlook-watch.js';
import { gmailPicker } from '../apps/gmail-watch.js';
import { eventPicker } from './event-picker.js';
import { resetTaskHistory, taskHistory } from '../task-continuity.js';
import { decideWaiting, endChangedWaits } from './waiting-runs.js';
import { recordDiagnostic } from '../diagnostics.js';
import { createBriefDecisions } from '../brief-decisions.js';
import { createSharedResultFromDesktop, removeSharedResultFromDesktop, setSharedExpiryFromDesktop, setSharedReaderFromDesktop, sharedResultsView, sharedResultVersions } from './shared-results.js';
import { setStartingTool, startingToolsView } from './starting-tools.js';

// One pending switch per bot. The editor can abandon its own wait without
// cancelling the download or a newer editor's request. Check cancellation
// again after acquiring the schedule lock.
function folderChanges(chats) {
  const pending = new Map();
  return {
    cancel(id, request) {
      const change = pending.get(id);
      if (!change || change.committing || request !== change.request) return false;
      change.controller.abort();
      return true;
    },
    async save(id, fields) {
      if (!bots.validBotId(id) || !Array.isArray(fields?.taskIds) || typeof fields.revision !== 'string' ||
          typeof fields.waitForDownloads !== 'boolean' || typeof fields.request !== 'string' || !/^[a-f0-9-]{36}$/.test(fields.request)) {
        throw new Error('Review the folder, browser profile and affected tasks before saving.');
      }
      if (pending.has(id)) throw new Error('This bot is already waiting to switch. Finish or cancel the change first.');
      const controls = chats.computerChange(id);
      const controller = new AbortController();
      const { signal } = controller;
      const change = { request: fields.request, controller, committing: false };
      pending.set(id, change);
      try {
        return await bots.botActionFromDesktop(id, 'computer', fields, {
          ...controls,
          waitForDownloads: () => controls.waitForDownloads(signal),
          checkIdle(wait) {
            signal.throwIfAborted();
            controls.checkIdle(wait);
            change.committing = true;
          },
        });
      } catch (error) {
        if (signal.aborted) throw new Error('Change canceled. Downloads can continue.');
        throw error;
      } finally { pending.delete(id); }
    },
  };
}

// The change itself is saved. The scheduler ends what could not be ended here.
const endWaits = () => endChangedWaits().catch(error => recordDiagnostic('scheduled_run_wait_failed', { phase: 'desktop', error }));

export function installAutomationHandlers({ handle, chats, specialties, onBotDeleted, clearBotProfile, openWorkingFolder, chooseEventFolder, reviewMissed, withBackground, runWaiting }) {
  const changes = folderChanges(chats);
  const outlook = outlookPicker();
  const gmail = gmailPicker();
  const events = eventPicker({ chooseFolder: chooseEventFolder });
  const decisions = createBriefDecisions();
  handle('event-source', events.source);
  handle('event-linear-statuses', events.linearStatuses);
  handle('event-create', async (choice, fields) => {
    await events.create(choice, fields);
    return withBackground(await data.scheduleViewAsync());
  });
  handle('brief-status', decisions.status);
  handle('brief-change', decisions.change);
  handle('outlook-threads', (...args) => outlook.threads(...args));
  handle('gmail-threads', (...args) => gmail.threads(...args));
  handle('outlook-watch', async (...args) => {
    await outlook.watch(...args);
    return withBackground(await data.scheduleViewAsync());
  });
  handle('gmail-watch', async (...args) => {
    await gmail.watch(...args);
    return withBackground(await data.scheduleViewAsync());
  });
  handle('review-list', reviewList);
  handle('review-detail', reviewDetail);
  handle('review-mark', setReviewed);
  handle('review-continue', (id, ticket, edit) => continueReview(id, ticket, chats, edit));
  handle('review-wait', (id, ticket, action) => decideWaiting(id, ticket, action, runWaiting));
  handle('schedule', async () => withBackground(await data.scheduleViewAsync()));
  handle('task-history', taskHistory);
  handle('task-history-reset', resetTaskHistory);
  handle('schedule-create', async fields => withBackground(await data.createJobFromDesktop(fields, process.cwd())));
  handle('schedule-action', async (id, action, payload = null) => {
    const view = await data.jobActionFromDesktop(id, action, payload, reviewMissed);
    await endWaits();
    return withBackground(view);
  });
  // Detach deleted bots and deliver outstanding reports to open bot chats.
  handle('bots', async () => {
    chats.forgetMissingBots();
    chats.deliverBotReports();
    return withBackground(specialties.view(await bots.botsViewAsync()));
  });
  handle('bot-create', async fields => {
    const view = await bots.createBotFromDesktop(fields, process.cwd());
    specialties.saved(view.created, fields);
    return withBackground(specialties.view(view));
  });
  handle('bot-notebook-history', id => bots.notebookHistoryView(id));
  handle('task-sources', bots.taskSources);
  handle('bot-folder', (id, taskId) => openWorkingFolder(bots.botFolder(id, taskId)));
  handle('bot-starting-tools', id => startingToolsView(id));
  handle('bot-starting-tool-set', (id, group, on) => setStartingTool(id, group, on));
  handle('shared-results', botId => sharedResultsView(botId));
  handle('shared-result-versions', id => sharedResultVersions(id));
  handle('shared-result-create', createSharedResultFromDesktop);
  handle('shared-result-reader', setSharedReaderFromDesktop);
  handle('shared-result-expiry', setSharedExpiryFromDesktop);
  handle('shared-result-remove', removeSharedResultFromDesktop);
  handle('bot-instruction-history', id => bots.instructionHistoryView(id));
  handle('bot-restore-instructions', (id, version, revision, undo) => bots.restoreInstructionsFromDesktop(id, version, revision, undo));
  handle('bot-action', async (id, action, payload) => {
    if (action === 'cancel-computer') return changes.cancel(id, payload);
    const controls = action === 'remove' ? { closeBot: chats.closeBot, clearBotProfile }
      : action === 'home-folder' ? chats.folderChange(id) : undefined;
    const view = action === 'computer' ? await changes.save(id, payload) : await bots.botActionFromDesktop(id, action, payload, controls);
    if (action === 'remove') {
      specialties.cancel(id);
      await onBotDeleted(id);
    }
    await endWaits();
    if (action === 'profile' || action === 'edit') specialties.saved(id, payload);
    return withBackground(specialties.view(view));
  });
  // Shows the chat with a bot (its last conversation, or a new one).
  handle('bot-chat', id => chats.openBot(id));
}
