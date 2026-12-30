// One quiet period across all desktop chats. A user request always gets
// priority. Only the latest invitation waits, with shared work preferred
// over introductions, and an exchange can never trigger another one.
import { decideApproval, loadApprovalRules } from "../approvals.js";
import { accessRevision, backgroundAllowed, readAutomaticAccess } from "../automatic-access.js";
import { actionsEnabled } from "../automatic-work.js";
import { MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { isBotJob } from "../bot-tasks.js";
import { intactJobs } from "../schedule.js";
import { machinePolicy, toolDisabled } from "../machine-policy.js";
import { recordDiagnostic } from "../diagnostics.js";
import { readLearningConfig, reserveTeamDialogue } from "./state.js";
import { teamDialogue } from "./team-dialogue.js";
import { claimTeamChat, currentTeamChat, recordTeamTask, saveTeamChat, teamScope } from "./teamwork.js";

export function teamLearningAllowed(policy = machinePolicy()) {
  if (readLearningConfig().mode === "off") return false;
  const { rules } = loadApprovalRules();
  return ["ask_bot", "delegate_task"].every(name =>
    !toolDisabled(name, policy) && !policy.requireApproval.includes(name) &&
    decideApproval({ name, args: {} }, { readOnly: true, rules }).decision === "allow");
}

// Sharing a task and using saved roles are foreground choices. The two
// optional requests after 90 seconds of quiet need separate permission.
function idleParticipants(policy = machinePolicy()) {
  const access = readAutomaticAccess();
  const allowed = new Map();
  if (!backgroundAllowed(access, policy) || access.automaticActions !== true) return allowed;
  for (const bot of [MAIN_BOT_IDENTITY, ...(intactJobs() ?? []).filter(isBotJob)]) {
    if (actionsEnabled(bot, access) && bot.last_status !== "running") {
      allowed.set(bot.id, JSON.stringify([bot.created_at, accessRevision(bot, access)]));
    }
  }
  return allowed;
}

async function exchange(job, signal, now) {
  let claim;
  const eligible = () => {
    if (signal.aborted || !job.current() || !teamLearningAllowed(job.policy)) return false;
    const current = idleParticipants(job.policy);
    for (const [id, revision] of job.participants) {
      if (current.get(id) !== revision) job.participants.delete(id);
    }
    const ids = claim?.pair.ids ?? job.ids;
    return ids ? ids.filter(id => job.participants.has(id)).length >= 2 : job.participants.size >= 2;
  };
  if (!await job.recorded || !eligible()) return "skipped";
  return job.withModel(signal, async call => {
    const { dailyLimit } = readLearningConfig();
    if (!eligible() || dailyLimit < 2) return "skipped";
    claim = await claimTeamChat(job.ids, now(), eligible, job.participants);
    if (!claim || !eligible() || !await reserveTeamDialogue(dailyLimit)) return "skipped";
    const callModel = async (...args) => {
      if (!eligible() || !currentTeamChat(claim)) return null;
      const reply = await call(...args);
      if (reply?.message?.tool_calls?.length || reply?.message?.refusal) return null;
      return reply;
    };
    const result = await teamDialogue({ first: claim.first, second: claim.second, history: claim.history, callModel, signal });
    if (!result) return "unchanged";
    // An exchange begun in Suggest can never promote its own proposal.
    const mode = () => !eligible() ? "off" : job.mode === "suggest" ? "suggest" : readLearningConfig().mode;
    return await saveTeamChat(claim, result, now(), mode) ? "saved" : "skipped";
  });
}

export function createTeamChats({ idleMs = 90_000, now = Date.now, changed = () => {} } = {}) {
  let pending, timer, active;
  let paused = false;

  function pause() {
    paused = true;
    clearTimeout(timer);
    active?.controller.abort();
  }

  function cancel(chatId) {
    if (!chatId || pending?.chatId === chatId) {
      clearTimeout(timer);
      pending = null;
    }
    if (!chatId || active?.chatId === chatId) active?.controller.abort();
  }

  async function flush() {
    clearTimeout(timer);
    if (paused || active || !pending) return;
    const job = pending;
    pending = null;
    const controller = new AbortController();
    active = { controller, chatId: job.chatId };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    let outcome;
    try {
      outcome = await exchange(job, signal, now);
      if (outcome === "saved") changed();
    } catch {
      outcome = signal.aborted ? "cancelled" : "failed";
    } finally {
      active = null;
      // Never log a name, model reply, exception text or prompt.
      recordDiagnostic("team_chat", { outcome });
      schedule();
    }
    return outcome;
  }

  function schedule() {
    if (paused || !pending || active) return;
    clearTimeout(timer);
    timer = setTimeout(flush, idleMs);
    timer.unref?.();
  }

  function resume() {
    paused = false;
    schedule();
  }

  function offer({ board, ...job }) {
    const scope = teamScope();
    if (scope === "off" || (!board && scope !== "all") || !teamLearningAllowed(job.policy)) return;
    const mode = readLearningConfig().mode;
    const recorded = board ? recordTeamTask(board, () => job.current() && teamLearningAllowed(job.policy))
      .then(saved => { if (saved) changed(); return !!saved; }).catch(() => false) : true;
    const participants = idleParticipants(job.policy);
    if (participants.size < 2 || (board && board.ids.filter(id => participants.has(id)).length < 2)) return;
    if (board || !pending?.ids) pending = { ...job, mode, ids: board?.ids, recorded, participants };
    schedule();
  }

  return { offer, pause, resume, cancel, flush };
}
