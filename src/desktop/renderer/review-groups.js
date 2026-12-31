// Repeated failures of one task with the same cause take one row: the newest
// run, with the earlier ones under it. A run whose step waits for the user's
// own decision keeps its row.
import { causesKey } from '../../run-causes.js';

const taskOf = id => id.slice(0, id.lastIndexOf('/'));

function groupKey(item) {
  if (item.expired || item.continuation || item.review || item.refused || item.approval?.refused) return '';
  const causes = causesKey(item.causes);
  return causes && `${taskOf(item.id)} ${causes}`;
}

// items: runs with an id (reportId) and causes, newest first. Returns rows,
// each a run with repeats (the earlier runs it stands for) when it has any.
function grouped(items, inARow) {
  const rows = [], groups = new Map();
  for (const item of items) {
    const key = groupKey(item);
    if (inARow && !groups.has(key)) groups.clear();
    const first = key && groups.get(key);
    if (first) { (first.repeats ??= []).push(item); continue; }
    const row = { ...item };
    if (key) groups.set(key, row);
    rows.push(row);
  }
  return rows;
}

// Needs review lists many tasks together, so their runs come mixed.
export const groupRepeats = items => grouped(items, false);
// A task's results stay in order: a run that differs ends the group.
export const groupInARow = items => grouped(items, true);
