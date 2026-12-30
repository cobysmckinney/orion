// Scheduled work is read and changed through the same checked bridge as chats.
import * as bots from './bots-data.js';
import * as data from './data.js';
import { reviewList, reviewDetail, setReviewed, continueReview } from './run-review.js';
import { outlookPicker } from '../graph/outlook-watch.js';
import { gmailPicker } from '../apps/gmail-watch.js';
import { eventPicker } from './event-picker.js';
import { resetTaskHistory, taskHistory } from '../task-continuity.js';
import { createBriefDecisions } from '../brief-decisions.js';

export function installAutomationHandlers({ handle, chats, specialties, onBotDeleted, clearBotProfile, openWorkingFolder, chooseEventFolder, reviewMissed, withBackground }) {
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
  handle('schedule', async () => withBackground(await data.scheduleViewAsync()));
  handle('task-history', taskHistory);
  handle('task-history-reset', resetTaskHistory);
  handle('schedule-create', async fields => withBackground(await data.createJobFromDesktop(fields, process.cwd())));
  handle('schedule-action', async (id, action, payload = null) => {
    const view = await data.jobActionFromDesktop(id, action, payload, reviewMissed);
    if (view.bot) specialties.saved(view.bot);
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
    specialties.saved(view.created);
    return withBackground(specialties.view(view));
  });
  handle('bot-notebook-history', id => bots.notebookHistoryView(id));
  handle('task-sources', bots.taskSources);
  handle('bot-folder', (id, taskId) => openWorkingFolder(bots.botFolder(id, taskId)));
  handle('bot-instruction-history', id => bots.instructionHistoryView(id));
  handle('bot-restore-instructions', (id, version, revision, undo) => bots.restoreInstructionsFromDesktop(id, version, revision, undo));
  handle('bot-action', async (id, action, payload) => {
    const controls = action === 'remove' ? { closeBot: chats.closeBot, clearBotProfile }
      : action === 'computer' ? chats.computerChange(id) : undefined;
    const view = await bots.botActionFromDesktop(id, action, payload, controls);
    if (action === 'remove') {
      specialties.cancel(id);
      await onBotDeleted(id);
    }
    if (action === 'profile' || action === 'edit') specialties.saved(id);
    return withBackground(specialties.view(view));
  });
  // Shows the chat with a bot (its last conversation, or a new one).
  handle('bot-chat', id => chats.openBot(id));
}
