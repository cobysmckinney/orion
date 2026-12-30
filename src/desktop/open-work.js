// The active chat selects the bot. Neither a path, a session to read,
// nor a link to an automatic check can be supplied by the window.
import { randomUUID } from "node:crypto";
import { REVIEW_HORIZON, recentExchange } from "../agent/outreach.js";
import { MAIN_BOT_IDENTITY } from "../bot-mentions.js";
import { findBot } from "../bots.js";
import { isRealUserMessage } from "../context.js";
import { openWorkStore, workTitle, RETIRED_LIMIT, WORK_LIMIT } from "../open-work.js";
import { isSuccess } from "../outcomes.js";
import { clipLine } from "../plain-text.js";
import { listSessions } from "../sessions.js";
import { conversationKey, fingerprint, ownerKey } from "./outreach-sources.js";
import { outreachStore, retireOpportunity } from "./outreach-state.js";
import { canLink, suggestedLines, workFor, workKey } from "./work-links.js";

function activeBot(chats, chatId) {
  const chat = chats.get(chatId);
  const bot = chat.botId ? findBot(chat.botId) : MAIN_BOT_IDENTITY;
  if (!bot || chat.closing || chats.activeChatId !== chatId) throw new Error("Open this bot to see its work.");
  return bot;
}

function titleOf(text) {
  const title = workTitle(text);
  if (!title) throw new Error("Use a short title without links or credentials.");
  return title;
}

// Use only a finished answer from this exact conversation. A reply that
// was superseded can still be saved, but cannot start a fresh follow-up.
function proposals(bot, { state, reply }, checks, now) {
  const at = reply.updates.at(-1) ?? reply.sentAt;
  const index = state.messages.findLastIndex(row => row.sent_at === at && isRealUserMessage(row));
  if (index < 0 || !isSuccess(reply.outcome) || reply.feedback) throw new Error("Choose a completed reply.");
  const end = state.messages.findIndex((row, i) => i > index && isRealUserMessage(row));
  const messages = state.messages.slice(index, end < 0 ? undefined : end);
  const recent = recentExchange(messages);
  if (!recent?.answer) return [];
  const exchange = conversationKey(bot, state.conversationId, recent);
  const linked = end < 0 && canLink(checks, { key: exchange, observed: recent.at }, now);
  return suggestedLines(messages, exchange).map(({ title, key }) => ({
    title, linked, key: fingerprint(reply.id, key, linked),
    source: { conversation: fingerprint(state.conversationId), exchange, suggestion: key, observed: recent.at },
  }));
}

const accepted = (list, source) => list.items.some(item => item.source?.suggestion === source.suggestion) ||
  list.retired.some(row => row.suggestion === source.suggestion);

// Resolve in the owning bot's live chats first. A saved chat can have
// several checkpoints. Use its newest remaining ordinary conversation,
// never a task report, even if a saved id was reused by an import.
function conversations(chats, bot, items) {
  const owner = bot === MAIN_BOT_IDENTITY ? null : bot.id;
  const wanted = new Set(items.flatMap(item => item.source ? [item.source.conversation] : []));
  const result = new Map();
  if (!wanted.size) return result;
  for (const chat of chats.historyChats(owner)) {
    if (!chat.agent?.conversation.length) continue;
    const key = fingerprint(chat.agent.conversationId);
    if (!wanted.delete(key)) continue;
    const latest = recentExchange(chat.agent.conversation);
    result.set(key, { chatId: chat.id, title: clipLine(chat.title, 80),
      current: latest && conversationKey(bot, chat.agent.conversationId, latest) });
  }
  if (wanted.size) {
    for (const row of listSessions()) {
      if (row.scheduled || (row.botChat ?? null) !== owner) continue;
      const key = fingerprint(row.conversationId || row.id);
      if (wanted.delete(key)) result.set(key, { sessionId: row.id, title: clipLine(row.title, 80) });
      if (!wanted.size) break;
    }
  }
  return result;
}

export function openWorkActions(chats, activeReply, { now = Date.now, history = outreachStore() } = {}) {
  function list(chatId) {
    const bot = activeBot(chats, chatId);
    const { owner, items } = workFor(bot);
    const sources = conversations(chats, bot, items);
    const checks = items.some(item => item.linked) ? history.read().checks : [];
    return items.map(({ id, revision, title, done, source, linked }) => {
      const target = source && sources.get(source.conversation);
      const eligible = linked && target && (!target.chatId || target.current === source.exchange) &&
        canLink(checks, { observed: source.observed, exchangeKey: source.exchange, key: workKey(owner, id) }, now());
      return { id, revision, title, done, linked: Boolean(eligible),
        ...(source && { source: target ? { title: target.title, chatId: target.chatId, sessionId: target.sessionId } : null }) };
    });
  }

  function suggestions(chatId, replyId) {
    const bot = activeBot(chats, chatId);
    const saved = workFor(bot);
    const offers = proposals(bot, activeReply(chats, chatId, replyId), history.read().checks, now());
    return offers.map(({ title, key, source, linked }) => ({ title, key, linked, added: accepted(saved, source) }));
  }

  function update(chatId, change) {
    const bot = activeBot(chats, chatId);
    return openWorkStore(bot.id).updateAsync(current => {
      if (ownerKey(bot) !== ownerKey(activeBot(chats, chatId))) throw new Error("This bot changed. Reopen Open work.");
      const saved = workFor(bot, current);
      saved.retired = saved.retired.filter(row => now() - row.observed <= REVIEW_HORIZON);
      change(saved, bot);
      return saved;
    });
  }

  async function add(chatId, text, replyId = null, key = null) {
    const title = titleOf(text);
    await update(chatId, (saved, bot) => {
      if (saved.items.length >= WORK_LIMIT) throw new Error("Remove an item before adding more. Each bot can keep 64 items.");
      const item = { id: randomUUID(), revision: randomUUID(), title, done: false };
      if (replyId !== null || key !== null) {
        const reply = activeReply(chats, chatId, replyId);
        const offer = proposals(bot, reply, history.read().checks, now()).find(row => row.key === key);
        if (!offer || accepted(saved, offer.source)) throw new Error("This suggestion changed or was already added. Reopen the reply.");
        // Reserve a retirement slot for each live source. Rapidly adding
        // and removing items must never evict a still-current suppression.
        if (saved.retired.length + saved.items.filter(row => row.source).length >= RETIRED_LIMIT) {
          throw new Error("Too many recent suggestions. Add a title manually or try again later.");
        }
        item.source = offer.source;
        if (offer.linked) item.linked = true;
      }
      saved.items.push(item);
    });
    return list(chatId);
  }

  async function change(chatId, id, revision, action, title) {
    let closed;
    await update(chatId, saved => {
      const item = saved.items.find(row => row.id === id);
      if (!item || revision !== item.revision) throw new Error("This item changed. Review it before trying again.");
      if (action === "rename") item.title = titleOf(title);
      else if (action === "complete" || action === "remove") {
        if (item.linked) closed = workKey(saved.owner, item.id);
        delete item.linked;
        item.done = true;
        if (action === "remove") {
          saved.items = saved.items.filter(row => row !== item);
          // Without this short-lived fingerprint, removing the last
          // accepted line would bring back the whole-exchange reminder.
          if (item.source && now() - item.source.observed <= REVIEW_HORIZON) {
            saved.retired.push(item.source);
          }
        }
      } else if (action === "reopen") item.done = false;
      else throw new Error("Invalid Open work change.");
      item.revision = randomUUID();
    });
    // The saved checklist is authoritative even if the app exits between
    // these writes. The posting and retry paths read it independently.
    if (closed) await retireOpportunity(history, closed);
    return list(chatId);
  }

  return { list, suggestions, add, change };
}
