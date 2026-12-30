// --- Run reports ------------------------------------------------------------
// A bot's on-demand mission can report to its chat even across restarts.
// The directory excludes scheduled missions and named tasks. Their reports
// stay in the task's own history, including while this chat is closed.
//
// Part of the chat manager (src/desktop/chats.js), which hands it:
//   chats              the manager's open chats (Map of id -> chat)
//   bots               the manager's `bots` option (see chats.js)
//   botChat(botId)     the open chat bound to a bot, or null
//   isWorking(chat)    the chat's task is running
//   isQuitting()       the manager is quitting or finishing in the background
//   activeChatId()     the chat the window shows
//   now()              the clock
//   persistList(chat) -> whether the saved list can reopen the report, emitStatus()
import { NEEDS_ATTENTION } from "./shared.js";
import { needsReview } from "../../run-outcome.js";

const RUN_REPORT_ROLE = "RUN REPORT";
const MAX_UNRECORDED_RUNS = 3;
const postId = (chat, run) => run.started ? `${chat.botId}:${run.started}` : null;
// The run of this bot that the chat's saved conversation was given last.
const postedStart = ({ botId, agent }) => agent.lastPostId?.startsWith(`${botId}:`) ? agent.lastPostId.slice(botId.length + 1) : undefined;

export function createBotReports({ chats, bots, botChat, isWorking, isQuitting, activeChatId, now, persistList, emitStatus }) {
  // postMessage saved the conversation, but the open chat list may still
  // point to an older copy (or none). Keep the run owed across restarts
  // until the new session can be reopened. In this window show it once.
  const pending = new WeakMap();
  function confirmReports(chat) {
    const starts = pending.get(chat);
    if (!starts) return;
    pending.delete(chat);
    for (const started of starts) {
      try { bots.reported?.(chat.botId, started); } catch { /* reportedRuns covers this chat */ }
    }
  }

  const idleBotChat = (chat) => Boolean(chat?.botId) && !isQuitting() && !chat.closing && !chat.background && !chat.starting &&
    // A conversation that could not be restored yet is not replaced by a report.
    !chat.restoreSessionId && Boolean(chat.agent?.ready) && !isWorking(chat) && !chat.ui.prompting;

  function postRunReport(chat, run) {
    try { return chat.agent.postMessage?.({ label: RUN_REPORT_ROLE, ...bots.post(run), id: postId(chat, run) }) === true; }
    catch { return false; }
  }

  function unrecordedState(chat, run) {
    if (run.automatic === undefined) return "owed";
    try { return bots.automaticDelivery?.(chat.botId, run.automatic) ?? "withheld"; }
    catch { return "blocked"; }
  }

  function rememberReport(chat, started) {
    if (chat.reportedRuns.has(started)) return;
    chat.reportedRuns.add(started);
    if (!pending.has(chat)) pending.set(chat, []);
    pending.get(chat).push(started);
  }

  // Places the reports the bot's chat is owed, oldest first: the runs it was
  // not given yet, then runs that ended without a run record. Does nothing
  // while the chat is busy or starting; every later call tries again.
  // Returns how many reports were placed.
  function deliverRunReports(chat) {
    if (!idleBotChat(chat) || typeof bots?.post !== "function") return 0;
    let owed = null;
    // The list and the reported-through marker can both lag the saved
    // conversation. Runs are posted oldest first, so its last post covers
    // that run and all earlier ones, even across a close or background
    // handoff. Find the place before anything is withheld: permission for
    // that post may be gone by now. Confirm it without posting again.
    try { owed = bots.reports?.(chat.botId, postedStart(chat)) ?? null; } catch { /* the next call tries again */ }
    if (owed?.confirm) rememberReport(chat, owed.confirm);
    const recorded = (owed?.runs ?? []).filter((run) => !chat.reportedRuns.has(run.started));
    // A save failure can leave an automatic result in memory until a
    // busy chat goes idle. Apply the same decision as for a stored report,
    // and keep one that cannot be checked yet: it has no other copy.
    const unrecorded = chat.unrecordedRuns.map(run => ({ run, state: unrecordedState(chat, run) }));
    chat.unrecordedRuns = unrecorded.filter(({ state }) => state !== "withheld").map(({ run }) => run);
    const runs = [...recorded, ...unrecorded.filter(({ state }) => state === "owed").map(({ run }) => run)];
    if (!runs.length) {
      if (pending.has(chat) && persistList(chat)) confirmReports(chat);
      return 0;
    }
    if (recorded.length && owed.earlier > 0) {
      chat.ui.message("SYSTEM", `${owed.earlier} earlier ${owed.earlier === 1 ? "run is" : "runs are"} not shown here. Open Needs review to check for unfinished work.`);
    }
    let placed = 0;
    // A newer success can belong to a completely different task.
    let attention = chat.unseen && chat.lastOutcome === NEEDS_ATTENTION;
    for (const run of runs) {
      if (!postRunReport(chat, run)) break;
      placed++;
      attention ||= needsReview(run);
      if (!run.started) { chat.unrecordedRuns = chat.unrecordedRuns.filter(item => item !== run); continue; }
      // Remembered here as well: a failed write must not repeat the report.
      rememberReport(chat, run.started);
    }
    if (!placed) return 0;
    chat.lastOutcome = attention ? NEEDS_ATTENTION : null;
    chat.unseen = chat.id !== activeChatId();
    chat.lastActivity = now();
    if (persistList(chat)) confirmReports(chat);
    emitStatus();
    return placed;
  }

  // Every open bot chat that is idle is given the reports it is owed (a run
  // another Gizmo process finished raises no event here).
  function deliverBotReports() {
    let placed = 0;
    for (const chat of [...chats.values()]) placed += deliverRunReports(chat);
    return placed;
  }

  // An unattended run of a bot ended. recorded: it left a run record; a run
  // that crashed or timed out leaves none, so its outcome is kept for the
  // open chat. Returns whether the bot's chat is open: its report is placed
  // there now, or as soon as the chat is idle. With the chat closed, the
  // report waits for the chat to open.
  function botRunFinished(botId, { taskName, outcome, report, recorded = true, automatic } = {}) {
    const chat = botChat(botId);
    if (!chat) return false;
    if (!recorded) chat.unrecordedRuns = [...chat.unrecordedRuns,
      { ...(taskName ? { taskName } : {}), outcome, report, recorded: false, ...(automatic !== undefined && { automatic }) }].slice(-MAX_UNRECORDED_RUNS);
    deliverRunReports(chat);
    return true;
  }

  return { deliverRunReports, deliverBotReports, botRunFinished, confirmReports };
}
