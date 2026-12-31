import { searchWords } from './search-view.js';
import { editDistance } from '../../core/edit-distance.js';
import { APP_INFO } from '../../apps/directory.js';
import { LABS } from '../../labs/list.js';
import { labAnchor, labTab, LABS_TAB } from '../../labs/rules.js';

// Stable ids for links in approvals, help and saved messages.
// [id, label, icon] drives the rail and the compact menu.
export const SETTINGS_TABS = [
  ['general', 'General', 'settings'],
  ['models', 'AI model', 'layers'],
  ['behavior', 'Bots and automation', 'bot'],
  ['connections', 'Accounts', 'link'],
  ['permissions', 'Permissions', 'lock'],
  ['subagents', 'Extensions', 'agents'],
  ['system', 'Data', 'folder'],
  ['updates', 'Updates', 'download'],
  [LABS_TAB, 'Labs', 'flask'],
];

// Tabs that are now a section of another one: [tab, section]. Links saved
// before the pages were regrouped (#1538) still use these ids.
const FORMER_TABS = { 'model-details': ['models', 'message-history'], web: ['subagents', 'web-search'] };
// Rows of the Behavior tab that moved to General then.
const MOVED_TO_GENERAL = ['suggest-finish-setting', 'idle-cleanup', 'show-usage'];

// The tabs to choose from. Labs waits for its first experiment, and shows
// without one only to someone a link brought there.
export function shownTabs(current, labs = LABS) {
  const experiments = labs.some(lab => !lab.graduated);
  return SETTINGS_TABS.filter(([id]) => id !== LABS_TAB || experiments || current === LABS_TAB);
}

// Where a link to a tab and row leads now: { tab, anchor }. A feature that
// has left Labs took its switch to another tab; its old link follows it. The
// former tabs are section names too.
export function settingsPlace(tab, anchor, labs = LABS) {
  if (Object.hasOwn(FORMER_TABS, anchor ?? '')) return settingsPlace(anchor, undefined, labs);
  if (Object.hasOwn(FORMER_TABS, tab)) return { tab: FORMER_TABS[tab][0], anchor: anchor || FORMER_TABS[tab][1] };
  if (tab === 'behavior' && MOVED_TO_GENERAL.includes(anchor)) return { tab: 'general', anchor };
  return { tab: tab === LABS_TAB ? labTab(anchor, labs) : tab, anchor };
}

// The [id, label, icon] of the tab an id leads to, or null for an id no tab has.
export function settingsTab(id) {
  const { tab } = settingsPlace(id);
  return SETTINGS_TABS.find(entry => entry[0] === tab) ?? null;
}

// "Settings, AI model" for 'models'. An unknown id is a mistake in the caller.
export function settingsPointer(tab) {
  const found = settingsTab(tab);
  if (!found) throw new Error(`Unknown Settings tab: ${tab}`);
  return `Settings, ${found[1]}`;
}

// Only search static labels and aliases. Never index saved fields, messages,
// accounts, paths or provider credentials. A target names a heading, an
// input or row id, or the configuration key on a row. The terms include the
// names the pages had before they were regrouped.
const destinations = [
  ['general', 'appearance', 'Appearance', 'theme system dark light mode display'],
  ['general', 'animate-bots', 'Animate bot avatars', 'animations motion movement reduced moving eyes faces working'],
  ['general', 'text-size', 'Text size', 'font zoom bigger larger smaller display'],
  ['general', 'NOTIFY_CHATS', 'Bot notifications', 'notify chats background alerts finishes tasks'],
  ['general', 'window', 'Window and notifications', 'close closing windows mode quit background keep working tasks'],
  ['general', 'suggest-finish-setting', 'Suggest Finish after a reply', 'behavior advanced done mark complete suggestions conversation'],
  ['general', 'idle-cleanup', 'Move idle conversations to Done', 'behavior advanced automatic cleanup inactive chats tabs finish days never'],
  ['general', 'show-usage', 'Show usage under replies', 'behavior advanced cost display totals conversation menu messages'],
  ['general', 'dictation', 'Dictation', 'mic microphone voice typing input speak speech text audio download language stop when i pause filler words recognition remove dictate'],
  ['behavior', 'scheduling', 'Scheduled tasks', 'behavior advanced scheduler enabled schedule schedules scheduling recurring pause all stop background runs running reminders'],
  ['behavior', 'automatic-work', 'When Gizmo is idle', 'behavior advanced quiet suggestions private work automatic actions follow-ups let bots message me first proactive reach out unattended draft checklist assignment without triggers'],
  ['behavior', 'automatic-bots', 'Automatic work by bot', 'behavior advanced mute watched folders filenames documents permissions'],
  ['behavior', 'MAX_WORKING_CHATS', 'Concurrent tasks', 'behavior advanced max working chats parallel simultaneous requests bots limit'],
  ['models', 'providers', 'AI model and providers', 'add edit api key token model server connect endpoint api url codex claude openai routing load balance balancing across provider quota fallback troubleshooting check connection test capabilities tool mode native function calling text bridge protocol model profile'],
  ['models', 'context-window', 'Context window', 'context window tokens size'],
  ['connections', '', 'Microsoft 365 and GitHub', 'github gh accounts login sign in sign out graph outlook mail calendar organization tenant connection connections cloud only permissions already approved'],
  ['connections', 'apps', 'Connect an app', 'app connections gmail calendar drive docs sheets slides tasks tokens ' +
    Object.values(APP_INFO).map(app => app.id + ' ' + app.name).join(' ').toLowerCase()],
  ['updates', '', 'Updates', 'app new version install check restart upgrade work'],
  ['updates', 'update-channel', 'Release channel', 'stable beta'],
  ['updates', 'update-automatic', 'Automatic updates', 'download install schedule'],
  ['updates', 'release-notes', 'Release notes', 'whats new changes'],
  ['updates', 'tour', 'Tour and feature guide', 'show walkthrough welcome help learn gizmo orion'],
  ['models', 'message-history', 'Message history', 'model details advanced context window tokens compaction summarize messages fill budget'],
  ['models', 'BACKGROUND_COMPACTION', 'Prepare summaries in the background', 'model details advanced automatic compaction summarize long chats'],
  ['models', 'AUTO_COMPACT_TOKENS', 'Automatic compaction threshold', 'model details advanced summary input tokens model window use a prepared summary at'],
  ['models', 'prices', 'Token prices', 'model details advanced usage and cost estimates price input cached output stream counts mtok per ask'],
  ['subagents', 'subagents', 'Subagents', 'advanced delegate delegation helper agent roles profiles tools use'],
  ['subagents', 'web-search', 'Web search', 'advanced provider engine key api url brave tavily searxng duckduckgo address'],
  ['permissions', '', 'Rules', 'allow always block deny shell command approval tool saved automatic bot invitations'],
  ['system', 'storage', 'Storage', 'data and transfer local data folder location logs event diagnostics debug packs files downloads outputs reports history size'],
  ['system', 'transfer', 'Import and export', 'data and transfer export import data backup restore transfer migrate move to another computer include api keys'],
  ['subagents', 'custom-tools', 'Custom tools', 'advanced personal extensions'],
  ['behavior', 'learning', 'Learning', 'behavior advanced learn memory skills auto suggest work mistakes stop'],
  ['system', 'legacy-roles', 'Earlier bot agreements', 'data and transfer teamwork pairs roles history review forget'],
  ...labDestinations(LABS),
];

// Each Lab where its switch is, and the page itself while it has any.
export function labDestinations(labs) {
  const rows = labs.map(lab => [lab.graduated?.tab ?? LABS_TAB, labAnchor(lab.id), lab.name, lab.description]);
  return rows.some(([tab]) => tab === LABS_TAB) ? [[LABS_TAB, '', 'Labs', 'experiments experimental features beta preview try'], ...rows] : rows;
}

// Treat common phrases and configuration keys alike. Use the original
// phrase for ranking and accept a single typo only after exact search fails.
const wordsOf = value => typeof value !== 'string' ? [] : searchWords(value.normalize('NFKC').replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' '));
const filler = /^(a|an|and|are|at|after|by|can|change|disable|do|during|enable|for|from|gizmo|how|i|is|let|make|me|my|of|off|on|orion|set|show|the|this|to|turn|when|where)$/;
const index = destinations.map(item => {
  const [id, , label, aliases] = item;
  const [, section] = settingsTab(id);
  const keywords = wordsOf([label, section, aliases].join(' '));
  return { item, title: label.toLowerCase(), section: section.toLowerCase(), keywords, text: ` ${keywords.join(' ')} ` };
});

export function findSettings(query) {
  const raw = wordsOf(query);
  const words = raw.filter(word => !filler.test(word));
  if (!words.length) return [];
  const matches = fuzzy => index.filter(({ keywords }) => words.every(word =>
    keywords.some(term => term.includes(word) || (fuzzy && word.length >= 5 && editDistance(term, word, 1, { swaps: true }) <= 1))));
  let results = matches(false);
  if (!results.length) results = matches(true);
  const phrase = raw.join(' ');
  const subject = words.join(' ');
  const rank = ({ title, section, keywords, text }) => {
    if (title === phrase) return 0;
    if (title.includes(phrase) || title.includes(subject)) return 1;
    if (section.includes(phrase)) return 2;
    if (text.includes(` ${phrase} `)) return 3;
    return words.every(word => keywords.includes(word)) ? 4 : 5;
  };
  return results.sort((a, b) => rank(a) - rank(b)).map(result => result.item);
}

// The words of a question that name something to find.
export const settingWords = query => wordsOf(query).filter(word => !filler.test(word));

// Where a row is: [tab, anchor, label, aliases] for its anchor above, or null.
export const settingsDestination = anchor => destinations.find(([, id]) => anchor && id === anchor) ?? null;

// The id of the tab a registry entry's changedIn names ("Settings, Bots
// and automation (Concurrent tasks)"), or null for a place that is not a tab.
export function changedInTab(changedIn) {
  const label = /^Settings, ([^(;]+?)\s*(?:\(|;|$)/.exec(changedIn ?? '')?.[1];
  return SETTINGS_TABS.find(entry => entry[1] === label)?.[0] ?? null;
}

// The tab arrow keys, Home and End move to from `tab` along the rail (in
// order, wrapping), or null for a key the rail does not use.
export function tabAfterKey(tab, key) {
  const ids = shownTabs(tab).map(([id]) => id);
  if (key === 'Home') return ids[0];
  if (key === 'End') return ids.at(-1);
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[key];
  if (!step) return null;
  const index = Math.max(0, ids.indexOf(tab));
  return ids[(index + step + ids.length) % ids.length];
}
