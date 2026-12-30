// A change gives a bot a reason to think. Only the desktop that owns
// the live chats can offer work, with no stored trigger or new schedule.
import { existsSync } from "node:fs";
import { accessRevision, backgroundAllowed, readAutomaticAccess, subscribed } from "../automatic-access.js";
import { actionsEnabled, automaticMission, mayDeliverMission, waitingForWorkFolder, watchedFolder } from "../automatic-work.js";
import { MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { isBotId, isBotJob, ownerOf } from "../bot-tasks.js";
import { listBots, notebookInfo, notebookVersion } from "../bots.js";
import { SCHEDULE_PATH } from "../constants.js";
import { recordDiagnostic } from "../diagnostics.js";
import { machinePolicy } from "../machine-policy.js";
import { messageStamp } from "../reply-watch.js";
import { intactJobs } from "../schedule.js";
import { unansweredPostsStart } from "../agent/host-posts.js";
import { MINUTE, REVIEW_HORIZON, outreachDecision, outreachPrompt, recentExchange } from "../agent/outreach.js";
import { assignmentReason, confirmFiles, conversationReason, fingerprint, inspectFiles, notebookReason, ownerKey, taskReport, unresolvedReason } from "./outreach-sources.js";
import { actionAvailable, claimAction, claimOpportunity, deliverDraft, finishOpportunity, lastCheck, opportunity, outreachStore, releaseUnsent, retireOpportunity, saveFolders, withinLimits } from "./outreach-state.js";
import { canDraft, draftReceiptKey, prepareDraft, recoverDraft, saveDraft } from "./outreach-drafts.js";
import { stillLinked, workReasons } from "./work-links.js";

const idOf = bot => isBotJob(bot) ? bot.id : null;
// Gizmo can follow up even on an installation that never had a schedule.
const directory = () => existsSync(SCHEDULE_PATH) ? intactJobs() : [];
const active = (bot, prefs) => subscribed(bot, prefs) && bot.last_status !== "running";
const identity = bot => fingerprint(ownerKey(bot), bot.name, bot.prompt, bot.computer, bot.workspace,
  bot.approval_mode, bot.mission_updated_at, bot.schedule, bot.missionThread, bot.next_run_at, bot.last_run_at);
// Until the first post, a specialist's empty chat has no saved session id.
const contextOf = (chat, end = chat.agent.conversation.length) => chat.botId && !end ? fingerprint("empty", chat.botId, chat.agent.selection)
  : fingerprint(chat.agent.conversationId, chat.agent.selection, end, chat.agent.conversation[end - 1]);

function draftReceipt(file, kind, source) {
  if (!file) return `I couldn’t confirm that my ${kind} was saved. I won’t try again automatically.`;
  const why = {
    "new assignment": "Based on your new assignment",
    "updated notebook": "Based on my latest notebook update",
    "unresolved task in Activity": "To help with the task awaiting review in Activity",
    conversation: "Based on our conversation",
  };
  return `${why[source] ? why[source] + ", " : ""}I saved “${file.title}” as a private ${kind} in Files.`;
}

export function createBotOutreach({ chats, preferences, notify = () => {}, available = () => true, runMission,
  now = Date.now, policy = machinePolicy, jobs = directory, store = outreachStore() }) {
  let controller = null;
  let scanDone;
  let closed = false;

  function idle() {
    return !closed && !controller?.signal.aborted && chats.configured && !chats.draining && !chats.anyWorking() && available();
  }

  async function candidates(schedule, prefs, rules, state, time) {
    const choices = [];
    const folders = {};
    const bots = [MAIN_BOT_IDENTITY, ...listBots(schedule).filter(bot => isBotId(bot.id))];
    const permissions = readAutomaticAccess();
    for (const bot of bots) {
      if (!idle()) return [];
      if (!subscribed(bot, prefs)) continue;
      const owner = ownerKey(bot);
      const access = accessRevision(bot, permissions);
      // Another process may be running this bot. Keep its pending checks
      // until it is idle, without asking the model or scanning its folder.
      if (bot.last_status === "running") {
        if (state.folders[owner]) folders[owner] = state.folders[owner];
        continue;
      }
      const room = withinLimits(state.checks, owner, time);
      let deferAssignment = false;
      const add = (reason, selection, documents) => {
        if (!room || !reason || !opportunity(state.checks, reason, time)) return;
        const previous = lastCheck(state.checks, reason);
        choices.push({ bot, reason, previous, selection, documents, access });
      };
      if (isBotJob(bot) && permissions.folders?.[bot.id]) {
        try {
          // Even a message-only decision can send names to the provider.
          // Verify the user's folder choice before enumerating anything.
          const binding = watchedFolder(bot, rules);
          if (binding) {
            const { snapshot, choices: batches, settling } = await inspectFiles(bot, schedule, state, time, rules, { binding, room, access });
            if (snapshot) folders[owner] = snapshot;
            // Give arrivals one check before starting an assignment without
            // inputs. A long copy must never block the chat or other work.
            deferAssignment = settling;
            // Keep a batch open instead of spending the decision on a
            // message while the assignment's destination is blocked. A
            // filenames-only choice never leads to that assignment.
            const blocked = runMission && permissions.folders[bot.id].scope === "documents" &&
              actionsEnabled(bot, prefs) && waitingForWorkFolder(bot, rules);
            for (const batch of batches ?? []) {
              if (!blocked || !batch.documents.length) add(batch.reason, batch.selection, batch.documents);
            }
          }
        } catch (error) {
          // Only a temporary absence keeps the previous observations.
          // On return, inspectFiles still requires the same folder and access.
          if (error?.code === "ENOENT" && state.folders[owner]) folders[owner] = state.folders[owner];
        }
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
        if (chats.outreachReady(chat)) {
          for (const reason of workReasons(bot, chat, conversationReason(bot, chat, time))) add(reason);
        }
      }
      if (isBotJob(bot)) {
        // Each has its own revisit time and permitted actions. Rank by
        // recency only after checking both opportunities independently.
        add(notebookReason(bot, time, open[0]));
        if (!deferAssignment) add(assignmentReason(bot, time, open[0]));
      }
      for (const job of schedule) {
        if (ownerOf(job) !== idOf(bot)) continue;
        const report = taskReport(bot, job);
        if (!report || !opportunity(state.checks, report, time)) continue;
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
  async function current({ bot, reason, selection, access }, chat, context, notebook) {
    const prefs = preferences.read();
    const rules = policy();
    if (!idle() || !backgroundAllowed(prefs, rules) || !chats.outreachReady(chat) || chat.botId !== idOf(bot) ||
        contextOf(chat) !== context) return false;
    const schedule = jobs();
    if (!schedule) return false;
    const found = isBotJob(bot) ? listBots(schedule).find(row => row.id === bot.id) : MAIN_BOT_IDENTITY;
    if (!active(found, prefs) || accessRevision(found) !== access || identity(found) !== identity(bot) ||
        notebookVersion(bot.id) !== notebook.revision) return false;
    if (selection) return confirmFiles(found, schedule, selection, rules);
    if (reason.taskId) {
      const issue = await unresolvedReason(found, schedule.find(job => job.id === reason.taskId), schedule, now(), rules);
      return issue?.key === reason.key && issue.evidence === reason.evidence;
    }
    if (reason.chatId) return conversationReason(found, chat, now())?.key === (reason.exchangeKey ?? reason.key);
    if (reason.source === "updated notebook") return notebookReason(found, now(), chat)?.key === reason.key;
    return assignmentReason(found, now(), chat)?.key === reason.key;
  }

  function offered({ bot, reason, documents, selection }, notebook) {
    const actions = [];
    let mission;
    if (!reason.exchangeKey && actionsEnabled(bot, preferences.read()) && actionAvailable(store.read().checks, reason.owner, now())) {
      const rules = policy();
      // A filename alone is not an instruction to prepare a draft. Only
      // the bot's existing assignment can authorize work with new files.
      if (reason.source !== "new filenames" && canDraft(rules)) actions.push("draft", "checklist");
      if (runMission) {
        try { mission = automaticMission(bot, reason.source, documents, rules, notebook.revision); }
        catch { /* An unavailable folder does not prevent a message. */ }
        if (mission && (!selection || fingerprint(mission.files) === selection.revision)) actions.push("mission");
      }
    }
    return { actions, mission };
  }

  async function postDraft(entry, bot, chat, file, kind, ready, authorized, source) {
    const message = draftReceipt(file, kind, source);
    const posted = await deliverDraft(store, entry, () => ready() && chats.postFollowUp(chat, message, file));
    if (posted && authorized()) notify({ title: bot.name, body: file ? "I prepared something for you in Files." : "I have a follow-up for you.", chatId: chat.id });
    return posted;
  }

  // A foreground turn can interrupt delivery after the file is saved.
  // Finish only the receipt, in its original conversation. An empty
  // specialist chat has no saved conversation id until its first post.
  async function restoreDraft(schedule, prefs, rules, state, time, signal) {
    const owed = state.checks.filter(entry => entry.draft && time - entry.at <= REVIEW_HORIZON);
    if (!owed.length || !canDraft(rules)) return false;
    const bots = [MAIN_BOT_IDENTITY, ...listBots(schedule)];
    for (const entry of owed) {
      const bot = bots.find(row => ownerKey(row) === entry.owner);
      if (!active(bot, prefs) || !actionsEnabled(bot, prefs)) continue;
      const id = idOf(bot);
      const target = chats.historyChats(id).find(chat => fingerprint(chat.id) === entry.chat);
      if (!target && !(id && entry.draft.empty)) continue;
      const chat = await chats.prepareOutreach(id, target?.id).catch(() => null);
      if (!chat) continue;
      const authorized = () => {
        const current = id ? jobs()?.find(row => row.id === id) : MAIN_BOT_IDENTITY;
        const settings = preferences.read();
        const managed = policy();
        return active(current, settings) && ownerKey(current) === entry.owner && actionsEnabled(current, settings) &&
          canDraft(managed) && backgroundAllowed(settings, managed);
      };
      const ready = () => {
        if (!idle() || !chats.outreachReady(chat) || chat.botId !== id) return false;
        // Before first contact the specialist itself owns the draft. Its
        // one chat may have received its first message after a restart.
        if (!(id && entry.draft.empty) && messageStamp(chat.agent.conversationId) !== entry.draft.session) return false;
        return authorized();
      };
      if (!ready()) continue;
      let file;
      try { file = await recoverDraft(entry.draft, signal); }
      catch { continue; } // A temporarily unavailable folder can wait until the next idle check.
      if (!file && time - entry.at < 5 * MINUTE) continue;
      if (await postDraft(entry, bot, chat, file, entry.draft.checklist ? "checklist" : "draft", ready, authorized)) return true;
    }
    return false;
  }

  // Also check at the instant a claim, post or notification is delivered.
  // A mission can finish after the user changes the bot's permissions.
  function permitted({ bot, access, selection }, action, afterRun = false) {
    const found = isBotJob(bot) ? jobs()?.find(row => row.id === bot.id) : bot;
    const prefs = preferences.read();
    const rules = policy();
    return active(found, prefs) && (afterRun ? ownerKey(found) === ownerKey(bot) : identity(found) === identity(bot)) &&
      backgroundAllowed(prefs, rules) &&
      accessRevision(found) === access && (!action || actionsEnabled(found, prefs)) &&
      (!selection || watchedFolder(found, rules)?.key === selection.directory);
  }

  async function act({ choice, chat, claim, decision, mission, valid, ready, signal }) {
    const { bot, reason, documents } = choice;
    const enabled = () => ready(true);
    if (!enabled()) return;
    if (decision.action === "mission") {
      const started = await runMission(bot, mission, async () => {
        if (!await valid()) return false;
        return claimAction(store, claim, decision, () => enabled() &&
          fingerprint(automaticMission(bot, reason.source, documents, policy())) === fingerprint(mission));
      });
      // Only a still-pending mission can be deferred. A successful
      // reservation is final, even if the worker failed to start.
      if (!started) await finishOpportunity(store, claim, decision);
      else if (!closed && permitted(choice, true, true) && chats.historyChats(bot.id).includes(chat) &&
          mayDeliverMission(jobs()?.find(row => row.id === bot.id), mission.key, policy())) {
        notify({ title: bot.name, body: "I have an update on my assignment.", chatId: chat.id });
      }
      return;
    }
    let request;
    const claimed = await claimAction(store, claim, decision, () => {
      if (!enabled()) return false;
      request = prepareDraft(decision, bot, policy());
      return Boolean(request);
    }, () => draftReceiptKey(request, chat, decision.action));
    if (!claimed) {
      if (enabled()) await finishOpportunity(store, claim, { decision: "quiet" });
      return;
    }
    if (!enabled()) return;
    let file;
    try { file = await saveDraft(request, signal); }
    catch { recordDiagnostic("bot_follow_up", { outcome: "save_failed" }); }
    if (!enabled() || !file) return;
    await postDraft(claim.entry, bot, chat, file, decision.action,
      () => enabled() && canDraft(policy()), () => permitted(choice, true) && canDraft(policy()), reason.source);
  }

  async function consider(choice, signal) {
    const { bot, reason, previous } = choice;
    const chat = await chats.prepareOutreach(idOf(bot), reason.chatId);
    if (!chat || !idle()) return false;
    const context = contextOf(chat);
    // Between checks the bot may have posted a report or a follow-up of
    // its own. Only a real exchange supersedes an independent revisit.
    // During this check any change to the live chat still wins the race.
    const exchangeContext = contextOf(chat, unansweredPostsStart(chat.agent.conversation));
    if (previous && previous.context !== exchangeContext && previous.context !== context) return false;
    if (previous && reason.chatId && previous.chat !== fingerprint(chat.id)) return false;
    const notebook = notebookInfo(bot.id);
    const linked = () => (!reason.exchangeKey && reason.source !== "conversation") || stillLinked(bot, reason);
    const closed = reason.exchangeKey ? () => !linked() : undefined;
    const ready = (action = false) => idle() && chats.outreachReady(chat) && contextOf(chat) === context && permitted(choice, action) && linked();
    const valid = async () => await current(choice, chat, context, notebook) && ready();
    if (!await valid()) return false;
    const request = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const { actions, mission } = offered(choice, notebook);
    let claim, decision, started = false;
    // The prompt names the actions on offer, so their permission counts too.
    const eligible = () => !request.aborted && ready(actions.length > 0);
    const reserve = async () => {
      if (!eligible() || !await valid()) return null;
      claim = await claimOpportunity(store, reason, chat.id, exchangeContext, now(), eligible);
      if (!claim || !await valid()) return null;
      return () => { started = eligible(); return started; };
    };
    try {
      const exchange = recentExchange(chat.agent.conversation);
      // Never send edited titles, the checklist or sibling commitments.
      const facts = reason.exchangeKey ? {} : { mission: bot.prompt, notebook: notebook.text,
        exchange: exchange && now() - exchange.at <= REVIEW_HORIZON ? exchange : null };
      const prompt = outreachPrompt({ ...reason, ...facts, name: bot.name, actions, revisit: Boolean(previous) }, now());
      const reply = await chat.agent.considerOutreach(prompt, request, actions.includes("draft"), reserve,
        previous ? retryDue : undefined);
      // Malformed model output is a decision to stay quiet. Reserve the
      // single retry for an unavailable model or transport failure.
      if (reply) decision = outreachDecision(reply, reason.evidence, now(), { actions, mission: bot.prompt }) ?? { decision: "quiet" };
    } catch { /* No provider details, model text or user data in diagnostics. */ }
    if (!started) {
      if (claim) await releaseUnsent(store, claim);
      // An item closed while the request waited has no later check either.
      if (closed?.()) await retireOpportunity(store, reason.key);
      // This provider was busy or this opportunity was withdrawn. Other
      // bots may still have capacity. A fresh scan will recheck any due work.
      return false;
    }
    if (closed?.()) await retireOpportunity(store, reason.key);
    else if (!signal.aborted && await valid()) {
      if (decision?.decision === "act") {
        await act({ choice, chat, claim, decision, mission, valid, ready, signal });
        return true;
      }
      const posted = await finishOpportunity(store, claim, decision, text => ready() && chats.postFollowUp(chat, text), closed);
      if (posted && !closed?.() && permitted(choice, false)) notify({ title: bot.name, body: "I have a follow-up for you.", chatId: chat.id });
    }
    return true;
  }

  // A provider can be released while the first scan is still checking
  // another bot. Coalesce that wake-up behind this scan, not a new timer.
  async function retryDue() {
    if (scanDone) await scanDone;
    return tick();
  }

  async function tick() {
    if (controller || !idle()) return;
    controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers();
    scanDone = promise;
    try {
      const prefs = preferences.read();
      const rules = policy();
      if (!backgroundAllowed(prefs, rules)) {
        await saveFolders(store, store.read().folders, {});
        return;
      }
      const schedule = jobs();
      if (!schedule) return;
      const state = store.read();
      const time = now();
      if (await restoreDraft(schedule, prefs, rules, state, time, controller.signal)) return;
      const choices = await candidates(schedule, prefs, rules, state, time);
      for (const choice of choices) {
        if (!idle() || await consider(choice, controller.signal)) break;
      }
    } catch { recordDiagnostic("bot_follow_up", { outcome: "failed" }); }
    finally {
      controller = null;
      scanDone = null;
      resolve();
    }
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
