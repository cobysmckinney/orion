import { JOB_APPROVAL_MODES } from '../../approval-wording.js';
import { repeatDraft } from '../repeat-draft.js';
import { MAX_NAME_CHARS } from '../../schedule-spec.js';
import { BOT_TEMPLATES, DEFAULT_MISSION, templateSpecialty } from '../../bot-profile.js';
export { DEFAULT_MISSION };
import { BOT_PALETTE, SHAPES, colorHex } from './bot-appearance.js';
import { DEFAULT_WHEN, scheduleFrom, whenFromSchedule } from './schedule-view.js';
import { BRIEF_REQUEST, INBOX_REQUEST, MAIL_AND_CALENDAR, MAIL_ONLY, MORNING_BRIEFING, briefFields, requiredBriefSources } from '../../daily-brief.js';
import { localWatchTime } from '../../outlook-watch.js';
import { briefingAccount, googleBriefingAccount } from '../briefing-setup.js';
export { briefingAccount, googleBriefingAccount };
export { repeatDraft };

// The placeholder is never the value submitted as a manual override.
// A reply for the saved profile cannot describe an unsaved edit or a copy.
export function specialtyPreview(mission, profile) {
  const template = templateSpecialty(mission);
  if (template) return template;
  if (profile?.mission === mission) {
    if (profile.inferredSpecialty !== undefined) return profile.inferredSpecialty || 'No specialty suggested';
    if (profile.specialtyPending) return 'Asking AI…';
  }
  return 'e.g. Supplier invoices and payments';
}

// Alternate warm and cool colors for new faces. Black, white and gray
// stay available in the picker, and Gizmo starts in white.
const suggestedColors = [
  BOT_PALETTE.Pink, BOT_PALETTE.Green, BOT_PALETTE.Blue, BOT_PALETTE.Orange, BOT_PALETTE.Purple,
  BOT_PALETTE.Yellow, BOT_PALETTE.Cyan, BOT_PALETTE.Red, BOT_PALETTE.Brown,
];
const oval = 7;
const suggestedShapes = SHAPES.map((_, index) => (index + oval) % SHAPES.length);

// Reuse only the user's request. Never paste a model reply, a saved
// attachment or its description into a command. Quote every input line
// so bot handles in the original request cannot route this new draft.
export function skillDraft(request) {
  const { instructions, attached } = repeatDraft(request);
  const slug = instructions.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-|-$/g, '');
  const name = slug.length > 1 ? slug : 'my-workflow';
  const example = instructions ? '\n> ' + instructions.replace(/\r\n?|\n/g, '\n> ') : '';
  const files = attached ? ' Ask me which files to use each time.' : '';
  return '/author-skill ' + name + ' Turn this task into a reusable workflow. Ask which details should vary and leave out private information.' + files + example;
}

export const INBOX_STARTER = { icon: 'check', label: 'Check my inbox', inbox: true, hint: 'Choose mail only or add calendar. Run once or repeat.' };

export const BOT_STARTERS = [
  { label: 'Inbox',
    starter: INBOX_STARTER,
    instructions: BOT_TEMPLATES.Inbox.instructions },
  { label: 'Writing',
    starter: { icon: 'pencil', label: 'Polish a draft', text: 'Make this clearer while keeping my tone. Give me a draft to review.\n\n' },
    instructions: BOT_TEMPLATES.Writing.instructions },
  { label: 'Research',
    starter: { icon: 'search', label: 'Compare sources', text: 'Where do reliable sources agree or disagree on the following topic? Include links.\n\n' },
    instructions: BOT_TEMPLATES.Research.instructions },
  { label: 'Briefing',
    starter: { ...INBOX_STARTER, daily: true },
    instructions: BOT_TEMPLATES.Briefing.instructions },
  { label: 'Custom', instructions: '' },
];

function leastUsed(choices, values, key = value => value) {
  const counts = new Map();
  for (const value of values) counts.set(key(value), (counts.get(key(value)) ?? 0) + 1);
  const count = value => counts.get(key(value)) ?? 0;
  return choices.toSorted((a, b) => count(a) - count(b));
}

// Prefer colors and silhouettes that aren't in the sidebar yet. Compare
// saved faces by RGB and base shape, including older custom appearances.
function suggestedFace(profiles, lookFor) {
  const used = profiles.map(({ id }) => {
    const { shape, color } = lookFor(id);
    return { shape: shape.base ?? shape, color };
  });
  const colors = leastUsed(suggestedColors, used.map(look => look.color), colorHex);
  const shapes = leastUsed(suggestedShapes, used.map(look => look.shape));
  for (const color of colors) {
    const taken = used.filter(look => colorHex(look.color) === colorHex(color));
    const shape = shapes.find(value => !taken.some(look => look.shape === value));
    if (shape !== undefined) return { shape, color };
  }
  return { shape: oval, color: BOT_PALETTE.Pink };
}

export function briefingTask(form) {
  if (form.label !== 'Briefing' || form.daily !== true) return null;
  return { name: 'Daily brief', schedule: scheduleFrom({ kind: 'daily', time: form.time }),
    prompt: BRIEF_REQUEST, ...briefFields(form.briefSource) };
}

// Templates change instructions only. Each draft belongs to that template,
// including an intentionally blank one. Keep the chosen identity and mode.
export function chooseTemplate(form, selected, starter) {
  if (selected === starter.label) return form;
  const templates = { ...form.templates, [selected]: form.instructions };
  return { ...form, label: starter.label, instructions: templates[starter.label] ?? starter.instructions, templates };
}

// Send only the visible profile fields. Drafts of other templates, looks,
// timing controls and previous conversations never enter this request.
export function saveBotProfile(api, target, section, form) {
  const fields = { name: form.name.trim(), specialty: form.specialty.trim(), suggestSpecialty: form.suggestSpecialty === true,
    contributions: form.contributions, mission: form.instructions.trim() || DEFAULT_MISSION };
  const duplicate = section === 'duplicate';
  if (target !== 'new' && !duplicate) return api.bots.action(target, 'profile', { ...fields, approvalMode: form.approvalMode });
  const firstTask = duplicate ? null : morningTask(form);
  const options = duplicate ? { quiet: true } : firstTask ? { starter: form.starter, enabled: false }
    : { workMode: form.workMode ?? 'manual' };
  return api.bots.create({ ...fields, ...options, approvalMode: options.workMode === 'automatic' ? 'auto' : 'ask',
    schedule: null, firstTask, computer: form.computer });
}

// A complete starter is separate from the on-demand Briefing instruction
// template. Keep a draft for each choice as the person compares them.
export function changeStarter(form, morning) {
  if (Boolean(form.starter) === morning) return form;
  const { name, instructions, specialty } = form;
  const saved = { name, instructions, specialty };
  if (!morning) return { ...form, ...form.blankDraft, starter: undefined, morningDraft: saved };
  return { ...form, ...(form.morningDraft ?? { name: name || 'Morning briefing', ...BOT_TEMPLATES.Briefing }),
    starter: MORNING_BRIEFING, blankDraft: saved, briefTime: form.briefTime ?? '07:45', briefSource: form.briefSource ?? 'microsoft' };
}

export function morningTask(form) {
  if (form.starter !== MORNING_BRIEFING) return null;
  return { name: 'Morning briefing', schedule: scheduleFrom({ kind: 'weekdays', time: form.briefTime }),
    prompt: BRIEF_REQUEST + ' Use the morning-briefing skill.', enabled: false, ...briefFields(form.briefSource) };
}

// Five minutes ahead. In the hour that repeats when daylight saving ends, a
// local time means the first one, so go on to a time that is still to come.
const suggestedTime = (now, minutes = 5) => {
  const at = localWatchTime(new Date(now + minutes * 60_000));
  return new Date(at) <= now ? suggestedTime(now, minutes + 5) : at;
};
// A suggested time this close could pass while the save is on its way.
const SAVE_MARGIN_MS = 30_000;

// The one-time date and time to save. at: what the form holds; suggested: the
// time Gizmo filled in, which moves on when it has passed. A time the person
// chose is theirs to change.
export function onceTime(at, suggested, now = Date.now()) {
  const time = new Date(at).getTime();
  if (at && at === suggested) return time <= now + SAVE_MARGIN_MS ? suggestedTime(now) : at;
  if (time <= now) throw new Error('That time has passed. Choose a later date and time.');
  return at;
}

// Only the Briefing template starts with a daily schedule. Even a single
// inbox check goes through the scheduler's read-only dispatcher.
export function inboxDraft(daily = false, now = Date.now()) {
  const task = daily && briefingTask({ label: 'Briefing', daily: true, time: DEFAULT_WHEN.time });
  return { brief: true, name: task ? task.name : 'Inbox check', instructions: task ? task.prompt : INBOX_REQUEST,
    kind: task ? 'daily' : 'once', at: suggestedTime(now),
    requiredSources: task ? task.requiredSources : MAIL_ONLY };
}

// Replace only the starter defaults. Keep the person's own procedure and
// title while they change the independently enforced coverage.
export function includeCalendar(form, include) {
  const previous = requiredBriefSources(form) === MAIL_AND_CALENDAR;
  const before = inboxDraft(previous);
  const after = inboxDraft(include);
  return { ...form, requiredSources: after.requiredSources,
    name: form.name === before.name ? after.name : form.name,
    instructions: form.instructions === before.instructions ? after.instructions : form.instructions };
}

// Never assemble a brief from two accounts or silently change the selected
// mailbox when the user asks for calendar coverage. Never suggest a Google
// account that this bot may not use.
export function suggestedBriefAccount(microsoft, google, botId) {
  if (!google || google.removing || !google.granted?.includes('gmail')) return 'microsoft';
  if (google.botIds != null && !google.botIds.includes(botId)) return 'microsoft';
  return briefingAccount(microsoft, [['messages', 'mail']]).warning ? 'google' : 'microsoft';
}

// Duplicate only the profile. The new bot starts on demand, with its own
// conversation and notebook. It never inherits a schedule or permissions.
export function editorForm(entry, lookFor, duplicate = false, profiles = []) {
  const item = entry?.item;
  const base = { ...whenFromSchedule(null), approvalMode: 'auto', computer: { ownFolder: true, ownBrowser: true } };
  if (!item) return { ...base, name: '', specialty: '', instructions: '', workMode: 'manual', approvalMode: 'ask',
    look: suggestedFace(profiles, lookFor) };
  const look = lookFor(item.id);
  const specialty = item.specialty ?? '';
  if (duplicate) return { ...base, look, specialty, name: item.name.slice(0, MAX_NAME_CHARS - ' copy'.length).toWellFormed() + ' copy',
    instructions: item.mission, approvalMode: 'ask', quiet: true };
  const bot = entry.type === 'bot';
  return { ...whenFromSchedule(item.schedule), look, name: item.name, ...(bot && { specialty }), ...(bot && item.contributions && { contributions: item.contributions }),
    ...(item.briefSource && { briefSource: item.briefSource, requiredSources: requiredBriefSources(item) }),
    instructions: (bot ? item.mission : item.prompt) ?? '',
    approvalMode: JOB_APPROVAL_MODES.includes(item.approvalMode) ? item.approvalMode : base.approvalMode };
}

export function randomLook({ shape, color }) {
  const another = (current, length) => (current + 1 + Math.floor(Math.random() * (length - 1))) % length;
  const choices = suggestedColors.filter(value => colorHex(value) !== colorHex(color));
  return { shape: another(shape.base ?? shape, SHAPES.length), color: choices[Math.floor(Math.random() * choices.length)] };
}
