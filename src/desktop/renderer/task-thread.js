import { MAIN_BOT } from './bot-appearance.js';
import { formatDate, formatTime } from './date-format.js';

export function taskForBot(bot, id) {
  if (bot.id === id && id !== MAIN_BOT) return bot;
  return bot.tasks.find(task => task.id === id && (task.botId ?? MAIN_BOT) === bot.id);
}

export const taskTitle = (bot, task) => task === bot ? 'Run bot instructions' : task.name;

// A profile's recentRuns merges its mission and named tasks. The separate
// runStarts are per job and also include older reports outside the preview.
// An on-demand mission has missionStarts: its reports are read in chat.
export function threadRuns(task) {
  const previews = new Map((task.recentRuns ?? []).filter(run => (!run.taskId || run.taskId === task.id) && run.started)
    .map(run => [run.started, run]));
  return (task.runStarts ?? task.missionStarts ?? [...previews.keys()]).map(started => previews.get(started) ?? { started });
}

export function resultTime(started, { short = false, now = new Date() } = {}) {
  const date = new Date(started);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const twoDaysAgo = new Date(yesterday);
  twoDaysAgo.setDate(twoDaysAgo.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return short ? formatTime(date) : `Today · ${formatTime(date)}`;
  const day = date.toDateString() === yesterday.toDateString() ? 'Yesterday' : date.toDateString() === twoDaysAgo.toDateString() ? '2 days ago'
    : formatDate(date, { month: 'short', day: 'numeric', ...(date.getFullYear() !== today.getFullYear() && { year: 'numeric' }) });
  return `${day} · ${formatTime(date)}`;
}
