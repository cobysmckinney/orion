// The feature tour: what each step points at and says, and which steps to
// show. One list serves both tours. The tour is four steps (#755): the message
// box, watching Gizmo work, answering it, and the sidebar. First launch
// offers it on the welcome screen and never starts it by itself. After an
// update, the steps whose `since` is newer than the release whose tour was
// last seen show as "What's new".
//
// To announce a feature in a release: add a step with `since` set to the
// first release of its line, in three parts: '27.2.0' for Gizmo 27.2
// (src/update/version-scheme.js; a test checks the form). Nightlies toward
// it (27.2.0-beta.20270415) show the step already, since the suffix is
// ignored. `target` is a CSS selector; a step whose
// target is missing (or has no `target`) shows as a centred card. `area` says
// where the target lives, so the app can open or close the sidebar for it.
// Every place has a labelled row in the sidebar (nav-view.js), so no target
// is hidden in a menu; a step about something in a chat's "⋯" menu or the
// attach menu points at the button that opens it.
// `newsOnly` steps appear only in "What's new", not in the tour. A step
// with `since: BASELINE` is in the tour and never in "What's new".

import { versionLine } from '../../update/version-scheme.js';

export const BASELINE = '1.0.0';

export const TOUR_STEPS = [
  { id: 'rename', since: '5.5.0', newsOnly: true, area: 'sidebar', target: '.sidebar-top', title: 'Your app is now called Gizmo',
    body: 'Your messages, memories, skills, bots and settings are still here. Your shortcuts now say Gizmo.' },
  { id: 'meet-orion', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '.bots-group', title: 'Switch between bots',
    body: 'Gizmo is your main bot. Pick a bot in the sidebar or use Find a bot to get back to its messages and draft. Ask your bot to recall earlier conversations.' },
  { id: 'bots-and-tasks', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#new-bot', title: 'Create a bot and schedule tasks',
    body: 'Choose a name and a face. Right-click the bot to open Bot settings for templates, instructions and computer options. Select the bot’s name above the conversation to see scheduled tasks and its library.' },
  { id: 'invite-bots', since: '27.1.0', newsOnly: true, area: 'chat', target: '#composer', title: 'Invite another bot with @',
    body: 'Type @ to invite a bot. When a bot suggests a guest, allow it once or choose Always allow for future invitations. Guests see this message and board posts. Earlier messages and attachments stay with your bot.' },
  { id: 'panel', since: '27.1.0', newsOnly: true, area: 'chat', target: '#browser-toggle', title: 'Browse alongside your bot',
    body: 'Open Browser to watch or take over a page. The bot’s name shows whose tabs you’re looking at. Right-click the bot and choose Computer to give it separate sign-ins and a local folder.' },
  { id: 'settings-regrouped', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Find a setting',
    body: 'Search for a setting by name. Use Behavior to set limits for all bots. Open Updates for release notes and restart when you’re ready.' },
  { id: 'composer', since: BASELINE, area: 'chat', target: '#composer', title: 'Tell your bot what you need',
    body: 'Try “What needs my attention today?” Use + to attach a file, type @ to invite another bot or type / for commands.' },
  { id: 'conversation', since: BASELINE, area: 'chat', target: '#conversation', title: 'Follow the work',
    body: 'Watch the steps in each reply. Open Browser to see a page or take over. When the work is done, expand the summary to review it.' },
  { id: 'answer', since: BASELINE, area: 'chat', target: '#mode-chip', title: 'Review rules',
    body: 'Open Rules to see which actions are allowed or blocked. Requests for your approval appear above the message box.' },
  { id: 'sidebar', since: BASELINE, area: 'sidebar', target: '#sidebar', title: 'Pick up where you left off',
    body: 'Use Gizmo for everything or choose New bot to add a specialist. Right-click a bot to manage its schedule, skills and memory. Ask the bot to recall earlier work.' },
  { id: 'browser', since: '5.3.0', newsOnly: true, area: 'chat', target: '#browser-toggle', title: 'Gizmo\'s own browser',
    body: 'Open Browser to watch your bot work or take over for sign-ins, codes and CAPTCHAs. New bots have separate website sign-ins. Sign in here for this bot and its scheduled tasks.' },
  { id: 'artifacts', since: '5.5.0', newsOnly: true, area: 'chat', target: '#artifact-toggle', title: 'Documents you can see and keep',
    body: 'Ask for a report, a one-pager, a slide deck or a spreadsheet and Gizmo makes it as a real file: an HTML page, a PDF, a PowerPoint presentation or an Excel workbook. It opens beside the conversation in the Files panel. From there you can save a copy, open it in its own app, or ask Gizmo to change it.' },
  { id: 'chats', since: '5.0.0', newsOnly: true, area: 'sidebar', target: '#new-bot', title: 'Create a specialist',
    body: 'Ctrl+N opens New bot. Pick a name, shape and color, then choose Create bot. Open Bot settings to customize instructions or schedule work.' },
  { id: 'bots', since: '5.1.0', newsOnly: true, area: 'sidebar', target: '.bots-group', title: 'Switch bots',
    body: 'Click a bot to see its messages. Its face shows when it’s thinking, working or waiting for you. Ctrl+Tab cycles through bots. Ctrl+1 to Ctrl+9 go directly to a bot by position.' },
  { id: 'subagents', since: '5.0.0', newsOnly: true, title: 'Subagents',
    body: 'For bigger tasks Gizmo can hand parts to subagents (a researcher, a verifier, a worker) that run at the same time and report back. Their steps appear nested in the reply.' },
  { id: 'usage-pause', since: '5.0.0', newsOnly: true, title: 'Pauses on usage limits',
    body: 'When every provider is out of quota, a task pauses and continues by itself after the limit resets, instead of failing.' },
  { id: 'context', since: '5.1.0', newsOnly: true, area: 'chat', target: '#chat-menu-toggle', title: 'Fewer tokens for long work',
    body: 'Gizmo shortens older results to keep longer tasks within the model’s limits. Open Activity and diagnostics in the conversation menu or type /context to see how much space is left.' },
  { id: 'live-output', since: '5.2.0', newsOnly: true, area: 'chat', target: '#conversation', title: 'See commands as they run',
    body: 'A running step now shows its output as it arrives. Expand it to follow along; when the step ends, its result takes the place of the live output.' },
  { id: 'dictation', since: '5.4.0', newsOnly: true, area: 'chat', target: '#dictate', title: 'Dictate instead of typing',
    body: 'Click the microphone below the message box and speak: your words appear where the cursor is as you say them, punctuated. Pause, click again or press Enter to finish. Speech is turned into text on this computer and never leaves it. The first time, Gizmo downloads the speech model once (about 660 MB).' },
  { id: 'chat-folder', since: '5.3.0', newsOnly: true, area: 'chat', target: '#attach', title: 'Choose a working folder',
    body: 'Choose Work in a folder under the attachment button. The bot’s file tools and commands will start there.' },
  { id: 'microsoft-365', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Microsoft 365',
    body: 'Sign in to Microsoft 365 from Settings and Gizmo can read and organise your mail, calendar and files. Anything that reaches other people or cannot be undone always asks first.' },
  { id: 'learn', since: '5.3.0', newsOnly: true, area: 'chat', target: '#composer', title: 'Teach Gizmo your procedures',
    body: 'Type /learn with a folder of SOPs, a document, a page or a described workflow, and Gizmo saves skills from it. Type /btw to ask a side question without interrupting the task.' },
  { id: 'review-learning', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '.bots-group', title: 'Review what Gizmo learned',
    body: 'Right-click a bot and choose Memory to see where a memory came from and undo learned ones. In Skills, you can correct a procedure or review suggested edits.' },
  { id: 'bot-chats', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '.bots-group', title: 'Run reports from your bots',
    body: 'Select the bot’s name above your messages, then a task under Activity to read its reports. You can also ask about a result and select the task name under the answer to open the report.' },
  { id: 'web-browser', since: '5.2.0', newsOnly: true, title: 'More from the web',
    body: 'Gizmo now saves PDF, Word, Excel and PowerPoint files it finds online and reads them, and it never fetches addresses on your private network. In the browser it can also scroll, upload files and wait for a page to be ready.' },
  { id: 'task-notes', since: '5.2.0', newsOnly: true, title: 'Notes for long tasks',
    body: 'During long research, Gizmo keeps notes on what it found and where. The notes stay with the work even when Gizmo shortens older results. Use /new to clear the current context.' },
  { id: 'signed', since: '6.1.0', newsOnly: true, title: 'Signed for Windows',
    body: 'Gizmo\'s desktop runtime and its PowerShell scripts are now signed, so Windows protections such as Smart App Control are less likely to block them. This release also fixes many smaller problems and asks before more kinds of Microsoft 365 changes that reach other people.' },
  { id: 'updates', since: '5.2.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Smoother updates',
    body: 'Gizmo downloads updates in the background. Restart after your bots finish. Choose Stable or Beta under Updates in Settings.' },
  { id: 'tour', since: '5.1.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'A tour of Gizmo',
    body: 'New users are offered a short tour on first launch, and updates show what changed, like this. Take the tour any time from Settings, Updates.' },
];

// Compares release versions numerically ("5.10.0" is after "5.9.2"). A
// pre-release or build suffix is ignored.
export function compareVersions(a, b) {
  const parts = value => String(value).split(/[-+]/)[0].split('.').map(part => Number.parseInt(part, 10) || 0);
  const left = parts(a), right = parts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

// "27.1" for 27.1.0, a fix 27.1.2 and a nightly 27.1.0-beta.20270301 alike
// (versionLine); "6.4" for 6.4.0.
const majorMinor = version => versionLine(version) ?? String(version).split(/[-+]/)[0].split('.').slice(0, 2).join('.');

// The tour, for the welcome screen's offer or "Take the tour".
export function fullTour() {
  return { kind: 'tour', steps: TOUR_STEPS.filter(step => !step.newsOnly) };
}

// Steps added after `seenVersion`, up to the installed `version`.
export function newsSince(seenVersion, version, steps = TOUR_STEPS) {
  return steps.filter(step => step.since !== BASELINE &&
    compareVersions(step.since, seenVersion) > 0 && compareVersions(step.since, version) <= 0);
}

function newsTour(version, steps, title = `What's new in Gizmo ${majorMinor(version)}`) {
  if (!steps.length) return null;
  const intro = { id: 'news', title, list: steps.map(step => step.title), body: 'Pick a topic or explore them in order.' };
  return { kind: 'news', version, steps: [intro, ...steps] };
}

// The "What's new" tour of the steps added after seenVersion, up to the
// installed version, or null when none were. After an update the welcome
// screen's What's new card offers it (whats-new-view.js, #736).
export function newsTourSince(seenVersion, version, steps = TOUR_STEPS) {
  return newsTour(version, newsSince(seenVersion, version, steps));
}

// What to show at startup: the offer of the tour when no tour was seen
// ({ kind: 'offer' }: the welcome screen asks, nothing starts by itself),
// what is new when the installed release added steps, otherwise nothing.
export function startupTour({ version, seenVersion } = {}) {
  if (!version) return null;
  if (!seenVersion) return { kind: 'offer' };
  return newsTour(version, newsSince(seenVersion, version));
}

// The guide can predate the installed release. Only the release notes
// and the startup tour announce a version.
export function latestNews(version, steps = TOUR_STEPS) {
  const releases = [...new Set(steps.map(step => step.since))]
    .filter(since => since !== BASELINE && compareVersions(since, version) <= 0)
    .sort(compareVersions);
  const newest = releases.at(-1);
  return newest ? newsTour(newest, steps.filter(step => step.since === newest), 'Feature guide') : null;
}
