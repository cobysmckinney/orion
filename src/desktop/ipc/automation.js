// Scheduled tasks, task bots, and running them while Gizmo is closed
// (PROTOCOL.md, Bot chats). Ids, actions and fields are re-validated in main.
import { arg, method, v } from './declare.js';
import { WATCH_MINUTES, WATCH_NOTICES } from '../../outlook-watch.js';
import { EVENT_SOURCES } from '../../event-task.js';
import { MAX_BOTS } from '../../bot-tasks.js';
import { MAX_EXPIRY_HOURS } from '../../shared-result-limits.js';

const run = () => arg('id', v.string({ max: 160, nonBlank: true }));
const owner = () => arg('botId', v.nullOr(v.string({ pattern: 'BOT_ID' })));
const taskId = () => arg('taskId', v.nullOr(v.string({ pattern: 'BOT_ID' })), { default: null });
const sharedResult = () => arg('id', v.string({ pattern: 'REPLY_ID' }));
const expiry = () => arg('expiresHours', v.nullOr(v.integer({ min: 1, max: MAX_EXPIRY_HOURS })));
const threadParams = () => [arg('subject', v.string({ max: 120 })), arg('hint', v.string({ max: 2048 }), { default: '' })];
const watchParams = () => [
  arg('choice', v.string({ nonBlank: true, max: 64 })), owner(),
  arg('mode', v.oneOf(...WATCH_NOTICES)), arg('minutes', v.oneOf(...WATCH_MINUTES)), arg('deadline', v.integer({ min: 1 })),
];

export default [
  method('review.list', 'review-list'),
  method('review.detail', 'review-detail', { params: [run(), arg('page', v.integer({ min: 0 }), { default: 0 })], invalid: 'Invalid run.' }),
  method('review.mark', 'review-mark', { params: [run(), arg('done', v.boolean())], invalid: 'Invalid review.' }),
  method('review.continue', 'review-continue', {
    params: [run(), arg('ticket', v.string({ pattern: 'PERMISSION_RULE_ID' })), arg('edit', v.reviewEdit(), { optional: true })],
    invalid: 'Invalid review decision.',
    notes: 'Open a fresh approval in the owning chat for a still-current proposal, or for a step the run skipped (`steps` in the report), which takes no edit. An optional edit can name a leaf in the same folder and revise a short text note. Main chooses the operation and rechecks both destinations.',
  }),
  method('review.wait', 'review-wait', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' })), arg('ticket', v.string({ min: 36, max: 36 })), arg('action', v.oneOf('continue', 'cancel'))],
    invalid: 'Invalid waiting run.',
    notes: 'A run that waits for the user to sign in goes on, or ends. Resolves { ended }: why it may not go on any more, or null. Its process checks the task, bot, permissions, tools and accounts again first.',
  }),
  method('schedule', 'schedule'),
  method('events.source', 'event-source', {
    params: [owner(), arg('source', v.oneOf(...Object.keys(EVENT_SOURCES))),
      arg('taskId', v.nullOr(v.string({ pattern: 'BOT_ID' })), { default: null }), arg('pickFolder', v.boolean(), { default: false })],
    invalid: 'Invalid event source.',
    notes: 'Bind the current bot and a host-selected source to a short-lived choice. A canceled folder picker returns null.',
  }),
  method('events.linearStatuses', 'event-linear-statuses', {
    params: [arg('choice', v.string({ nonBlank: true, max: 64 })), arg('issue', v.string({ nonBlank: true, max: 64 }))],
    invalid: 'Invalid Linear issue.',
  }),
  method('events.create', 'event-create', {
    params: [arg('choice', v.string({ nonBlank: true, max: 64 })), arg('fields', v.plainObject())],
    invalid: 'Invalid event trigger.',
    notes: 'Check the source, start watching for new matches only and return the updated schedule.',
  }),
  method('brief.status', 'brief-status', {
    params: [owner(), arg('keys')], invalid: 'Invalid brief items.',
    notes: 'Only fingerprints of displayed items. Main checks the list and the owner.',
  }),
  method('brief.change', 'brief-change', {
    params: [owner(), arg('key', v.string({ min: 64, max: 64 })),
      arg('action', v.oneOf('hide', 'dismiss', 'resolve', 'today', 'tomorrow', 'date', 'undo')),
      arg('date', v.string({ max: 10 })), arg('revision', v.nullOr(v.string({ min: 36, max: 36 })))],
    invalid: 'Invalid brief decision.',
  }),
  method('taskHistory.view', 'task-history', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' }))], invalid: 'Invalid task.',
  }),
  method('taskHistory.reset', 'task-history-reset', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' })), arg('revision', v.string({ nonBlank: true, max: 64 }))],
    invalid: 'Invalid task history.',
  }),
  method('outlook.threads', 'outlook-threads', {
    params: threadParams(),
    invalid: 'Invalid Outlook subject.',
    notes: 'Read recent Outlook thread headers for selection. The returned choices expire and belong to this sign-in.',
  }),
  method('outlook.watch', 'outlook-watch', {
    params: watchParams(),
    invalid: 'Invalid Outlook watch.',
    notes: 'Confirm a selected thread and create a bounded read-only watch. Returns the updated schedule.',
  }),
  method('gmail.threads', 'gmail-threads', { params: [...threadParams(), owner()], invalid: 'Invalid Gmail search.' }),
  method('gmail.watch', 'gmail-watch', { params: watchParams(), invalid: 'Invalid Gmail watch.' }),
  method('createScheduledTask', 'schedule-create', { params: [arg('fields')] }),
  // action payload: the task's fields for 'edit'; main re-validates them.
  method('scheduleAction', 'schedule-action', {
    params: [arg('id', v.string()), arg('action', v.string()), arg('payload', null, { default: null })],
    invalid: 'Invalid scheduled task action.',
  }),
  method('bots.view', 'bots'),
  method('bots.create', 'bot-create', { params: [arg('fields')] }),
  method('bots.taskSources', 'task-sources', {
    params: [owner(), taskId(), arg('includeFolder', v.boolean(), { default: false })], invalid: 'Invalid task.',
    notes: 'Preview whole-tool restrictions and optionally the working folder for this bot and task. Main checks ownership. No sign-in, approval or tool runs.',
  }),
  // Only the host knows the folder. Null refers to Gizmo's workspace.
  method('bots.openFolder', 'bot-folder', {
    params: [arg('id', v.nullOr(v.string({ pattern: 'BOT_ID' }))), taskId()], invalid: 'Invalid bot.',
    notes: 'With a task id, open its saved working folder after rechecking ownership and availability.',
  }),
  method('bots.action', 'bot-action', {
    params: [arg('id', v.string()), arg('action', v.string()), arg('payload', null, { default: null })],
    invalid: 'Invalid bot action.',
  }),
  // Changes one tool group at a time, so two windows never undo each other.
  method('bots.startingTools', 'bot-starting-tools', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' }))], invalid: 'Invalid bot.',
    notes: '`{ groups: [{ id, title, about, chosen, chats, runs, always?, tokens? }] }`: the tool groups this bot may use, whether each can load in its chats and scheduled runs now, and roughly how many tokens it adds to a request. A chosen group that cannot load stays listed.',
  }),
  method('bots.setStartingTool', 'bot-starting-tool-set', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' })), arg('group', v.string({ nonBlank: true, max: 32 })), arg('on', v.boolean())],
    invalid: 'Invalid starting tool.',
    notes: 'Load one group at the start of this bot’s chats and scheduled runs, or stop. Grants no permission or account. Resolves the same view.',
  }),
  // Shared results (a Lab). Main looks up every result, bot and task by id.
  method('sharedResults.view', 'shared-results', {
    params: [owner()], invalid: 'Invalid bot.',
    notes: '`{ bots, tasks, results: [{ id, name, publisher, publishes, readers, expiresHours, latest }] }`: what this bot publishes and may read, without the content. `publisher` is null once its bot or task is deleted. Refused while the Lab is off, like the rest of this family.',
  }),
  method('sharedResults.versions', 'shared-result-versions', {
    params: [sharedResult()], invalid: 'Invalid shared result.',
    notes: 'The kept versions, newest first, as plain text: what readers get.',
  }),
  method('sharedResults.create', 'shared-result-create', {
    params: [owner(), arg('name', v.string({ nonBlank: true, max: 200 })), taskId(), arg('readers', v.botInvites(MAX_BOTS + 1)), expiry()],
    invalid: 'Invalid shared result.',
    notes: 'botId publishes it, or only its task with taskId. `readers` are bot ids, `main` for Gizmo. Resolves the view.',
  }),
  method('sharedResults.setReader', 'shared-result-reader', {
    params: [owner(), sharedResult(), arg('reader', v.nullOr(v.string({ pattern: 'BOT_ID' }))), arg('on', v.boolean())],
    invalid: 'Invalid shared result.',
    notes: 'Let one bot read a result, or stop it from its next read on. Resolves the view of botId.',
  }),
  method('sharedResults.setExpiry', 'shared-result-expiry', { params: [owner(), sharedResult(), expiry()], invalid: 'Invalid shared result.' }),
  method('sharedResults.remove', 'shared-result-remove', { params: [owner(), sharedResult()], invalid: 'Invalid shared result.',
    notes: 'Delete the result, its versions and who may read it.' }),
  // The bot's notebook versions, newest first, with diffs. Explicit null for Gizmo.
  method('bots.notebookHistory', 'bot-notebook-history', {
    params: [arg('id', v.nullOr(v.string({ pattern: 'BOT_ID' })))],
    invalid: 'Invalid bot.',
  }),
  method('bots.instructionHistory', 'bot-instruction-history', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' }))],
    invalid: 'Invalid bot.',
  }),
  method('bots.restoreInstructions', 'bot-restore-instructions', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' })), arg('version', v.integer({ min: 1 })),
      arg('revision', v.string({ max: 64, nonBlank: true })), arg('undo', v.boolean())],
    invalid: 'Invalid instruction revision.',
  }),
  // Shows the chat with a bot; resolves its ChatSummary.
  method('bots.chat', 'bot-chat', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' }))],
    invalid: 'Invalid bot.',
  }),
];
