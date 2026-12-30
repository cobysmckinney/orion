// The desktop user may widen a search. Only a result of that search can
// open a different bot's saved item. No method takes a path.
import { arg, chat, methodsFor, v } from './declare.js';

const history = methodsFor('history', '');
const session = () => arg('sessionId', v.string({ nonBlank: true, max: 160 }));
const reference = () => arg('reference', v.string({ min: 32, max: 32 }), { optional: true });
const date = name => arg(name, v.string({ max: 10 }), { default: '' });

export default [
  history('searchHistory', 'history:search', {
    params: [chat(), arg('query', v.string({ max: 200 })),
      arg('filter', v.oneOf('all', 'chats', 'pinned', 'reports', 'tasks', 'files', 'documents', 'attachments', 'memories', 'skills')),
      arg('offset', v.integer({ min: 0 }), { default: 0 }),
      arg('scope', v.string({ nonBlank: true, max: 8 }), { default: 'current' }), date('from'), date('through')],
    invalid: 'Invalid history search.', returns: '`{ items, next, incomplete }`',
    notes: 'Desktop only. Scope is current, all, main or a bot id. Dates are inclusive local YYYY-MM-DD days. An empty query shows recent work. Each item identifies its owner. An empty page with next is a paused search. Pass next unchanged as the offset to continue. The incomplete flag includes any skipped records on earlier pages of the same search.',
  }),
  history('cancelHistory', 'history:cancel', {
    params: [chat()], returns: '`true`', notes: 'Stop outstanding reads for this visit and forget its result references.',
  }),
  history('historyDetail', 'history:detail', {
    params: [chat(), session(), arg('page', v.integer({ min: 0 }), { default: 0 }), reference()],
    invalid: 'Invalid conversation.', returns: '`{ report, pageCount, truncated, entries? }`',
    notes: 'Read a conversation without changing the chat or draft. Another bot’s conversation requires the reference from its current search result.',
  }),
  history('openHistoryChat', 'history:open-chat', {
    params: [chat(), session(), reference()], invalid: 'Invalid conversation.', returns: 'ChatSummary',
    notes: 'Open a saved specialist conversation in its owning bot. Uses the same scoped reference as the preview.',
  }),
  history('revealHistoryFile', 'history:reveal', {
    params: [chat(), session(), arg('id', v.string({ pattern: 'HISTORY_FILE_ID' })), reference()], invalid: 'Invalid file.', returns: '`true`',
    notes: 'Show a saved document, output or attachment copy in its folder. Main rechecks the conversation owner and resolves the file by id.',
  }),
  history('stageHistoryAttachment', 'history:stage-attachment', {
    params: [chat(), session(), arg('id', v.string({ pattern: 'HISTORY_ATTACHMENT_ID' })), arg('choose', v.boolean(), { default: false })],
    invalid: 'Invalid attachment.', returns: 'a staged attachment, `null` if unavailable or `false` on picker cancellation',
    notes: 'Add a fresh copy from the active bot’s current results to its draft. With choose, main asks for a replacement file. No path or other bot’s reference is accepted.',
  }),
  history('historyStorage', 'sessions:storage', {
    returns: '`{ conversations, kept, bytes, unreadable: { count, folder }, limits: { conversations, bytes } }`',
    notes: 'Conversation storage and limits in Settings, Data and transfer. Scheduled results also count toward storage.',
  }),
  // The window's own preferences, including portable avatar choices.
  history('preferences', 'preferences:get', {
    returns: '`{ autoDoneDays, showUsage, modelDone, theme, botLooks, animateBots, botGroups, pinnedBots, automaticChoiceMade, automaticFollowUps, mutedFollowUps, automaticActions, mutedActions }`',
    notes: 'The window\'s own preferences, from `{dataDir}/desktop-preferences.json` (not the config, which 6.4 reads). `modelDone` permits a Finish suggestion only. `autoDoneDays`: a chat idle this many days becomes Done by itself, checked hourly (0: never; one of 0, 1, 3, 7, 14, 30; default 7). Never a chat that is working, waiting on the user, has an unread result, is kept in History, is a bot\'s or is shown. `showUsage`: tokens and cost under replies and in the chat\'s menu; off for a new install, on for one used before. `theme`: `system`, `light` or `dark` (Settings, General, Appearance), applied by main through `nativeTheme.themeSource` before the window opens, so every page that follows `prefers-color-scheme` (the splash too) has it.',
  }),
  history('automaticOptions', 'preferences:automatic-options', {
    returns: 'Bot capabilities and folder choices',
    notes: 'Preview the effective permissions in Settings. No folder listing or model request.',
  }),
  history('setAutomaticFolder', 'preferences:automatic-folder', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' })), arg('revision', v.string({ min: 43, max: 43 })),
      arg('scope', v.oneOf('off', 'names', 'documents'))],
    invalid: 'Invalid folder choice.', returns: 'Updated bot capabilities and folder choices',
    notes: 'Change just this specialist’s separate folder. The host verifies the preview and current permissions. Local choices are never exported.',
  }),
  history('setPreferences', 'preferences:set', {
    params: [arg('changes', v.plainObject(), { shape: ['copy'] })],
    invalid: 'Invalid preferences.',
    returns: 'the same view',
    notes: 'Saves `{ autoDoneDays?, showUsage?, modelDone?, theme?, botLooks?, animateBots?, botGroups?, pinnedBots?, automaticFollowUps?, mutedFollowUps?, automaticActions?, mutedActions? }` after checking every value. Avatar choices in `botLooks` map a bot id or `main` to a shape and color. Motion uses a boolean. A read returns null for either field until set, so this window can migrate older choices. Each sidebar group has `{ id, name, botIds }`. Each bot can belong to one group. `pinnedBots` holds up to three distinct bot ids, including `main` if chosen, in sidebar order. It defaults to an empty list. Both automatic permissions require an explicit true. `automaticChoiceMade` distinguishes a saved follow-up choice from the initial Quiet state. `mutedFollowUps` excludes a bot from both. `mutedActions` allows messages only. Both lists accept `main`.',
  }),
];
