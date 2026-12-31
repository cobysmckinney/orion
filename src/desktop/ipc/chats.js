import { MAX_DUTY } from '../../bot-duties.js';
// window.orion.chats: the open chats, addressed by id (PROTOCOL.md,
// Methods). Every chat id is checked before the call leaves the window.
import { arg, chat, events, method, methodsFor, v } from './declare.js';
import { MAX_INVITES } from '../../bot-mentions.js';
import { MAX_BOTS } from '../../bot-tasks.js';

const chats = methodsFor('chats');
const quote = arg('quote', v.replyQuote(), { optional: true, message: 'Select a passage of up to 4,000 characters in one completed reply.' });
const replyId = arg('replyId', v.string({ min: 36, max: 36, pattern: 'REPLY_ID' }));
const sideId = arg('id', v.integer({ min: 1 }));
const workTitle = v.string({ nonBlank: true, max: 140 });

export default [
  chats('openWork', 'chats:open-work', {
    params: [chat()], returns: 'Open work items', notes: 'The active bot’s local list, with links to its available conversations and automatic follow-ups.',
  }),
  chats('workSuggestions', 'chats:work-suggestions', {
    params: [chat(), replyId], invalid: 'Invalid reply.', returns: 'Suggested items',
    notes: 'Short lines from this completed reply. No model request or automatic save.',
  }),
  chats('addWork', 'chats:add-work', {
    params: [chat(), arg('title', workTitle), arg('replyId', v.nullOr(replyId.check), { default: null }),
      arg('suggestion', v.nullOr(v.string({ min: 43, max: 43 })), { default: null })],
    invalid: 'Invalid Open work item.', returns: 'Open work items',
    notes: 'Add a private title. If accepting a suggestion, supply both the reply and its suggestion key. Main verifies the source again.',
  }),
  chats('changeWork', 'chats:change-work', {
    params: [chat(), arg('id', replyId.check), arg('revision', replyId.check),
      arg('action', v.oneOf('rename', 'complete', 'reopen', 'remove')), arg('title', workTitle, { optional: true })],
    invalid: 'Invalid Open work change.', returns: 'Open work items',
    notes: 'Change only this revision. Closing an item ends its automatic reminder. No change starts or cancels a scheduled job or reply watch.',
  }),
  chats('reply', 'chats:reply', {
    params: [chat(), replyId], invalid: 'Invalid reply.', returns: 'Reply details',
    notes: 'Bounded access and action records for a reply in the current conversation. No tool inputs or page contents.',
  }),
  chats('workflow', 'chats:workflow', {
    params: [chat(), replyId], invalid: 'Invalid reply.', returns: 'Editable workflow',
    notes: 'Build a local draft using the selected successful reply. No model, account or tool is called.',
  }),
  chats('prepareWorkflow', 'chats:prepare-workflow', {
    params: [chat(), replyId, arg('destination', v.oneOf('preview', 'skill', 'schedule', 'specialist', 'duties', 'procedure', 'dismiss-procedure', 'suppress-procedures')), arg('fields', v.plainObject())],
    invalid: 'Invalid workflow.', notes: 'Validate the edited instructions. Save a skill, keep duties or review and save a group procedure for this completed reply. Dismiss a repeated suggestion or suppress future ones. Schedules and specialists have a separate editor and confirmation.',
  }),
  chats('correction', 'chats:correction', {
    params: [chat(), replyId], invalid: 'Invalid correction.', returns: 'Editable proposal',
    notes: 'Recheck the original user correction and eligible personal skills for this bot.',
  }),
  chats('decideCorrection', 'chats:decide-correction', {
    params: [chat(), replyId, arg('choice', v.oneOf('dismiss', 'memory', 'skill')), arg('edit', v.plainObject())],
    invalid: 'Invalid correction.', notes: 'Dismiss or save an inspected correction. Main rechecks eligibility, owner, content, learning settings and skill revision.',
  }),
  chats('undoLearning', 'chats:undo-learning', {
    params: [chat(), replyId, arg('index', v.integer({ min: 0, max: 79 })), arg('version', v.integer({ min: 1 }))],
    invalid: 'Invalid saved change.', notes: 'Undo the selected library change only while its saved version is still current.',
  }),
  chats('revealSource', 'chats:reveal-source', {
    params: [chat(), replyId, arg('index', v.integer({ min: 0, max: 79 }))], invalid: 'Invalid source.',
    notes: 'Show a document in its folder using a live record of the read. A saved conversation cannot supply a path.',
  }),
  chats('changes', 'chats:changes', {
    params: [chat()], returns: '`{ actions, files, scope }`',
    notes: 'Latest task receipts and retained local file changes for this conversation. The opaque scope binds confirmation to the same conversation.',
  }),
  chats('undoChange', 'chats:undo-change', {
    params: [chat(), arg('scope', v.string({ nonBlank: true, max: 160 })), arg('id', v.string({ nonBlank: true, max: 64 }))],
    invalid: 'Invalid change.', returns: '`{ id, undoneAt }`',
    notes: 'After confirmation, reverse an eligible file edit or move if the target is unchanged. No paths come from the window.',
  }),
  chats('clearChanges', 'chats:clear-changes', {
    params: [chat(), arg('scope', v.string({ nonBlank: true, max: 160 }))], invalid: 'Invalid conversation.',
    returns: 'count', notes: 'After confirmation, discard this conversation’s retained restore copies. Does not remove the task evidence.',
  }),
  chats('list', 'chats:list', { returns: '`ChatsView`', notes: 'Same payload as `chats:status`.' }),
  chats('create', 'chats:create', {
    params: [arg('options', null, { default: {} })],
    returns: '`ChatSummary`',
    notes: 'Starts the agent once Gizmo is configured. Up to 24 general sessions can be open, plus one for each specialist.',
    signature: 'create({ title?, activate? = true })',
  }),
  chats('close', 'chats:close', {
    params: [chat()],
    returns: '`{ closed, sessionId, activeChatId }`',
    notes: 'End session keeps a specialist open while busy, with staged files or browser notes, or if its messages and reports could not be saved. The window checks drafts and failed sends first. Closing a general chat cancels work (bounded, 5 s) and saves a checkpoint. Closing the active chat activates the most recently used remaining chat (open ones first). Closing the last chat opens a new one.',
  }),
  chats('closeIdle', 'chats:close-idle', {
    params: [chat(), arg('sessionId', v.string({ max: 160 }))], invalid: 'Invalid conversation.',
    returns: '`{ closed, sessionId, activeChatId }`',
    notes: 'Close the reviewed item in History only while still idle. The session id is empty for a blank chat. Recheck drafts and browser decisions and save any messages before closing tabs.',
  }),
  chats('rename', 'chats:rename', {
    params: [chat(), arg('title')],
    returns: '`ChatSummary`',
    notes: 'Sets a custom title (kept across restarts).',
  }),
  chats('setDraft', 'chats:set-draft', {
    params: [chat(), arg('occupied', v.boolean())], invalid: 'Invalid draft state.',
    returns: 'boolean', notes: 'Whether the composer has unsent work, including pending attachments or failed sends. In memory only. No text or file details.',
  }),
  // Done: marks a chat's work complete (true), or brings it back to Chats
  // (false).
  chats('settle', 'chats:settle', {
    params: [chat(), arg('settled', v.boolean(), { default: true }), arg('suggestion', v.integer({ min: 1 }), { optional: true })],
    invalid: 'Invalid settle request.',
    returns: '`{ settled, activeChatId }`',
    notes: 'Finish saves the conversation, marks it Done and closes its tabs. Undo (`false`) brings back the conversation only. A `suggestion` must still match the visible chat’s latest eligible reply. Rejects for a specialist, empty chat, kept conversation, draft, pending browser decision or active work. Sending a message in a finished session brings it back.',
  }),
  // A page or a whole-window panel can cover the selected chat.
  chats('inView', 'chats:in-view', {
    params: [arg('showing', v.boolean())],
    invalid: 'Invalid view state.',
    returns: '`showing`',
    notes: 'Whether the window shows the chat (`true`) or a page or whole-window panel covers it (`false`). Changing pages never finishes work.',
  }),
  // Delete in the chat's menu, once the user has confirmed: closes the chat and deletes its
  // conversation.
  chats('delete', 'chats:delete', {
    params: [chat()],
    returns: '`{ deleted, activeChatId }`',
    notes: 'Delete in the chat\'s menu, after the renderer has asked the user: closes the chat without saving it and deletes every saved record of its conversation. The active chat is replaced by a new chat first. Rejects for a bot\'s chat or while the chat works; rejects after closing when a record could not be deleted.',
  }),
  chats('activate', 'chats:activate', {
    params: [chat()],
    returns: '`{ chatId }`',
    notes: 'Selects the chat. Clears unseen results only when the chat is visible in a focused window.',
  }),
  chats('snapshot', 'chats:snapshot', {
    params: [chat()],
    returns: '`Snapshot`',
    notes: 'Without changing the active chat.',
  }),
  chats('openSession', 'chats:open-session', {
    params: [arg('sessionId'), arg('here', null, { default: false })],
    returns: '`ChatSummary`',
    notes: 'Opens a saved conversation in a new chat, or activates the chat that already has it open. Asked again while that chat is still opening, it resolves (or rejects) with the first call. `here` resumes a session from another workspace in this one (otherwise rejects with `...different workspace...`). `\'home\'` does the same in the home folder, for a chat saved in a system folder.',
  }),
  chats('savedSystemFolder', 'chats:saved-system-folder', {
    params: [arg('sessionId')],
    returns: '`{ folder, what, here? } | null`',
    notes: 'The system folder a saved conversation worked in only because Gizmo was started there, and what it is in words. `here` is the default folder now when that is not the home folder. Null for any other folder, and for one the user picked for the chat.',
  }),
  chats('newConversation', 'chats:new-conversation', {
    params: [chat()], returns: 'ChatSummary',
    notes: 'Reuse an untouched general conversation in the same working folder before allocating another one. Its predecessor keeps its draft, work and tabs. Save an idle specialist conversation and begin a fresh one with the same owner, folder and tabs. Refuse if unfinished work or a draft would be lost.',
  }),
  chats('taskQueue', 'chats:task-queue', {
    params: [chat()], returns: 'Task queue',
    notes: 'Pending messages for the active conversation. Files are shown by name only. Each item has an opaque revision covering its instructions and file references. Edits still require the queue revision.',
  }),
  chats('enqueue', 'chats:enqueue', {
    params: [chat(), arg('conversationId', v.string({ nonBlank: true, max: 160 })), arg('id', v.string({ pattern: 'REPLY_ID' })),
      arg('text', v.string({ max: 50000 })), arg('attachmentIds', v.attachmentIds(), { default: [] })],
    invalid: 'Check this request and its attachments.', returns: 'Task queue',
    notes: 'Queue plain text and staged attachments as an independent task. A unique message id prevents duplicate acceptance.',
  }),
  chats('editQueue', 'chats:edit-queue', {
    params: [chat(), arg('revision', v.string({ pattern: 'REPLY_ID' })),
      arg('action', v.oneOf('pause', 'resume', 'remove', 'up', 'down', 'edit', 'files', 'use-folder')),
      arg('id', v.nullOr(v.string({ pattern: 'REPLY_ID' })), { default: null }),
      arg('text', v.string({ max: 50000 }), { default: '' }), arg('attachmentIds', v.attachmentIds(), { default: [] })],
    invalid: 'Check this queue change.', returns: 'Task queue',
    notes: 'Bound to the reviewed revision. Only pending messages can be moved or edited. use-folder checks a host-issued review value in text and leaves the queue paused. Interrupted claims cannot run again.',
  }),
  chats('submit', 'chats:submit', {
    params: [chat(), arg('text'), arg('attachmentIds', null, { default: [] }),
      arg('invitees', v.botInvites(MAX_BOTS), { optional: true, message: 'Check the bots mentioned in your message.' }),
      arg('handoff', v.botHandoff(MAX_INVITES), { optional: true, message: 'Check who should continue this work.' }), quote,
      arg('assignments', v.botDuties(MAX_INVITES, MAX_DUTY), { optional: true, message: 'Check the group duties.' })],
    returns: '`{ cleared: boolean }` for `/new` (false on Cancel), otherwise `undefined`',
    notes: 'Starts a turn or slash command and resolves on acceptance. A plain message may carry a separate quote (conversationId, replyId, digest, start, text). Main rechecks the completed answer and rendered passage before accepting files. Only the message is parsed for commands and invitations. Watch events for completion. Optional invitees must match the @mentions in a plain message in order, expanding groups and skipping the lead and repeated bots. Only the built-in All group can exceed four invitees. Main checks the full list against the current roster. Each optional duty {groupId, botId, duty} requires the explicitly mentioned sidebar group and a current guest in it. Set independent to true with two or more duties for separate initial assessments. A savedId must match the approved assignment, its review mode and its members. The handoff is "solo" for just the lead, "named" for just the mentioned guests, or {chatId, replyId, botIds} from an open chat’s latest handoff. With explicit mentions only a subset of those invitees from this chat may return. Main rechecks the selection and gives each returning bot only its own prior work and shared assignment. Manual `/continue` with no argument or files may resume a failed revision with only its existing contributors. A handoff fixes the guest list. On a new assignment the lead or a guest can propose another bot with a leading @handle. Main checks the invitation rule, asks when needed and rechecks the bot’s identity before sharing. An explicit Always allow saves the ask_bot invite operation only after a successful guest reply. Plain messages including queued browser notes allow 50,000 characters. Send attachment ids only with messages, `/continue`, `/learn`, `/skills run` or `/author-skill`. A refusal leaves files staged. Rejects when the chat is busy or awaiting an answer. The `maxWorking` limit allows `/new` to start fresh in the same chat. It saves the conversation in History and asks before discarding unsaved messages or queued browser notes.',
  }),
  chats('cancel', 'chats:cancel', {
    params: [chat()],
    returns: '`true`',
    notes: 'Stop button: dismisses that chat\'s prompt and cancels its request only.',
  }),
  chats('stopHelper', 'chats:stop-helper', {
    params: [chat(), arg('requestId', v.integer({ min: 1 })), arg('helperId', v.string({ pattern: 'REPLY_ID' }))],
    invalid: 'Invalid helper.', returns: 'boolean',
    notes: 'Stop just the live helper from this chat’s step-helper event. Returns false for a stale request, another chat or a helper already stopped or finished. Earlier changes remain.',
  }),
  // "Show reasoning in replies": true or false; the chat's `reasoning-visible` event follows.
  chats('setReasoning', 'chats:set-reasoning', {
    params: [chat(), arg('visible', v.boolean())],
    invalid: 'Invalid reasoning setting.',
    returns: '`visible`',
    notes: '"Show reasoning in replies": a boolean (validated in the preload and main). The main process owns the flag, which `/thinking` also toggles; the chat\'s `reasoning-visible` event reports it.',
  }),
  // The folder the chat works in. The main process shows the folder dialog; no path is ever sent
  // from here. Both resolve the folder now in use (null: the default workspace).
  chats('pickDirectory', 'chats:pick-directory', {
    params: [chat()],
    returns: 'path or `null`',
    notes: 'Shows a folder dialog in the main process and makes the chosen folder the chat\'s working folder: its relative paths, `run_shell`, approvals\' workspace, and the model\'s `Workspace` use it (`src/workspace.js`). The renderer never supplies a path. Resolves the folder now in use; a cancelled dialog changes nothing. A system folder asks once more before it is used. Rejects while the chat works or awaits an answer. The folder is `meta.directory`, is saved with the open-chat list and the conversation, and survives `/new`. Changing it ends the chat\'s shell (and Administrator) session.',
  }),
  chats('clearDirectory', 'chats:clear-directory', {
    params: [chat()],
    returns: '`string | null`',
    notes: 'Back to the bot’s working folder, or the default workspace if it uses Gizmo’s folder. Same rules as `pickDirectory`.',
  }),
  // Opens the chat's folder (or the default workspace) in the file manager.
  chats('openDirectory', 'chats:open-directory', {
    params: [chat()],
    returns: '`true`',
    notes: 'Opens the chat\'s folder (`meta.directory`), or the default workspace without one, in the file manager. The folder is the chat\'s own; the renderer sends none. Rejects when it no longer exists.',
  }),
  // Selects a file a reply wrote in the file manager. fileId comes from the reply's 'turn-files'
  // event; main resolves the path, never this page.
  chats('revealFile', 'chats:reveal-file', {
    params: [chat(), arg('fileId', v.integer({ min: 1 }))],
    invalid: 'Invalid file.',
    returns: '`true`',
    notes: 'Show in folder selects a file in the file manager without opening it. Main resolves a chat-local id from turn-files, conversation-files or restored history. Unknown ids, missing files and private app files are refused.',
  }),
  // Ends that chat's elevated (Administrator) session.
  chats('closeAdmin', 'chats:close-admin', {
    params: [chat()],
    returns: '`boolean`',
    notes: 'Ends that chat\'s elevated (Administrator) PowerShell session (`true` if one was running). The header\'s "Admin session ×" button.',
  }),
  chats('answer', 'chats:answer', {
    params: [chat(), arg('requestId'), arg('value')],
    returns: '`boolean`',
    notes: '`value`: `null` (dismiss/deny), or a string. Confirm prompts take `\'approve\'`, `\'always\'` (all bots), `\'bot\'` or `\'task\'` only when offered. Anything else denies. `false` if that prompt is no longer pending.',
  }),
  // Secure credential prompt: { username, password } (strings) or null to cancel. Resolves
  // true/false only; nothing is echoed back.
  chats('answerCredential', 'chats:answer-credential', {
    params: [chat(), arg('requestId'), arg('value', v.credential(), { shape: ['credential'] })],
    invalid: 'Invalid credential answer.',
    returns: '`boolean`',
    notes: 'Answers a `credential` prompt only. `value`: `{ username, password }` (strings, at most 256 / 1024 characters, no other keys) or `null` (cancel). Validated in the preload, in main and in the chat UI; the password stays in the main process (stored with DPAPI) and is never echoed back in any event. `answer()` cannot answer a credential prompt, and this cannot answer any other prompt.',
  }),
  chats('taskState', 'chats:task-state', {
    params: [chat()],
    returns: '`{ taskId, status, turn }`',
    notes: 'For in-flight follow-ups. Match turn to the displayed run-start before updating the task.',
  }),
  chats('controlPlan', 'chats:control-plan', {
    params: [chat(), arg('revision', v.string({ pattern: 'REPLY_ID' })), arg('index', v.integer({ min: 0, max: 29 })),
      arg('action', v.oneOf('instruct', 'skip', 'up', 'down')), arg('text', v.string({ max: 2000 }), { default: '' })],
    returns: 'boolean', invalid: 'Invalid plan change.',
    notes: 'Change instructions, priority or request a skip for pending steps in the displayed revision of the active task.',
  }),
  chats('pauseTask', 'chats:pause-task', {
    params: [chat(), arg('pauseId', v.string({ pattern: 'REPLY_ID' }))],
    returns: 'boolean', invalid: 'Invalid pause request.',
    notes: 'Pause this run before the next action. Use its run-start pauseId. Started actions can finish. Resume through the ordinary task continuation.',
  }),
  chats('updateTask', 'chats:task-update', {
    params: [chat(), arg('taskId'), arg('text'), quote],
    returns: '`boolean`',
    notes: 'A follow-up for the running task (`/update`): text of at most 50,000 characters, no attachments. A separate quote has the same checks as in submit. An unread follow-up can carry one quote. A second quoted message waits in the composer for correction or retry. `true` once it is queued; the chat then gets `follow-up` events (see Events). The agent keeps one unread follow-up per task, so one sent while an earlier one is still unread is combined with it (earlier text, blank line, new text) and neither is lost.',
  }),
  // A side question (/btw), answered in 'side' events while the task runs; dismissSide stops the
  // question whose panel was closed.
  chats('sideQuestion', 'chats:side-question', {
    params: [chat(), arg('text', v.string({ nonBlank: true, max: 4000 }))],
    invalid: 'Type a question of at most 4,000 characters after /btw.',
    returns: '`true`',
    notes: 'A side question (`/btw`) takes at most 4,000 characters, validated in the preload and main. Resolves on acceptance and rejects if the question cannot start, including in an empty, idle chat. It leaves the chat’s status, conversation and task unchanged. The answer arrives as `side` events. A newer question replaces one still being answered.',
  }),
  chats('dismissSide', 'chats:side-dismiss', {
    params: [chat(), arg('id', v.integer())],
    invalid: 'Invalid side question.',
    returns: '`boolean`',
    notes: 'The side answer\'s panel was closed: stops question `id` if it is still being answered (`true` when it was).',
  }),
  chats('listSides', 'chats:side-list', {
    params: [chat()], returns: '`[{ id, title, count }]`',
    notes: 'Kept side questions for this conversation and bot. No answers or original context.',
  }),
  chats('openSide', 'chats:side-open', {
    params: [chat(), arg('threadId', v.string({ pattern: 'REPLY_ID' }))], invalid: 'Invalid kept side question.',
    returns: '`true`', notes: 'Show a kept exchange in a new side panel without a model request.',
  }),
  chats('keepSide', 'chats:side-keep', {
    params: [chat(), sideId], invalid: 'Invalid side question.',
    returns: '`true`', notes: 'Keep the completed answer in the displayed panel with a local excerpt captured when the question began.',
  }),
  chats('continueSide', 'chats:side-continue', {
    params: [chat(), sideId, arg('text', v.string({ nonBlank: true, max: 4000 }))], invalid: 'Invalid side question or follow-up.',
    returns: '`true`', notes: 'Answer in the open kept exchange only. Saves the question and visible reply together on completion.',
  }),
  chats('forgetSide', 'chats:side-forget', {
    params: [chat(), sideId], invalid: 'Invalid side question.',
    returns: '`true`', notes: 'Delete only the open kept exchange and its excerpt.',
  }),
  chats('attachDialog', 'chats:attach-dialog', {
    params: [chat()],
    returns: '`[{ id, name, kind, size }]`',
    notes: 'Staged per chat, at most 10 per message. Files attached in one call are staged together or not at all: when one cannot be attached (too large, a folder) or they do not all fit, the call rejects and stages nothing.',
  }),
  // Dropped files: only their paths cross into the main process.
  chats('attachFiles', 'chats:attach-paths', {
    params: [chat(), arg('files', null, { prepare: 'filePaths' })],
    joinPrevious: true,
  }),
  chats('attachData', 'chats:attach-data', { params: [chat(), arg('name'), arg('bytes')], joinPrevious: true }),
  chats('removeAttachment', 'chats:remove-attachment', {
    params: [chat(), arg('id')],
    returns: '`boolean`',
    notes: '',
  }),
  // Keep: protect this conversation from automatic pruning (true), or may again (false).
  chats('keep', 'chats:keep', {
    params: [chat(), arg('kept', v.boolean())],
    invalid: 'Invalid keep request.',
    returns: '`ChatSummary`',
    notes: 'Keep in History protects the conversation from automatic cleanup. Passing `false` clears the kept flag on all saves of this conversation. It can then be removed at either storage limit. Saves the idle conversation at once. A running task\'s next checkpoint carries the change. Rejects for a chat with no conversation.',
  }),
  chats('resume', 'chats:resume', {
    params: [chat(), arg('sessionId'), arg('here', null, { default: false })],
    returns: '`{ chatId }`',
    notes: 'Resumes into the supplied general session. Specialists retain their own messages. If the saved work belongs to a bot or is already open, activates its owner and returns that id.',
  }),
  chats('usage', 'chats:usage', {
    params: [chat()],
    returns: 'usage view',
    notes: 'That chat\'s session usage plus totals for the last 24 hours, 7, 30 and 90 days.',
  }),
  // Every event of every chat (chat events carry chatId and seq).
  events('chats.onEvent', {
    doc: { table: 'chats', returns: 'unsubscribe fn', notes: 'Every event (chat events and global events).' },
  }),
  // The providers this chat's requests use (balancing, usage limits).
  method('chats.routing', 'chats:routing', { params: [chat()] }),
  // What the chat's context holds now.
  method('chats.context', 'chats:context', { params: [chat()] }),
];
