// A change gives a bot a reason to think. Only the desktop that owns
// the live chats can offer work, with no stored trigger or new schedule.
import { existsSync } from "node:fs";
import { actionsEnabled, automaticMission } from "../automatic-work.js";
import { MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { isBotId, isBotJob, ownerOf } from "../bot-tasks.js";
import { listBots, readNotebook } from "../bots.js";
import { readTunables } from "../config.js";
import { SCHEDULE_PATH } from "../constants.js";
import { recordDiagnostic } from "../diagnostics.js";
import { machinePolicy } from "../machine-policy.js";
import { intactJobs } from "../schedule.js";
import { DAY, MINUTE, REVIEW_HORIZON, outreachDecision, outreachPrompt, recentExchange } from "../agent/outreach.js";
import { assignmentReason, conversationReason, fileKey, fingerprint, inspectFiles, notebookReason, ownerKey, taskKey, unresolvedReason } from "./outreach-sources.js";
import { actionAvailable, claimAction, claimOpportunity, finishOpportunity, opportunity, outreachStore, saveFolders, withinLimits } from "./outreach-state.js";
import { canDraft, prepareDraft, saveDraft } from "./outreach-drafts.js";

const idOf = bot => isBotJob(bot) ? bot.id : null;
// Gizmo can follow up even on an installation that never had a schedule.
const directory = () => existsSync(SCHEDULE_PATH) ? intactJobs() : [];
const active = (bot, prefs) => bot?.enabled === true && !prefs.mutedFollowUps?.includes(bot.id) && bot.last_status !== "running";
const identity = bot => fingerprint(ownerKey(bot), bot.name, bot.prompt, bot.computer, bot.workspace,
  bot.approval_mode, bot.mission_updated_at, bot.schedule, bot.missionThread, bot.next_run_at, bot.last_run_at);
// Until the first post, a specialist's empty chat has no saved session id.
const contextOf = chat => chat.botId && !chat.agent.conversation.length ? fingerprint("empty", chat.botId, chat.agent.selection)
  : fingerprint(chat.agent.conversationId, chat.agent.selection, chat.agent.conversation.length, chat.agent.conversation.at(-1));

function backgroundAllowed(preferences, policy) {
  return preferences.automaticFollowUps !== false && !policy.disableScheduledRuns && readTunables().tunables.schedulerEnabled !== false;
}

function draftReceipt(file, kind, source) {
  if (!file) return `I couldn’t confirm that my ${kind} was saved. I won’t try again automatically.`;
  const why = {
    "new assignment": "Based on your new assignment",
    "updated notebook": "Based on my latest notebook update",
    "unresolved task in Activity": "To help with the task awaiting review in Activity",
    conversation: "Based on our conversation",
  };
  return `${why[source]}, I saved “${file.title}” as a private ${kind} in Files.`;
}

export function createBotOutreach({ chats, preferences, notify = () => {}, available = () => true, runMission,
  now = Date.now, policy = machinePolicy, jobs = directory, store = outreachStore() }) {
  const launched = now();
  let controller = null;
  let closed = false;

  function idle() {
    return !closed && !controller?.signal.aborted && chats.configured && !chats.draining && !chats.anyWorking() && available();
  }

  // Do not keep enumerating a folder while a check is deferred. Still
  // notice a different batch, or a directory that changed identity.
  async function filesFor(bot, schedule, rules, state, time) {
    const owner = ownerKey(bot);
    let prior = state.folders[owner];
    let waiting = false;
    if (prior?.pending) {
      const key = fileKey(owner, prior);
      const checked = state.checks.findLast(item => item.key === key);
      if ((checked && !checked.next) || time - prior.observed > (checked ? REVIEW_HORIZON : DAY)) {
        const { pending, observed, ...baseline } = prior;
        prior = baseline;
      } else waiting = checked?.next > time;
    }
    return inspectFiles(bot, schedule, prior, time, rules, { launched, waiting });
  }

  async function candidates(schedule, prefs, rules, state, time) {
    const choices = [];
    const folders = {};
    const bots = [MAIN_BOT_IDENTITY, ...listBots(schedule).filter(bot => isBotId(bot.id))];
    for (const bot of bots) {
      if (!idle()) return [];
      if (!active(bot, prefs)) continue;
      const owner = ownerKey(bot);
      const room = withinLimits(state.checks, owner, time);
      const add = (reason, snapshot, documents) => {
        if (!room || !reason || !opportunity(state.checks, reason, time)) return;
        const previous = state.checks.findLast(item => item.key === reason.key);
        choices.push({ bot, reason, previous, snapshot, documents });
      };
      if (isBotJob(bot)) {
        try {
          const { snapshot, reason, documents } = await filesFor(bot, schedule, rules, state, time);
          if (snapshot) folders[owner] = snapshot;
          add(reason, snapshot, documents);
        } catch { /* A folder that cannot be verified needs a new baseline. */ }
      }
      if (!room) continue;
      const open = chats.historyChats(idOf(bot));
      for (const chat of open) {
        // Reload only a chat we promised to revisit. Opening the application
        // must not start every restored agent or search closed conversations.
        if (!chat.agent.ready && state.checks.some(item => item.owner === owner && item.next <= time &&
            item.chat === fingerprint(chat.id) && opportunity(state.checks, item, time))) {
          await chats.prepareOutreach(idOf(bot), chat.id).catch(() => null);
        }
        if (chats.outreachReady(chat)) add(conversationReason(bot, chat, time));
      }
      if (isBotJob(bot)) {
        const notes = notebookReason(bot, time, open[0]);
        const assignment = assignmentReason(bot, time, open[0]);
        // Both include the other as context. Only consider the newer one.
        add(notes && (!assignment || notes.observed >= assignment.observed) ? notes : assignment);
      }
      for (const job of schedule) {
        if (ownerOf(job) !== idOf(bot)) continue;
        if (!opportunity(state.checks, { key: taskKey(bot, job), observed: Date.parse(job.last_run_at) }, time)) continue;
        const reason = await unresolvedReason(bot, job, schedule, time, rules).catch(() => null);
        if (!isBotJob(bot) && reason) {
          // A general task has no right to interrupt an unrelated thread.
          const empty = open.find(chat => chats.outreachReady(chat) && !chat.agent.conversation.length);
          if (!empty) continue;
          reason.chatId = empty.id;
        }
        add(reason);
      }
    }
    if (idle()) await saveFolders(store, state.folders, folders);
    return choices.sort((a, b) => Number(Boolean(b.previous)) - Number(Boolean(a.previous)) || b.reason.observed - a.reason.observed);
  }

  // Repeat the checks after waiting for the provider. A reply, deletion,
  // reassignment, resolved issue, mute or permission change wins the race.
  async function current({ bot, reason, snapshot }, chat, context, notebook) {
    const prefs = preferences.read();
    const rules = policy();
    if (!idle() || !backgroundAllowed(prefs, rules) || !chats.outreachReady(chat) || chat.botId !== idOf(bot) ||
        contextOf(chat) !== context) return false;
    const schedule = jobs();
    if (!schedule) return false;
    const found = isBotJob(bot) ? listBots(schedule).find(row => row.id === bot.id) : MAIN_BOT_IDENTITY;
    if (!active(found, prefs) || identity(found) !== identity(bot) || (isBotJob(bot) && readNotebook(bot.id) !== notebook)) return false;
    if (snapshot) {
      const files = await inspectFiles(found, schedule, snapshot, now(), rules, { force: true });
      return files.reason?.key === reason.key;
    }
    if (reason.taskId) {
      const issue = await unresolvedReason(found, schedule.find(job => job.id === reason.taskId), schedule, now(), rules);
      return issue?.key === reason.key && issue.evidence === reason.evidence;
    }
    if (reason.chatId) return conversationReason(found, chat, now())?.key === reason.key;
    if (reason.source === "updated notebook") return notebookReason(found, now(), chat)?.key === reason.key;
    return assignmentReason(found, now(), chat)?.key === reason.key;
  }

  function offered({ bot, reason, documents }) {
    const actions = [];
    let mission;
    if (actionsEnabled(bot, preferences.read()) && actionAvailable(store.read().checks, reason.owner, now())) {
      const rules = policy();
      // A filename alone is not an instruction to prepare a draft. Only
      // the bot's existing assignment can authorize work with new files.
      if (reason.source !== "new filenames" && canDraft(rules)) actions.push("draft", "checklist");
      if (runMission) {
        try { mission = automaticMission(bot, reason.source, documents, rules); }
        catch { /* An unavailable folder does not prevent a message. */ }
        if (mission) actions.push("mission");
      }
    }
    return { actions, mission };
  }

  async function act({ choice, chat, claim, decision, mission, valid, ready, signal }) {
    const { bot, reason, documents } = choice;
    const enabled = () => {
      const prefs = preferences.read();
      return ready() && actionsEnabled(bot, prefs) && backgroundAllowed(prefs, policy());
    };
    if (!enabled()) return;
    if (decision.action === "mission") {
      const started = await runMission(bot, mission, async () => {
        if (!await valid()) return false;
        return claimAction(store, claim, decision, () => enabled() &&
          fingerprint(automaticMission(bot, reason.source, documents, policy())) === fingerprint(mission));
      });
      // A different scheduler may hold the lease. A spent claim (even
      // for an interrupted run) is already final and cannot be retried.
      if (!started) await finishOpportunity(store, claim, null);
      else if (!closed && actionsEnabled(bot, preferences.read()) && chats.historyChats(bot.id).includes(chat)) {
        notify({ title: bot.name, body: "I have an update on my assignment.", chatId: chat.id });
      }
      return;
    }
    let request;
    const claimed = await claimAction(store, claim, decision, () => {
      if (!enabled()) return false;
      request = prepareDraft(decision, bot, policy());
      return Boolean(request);
    });
    if (!claimed) {
      if (enabled()) await finishOpportunity(store, claim, { decision: "quiet" });
      return;
    }
    if (!enabled()) return;
    let file;
    try { file = await saveDraft(request, signal); }
    catch { recordDiagnostic("bot_follow_up", { outcome: "save_failed" }); }
    if (!enabled()) return;
    const message = draftReceipt(file, decision.action, reason.source);
    if (chats.postFollowUp(chat, message, file)) {
      notify({ title: bot.name, body: file ? "I prepared something for you in Files." : "I have a follow-up for you.", chatId: chat.id });
    }
  }

  async function consider(choice, signal) {
    const { bot, reason, previous } = choice;
    const chat = await chats.prepareOutreach(idOf(bot), reason.chatId);
    if (!chat || !idle()) return false;
    const context = contextOf(chat);
    if (previous && (previous.context !== context || (reason.chatId && previous.chat !== fingerprint(chat.id)))) return false;
    const notebook = isBotJob(bot) ? readNotebook(bot.id) : "";
    const ready = () => idle() && chats.outreachReady(chat) && contextOf(chat) === context;
    const valid = async () => await current(choice, chat, context, notebook) && ready();
    if (!await valid()) return false;
    const claim = await claimOpportunity(store, reason, chat.id, context, now());
    if (!claim) return false;
    const { actions, mission } = offered(choice);
    let decision;
    try {
      if (!await valid()) return true;
      const exchange = recentExchange(chat.agent.conversation);
      const prompt = outreachPrompt({ ...reason, name: bot.name, mission: bot.prompt, notebook, actions,
        exchange: exchange && now() - exchange.at <= REVIEW_HORIZON ? exchange : null, revisit: Boolean(previous) }, now());
      const reply = await chat.agent.considerOutreach(prompt, AbortSignal.any([signal, AbortSignal.timeout(30_000)]), actions.includes("draft"));
      // Malformed model output is a decision to stay quiet. Reserve the
      // single retry for an unavailable model or transport failure.
      if (reply) decision = outreachDecision(reply, reason.evidence, now(), { actions, mission: bot.prompt }) ?? { decision: "quiet" };
    } catch { /* No provider details, model text or user data in diagnostics. */ }
    if (!signal.aborted && await valid()) {
      if (decision?.decision === "act") {
        await act({ choice, chat, claim, decision, mission, valid, ready, signal });
        return true;
      }
      const posted = await finishOpportunity(store, claim, decision, text => ready() && chats.postFollowUp(chat, text));
      if (posted) notify({ title: bot.name, body: "I have a follow-up for you.", chatId: chat.id });
    }
    return true;
  }

  async function tick() {
    if (controller || !idle()) return;
    controller = new AbortController();
    try {
      const prefs = preferences.read();
      const rules = policy();
      if (!backgroundAllowed(prefs, rules)) {
        await saveFolders(store, store.read().folders, {});
        return;
      }
      const schedule = jobs();
      if (!schedule) return;
      const choices = await candidates(schedule, prefs, rules, store.read(), now());
      for (const choice of choices) {
        if (!idle() || await consider(choice, controller.signal)) break;
      }
    } catch { recordDiagnostic("bot_follow_up", { outcome: "failed" }); }
    finally { controller = null; }
  }

  const cancel = () => controller?.abort();
  return { tick, cancel, close() { closed = true; cancel(); } };
}

export function startBotOutreach(options) {
  const service = createBotOutreach(options);
  const first = setTimeout(service.tick, 5_000);
  const interval = setInterval(service.tick, MINUTE);
  return { cancel: service.cancel, close() { clearTimeout(first); clearInterval(interval); service.close(); } };
}
