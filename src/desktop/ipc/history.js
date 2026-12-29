// Search is scoped by the chat on screen. No caller chooses a bot or a path.
import { arg, chat, methodsFor, v } from './declare.js';

const history = methodsFor('history', '');
const session = () => arg('sessionId', v.string({ nonBlank: true, max: 160 }));

export default [
  history('searchHistory', 'history:search', {
    params: [chat(), arg('query', v.string({ max: 200 })),
      arg('filter', v.oneOf('all', 'chats', 'pinned', 'reports', 'tasks', 'files')), arg('offset', v.integer({ min: 0 }), { default: 0 })],
    invalid: 'Invalid history search.', returns: '`{ items, next, incomplete }`',
    notes: 'One batch of local matches for the current bot. An empty query shows recent work. Use next as the offset for older items.',
  }),
  history('historyDetail', 'history:detail', {
    params: [chat(), session(), arg('page', v.integer({ min: 0 }), { default: 0 })],
    invalid: 'Invalid conversation.', returns: '`{ report, pageCount, truncated, entries? }`',
    notes: 'A page of an earlier conversation with this bot. Reading it leaves the live chat and draft alone.',
  }),
  history('revealHistoryFile', 'history:reveal', {
    params: [chat(), session(), arg('id', v.string({ pattern: 'HISTORY_FILE_ID' }))], invalid: 'Invalid file.', returns: '`true`',
    notes: 'Show a saved document or attachment copy in its folder. Main rechecks the conversation owner and resolves the file by id.',
  }),
  history('historyStorage', 'sessions:storage', {
    returns: '`{ conversations, kept, bytes, unreadable: { count, folder }, limits: { conversations, bytes } }`',
    notes: 'Conversation storage and limits in Settings, Data and transfer. Scheduled results also count toward storage.',
  }),
  // The window's own preferences, including portable avatar choices.
  history('preferences', 'preferences:get', {
    returns: '`{ autoDoneDays, showUsage, modelDone, theme, botLooks, animateBots, botGroups, pinnedBots }`',
    notes: 'The window\'s own preferences, from `{dataDir}/desktop-preferences.json` (not the config, which 6.4 reads). `autoDoneDays`: a chat idle this many days becomes Done by itself, checked hourly (0: never; one of 0, 1, 3, 7, 14, 30; default 7). Never a chat that is working, waiting on the user, has an unread result, is pinned, is a bot\'s or is shown. `showUsage`: tokens and cost under replies and in the chat\'s menu; off for a new install, on for one used before. `theme`: `system`, `light` or `dark` (Settings, General, Appearance), applied by main through `nativeTheme.themeSource` before the window opens, so every page that follows `prefers-color-scheme` (the splash too) has it.',
  }),
  history('setPreferences', 'preferences:set', {
    params: [arg('changes', v.plainObject(), { shape: ['copy'] })],
    invalid: 'Invalid preferences.',
    returns: 'the same view',
    notes: 'Saves `{ autoDoneDays?, showUsage?, modelDone?, theme?, botLooks?, animateBots?, botGroups?, pinnedBots? }` after checking every value. Avatar choices in `botLooks` map a bot id or `main` to a shape and color. Motion uses a boolean. A read returns null for either field until set, so this window can migrate older choices. Each sidebar group has `{ id, name, botIds }`. Each bot can belong to one group. `pinnedBots` holds up to three distinct bot ids, including `main` if chosen, in sidebar order. It defaults to an empty list.',
  }),
];
