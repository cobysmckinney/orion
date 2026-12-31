// Lists and organizes conversations for the bot that asks (#1542): names,
// Keep, Done and reopening, never deletion. It reads through the same rule as
// recall (what this bot may read) and writes through the chat manager's and
// History's own save paths. review() checks a proposal and describes it for
// the approval; apply() runs exactly that and refuses all of it if one of the
// conversations changed since or another Gizmo process has it open. Neither
// waits for anything, so nothing in this process can change between the last
// check and the changes. No Electron.
import { modelRecallFilter } from '../learning/recall.js';
import { botKnowledge } from '../bot-knowledge.js';
import { plainLine } from '../approval-wording.js';
import { cleanConversationTitle, heldSessions, listSessions, groupSessionsByConversation, savedSessionInfo, updateSavedConversation } from '../sessions.js';
import { keepConversation } from './history.js';

export const MAX_CHANGES = 50;
export const PAGE = 30;
const SHOWN_TITLE = 120;
const HELD = 'Another Gizmo process has this conversation open.';
// A title as an approval shows it, and as a new name is saved: one line that
// cannot look like the end of the title or like a line of its own. plainLine
// drops controls, line breaks and most direction marks; the rest look blank.
const BLANKS = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufff9-\ufffb\u{e0000}-\u{e0fff}]/gu;
const QUOTES = /[\p{Pi}\p{Pf}"‚„″‶〝〞〟＂❛-❠]/gu;
const shownTitle = (title, limit = SHOWN_TITLE) => plainLine(plainLine(title, limit).replace(BLANKS, ' ').replace(QUOTES, "'"), limit);
// The same to the eye: an emoji's style mark does not show.
const looks = title => shownTitle(title).replace(/[\ufe00-\ufe0f]/g, '');
const quoted = title => `“${shownTitle(title)}”`;
const failure = (message, invalid = false) => Object.assign(new Error(message), { refused: true, invalid });

// A Done conversation is that first: a draft or a result does not hide it.
const openState = (chat, summary) => {
  const now = activity(chat, summary);
  return !summary.settled ? now || 'open' : now ? `done, ${now}` : 'done';
};
function activity(chat, summary) {
  if (summary.status === 'awaiting_approval') return 'waiting for the user';
  if (chat.opening || summary.answering || summary.status === 'working') return 'working';
  if (summary.hasDraft) return 'has an unsent message';
  return summary.unseen ? 'has a new result' : '';
}

export function createConversationOrganizer({ chats, saved = () => groupSessionsByConversation(listSessions()), show = () => {}, update = updateSavedConversation,
  timeText = at => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(at) }) {
  // The asking chat's own conversations: { id, chatId?, ids, title, at, state, done, kept, asking }.
  function conversations(askingId) {
    const asking = chats.get(askingId);
    if ((botKnowledge().id ?? null) !== (asking.botId ?? null)) throw failure('These conversations belong to another bot.');
    const summaries = new Map(chats.list().chats.map(item => [item.id, item]));
    const mayRead = modelRecallFilter();
    const rows = saved().filter(row => !row.scheduled && mayRead(row));
    const open = chats.historyChats(asking.botId).filter(chat => summaries.get(chat.id)?.sessionId).map(chat => {
      const summary = summaries.get(chat.id);
      const row = rows.find(item => item.ids.includes(summary.sessionId) || (summary.conversationId && item.conversationId === summary.conversationId));
      return { id: chat.id, chatId: chat.id, sessionId: summary.sessionId, ids: row?.ids ?? [], title: plainLine(summary.title, SHOWN_TITLE), at: summary.lastActivity,
        state: openState(chat, summary), done: summary.settled === true, kept: summary.kept || row?.kept === true, background: summary.background, asking: chat.id === askingId, named: Boolean(asking.botId) };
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
      // What session_read takes: an open conversation has an id of its own.
      id: item.id, ...(item.sessionId && { session_id: item.sessionId }), title: item.title, last_activity: new Date(item.at).toISOString(), state: item.state,
      ...(item.kept && { kept: true }), ...(item.asking && { this_conversation: true }),
    })), ...(found.length > offset + PAGE && { next_offset: offset + PAGE }) };
  }
  const botName = askingId => { const { botId } = chats.get(askingId); return botId ? plainLine(chats.list().chats.find(item => item.id === askingId)?.title, SHOWN_TITLE) : 'Gizmo'; };

  const find = (items, id) => {
    const item = items.find(entry => entry.id === id || entry.ids.includes(id));
    if (!item) throw failure('One of these conversations is not in this bot’s list. List them again.', true);
    return item;
  };

  // The records of a conversation that its own chat here does not write.
  const otherRecords = item => item.ids.filter(id => !item.chatId || id !== chats.get(item.chatId).agent?.recoveryId);
  function checkRecords(item) {
    let held;
    try { held = heldSessions(otherRecords(item)); } catch { throw failure(`A saved record of ${quoted(item.title)} could not be read. Nothing was changed.`); }
    if (held.length) throw failure(`${quoted(item.title)} is open in another Gizmo process. Nothing was changed.`);
  }

  // One conversation's part of the proposal, without what is already so.
  function checked(item, { title, keep, done }) {
    const change = {};
    if (item.background) throw failure(`${quoted(item.title)} is finishing a task in the background.`);
    if (title !== undefined) {
      let name;
      try { name = cleanConversationTitle(shownTitle(title, 1_000)); } catch (error) { throw failure(error.message, true); }
      if (item.chatId && item.named) throw failure(`${quoted(item.title)} is this bot’s open conversation and is named after the bot.`);
      if (name !== shownTitle(item.title)) change.title = name;
    }
    if (keep !== undefined && keep !== item.kept) change.keep = keep;
    if (done !== undefined && done !== (item.done === true)) {
      if (!item.chatId) throw failure(done ? `${quoted(item.title)} is already in History.` : `${quoted(item.title)} is only in History. Open it instead.`);
      const problem = done && chats.finishProblem(item.chatId, change.keep === undefined ? {} : { keptAfter: change.keep });
      if (problem) throw failure(`${quoted(item.title)} cannot move to Done. ${problem}`);
      change.done = done;
    }
    if (Object.keys(change).length) checkRecords(item);
    return change;
  }

  const verbs = { title: 'Rename', keepOn: 'Keep in History', keepOff: 'Stop keeping', doneOn: 'Move to Done', doneOff: 'Reopen' };
  // In the order they run: a kept conversation cannot move to Done.
  function actions({ title, keep, done }) {
    return [title !== undefined && 'title', keep !== undefined && (keep ? 'keepOn' : 'keepOff'), done !== undefined && (done ? 'doneOn' : 'doneOff')].filter(Boolean);
  }
  function describe({ item, change }, twins) {
    const about = [item.asking ? 'this conversation' : `last used ${timeText(item.at)}`, item.state,
      // Two may share the name and the minute. Their ids never match.
      ...(twins ? [`ending ${item.id.slice(-6)}`] : [])].join(', ');
    return [`Conversation: ${shownTitle(item.title)}`, `About: ${about}`, `Change: ${actions(change).map(action => verbs[action]).join('; ')}`,
      ...(change.title === undefined ? [] : [`New name: ${change.title}`])].join('\n');
  }

  // Only what a person could have changed or acted on meanwhile. The asking
  // chat is at work, so its own activity does not count.
  const stamp = item => JSON.stringify([item.id, item.title, item.kept, item.asking ? '' : [item.state, item.at]]);

  // { entries, lines, summary, count }; lines has one conversation each, as
  // labelled lines of its own. Throws (refused) when one cannot be done.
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
    const twins = title => items.filter(item => looks(item.title) === looks(title)).length > 1;
    return { entries, bot: botName(askingId), count: entries.length, lines: entries.map(entry => describe(entry, twins(entry.item.title))),
      summary: [...count].map(([action, number]) => `${verbs[action]} ${number}`).join(', '),
      closesTabs: entries.some(({ item, change }) => change.done && chats.list().chats.find(chat => chat.id === item.chatId)?.hasTabs) };
  }

  const setKeep = (item, kept) => {
    if (!item.chatId) return writeRecords(item, { kept }, () => update(item.ids, { kept }));
    // Its chat keeps it; to stop, the earlier records change too.
    if (kept) return keepConversation(chats, saved, item.chatId, kept);
    return writeRecords(item, { kept }, () => { keepConversation(chats, saved, item.chatId, kept); });
  };
  const setTitle = (item, title) => item.chatId ? chats.rename(item.chatId, title) : writeRecords(item, { title }, () => update(item.ids, { title }));
  // Checked before, but another process may open or change a record since:
  // what is left is then counted, so the result says exactly how much was
  // written. A started chat counts as one record, its own.
  function writeRecords(item, change, write) {
    const [[field, value]] = Object.entries(change);
    const { agent } = item.chatId ? chats.get(item.chatId) : {};
    const left = () => otherRecords(item).filter(id => savedSessionInfo(id)?.[field] !== value).length + (agent?.ready && agent[field] !== value ? 1 : 0);
    const records = left();
    let problem = '';
    try { if (write()?.held) problem = HELD; } catch (error) { problem = error.message; }
    const missing = left();
    if (problem || missing) throw Object.assign(new Error(problem || HELD), { written: records - missing, records });
  }

  // Runs a review the user approved. All of it is checked again first.
  function apply(askingId, { entries }) {
    const items = conversations(askingId);
    const now = entries.map(({ item }) => items.find(entry => entry.id === item.id));
    const changed = entries.filter((entry, index) => !now[index] || stamp(now[index]) !== entry.stamp);
    if (changed.length) throw failure(`${changed.map(({ item }) => quoted(item.title)).join(', ')} changed while the request was open. Nothing was changed. List the conversations again.`);
    for (const [index, { change }] of entries.entries()) checked(now[index], change);
    const results = entries.map(({ change }, index) => {
      const item = now[index], saved = [];
      const write = { keepOn: () => setKeep(item, true), keepOff: () => setKeep(item, false), title: () => setTitle(item, change.title),
        doneOn: () => chats.settle(item.chatId, true), doneOff: () => chats.settle(item.chatId, false) };
      const result = { id: item.id, title: item.title, saved };
      for (const action of actions(change)) {
        try { write[action](); }
        catch (error) {
          return { ...result, ...(error.written && { partly_saved: `${verbs[action]}: ${error.written} of ${error.records} saved records` }), error: error.message };
        }
        saved.push(verbs[action]);
        if (action === 'title') Object.assign(result, { title: change.title, previous_title: item.title });
      }
      return result;
    });
    const failed = results.filter(result => result.error).length;
    return { results, ...(failed && { error: `${failed} of ${results.length} conversations could not be changed completely.` }) };
  }

  // Shows a conversation, unless that would take the user from something.
  async function open(askingId, id, { signal } = {}) {
    const item = find(conversations(askingId), id);
    if (item.asking) throw failure('That is this conversation.');
    const reason = chats.interruption(askingId);
    if (reason) return { opened: false, reason, title: item.title };
    let { chatId } = item;
    if (!chatId) {
      if (chats.get(askingId).botId) throw failure(`This bot has one open conversation, and it is working here. The user can open ${quoted(item.title)} from History.`);
      // Loading takes a while, and the user may have moved on, typed or
      // stopped this since. Opening it themselves makes it theirs.
      ({ id: chatId } = await chats.openSession(item.id, { show: false }));
      const theirs = chats.activeChatId === chatId;
      const moved = !theirs && chats.interruption(askingId);
      const left = !theirs && (moved || signal?.aborted) && !await backToHistory(chatId);
      signal?.throwIfAborted();
      if (moved) return { opened: false, reason: moved, title: item.title, ...(left && { left_open: 'It is now among the open conversations.' }) };
    }
    chats.activate(chatId);
    show(chatId);
    return { opened: true, title: item.title };
  }
  // Closes a conversation loaded for nothing. False when it stays open: the
  // user has begun something in it.
  async function backToHistory(chatId) {
    try {
      await chats.closeIdle(chatId, chats.list().chats.find(chat => chat.id === chatId)?.sessionId ?? '');
      return true;
    } catch { return false; }
  }

  return { list, review, apply, open };
}
