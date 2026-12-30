// Lists and organizes conversations for the bot that asks (#1542): names,
// Keep, Done and reopening, never deletion. It reads through the same rule as
// recall (what this bot may read) and writes through the chat manager's and
// History's own save paths. review() checks a proposal and describes it for
// the approval; apply() runs exactly that and refuses all of it if one of the
// conversations changed since. Nothing here is asynchronous, so nothing can
// change between the last check and the changes. No Electron.
import { modelRecallFilter } from '../learning/recall.js';
import { botKnowledge } from '../bot-knowledge.js';
import { plainLine } from '../approval-wording.js';
import { cleanConversationTitle, listSessions, groupSessionsByConversation, updateSavedConversation } from '../sessions.js';
import { keepConversation } from './history.js';

export const MAX_CHANGES = 50;
export const PAGE = 30;
const SHOWN_TITLE = 120;
const quoted = title => `“${title}”`;
const failure = (message, invalid = false) => Object.assign(new Error(message), { refused: true, invalid });

function openState(chat, summary) {
  if (summary.status === 'awaiting_approval') return 'waiting for the user';
  if (chat.opening || summary.answering || summary.status === 'working') return 'working';
  if (summary.hasDraft) return 'has an unsent message';
  if (summary.unseen) return 'has a new result';
  return summary.settled ? 'done' : 'open';
}

export function createConversationOrganizer({ chats, saved = () => groupSessionsByConversation(listSessions()), show = () => {},
  timeText = at => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(at) }) {
  // The asking chat's own conversations: { id, chatId?, ids, title, at, state, kept, asking }.
  function conversations(askingId) {
    const asking = chats.get(askingId);
    if ((botKnowledge().id ?? null) !== (asking.botId ?? null)) throw failure('These conversations belong to another bot.');
    const summaries = new Map(chats.list().chats.map(item => [item.id, item]));
    const mayRead = modelRecallFilter();
    const rows = saved().filter(row => !row.scheduled && mayRead(row));
    const open = chats.historyChats(asking.botId).filter(chat => summaries.get(chat.id)?.sessionId).map(chat => {
      const summary = summaries.get(chat.id);
      const row = rows.find(item => item.ids.includes(summary.sessionId) || (summary.conversationId && item.conversationId === summary.conversationId));
      return { id: chat.id, chatId: chat.id, ids: row?.ids ?? [], title: plainLine(summary.title, SHOWN_TITLE), at: summary.lastActivity,
        state: openState(chat, summary), kept: summary.kept || row?.kept === true, background: summary.background, asking: chat.id === askingId, named: Boolean(asking.botId) };
    });
    // A saved record of an open conversation is that chat's to change.
    const inChats = new Set(open.flatMap(item => item.ids));
    return [...open, ...rows.filter(row => !row.ids.some(id => inChats.has(id)) && !chats.chatWithSession(row.id, row))
      .map(row => ({ id: row.id, ids: row.ids, title: plainLine(row.title, SHOWN_TITLE), at: Date.parse(row.savedAt), state: 'saved', kept: row.kept === true }))]
      .sort((a, b) => b.at - a.at);
  }

  function list(askingId, { search = '', offset = 0 } = {}) {
    const words = String(search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const found = conversations(askingId).filter(item => words.every(word => item.title.toLowerCase().includes(word)));
    return { bot: botName(askingId), total: found.length, conversations: found.slice(offset, offset + PAGE).map(item => ({
      id: item.id, title: item.title, last_activity: new Date(item.at).toISOString(), state: item.state,
      ...(item.kept && { kept: true }), ...(item.asking && { this_conversation: true }),
    })), ...(found.length > offset + PAGE && { next_offset: offset + PAGE }) };
  }
  const botName = askingId => { const { botId } = chats.get(askingId); return botId ? plainLine(chats.list().chats.find(item => item.id === askingId)?.title, SHOWN_TITLE) : 'Gizmo'; };

  const find = (items, id) => {
    const item = items.find(entry => entry.id === id || entry.ids.includes(id));
    if (!item) throw failure('One of these conversations is not in this bot’s list. List them again.', true);
    return item;
  };

  // One conversation's part of the proposal, without what is already so.
  function checked(item, { title, keep, done }) {
    const change = {};
    if (item.background) throw failure(`${quoted(item.title)} is finishing a task in the background.`);
    if (title !== undefined) {
      let name;
      try { name = cleanConversationTitle(plainLine(title, 1_000)); } catch (error) { throw failure(error.message, true); }
      if (item.chatId && item.named) throw failure(`${quoted(item.title)} is this bot’s open conversation and is named after the bot.`);
      if (name !== item.title) change.title = name;
    }
    if (keep !== undefined && keep !== item.kept) change.keep = keep;
    if (done !== undefined && done !== (item.state === 'done')) {
      if (!item.chatId) throw failure(done ? `${quoted(item.title)} is already in History.` : `${quoted(item.title)} is only in History. Open it instead.`);
      const problem = done && chats.finishProblem(item.chatId, change.keep === undefined ? {} : { keptAfter: change.keep });
      if (problem) throw failure(`${quoted(item.title)} cannot move to Done. ${problem}`);
      change.done = done;
    }
    return change;
  }

  const verbs = { title: 'Rename', keepOn: 'Keep in History', keepOff: 'Stop keeping', doneOn: 'Move to Done', doneOff: 'Reopen' };
  function actions({ title, keep, done }) {
    return [title !== undefined && 'title', keep !== undefined && (keep ? 'keepOn' : 'keepOff'), done !== undefined && (done ? 'doneOn' : 'doneOff')].filter(Boolean);
  }
  function describe({ item, change }, twins) {
    const about = [item.asking ? 'this conversation' : `last used ${timeText(item.at)}`, item.state,
      // Two may share the name and the minute. Their ids never match.
      ...(twins ? [`ending ${item.id.slice(-6)}`] : [])].join(', ');
    const what = actions(change).map(action => action === 'title' ? `Rename to ${quoted(change.title)}` : verbs[action]);
    return `${quoted(item.title)} (${about}): ${what.join('; ')}`;
  }

  // Only what a person could have changed or acted on meanwhile. The asking
  // chat is at work, so its own activity does not count.
  const stamp = item => JSON.stringify([item.id, item.title, item.kept, item.asking ? '' : [item.state, item.at]]);

  // { entries, lines, summary, count }. Throws (refused) when one cannot be done.
  function review(askingId, changes) {
    if (!Array.isArray(changes) || !changes.length || changes.length > MAX_CHANGES) throw failure(`List 1 to ${MAX_CHANGES} conversations.`, true);
    const items = conversations(askingId);
    const seen = new Set();
    const entries = changes.flatMap(({ id, ...wanted }) => {
      const item = find(items, id);
      if (seen.has(item.id)) throw failure('List each conversation once, with all its changes.', true);
      seen.add(item.id);
      const change = checked(item, wanted);
      return Object.keys(change).length ? [{ item, change, stamp: stamp(item) }] : [];
    });
    if (!entries.length) throw failure('These conversations are already like that.');
    const count = new Map();
    for (const entry of entries) for (const action of actions(entry.change)) count.set(action, (count.get(action) ?? 0) + 1);
    const twins = title => items.filter(item => item.title === title).length > 1;
    return { entries, bot: botName(askingId), count: entries.length, lines: entries.map(entry => describe(entry, twins(entry.item.title))),
      summary: [...count].map(([action, number]) => `${verbs[action]} ${number}`).join(', '),
      closesTabs: entries.some(({ item, change }) => change.done && chats.list().chats.find(chat => chat.id === item.chatId)?.hasTabs) };
  }

  const setKeep = (item, kept) => {
    if (item.chatId) return keepConversation(chats, saved, item.chatId, kept);
    return requireSaved(updateSavedConversation(item.ids, { kept }));
  };
  const setTitle = (item, title) => item.chatId ? chats.rename(item.chatId, title) : requireSaved(updateSavedConversation(item.ids, { title }));
  function requireSaved({ held }) { if (held) throw new Error('Another Gizmo process has this conversation open.'); }

  // Runs a review the user approved. All of it is checked again first.
  function apply(askingId, { entries }) {
    const items = conversations(askingId);
    const now = entries.map(({ item }) => items.find(entry => entry.id === item.id));
    const changed = entries.filter((entry, index) => !now[index] || stamp(now[index]) !== entry.stamp);
    if (changed.length) throw failure(`${changed.map(({ item }) => quoted(item.title)).join(', ')} changed while the request was open. Nothing was changed. List the conversations again.`);
    for (const [index, { change }] of entries.entries()) checked(now[index], change);
    const results = entries.map(({ change }, index) => {
      const item = now[index], done = [];
      try {
        if (change.keep !== undefined) { setKeep(item, change.keep); done.push(change.keep ? 'keepOn' : 'keepOff'); }
        if (change.title !== undefined) { setTitle(item, change.title); done.push('title'); }
        if (change.done !== undefined) { chats.settle(item.chatId, change.done); done.push(change.done ? 'doneOn' : 'doneOff'); }
      } catch (error) { return { id: item.id, title: item.title, saved: done.map(action => verbs[action]), error: error.message }; }
      return { id: item.id, title: change.title ?? item.title, ...(change.title !== undefined && { previous_title: item.title }), saved: done.map(action => verbs[action]) };
    });
    const failed = results.filter(result => result.error).length;
    return { results, ...(failed && { error: `${failed} of ${results.length} conversations could not be changed completely.` }) };
  }

  // Shows a conversation, unless that would take the user from something.
  async function open(askingId, id) {
    const item = find(conversations(askingId), id);
    if (item.asking) throw failure('That is this conversation.');
    const reason = chats.interruption(askingId);
    if (reason) return { opened: false, reason, title: item.title };
    if (item.chatId) chats.activate(item.chatId);
    else {
      if (chats.get(askingId).botId) throw failure(`This bot has one open conversation, and it is working here. The user can open ${quoted(item.title)} from History.`);
      const opened = await chats.openSession(item.id);
      item.chatId = opened?.id ?? opened?.chatId ?? null;
    }
    if (item.chatId) show(item.chatId);
    return { opened: true, title: item.title };
  }

  return { list, review, apply, open };
}
