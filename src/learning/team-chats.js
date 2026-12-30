// One quiet period across all desktop chats. A user request always gets
// priority. Only the latest invitation waits, with shared work preferred
// over introductions, and an exchange can never trigger another one.
import { decideApproval, loadApprovalRules } from "../approvals.js";
import { machinePolicy, toolDisabled } from "../machine-policy.js";
import { recordDiagnostic } from "../diagnostics.js";
import { readLearningConfig, reserveTeamDialogue } from "./state.js";
import { teamDialogue } from "./team-dialogue.js";
import { claimTeamChat, currentTeamChat, recordTeamTask, releaseTeamChat, saveTeamChat, teamState } from "./teamwork.js";

export function teamLearningAllowed(policy = machinePolicy()) {
  if (readLearningConfig().mode === "off") return false;
  const { rules } = loadApprovalRules();
  return ["ask_bot", "delegate_task"].every(name =>
    !toolDisabled(name, policy) && !policy.requireApproval.includes(name) &&
    decideApproval({ name, args: {} }, { readOnly: true, rules }).decision === "allow");
}

async function exchange(job, signal, now) {
  const eligible = () => !signal.aborted && job.current() && teamLearningAllowed(job.policy);
  // Only a solo task can introduce a new pair. A board with no
  // eligible exchanges cannot fall back to an introduction.
  const pairIds = await job.recorded;
  if ((job.recorded && !pairIds) || !eligible()) return "skipped";
  return job.withModel(signal, async call => {
    const { dailyLimit } = readLearningConfig();
    if (!eligible() || dailyLimit < 2) return "skipped";
    const claim = await claimTeamChat(pairIds, now(), eligible, job.generation);
    if (!claim) return "skipped";
    let reserved = false;
    try {
      reserved = eligible() && currentTeamChat(claim) && await reserveTeamDialogue(dailyLimit);
    } finally {
      if (!reserved) await releaseTeamChat(claim);
    }
    if (!reserved) return "skipped";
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
    const { scope, generation } = teamState();
    if (scope === "off" || (!board && scope !== "all") || !teamLearningAllowed(job.policy)) return;
    if (board?.generation !== undefined && board.generation !== generation) return;
    const mode = readLearningConfig().mode;
    const canRecord = job.canRecord ?? job.current;
    const recorded = board ? recordTeamTask({ ...board, generation }, () => canRecord() && teamLearningAllowed(job.policy))
      .then(saved => { if (saved) changed(); return saved; }).catch(() => false) : null;
    if (board || !pending?.recorded) pending = { ...job, mode, generation, recorded };
    schedule();
  }

  return { offer, pause, resume, cancel, flush };
}
