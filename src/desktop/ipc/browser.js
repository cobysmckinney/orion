// window.orion.browser: Gizmo's browser (the Browser panel). Tab ids,
// addresses and bounds are checked here and again in main; a page in the
// browser has no bridge at all.
import { arg, chat, methodsFor, tab, v } from './declare.js';
import { TEACHING_LIMITS } from './contract.js';

// The panel names the bot it was drawn for when an action has no tab id.
// An older caller can still address the current view without that check.
const inView = chat({ optional: true });
const clearProfile = [inView, arg('ownBrowser', v.boolean(), { optional: true })];

const browser = methodsFor('browser');
const teachingId = name => arg(name, v.string({ pattern: 'REPLY_ID' }));
const teaching = [tab(), teachingId('sessionId')];

export default [
  // { tabs: [{ id, title, url, loading, canGoBack, canGoForward, agent, crashed, bookmark, dialog,
  // failed, certificate, signIn, handoff, byAgent, unloaded, link, zoom, loadStage }], activeTabId,
  // downloads }
  browser('state', 'browser:state', {
    returns: '`BrowserView`',
    notes: 'Same payload as the `browser-state` event.',
  }),
  // A new tab; an empty address opens a blank one. Resolves the tab id.
  browser('open', 'browser:open', {
    params: [arg('address', v.string({ max: 4096 }), { default: '' }), inView],
    invalid: 'Invalid address.',
    returns: 'tab id',
    notes: 'A new tab, shown. Empty: a blank tab. `address` is a web address or text to search for (at most 4,096 characters). It belongs to the chat in view. The user\'s tabs have no per-chat limit (Gizmo\'s 8 per chat do not count them).',
  }),
  // A web address, or text to search for.
  browser('navigate', 'browser:navigate', {
    params: [tab(), arg('address', v.string({ max: 4096 }))],
    invalid: 'Invalid address.',
    returns: 'the URL opened',
    notes: 'Only `http`, `https` and `about:blank` are ever loaded; anything else becomes a search.',
  }),
  browser('back', 'browser:back', {
    params: [tab()],
    returns: '`true`',
    notes: '`activate` makes the tab the shown one. `reload` of a tab whose page did not load (`failed`) tries that address again.',
  }),
  browser('forward', 'browser:forward', { params: [tab()], joinPrevious: true }),
  browser('reload', 'browser:reload', { params: [tab()], joinPrevious: true }),
  browser('stop', 'browser:stop', { params: [tab()], joinPrevious: true }),
  browser('close', 'browser:close', { params: [tab()], joinPrevious: true }),
  browser('activate', 'browser:activate', { params: [tab()], joinPrevious: true }),
  // Reloads without the browser's cache (Shift with Reload).
  browser('reloadFresh', 'browser:reload-fresh', {
    params: [tab()],
    returns: '`true`',
    notes: 'Reloads without the browser\'s cache (Shift with Reload, Ctrl+Shift+R or Shift+F5 in a page).',
  }),
  // Zooms the page ('in', 'out' or 'reset'); the level is kept per site. Resolves the percent.
  browser('zoom', 'browser:zoom', {
    params: [tab(), arg('direction', v.oneOf('in', 'out', 'reset'))],
    invalid: 'Invalid page zoom.',
    returns: 'percent',
    notes: 'Zooms the page `\'in\'`, `\'out\'` or `\'reset\'` (to 100 %), in the steps other browsers use (25 % to 500 %). Chromium keeps the level per site in the browser\'s profile while Gizmo runs, so every tab of that site follows; it is not kept after Gizmo quits. Ctrl+= / Ctrl+- / Ctrl+0 (and Ctrl with the mouse wheel) in a page zoom the page, not Gizmo\'s text.',
  }),
  // The tab's Back or Forward history as a native menu. Resolves how many pages it lists.
  browser('historyMenu', 'browser:history-menu', {
    params: [tab(), arg('direction', v.oneOf('back', 'forward'))],
    invalid: 'Invalid history direction.',
    returns: 'number',
    notes: 'Opens a native menu of the tab\'s pages before (`\'back\'`) or after (`\'forward\'`) the shown one, nearest first, at most 15; choosing one goes there. Resolves how many it lists (`0`: no menu opened).',
  }),
  // Every tab of the chat in view as a native menu (the "+n" past the strip's room).
  browser('tabMenu', 'browser:tab-menu', {
    params: [inView],
    returns: 'number',
    notes: 'Opens a native menu of every tab of the chat in view (title, host, `· Gizmo` for Gizmo\'s, "(reloads when opened)" for an unloaded one), the shown one checked; choosing one shows it. The panel opens it on a right-click of "+n" (a click opens the Library).',
  }),
  // Opens the tab closed last again. Resolves its tab id, or null.
  browser('reopen', 'browser:reopen', {
    params: [inView],
    returns: 'tab id or `null`',
    notes: 'Opens the tab closed last again (the last 10 closed are remembered while Gizmo runs). `null` when none is left.',
  }),
  // Finds text in a tab's page: a new search (next false), or the next match forward or back.
  // Matches arrive as browser-find events.
  browser('find', 'browser:find', {
    params: [tab(), arg('text', v.string({ min: 1, max: 200 })), arg('forward', v.boolean(), { default: true }), arg('next', v.boolean(), { default: false })],
    invalid: 'Invalid find.',
    returns: '`true`',
    notes: 'Find in page (at most 200 characters, case ignored). `next` moves to the next (`forward`) or previous match of the same text; otherwise a new search starts. Matches arrive as `browser-find` events.',
  }),
  browser('stopFind', 'browser:find-stop', {
    params: [tab()],
    returns: '`true`',
    notes: 'Ends find in page, keeping the match selected.',
  }),
  // Where the panel shows the active tab, in window coordinates; null hides it.
  browser('setBounds', 'browser:bounds', {
    params: [arg('bounds', v.bounds(), { shape: ['bounds'] })],
    invalid: 'Invalid browser bounds.',
    returns: '`true`',
    notes: '`{ x, y, width, height }` (whole pixels inside the window\'s content, at least 50 x 50): where the shown tab\'s page is drawn. `null` hides it; the tab keeps running out of sight. The page is a native layer above the app\'s own content, so send `null` while anything is drawn over the page area.',
  }),
  // Gives the shown page the keyboard. Resolves whether it got it.
  browser('focusPage', 'browser:focus-page', {
    params: [tab()],
    returns: 'boolean',
    notes: 'Gives the page the keyboard. `false`, and nothing happens, while the tab is not on display, a prompt (dialog, certificate, sign-in) waits in it, or a sign-in was sent and the site has not replied. The panel decides when to ask (src/desktop/renderer/prompt-keyboard.js); nothing else gives a page the keyboard but a click in it.',
  }),
  // Answers a page's alert, confirm or prompt: OK (true) or Cancel, with a prompt's text. Resolves
  // false when that dialog is no longer waiting.
  browser('answerDialog', 'browser:dialog', {
    params: [tab(), arg('dialogId', v.integer({ min: 1 })), arg('accept', v.boolean()), arg('text', v.nullOr(v.string({ max: 2000 })), { default: null })],
    invalid: 'Invalid dialog answer.',
    returns: 'boolean',
    notes: 'Answers the displayed page dialog with OK (`true`) or Cancel and up to 2,000 characters of prompt text. Returns `false` if `dialogId` no longer matches the waiting dialog.',
  }),
  // Answers a site's request for a client certificate (a smart card, or one installed on this
  // computer): the place of the chosen one among the request's choices, or null to continue without
  // one. Resolves false when that request is no longer waiting.
  browser('chooseCertificate', 'browser:certificate', {
    params: [tab(), arg('requestId', v.string({ pattern: 'CERTIFICATE_REQUEST_ID' })), arg('index', v.nullOr(v.integer({ min: 0, max: 49 })), { default: null })],
    invalid: 'Invalid certificate choice.',
    returns: 'boolean',
    notes: 'Answers a site\'s request for a client certificate (a smart card\'s, or one installed on this computer): `index` is the chosen one\'s place in the request\'s `choices`, `null` continues without a certificate. `false` when that request is no longer waiting. Only the user answers; the browser tool cannot.',
  }),
  // Answers a site or proxy that asks for a name and password (HTTP sign-in);
  // a null name cancels. Resolves false when that request is no longer waiting.
  browser('signIn', 'browser:sign-in', {
    params: [tab(), arg('requestId', v.string({ pattern: 'SIGN_IN_REQUEST_ID' })), arg('name', v.nullOr(v.string({ min: 1, max: 256 }))), arg('password', v.string({ max: 1024 }), { default: '' })],
    invalid: 'Invalid sign-in answer.',
    returns: 'boolean',
    notes: 'Answers a site or proxy that asks for a user name and password (`tab.signIn`): HTTP Basic, Digest, NTLM or Negotiate. A `null` name cancels. They go to Electron\'s sign-in callback only: never saved, logged, sent back in a view or given to a model. `false` when that request is no longer waiting. Only the user answers; the browser tool cannot.',
  }),
  // The sites that may use the user's Windows account (src/browser/windows-sign-in.js).
  browser('signInHosts', 'browser:sign-in-hosts', {
    returns: '`{ available, managed, hosts }`',
    notes: 'The exact host names Gizmo\'s browser signs in to with the Windows account. `available`: only on Windows. `managed`: the administrator\'s list, which the user cannot change.',
  }),
  browser('addSignInHost', 'browser:sign-in-host-add', {
    params: [arg('host', v.string({ min: 1, max: 2048 }))],
    invalid: 'Enter one exact host name.',
    returns: '`signInHosts()` result',
    notes: 'Adds or removes one host name. Rejects wildcards, suffixes, addresses, ports, paths and IP addresses, and any change to a managed list. Only the panel calls these; no tool can.',
  }),
  browser('removeSignInHost', 'browser:sign-in-host-remove', {
    params: [arg('host', v.string({ min: 1, max: 253 }))],
    invalid: 'Invalid host name.',
    joinPrevious: true,
  }),
  // Hands back a tab Gizmo handed to the user: done (true) or "I can't do this" (false). Resolves
  // false when no hand-off is waiting there.
  browser('handoff', 'browser:handoff', {
    params: [tab(), arg('done', v.boolean())],
    invalid: 'Invalid hand-off answer.',
    returns: 'boolean',
    notes: 'Hands back a tab Gizmo handed to the user (`tab.handoff`): `done` `true` is "Done, continue", `false` is "I can\'t do this". `false` when no hand-off is waiting there.',
  }),
  // The user takes a tab over: Gizmo's operations there wait (#848).
  browser('takeOver', 'browser:take-over', {
    params: [tab()],
    returns: 'boolean',
    notes: 'Take over (#848): Gizmo pauses in the tab; its next operations there (and `close_tab`, `show`) wait until `handBack`, the hand-off limit (10 minutes, then they report that nothing was done), the tab closing or Stop. Its other tabs go on. `false` when the tab is already the user\'s or a hand-off waits there.',
  }),
  browser('startTeaching', 'browser:start-teaching', {
    params: [tab(), teachingId('takeoverId')], invalid: 'Invalid takeover.',
    returns: 'session id',
    notes: 'Begin an empty local draft for the bot in view. Requires the selected tab and the exact current takeover. No page or input events are recorded.',
  }),
  browser('confirmTeachingStep', 'browser:confirm-teaching-step', {
    params: [...teaching, arg('count', v.integer({ min: 0, max: TEACHING_LIMITS.steps - 1 })), arg('step', v.teachingStep())],
    invalid: 'Check the step. Use a short description or a lowercase input name such as report_week.',
    returns: 'step count',
    notes: 'Append one confirmed step at the expected count. Input steps name a placeholder. A sign-in step pauses teaching until the user resumes.',
  }),
  browser('teachingAction', 'browser:teaching-action', {
    params: [...teaching, arg('action', v.oneOf('resume', 'review', 'discard', 'done'))], invalid: 'Invalid teaching action.',
    returns: 'draft or `true`',
    notes: 'Resume after sign-in, stop and review the draft, discard it or dismiss the saved result. None hands back the tab or sends a note.',
  }),
  browser('previewTeaching', 'browser:preview-teaching', {
    params: [...teaching, arg('draft', v.teachingDraft())], invalid: 'Check the name, purpose and steps. Use lowercase input names such as report_week.',
    returns: 'instructions and preview id',
    notes: 'Validate the edited steps and return the exact skill for review. No files are written and no task starts.',
  }),
  browser('saveTeaching', 'browser:save-teaching', {
    params: [...teaching, teachingId('previewId')], invalid: 'Invalid teaching preview.',
    returns: 'skill name and version',
    notes: 'Create only the latest preview in this bot’s skill library. Main rechecks control, ownership and learning settings under the write lock. No task starts.',
  }),
  browser('tryTeaching', 'browser:try-teaching', {
    params: teaching, invalid: 'Invalid teaching session.',
    returns: '`true`',
    notes: 'Start a separate task in the same chat for the saved skill, with normal approvals. The user keeps the tab.',
  }),
  // The user hands it back, with an optional note for Gizmo (at most 500 characters).
  browser('handBack', 'browser:hand-back', {
    params: [tab(), arg('note', v.string({ max: 500 }), { default: '' })],
    invalid: 'Invalid note.',
    returns: 'boolean',
    notes: 'Ends a take-over. `note` is an optional plain line of at most 500 characters. A waiting operation gets it in `taken_over` (`{ by, handed_back, paused_ms, note? }`). Otherwise `chats.handBackNote` delivers it to this tab’s chat. A running task reads it before its next step (a `follow-up` event, as `updateTask`). An idle chat queues up to five notes (`follow-up` with `next: true`) for the user’s next message. A rejected note leaves the take-over and draft open. Notes never reach diagnostics. Returns `false` when the tab is not taken over.',
  }),
  // Signs out of every site in the active profile.
  browser('clearData', 'browser:clear-data', {
    params: clearProfile,
    invalid: 'Invalid browser profile.',
    returns: '`true`',
    notes: 'Clears the selected browser profile\'s site data, cache, history and timelines, then reloads its tabs. Other profiles are unaffected.',
  }),
  // Whether the profile in view clears its website sign-ins when Gizmo quits (#1607).
  browser('clearOnQuit', 'browser:clear-on-quit', {
    params: [inView],
    returns: '`{ ownBrowser, on, pending, lost }`',
    notes: '`on`: the setting, one per profile and off by default. `pending`: data that should be cleared is still on the disk; it goes before that browser next opens. Asking first deletes what a run that was killed left, unless another Gizmo process has the browser. `lost`: it is on because the saved choices could not be read, and the user has not chosen since.',
  }),
  browser('setClearOnQuit', 'browser:set-clear-on-quit', {
    params: [arg('on', v.boolean()), inView, arg('ownBrowser', v.boolean())],
    invalid: 'Invalid browser setting.',
    returns: '`clearOnQuit()` result',
    notes: 'Changes the setting for the profile in view, and so for every bot that shares it. Clears nothing by itself, except what a run that was killed left behind when it is turned off.',
  }),
  // Gizmo's list of visited pages, newest first: [{ url, title, at, by, here }] (#848).
  browser('history', 'browser:history', {
    params: [arg('query', v.string({ max: 200 }), { default: '' }), arg('limit', v.integer({ min: 1, max: 200 }), { default: 50 }), inView],
    invalid: 'Invalid history request.',
    returns: '`Visit[]`',
    notes: 'Pages visited in the active browser profile (#848, `src/browser/visits.js`, `{dataDir}/browser-visits.json` for the shared profile or `visits.json` beside a bot\'s profile), newest first, one entry a page, with every word of `query` (at most 200 characters) in the title or address; `limit` 1 to 200. Built from navigation events in the chats\' tabs (not a run\'s), never from the profile\'s stored site data; kept 90 days. For the Library and the address bar\'s suggestions only: the browser tool cannot read it and diagnostics never get it.',
  }),
  // Forgets the visited pages.
  browser('clearHistory', 'browser:history-clear', {
    params: clearProfile,
    invalid: 'Invalid browser profile.',
    returns: '`true`',
    notes: 'Forgets visited pages and timelines for the active profile, including recently closed tabs. Site sign-ins stay.',
  }),
  // The chat in view's browsing, newest first: [{ at, kind, by, tab, url, title, open }].
  browser('timeline', 'browser:timeline', {
    params: [inView],
    returns: '`TimelineEntry[]`',
    notes: 'The chat in view\'s browsing, newest first (at most 60, in memory only; it goes with the chat and with `clearData`/`clearHistory`).',
  }),
  browser('showDownload', 'browser:show-download', {
    params: [arg('downloadId', v.string({ pattern: 'DOWNLOAD_ID' }))],
    invalid: 'Invalid download.',
    returns: '`true`',
    notes: 'Shows a finished download in its folder. The renderer never sees or sends a path.',
  }),
  // Stops a download still in progress. Resolves false when it had already ended.
  browser('cancelDownload', 'browser:cancel-download', {
    params: [arg('downloadId', v.string({ pattern: 'DOWNLOAD_ID' }))],
    invalid: 'Invalid download.',
    returns: 'boolean',
    notes: 'Stops a download of this chat\'s that is still in progress. `false` when it had already ended.',
  }),
  // Bookmarks: pages saved for later, by the user or by Gizmo, newest first: [{ id, url, title,
  // note, folder, by: 'user'|'agent' }].
  browser('bookmarks', 'browser:bookmarks', {
    returns: '`Bookmark[]`',
    notes: 'The pages saved for later (`src/browser/bookmarks.js`, `{dataDir}/bookmarks.json`), newest first, at most 500. Same payload as the `browser-bookmarks` event.',
  }),
  // Saves the page a tab shows. Resolves the bookmark.
  browser('addBookmark', 'browser:bookmark-add', {
    params: [tab()],
    returns: '`Bookmark`',
    notes: 'Saves the page the tab shows (its address without any user name or password, and its title). Rejects for a blank tab. Saving a saved page again keeps its bookmark.',
  }),
  // The star's editor: { title?, note?, folder? } as plain text. Resolves the bookmark.
  browser('updateBookmark', 'browser:bookmark-update', {
    params: [arg('bookmarkId', v.string({ pattern: 'BOOKMARK_ID' })), arg('fields', v.bookmarkFields())],
    invalid: 'Invalid bookmark change.',
    returns: '`Bookmark`',
    notes: 'The star\'s editor: `fields` is `{ title?, note?, folder? }`, plain text of at most 200, 300 and 60 characters; one left out stays as it was, an empty title becomes the site\'s host, an empty folder is none.',
  }),
  // Imports an exported bookmarks file the user chooses in Gizmo's file window. Resolves { added,
  // existing, unusable, over_limit }, or null.
  browser('importBookmarks', 'browser:bookmark-import', {
    returns: '`{ added, existing, unusable, over_limit }` or `null`',
    notes: 'Opens main\'s file window for an exported bookmarks file (HTML, the format every browser exports; at most 10 MB) and adds its links: address without user name or password, web addresses only, title and folder; nothing else in the file is kept. Addresses already saved are skipped (`existing`), as are other schemes (`unusable`) and those past 500 bookmarks (`over_limit`). `null` when the user chose no file. The path never reaches the renderer.',
  }),
  // Resolves false when that bookmark is no longer saved.
  browser('removeBookmark', 'browser:bookmark-remove', {
    params: [arg('bookmarkId', v.string({ pattern: 'BOOKMARK_ID' }))],
    invalid: 'Invalid bookmark.',
    returns: 'boolean',
    notes: '`false` when that bookmark is no longer saved.',
  }),
  // Opens a bookmark in the tab on display when that is blank, else in a new tab. Resolves the tab
  // id.
  browser('openBookmark', 'browser:bookmark-open', {
    params: [arg('bookmarkId', v.string({ pattern: 'BOOKMARK_ID' })), inView],
    invalid: 'Invalid bookmark.',
    returns: 'tab id',
    notes: 'Opens the bookmark\'s address, in the shown tab while that is a blank tab of the user\'s, else in a new tab. The address comes from the saved list, not from the renderer.',
  }),
];
