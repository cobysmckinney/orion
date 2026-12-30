// The daily brief starter is local until the user reviews a saved account
// and turns on its task. The profile stays paused for unsolicited work.
import { withBotKnowledge } from '../bot-knowledge.js';
import { isBotJob } from '../bot-tasks.js';
import { readTunables } from '../config.js';
import { BRIEF_SCOPE, MAIL_ONLY, MORNING_BRIEFING, requiredBriefSources } from '../daily-brief.js';
import { readSkillFile, saveSkillTextAsync } from '../learning/skill-store.js';
import { machinePolicy, SCHEDULE_BLOCKED } from '../machine-policy.js';
import { enableMorningBriefing, findJob, schedulingPaused } from '../schedule.js';
import { appService } from '../apps/index.js';
import { createConnectionsController } from './connections.js';
import { MORNING_SKILL } from './briefing-setup.js';
import { briefingReview } from './renderer/schedule-sources.js';
import { taskSourceLimits } from './task-source-limits.js';

export function briefingOptions(fields, task) {
  if (fields.starter !== MORNING_BRIEFING || fields.enabled !== false || task?.enabled !== false ||
      task.scope !== BRIEF_SCOPE || !fields.firstTask.briefSource || requiredBriefSources(task) === MAIL_ONLY || !/^\d{1,2} \d{1,2} \* \* 1-5$/.test(task.schedule)) {
    throw new Error('Choose a paused Morning briefing and a weekday time.');
  }
  return { starter: MORNING_BRIEFING, enabled: false, approvalMode: 'ask', computer: { ownFolder: true, ownBrowser: true } };
}

export function hasBriefingSkill(id) {
  try { return withBotKnowledge(id, () => Boolean(readSkillFile(MORNING_SKILL.name))); }
  catch { return false; }
}

// The schedule and the skill have separate locks. A crash between writes
// leaves the original paused pair available for a create-only retry.
export async function addBriefingSkill(bot) {
  if (bot.starter !== MORNING_BRIEFING) throw new Error('Choose the Morning briefing bot.');
  if (hasBriefingSkill(bot.id)) return;
  try {
    await withBotKnowledge(bot.id, () => saveSkillTextAsync({ ...MORNING_SKILL, mode: 'create' }, () => {
      const current = findJob(bot.id);
      if (current?.starter !== MORNING_BRIEFING || current.created_at !== bot.created_at) throw new Error('The bot changed.');
    }));
  } catch {
    // A concurrent confirmation may already have saved the user's skill.
    if (!hasBriefingSkill(bot.id)) throw new Error('Could not save the briefing skill. Check this bot’s library and try again.');
  }
}

// The selected provider only, read from its saved state.
function savedStatus({ briefSource, workspace }) {
  return { local: { limits: taskSourceLimits(workspace) },
    microsoft: briefSource === 'microsoft' ? createConnectionsController().view().microsoft : null,
    directory: briefSource === 'google' ? appService.directory() : null };
}

export function startBriefing(id, review) {
  return enableMorningBriefing(id, (job, jobs) => {
    const bot = jobs.find(item => isBotJob(item) && item.id === job.ownerBotId);
    if (bot?.starter !== MORNING_BRIEFING || job.starter !== MORNING_BRIEFING || job.scope !== BRIEF_SCOPE ||
        review?.botId !== bot.id || review.schedule !== job.schedule || review.briefSource !== job.briefSource ||
        review.prompt !== job.prompt || typeof review.identity !== 'string') {
      throw new Error('Review the saved briefing and its account in Tasks.');
    }
    if (machinePolicy().disableScheduledRuns) throw new Error(SCHEDULE_BLOCKED);
    if (!readTunables().tunables.schedulerEnabled) throw new Error(schedulingPaused('Turn on briefing'));
    if (!hasBriefingSkill(bot.id)) throw new Error('Add the briefing skill in Tasks first.');
    const account = briefingReview(job.briefSource, { owner: bot, status: savedStatus(job) });
    if (account.warning || account.identity !== review.identity) throw new Error('Review the account and its saved read access again.');
  });
}
