// A change gives a bot a reason to think, never an instruction to post.
// Keep this in the desktop that owns the live chats. There is no scheduled
// job, user-authored condition or autonomous turn to install.
import { existsSync } from "node:fs";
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
import { claimOpportunity, finishOpportunity, opportunity, outreachStore, releaseUnsent, saveFolders, withinLimits } from "./outreach-state.js";

const idOf = bot => isBotJob(bot) ? bot.id : null;
// Gizmo can follow up even on an installation that never had a schedule.
const directory = () => existsSync(SCHEDULE_PATH) ? intactJobs() : [];
const active = (bot, prefs) => bot?.enabled === true && !prefs.mutedFollowUps?.includes(bot.id) && bot.last_status !== "running";
const identity = bot => fingerprint(ownerKey(bot), bot.name, bot.prompt, bot.computer, bot.workspace);
// Until the first post, a specialist's empty chat has no saved session id.
const contextOf = chat => chat.botId && !chat.agent.conversation.length ? fingerprint("empty", chat.botId, chat.agent.selection)
  : fingerprint(chat.agent.conversationId, chat.agent.selection, chat.agent.conversation.length, chat.agent.conversation.at(-1));

function backgroundAllowed(preferences, policy) {
  return preferences.automaticFollowUps !== false && !policy.disableScheduledRuns && readTunables().tunables.schedulerEnabled !== false;
}

export function createBotOutreach({ chats, preferences, notify = () => {}, available = () => true,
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
      const add = (reason, snapshot) => {
        if (!room || !reason || !opportunity(state.checks, reason, time)) return;
        const previous = state.checks.findLast(item => item.key === reason.key);
        choices.push({ bot, reason, previous, snapshot });
      };
      if (isBotJob(bot)) {
        try {
          const { snapshot, reason } = await filesFor(bot, schedule, rules, state, time);
          if (snapshot) folders[owner] = snapshot;
          add(reason, snapshot);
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

  async function consider(choice, signal) {
    const { bot, reason, previous } = choice;
    const chat = await chats.prepareOutreach(idOf(bot), reason.chatId);
    if (!chat || !idle()) return false;
    const context = contextOf(chat);
    if (previous && (previous.context !== context || (reason.chatId && previous.chat !== fingerprint(chat.id)))) return false;
    const notebook = isBotJob(bot) ? readNotebook(bot.id) : "";
    const valid = async () => await current(choice, chat, context, notebook) && idle() && chats.outreachReady(chat) && contextOf(chat) === context;
    if (!await valid()) return false;
    const claim = await claimOpportunity(store, reason, chat.id, context, now());
    if (!claim) return false;
    let decision;
    try {
      if (!await valid()) return true;
      const exchange = recentExchange(chat.agent.conversation);
      const prompt = outreachPrompt({ ...reason, name: bot.name, mission: bot.prompt, notebook,
        exchange: exchange && now() - exchange.at <= REVIEW_HORIZON ? exchange : null, revisit: Boolean(previous) }, now());
      const reply = await chat.agent.considerOutreach(prompt, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      // Malformed model output is a decision to stay quiet. Reserve the
      // single retry for an unavailable model or transport failure.
      if (reply) decision = outreachDecision(reply, reason.evidence, now()) ?? { decision: "quiet" };
    } catch { /* No provider details, model text or user data in diagnostics. */ }
    if (!signal.aborted && await valid()) {
      const send = await finishOpportunity(store, claim, decision);
      if (send) {
        let posted = false;
        try { posted = await valid() && chats.postFollowUp(chat, decision.message); }
        finally { if (!posted) await releaseUnsent(store, claim); }
        if (posted) notify({ title: bot.name, body: "I have a follow-up for you.", chatId: chat.id });
      }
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
