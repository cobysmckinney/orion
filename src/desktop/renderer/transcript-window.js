// The open transcript and a replay share the same row and character limits.
// Keep one oversized message whole, as replay does. The notice itself and
// the state needed to finish a running step are outside the window.
import { entrySize, MAX_CARRIED_STEPS, REPLAY_LIMITS } from '../chats/replay-buffer.js';
import { sourceChars } from '../../task-sources.js';

export const earlierNotice = at => ({ id: 'truncated', role: 'SYSTEM', text: 'Earlier messages are hidden.', at });

export function rowChars(entry) {
  if (entry.id === 'truncated') return 0;
  if (entry.role !== 'STEP') return entrySize(entry);
  return 128 + (entry.text?.length ?? 0) + (entry.target?.length ?? 0) + (entry.label?.length ?? 0) + (entry.detail?.length ?? 0)
    + (entry.summary?.length ?? 0) + (entry.source ? sourceChars([entry.source]) : 0);
}

const overLimit = (count, chars) => count > 1 && (count > REPLAY_LIMITS.events || chars > REPLAY_LIMITS.chars);

// Messages held back by a running step and the separate Activity drawer
// must also be bounded before the step ends or the drawer is opened.
export function recentMessages(rows) {
  let chars = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    chars += rowChars(rows[i]);
    if (overLimit(rows.length - i, chars)) return rows.slice(i + 1);
  }
  return rows;
}

// A turn can have several groups split by notices. Its first user message
// is also held by the Repeat action, even after that message leaves the list.
function retainedTurns(chat, entries) {
  const ids = new Set(entries.map(entry => entry.turnId));
  const kept = new Set(entries);
  for (const entry of chat.held) kept.add(entry);
  const turns = {};
  for (const [id, turn] of Object.entries(chat.turns)) {
    if (id !== chat.currentTurn && !ids.has(id)) continue;
    turns[id] = turn.request && !kept.has(turn.request) ? { ...turn, request: null } : turn;
  }
  return turns;
}

export function transcriptWindow(chat, entries, chars = entries.reduce((size, entry) => size + rowChars(entry), 0)) {
  const notice = entries[0]?.id === 'truncated' ? entries[0] : null;
  let count = entries.length - Number(Boolean(notice));
  if (!overLimit(count, chars)) return { entries, entryChars: chars };

  // A running step can be older than a whole window of other output. Its
  // finish must still update the same row and release any waiting notices.
  const running = new Set();
  let steps = 0;
  for (let i = entries.length - 1; i >= 0 && steps < MAX_CARRIED_STEPS; i--) {
    const row = entries[i];
    if (row.role !== 'STEP' || row.status !== 'running') continue;
    running.add(row.id);
    if (row.parent) running.add(row.parent);
    steps++;
  }
  // A stream can still be appending to the message before those steps.
  const latest = entries.findLast(row => !running.has(row.id));
  const kept = [notice ?? earlierNotice(entries.at(-1).at)];
  let removed = 0;
  for (const row of entries) {
    if (row === notice) continue;
    if (row !== latest && overLimit(count, chars) && !running.has(row.id)) {
      chars -= rowChars(row);
      count--;
      removed++;
    } else kept.push(row);
  }
  if (!removed) return { entries, entryChars: chars };
  return { entries: kept, entryChars: chars, turns: retainedTurns(chat, kept),
    dropped: chat.dropped + removed };
}
